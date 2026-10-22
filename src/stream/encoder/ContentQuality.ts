import { ALL_FORMATS, AudioSampleSink, Input, type Source, type VideoSample, VideoSampleSink } from "mediabunny"
import { BLACK_LEVEL, BLACK_SECONDS, blackOf, NEVER, quietOf, SILENCE_LEVEL, SILENCE_SECONDS } from "./Live.ts"

/** Seconds of an unchanged picture after which a frozen alert is raised. */
export const FROZEN_SECONDS = 2

/** The mean difference, as a fraction of full code value, at or below which a picture is the one before it: FFmpeg `freezedetect`'s -60 dB. */
export const FROZEN_LEVEL = 0.001

/** MediaConnect's content quality alerts: `black` frames, `frozen` frames and `silent` audio. */
export type ContentCondition = "black" | "frozen" | "silent"

/** A condition raised once it has lasted its seconds, and cleared by the frame or sound that ends it, `at` seconds on the source's own timeline. */
export interface ContentAlert {
  readonly condition: ContentCondition
  readonly raised: boolean
  readonly at: number
}

export interface ContentQualityOptions {
  readonly source: Source
  /** `BLACK_SECONDS`, or `NEVER`. */
  readonly blackSeconds: number
  /** `BLACK_LEVEL`. */
  readonly blackLevel: number
  /** `FROZEN_SECONDS`, or `NEVER`. */
  readonly frozenSeconds: number
  /** `FROZEN_LEVEL`. */
  readonly frozenLevel: number
  /** `SILENCE_SECONDS`, or `NEVER`. */
  readonly silenceSeconds: number
  /** dBFS: `SILENCE_LEVEL`. */
  readonly silenceLevel: number
  readonly onAlert: (alert: ContentAlert) => void
  /** Aborting stops the analysis, which then resolves. */
  readonly signal: AbortSignal
}

/** The thresholds a host spreads and overrides: `encodeLive`'s black and silence failover's, and FFmpeg `freezedetect`'s noise. */
export const CONTENT_QUALITY_DEFAULTS = {
  blackSeconds: BLACK_SECONDS,
  blackLevel: BLACK_LEVEL,
  frozenSeconds: FROZEN_SECONDS,
  frozenLevel: FROZEN_LEVEL,
  silenceSeconds: SILENCE_SECONDS,
  silenceLevel: SILENCE_LEVEL
} as const satisfies Partial<ContentQualityOptions>

/** One condition over frames or sounds read in order: whether it holds on the one from `at` to `end`, its run begun at `from`. */
const watchOf = (condition: ContentCondition, seconds: number, onAlert: (alert: ContentAlert) => void) => {
  let since: number | undefined
  let raised = false
  return (holds: boolean, from: number, at: number, end: number) => {
    if (!holds) {
      if (raised) onAlert({ condition, raised: false, at })
      since = undefined
      raised = false
      return
    }
    since ??= from
    if (!raised && end - since >= seconds) {
      raised = true
      onAlert({ condition, raised: true, at: since + seconds })
    }
  }
}

/** The first plane of `sample`, its rows packed: luma for a YUV picture, the interleaved pixels of an RGB one. */
const planeOf = async (sample: VideoSample) => {
  const bytes = new Uint8Array(sample.allocationSize())
  const [plane] = await sample.copyTo(bytes)
  if (plane === undefined || sample.format === null) return undefined
  const { height, width } = sample.visibleRect
  const rgb = sample.format.startsWith("RGB") || sample.format.startsWith("BGR")
  const row = width * (rgb ? 4 : 1) * (/P1[02]$/.test(sample.format) ? 2 : 1)
  const packed = new Uint8Array(row * height)
  for (let y = 0; y < height; y++) packed.set(bytes.subarray(plane.offset + y * plane.stride, plane.offset + y * plane.stride + row), y * row)
  return packed
}

const differenceOf = (a: Uint8Array, b: Uint8Array) => {
  if (a.length !== b.length) return Infinity
  let total = 0
  for (let at = 0; at < a.length; at++) total += Math.abs(a[at]! - b[at]!)
  return total / a.length / 255
}

/**
 * Decode `source` and report black frames, frozen frames and silent audio as MediaConnect's content quality analysis
 * does: each condition raised once it has lasted its seconds and cleared when it ends. A relay host tees its input
 * into it. Resolves when the source ends or `signal` aborts.
 */
export const contentQualityOf = async (options: ContentQualityOptions): Promise<void> => {
  const { blackLevel, blackSeconds, frozenLevel, frozenSeconds, onAlert, signal, silenceLevel, silenceSeconds } = options
  if (signal.aborted) return
  using input = new Input({ source: options.source, formats: ALL_FORMATS })
  const stop = () => input.dispose()
  signal.addEventListener("abort", stop, { once: true })
  const pictures = async () => {
    const track = blackSeconds === NEVER && frozenSeconds === NEVER ? null : await input.getPrimaryVideoTrack()
    if (track === null) return
    const black = watchOf("black", blackSeconds, onAlert)
    const frozen = watchOf("frozen", frozenSeconds, onAlert)
    let shown: { readonly plane: Uint8Array | undefined; readonly at: number } | undefined
    for await (const sample of new VideoSampleSink(track).samples()) {
      using picture = sample
      const { timestamp } = picture
      const end = timestamp + picture.duration
      if (blackSeconds !== NEVER) black(await blackOf(picture, blackLevel), timestamp, timestamp, end)
      if (frozenSeconds === NEVER) continue
      const plane = await planeOf(picture)
      const unchanged = shown?.plane !== undefined && plane !== undefined && differenceOf(plane, shown.plane) <= frozenLevel
      frozen(unchanged, shown === undefined ? timestamp : shown.at, timestamp, end)
      if (!unchanged) shown = { plane, at: timestamp }
    }
  }
  const sounds = async () => {
    const track = silenceSeconds === NEVER ? null : await input.getPrimaryAudioTrack()
    if (track === null) return
    const silent = watchOf("silent", silenceSeconds, onAlert)
    for await (const sample of new AudioSampleSink(track).samples()) {
      using sound = sample
      silent(quietOf(sound, silenceLevel), sound.timestamp, sound.timestamp, sound.timestamp + sound.duration)
    }
  }
  try {
    await Promise.all([pictures(), sounds()])
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    signal.removeEventListener("abort", stop)
  }
}
