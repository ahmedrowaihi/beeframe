import { EncodedPacketSink, type InputVideoTrack, Mp4OutputFormat, NullTarget, Output, Quality, type VideoSample, VideoSampleSink, VideoSampleSource } from "mediabunny"
import { REPRODUCIBLE, reproducibleControlsOf } from "./Coding.ts"
import "./Conversions.ts"

/** A stretch of the source, from one measured key frame to the next, and `bitrate`: what predicting it costs, in bits per second. */
export interface ComplexityPoint {
  readonly start: number
  readonly end: number
  readonly bitrate: number
}

export interface CurveOptions {
  /** A video track of an `Input` the caller keeps open. */
  readonly track: InputVideoTrack
  /** The analysis encodes' height, never above the source's. */
  readonly height: number
  /** How many frames after each key frame are predicted. */
  readonly frames: number
  /** The analysis encodes' CRF, on x264's scale. */
  readonly crf: number
  /** The least seconds between two measured key frames. */
  readonly interval: number
  /** How many points are read and encoded at once, so a remote source's round trips overlap. */
  readonly concurrency: number
  readonly signal: AbortSignal
}

export const COMPLEXITY_DEFAULTS = { frames: 3, crf: 23, interval: 1, concurrency: 8 } as const

/** Bits per second x264 at `ultrafast` spends on the frames after the first of `samples`, which it codes as a key frame. */
const predictedBitrateOf = async (samples: ReadonlyArray<VideoSample>, height: number, crf: number) => {
  let bits = 0
  const source = new VideoSampleSource({
    codec: "avc",
    quality: new Quality({ quantizer: crf }),
    keyFrameInterval: Number.MAX_SAFE_INTEGER,
    hardwareAcceleration: REPRODUCIBLE,
    sizeChangeBehavior: "passThrough",
    transform: { height },
    encoderControls: reproducibleControlsOf("avc", { preset: "ultrafast" }, REPRODUCIBLE),
    onEncodedPacket: (packet) => {
      if (packet.type !== "key") bits += packet.byteLength * 8
    }
  })
  const output = new Output({ format: new Mp4OutputFormat(), target: new NullTarget() })
  output.addVideoTrack(source)
  await output.start()
  for (const sample of samples) await source.add(sample)
  await output.finalize()
  const [first, last] = [samples[1]!, samples.at(-1)!]
  return bits / (last.timestamp + last.duration - first.timestamp)
}

const pooled = async <A, B>(items: ReadonlyArray<A>, concurrency: number, f: (item: A) => Promise<B>): Promise<ReadonlyArray<B>> => {
  const results: Array<B> = []
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const at = next++
      results[at] = await f(items[at]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return results
}

/**
 * The source's complexity as a curve, cheaply: at the first key frame, then at the first key frame at least `interval`
 * seconds after the one before, that key frame and the `frames` after it are decoded, scaled to `height` and encoded by
 * x264 at `ultrafast` and `crf`, and the bits it spends predicting those frames from the key frame stand for the source
 * until the next point. What costs bits to reach a VMAF is what an encoder cannot predict at the height scored: grain
 * redrawn every frame, which a smaller picture averages away, not detail that holds still or moves as a whole, which
 * the encoder predicts (`docs/per-title.md`). Nothing between is decoded. `concurrency` points are read and encoded at
 * once, and the curve is the same at any; a `UrlSource` overlaps them only with `parallelism` of at least
 * `concurrency`, and reads sparsely with `prefetchProfile: "fileSystem"`.
 */
export const complexityCurveOf = async (options: CurveOptions): Promise<ReadonlyArray<ComplexityPoint>> => {
  const { track } = options
  const height = Math.min(options.height, await track.getDisplayHeight())
  const packets = new EncodedPacketSink(track)
  const sink = new VideoSampleSink(track)
  const duration = await track.computeDuration()
  const keys: Array<number> = []
  let key = await packets.getFirstPacket({ metadataOnly: true })
  while (key !== null) {
    options.signal.throwIfAborted()
    keys.push(key.timestamp)
    const after = await packets.getKeyPacket(key.timestamp + options.interval, { metadataOnly: true })
    key = after === null || after.timestamp <= key.timestamp ? await packets.getNextKeyPacket(key, { metadataOnly: true }) : after
  }
  const bitrates = await pooled(keys, options.concurrency, async (start) => {
    options.signal.throwIfAborted()
    const samples: Array<VideoSample> = []
    try {
      for await (const sample of sink.samples(start)) {
        samples.push(sample)
        if (samples.length > options.frames) break
      }
      return samples.length > 1 ? await predictedBitrateOf(samples, height, options.crf) : undefined
    } finally {
      for (const sample of samples) sample.close()
    }
  })
  const measured = keys.flatMap((start, at) => (bitrates[at] === undefined ? [] : [{ start, bitrate: bitrates[at] }]))
  if (measured.length === 0) throw new Error("cannot analyse complexity: no key frame has a frame after it")
  return measured.map(({ bitrate, start }, at) => ({ start, end: measured[at + 1]?.start ?? duration, bitrate }))
}
