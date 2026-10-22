import { EPSILON, sum } from "beeframe/base/Numbers"
import {
  ALL_FORMATS,
  BufferTarget,
  type ClosedCaptionBytePair,
  CmafOutputFormat,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  getInitSegmentTracks,
  HlsOutputFormat,
  Input,
  iterateIsobmffBoxes,
  type InputAudioTrack,
  type InputVideoTrack,
  Output,
  PathedTarget,
  renumberFragments,
  type SegmentedOutputFormatOptions,
  type SegmentPart,
  type Source,
  type Target
} from "mediabunny"
import { rollUpLine } from "./Captions.ts"
import type { Cue } from "./Cues.ts"

/** What a progressive source is cut to: a segment opens at the first sync sample on or after each multiple of it. */
export const PROGRESSIVE_SEGMENT_SECONDS = 6

/** Which of a file's tracks one rendition carries: `muxed` is its video and its audio in one segment. */
export type WrittenKind = "video" | "audio" | "muxed"

/**
 * What a written segment carries beyond its samples: CEA-608 roll-up `captions` in the video (each in the
 * first frame at or after its time), and CMAF chunks of about `partSeconds` for low latency.
 */
export interface Writing {
  readonly captions: ReadonlyArray<Cue>
  readonly partSeconds: number | null
}

export const PLAIN_WRITING: Writing = { captions: [], partSeconds: null }

/**
 * MPEG-4 sequence numbers of segment `n`'s fragments: each chunk counts on from the one before, and a
 * segment leaves room for this many, so numbers rise through the track whatever a rendition's part count.
 */
const FRAGMENTS_PER_SEGMENT = 1000

interface Tracks {
  readonly video: InputVideoTrack | null
  readonly audio: InputAudioTrack | null
}

const tracksOf = async (input: Input, kind: WrittenKind): Promise<Tracks> => ({
  video: kind === "audio" ? null : await input.getPrimaryVideoTrack(),
  audio: kind === "video" ? null : await input.getPrimaryAudioTrack()
})

/** A track's packets in decode order from the sync sample at `start` up to the next one at or after `end`, none before `start`. */
const packetsIn = async (track: InputVideoTrack | InputAudioTrack, start: number, end: number) => {
  const sink = new EncodedPacketSink(track)
  const first = await sink.getKeyPacket(start)
  if (first === null) throw new Error(`no sync sample at ${start}s`)
  const packets: Array<EncodedPacket> = []
  for await (const packet of sink.packets(first)) {
    if (packet.type === "key" && packet.timestamp >= end - EPSILON) break
    if (track.isAudioTrack() && packet.timestamp < start - EPSILON) continue
    packets.push(packet)
  }
  return packets
}

const codecOf = async <C>(track: { getCodec(): Promise<C | null> }): Promise<C> => {
  const codec = await track.getCodec()
  if (codec === null) throw new Error("a track has no identifiable codec")
  return codec
}

/**
 * The roll-up pairs due at each video packet: a cue rides in the first frame shown at or after it, whatever the decode order,
 * or the segment's last when none is.
 * `null` for a segment no cue falls in, whose track then declares no captions: the fork refuses a declaration no packet backs.
 */
const captionsAt = (packets: ReadonlyArray<EncodedPacket>, cues: ReadonlyArray<Cue>, start: number, end: number) => {
  const due = new Map<EncodedPacket, Array<ClosedCaptionBytePair>>()
  const last = packets.at(-1)
  for (const cue of cues) {
    if (last === undefined || cue.timestamp < start - EPSILON || cue.timestamp >= end - EPSILON) continue
    const carrier = packets.reduce<EncodedPacket | undefined>(
      (first, packet) => (packet.timestamp >= cue.timestamp - EPSILON && (first === undefined || packet.timestamp < first.timestamp) ? packet : first),
      undefined
    ) ?? last
    due.set(carrier, [...(due.get(carrier) ?? []), ...rollUpLine(cue.text)])
  }
  return due.size === 0 ? null : due
}

/** @internal */
export interface Feed {
  readonly packets: ReadonlyArray<EncodedPacket>
  readonly add: (packet: EncodedPacket, first: boolean) => Promise<void>
}

const videoFeed = async (
  output: Output,
  track: InputVideoTrack,
  packets: ReadonlyArray<EncodedPacket>,
  captions: ReadonlyMap<EncodedPacket, ReadonlyArray<ClosedCaptionBytePair>> | null
): Promise<Feed> => {
  const source = new EncodedVideoPacketSource(await codecOf(track))
  const options: NonNullable<Parameters<typeof output.addVideoTrack>[1]> = { parameterSets: "outOfBand" }
  if (captions !== null) options.closedCaptions = { channels: ["CC1"], announceInManifest: false }
  output.addVideoTrack(source, options)
  const decoderConfig = outOfBandOf(await track.getDecoderConfig())
  return {
    packets,
    add: (packet, first) => {
      const metadata: NonNullable<Parameters<typeof source.add>[1]> = {}
      if (first && decoderConfig !== null) metadata.decoderConfig = decoderConfig
      const pairs = captions?.get(packet)
      if (pairs !== undefined) metadata.closedCaptions = [...pairs]
      return source.add(packet, metadata)
    }
  }
}

/**
 * A config whose record holds the parameter sets, named `avc1` as its sample entry is: the fork names an AVC entry by
 * the codec string's prefix even when the sets are kept out of band, as `hvc1` already is for HEVC.
 */
const outOfBandOf = (config: VideoDecoderConfig | null) =>
  config === null || config.description === undefined || !config.codec.startsWith("avc3") ? config : { ...config, codec: `avc1${config.codec.slice(4)}` }

const audioFeed = async (output: Output, track: InputAudioTrack, packets: ReadonlyArray<EncodedPacket>): Promise<Feed> => {
  const source = new EncodedAudioPacketSource(await codecOf(track))
  output.addAudioTrack(source)
  const decoderConfig = await track.getDecoderConfig()
  return { packets, add: (packet, first) => source.add(packet, first && decoderConfig !== null ? { decoderConfig } : undefined) }
}

/**
 * Timestamp order across the tracks, or the muxer buffers one track whole before it can close a fragment.
 *
 * @internal
 */
export const interleaved = async (feeds: ReadonlyArray<Feed>) => {
  const at = feeds.map(() => 0)
  for (;;) {
    let next = -1
    for (const [position, feed] of feeds.entries()) {
      const packet = feed.packets[at[position]!]
      if (packet === undefined) continue
      if (next === -1 || packet.timestamp < feeds[next]!.packets[at[next]!]!.timestamp) next = position
    }
    if (next === -1) return
    await feeds[next]!.add(feeds[next]!.packets[at[next]!]!, at[next] === 0)
    at[next]! += 1
  }
}

type Box = ReturnType<typeof iterateIsobmffBoxes> extends Iterable<infer B> ? B : never

const childrenOf = (bytes: Uint8Array, parent: Box | undefined) =>
  [...iterateIsobmffBoxes(bytes, parent && parent.start + parent.headerSize, parent && parent.start + parent.size)]

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** `tfhd`'s track_ID, after the version and flags. */
const tfhdTrackIdOf = (bytes: Uint8Array, tfhd: Box) => viewOf(bytes).getUint32(tfhd.start + tfhd.headerSize + 4)

/**
 * A segment written in an Output of its own, moved onto the timeline of the init served for every segment: the writer
 * shifts a decode timeline that starts below zero and states the shift in its init's `elst`, and only the Output
 * holding the track's first sample sees that start.
 */
const onInitOf = (segment: Uint8Array, own: Uint8Array, served: Uint8Array) => {
  const editsOf = (init: Uint8Array) => new Map(getInitSegmentTracks(init).map(({ trackId, editMediaTime }) => [trackId, editMediaTime]))
  const [theirs, ours] = [editsOf(own), editsOf(served)]
  const deltaOf = (trackId: number) => (ours.get(trackId) ?? 0) - (theirs.get(trackId) ?? 0)
  const out = new Uint8Array(segment)
  const view = viewOf(out)
  for (const moof of childrenOf(out, undefined).filter(({ type }) => type === "moof")) {
    for (const traf of childrenOf(out, moof).filter(({ type }) => type === "traf")) {
      const boxes = childrenOf(out, traf)
      const tfhd = boxes.find(({ type }) => type === "tfhd")
      const tfdt = boxes.find(({ type }) => type === "tfdt")
      if (tfhd === undefined || tfdt === undefined) continue
      const delta = deltaOf(tfhdTrackIdOf(out, tfhd))
      const field = tfdt.start + tfdt.headerSize + 4
      if (out[tfdt.start + tfdt.headerSize] === 1) view.setBigUint64(field, view.getBigUint64(field) + BigInt(delta))
      else view.setUint32(field, view.getUint32(field) + delta)
    }
  }
  return out
}

/** A target duration past the span written, so the writer cuts the span as one segment. */
const SPANS_PER_TARGET = 2

const bytesOf = (target: Target) => {
  if (!(target instanceof BufferTarget) || target.buffer === null) throw new Error("the writer wrote to no buffer")
  return new Uint8Array(target.buffer)
}

/**
 * `[start, end)` of a file's tracks as one CMAF segment, through the fork's own segmented writer: the
 * same muxer, chunking and caption embedding a whole ladder is packaged with, given one segment's
 * packets. `mediaTimestampBase` keeps the source's own timestamps, so the segment's `tfdt` places it on
 * the file's timeline. `creationTime` is stamped into `mvhd`/`tkhd`/`mdhd` as the epoch, so the init
 * written once and the one each segment is written with agree.
 */
const writtenOf = async (input: Input, kind: WrittenKind, start: number, end: number, writing: Writing) => {
  const { audio, video } = await tracksOf(input, kind)
  if (kind !== "audio" && video === null) throw new Error("the file has no video track")
  if (kind !== "video" && audio === null) throw new Error("the file has no audio track")
  let init: Uint8Array | undefined
  const written: Array<Uint8Array> = []
  const parts: Array<SegmentPart> = []
  const options: SegmentedOutputFormatOptions = {
    segmentFormat: new CmafOutputFormat(),
    targetDuration: SPANS_PER_TARGET * (end - start),
    mediaTimestampBase: start
  }
  if (writing.partSeconds !== null) options.partDuration = writing.partSeconds
  const output = new Output({
    format: new HlsOutputFormat({
      ...options,
      onInit: (target) => {
        init = bytesOf(target)
      },
      onSegment: (target, info) => {
        written.push(bytesOf(target))
        parts.push(...(info.parts ?? []))
      }
    }),
    target: new PathedTarget("index.m3u8", () => new BufferTarget())
  })
  output.setMetadataTags({ creationTime: new Date(0) })
  try {
    const feeds: Array<Feed> = []
    if (video !== null) {
      const packets = await packetsIn(video, start, end)
      feeds.push(await videoFeed(output, video, packets, writing.captions.length === 0 ? null : captionsAt(packets, writing.captions, start, end)))
    }
    if (audio !== null) feeds.push(await audioFeed(output, audio, await packetsIn(audio, start, end)))
    await output.start()
    await interleaved(feeds)
    await output.finalize()
  } catch (error) {
    await output.cancel().catch(() => undefined)
    throw error
  }
  const [segment] = written
  if (init === undefined || segment === undefined || written.length !== 1) throw new Error(`writing [${start}, ${end}) gave ${written.length} segments`)
  return { init, segment, parts }
}

/**
 * Decode order, cut at the first sync sample on or after each multiple of `seconds`, so every rendition
 * is cut alike. Audio, every frame of which is a sync sample, is cut at the frame that straddles the
 * multiple: an audio segment then ends within a frame of the video one beside it and never after it, so
 * an ad slot of whole video segments holds the audio segments it replaces.
 */
const cutAt = (packets: ReadonlyArray<EncodedPacket>, seconds: number, straddling: boolean) => {
  const groups: Array<Array<EncodedPacket>> = []
  let next = Number.NEGATIVE_INFINITY
  for (const packet of packets) {
    const reaches = straddling ? packet.timestamp + packet.duration : packet.timestamp
    if (packet.type === "key" && (straddling ? reaches > next + EPSILON : reaches >= next - EPSILON)) {
      groups.push([])
      next = (Math.floor(reaches / seconds + EPSILON) + 1) * seconds
    }
    const open = groups.at(-1)
    if (open === undefined) throw new Error("the first sample is not a sync sample")
    open.push(packet)
  }
  if (groups.length === 0) throw new Error("the track holds no samples")
  return groups
}

const metadataOf = async (track: InputVideoTrack | InputAudioTrack) => {
  const packets: Array<EncodedPacket> = []
  for await (const packet of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) packets.push(packet)
  return packets
}

/**
 * A progressive rendition described as numbered segments in time, and the init this writer writes for
 * it. Reads the sample tables and one segment's samples, never the whole file. A muxed rendition is cut
 * by its video and carries every audio sample in each segment's span.
 *
 * @internal
 */
export const progressiveOf = async (input: Input, kind: WrittenKind, segmentSeconds: number, writing: Writing) => {
  const { audio, video } = await tracksOf(input, kind)
  const lead = video ?? audio
  if (lead === null) throw new Error("the file has no track to cut")
  const groups = cutAt(await metadataOf(lead), segmentSeconds, lead.isAudioTrack())
  const ends = await lead.computeDuration()
  const companion = kind === "muxed" && audio !== null ? await metadataOf(audio) : []
  const segments = groups.map((group, position) => {
    const start = group[0]!.timestamp
    const end = groups[position + 1]?.[0]!.timestamp ?? ends
    const inSpan = companion.filter(({ timestamp }) => timestamp >= start - EPSILON && timestamp < end - EPSILON)
    return { start, duration: end - start, bytes: sum([...group, ...inSpan].map(({ byteLength }) => byteLength)) }
  })
  const first = segments[0]
  if (first === undefined) throw new Error("the file has no sample to cut")
  const { init } = await writtenOf(input, kind, first.start, first.start + first.duration, writing)
  const tracks = getInitSegmentTracks(init)
  const [written, writtenAudio] = tracks
  if (written === undefined || written.timescale === null) throw new Error("the init written for the track states no timescale")
  if (kind === "muxed" && writtenAudio === undefined) throw new Error("the muxed init written states no audio track")
  return {
    init,
    timescale: written.timescale,
    trackId: written.trackId,
    audioTrackId: kind !== "muxed" || writtenAudio === undefined ? null : writtenAudio.trackId,
    bandwidth: Math.round(Math.max(...segments.map(({ bytes, duration }) => (bytes * 8) / duration))),
    averageBandwidth: Math.round((sum(segments.map(({ bytes }) => bytes)) * 8) / sum(segments.map(({ duration }) => duration))),
    segments: segments.map(({ duration, start }, index) => ({ n: index + 1, start, duration, decodeTime: Math.round((start - Math.min(0, first.start)) * written.timescale) }))
  }
}

/**
 * One `Input` over a source, shared by every `fragmentOf` handed it until `releasedInput`, which disposes it once the
 * reads in flight finish. The owner must release it: the Input holds a ref the source's owner cannot see.
 */
export interface HeldInput {
  input: Input | undefined
  uses: number
  closing: boolean
}

/** @internal */
export const heldInput = (): HeldInput => ({ input: undefined, uses: 0, closing: false })

/** @internal */
export const releasedInput = (entry: HeldInput) => {
  entry.closing = true
  if (entry.uses === 0) {
    entry.input?.dispose()
    entry.input = undefined
  }
}

/**
 * Segment `n`, `[start, start + duration)` of a progressive source, as CMAF on the source's own
 * timeline under `served`, the init served for it, with the chunks it was written in; one chunk unless `writing` states parts.
 *
 * @internal
 */
export const fragmentOf = async (source: Source, entry: HeldInput | undefined, kind: WrittenKind, start: number, duration: number, n: number, writing: Writing, served: Uint8Array) => {
  const shared = entry !== undefined && !entry.closing
  if (shared) entry.uses += 1
  const input = shared ? (entry.input ??= new Input({ source, formats: ALL_FORMATS })) : new Input({ source, formats: ALL_FORMATS })
  try {
    const { init, parts, segment } = await writtenOf(input, kind, start, start + duration, writing)
    return { bytes: renumberFragments(onInitOf(segment, init, served), (at) => (n - 1) * FRAGMENTS_PER_SEGMENT + at + 1), parts }
  } finally {
    if (!shared) input.dispose()
    else if (--entry.uses === 0 && entry.closing) {
      entry.input?.dispose()
      entry.input = undefined
    }
  }
}
