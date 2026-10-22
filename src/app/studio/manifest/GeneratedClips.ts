import { clipCodecOf, type UpstreamRendition, unmatchedOf } from "beeframe/breaks/Clips"
import type { Infer } from "beeframe/schema/Schema"
import {
  type Clip,
  type Codec as Codecs,
  type FrameRate as FrameRates,
  type Rendition as Renditions,
  SegmentSeconds,
  type StreamSpec
} from "beeframe/spec/media/Spec"

type Codec = Infer<typeof Codecs>
type FrameRate = Infer<typeof FrameRates>
type Rendition = Infer<typeof Renditions>

const HEIGHTS: ReadonlyArray<readonly [Rendition, number]> = [["144p", 144], ["360p", 360], ["720p", 720], ["1080p", 1080], ["2160p", 2160]]
const RATES: ReadonlyArray<readonly [FrameRate, number]> = [["24000:1001", 23.976], ["25", 25], ["30000:1001", 29.97], ["50", 50], ["60000:1001", 59.94]]

/** What an upstream that declares no resolution and no frame rate is laddered as. */
const UNKNOWN_RENDITION: Rendition = "720p"
const UNKNOWN_RATE: FrameRate = "25"

const nearest = <A>(options: ReadonlyArray<readonly [A, number]>, value: number): A =>
  options.reduce((best, option) => (Math.abs(option[1] - value) < Math.abs(best[1] - value) ? option : best))[0]

/**
 * The generated clips nearest the upstream: one per clip codec its video renditions play, a rendition per
 * height, its first frame rate. A rendition stating no codec or height adds no rung, so only what the
 * upstream declared is laddered; when none states any, the default rendition is the whole ladder.
 */
export const defaultClips = (renditions: ReadonlyArray<UpstreamRendition>): ReadonlyArray<Clip> => {
  const video = renditions.filter(({ codecs, kind }) => kind !== "audio" && unmatchedOf(kind, codecs) === null)
  const rate = video.find(({ facts }) => facts.frameRate !== null && facts.frameRate !== "vfr")?.facts.frameRate
  const frameRate = rate === undefined ? UNKNOWN_RATE : nearest(RATES, Number(rate))
  const heights = new Map<Codec, Set<Rendition>>()
  for (const { codecs, height } of video) {
    const codec = clipCodecOf(codecs)
    if (codec === null || height === null) continue
    heights.set(codec, (heights.get(codec) ?? new Set()).add(nearest(HEIGHTS, height)))
  }
  if (heights.size === 0) return [{ codec: "avc1", renditions: [UNKNOWN_RENDITION], frameRate }]
  return [...heights].map(([codec, set]) => {
    const [first, ...rest] = [...set].sort((a, b) => parseInt(a) - parseInt(b))
    return { codec, renditions: [first!, ...rest], frameRate }
  })
}

/**
 * The allowed segment length nearest the upstream's median segment, never longer than an upstream target duration (RFC 8216bis 4.4.3.1);
 * the shortest allowed when the upstream lists no segment to match, or none is short enough.
 */
const clipSegmentSecondsOf = (renditions: ReadonlyArray<UpstreamRendition>): Infer<typeof SegmentSeconds> => {
  const extinfs = renditions.flatMap(({ extinfs }) => extinfs).sort((a, b) => a - b)
  const median = extinfs[Math.floor(extinfs.length / 2)]
  const target = Math.min(...renditions.map(({ target }) => target))
  const allowed = SegmentSeconds.literals.filter((seconds) => seconds <= target)
  const [shortest, ...longer] = allowed.length === 0 ? SegmentSeconds.literals : allowed
  if (median === undefined || allowed.length === 0) return shortest
  return longer.reduce((best, seconds) => (Math.abs(seconds - median) < Math.abs(best - median) ? seconds : best), shortest)
}

/** What a clip's renditions make of its audio: a track of its own, muxed into the video, or none. */
const audioOf = (renditions: ReadonlyArray<UpstreamRendition>): "demuxed" | "muxed" | "video-only" => {
  if (renditions.some(({ kind }) => kind === "audio")) return "demuxed"
  return renditions.some(({ kind }) => kind === "muxed") ? "muxed" : "video-only"
}

/** A clip is packaged as the video it is spliced beside, since a decoder cannot change container at a break. */
export const clipStreamOf = (clip: Clip, renditions: ReadonlyArray<UpstreamRendition>): StreamSpec => ({
  codec: clip.codec,
  renditions: clip.renditions,
  frameRate: clip.frameRate,
  audio: audioOf(renditions),
  dynamicRange: "sdr",
  container: (renditions.find(({ kind }) => kind !== "audio") ?? renditions[0]!).container,
  addressing: "segmented",
  drm: null,
  subtitles: null,
  segmentSeconds: clipSegmentSecondsOf(renditions),
  live: null
})

/** A generated stream's own clip: nothing its decoder was set up for changes at the break, its container least of all. */
export const generatedClipOf = (stream: StreamSpec): StreamSpec => ({
  codec: stream.codec,
  renditions: stream.renditions,
  frameRate: stream.frameRate,
  audio: stream.audio,
  dynamicRange: stream.dynamicRange,
  container: stream.container,
  addressing: "segmented",
  drm: null,
  subtitles: null,
  segmentSeconds: stream.segmentSeconds,
  live: null
})
