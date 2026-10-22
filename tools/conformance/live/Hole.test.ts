import { assert, describe, it } from "vitest"
import { rebaseSegmentDecodeTime } from "mediabunny"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { trackIn } from "beeframe/ingest/Window"
import { ENDPOINT_ERRORS, LIVE_MANIFESTS, type LiveManifests, type Stream } from "beeframe/packager/Stream"
import { ingestFixture } from "../publisher.ts"
import { adjust, type LiveOrigin, liveOriginOf, served, textOf } from "./Served.ts"


const MEDIA = { v0: { init: ingestFixture("v0-init.cmfv"), segment: ingestFixture("v0-1.cmfv"), extension: "cmfv" }, a0: { init: ingestFixture("a0-init.cmfa"), segment: ingestFixture("a0-1.cmfa"), extension: "cmfa" } }
const TRACKS = ["v0", "a0"] as const
const SECONDS = 2
/** What MediaLive skipped after a 92 s outage: `Segment(1789992450)`, then `Segment(1789992533)`. */
const SKIPPED = 82
const OUTAGE = 92

const originOf = (stated: Omit<Stream, "source">, manifests: Partial<LiveManifests> = {}) => liveOriginOf({
  ingest: { ...INGEST_DEFAULTS, windowSeconds: 60 },
  streamOf: (name, { ingest }) => ({ ...stated, source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null, ...manifests } } })
})
const origin = () => originOf({})

/** Three seconds of slate per track, so the 82 s hole takes 28 passes, the last cut short. */
const SLATE_SEGMENTS = 3
const SLATE_SECONDS = 1
const slateOf = (track: string, codecs: string) => ({
  map: `https://slate.test/${track}/init.mp4`,
  segments: Array.from({ length: SLATE_SEGMENTS }, (_, n) => ({ uri: `https://slate.test/${track}/${n}.m4s`, seconds: SLATE_SECONDS })),
  codecs,
  timeline: { timescale: 1000, start: 0 }
})
const slated = () => originOf({ slate: { v0: slateOf("v0", "avc1.64000b"), a0: slateOf("a0", "mp4a.40.2") } })

/** The segment starting `seconds` into the timeline, on both tracks, under the epoch-locked name MediaLive gives it. */
const pushAt = async (live: LiveOrigin, seconds: number) => {
  for (const track of TRACKS) {
    const timescale = trackIn(await live.receiver.ingest.windowOf("ch1"), track)!.timescale
    await live.receiver.put(`ch1/${track}/Segment(${seconds}).${MEDIA[track].extension}`, rebaseSegmentDecodeTime(MEDIA[track].segment, Math.round(seconds * timescale)), null)
  }
}


const opened = async (live: LiveOrigin) => {
  for (const track of TRACKS) await live.receiver.put(`ch1/${track}/init.${MEDIA[track].extension}`, MEDIA[track].init, null)
  for (let n = 0; n < 6; n++) {
    await adjust(live.receiver, SECONDS * 1000)
    await pushAt(live, n * SECONDS)
  }
}

const resumed = async (live: LiveOrigin) => {
  for (let n = 6; n < 9; n++) {
    await pushAt(live, n * SECONDS + SKIPPED)
    await adjust(live.receiver, SECONDS * 1000)
  }
}

/** Six segments live, then `silent` seconds of nothing, then the timeline resumed `SKIPPED` seconds on. */
const skipped = async (live: LiveOrigin, silent: number) => {
  await opened(live)
  await adjust(live.receiver, silent * 1000)
  await resumed(live)
}

const slatePeriodsIn = (mpd: string) =>
  [...mpd.matchAll(/<Period\b[^>]*\bid="([^"]+)"[^>]*\bstart="PT([\d.]+)S"[^>]*>([\s\S]*?)<\/Period>/g)]
    .filter(([, , , body]) => body!.includes("https://slate.test/"))
    .map(([, id, start, body]) => ({ id: id!, start: Number(start), slates: [...body!.matchAll(/https:\/\/slate\.test\/v0\/(\d+)\.m4s/g)].map((match) => Number(match[1])) }))

/** Each Period's `@start`, and per AdaptationSet the seconds its sample times sit behind the Period's own. */
const periodsIn = (mpd: string) =>
  [...mpd.matchAll(/<Period\b[^>]*\bstart="PT([\d.]+)S"[^>]*>([\s\S]*?)<\/Period>/g)].map(([, start, body]) => ({
    start: Number(start),
    offsets: [...body!.matchAll(/<SegmentList timescale="(\d+)"[^>]*?(?:presentationTimeOffset="(\d+)")?>/g)].map(([, timescale, offset = "0"]) =>
      Number(offset) / Number(timescale)
    ),
    durations: [...body!.matchAll(/timescale="(\d+)"[\s\S]*?<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/g)].flatMap(([, timescale, timeline]) =>
      [...timeline!.matchAll(/<S t="\d+" d="(\d+)"/g)].map((match) => Number(match[1]) / Number(timescale))
    )
  }))

/**
 * An encoder that could not reach the origin resumes at the live edge on the same epoch-locked timeline (DASH-IF Live
 * Media Ingest 5.3), so what it skipped is a hole in that timeline rather than a new one. HLS signals it with
 * `EXT-X-DISCONTINUITY` (RFC 8216bis 4.4.4.3, a timestamp change) dated by `EXT-X-PROGRAM-DATE-TIME` (6.2.1); DASH
 * with a Period where the media resumes, whose sample times run on from the last, and the stream's slate over the hole
 * (DASH-IF Timing Model 8, 9.2 and 14).
 */
describe("an encoder that skipped an outage", () => {
  it("opens a Period where the media resumes, on the timeline the Period before it presents", async () => {
    await using live = origin()
    await skipped(live, OUTAGE)
    const mpd = await textOf(live, "ch1", "manifest.mpd")
    const periods = periodsIn(mpd)
    assert.deepStrictEqual(periods.map(({ start }) => Math.round(start)), [0, 6 * SECONDS + SKIPPED], mpd)
    for (const { offsets, start } of periods) {
      assert.lengthOf(offsets, TRACKS.length, mpd)
      for (const offset of offsets) assert.approximately(offset, start, 0.1, "Period@start less @presentationTimeOffset is the same in both: one timeline")
    }
    assert.isTrue(periods.flatMap(({ durations }) => durations).every((seconds) => Math.round(seconds) === SECONDS), "no segment stretched over the hole")
  })

  it("breaks the HLS timeline once, dated where the media resumes, and keeps numbering on", async () => {
    await using live = origin()
    await skipped(live, OUTAGE)
    for (const track of TRACKS) {
      const playlist = await textOf(live, "ch1", `${track}/index.m3u8`)
      assert.strictEqual((playlist.match(/^#EXT-X-DISCONTINUITY$/gm) ?? []).length, 1, playlist)
      assert.include(playlist, "#EXT-X-TARGETDURATION:2\n", "the hole is in no EXTINF")
      const dates = [...playlist.matchAll(/#EXT-X-PROGRAM-DATE-TIME:(\S+)/g)].map((match) => Date.parse(match[1]!))
      assert.lengthOf(dates, 2, playlist)
      assert.approximately((dates[1]! - dates[0]!) / 1000, 6 * SECONDS + SKIPPED, 0.1, "the resumed segment is dated past the hole")
      assert.deepStrictEqual([...playlist.matchAll(/^(\d+)\.m4s$/gm)].map((match) => Number(match[1])), [0, 1, 2, 3, 4, 5, 6, 7, 8])
    }
  })

  it("plays the slate over the hole, a Period a pass, so every Period starts where the one before it ends", async () => {
    await using live = slated()
    await skipped(live, OUTAGE)
    const mpd = await textOf(live, "ch1", "manifest.mpd")
    const periods = [...mpd.matchAll(/<Period\b[^>]*\bstart="PT([\d.]+)S"[^>]*>([\s\S]*?)<\/Period>/g)].map(([, start, body]) => ({ start: Number(start), body: body! }))
    const passes = Math.ceil(SKIPPED / (SLATE_SEGMENTS * SLATE_SECONDS))
    assert.lengthOf(periods, passes + 2, mpd)
    const fillers = periods.slice(1, -1)
    assert.deepStrictEqual(fillers.map(({ start }) => Math.round(start - 6 * SECONDS)), Array.from({ length: passes }, (_, pass) => pass * SLATE_SEGMENTS * SLATE_SECONDS), "each pass opens where the one before ends")
    assert.approximately(periods.at(-1)!.start, 6 * SECONDS + SKIPPED, 0.1, "the media resumes where the last pass is cut")
    for (const { body } of fillers) {
      for (const track of TRACKS) assert.include(body, `<SegmentURL media="https://slate.test/${track}/0.m4s"/>`, "every rendition plays its own slate")
      assert.notMatch(body, /media="[va]0\//, "no content segment in a slate Period")
    }
    const last = fillers.at(-1)!.body
    assert.include(last, "https://slate.test/v0/0.m4s", mpd)
    assert.notInclude(last, "https://slate.test/v0/2.m4s", "the last pass lists only what starts before the media resumes")
  })

  it("plays the slate by the wall clock while the media is late, each pass staying where it opened once the media resumes", async () => {
    await using live = slated()
    await opened(live)
    const before = slatePeriodsIn(await textOf(live, "ch1", "manifest.mpd"))
    await adjust(live.receiver, 20_000)
    const silent = slatePeriodsIn(await textOf(live, "ch1", "manifest.mpd"))
    const stated = (await served(live.origin, "ch1", "manifest.mpd")).headers.etag!
    await adjust(live.receiver, SLATE_SECONDS * 1000)
    const grown = await served(live.origin, "ch1", "manifest.mpd", { ifNoneMatch: stated })
    assert.strictEqual(grown.status, 200, "the slate grows by the wall clock with no push, so the MPD is not the one revalidated")
    await adjust(live.receiver, (OUTAGE - 20 - SLATE_SECONDS) * 1000)
    await resumed(live)
    const after = slatePeriodsIn(await textOf(live, "ch1", "manifest.mpd"))
    assert.lengthOf(before, 0, "a segment's length late is no outage")
    assert.isAbove(silent.length, 1)
    const edge = silent.at(-1)!
    assert.isBelow(edge.slates.length, SLATE_SEGMENTS, "the open pass lists only what starts before the wall clock less SLATE_AFTER_SECONDS")
    assert.deepStrictEqual(after.slice(0, silent.length).map(({ id, start }) => ({ id, start })), silent.map(({ id, start }) => ({ id, start })), "a pass keeps its @id and @start")
    assert.isAbove(after.length, silent.length)
  })

  it("leaves the hole unfilled when the slate has no rendition of a track", async () => {
    await using live = originOf({ slate: { v0: slateOf("v0", "avc1.64000b") } })
    await skipped(live, OUTAGE)
    assert.lengthOf(periodsIn(await textOf(live, "ch1", "manifest.mpd")), 2)
  })

  it("is a gap, which a stream refusing an incomplete manifest refuses", async () => {
    await using live = originOf({}, { endpointErrors: ENDPOINT_ERRORS })
    await skipped(live, OUTAGE)
    for (const path of ["master.m3u8", "v0/index.m3u8", "manifest.mpd"]) {
      const response = await served(live.origin, "ch1", path)
      assert.strictEqual(response.status, 404, path)
      assert.include(new TextDecoder().decode(response.body), "EndpointError", path)
    }
  })

  it("is a new timeline when the skip is longer than the publisher was silent", async () => {
    await using live = origin()
    await skipped(live, SECONDS)
    const [, later] = periodsIn(await textOf(live, "ch1", "manifest.mpd"))
    assert.isDefined(later)
    assert.isTrue(later.offsets.every((offset) => Math.abs(offset - later.start) > 1), "82 s of media cannot have passed in 2 s, so it is placed on the wall clock")
  })
})
