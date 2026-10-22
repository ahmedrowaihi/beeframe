import { bytesOfBase64, concat } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { text } from "beeframe/packager/fixtures/Ts"
import { chunksOf, getSegmentDecodeTime, rebaseSegmentDecodeTime } from "mediabunny"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { TS_TIMESTAMP_OFFSET } from "beeframe/packager/Engine"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { eventsIn, ID3_SCHEME, instancesIn } from "beeframe/scte35/Emsg"
import { pesReaderOf, readTables, tablesOf, TIMED_METADATA_PID } from "beeframe/ts"
import { ingestFixture, RECORDED, VIDEO_TIMESCALE } from "../publisher.ts"
import { advance, realPause } from "beeframe/gen/Testing"
import { NO_STORE } from "beeframe/http/Cache"
import { fetched, isGrowing, type LiveOrigin, liveOriginOf, served } from "./Served.ts"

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

describe("a segment being written on a channel that carries ID3", () => {
  const A = ingestFixture("v0-1.cmfv")
  const B = ingestFixture("v0-2.cmfv")
  const C = rebaseSegmentDecodeTime(A, 4 * VIDEO_TIMESCALE)
  const D = rebaseSegmentDecodeTime(B, 4 * VIDEO_TIMESCALE)

  /** Segment 0 whole, segment 1's first chunk pushed, and a tag at 4.5 s in that first chunk. */
  const pushing = async ({ receiver }: LiveOrigin) => {
    const recorded = ingestFixture("id3-1.cmfm")
    await receiver.put("ch1/id3/init.cmfm", ingestFixture("id3-init.cmfm"), null)
    await receiver.put("ch1/id3/1.cmfm", rebaseSegmentDecodeTime(recorded, 4.5 * ID3_TIMESCALE - getSegmentDecodeTime(recorded)!), null)
    await receiver.put("ch1/v0/init.cmfv", ingestFixture("v0-init.cmfv"), null)
    await receiver.put("ch1/v0/0.cmfv", concat(A, B), null)
    await receiver.put("ch1/v0/1.cmfv", C, null)
  }

  const growing = async ({ receiver }: LiveOrigin) => {
    await receiver.put("ch1/v0/1.cmfv", concat(C, D), null)
    await advance(receiver.clock, 300, 100)
  }

  const closing = async ({ receiver }: LiveOrigin) => {
    await receiver.put("ch1/v0/2.cmfv", rebaseSegmentDecodeTime(A, 8 * VIDEO_TIMESCALE), null)
    await advance(receiver.clock, 300, 100)
  }

  const grown = async (live: LiveOrigin, name: string, path: string) => {
    const response = await fetched(live.origin, name, path)
    assert(isGrowing(response))
    const pieces: Array<Uint8Array> = []
    const collected = (async () => {
      for await (const piece of response.body!) pieces.push(piece)
    })()
    await realPause()
    await growing(live)
    await closing(live)
    await collected
    return concat(...pieces)
  }

  it("keeps a CMAF body that began while it was written in the layout it was pushed in, to its end", async () => {
    await using live = originOf()
    await pushing(live)
    assert.deepStrictEqual(await grown(live, "ch1", "v0/1.m4s"), concat(C, D))
    assert.lengthOf(eventsIn((await served(live.origin, "ch1", "v0/1.m4s")).body), 1, "a whole request carries the tag")
  })

  it("keeps a TS body that began while it was written its parts joined, to its end", async () => {
    await using live = originOf()
    await pushing(live)
    const body = await grown(live, "ch1-ts", "v0/1.ts")
    assert.deepStrictEqual(body, (await served(live.origin, "ch1-ts-none", "v0/1.ts")).body)
    assert.lengthOf(id3PesOf((await served(live.origin, "ch1-ts", "v0/1.ts")).body).pes, 1, "a whole request carries the tag")
  })

  it("serves a TS part no-store until its segment is whole, then immutable with the tag its segment carries", async () => {
    await using live = originOf()
    await pushing(live)
    await growing(live)
    const published = await served(live.origin, "ch1-ts", "v0/1.0.ts")
    assert.strictEqual(published.status, 200)
    assert.strictEqual(published.headers["cache-control"], NO_STORE, "RFC 8216bis 3.2: a part carries its segment's metadata, not known yet")
    assert.include((await served(live.origin, "ch1-ts-none", "v0/1.0.ts")).headers["cache-control"], "immutable", "no ID3 to wait for")
    await closing(live)
    const part = await served(live.origin, "ch1-ts", "v0/1.0.ts")
    assert.include(part.headers["cache-control"], "immutable")
    assert.lengthOf(id3PesOf(part.body).pes, 1)
    const whole = (await served(live.origin, "ch1-ts", "v0/1.ts")).body
    assert.deepStrictEqual(whole.subarray(0, part.body.length), part.body, "the part is the start of its segment")
  })
})
