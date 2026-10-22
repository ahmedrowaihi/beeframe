import { avFrameOf } from "./Conversions.ts"
import { sum } from "beeframe/base/Numbers"
import { ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, canEncodeAudio, Input, type InputAudioTrack, type Source } from "mediabunny"
import { FilterAPI, type Frame } from "node-av"
import { Limiter, LoudnessMeter, weightsOf } from "./Loudness.ts"
import { type AudioRendition, type AudioTrackSelection, type Clip, playedOf } from "./Encode.ts"

/** The rate a rendition is resampled to when its codec cannot encode the source's and it states none of its own. */
const RESAMPLED_RATE = 48_000

const LAYOUTS = new Map([[1, "mono"], [2, "stereo"], [4, "quad"], [6, "5.1(back)"], [8, "7.1"]])

const SILENCE_CHUNK_SECONDS = 1

interface Format {
  readonly channels: number
  readonly sampleRate: number
}

/** @internal */
export interface Sound {
  readonly open: (format: Format | undefined, end: number, clip: Pick<Clip, "speed" | "slowPal">) => void
  readonly add: (planes: ReadonlyArray<Float32Array>) => Promise<void>
  readonly end: () => Promise<void>
  /** Once the last clip has ended. */
  readonly finish: () => Promise<void>
  readonly close: () => void
}

/** @internal */
export const planesOf = (sample: AudioSample) =>
  Array.from({ length: sample.numberOfChannels }, (_, planeIndex) => {
    const plane = new Float32Array(sample.numberOfFrames)
    sample.copyTo(plane, { planeIndex, format: "f32-planar" })
    return plane
  })

/** @internal */
export const sampleOf = (planes: ReadonlyArray<Float32Array>, sampleRate: number, timestamp: number) => {
  const length = planes[0]!.length
  const data = new Float32Array(length * planes.length)
  planes.forEach((plane, channel) => data.set(plane, channel * length))
  return new AudioSample({ data, format: "f32-planar", numberOfChannels: planes.length, sampleRate, timestamp })
}

const framePlanesOf = (frame: Frame) =>
  frame.data!.map((plane) => new Float32Array(plane.buffer.slice(plane.byteOffset, plane.byteOffset + frame.nbSamples * Float32Array.BYTES_PER_ELEMENT)))

/** @internal */
export const silenceOf = (channels: number, frames: number) => Array.from({ length: channels }, () => new Float32Array(frames))

const channelsOf = (rendition: Encoded, source: Format) => {
  if (rendition.remix !== undefined) return rendition.remix.length
  return rendition.numberOfChannels === undefined ? source.channels : rendition.numberOfChannels
}

type Encoded = Pick<AudioRendition, "codec" | "quality" | "numberOfChannels" | "sampleRate" | "remix">

const encodedFormatOf = async (rendition: Encoded, source: Format): Promise<Format> => {
  const channels = channelsOf(rendition, source)
  if (rendition.sampleRate !== undefined) return { channels, sampleRate: rendition.sampleRate }
  const kept = await canEncodeAudio(rendition.codec, { numberOfChannels: channels, sampleRate: source.sampleRate })
  return { channels, sampleRate: kept ? source.sampleRate : RESAMPLED_RATE }
}

/** @internal */
export type AudioSourceOptions = Omit<ConstructorParameters<typeof AudioSampleSource>[0], "codec" | "quality" | "transform">

/**
 * `rendition`'s encoder for audio from `source`, and the format it encodes at: the rendition's own channels and rate,
 * else the source's, resampled to `RESAMPLED_RATE` where its codec cannot encode the source's (Opus at 44.1 kHz).
 * @internal
 */
export const audioSourceOf = async (rendition: Encoded, source: Format, options: AudioSourceOptions) => {
  const format = await encodedFormatOf(rendition, source)
  return { format, encoder: new AudioSampleSource({ ...options, codec: rendition.codec, quality: rendition.quality, transform: { sampleRate: format.sampleRate, numberOfChannels: format.channels } }) }
}

const panOf = (remix: ReadonlyArray<ReadonlyArray<number>>, input: Format) => {
  for (const row of remix) {
    if (row.length !== input.channels) throw new Error(`a remix row states ${row.length} gains for an input of ${input.channels} channels`)
  }
  return `pan=${remix.length}c|${remix.map((row, out) => `c${out}=${row.map((gain, at) => `${gain}*c${at}`).join("+")}`).join("|")}`
}

const graphOf = (rendition: AudioRendition, input: Format, channels: number, sampleRate: number) => {
  if (rendition.remix !== undefined) return `${panOf(rendition.remix, input)},aformat=sample_fmts=fltp:sample_rates=${sampleRate}`
  if (channels === input.channels) return sampleRate === input.sampleRate ? undefined : `aformat=sample_fmts=fltp:sample_rates=${sampleRate}`
  const layout = LAYOUTS.get(channels)
  if (layout === undefined) throw new Error(`no default layout mixes ${input.channels} channels into ${channels}: state a remix`)
  return `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=${layout}`
}

/** Slow PAL's speed-up of a clip played `speed` times as fast, its pitch kept by `atempo` or raised by resampling. */
const speededOf = ({ slowPal, speed }: Pick<Clip, "speed" | "slowPal">, input: Format) => {
  if (slowPal === undefined || speed === 1) return undefined
  return slowPal.audio === "pitch-corrected" ? `atempo=${speed}` : `asetrate=${input.sampleRate * speed},aresample=${input.sampleRate}`
}

/** Where a sound's encoder goes, and what holds its feed back: each sample is fed once `paced` its second on the output's timeline. @internal */
export interface SoundTrack {
  readonly options: AudioSourceOptions
  readonly add: (encoder: AudioSampleSource) => void
  readonly paced: (seconds: number) => Promise<void>
  /** Spans of the output timeline played as silence, avail blanking's breaks. */
  readonly blanks: ReadonlyArray<{ readonly start: number; readonly end: number }>
}

/** A clip's planes through its speed-up, remix and resampling into `channels` at `sampleRate`, each handed to `emit`. */
const mixerOf = (rendition: AudioRendition, channels: number, sampleRate: number, emit: (planes: ReadonlyArray<Float32Array>) => Promise<void>) => {
  let clip: { readonly input: Format; readonly graph: FilterAPI | undefined; fed: number } | undefined
  const drained = async (frames: ReadonlyArray<Frame>) => {
    for (const frame of frames) {
      using held = frame
      await emit(framePlanesOf(held))
    }
  }
  return {
    open: (format: Format | undefined, played: Pick<Clip, "speed" | "slowPal">) => {
      if (format === undefined) return
      const graph = [speededOf(played, format), graphOf(rendition, format, channels, sampleRate)].filter((step) => step !== undefined).join(",")
      clip = { input: format, graph: graph === "" ? undefined : FilterAPI.create(graph, {}), fed: 0 }
    },
    add: async (planes: ReadonlyArray<Float32Array>) => {
      if (clip === undefined) return
      if (clip.graph === undefined) return emit(planes)
      using sample = sampleOf(planes, clip.input.sampleRate, clip.fed / clip.input.sampleRate)
      clip.fed += planes[0]!.length
      using frame = await avFrameOf(sample)
      await drained(await clip.graph.processAll(frame))
    },
    drain: async () => {
      const graph = clip?.graph
      clip = undefined
      if (graph === undefined) return
      try {
        await drained(await graph.processAll(null))
      } finally {
        graph.close()
      }
    },
    close: () => {
      clip?.graph?.close()
      clip = undefined
    }
  }
}

/** The gain, in dB, a loudness-normalised rendition is encoded at, and the true peak, in dBTP, its limiter holds it under. @internal */
export interface LoudnessGain {
  readonly gain: number
  readonly truePeak: number
}

/** @internal */
export const soundOf = async (rendition: AudioRendition, source: Format, track: SoundTrack, gain: LoudnessGain | undefined): Promise<Sound> => {
  const { encoder, format: { channels, sampleRate } } = await audioSourceOf(rendition, source, track.options)
  track.add(encoder)
  let [written, encoded, limit, closed] = [0, 0, 0, false]
  const limiter = gain === undefined ? undefined : new Limiter(channels, sampleRate, 10 ** (gain.gain / 20), 10 ** (gain.truePeak / 20))
  const encoding = async (planes: ReadonlyArray<Float32Array>) => {
    if (planes[0]!.length === 0) return
    using sample = sampleOf(planes, sampleRate, encoded / sampleRate)
    await encoder.add(sample)
    encoded += planes[0]!.length
  }
  const emit = async (planes: ReadonlyArray<Float32Array>) => {
    const frames = Math.min(planes[0]!.length, limit - written)
    if (frames <= 0) return
    await track.paced(written / sampleRate)
    const cut = planes.map((plane) => plane.subarray(0, frames))
    for (const { end, start } of track.blanks) {
      const [from, to] = [Math.max(0, Math.round(start * sampleRate) - written), Math.min(frames, Math.round(end * sampleRate) - written)]
      if (from < to) for (const [at, plane] of cut.entries()) cut[at] = plane.slice().fill(0, from, to)
    }
    written += frames
    await encoding(limiter === undefined ? cut : limiter.push(cut))
  }
  const mixer = mixerOf(rendition, channels, sampleRate, emit)
  return {
    open: (format, end, played) => {
      limit = Math.round(end * sampleRate)
      mixer.open(format, played)
    },
    add: mixer.add,
    end: async () => {
      await mixer.drain()
      while (written < limit) await emit(silenceOf(channels, Math.min(limit - written, SILENCE_CHUNK_SECONDS * sampleRate)))
    },
    finish: async () => {
      if (limiter !== undefined) await encoding(limiter.flush())
    },
    close: () => {
      if (closed) return
      closed = true
      mixer.close()
      encoder.close()
    }
  }
}

/** A rendition's sound, as `soundOf` makes it from its tracks, remix, rate and clips, measured by BS.1770-4 rather than encoded. @internal */
export const meteredOf = async (rendition: AudioRendition, source: Format) => {
  const { channels, sampleRate } = await encodedFormatOf(rendition, source)
  const meter = new LoudnessMeter(sampleRate, weightsOf(channels))
  let [written, limit] = [0, 0]
  const mixer = mixerOf(rendition, channels, sampleRate, async (planes) => {
    const frames = Math.min(planes[0]!.length, limit - written)
    if (frames <= 0) return
    meter.add(planes.map((plane) => plane.subarray(0, frames)))
    written += frames
  })
  const sound: Sound = {
    open: (format, end, played) => {
      limit = Math.round(end * sampleRate)
      mixer.open(format, played)
    },
    add: mixer.add,
    end: mixer.drain,
    finish: async () => {},
    close: mixer.close
  }
  return { sound, loudness: () => meter.result() }
}

const formatOf =async (track: InputAudioTrack): Promise<Format> => ({ channels: await track.getNumberOfChannels(), sampleRate: await track.getSampleRate() })

/** An external audio file's input, opened once per `Source` and held open while the source lives, as every clip reads it. */
const externals = new WeakMap<Source, Input>()

const externalOf = (source: Source) => {
  const input = externals.get(source) ?? new Input({ source, formats: ALL_FORMATS })
  externals.set(source, input)
  return input
}

/** @internal */
export const audioTrackOf = async (input: Input, selection: AudioTrackSelection): Promise<InputAudioTrack | null> => {
  if (selection === "primary") return input.getPrimaryAudioTrack()
  if ("source" in selection) return audioTrackOf(externalOf(selection.source), selection.track)
  const tracks = await input.getAudioTracks()
  if ("index" in selection) return tracks[selection.index] ?? null
  if ("pid" in selection) {
    for (const track of tracks) if ((await track.getContainerId()) === selection.pid) return track
    return null
  }
  for (const track of tracks) if ((await track.getLanguageCode()) === selection.language) return track
  return audioTrackOf(input, selection.otherwise)
}

/** The tracks `selections` name in `input` and their channels together, or `undefined` when one is missing. @internal */
export const selectedOf = async (input: Input, selections: ReadonlyArray<AudioTrackSelection>) => {
  const tracks: Array<InputAudioTrack> = []
  for (const selection of selections) {
    const track = await audioTrackOf(input, selection)
    if (track === null) return undefined
    tracks.push(track)
  }
  const formats = await Promise.all(tracks.map(formatOf))
  if (new Set(formats.map(({ sampleRate }) => sampleRate)).size > 1) throw new Error(`the audio tracks a rendition joins differ in sample rate (${formats.map(({ sampleRate }) => sampleRate).join(", ")})`)
  return { tracks, formats, format: { channels: sum(formats.map(({ channels }) => channels)), sampleRate: formats[0]!.sampleRate } }
}

/** A track's planes over `clip`, from its start, a gap before a sample filled with silence. */
const clipPlanesOf = async function*(track: InputAudioTrack, format: Format, clip: Clip, signal: AbortSignal) {
  const length = Math.round((clip.end - clip.start) * format.sampleRate)
  let consumed = 0
  for await (const sample of new AudioSampleSink(track).samples(clip.start, clip.end)) {
    using held = sample
    signal.throwIfAborted()
    const at = Math.round((held.timestamp - clip.start) * format.sampleRate)
    if (at > consumed) {
      yield silenceOf(format.channels, Math.min(at, length) - consumed)
      consumed = Math.min(at, length)
    }
    const [from, to] = [consumed - at, Math.min(held.numberOfFrames, length - at)]
    if (to <= from) continue
    yield planesOf(held).map((plane) => plane.subarray(from, to))
    consumed = at + to
  }
}

/** Each stream's channels side by side, in order, a stream that has ended silence beside those that have not. */
interface Joining {
  planes: ReadonlyArray<Float32Array>
  done: boolean
}

const joinedPlanesOf = async function*(streams: ReadonlyArray<{ readonly channels: number; readonly planes: AsyncIterator<ReadonlyArray<Float32Array>> }>) {
  const held = streams.map(({ channels }): Joining => ({ planes: silenceOf(channels, 0), done: false }))
  while (true) {
    for (const [at, part] of held.entries()) {
      while (!part.done && part.planes[0]!.length === 0) {
        const next = await streams[at]!.planes.next()
        if (next.done === true) part.done = true
        else part.planes = next.value
      }
    }
    const lengths = held.flatMap(({ planes }) => (planes[0]!.length > 0 ? [planes[0]!.length] : []))
    if (lengths.length === 0) return
    const frames = Math.min(...lengths)
    yield held.flatMap((part, at) => {
      if (part.planes[0]!.length === 0) return silenceOf(streams[at]!.channels, frames)
      const taken = part.planes.map((plane) => plane.subarray(0, frames))
      part.planes = part.planes.map((plane) => plane.subarray(frames))
      return taken
    })
  }
}

/** The sounds made from one selection of tracks. @internal */
export interface SoundGroup {
  readonly selections: ReadonlyArray<AudioTrackSelection>
  readonly sounds: ReadonlyArray<Sound>
}

/** @internal */
export const encodeAudio = async (clips: ReadonlyArray<Clip>, groups: ReadonlyArray<SoundGroup>, signal: AbortSignal) => {
  for (const clip of clips) {
    signal.throwIfAborted()
    await Promise.all(groups.map(async ({ selections, sounds }) => {
      const selected = await selectedOf(clip.input, selections)
      for (const sound of sounds) sound.open(selected?.format, clip.offset + playedOf(clip), clip)
      if (selected !== undefined) {
        const streams = selected.tracks.map((track, at) => clipPlanesOf(track, selected.formats[at]!, clip, signal))
        const planes = streams.length === 1 ? streams[0]! : joinedPlanesOf(streams.map((each, at) => ({ channels: selected.formats[at]!.channels, planes: each })))
        for await (const each of planes) for (const sound of sounds) await sound.add(each)
      }
      for (const sound of sounds) await sound.end()
    }))
  }
  for (const { sounds } of groups) for (const sound of sounds) await sound.finish()
}
