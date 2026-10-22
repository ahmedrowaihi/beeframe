import { assert, describe, it } from "vitest"
import { rebaseSegmentDecodeTime } from "mediabunny"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { harvest, HARVEST_MAX_SECONDS } from "beeframe/packager/Harvest"
import { ENDPOINT_ERRORS, LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { ingestFixture } from "../publisher.ts"
import { type LiveOrigin, liveOriginOf, served, textOf } from "./Served.ts"

const AVC = "avc1.64000b"
const HEVC = "hvc1.2.4.L30.90"
const HEVC_TICKS = 57_600
const AUDIO_TICKS = 22_050

const originOf = (windowSeconds: number, endpointErrors = LIVE_MANIFESTS.endpointErrors) => liveOriginOf({
  ingest: { ...INGEST_DEFAULTS, windowSeconds },
  streamOf: (name, { ingest }) => ({ source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null, endpointErrors } } })
})

/**
 * Six seconds of AVC and AAC, then the encoder restarted on HEVC for the video on the same track path, its one-second
 * segments carrying the timeline on from 6 s for `seconds`, the audio going on in two-second segments beside it.
 */
const restartedOnHevc = async (live: LiveOrigin, seconds: number) => {
  const put = (path: string, bytes: Uint8Array) => live.receiver.put(`ch1/${path}`, bytes, null)
  await put("v0/init.cmfv", ingestFixture("v0-init.cmfv"))
  await put("a0/init.cmfa", ingestFixture("a0-init.cmfa"))
  for (const n of [1, 2, 3]) {
    await put(`v0/${n}.cmfv`, ingestFixture(`v0-${n}.cmfv`))
    await put(`a0/${n}.cmfa`, ingestFixture(`a0-${n}.cmfa`))
  }
  await put("v0/init.cmfv", ingestFixture("hevc-init.cmfv"))
  for (let at = 6; at < 6 + seconds; at++) {
    await put(`v0/${at - 2}.cmfv`, rebaseSegmentDecodeTime(ingestFixture("hevc-1.cmfv"), at * HEVC_TICKS))
    if (at % 2 === 0) await put(`a0/${at / 2 + 1}.cmfa`, rebaseSegmentDecodeTime(ingestFixture("a0-1.cmfa"), at * AUDIO_TICKS))
  }
}

const mpdOf = async (live: LiveOrigin) => textOf(live, "ch1", "manifest.mpd")

/** Each Period's `@start` and its video Representation: codecs, timescale and init. */
const videoPeriodsIn = (mpd: string) =>
  [...mpd.matchAll(/<Period\b[^>]*\bstart="PT([\d.]+)S"[^>]*>([\s\S]*?)<\/Period>/g)].map(([, start, body]) => {
    const video = body!.match(/<AdaptationSet[^>]*contentType="video"[\s\S]*?<\/AdaptationSet>/)![0]
    return {
      start: Number(start),
      codecs: video.match(/codecs="([^"]+)"/)![1],
      timescale: Number(video.match(/timescale="(\d+)"/)![1]),
      init: video.match(/<Initialization sourceURL="([^"]+)"/)?.[1] ?? video.match(/initialization="([^"]+)"/)?.[1],
      audio: body!.includes('contentType="audio"')
    }
  })

const mediaPlaylistOf = async (live: LiveOrigin) => {
  const master = await textOf(live, "ch1", "master.m3u8")
  const variant = master.split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:"))!
  const uri = master.split("\n")[master.split("\n").indexOf(variant) + 1]!
  return { variant, uri, media: await textOf(live, "ch1", uri) }
}

describe("a live track whose publisher changed codec mid-stream", () => {
  it("DASH: a Period at the change, each with its own codecs, timescale and init, the audio in both", async () => {
    await using live = originOf(60)
    await restartedOnHevc(live, 4)
    const periods = videoPeriodsIn(await mpdOf(live))
    assert.deepStrictEqual(periods.map(({ codecs, timescale, init, audio }) => ({ codecs, timescale, init, audio })), [
      { codecs: AVC, timescale: 12_800, init: "v0/init.mp4", audio: true },
      { codecs: HEVC, timescale: HEVC_TICKS, init: "v0/init.3.mp4", audio: true }
    ])
    assert.isTrue(periods[1]!.start >= 6 && periods[1]!.start < 7, "the change's Period opens where the new identity's first segment is shown")
  })

  it("HLS: one variant whose CODECS lists both while both are listed, a discontinuity and a new EXT-X-MAP at the change", async () => {
    await using live = originOf(60)
    await restartedOnHevc(live, 4)
    const { media, uri, variant } = await mediaPlaylistOf(live)
    const codecs = variant.match(/CODECS="([^"]+)"/)![1]!.split(",")
    assert.includeMembers(codecs, [AVC, HEVC, "mp4a.40.2"])
    const tags = media.split("\n").filter((line) => /^#EXT-X-(MAP|DISCONTINUITY)\b|\.m4s$/.test(line))
    assert.deepStrictEqual(tags, ['#EXT-X-MAP:URI="init.mp4"', "0.m4s", "1.m4s", "2.m4s", "#EXT-X-DISCONTINUITY", '#EXT-X-MAP:URI="init.3.mp4"', "3.m4s", "4.m4s", "5.m4s", "6.m4s"], uri)
  })

  it("is a discontinuity and no gap, so a stream refusing an incomplete manifest still serves every one", async () => {
    await using live = originOf(60, ENDPOINT_ERRORS)
    await restartedOnHevc(live, 4)
    for (const path of ["master.m3u8", "v0/index.m3u8", "manifest.mpd"]) {
      const response = await served(live.origin, "ch1", path)
      assert.strictEqual(response.status, 200, `${path}: ${new TextDecoder().decode(response.body)}`)
    }
  })

  it("serves the closed identity's init and segments as pushed, and the new one's under its own init", async () => {
    await using live = originOf(60)
    await restartedOnHevc(live, 4)
    const bytes = async (path: string) => (await served(live.origin, "ch1", path)).body
    assert.deepStrictEqual(await bytes("v0/init.mp4"), ingestFixture("v0-init.cmfv"))
    assert.deepStrictEqual(await bytes("v0/init.3.mp4"), ingestFixture("hevc-init.cmfv"))
    assert.deepStrictEqual(await bytes("v0/2.m4s"), ingestFixture("v0-3.cmfv"))
  })

  it("lists only the new identity, still numbered and under its own init, once the window has slid past the change", async () => {
    await using live = originOf(8)
    await restartedOnHevc(live, 12)
    const periods = videoPeriodsIn(await mpdOf(live))
    assert.deepStrictEqual(periods.map(({ codecs, init }) => ({ codecs, init })), [{ codecs: HEVC, init: "v0/init.3.mp4" }])
    const { media, variant } = await mediaPlaylistOf(live)
    assert.notInclude(variant, AVC)
    assert.include(media, '#EXT-X-MAP:URI="init.3.mp4"')
    assert.isAbove(Number(media.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)![1]), 3, "numbered on from the closed identity")
    assert.notInclude(media, "#EXT-X-DISCONTINUITY\n", "the change has left the window")
    assert.match(media, /#EXT-X-DISCONTINUITY-SEQUENCE:1\b/, "and counts as a discontinuity that left")
  })

  it("harvests the change as two Periods, each written under its own init and codecs", async () => {
    await using live = originOf(60)
    await restartedOnHevc(live, 4)
    const written = new Map<string, Uint8Array>()
    await harvest({
      maxSeconds: HARVEST_MAX_SECONDS,
      live: live.receiver.ingest.liveSourceOf("ch1"),
      from: new Date(1000),
      to: new Date(9000),
      signal: AbortSignal.timeout(10_000),
      write: (path, bytes) => Promise.resolve(void written.set(path, bytes))
    })
    const periods = videoPeriodsIn(new TextDecoder().decode(written.get("manifest.mpd")))
    assert.deepStrictEqual(periods.map(({ codecs, init }) => ({ codecs, init })), [{ codecs: AVC, init: "v0/init.mp4" }, { codecs: HEVC, init: "v0/init.3.mp4" }])
    assert.deepStrictEqual(written.get("v0/init.3.mp4"), ingestFixture("hevc-init.cmfv"))
  })
})
