import { bytesOfBase64 } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { chunksOf, getSegmentDecodeTime, rebaseSegmentDecodeTime } from "mediabunny"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { TS_TIMESTAMP_OFFSET } from "beeframe/packager/Engine"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { eventsIn, ID3_SCHEME, instancesIn } from "beeframe/scte35/Emsg"
import { pesReaderOf, readTables, tablesOf, TIMED_METADATA_PID } from "beeframe/ts"
import { ingestFixture, RECORDED, VIDEO_TIMESCALE } from "../publisher.ts"
import { type LiveOrigin, liveOriginOf, served } from "./Served.ts"

const ID3_TIMESCALE = 90_000

/** Where MediaLive's recorded id3 segment is moved to: its one tag is a sample 3600 ticks in, so it plays at 2.54 s, in segment 1 (2 s to 4 s). */
const OPENS_AT = 2.5
const TAG_AT = OPENS_AT + 3600 / ID3_TIMESCALE

const id3Segment = () => {
  const recorded = ingestFixture("id3-1.cmfm")
  return rebaseSegmentDecodeTime(recorded, OPENS_AT * ID3_TIMESCALE - getSegmentDecodeTime(recorded)!)
}

/** The ID3v2 tag MediaLive pushed, a PRIV frame of its UTC timestamp. */
const TAG = [...ingestFixture("id3-1.cmfm")].slice(0xfa, 0xfa + 89)

/** `<channel>` lists CMAF, `<channel>-ts` MPEG-TS, and `-none` either with `timedMetadata: "none"`. */
const originOf = () =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, windowSeconds: 20 },
    streamOf: (name, { ingest }) => {
      const [channel, ...flags] = name.split("-")
      const stream: Stream = {
        source: { live: ingest.liveSourceOf(channel!), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } },
        timedMetadata: flags.includes("none") ? "none" : "passthrough"
      }
      return flags.includes("ts") ? { ...stream, segments: "ts" } : stream
    }
  })

const pushed = async ({ receiver }: LiveOrigin, id3: boolean) => {
  for (const each of RECORDED.filter(({ path }) => !path.includes("/m0/"))) await receiver.put(each.path, ingestFixture(each.file), null)
  if (!id3) return
  await receiver.put("ch1/id3/init.cmfm", ingestFixture("id3-init.cmfm"), null)
  await receiver.put("ch1/id3/1.cmfm", id3Segment(), null)
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const id3PesOf = (ts: Uint8Array) => {
  const tables = tablesOf()
  readTables(tables, ts)
  const declared = [...tables.programs.values()].flatMap(({ streams }) => streams).find(({ pid }) => pid === TIMED_METADATA_PID)
  return { declared, pes: pesReaderOf()(ts, (pid) => pid === TIMED_METADATA_PID) }
}

describe("ID3 a timed-metadata track carried, served as MediaPackage passes it through", () => {
  it("reads MediaLive's tag at its sample's time, not at its segment's", async () => {
    await using live = originOf()
    await pushed(live, true)
    const listed = (await live.receiver.ingest.liveSourceOf("ch1").window()).listed({ seconds: null, within: null })!
    assert.deepStrictEqual(listed.index.id3?.map(({ scheme, start }) => [scheme, start]), [[ID3_SCHEME, TAG_AT]])
    assert.deepStrictEqual([...bytesOfBase64(listed.index.id3![0]!.message)!], TAG)
    assert.deepStrictEqual(listed.index.events, [], "an ID3 tag is never an ad marker")
  })

  it("writes each tag as an emsg v1 before the first moof of the CMAF segment that covers it, and nothing else of the segment changes", async () => {
    await using live = originOf()
    await pushed(live, true)
    const { origin } = live
    const init = ingestFixture("v0-init.cmfv")
    const segment = (await served(origin, "ch1", "v0/1.m4s")).body
    const [event, ...rest] = eventsIn(segment)
    assert.deepStrictEqual(rest, [])
    assert.strictEqual(event?.scheme, ID3_SCHEME)
    assert.isFalse(event?.relative, "AOM's carriage requires version 1")
    assert.closeTo(event!.presentation, TAG_AT, 1 / VIDEO_TIMESCALE)
    assert.deepStrictEqual([...event!.message], TAG)
    const original = ingestFixture("v0-2.cmfv")
    const emsg = segment.length - original.length
    assert.isAbove(emsg, 0)
    const moof = chunksOf(original, init)[0]!.offset
    assert.deepStrictEqual([...segment.subarray(0, moof)], [...original.subarray(0, moof)])
    assert.deepStrictEqual([...segment.subarray(moof + emsg)], [...original.subarray(moof)], "the samples are as pushed")
    assert.deepStrictEqual(instancesIn(segment, VIDEO_TIMESCALE), [])
    for (const path of ["v0/0.m4s", "v0/2.m4s", "a0/1.m4s"]) {
      assert.deepStrictEqual(eventsIn((await served(origin, "ch1", path)).body), [], `${path} covers no tag, or is not video`)
    }
  })

  it("signals the scheme in the video AdaptationSet as an InbandEventStream, and only where a tag was carried", async () => {
    await using live = originOf()
    await pushed(live, true)
    const mpd = text((await served(live.origin, "ch1", "manifest.mpd")).body)
    const sets = mpd.split("<AdaptationSet").slice(1)
    const inband = `<InbandEventStream schemeIdUri="${ID3_SCHEME}" value="0"`
    assert.deepStrictEqual(sets.map((set) => [/contentType="(\w+)"/.exec(set)?.[1], set.includes(inband)]), [["video", true], ["audio", false]])
    await using bare = originOf()
    await pushed(bare, false)
    assert.notInclude(text((await served(bare.origin, "ch1", "manifest.mpd")).body), "InbandEventStream")
  })

  it("muxes each tag as a timed ID3 PES on PID 502 of the MPEG-TS segment that covers it, declared with stream type 0x15", async () => {
    await using live = originOf()
    await pushed(live, true)
    const { declared, pes } = id3PesOf((await served(live.origin, "ch1-ts", "v0/1.ts")).body)
    assert.strictEqual(declared?.streamType, 0x15)
    assert.strictEqual(declared?.codec, "id3")
    assert.strictEqual(pes.length, 1)
    assert.closeTo(pes[0]!.time, TAG_AT + TS_TIMESTAMP_OFFSET, 1 / ID3_TIMESCALE)
    assert.deepStrictEqual([...pes[0]!.data], TAG)
    await using bare = originOf()
    await pushed(bare, false)
    assert.deepStrictEqual(
      (await served(live.origin, "ch1-ts", "v0/0.ts")).body,
      (await served(bare.origin, "ch1-ts", "v0/0.ts")).body,
      "a segment no tag falls in is muxed as before"
    )
  })

  it("serves none under timedMetadata: none, each segment byte for byte as without the track", async () => {
    await using live = originOf()
    await pushed(live, true)
    assert.deepStrictEqual((await served(live.origin, "ch1-none", "v0/1.m4s")).body, ingestFixture("v0-2.cmfv"))
    assert.notInclude(text((await served(live.origin, "ch1-none", "manifest.mpd")).body), "InbandEventStream")
    assert.deepStrictEqual(id3PesOf((await served(live.origin, "ch1-ts-none", "v0/1.ts")).body), { declared: undefined, pes: [] })
  })

  it("changes a segment's validator when a tag arrives after it", async () => {
    await using live = originOf()
    await pushed(live, false)
    const before = (await served(live.origin, "ch1", "v0/1.m4s")).headers.etag
    await live.receiver.put("ch1/id3/init.cmfm", ingestFixture("id3-init.cmfm"), null)
    await live.receiver.put("ch1/id3/1.cmfm", id3Segment(), null)
    const after = (await served(live.origin, "ch1", "v0/1.m4s")).headers.etag
    assert.isDefined(before)
    assert.notStrictEqual(after, before)
  })
})
