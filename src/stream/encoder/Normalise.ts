import { ALL_FORMATS, type AudioSample, AudioSampleSink, BufferSource, BufferTarget, Input, type InputAudioTrack, Mp4OutputFormat, Output, type Source, type Target, TargetWriter } from "mediabunny"
import { audioSourceOf, planesOf, sampleOf } from "./Audio.ts"
import { bytesOf, CREATION_TIME } from "./Conversions.ts"
import type { AudioRendition } from "./Encode.ts"
import { Limiter, type Loudness, LoudnessMeter, weightsOf } from "./Loudness.ts"

/** EBU R 128's tolerance on a programme normalised to its target, in LU. */
export const LOUDNESS_TOLERANCE = 0.5

/** Encodes `normalise` tries before it gives up on reaching the target, each correcting the last one's measured error. */
export const ATTEMPTS = 4

export interface NormaliseOptions {
  readonly source: Source
  /** The codec, quality and rate to write, an mp4 of the source's channels; the rate as `encode` decides it. */
  readonly rendition: Omit<AudioRendition, "numberOfChannels" | "remix" | "container">
  /** Integrated loudness to reach, in LUFS: `EBU_R128` or `ATSC_A85`. */
  readonly loudness: number
  /** The true-peak level no sample of the result may exceed, in dBTP: `EBU_R128_TRUE_PEAK` or `ATSC_A85_TRUE_PEAK`. */
  readonly truePeak: number
  readonly target: Target
  readonly signal: AbortSignal
}

export interface Normalised {
  readonly measured: Loudness
  readonly written: Loudness
  /** The gain applied before the limiter, in dB. */
  readonly gain: number
}

const audioOf = async (input: Input) => {
  const track = await input.getPrimaryAudioTrack()
  if (track === null) throw new Error("no audio track")
  return track
}

const loudnessOf = async (track: InputAudioTrack, signal: AbortSignal) => {
  const meter = new LoudnessMeter(await track.getSampleRate(), weightsOf(await track.getNumberOfChannels()))
  for await (const sample of new AudioSampleSink(track).samples()) {
    signal.throwIfAborted()
    meter.add(planesOf(sample))
    sample.close()
  }
  return meter.result()
}

/** The loudness of a source's primary audio track, decoded whole (ITU-R BS.1770-4, EBU Tech 3342). */
export const measureLoudness = async (source: Source, signal: AbortSignal): Promise<Loudness> => {
  using input = new Input({ source, formats: ALL_FORMATS })
  return await loudnessOf(await audioOf(input), signal)
}

const gainedTo = async (track: InputAudioTrack, options: NormaliseOptions, gain: number, ceiling: number, target: Target) => {
  const numberOfChannels = await track.getNumberOfChannels()
  const sampleRate = await track.getSampleRate()
  const { rendition } = options
  const output = new Output({ format: new Mp4OutputFormat(), target })
  output.setMetadataTags({ creationTime: CREATION_TIME })
  const { encoder: audio } = await audioSourceOf(rendition, { channels: numberOfChannels, sampleRate }, {})
  output.addAudioTrack(audio)
  try {
    await output.start()
    const start = await track.getFirstTimestamp()
    const limiter = new Limiter(numberOfChannels, sampleRate, 10 ** (gain / 20), 10 ** (ceiling / 20))
    let frames = 0
    const add = async (planes: ReadonlyArray<Float32Array>) => {
      const length = planes[0]!.length
      if (length === 0) return
      using sample = sampleOf(planes, sampleRate, start + frames / sampleRate)
      await audio.add(sample)
      frames += length
    }
    for await (const sample of new AudioSampleSink(track).samples()) {
      options.signal.throwIfAborted()
      const planes = planesOf(sample)
      sample.close()
      await add(limiter.push(planes))
    }
    await add(limiter.flush())
    audio.close()
    await output.finalize()
  } catch (error) {
    audio.close()
    await output.cancel()
    throw error
  }
}

const writtenTo = async (bytes: Uint8Array, target: Target) => {
  const writer = new TargetWriter(target)
  writer.write(bytes)
  await writer.close()
}

/**
 * Normalise a source's audio to `loudness` with its true peak at or below `truePeak`: measure it, apply
 * the gain that reaches the target, and limit the true peaks the gain pushes past the ceiling, then
 * measure what the encoder wrote. An encode that misses the target by more than `LOUDNESS_TOLERANCE`,
 * or whose codec overshoots the ceiling, is tried again with the error taken off, up to `ATTEMPTS`
 * times; the rendition that meets both is written to `target`.
 *
 * @throws when no attempt meets both, or the source is silent.
 */
export const normalise = async (options: NormaliseOptions): Promise<Normalised> => {
  using input = new Input({ source: options.source, formats: ALL_FORMATS })
  const track = await audioOf(input)
  const measured = await loudnessOf(track, options.signal)
  if (!Number.isFinite(measured.integrated)) throw new Error("silence has no loudness to normalise")
  let gain = options.loudness - measured.integrated
  let ceiling = options.truePeak
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const candidate = new BufferTarget()
    await gainedTo(track, options, gain, ceiling, candidate)
    const bytes = bytesOf(candidate)
    const written = await measureLoudness(new BufferSource(bytes), options.signal)
    if (Math.abs(written.integrated - options.loudness) <= LOUDNESS_TOLERANCE && written.truePeak <= options.truePeak) {
      await writtenTo(bytes, options.target)
      return { measured, written, gain }
    }
    gain += options.loudness - written.integrated
    ceiling -= Math.max(0, written.truePeak - options.truePeak)
  }
  throw new Error(`no encode in ${ATTEMPTS} reached ${options.loudness} LUFS ±${LOUDNESS_TOLERANCE} under ${options.truePeak} dBTP`)
}

interface LiveLoudnessTarget {
  readonly loudness: number
  readonly truePeak: number
  readonly windowSeconds: number
  readonly maxGain: number
}

/**
 * Live loudness correction: each push is measured, before its gain, into a running BS.1770-4 meter over the last
 * `windowSeconds`, the gain that brings that gated loudness to `loudness` (within `maxGain` dB either way, and held
 * while the window is below the gate) ramped across the push from the last one's, and the true peaks it pushes past
 * `truePeak` limited. Every sample pushed comes back as long, at its own timestamp, its sound `latency` frames late.
 *
 * @internal
 */
export class LiveNormaliser {
  readonly latency: number
  readonly numberOfChannels: number
  readonly sampleRate: number
  private readonly target: LiveLoudnessTarget
  private readonly meter: LoudnessMeter
  private readonly limiter: Limiter
  private gain = 0

  constructor(numberOfChannels: number, sampleRate: number, target: LiveLoudnessTarget) {
    this.numberOfChannels = numberOfChannels
    this.sampleRate = sampleRate
    this.target = target
    this.meter = new LoudnessMeter(sampleRate, weightsOf(numberOfChannels))
    this.limiter = new Limiter(numberOfChannels, sampleRate, 1, 10 ** (target.truePeak / 20))
    this.latency = this.limiter.latency
    this.limiter.push(Array.from({ length: numberOfChannels }, () => new Float32Array(this.latency)))
  }

  push(sample: AudioSample): AudioSample {
    const { loudness, maxGain, windowSeconds } = this.target
    const planes = planesOf(sample)
    this.meter.add(planes)
    const measured = this.meter.recent(windowSeconds)
    const from = this.gain
    if (Number.isFinite(measured)) this.gain = Math.max(-maxGain, Math.min(maxGain, loudness - measured))
    const frames = sample.numberOfFrames
    const limited = this.limiter.push(planes.map((plane) => plane.map((value, at) => value * 10 ** ((from + ((this.gain - from) * (at + 1)) / frames) / 20))))
    return sampleOf(limited, this.sampleRate, sample.timestamp)
  }
}
