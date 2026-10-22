import { type Result } from "beeframe/base/Result"
import { EPSILON, sum, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { concat } from "beeframe/base/Bytes"
import { type KeyPeriod, keyForTrack, type Protection, type SegmentKeyPeriod, sequenceIvOf, signalsFairPlay, type TrackKey } from "beeframe/packager/drm/Domain"
import { encryptedLayout, encryptInit, encryptSegment } from "beeframe/packager/drm/Encrypt"
import { KeyError } from "beeframe/packager/drm/Errors"
import { laneOf } from "beeframe/packager/drm/Iv"
import { createCipheriv } from "node:crypto"
import { all, forEach, type Gen, tryWait } from "beeframe/gen/Gen"
import {
  addPrivatePesPayload,
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  chunksOf,
  cmafEncryptedLayout,
  type EncryptCmafOptions,
  encryptCmafSegment,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  getInitSegmentTracks,
  getSidxInitRange,
  getSidxSegmentOffsets,
  Input,
  type AudioCodec,
  type InputAudioTrack,
  type InputVideoTrack,
  getSegmentDecodeTime,
  getSegmentPresentationTime,
  inspectHevcLayers,
  MalformedInputError,
  parseHevcVpsExtension,
  parseHvccConfigRecord,
  parseVexuBox,
  type VexuProjection,
  readSegmentHead,
  UnsupportedMediaError,
  MpegTsOutputFormat,
  type MpegTsOutputFormatOptions,
  Output,
  segmentsOf,
  type SidxBox,
  type VideoCodec,
  type Source
} from "mediabunny"
import { boxAt } from "beeframe/scte35/Emsg"
import { codecsOf } from "beeframe/http/MediaType"
import { continuityOf, ID3_METADATA_DESCRIPTOR, METADATA_STREAM_TYPE, opensPes, pidOf, restamp, TIMED_METADATA_PID, TS_PACKET_BYTES } from "beeframe/ts"
import { recordFactsOf } from "beeframe/ts/Elementary"
import type { Cue } from "./Cues.ts"
import { fragmentOf, progressiveOf, type Writing, type WrittenKind } from "./Progressive.ts"
import { BytesAbsent, SourceMalformed, SourceMissing, sourceErrorOf, SourceUnreadable, SourceUnsupported, UnknownRendition, WindowOutsideStream } from "./Errors.ts"

/** An inclusive byte range of the rendition's file. */
interface InFile {
  readonly _tag: "InFile"
  readonly begin: number
  readonly end: number
}

/** An upstream's own resource, relative to its top document or absolute, and the inclusive range of it when one is stated. */
interface AtUrl {
  readonly _tag: "AtUrl"
  readonly url: string
  readonly range: { readonly begin: number; readonly end: number } | null
}

/** Seconds into a progressive source a segment is written from, which a window that moves `start` leaves alone. */
export interface Written {
  readonly _tag: "Written"
  readonly from: number
}

/** Where a segment's bytes are, decided when the index is built. */
export type SegmentLocation = InFile | AtUrl | Written

/** One segment of a rendition, as a live source or the probe states it. */
export interface IndexedSegment {
  readonly n: number
  /** Seconds from the start of the stream. */
  readonly start: number
  readonly duration: number
  /** The first `tfdt`, in the rendition's timescale: what a key period stated in time is matched against, and a window leaves alone. */
  readonly decodeTime: number
  readonly location: SegmentLocation
  /** The timeline breaks before this segment: what a player is told as a discontinuity. */
  readonly discontinuity?: boolean | undefined
  /** Media is missing before this segment, which a new init or a restarted timeline alone never means: MediaPackage's `INCOMPLETE_MANIFEST`. */
  readonly gap?: boolean | undefined
  /**
   * The Period a live source presents it in once its publisher's timeline restarted: the Period's `@start`, and
   * the seconds `start` is ahead of the segment's own presentation time, and `init`, the number of the segment a
   * Period with an init of its own opens at (`init.<n>.mp4`); without it the Period decodes under the rendition's
   * `init.mp4`. Absent is one Period at `0`.
   */
  readonly period?: { readonly start: number; readonly offset: number; readonly init?: number | undefined } | undefined
}

/** What a segment stating no `period` presents in: one Period at `0`, the segment on its own presentation time. */
export const ONE_PERIOD: NonNullable<IndexedSegment["period"]> = { start: 0, offset: 0 }

/** An init this engine wrote for a progressive source, with how every segment of it is written to match. */
interface Made {
  readonly _tag: "Made"
  readonly bytes: Uint8Array
  readonly written: "video" | "audio" | "muxed"
  readonly captions: ReadonlyArray<Cue>
  readonly partSeconds: number | null
}

/** What a colour description names, as mediabunny reads it from the init. */
export interface Colour {
  readonly primaries: string
  readonly transfer: string
  readonly matrix: string
}

/** A Dolby Vision configuration record (`dvcC`, `dvvC` or `dvwC`), as mediabunny reads it from the init. */
interface DolbyVision {
  readonly profile: number
  readonly level: number
  readonly blSignalCompatibilityId: number
  readonly rpuPresent: boolean
  readonly elPresent: boolean
  readonly blPresent: boolean
}

export interface IndexedRendition {
  readonly id: string
  readonly kind: "video" | "audio"
  /** The track id inside the source, which is also what an IV state and a track key are named by. */
  readonly trackId: number
  readonly timescale: number
  /** The init in the rendition's file or at an upstream's URL, or the one this origin wrote for a progressive source. */
  readonly init: InFile | AtUrl | Made
  /** Each later Period's own init at an upstream's URL, by the `period.init` its segments state. */
  readonly periodInits?: ReadonlyArray<{ readonly n: number; readonly location: AtUrl }> | undefined
  readonly codecs: string | null
  /** The audio a video rendition carries in its own segments: its track id and codec string. */
  readonly audio?: { readonly trackId: number; readonly codecs: string | null } | undefined
  readonly channels?: number | undefined
  readonly sampleRate?: number | undefined
  readonly colour?: Colour | undefined
  readonly dolbyVision?: DolbyVision | undefined
  /** MV-HEVC's views, as its VPS extension declares them (H.265 F.7.3.2.1.1): a stereo pair is 2. */
  readonly views?: number | undefined
  /** How a multiview picture is projected, as its `vexu`'s `prji` states it. */
  readonly projection?: VexuProjection | undefined
  /** A field-coded picture, as its SPS states it (H.264 `frame_mbs_only_flag` 0, H.265 VUI `field_seq_flag` 1): DASH `@scanType="interlaced"`. */
  readonly interlaced?: boolean | undefined
  /** The peak of its segments' bit rates, each over its own duration. */
  readonly bandwidth: number
  /** Its bytes over its duration, in bits per second. */
  readonly averageBandwidth?: number | undefined
  /** Frames per second, as its samples are timed. */
  readonly frameRate?: number | undefined
  readonly width: number | null
  readonly height: number | null
  readonly language: string | null
  /**
   * An audio description, for the visually impaired: HLS `CHARACTERISTICS="public.accessibility.describes-video"`, a DASH
   * AdaptationSet of its own in the `description` Role with AudioPurposeCS 1, and in MPEG-TS an ISO_639_language_descriptor
   * whose `audio_type` is 0x03, visual impaired commentary (ISO/IEC 13818-1 2.6.18).
   */
  readonly describesVideo?: boolean | undefined
  readonly segments: ReadonlyArray<IndexedSegment>
  /** The `EXT-X-DISCONTINUITY-SEQUENCE` of its first segment: the discontinuities a live window has let go of. */
  readonly discontinuitySequence?: number | undefined
  /**
   * A live track whose publisher changed codec, timescale or picture: the facts each earlier identity still held decodes
   * under, oldest first, each for the segments numbered below `until`. The rendition's own facts are its newest's.
   */
  readonly earlier?: ReadonlyArray<RenditionFacts & { readonly until: number }> | undefined
}

/** What one identity of a rendition decodes under. */
export type RenditionFacts = Pick<IndexedRendition, "trackId" | "timescale" | "codecs" | "width" | "height" | "channels" | "sampleRate" | "colour" | "dolbyVision">

/**
 * A text track a live source carries beside the media, `wvtt` or `stpp` (ISO/IEC 14496-30) as `codecs` states: offered
 * as subtitles, never a rung of the ladder.
 */
export interface IndexedText {
  readonly id: string
  readonly codecs: string | null
  readonly timescale: number
  readonly language: string | null
  readonly bandwidth: number
  readonly segments: ReadonlyArray<IndexedSegment>
  readonly discontinuitySequence?: number | undefined
}

/** A signal a publisher placed on the timeline, with its payload as the publisher wrote it, base64. */
export interface TimedEvent {
  readonly scheme: string
  readonly id: number
  /** Seconds from the start of the stream, as a segment's `start` states it. */
  readonly start: number
  readonly duration: number
  readonly message: string
  /** Ad variables the manifest stated beside the section, as `EXT-X-ASSET`'s `asset.<NAME>`. */
  readonly variables?: Readonly<Record<string, string>> | undefined
}

/**
 * Every rendition's segments, with what a manifest states about each: everything needed to serve a
 * manifest, an init or a segment, and nothing about keys. A live source states one per revision.
 */
export interface SegmentIndex {
  readonly stream: string
  readonly renditions: ReadonlyArray<IndexedRendition>
  /** The text tracks a live source carries; absent for a stream read from files or an upstream. */
  readonly text?: ReadonlyArray<IndexedText> | undefined
  /** What a publisher signalled in the media it pushed; absent for a stream read from a source. */
  readonly events?: ReadonlyArray<TimedEvent> | undefined
  /**
   * ID3 tags a live source carried beside its media (a timed-metadata track), which no segment holds: served as an `emsg`
   * of `ID3_SCHEME` in the CMAF segment and a timed ID3 PES in the MPEG-TS segment that covers each. `undefined` while the
   * source holds none.
   */
  readonly id3?: ReadonlyArray<TimedEvent> | undefined
}

/** The kind of rendition `SegmentIndex.id3` is served in: video, or audio in a stream without it, so a player hears each tag once. @internal */
export const id3CarrierOf = (index: SegmentIndex): "video" | "audio" => (index.renditions.some(({ kind }) => kind === "video") ? "video" : "audio")

/** Seconds of the stream to serve, from `start` up to `end`. */
export interface Window {
  readonly start: number
  readonly end: number
}

/** The segments of each rendition that `[start, end)` overlaps, under the stream's own numbers and times. */
export const trimmed = (index: SegmentIndex, window: Window): Result<SegmentIndex, WindowOutsideStream> => {
  const { end, start } = window
  if (!Number.isFinite(start) || start < 0 || !(end > start)) {
    return { ok: false, error: new WindowOutsideStream({ error: `A window is [start, end) in seconds with 0 <= start < end, not [${start}, ${end})` }) }
  }
  const kept = index.renditions.map((rendition) =>
    rendition.segments.filter((segment) => segment.start + segment.duration > start + EPSILON && segment.start < end - EPSILON)
  )
  const short = index.renditions.find((_, position) => kept[position]!.length === 0)
  if (short !== undefined) {
    return { ok: false, error: new WindowOutsideStream({ error: `[${start}, ${end}) holds no segment of rendition ${short.id} of ${index.stream}` }) }
  }
  return { ok: true, value: { ...index, renditions: index.renditions.map((rendition, position) => ({ ...rendition, segments: kept[position]! })) } }
}


/** Renditions are named `v0`, `v1`… and `a0`, `a1`… in the order given, as a stream of `files` names them. */
export const idsOf = (kinds: ReadonlyArray<"video" | "audio">) => {
  const counted = { video: 0, audio: 0 }
  return kinds.map((kind) => `${kind === "video" ? "v" : "a"}${counted[kind]++}`)
}

/** An upstream's bytes at `url`, resolved against its top document, `[begin, end]` inclusive when a range is given. */
export type UpstreamBytes = (url: string, range: { readonly begin: number; readonly end: number } | null) => Promise<Uint8Array>

/** Where a rendition's bytes are read: its file, or for a stream read from an upstream every URL its index names. */
export type RenditionBytes =
  | { readonly _tag: "File"; readonly source: Source }
  | { readonly _tag: "Upstream"; readonly read: UpstreamBytes }

/** A rendition read from one file: what `initOf` and `segmentOf` read a files stream's bytes through. */
export const fileOf = (source: Source): RenditionBytes => ({ _tag: "File", source })

/** `muxed` is a file's video and audio as one rendition, which only a progressive file can be written as. */
export interface RenditionSource {
  readonly id: string
  readonly source: Source
  readonly kind: WrittenKind
}

export interface StreamFiles {
  readonly name: string
  readonly renditions: ReadonlyArray<RenditionSource>
}

type Piece = { readonly begin: number; readonly end: number; readonly start: number; readonly duration: number; readonly decodeTime: number }

/**
 * An inclusive byte range, never short, so bytes that are not what they claim are never served.
 * @internal
 */
export const readRange = async (source: Source, begin: number, end: number): Promise<Uint8Array> => {
  const length = end - begin + 1
  let bytes: Uint8Array | null
  try {
    bytes = await source.readRange(begin, end + 1)
  } catch (error) {
    if (error instanceof BytesAbsent) throw error
    throw new Error(`a read of ${length} bytes at ${begin} failed: ${String(error)}`)
  }
  if (bytes === null) throw new Error(`a read of ${length} bytes at ${begin} returned nothing`)
  if (bytes.length !== length) throw new Error(`a read at ${begin} gave ${bytes.length} of ${length} bytes`)
  return bytes
}

const misplaced = (what: string) => new SourceUnreadable({ error: `${what} is located where its stream's bytes are not read from.` })

function* bytesAt(bytes: RenditionBytes, location: InFile | AtUrl, what: string): Gen<Uint8Array, SourceMissing | SourceMalformed | SourceUnsupported | SourceUnreadable> {
  if (location._tag === "InFile") {
    if (bytes._tag !== "File") return yield* misplaced(what)
    const { begin, end } = location
    return yield* tryWait(() => readRange(bytes.source, begin, end), (error) => sourceErrorOf(`Reading bytes ${begin}-${end}`, error))
  }
  if (bytes._tag !== "Upstream") return yield* misplaced(what)
  return yield* tryWait(() => bytes.read(location.url, location.range), (error) => sourceErrorOf(`Reading ${what} at ${location.url}`, error))
}

/** A progressive MP4 has no `moof`, and fragmented CMAF has one before any `mdat`: told from top-level box headers alone. */
const isProgressive = async (source: Source) => {
  const size = await source.getSize()
  let at = 0
  while (at + 8 <= size) {
    const box = boxAt(await readRange(source, at, Math.min(at + 16, size) - 1), 0)
    if (box === null || box.type === "moof") return false
    if (box.type === "mdat") return true
    if (box.size < box.header) return false
    at += box.size
  }
  return false
}

/**
 * ISO/IEC 14496-12 8.16.3 lets a reference point at another `sidx`; such a hierarchical index is refused rather
 * than half-read. DASH-IF IOP calls for one `sidx` per segment.
 */
const sidxPieces = (sidx: SidxBox): ReadonlyArray<Omit<Piece, "decodeTime">> => {
  const offsets = getSidxSegmentOffsets(sidx)
  let ticks = sidx.earliestPresentationTime
  if (sidx.references.some(({ referenceType }) => referenceType === 1)) {
    throw new Error("hierarchical sidx: a reference points at another sidx, which this origin does not index")
  }
  return sidx.references.map((reference, index) => {
    const start = ticks / sidx.timescale
    ticks += reference.subsegmentDuration
    return {
      begin: offsets[index]!,
      end: offsets[index]! + reference.referencedSize - 1,
      start,
      duration: reference.subsegmentDuration / sidx.timescale
    }
  })
}

/**
 * Enough of a segment to reach its first `tfdt` past the prelude boxes a packager writes before the `moof`.
 *
 * @internal
 */
export const HEAD_BYTES = 4096
const HEADS_AT_ONCE = 16

/**
 * Each sidx-addressed segment's first `tfdt`, from a read of its head; a prelude longer than that reads
 * the segment whole. A `sidx` states presentation time, which differs by the composition offset.
 */
const decodeTimesOf = async (source: Source, pieces: ReadonlyArray<Omit<Piece, "decodeTime">>) => {
  const decodeTimeOf = async ({ begin, end }: Omit<Piece, "decodeTime">) => {
    const head = readSegmentHead(await readRange(source, begin, Math.min(begin + HEAD_BYTES, end + 1) - 1))
    const ticks = head?.ticks ?? getSegmentDecodeTime(await readRange(source, begin, end))
    if (ticks === null) throw new MalformedInputError(`the segment at byte ${begin} states no tfdt`)
    return ticks
  }
  const decodeTimes: Array<number> = []
  for (let at = 0; at < pieces.length; at += HEADS_AT_ONCE) {
    decodeTimes.push(...await Promise.all(pieces.slice(at, at + HEADS_AT_ONCE).map(decodeTimeOf)))
  }
  return decodeTimes
}

/**
 * A source with no `sidx` is read whole once: each segment's range opens at its prelude boxes, after the init.
 * Starts are presentation time, as a `sidx` states it, read with the init since a packager may state sample
 * durations only in `trex`.
 */
const scannedPieces = (
  bytes: Uint8Array,
  { init, segments }: ReturnType<typeof segmentsOf>,
  timescale: number,
  seconds: number
) => {
  if (init === null) throw new Error("no moov: the source carries no initialization segment")
  const initBytes = bytes.subarray(init.offset, init.offset + init.size)
  const decodeTimes = segments.map(({ decodeTime, offset }) => {
    if (decodeTime === null) throw new MalformedInputError(`the segment at byte ${offset} states no tfdt`)
    return decodeTime
  })
  const startsAt = segments.map(({ offset, size }) => getSegmentPresentationTime(bytes.subarray(offset, offset + size), initBytes) / timescale)
  const pieces = segments.map(({ offset, size }, index): Piece => ({
    begin: offset,
    end: offset + size - 1,
    start: startsAt[index]!,
    duration: (startsAt[index + 1] ?? seconds) - startsAt[index]!,
    decodeTime: decodeTimes[index]!
  }))
  return { initEnd: init.offset + init.size - 1, pieces, timescale }
}

type Picture = { -readonly [K in "colour" | "dolbyVision" | "views" | "projection" | "interlaced"]?: NonNullable<IndexedRendition[K]> }

type Described =
  & { -readonly [K in "id" | "kind" | "width" | "height" | "language"]: IndexedRendition[K] }
  & { -readonly [K in "channels" | "sampleRate" | "frameRate"]?: NonNullable<IndexedRendition[K]> }
  & Picture

const fragmented = (
  described: Described,
  trackId: number,
  mimeType: string,
  layout: { readonly initEnd: number; readonly pieces: ReadonlyArray<Piece>; readonly timescale: number }
): IndexedRendition => ({
  ...described,
  trackId,
  timescale: layout.timescale,
  init: { _tag: "InFile", begin: 0, end: layout.initEnd },
  codecs: codecsOf(mimeType),
  bandwidth: Math.round(Math.max(...layout.pieces.map(({ begin, duration, end }) => ((end - begin + 1) * 8) / duration))),
  averageBandwidth: Math.round((sum(layout.pieces.map(({ begin, end }) => end - begin + 1)) * 8) / sum(layout.pieces.map(({ duration }) => duration))),
  segments: layout.pieces.map(({ begin, decodeTime, duration, end, start }, index) => ({
    n: index + 1,
    start,
    duration,
    decodeTime,
    location: { _tag: "InFile", begin, end }
  }))
})

/** @internal */
export const refusedAsEncrypted = (what: string, signalled: string) =>
  new UnsupportedMediaError(`${what} is encrypted (${signalled}): this origin packages what it can read, and cannot decrypt a source's media to re-package it.`)

const describedOf = async (rendition: RenditionSource, input: Input, track: InputVideoTrack | InputAudioTrack) => {
  const encryption = await track.getEncryptionInfo()
  if (encryption !== null) throw refusedAsEncrypted(rendition.id, `${encryption.scheme} in its init`)
  const language = await track.getLanguageCode()
  const audio = rendition.kind === "video" ? null : await input.getPrimaryAudioTrack()
  const described: Described = {
    id: rendition.id,
    kind: rendition.kind === "audio" ? "audio" : "video",
    width: track.isVideoTrack() ? await track.getCodedWidth() : null,
    height: track.isVideoTrack() ? await track.getCodedHeight() : null,
    language: language === "und" ? null : language
  }
  if (audio !== null) {
    described.channels = await audio.getNumberOfChannels()
    described.sampleRate = await audio.getSampleRate()
  }
  if (track.isVideoTrack()) described.frameRate = (await track.computeFrameRateMetrics()).bestGuessFrameRate
  return track.isVideoTrack() ? { ...described, ...(await pictureOf(track)) } : described
}

/** @internal */
export const pictureOf = async (track: InputVideoTrack) => {
  const picture: Picture = {}
  const { matrix, primaries, transfer } = await track.getColorSpace()
  if (matrix && primaries && transfer) picture.colour = { matrix, primaries, transfer }
  const config = await track.getDecoderConfig()
  const codec = await track.getCodec()
  if (config?.dolbyVision !== undefined) picture.dolbyVision = config.dolbyVision
  const views = config !== null && codec === "hevc" ? await viewsOf(track, config) : undefined
  if (views !== undefined) picture.views = views
  const projection = views === undefined || config?.multiview?.viewExtension === undefined ? null : parseVexuBox(config.multiview.viewExtension)?.projection
  if (projection) picture.projection = projection
  if ((codec === "avc" || codec === "hevc") && config?.description instanceof Uint8Array && recordFactsOf(codec, config.description)?.scan === "interlaced") picture.interlaced = true
  return picture
}

/**
 * The views of a stream whose VPS, in its `hvcC`, declares layers that are views rather than scales, and whose first
 * frame, where the source has one, carries a layer above the base; an init alone is judged by its VPS, NAL
 * unit type 32.
 */
const viewsOf = async (track: InputVideoTrack, config: VideoDecoderConfig) => {
  if (!(config.description instanceof Uint8Array)) return undefined
  const vps = parseHvccConfigRecord(config.description)?.find(({ nalUnitType }) => nalUnitType === 32)?.nalUnits[0]
  const layers = vps === undefined ? null : parseHevcVpsExtension(vps)
  if (layers === null || !layers.isMultiview) return undefined
  const first = await new EncodedPacketSink(track).getFirstPacket()
  return first === null || inspectHevcLayers(first.data, config).isLayered ? layers.numViews : undefined
}

/**
 * The codec strings of the init a progressive source was written as, which follow its sample entries: an `hev1`
 * source written with its parameter sets out of band is served as `hvc1`, and its CODECS must say so.
 */
const writtenCodecsOf = async (init: Uint8Array) => {
  using input = new Input({ source: new BufferSource(init), formats: ALL_FORMATS })
  const [video, audio] = [await input.getPrimaryVideoTrack(), await input.getPrimaryAudioTrack()]
  return { video: video === null ? null : await video.getCodecParameterString(), audio: audio === null ? null : await audio.getCodecParameterString() }
}

/** `track`'s own `tkhd` track_ID and `mdhd` timescale in `init`. */
const ownTrackOf = async (init: Uint8Array, track: InputVideoTrack | InputAudioTrack, rendition: string) => {
  const id = await track.getContainerId()
  const own = getInitSegmentTracks(init).find((each) => each.trackId === id)
  if (own === undefined) throw new MalformedInputError(`${rendition}: its init states no track ${id}`)
  return own
}

/**
 * The Input takes and frees a ref of its own; whoever created the source holds the ref that outlives it. Another
 * track's `sidx` would address the wrong bytes, so no match is a refusal.
 */
const indexRendition = async (rendition: RenditionSource, segmentSeconds: number, writing: Writing): Promise<IndexedRendition> => {
  const input = new Input({ source: rendition.source, formats: ALL_FORMATS })
  try {
    const track: InputVideoTrack | InputAudioTrack | null = rendition.kind === "audio"
      ? await input.getPrimaryAudioTrack()
      : await input.getPrimaryVideoTrack()
    if (track === null) throw new MalformedInputError(`${rendition.id} carries no ${rendition.kind === "audio" ? "audio" : "video"} track`)
    const indexes = await input.getSegmentIndex()
    const sidxInit = indexes.length === 0 ? undefined : await readRange(rendition.source, 0, getSidxInitRange(indexes[0]!).end)
    const own = sidxInit === undefined ? undefined : await ownTrackOf(sidxInit, track, rendition.id)
    const sidx = own === undefined ? undefined : indexes.find((each) => each.referenceID === own.trackId)
    if (own !== undefined && sidx === undefined) {
      throw new MalformedInputError(`${rendition.id}: no sidx references track ${own.trackId}, and another track's cannot address it`)
    }
    const described = await describedOf(rendition, input, track)
    if (sidx === undefined && await isProgressive(rendition.source)) {
      const made = await progressiveOf(input, rendition.kind, segmentSeconds, writing)
      const codecs = await writtenCodecsOf(made.init)
      const indexed: IndexedRendition = {
        ...described,
        trackId: made.trackId,
        timescale: made.timescale,
        init: { _tag: "Made", bytes: made.init, written: rendition.kind, captions: writing.captions, partSeconds: writing.partSeconds },
        codecs: rendition.kind === "audio" ? codecs.audio : codecs.video,
        bandwidth: made.bandwidth,
        averageBandwidth: made.averageBandwidth,
        segments: made.segments.map((segment) => ({ ...segment, location: { _tag: "Written", from: segment.start } }))
      }
      const audio = rendition.kind === "muxed" ? await input.getPrimaryAudioTrack() : null
      return audio === null || made.audioTrackId === null
        ? indexed
        : { ...indexed, audio: { trackId: made.audioTrackId, codecs: codecs.audio } }
    }
    if (rendition.kind === "muxed" || writing.captions.length > 0 || writing.partSeconds !== null) {
      throw new UnsupportedMediaError(`${rendition.id} is already fragmented, so it is served as it was cut: no muxing, captions or parts are written into it`)
    }
    if (sidx === undefined) {
      const whole = await readRange(rendition.source, 0, (await rendition.source.getSize()) - 1)
      const { trackId, timescale } = await ownTrackOf(whole, track, rendition.id)
      return fragmented(described, trackId, await input.getMimeType(), scannedPieces(whole, segmentsOf(whole), timescale, await track.computeDuration()))
    }
    const pieces = sidxPieces(sidx)
    const decodeTimes = await decodeTimesOf(rendition.source, pieces)
    return fragmented(described, own!.trackId, await input.getMimeType(), {
      initEnd: getSidxInitRange(sidx).end,
      pieces: pieces.map((piece, at) => ({ ...piece, decodeTime: decodeTimes[at]! })),
      timescale: own!.timescale
    })
  } finally {
    input.dispose()
  }
}

/**
 * Probe each rendition once and describe it: its track, timescale, init byte range, and every segment's
 * byte range and time. Fragmented CMAF through its `sidx`, or a `moof` scan when it has none; a
 * progressive MP4 through its sample table, cut at the first sync sample on or after each multiple of
 * `segmentSeconds`, each segment written when it is requested, as `writing` states: captions embedded
 * and low-latency chunks, which only a progressive source can be written with.
 *
 * Bytes that are absent are a 404 and bytes that could not be read are a 502: one is the ordinary
 * response to a stream name nobody published, and an origin that cannot tell them apart reports itself broken
 * every time a crawler guesses a name. A source says which by raising `BytesAbsent` or anything else.
 */
export function* indexOf(
  files: StreamFiles,
  segmentSeconds: number,
  writing: Writing
): Gen<SegmentIndex, SourceUnreadable | SourceMissing | SourceMalformed | SourceUnsupported> {
  const renditions: Array<IndexedRendition> = []
  for (const rendition of files.renditions) {
    renditions.push(yield* tryWait(() => indexRendition(rendition, segmentSeconds, writing), (error) => sourceErrorOf(`Indexing ${rendition.id} of ${files.name}`, error)))
  }
  return { stream: files.name, renditions }
}

/** @internal */
export const unknownRenditionOf = (index: SegmentIndex, id: string) => new UnknownRendition({ error: `${index.stream} has no rendition ${id}.` })

export function* renditionOf(index: SegmentIndex, id: string): Gen<IndexedRendition, UnknownRendition> {
  const rendition = index.renditions.find((each) => each.id === id)
  return rendition === undefined ? yield* unknownRenditionOf(index, id) : rendition
}

const bySegment = (trackKey: TrackKey): ReadonlyArray<SegmentKeyPeriod> | undefined => {
  if (trackKey.periods === undefined || trackKey.periods.length === 0) return undefined
  const stated: ReadonlyArray<KeyPeriod | SegmentKeyPeriod> = trackKey.periods
  return stated.every((period): period is SegmentKeyPeriod => "segment" in period) ? stated : undefined
}

const opening = (period: SegmentKeyPeriod, start: number, duration: number): KeyPeriod =>
  ({ kid: period.kid, key: period.key, start, duration, systems: period.systems })

/** `rotates` names every segment's key in a `seig` group, the first period's too. */
function* placedKey(trackKey: TrackKey, n: number | undefined, at: number | null, rotates: boolean): Gen<TrackKey, KeyError> {
  const stated = bySegment(trackKey)
  if (stated === undefined) return trackKey
  const opens = stated.map(({ segment }) => segment)
  if (opens.some((segment, position) => !Number.isInteger(segment) || (position > 0 && segment <= opens[position - 1]!))) {
    return yield* new KeyError({ error: `Key periods of track ${trackKey.trackId} open at segments ${opens.join(", ")}: each opens after the one before.` })
  }
  const first = stated[0]!
  const current = n === undefined ? first : stated.findLast(({ segment }) => segment <= n)
  if (current === undefined) {
    return yield* new KeyError({ error: `No key period of track ${trackKey.trackId} is in force at segment ${n}: the first opens at segment ${first.segment}.` })
  }
  if (n === undefined || (current === first && (!rotates || !at))) return { ...trackKey, periods: [opening(first, 0, Number.POSITIVE_INFINITY)] }
  if (at === null) return yield* new KeyError({ error: `Segment ${n} states no tfdt for its key period to open at.` })
  return { ...trackKey, periods: [opening(first, 0, at), opening(current, at, Number.POSITIVE_INFINITY)] }
}

/**
 * `protection` for segment `n`, whose first `tfdt` is `at` seconds, with key periods stated by segment
 * restated in decode time: the one in force at `n` opens exactly at `at`. A segment's bytes depend only
 * on the first period and the one its fragments fall in, so its own `tfdt` places it whatever else a
 * descriptor or a channel's window holds. `n` undefined is the init, which announces the first period.
 */
function* placedFor(protection: Protection, n: number | undefined, at: number | null): Gen<Protection, KeyError> {
  if (!protection.keys.some((trackKey) => bySegment(trackKey) !== undefined)) return protection
  const keys: Array<TrackKey> = []
  for (const trackKey of protection.keys) keys.push(yield* placedKey(trackKey, n, at, protection.rotation !== undefined))
  return { ...protection, keys }
}

function* laneIn(index: SegmentIndex, id: string): Gen<number, KeyError> {
  try {
    return laneOf(index.renditions.map((each) => each.id), id)
  } catch (error) {
    return yield* (error instanceof KeyError ? error : new KeyError({ error: String(error) }))
  }
}

function* segmentKeyOf(index: SegmentIndex, id: string, n: number, bytes: Uint8Array, protection: Protection) {
  const { timescale } = yield* renditionOf(index, id)
  const ticks = getSegmentDecodeTime(bytes)
  const keyed = yield* placedFor(protection, n, ticks === null ? null : ticks / timescale)
  const lane = protection.scheme === "cenc" ? yield* laneIn(index, id) : 0
  return { keyed, lane }
}

function* encrypted<A>(what: string, run: () => A): Gen<A, KeyError | SourceMalformed | SourceUnreadable> {
  try {
    return run()
  } catch (error) {
    if (error instanceof KeyError) return yield* error
    if (error instanceof MalformedInputError) return yield* new SourceMalformed({ error: `Encrypting ${what} failed: ${error.message}` })
    return yield* new SourceUnreadable({ error: `Encrypting ${what} failed: ${String(error)}` })
  }
}

/**
 * An init's own bytes transformed for the key, for media that is pushed rather than read by range.
 *
 * @internal
 */
export function* protectedInit(
  index: SegmentIndex,
  id: string,
  bytes: Uint8Array,
  protection: Protection
) {
  yield* renditionOf(index, id)
  const keyed = yield* placedFor(protection, undefined, 0)
  return yield* encrypted(`the init of ${id}`, () => encryptInit(bytes, keyed))
}

/**
 * A protection whose segments numbered up to `clearLeadSegments` are served clear under its encrypted init, each
 * sample in a `seig` group of `isProtected` 0 (ISO/IEC 23001-7 6), so playback starts before a licence arrives.
 */
export type Sealing = Protection & { readonly clearLeadSegments?: number | undefined }

const clearOptionsOf = ({ iv, keys, scheme }: Protection): EncryptCmafOptions & { readonly clear: true; ivState: Map<number, Uint8Array> } =>
  ({ key: keys[0]!.key, kid: keys[0]!.kid, iv, scheme, clear: true, ivState: new Map() })

const leadsClear = (protection: Sealing, n: number) => n <= (protection.clearLeadSegments ?? 0)

/** @internal */
export function* protectedSegment(
  index: SegmentIndex,
  id: string,
  n: number,
  init: Uint8Array,
  bytes: Uint8Array,
  protection: Sealing
) {
  if (leadsClear(protection, n)) return yield* encrypted(`segment ${n} of ${id}`, () => encryptCmafSegment(init, bytes, clearOptionsOf(protection)))
  const { keyed, lane } = yield* segmentKeyOf(index, id, n, bytes, protection)
  return yield* encrypted(`segment ${n} of ${id}`, () => encryptSegment(init, bytes, keyed, n, lane))
}

/**
 * Where each chunk of `protectedSegment`'s output starts and ends, measured without running the cipher.
 *
 * @internal
 */
export function* protectedLayout(
  index: SegmentIndex,
  id: string,
  n: number,
  init: Uint8Array,
  bytes: Uint8Array,
  protection: Sealing
) {
  if (leadsClear(protection, n)) return yield* encrypted(`segment ${n} of ${id}`, () => cmafEncryptedLayout(init, bytes, clearOptionsOf(protection)))
  const { keyed, lane } = yield* segmentKeyOf(index, id, n, bytes, protection)
  return yield* encrypted(`segment ${n} of ${id}`, () => encryptedLayout(init, bytes, keyed, n, lane))
}

function* initBytesOf({ id, init, periodInits }: IndexedRendition, source: RenditionBytes, period: number | undefined) {
  if (period === undefined) return init._tag === "Made" ? init.bytes : yield* bytesAt(source, init, `the init of ${id}`)
  const own = periodInits?.find(({ n }) => n === period)
  if (own === undefined) return yield* new UnknownRendition({ error: `Rendition ${id} has no Period opening at segment ${period} with an init of its own.` })
  return yield* bytesAt(source, own.location, `the init of ${id}'s Period at segment ${period}`)
}

/** A segment's bytes: its range of the source or its upstream URL, or for a progressive source its time written as one fragment. */
function* segmentBytesOf(rendition: IndexedRendition, { duration, location, n }: IndexedSegment, source: RenditionBytes) {
  const what = `segment ${n} of ${rendition.id}`
  if (location._tag !== "Written") return yield* bytesAt(source, location, what)
  const { init } = rendition
  if (source._tag !== "File" || init._tag !== "Made") return yield* misplaced(what)
  return yield* tryWait(async () => (await fragmentOf(source.source, init.written, location.from, duration, n, init, init.bytes)).bytes, (error) => sourceErrorOf(`Writing ${what}`, error))
}

/** The init of rendition `id`, or with `period` the init of the Period opening at that segment (`init.<period>.mp4`). */
export function* initOf(
  index: SegmentIndex,
  id: string,
  period: number | undefined,
  source: RenditionBytes,
  protection: Protection | undefined
) {
  const rendition = yield* renditionOf(index, id)
  const bytes = yield* initBytesOf(rendition, source, period)
  return protection === undefined ? bytes : yield* protectedInit(index, id, bytes, protection)
}

/**
 * How far back of a segment's `moof` a sidecar reads for the top-level `wmpi` box before it, which sits inside the
 * previous subsegment's range; a larger box reads as none.
 */
export const PACE_PREAMBLE = 256

/**
 * A segment's bytes together with the `PACE_PREAMBLE` before it, so a sidecar can find its `wmpi` box; an
 * upstream segment is its own resource, whose prelude boxes the box sits among.
 *
 * @internal
 */
export function* pacedSegmentOf(
  index: SegmentIndex,
  id: string,
  n: number,
  source: RenditionBytes
) {
  const rendition = yield* renditionOf(index, id)
  const segment = rendition.segments.find((each) => each.n === n)
  if (segment === undefined) return yield* new UnknownRendition({ error: `Rendition ${id} of ${index.stream} has no segment ${n}.` })
  const { location } = segment
  if (location._tag === "Written") {
    return yield* new UnknownRendition({ error: `Rendition ${id} of ${index.stream} is written from a progressive source, which carries no pace info.` })
  }
  if (location._tag === "AtUrl") return yield* bytesAt(source, location, `segment ${n} of ${id}`)
  return yield* bytesAt(source, { ...location, begin: Math.max(0, location.begin - PACE_PREAMBLE) }, `segment ${n} of ${id}`)
}

/**
 * Segment `n` of a rendition, encrypted when `protection` is given. The init is read here too: a
 * player can request a segment before it ever requests an init, and that segment must still be served.
 */
export function* segmentOf(
  index: SegmentIndex,
  id: string,
  n: number,
  source: RenditionBytes,
  protection: Protection | undefined
) {
  const rendition = yield* renditionOf(index, id)
  const segment = rendition.segments.find((each) => each.n === n)
  if (segment === undefined) {
    return yield* new UnknownRendition({ error: `Rendition ${id} of ${index.stream} has no segment ${n}.` })
  }
  if (protection === undefined) return yield* segmentBytesOf(rendition, segment, source)
  const [bytes, init] = yield* all([segmentBytesOf(rendition, segment, source), initBytesOf(rendition, source, segment.period?.init)], { concurrency: 2 })
  return yield* protectedSegment(index, id, n, init, bytes, protection)
}

/**
 * Every segment's chunks as `segmentOf` serves them, measured on the encrypted layout under `protection`
 * without running the cipher: what an I-frame playlist's byte ranges address.
 *
 * @internal
 */
export function* servedChunksOf(
  index: SegmentIndex,
  id: string,
  source: RenditionBytes,
  protection: Protection | undefined
) {
  const rendition = yield* renditionOf(index, id)
  const inits = new Map<number | undefined, Uint8Array>()
  for (const period of new Set(rendition.segments.map(({ period }) => period?.init))) inits.set(period, yield* initBytesOf(rendition, source, period))
  return yield* forEach(rendition.segments, function*(segment) {
    const bytes = yield* segmentBytesOf(rendition, segment, source)
    const init = inits.get(segment.period?.init)!
    return { segment, chunks: protection === undefined ? chunksOf(bytes, init) : yield* protectedLayout(index, id, segment.n, init, bytes, protection) }
  }, { concurrency: HEADS_AT_ONCE })
}

/**
 * A segment's packets read out of it with its init, and the track setup they need: what a remux copies
 * and what a variant's check walks, so a request that does both demuxes once.
 *
 * @internal
 */
export type Demuxed =
  | { readonly kind: "video"; readonly codec: VideoCodec; readonly decoderConfig: Awaited<ReturnType<InputVideoTrack["getDecoderConfig"]>>; readonly packets: ReadonlyArray<EncodedPacket> }
  | { readonly kind: "audio"; readonly codec: AudioCodec; readonly decoderConfig: Awaited<ReturnType<InputAudioTrack["getDecoderConfig"]>>; readonly packets: ReadonlyArray<EncodedPacket> }

const packetsOf = async (track: InputVideoTrack | InputAudioTrack) => {
  const packets: Array<EncodedPacket> = []
  for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet)
  return packets
}

/** @internal */
export const demuxedOf = async (kind: "video" | "audio", init: Uint8Array, bytes: Uint8Array): Promise<Demuxed> => {
  const input = new Input({ source: new BufferSource(concat(init, bytes)), formats: ALL_FORMATS })
  try {
    if (kind === "video") {
      const track = await input.getPrimaryVideoTrack()
      const codec = await track?.getCodec()
      if (track == null || codec == null) throw new Error("no video track with a known codec")
      return { kind, codec, decoderConfig: await track.getDecoderConfig(), packets: await packetsOf(track) }
    }
    const track = await input.getPrimaryAudioTrack()
    const codec = await track?.getCodec()
    if (track == null || codec == null) throw new Error("no audio track with a known codec")
    return { kind, codec, decoderConfig: await track.getDecoderConfig(), packets: await packetsOf(track) }
  } finally {
    input.dispose()
  }
}

/**
 * The decoder description an init's sample entry carries (`avcC`, `hvcC`, an AAC AudioSpecificConfig), or
 * `null` when it carries none.
 *
 * @internal
 */
export const decoderDescriptionOf = async (kind: "video" | "audio", init: Uint8Array): Promise<Uint8Array | null> => {
  const input = new Input({ source: new BufferSource(init), formats: ALL_FORMATS })
  try {
    const track = kind === "video" ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack()
    const description: unknown = (await track?.getDecoderConfig())?.description
    if (ArrayBuffer.isView(description)) return new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    return description instanceof ArrayBuffer ? new Uint8Array(description) : null
  } finally {
    input.dispose()
  }
}

/** One track added to `output`, the first packet carrying the track's decoder setup. */
const addedTo = (output: Output, demuxed: Demuxed, described: AudioDescription | undefined) => {
  if (demuxed.kind === "video") {
    const source = new EncodedVideoPacketSource(demuxed.codec)
    output.addVideoTrack(source)
    const { decoderConfig } = demuxed
    return (packet: EncodedPacket, first: boolean) => source.add(packet, first && decoderConfig !== null ? { decoderConfig } : undefined)
  }
  const source = new EncodedAudioPacketSource(demuxed.codec)
  output.addAudioTrack(source, described === undefined ? {} : { languageCode: described.language ?? "und", disposition: { visuallyImpaired: true } })
  const { decoderConfig } = demuxed
  return (packet: EncodedPacket, first: boolean) => source.add(packet, first && decoderConfig !== null ? { decoderConfig } : undefined)
}

type AudioDescription = Pick<IndexedRendition, "language">

const audioDescriptionOf = (rendition: IndexedRendition): AudioDescription | undefined => (rendition.describesVideo === true ? rendition : undefined)

/**
 * Seconds every TS timestamp is stated after the CMAF one. A source with negative composition offsets decodes
 * before zero, which 33-bit TS time can only state by wrapping, so a DTS would read as after its PTS. One constant,
 * never a per-mux shift, keeps every segment and part a remux writes on one timeline; 10 is what the fork's own HLS
 * muxer bases media on.
 *
 * @internal
 */
export const TS_TIMESTAMP_OFFSET = 10

/** `TS_TIMESTAMP_OFFSET` in 90 kHz ticks, as a WebVTT `X-TIMESTAMP-MAP` states it. */
export const TS_TIMESTAMP_OFFSET_TICKS = TS_TIMESTAMP_OFFSET * TICKS_PER_SECOND

/**
 * Each chunk's packets, in order, through one MPEG-TS muxer, and how many each chunk gave. Packets keep
 * their own timestamps, so a TS segment's PTS is where its CMAF fragment starts, `TS_TIMESTAMP_OFFSET` on. Each ID3 tag
 * is muxed after the first frame at or past its time, and any later than every frame after the last.
 */
const remuxed = async (chunks: ReadonlyArray<Demuxed>, encryption: SampleAes | undefined, id3: ReadonlyArray<TimedId3>, described: AudioDescription | undefined) => {
  const [head] = chunks
  if (head === undefined) throw new Error("no chunk to remux")
  const target = new BufferTarget()
  const options: MpegTsOutputFormatOptions = { timestampOffset: TS_TIMESTAMP_OFFSET, tableRepeatInterval: Infinity }
  if (encryption !== undefined) options.sampleAesEncryption = encryption
  if (id3.length > 0) options.privateStreams = [{ pid: TIMED_METADATA_PID, streamType: METADATA_STREAM_TYPE, descriptors: [ID3_METADATA_DESCRIPTOR] }]
  const output = new Output({ format: new MpegTsOutputFormat(options), target })
  try {
    const add = addedTo(output, head, described)
    await output.start()
    const counts: Array<number> = []
    let tagged = 0
    const tagUpTo = (time: number) => {
      for (; tagged < id3.length && id3[tagged]!.time <= time; tagged++) addPrivatePesPayload(output, { pid: TIMED_METADATA_PID, ...id3[tagged]! })
    }
    for (const chunk of chunks) {
      for (const [at, packet] of chunk.packets.entries()) {
        await add(packet, counts.length === 0 && at === 0)
        tagUpTo(packet.timestamp)
      }
      counts.push(chunk.packets.length)
    }
    tagUpTo(Number.POSITIVE_INFINITY)
    await output.finalize()
    if (target.buffer === null) throw new Error("the muxer wrote nothing")
    return { bytes: new Uint8Array(target.buffer), counts }
  } catch (error) {
    await output.cancel()
    throw error
  }
}

/** An ID3 tag muxed as a timed metadata PES at `time`, seconds on the CMAF timeline its segment's packets are stated on. */
export interface TimedId3 {
  readonly time: number
  readonly data: Uint8Array
}

/** `ts` cut before the PES of each chunk's first frame, the fork's muxer writing one PES per frame, and the PAT and PMT before the first. */
const cutAt = (ts: Uint8Array, counts: ReadonlyArray<number>) => {
  let frames = 0
  const ends = counts.map((count) => (frames += count))
  const pieces: Array<Uint8Array> = []
  let [from, opened, tables] = [0, 0, 0]
  for (let at = 0; at < ts.length; at += TS_PACKET_BYTES) {
    if (!opensPes(ts, at) || pidOf(ts, at) === TIMED_METADATA_PID) continue
    if (opened === 0) [from, tables] = [at, at]
    while (pieces.length < ends.length - 1 && opened === ends[pieces.length]) {
      pieces.push(ts.subarray(from, at))
      from = at
    }
    opened += 1
  }
  if (opened !== frames || pieces.length !== ends.length - 1) throw new Error(`the muxer wrote ${opened} PES for ${frames} frames`)
  pieces.push(ts.subarray(from))
  return { tables: ts.subarray(0, tables), pieces }
}

/** A codec the muxer cannot carry, under SAMPLE-AES AC-3 and E-AC-3, is refused rather than served clear. */
const remuxTried = <A>(id: string, what: string, run: () => Promise<A>) =>
  tryWait(run, (error) =>
    error instanceof UnsupportedMediaError
      ? new SourceUnsupported({ error: `Remuxing ${what} of ${id} into MPEG-TS failed: ${error.message}` })
      : new SourceUnreadable({ error: `Remuxing ${what} of ${id} into MPEG-TS failed: ${String(error)}` }))

/** @internal */
export const tsOfDemuxed = (id: string, n: number, demuxed: Demuxed | Promise<Demuxed>, encryption: SampleAes | undefined) =>
  remuxTried(id, `segment ${n}`, async () => (await remuxed([await demuxed], encryption, [], undefined)).bytes)

/** @internal */
export function* tsOf(index: SegmentIndex, id: string, n: number, init: Uint8Array, bytes: Uint8Array, encryption: SampleAes | undefined, id3: ReadonlyArray<TimedId3>) {
  const rendition = yield* renditionOf(index, id)
  if (rendition.audio === undefined) return yield* remuxTried(id, `segment ${n}`, async () => (await remuxed([await demuxedOf(rendition.kind, init, bytes)], encryption, id3, audioDescriptionOf(rendition))).bytes)
  return yield* remuxTried(id, `segment ${n}`, async () => muxedTsOf(await Promise.all([demuxedOf("video", init, bytes), demuxedOf("audio", init, bytes)]), encryption))
}

/** A muxed segment's video and audio through one MPEG-TS muxer, in timestamp order across the two. */
const muxedTsOf = async (tracks: ReadonlyArray<Demuxed>, encryption: SampleAes | undefined) => {
  const target = new BufferTarget()
  const options: MpegTsOutputFormatOptions = { timestampOffset: TS_TIMESTAMP_OFFSET, tableRepeatInterval: Infinity }
  if (encryption !== undefined) options.sampleAesEncryption = encryption
  const output = new Output({ format: new MpegTsOutputFormat(options), target })
  try {
    const adds = tracks.map((track) => addedTo(output, track, undefined))
    await output.start()
    const at = tracks.map(() => 0)
    for (;;) {
      let next = -1
      for (const [position, track] of tracks.entries()) {
        const packet = track.packets[at[position]!]
        if (packet !== undefined && (next === -1 || packet.timestamp < tracks[next]!.packets[at[next]!]!.timestamp)) next = position
      }
      if (next === -1) break
      await adds[next]!(tracks[next]!.packets[at[next]!]!, at[next] === 0)
      at[next]! += 1
    }
    await output.finalize()
    if (target.buffer === null) throw new Error("the muxer wrote nothing")
    return new Uint8Array(target.buffer)
  } catch (error) {
    await output.cancel()
    throw error
  }
}

/**
 * CMAF chunks of segment `n` as one MPEG-TS piece each: what an `EXT-X-PART` of a TS playlist addresses.
 * `chunks` starts at the segment's first, so a piece's continuity counters run on from the piece before
 * it and are the same on every remux.
 *
 * Every piece opens with the PAT and PMT, since a player may join at any independent part, and a
 * segment's pieces join into one stream holding `tsOf`'s frames of the same bytes. Under SAMPLE-AES every piece is cut from
 * the one encrypted mux, and the cipher restarts at the IV for every NAL unit and audio frame, so a piece
 * decrypts alone and the pieces joined decrypt as the segment. A tag past the chunks' last frame is left out, so a piece
 * is the same bytes however many follow it.
 *
 * @internal
 */
export function* tsPiecesOf(
  index: SegmentIndex,
  id: string,
  n: number,
  init: Uint8Array,
  chunks: ReadonlyArray<Uint8Array>,
  encryption: SampleAes | undefined,
  id3: ReadonlyArray<TimedId3>
) {
  const rendition = yield* renditionOf(index, id)
  const { kind } = rendition
  return yield* remuxTried(id, `the parts of segment ${n}`, async () => {
      const demuxed = await Promise.all(chunks.map((chunk) => demuxedOf(kind, init, chunk)))
      const last = Math.max(...demuxed.flatMap(({ packets }) => packets.map(({ timestamp }) => timestamp)))
      const { bytes, counts } = await remuxed(demuxed, encryption, id3.filter(({ time }) => time <= last), audioDescriptionOf(rendition))
      const { pieces, tables } = cutAt(bytes, counts)
      const continuity = continuityOf()
      return pieces.map((piece, at) => {
        const joined = concat(tables, piece)
        continuity.offsets.clear()
        restamp(continuity, joined, at === 0 ? "keep" : "clear")
        return joined
      })
    })
}

const AES_128_BYTES = 16

/**
 * The period a whole segment opening at `ticks` falls in, refused as the CMAF encryptor refuses one:
 * periods that leave a gap or overlap, or none covering the segment.
 */
function* periodAt(trackKey: TrackKey, timescale: number, ticks: number): Gen<Pick<TrackKey, "kid" | "key">, KeyError> {
  if (trackKey.periods === undefined || trackKey.periods.length === 0) return trackKey
  const stated: ReadonlyArray<KeyPeriod | SegmentKeyPeriod> = trackKey.periods
  const timed = stated.flatMap((period) => ("start" in period ? [period] : []))
  const spans = timed.map(({ duration, start }) => ({ open: Math.round(start * timescale), close: Math.round((start + duration) * timescale) }))
  if (timed.length < stated.length || spans.some(({ open }, at) => at > 0 && open !== spans[at - 1]!.close)) {
    return yield* new KeyError({ error: `Key periods of track ${trackKey.trackId} are not all in decode time, each opening where the one before closes.` })
  }
  const current = timed.find((_, at) => spans[at]!.open <= ticks && ticks < spans[at]!.close)
  return current === undefined ? yield* new KeyError({ error: `No key period of track ${trackKey.trackId} is in force at ${ticks / timescale}s.` }) : current
}

/**
 * The key each segment of a rendition is encrypted under whole over MPEG-TS, placed by its number and decode
 * time as CMAF places it by its own `tfdt`. The segment after the last listed is the one a live channel is still
 * writing, which opens where that one closes.
 *
 * @internal
 */
export function* tsKeysOf(whole: SegmentIndex, id: string, protection: Protection) {
  const rendition = yield* renditionOf(whole, id)
  const trackKey = keyForTrack(protection, rendition.trackId)
  if (trackKey === undefined) return yield* new KeyError({ error: `No key for track ${rendition.trackId} of ${whole.stream}.` })
  const own = new Map(rendition.segments.map((segment) => [segment.n, segment]))
  const last = rendition.segments.at(-1)
  const edge = last === undefined ? undefined : { n: last.n + 1, decodeTime: last.decodeTime + Math.round(last.duration * rendition.timescale) }
  return function*(n: number) {
    const segment = edge?.n === n ? edge : own.get(n)
    if (segment === undefined) return yield* new UnknownRendition({ error: `Rendition ${id} of ${whole.stream} has no segment ${n}.` })
    const placed = yield* placedKey(trackKey, segment.n, segment.decodeTime / rendition.timescale, protection.rotation !== undefined)
    const current = yield* periodAt(placed, rendition.timescale, segment.decodeTime)
    if (current.key.length !== AES_128_BYTES) {
      return yield* new KeyError({ error: `A key of track ${rendition.trackId} of ${whole.stream} is ${current.key.length} bytes, and AES-128 takes ${AES_128_BYTES}.` })
    }
    return { kid: current.kid, key: current.key }
  }
}

/**
 * RFC 8216bis 5.2: a whole MPEG-TS segment under AES-128-CBC with PKCS7 padding, with its media sequence
 * number as the IV.
 */
const aes128Of = (ts: Uint8Array, key: Uint8Array, n: number) => {
  const cipher = createCipheriv("aes-128-cbc", key, sequenceIvOf(n))
  return concat(cipher.update(ts), cipher.final())
}

/**
 * The whole blocks of `aes128Of` over a segment still being written, which `ts` begins: CBC chains forward,
 * so they stay the first bytes of the segment `aes128Of` seals once it is whole.
 *
 * @internal
 */
export const aes128PrefixOf = (ts: Uint8Array, key: Uint8Array, n: number) =>
  createCipheriv("aes-128-cbc", key, sequenceIvOf(n)).update(ts)

/**
 * How a protected rendition is encrypted over MPEG-TS: FairPlay carries TS as SAMPLE-AES, as does a
 * protection that states it; any other is sealed whole under AES-128.
 *
 * @internal
 */
export const tsMethodOf = (protection: Protection): "AES-128" | "SAMPLE-AES" =>
  signalsFairPlay(protection) || protection.sampleAes === true ? "SAMPLE-AES" : "AES-128"

/** @internal */
export interface SampleAes {
  readonly key: Uint8Array
  readonly iv: Uint8Array
}

/**
 * The IV a SAMPLE-AES playlist states: the constant IV a `cbcs` protection carries, which the cipher
 * restarts at for every NAL unit and audio frame.
 *
 * @internal
 */
export function* sampleAesIvOf(protection: Protection): Gen<Uint8Array, KeyError> {
  if (protection.iv.length === AES_128_BYTES) return protection.iv
  return yield* new KeyError({ error: `SAMPLE-AES takes a ${AES_128_BYTES}-byte IV, and this ${protection.scheme} protection carries ${protection.iv.length}.` })
}

/**
 * The key and IV segment `n` of a rendition is muxed under, or `undefined` when it is muxed
 * clear: a clear rendition, or one `tsSealedOf` seals whole afterwards.
 *
 * @internal
 */
export function* sampleAesOf(
  index: SegmentIndex,
  id: string,
  n: number,
  protection: Protection | undefined
) {
  if (protection === undefined || tsMethodOf(protection) === "AES-128") return undefined
  const { key } = yield* (yield* tsKeysOf(index, id, protection))(n)
  return { key, iv: yield* sampleAesIvOf(protection) } satisfies SampleAes
}

/** @internal */
export function* tsSealedOf(
  index: SegmentIndex,
  id: string,
  n: number,
  ts: Uint8Array,
  protection: Protection | undefined
) {
  if (protection === undefined || tsMethodOf(protection) === "SAMPLE-AES") return ts
  const { key } = yield* (yield* tsKeysOf(index, id, protection))(n)
  return aes128Of(ts, key, n)
}

/**
 * Segment `n` of a rendition as MPEG-TS, remuxed from the clear CMAF segment the descriptor
 * addresses and encrypted as `protection` states: SAMPLE-AES in the mux, or AES-128 over it.
 */
export function* tsSegmentOf(
  index: SegmentIndex,
  id: string,
  n: number,
  source: RenditionBytes,
  protection: Protection | undefined,
  opening: Uint8Array | undefined
) {
  const rendition = yield* renditionOf(index, id)
  const bytes = yield* segmentOf(index, id, n, source, undefined)
  const init = yield* initBytesOf(rendition, source, rendition.segments.find((each) => each.n === n)?.period?.init)
  const encryption = yield* sampleAesOf(index, id, n, protection)
  const id3 = opening === undefined ? [] : [{ time: getSegmentPresentationTime(bytes, init) / rendition.timescale, data: opening }]
  return yield* tsSealedOf(index, id, n, yield* tsOf(index, id, n, init, bytes, encryption, id3), protection)
}

/**
 * The index an HLS master of `tsAudio: "muxed"` lists: every video rendition carrying the first audio rendition, its
 * bandwidths added, and no audio rendition of its own. One already carrying audio leaves the index as it is.
 *
 * @internal
 */
export const audioMuxedOf = (index: SegmentIndex): SegmentIndex => {
  const audio = index.renditions.find(({ kind }) => kind === "audio")
  const video = index.renditions.filter(({ kind }) => kind === "video")
  if (audio === undefined || video.length === 0 || video.some((each) => each.audio !== undefined)) return index
  return {
    ...index,
    renditions: video.map((rendition) => ({
      ...rendition,
      audio: { trackId: audio.trackId, codecs: audio.codecs },
      bandwidth: rendition.bandwidth + audio.bandwidth,
      averageBandwidth: rendition.averageBandwidth === undefined || audio.averageBandwidth === undefined ? undefined : rendition.averageBandwidth + audio.averageBandwidth
    }))
  }
}

/**
 * Video segment `n` as MPEG-TS with rendition `audioId`'s frames muxed in: those presented from where the segment
 * starts to where the next one does, the first segment taking every frame before it and the last every frame after,
 * so each frame is muxed once across the rendition. Encrypted as the video rendition's `.ts` is.
 *
 * @internal
 */
export function* audioMuxedTsSegmentOf(
  index: SegmentIndex,
  id: string,
  audioId: string,
  n: number,
  source: RenditionBytes,
  audioSource: RenditionBytes,
  protection: Protection | undefined
) {
  const rendition = yield* renditionOf(index, id)
  const audio = yield* renditionOf(index, audioId)
  const at = rendition.segments.findIndex((each) => each.n === n)
  const segment = rendition.segments[at]
  if (segment === undefined) return yield* new UnknownRendition({ error: `Rendition ${id} of ${index.stream} has no segment ${n}.` })
  const from = at === 0 ? Number.NEGATIVE_INFINITY : segment.start
  const to = rendition.segments[at + 1]?.start ?? Number.POSITIVE_INFINITY
  const overlapping = audio.segments.filter(({ duration, start }) => start < to + 1 && start + duration > from - 1)
  const [bytes, init, audioInit] = yield* all([
    segmentOf(index, id, n, source, undefined),
    initBytesOf(rendition, source, segment.period?.init),
    initBytesOf(audio, audioSource, undefined)
  ], { concurrency: 3 })
  const audioBytes = yield* forEach(overlapping, (each) => segmentOf(index, audioId, each.n, audioSource, undefined), { concurrency: HEADS_AT_ONCE })
  const encryption = yield* sampleAesOf(index, id, n, protection)
  const ts = yield* remuxTried(id, `segment ${n}`, async () => {
    const [video, ...frames] = await Promise.all([demuxedOf("video", init, bytes), ...audioBytes.map((each) => demuxedOf("audio", audioInit, each))])
    const [first] = frames
    if (first === undefined) return muxedTsOf([video!], encryption)
    const packets = frames.flatMap((each) => each.packets).filter(({ timestamp }) => timestamp >= from - EPSILON && timestamp < to - EPSILON)
    return muxedTsOf([video!, { ...first, packets }], encryption)
  })
  return yield* tsSealedOf(index, id, n, ts, protection)
}

/**
 * Segment `n` as `container` lists it: CMAF as cut, or remuxed into MPEG-TS, `opening` an ID3 tag its timed metadata
 * PES carries where it starts.
 *
 * @internal
 */
export const servedSegmentOf = (container: "cmaf" | "ts", index: SegmentIndex, id: string, n: number, source: RenditionBytes, protection: Protection | undefined, opening: Uint8Array | undefined) =>
  container === "ts" ? tsSegmentOf(index, id, n, source, protection, opening) : segmentOf(index, id, n, source, protection)
