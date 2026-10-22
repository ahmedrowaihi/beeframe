import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { planRefusalOf } from "beeframe/breaks/Domain"
import type { UpstreamRendition } from "./Clips.ts"
import { segmentsIn } from "beeframe/breaks/Hls"
import { clipStreamOf, defaultClips } from "./GeneratedClips.ts"

/** The reference upstreams live with the package that reads them; these tests drive them through the fault path. */
const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.resolve("beeframe/breaks/Hls")), "utf8")

const NONE = { profile: null, level: null, resolution: null, frameRate: null, channels: null, audioCodec: null, timescale: null }

describe("the clips a scenario generates", () => {
  it("picks the nearest clips to the upstream: one per codec family, none for VP9", () => {
    const video = (height: number, codecs: string): UpstreamRendition => ({ name: `v${height}`, kind: "video", height, codecs, container: "cmaf", facts: { ...NONE, frameRate: "25" }, extinfs: [], target: 6 })
    const audio: UpstreamRendition = { name: "a", kind: "audio", height: null, codecs: null, container: "cmaf", facts: NONE, extinfs: [], target: 6 }
    expect(defaultClips([video(480, "avc1.42c01e"), video(720, "avc1.64001f"), audio])).toEqual([{ codec: "avc1", renditions: ["360p", "720p"], frameRate: "25" }])
    expect(defaultClips([video(1080, "hev1.1.6.L120.90"), video(720, "vp09.00.31.08"), video(480, "av01.0.04M.08")])).toEqual([
      { codec: "hvc1", renditions: ["1080p"], frameRate: "25" },
      { codec: "av01", renditions: ["360p"], frameRate: "25" }
    ])
  })

  /**
   * RESOLUTION is optional on EXT-X-STREAM-INF, so an upstream rung can arrive without a height. Laddering it
   * at a guessed height would offer an ad rung the upstream never offered. With nothing to go on at all, the
   * one documented default ladder is the result.
   */
  it("adds no rung for a rendition whose height the upstream never stated", () => {
    const heightless: UpstreamRendition = { name: "v", kind: "video", height: null, codecs: "avc1.64001f", container: "cmaf", facts: { ...NONE, frameRate: "25" }, extinfs: [], target: 6 }
    const video = (height: number, codecs: string): UpstreamRendition => ({ name: `v${height}`, kind: "video", height, codecs, container: "cmaf", facts: { ...NONE, frameRate: "25" }, extinfs: [], target: 6 })
    expect(defaultClips([video(1080, "avc1.64001f"), heightless]), "a height nobody stated became a rung").toEqual([
      { codec: "avc1", renditions: ["1080p"], frameRate: "25" }
    ])
    expect(defaultClips([heightless])).toEqual([{ codec: "avc1", renditions: ["720p"], frameRate: "25" }])
  })
})

describe("the container a clip is packaged in", () => {
  const rendition = (kind: UpstreamRendition["kind"], container: "cmaf" | "ts"): UpstreamRendition =>
    ({ name: kind, kind, height: kind === "audio" ? null : 720, codecs: null, container, facts: NONE, extinfs: [2], target: 6 })
  const clip = { codec: "avc1", renditions: ["720p"], frameRate: "25" } as const

  it("is the upstream's own, since a decoder cannot change container at a break", () => {
    expect(clipStreamOf(clip, [rendition("video", "ts"), rendition("audio", "ts")]).container).toBe("ts")
    expect(clipStreamOf(clip, [rendition("video", "cmaf"), rendition("audio", "cmaf")]).container).toBe("cmaf")
  })

  /** An HLS upstream may demux audio as CMAF beside TS video; the video is what the break is cut into. */
  it("follows the video where an upstream's tracks disagree", () => {
    expect(clipStreamOf(clip, [rendition("audio", "cmaf"), rendition("video", "ts")]).container).toBe("ts")
  })
})

describe("a generated clip's segment length", () => {
  const clipSegmentSecondsOf = (renditions: ReadonlyArray<UpstreamRendition>) => clipStreamOf({ codec: "avc1", renditions: ["720p"], frameRate: "25" }, renditions).segmentSeconds
  const renditionOf = (text: string, kind: UpstreamRendition["kind"] = "video"): UpstreamRendition =>
    ({ name: kind, kind, height: kind === "audio" ? null : 720, codecs: null, container: "cmaf", facts: NONE, extinfs: segmentsIn(text).map(({ extinf }) => extinf), target: Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)![1]) })
  const sixes = ["#EXTM3U", "#EXT-X-TARGETDURATION:6", ...Array.from({ length: 10 }, (_, msn) => `#EXTINF:6.006,\ns-${msn}.m4s`)].join("\n")

  it("the allowed length nearest the upstream's median segment: USP's 1.92 s gives 2, Shaka's 4 s gives 4, a 6.006 s upstream gives 6", () => {
    const usp = [renditionOf(fixture("usp-video.m3u8")), renditionOf(fixture("usp-audio.m3u8"), "audio")]
    const shaka = [renditionOf(fixture("shaka-video.m3u8")), renditionOf(fixture("shaka-audio.m3u8"), "audio")]
    expect([clipSegmentSecondsOf(usp), clipSegmentSecondsOf(shaka), clipSegmentSecondsOf([renditionOf(sixes)])]).toEqual([2, 4, 6])
    for (const [renditions, target] of [[usp, 3], [shaka, 5], [[renditionOf(sixes)], 6]] as const) {
      const clip = Array<number>(60 / clipSegmentSecondsOf(renditions)).fill(clipSegmentSecondsOf(renditions))
      expect(planRefusalOf({ extinfs: renditions[0]!.extinfs, target, seconds: 10, clip, format: "hls" }), `target ${target}`).toBeNull()
    }
  })

  it("never longer than an upstream target duration, whose refusal it would trip", () => {
    const over = { ...renditionOf(sixes), target: 5 }
    expect(clipSegmentSecondsOf([over])).toBe(4)
    expect(planRefusalOf({ extinfs: over.extinfs, target: 5, seconds: 12, clip: Array(10).fill(6), format: "hls" })).toMatch(/TARGETDURATION 5/)
    expect(clipSegmentSecondsOf([{ ...renditionOf(sixes), extinfs: [3, 3, 3], target: 3 }])).toBe(2)
    expect(clipSegmentSecondsOf([{ ...renditionOf(sixes), extinfs: [], target: Infinity }]), "no upstream segment to match: the shortest allowed").toBe(1)
  })
})
