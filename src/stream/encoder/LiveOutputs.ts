import { base64Of, concat } from "beeframe/base/Bytes"
import { type Clock, TaggedError } from "beeframe/gen/Gen"
import { ID3_METADATA_DESCRIPTOR, METADATA_STREAM_TYPE, type PesPayload, subtitlingDescriptorOf, teletextDescriptorOf } from "beeframe/ts"
import { type OutputLink, outputLinksOf } from "beeframe/relay/Relay"
import { frameSizeOf, RtmpTarget } from "@mediabunny/server"
import {
  addId3Metadata,
  addPrivatePesPayload,
  addScte35Section,
  CmafOutputFormat,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedVideoPacketSource,
  getInitSegmentTimescales,
  HlsImageStreamSource,
  HlsOutputFormat,
  type HlsOutputFormatOptions,
  Mp4OutputFormat,
  type MpegTsOutputFormatOptions,
  MpegTsOutputFormat,
  type MpegTsPrivateStream,
  type MpegTsPrivateStreamDeclaration,
  Output,
  PathedTarget,
  StreamTarget,
  SubtitleCueSource,
  type Target,
  type VideoSample
} from "mediabunny"
import { audioMetadataOf } from "./Audio.ts"
import { refuseUncarried, scaledOf, writtenTo } from "./Conversions.ts"
import { type M2tsSettings, m2tsOptionsOf } from "./Encode.ts"
import type { LiveRendition } from "./Live.ts"
import { type SpanCue, TEXT_TRACK } from "./LiveText.ts"
import { NEAR } from "./LiveTiming.ts"
import { smoothFragmentOf, smoothHeaderOf, smoothManifestOf } from "./Smooth.ts"
import { refuseSt2110Output, type St2110Output, st2110SenderOf } from "./St2110.ts"
import { imageOf, sheetOf } from "./Thumbnails.ts"

/** The receiver or an output's server answered a push with something other than `2xx`: DASH-IF Live Media Ingest's `403`, `412`, `415`, `400` or a `5xx`, or a Smooth ingest POST answered before its stream ended. */
export class PushRefused extends TaggedError("PushRefused")<{ readonly error: string; readonly url: string; readonly status: number }> {}

/** @internal */
export const urlUnder = (base: string, path: string) => new URL(path, base.endsWith("/") ? base : `${base}/`).href

/** @internal */
export const sent = async (push: (request: Request) => Promise<Response>, request: Request) => {
  const response = await push(request)
  if (!response.ok) throw new PushRefused({ url: request.url, status: response.status, error: await response.text() })
}

/** The PID an MPEG-TS output carries SCTE-35 on, as MediaLive's default (500). */
export const TS_SCTE35_PID = 500

/** The PID an MPEG-TS output passes teletext through on, as MediaLive's default (499). */
export const TS_TELETEXT_PID = 499

/** The PID an MPEG-TS output passes DVB subtitles through on, the first of MediaLive's default range (460). */
export const TS_DVB_SUBTITLES_PID = 460

/** The PID an MPEG-TS output carries timed ID3 on, as MediaLive's default (502). */
export const TS_TIMED_METADATA_PID = 502

/** An MPEG-TS output that passes no such stream through. */
export const NO_PASSTHROUGH = null

export interface OutputBase<C extends string> {
  /** What `onOutputError` reports it by. */
  readonly name: string
  readonly container: C
}

/** An output of the pushed tracks it names (`v0`, `a0`, …; one video at most but in HLS). */
export interface TrackedOutput<C extends string> extends OutputBase<C> {
  readonly tracks: ReadonlyArray<string>
}

/** What an MPEG-TS output or archive carries beside its tracks. */
export interface TsCarriage {
  /** The PID its SCTE-35 sections ride, listed in the PMT with stream type 0x86: `TS_SCTE35_PID`. */
  readonly scte35Pid: number
  /** The PID the on-air input's teletext stream rides, every page of the first its PMT lists with a teletext_descriptor, PES for PES: `TS_TELETEXT_PID`, or `NO_PASSTHROUGH`. */
  readonly teletextPid: number | typeof NO_PASSTHROUGH
  /** The PID the DVB subtitle stream the on-air input's `dvbSubtitles` selects rides, PES for PES: `TS_DVB_SUBTITLES_PID`, or `NO_PASSTHROUGH`. */
  readonly dvbSubtitlesPid: number | typeof NO_PASSTHROUGH
  /** The PID each scheduled or carried ID3 tag rides as a PES of its own, stream type 0x15 with an `ID3 ` metadata_descriptor: `TS_TIMED_METADATA_PID`, or `NO_PASSTHROUGH`. */
  readonly timedMetadataPid: number | typeof NO_PASSTHROUGH
  /** Its multiplex: `M2TS_DEFAULTS`. */
  readonly m2ts: M2tsSettings
}

/**
 * MediaLive's UDP, SRT and RIST output groups: the tracks it names muxed as a single program into the `Target` that
 * `targetOf` returns, asked for again each time the output reconnects: `@mediabunny/server`'s `SrtTarget` or
 * `RistTarget`, or any other.
 */
export interface MpegTsOutput extends TrackedOutput<"mpegts">, TsCarriage {
  readonly targetOf: () => Target
}

/**
 * MediaLive's RTMP ad markers `ON_CUE_POINT_SCTE35`: every SCTE-35 splice the channel carries or schedules sent on an
 * `RtmpTarget` as an AMF0 `onCuePoint` at its splice time, Elemental's shape: `name` `scte35`, `type` `event`, `time` in
 * seconds, and string `parameters` of the section in base64 (`cue`), its splice_event_id (`id`) and break duration in
 * seconds (`duration`) where it states them.
 */
export const ON_CUE_POINT_SCTE35 = "on-cue-point-scte35"

/** An RTMP or HLS output with no ad markers. */
export const NO_AD_MARKERS = "none"

export type RtmpAdMarkers = typeof ON_CUE_POINT_SCTE35 | typeof NO_AD_MARKERS

/** MediaLive's default: no ad markers. */
export const RTMP_AD_MARKERS: RtmpAdMarkers = NO_AD_MARKERS

/** MediaLive's RTMP output group: fragmented MP4 into the fork's `RtmpTarget`, which publishes it as FLV, or any other `Target`. */
export interface FragmentedMp4Output extends TrackedOutput<"fmp4"> {
  /** `RTMP_AD_MARKERS`; `ON_CUE_POINT_SCTE35` on a target that is not an `RtmpTarget` is refused. */
  readonly adMarkers: RtmpAdMarkers
  readonly targetOf: () => Target
}

/** MediaLive's archive rollover default: seconds of each archive file. */
export const ARCHIVE_ROLLOVER_SECONDS = 300

/**
 * MediaLive's archive output group: the tracks it names muxed as one MPEG-TS program, carried as an `MpegTsOutput`'s
 * are, into a new file each `rolloverSeconds` of the channel's timeline, cut on the first key frame of its video (or its
 * first track) at or after each whole multiple, each file written to the `Target` `targetOf(path)` returns for `<n>.ts`,
 * `n` the multiple it opens in. `rolloverSeconds` is a multiple of `segmentSeconds`, where the key frames are.
 */
export interface ArchiveOutput extends TrackedOutput<"archive">, TsCarriage {
  /** `ARCHIVE_ROLLOVER_SECONDS`. */
  readonly rolloverSeconds: number
  readonly targetOf: (path: string) => Target
}

/** Segments a live HLS media playlist lists, as MediaLive's default (10). */
export const HLS_PLAYLIST_SEGMENTS = 10

/** Segments of each HLS media playlist kept at its destination, those it lists among them, as MediaLive's default (21). */
export const HLS_KEEP_SEGMENTS = 21

/**
 * MediaLive's ad markers: every SCTE-35 splice the channel carries or schedules as HLS tags on the segment it opens,
 * `EXT-X-DATERANGE` (`SCTE35-OUT`/`-IN`, or `SCTE35-CMD` for one that opens or closes no avail), Elemental's
 * `EXT-X-CUE-OUT`/`-CONT`/`-IN`, those beside `EXT-OATCLS-SCTE35`, or `NO_AD_MARKERS`.
 */
export type HlsAdMarkers = typeof NO_AD_MARKERS | "daterange" | "elemental-scte35" | "elemental"

/** MediaLive's default: no ad markers. */
export const HLS_AD_MARKERS: HlsAdMarkers = NO_AD_MARKERS

/** MediaLive's Program date time `EXCLUDE`, its default. */
export const NO_PROGRAM_DATE_TIME = null

/** An HLS output with no trick-play image stream. */
export const NO_IMAGE_STREAM = null

/**
 * MediaLive's frame capture to HLS, an image-based trick track: the channel's picture every `tileSeconds` from the
 * output's opening, `width` pixels wide (its height keeping the picture's aspect, rounded to even) at JPEG `quality`
 * (1 to 100), `columns * rows` tiles to a sheet, each full sheet an image media playlist entry of
 * `columns * rows * tileSeconds` with `EXT-X-TILES`, announced by `EXT-X-IMAGE-STREAM-INF`, on the output's own live
 * window. Each picture is scaled to its tile as it is taken, so a filling sheet holds `columns * rows` tile-sized pictures.
 */
export interface HlsImageStream {
  readonly columns: number
  readonly rows: number
  readonly tileSeconds: number
  readonly width: number
  readonly quality: number
}

/**
 * MediaLive's HLS output group: every track it names, each video rung a variant, the audio its group and the text track
 * (`TEXT_TRACK`) a WebVTT `SUBTITLES` rendition in its language, written as a
 * live multivariant playlist (`master.m3u8`), a media playlist per track listing the last `playlistSegments`, and their
 * `cmaf` or `mpegts` segments cut on the channel's segments, each file to the `Target` `targetOf(path)` returns for it,
 * a playlist's every rewrite to a new one, and each segment `remove`d once `keepSegments` newer ones are written:
 * `putTo` for WebDAV or HTTP `PUT` and `DELETE`. A reconnect writes the playlists anew. Its segments are timed on the
 * channel's own timeline, an `mpegts` one carrying the splices `adMarkers` marks on `scte35Pid`.
 */
export interface HlsOutput extends TrackedOutput<"hls"> {
  readonly segmentFormat: "cmaf" | "mpegts"
  /** `HLS_PLAYLIST_SEGMENTS`. */
  readonly playlistSegments: number
  /** `HLS_KEEP_SEGMENTS`, at least `playlistSegments`. */
  readonly keepSegments: number
  readonly targetOf: (path: string) => Target
  readonly remove: (path: string) => Promise<void>
  /** `HLS_AD_MARKERS`. */
  readonly adMarkers: HlsAdMarkers
  /** The PID an `mpegts` segment's SCTE-35 sections ride: `TS_SCTE35_PID`. */
  readonly scte35Pid: number
  /** Timed metadata `PASSTHROUGH`, every ID3 tag the schedule or the on-air input carries: a PES on this PID of an `mpegts` segment, an `emsg` of the fork's `ID3_EMSG_SCHEME` in a `cmaf` one (any PID stating it): `TS_TIMED_METADATA_PID`, or `NO_PASSTHROUGH`. */
  readonly timedMetadataPid: number | typeof NO_PASSTHROUGH
  /** Program date time `INCLUDE` on every segment, dated by this clock (Program date time clock `SYSTEM_CLOCK`) as the output opens, or `NO_PROGRAM_DATE_TIME`; `daterange` markers need it. */
  readonly programDateTime: Clock | typeof NO_PROGRAM_DATE_TIME
  /** A trick-play image stream of the picture on air, or `NO_IMAGE_STREAM`. */
  readonly imageStream: HlsImageStream | typeof NO_IMAGE_STREAM
}

/**
 * MediaLive's Microsoft Smooth output group: each track it names pushed by Smooth Streaming ingest, one long-lived
 * chunked POST per track to `<publishingPoint>/Streams(<track>)` through `push`, the CMAF init as its head with a Live
 * Server Manifest Box, then each segment's `moof` and `mdat` with a `tfxd` of its decode time and duration, as it is
 * pushed. A refused, failed or early-answered POST is reported as `PushRefused`, one holding `outputBacklogBytes` its
 * server has not read as `OutputBehind`, and it opens again `outputReconnectSeconds` later, at the head of the next segment.
 */
export interface SmoothOutput extends TrackedOutput<"mss"> {
  /** The publishing point's URL, `https://ingest.example/live.isml`. */
  readonly publishingPoint: string
  readonly push: (request: Request) => Promise<Response>
}

export type LiveOutput = MpegTsOutput | FragmentedMp4Output | HlsOutput | ArchiveOutput | SmoothOutput | St2110Output

/**
 * A frame capture output, as MediaLive's: the channel's picture every `everySeconds` of its timeline, as a JPEG
 * `height` pixels high at `quality` (1 to 100), written whole to the `Target` that `targetOf(n)` returns for the capture
 * at `n * everySeconds`.
 */
export interface FrameCapture {
  /** What `onOutputError` reports it by. */
  readonly name: string
  readonly everySeconds: number
  readonly height: number
  readonly quality: number
  readonly targetOf: (n: number) => Target
}

/**
 * An `HlsOutput`'s `targetOf` and `remove` over WebDAV or HTTP, as MediaLive's WebDAV and basic PUT destinations: each
 * file `PUT` whole through the host's `push` to `<base>/<path>` and each segment the output removes `DELETE`d there, a
 * refusal failing the output with `PushRefused` and any retry the host's own.
 */
export const putTo = (push: (request: Request) => Promise<Response>, base: string): Pick<HlsOutput, "remove" | "targetOf"> => ({
  targetOf: (path) => {
    const writes: Array<{ readonly data: Uint8Array; readonly position: number }> = []
    return new StreamTarget(new WritableStream({
      write: ({ data, position }) => void writes.push({ data: data.slice(), position }),
      close: () => {
        const bytes = new Uint8Array(writes.reduce((end, { data, position }) => Math.max(end, position + data.length), 0))
        for (const { data, position } of writes) bytes.set(data, position)
        return sent(push, new Request(urlUnder(base, path), { method: "PUT", body: bytes }))
      }
    }))
  },
  remove: (path) => sent(push, new Request(urlUnder(base, path), { method: "DELETE" }))
})

/** @internal */
export type Passed = "teletext" | "dvbSubtitles"

/** @internal */
export interface HeardPes extends PesPayload {
  readonly kind: Passed
}

/** What the channel hands its outputs; a `cue` is a splice's section verbatim at its splice time, with whether it opens (`true`) or closes (`false`) an avail, its splice_event_id and its break's seconds, as it decodes. */
type Carried =
  | { readonly type: "video"; readonly track: string; readonly packet: EncodedPacket; readonly config: VideoDecoderConfig | undefined }
  | { readonly type: "audio"; readonly track: string; readonly packet: EncodedPacket; readonly config: AudioDecoderConfig | undefined }
  | { readonly type: "segment"; readonly track: string; readonly kind: "video" | "audio"; readonly init: Uint8Array; readonly segment: Uint8Array; readonly seconds: number }
  | { readonly type: "cue"; readonly section: Uint8Array; readonly time: number; readonly out: boolean | null; readonly id: number | null; readonly seconds: number | null }
  | { readonly type: "id3"; readonly time: number; readonly data: Uint8Array }
  | { readonly type: "pes"; readonly pes: HeardPes }
  | { readonly type: "text"; readonly cue: SpanCue }
  | { readonly type: "picture"; readonly sample: VideoSample; readonly time: number }

interface OutputChannel {
  readonly renditions: ReadonlyArray<LiveRendition>
  readonly tracks: ReadonlyArray<string>
  readonly segmentSeconds: number
  /** Whether an input pushes the text track. */
  readonly texting: boolean
  /** The stream of `kind` the on-air input carries, which an MPEG-TS output declares as it opens. */
  readonly passingOf: (kind: Passed) => MpegTsPrivateStream | undefined
  /** The ISO 639-2 language a track states, `und` for none. */
  readonly languageOf: (track: string) => string
  readonly backlogBytes: number
  readonly reconnectSeconds: number
  readonly drainSeconds: number
  readonly onOutputError: (output: string, error: Error) => void
  readonly clock: Clock
  /** Aborts once the channel stops, ending what an output paces. */
  readonly signal: AbortSignal
}

/** One step an output's link runs in order: `bytes` counted against its backlog until it has run, `settle` once it has run or been dropped. */
interface Step {
  readonly bytes: number
  readonly run: () => Promise<void>
  readonly settle: (() => void) | undefined
}

interface Connection {
  readonly start: () => Promise<void>
  readonly steps: (carried: Carried) => ReadonlyArray<Step>
  readonly finish: () => Promise<void>
  readonly cancel: () => void
}

/**
 * One output as the channel drives it, one implementation per container: what it is reported by, the time the first
 * carried thing that opens it opens it at, how it connects there (`failed` failing the connection from outside a step),
 * whether a failure reconnects it, and the PES of each kind it passes through, which the inputs are read for.
 */
interface Carrier {
  readonly name: string
  readonly reconnects: boolean
  readonly passes: Record<Passed, boolean>
  readonly opensAt: (carried: Carried) => number | undefined
  readonly connect: (opened: number, failed: (error: Error) => void) => Connection
}

interface Configs {
  readonly video: Map<string, VideoDecoderConfig>
  readonly audio: Map<string, AudioDecoderConfig>
}

const stepOf = (run: () => Promise<void>, bytes = 0): Step => ({ bytes, run, settle: undefined })

const NO_PASSES = { teletext: false, dvbSubtitles: false } satisfies Record<Passed, boolean>

const passesOf = (output: TsCarriage) => ({ teletext: output.teletextPid !== NO_PASSTHROUGH, dvbSubtitles: output.dvbSubtitlesPid !== NO_PASSTHROUGH })

const renditionOf = (output: TrackedOutput<string>, track: string, channel: OutputChannel) => {
  const rendition = channel.renditions[channel.tracks.indexOf(track)]
  if (rendition === undefined) throw new Error(`the output ${output.name} names ${track}, which is not one of the channel's tracks`)
  return rendition
}

const mediaOf = (output: TrackedOutput<string>) => output.tracks.filter((track) => track !== TEXT_TRACK)

const refuseTracks = (output: TrackedOutput<string>, channel: OutputChannel, codecs: ReadonlyArray<string>, texts: boolean, videos: number) => {
  if (output.tracks.includes(TEXT_TRACK) && !texts) throw new Error(`the output ${output.name} names the text track, which only an HLS output carries`)
  if (output.tracks.includes(TEXT_TRACK) && !channel.texting) throw new Error(`the output ${output.name} names the text track, which no input pushes`)
  const named = mediaOf(output).map((track) => renditionOf(output, track, channel))
  if (named.filter(({ type }) => type === "video").length > videos) throw new Error(`the output ${output.name} muxes one video rung at most`)
  refuseUncarried(`the ${output.container} output ${output.name}`, codecs, named.map(({ codec }) => codec))
}

const muxedOpensAt = (output: TrackedOutput<string>, channel: OutputChannel) => {
  const video = mediaOf(output).find((track) => renditionOf(output, track, channel).type === "video")
  return (carried: Carried) => {
    if (carried.type !== "video" && carried.type !== "audio") return undefined
    const opens = video === undefined ? output.tracks.includes(carried.track) : carried.track === video && carried.packet.type === "key"
    return opens ? carried.packet.timestamp : undefined
  }
}

const configuredOnce = <C>(add: (packet: EncodedPacket, meta: { readonly decoderConfig: C } | undefined) => Promise<void>, configOf: () => C | undefined) => {
  let first = true
  return (packet: EncodedPacket) => {
    const decoderConfig = first ? configOf() : undefined
    first = false
    return add(packet, decoderConfig === undefined ? undefined : { decoderConfig })
  }
}

const muxedFileOf = (output: TrackedOutput<string>, muxed: Output, channel: OutputChannel, configs: Configs) => {
  const adds = new Map<string, (packet: EncodedPacket) => Promise<void>>()
  const sources: Array<EncodedVideoPacketSource | EncodedAudioPacketSource> = []
  for (const track of mediaOf(output)) {
    const rendition = renditionOf(output, track, channel)
    if (rendition.type === "video") {
      const source = new EncodedVideoPacketSource(rendition.codec)
      muxed.addVideoTrack(source, rendition.afd === undefined ? {} : { activeFormatDescription: rendition.afd })
      sources.push(source)
      adds.set(track, configuredOnce((packet, meta) => source.add(packet, meta), () => configs.video.get(track)))
    } else {
      const source = new EncodedAudioPacketSource(rendition.codec)
      muxed.addAudioTrack(source, audioMetadataOf(rendition, channel.languageOf(track)))
      sources.push(source)
      adds.set(track, configuredOnce((packet, meta) => source.add(packet, meta), () => configs.audio.get(track)))
    }
  }
  const cues = output.tracks.includes(TEXT_TRACK) ? new SubtitleCueSource("webvtt") : undefined
  const language = channel.languageOf(TEXT_TRACK)
  if (cues !== undefined) muxed.addSubtitleTrack(cues, language === "und" ? {} : { languageCode: language })
  let described = false
  const text = cues === undefined ? undefined : (cue: SpanCue) => {
    const config = described ? undefined : { config: { description: "WEBVTT" } }
    described = true
    return cues.add(cue, config)
  }
  return {
    output: muxed,
    adds,
    text,
    close: () => {
      sources.forEach((source) => source.close())
      cues?.close()
    }
  }
}

type MuxedFile = ReturnType<typeof muxedFileOf>

const packetStepsOf = (opened: number, adds: (track: string) => ((packet: EncodedPacket) => Promise<void>) | undefined) => {
  const keyed = new Set<string>()
  return (track: string, packet: EncodedPacket): ReadonlyArray<Step> => {
    const add = adds(track)
    if (add === undefined || packet.timestamp < opened || (!keyed.has(track) && packet.type !== "key")) return []
    keyed.add(track)
    return [stepOf(() => add(packet), packet.data.byteLength)]
  }
}

const DESCRIBED = {
  teletext: ({ teletext }) => teletextDescriptorOf(teletext === undefined ? [] : teletext),
  dvbSubtitles: ({ subtitles }) => subtitlingDescriptorOf(subtitles === undefined ? [] : subtitles)
} satisfies Record<Passed, (stream: MpegTsPrivateStream) => Uint8Array>

const tsCodecs = () => new MpegTsOutputFormat().getSupportedCodecs()

const tsCarriageOf = (output: TsCarriage, opened: number, channel: OutputChannel, muxed: () => Output) => {
  const pids = new Map<Passed, number>()
  const declared: Array<MpegTsPrivateStreamDeclaration> = []
  for (const [kind, pid] of [["teletext", output.teletextPid], ["dvbSubtitles", output.dvbSubtitlesPid]] as const) {
    const stream = pid === NO_PASSTHROUGH ? undefined : channel.passingOf(kind)
    if (pid === NO_PASSTHROUGH || stream === undefined) continue
    pids.set(kind, pid)
    declared.push({ pid, streamType: stream.streamType, descriptors: [DESCRIBED[kind](stream)] })
  }
  const { timedMetadataPid } = output
  if (timedMetadataPid !== NO_PASSTHROUGH) declared.push({ pid: timedMetadataPid, streamType: METADATA_STREAM_TYPE, descriptors: [ID3_METADATA_DESCRIPTOR] })
  return {
    formatOf: () => new MpegTsOutputFormat({ ...m2tsOptionsOf(output.m2ts), timestampOffset: 0, scte35Pid: output.scte35Pid, privateStreams: declared }),
    steps: (carried: Carried): ReadonlyArray<Step> => {
      if (carried.type === "cue") return [stepOf(async () => addScte35Section(muxed(), carried.section))]
      if (carried.type === "id3") return timedMetadataPid === NO_PASSTHROUGH || carried.time < opened ? [] : [stepOf(async () => addPrivatePesPayload(muxed(), { pid: timedMetadataPid, time: carried.time, data: carried.data }))]
      if (carried.type !== "pes") return []
      const { data, kind, time } = carried.pes
      const pid = pids.get(kind)
      return pid === undefined || time < opened ? [] : [stepOf(async () => addPrivatePesPayload(muxed(), { pid, time, data }))]
    }
  }
}

const mpegTsCarrierOf = (output: MpegTsOutput, channel: OutputChannel, configs: Configs): Carrier => {
  refuseTracks(output, channel, tsCodecs(), false, 1)
  return {
    name: output.name,
    reconnects: true,
    passes: passesOf(output),
    opensAt: muxedOpensAt(output, channel),
    connect: (opened) => {
      let file: MuxedFile | undefined
      const carriage = tsCarriageOf(output, opened, channel, () => file!.output)
      file = muxedFileOf(output, new Output({ format: carriage.formatOf(), target: output.targetOf() }), channel, configs)
      return muxedConnectionOf(() => file!, opened, carriage.steps, (track) => file!.adds.get(track))
    }
  }
}

/** A muxed output's connection to the file `fileOf` gives now, each track's packets from its first key frame at or after `opened` handed to `adds`, everything else to `others`. */
const muxedConnectionOf = (fileOf: () => MuxedFile, opened: number, others: (carried: Carried) => ReadonlyArray<Step>, adds: (track: string) => ((packet: EncodedPacket) => Promise<void>) | undefined): Connection => {
  const packetSteps = packetStepsOf(opened, adds)
  return {
    start: () => fileOf().output.start(),
    steps: (carried) => (carried.type === "video" || carried.type === "audio" ? packetSteps(carried.track, carried.packet) : others(carried)),
    finish: () => {
      fileOf().close()
      return fileOf().output.finalize()
    },
    cancel: () => void fileOf().output.cancel().catch(() => undefined)
  }
}

const archiveCarrierOf = (output: ArchiveOutput, channel: OutputChannel, configs: Configs): Carrier => {
  refuseTracks(output, channel, tsCodecs(), false, 1)
  const { rolloverSeconds } = output
  const { segmentSeconds } = channel
  if (Math.abs(rolloverSeconds / segmentSeconds - Math.round(rolloverSeconds / segmentSeconds)) > NEAR) throw new Error(`the output ${output.name} rolls over every ${rolloverSeconds} s, which is not a whole number of ${segmentSeconds} s segments`)
  const tracks = mediaOf(output)
  const video = tracks.find((track) => renditionOf(output, track, channel).type === "video")
  const lead = video === undefined ? tracks[0] : video
  const slotOf = (at: number) => Math.floor((at + NEAR) / rolloverSeconds)
  return {
    name: output.name,
    reconnects: true,
    passes: passesOf(output),
    opensAt: muxedOpensAt(output, channel),
    connect: (opened) => {
      let file: MuxedFile | undefined
      const carriage = tsCarriageOf(output, opened, channel, () => file!.output)
      const fileAt = (slot: number) => muxedFileOf(output, new Output({ format: carriage.formatOf(), target: output.targetOf(`${slot}.ts`) }), channel, configs)
      let slot = slotOf(opened)
      let fileSlot = slot
      file = fileAt(slot)
      const ahead: Array<{ readonly track: string; readonly packet: EncodedPacket }> = []
      const into = (track: string, packet: EncodedPacket) => {
        if (track === lead || slotOf(packet.timestamp) <= fileSlot) return file!.adds.get(track)!(packet)
        ahead.push({ track, packet })
        return Promise.resolve()
      }
      const rolled = (track: string, packet: EncodedPacket): ReadonlyArray<Step> => {
        if (track !== lead || packet.type !== "key" || slotOf(packet.timestamp) <= slot) return []
        slot = slotOf(packet.timestamp)
        const opens = slot
        return [stepOf(async () => {
          file!.close()
          await file!.output.finalize()
          file = fileAt(opens)
          fileSlot = opens
          await file.output.start()
          for (const held of ahead.splice(0)) await into(held.track, held.packet)
        })]
      }
      const muxed = muxedConnectionOf(() => file!, opened, carriage.steps, (track) => (tracks.includes(track) ? (packet) => into(track, packet) : undefined))
      return {
        ...muxed,
        steps: (carried) => {
          const steps = muxed.steps(carried)
          if (carried.type !== "video" && carried.type !== "audio") return steps
          return steps.length === 0 ? steps : [...rolled(carried.track, carried.packet), ...steps]
        }
      }
    }
  }
}

type CuePointParameters = { cue: string; id?: string; duration?: string }

const fragmentedMp4CarrierOf = (output: FragmentedMp4Output, channel: OutputChannel, configs: Configs): Carrier => {
  const format = () => new Mp4OutputFormat({ fastStart: "fragmented" })
  refuseTracks(output, channel, format().getSupportedCodecs(), false, 1)
  return {
    name: output.name,
    reconnects: true,
    passes: NO_PASSES,
    opensAt: muxedOpensAt(output, channel),
    connect: (opened) => {
      const target = output.targetOf()
      const marked = output.adMarkers === ON_CUE_POINT_SCTE35
      if (marked && !(target instanceof RtmpTarget)) throw new Error(`the output ${output.name} marks splices as RTMP onCuePoint, which only an RtmpTarget carries`)
      const cuePoints = marked && target instanceof RtmpTarget ? target : undefined
      const file = muxedFileOf(output, new Output({ format: format(), target }), channel, configs)
      return muxedConnectionOf(() => file, opened, (carried) => {
        if (carried.type !== "cue" || cuePoints === undefined) return []
        const parameters: CuePointParameters = { cue: base64Of(carried.section) }
        if (carried.id !== null) parameters.id = `${carried.id}`
        if (carried.seconds !== null) parameters.duration = `${carried.seconds}`
        return [stepOf(async () => cuePoints.sendCuePoint({ name: "scte35", type: "event", time: carried.time, parameters }))]
      }, (track) => file.adds.get(track))
    }
  }
}

/**
 * A picture every `everySeconds` from `origin`: for a picture at `time` lasting `duration`, the whole multiple it is the
 * first at or past, and how many multiples that is since the last one picked, or `undefined` for a picture it skips.
 */
const pickerOf = (everySeconds: number, origin: number) => {
  let taken = -1
  return (time: number, duration: number) => {
    const n = Math.ceil((time - origin - NEAR) / everySeconds)
    if (n <= taken || n * everySeconds >= time - origin + duration - NEAR) return undefined
    const repeats = n - taken
    taken = n
    return { n, repeats }
  }
}

/** The picked picture's one step: a clone of it, counted against the output's backlog until `run` has taken it. */
const pictureStepOf = (sample: VideoSample, run: (frame: VideoSample) => Promise<void>): Step => {
  const frame = sample.clone()
  return { bytes: frame.allocationSize(), run: () => run(frame), settle: () => frame.close() }
}

interface Sheet {
  readonly stream: HlsImageStream
  readonly source: HlsImageStreamSource
  readonly tiles: Array<VideoSample>
  readonly picked: ReturnType<typeof pickerOf>
}

const sheetStepsOf = (sheet: Sheet, sample: VideoSample, time: number): ReadonlyArray<Step> => {
  const { columns, quality, rows, tileSeconds, width } = sheet.stream
  const picked = sheet.picked(time, sample.duration)
  if (picked === undefined) return []
  const tileResolution = { width, height: 2 * Math.round((width * sample.displayHeight) / sample.displayWidth / 2) }
  return [pictureStepOf(sample, async (frame) => {
    for (let tile = 0; tile < picked.repeats; tile++) {
      sheet.tiles.push(await scaledOf(frame, tileResolution.width, tileResolution.height))
      if (sheet.tiles.length < columns * rows) continue
      const tiles = sheet.tiles.splice(0)
      await sheet.source.add(await sheetOf(tiles, tileResolution, { columns, rows }, quality), { layout: { columns, rows }, tileResolution, tileDuration: tileSeconds })
    }
  })]
}

const hlsCarrierOf = (output: HlsOutput, channel: OutputChannel, configs: Configs): Carrier => {
  const segmentFormatOf = () => {
    if (output.segmentFormat === "cmaf") return new CmafOutputFormat()
    const options: MpegTsOutputFormatOptions = { timestampOffset: 0 }
    if (output.adMarkers !== NO_AD_MARKERS) options.scte35Pid = output.scte35Pid
    if (output.timedMetadataPid !== NO_PASSTHROUGH) options.timedMetadataPid = output.timedMetadataPid
    return new MpegTsOutputFormat(options)
  }
  refuseTracks(output, channel, segmentFormatOf().getSupportedCodecs(), true, Infinity)
  if (output.keepSegments < output.playlistSegments) throw new Error(`the output ${output.name} keeps fewer segments than its playlists list`)
  if (output.adMarkers === "daterange" && output.programDateTime === NO_PROGRAM_DATE_TIME) throw new Error(`the output ${output.name} marks splices as date ranges, which need its program date times`)
  const { imageStream } = output
  if (imageStream !== NO_IMAGE_STREAM && !([imageStream.columns, imageStream.rows, imageStream.width].every((count) => Number.isInteger(count) && count > 0) && imageStream.tileSeconds > 0)) throw new Error(`the output ${output.name} states an image stream whose columns, rows or width is not a positive whole number, or whose tileSeconds is not positive`)
  return {
    name: output.name,
    reconnects: true,
    passes: NO_PASSES,
    opensAt: muxedOpensAt(output, channel),
    connect: (opened) => {
      const sheet: Sheet | undefined = imageStream === NO_IMAGE_STREAM ? undefined : { stream: imageStream, source: new HlsImageStreamSource(), tiles: [], picked: pickerOf(imageStream.tileSeconds, opened) }
      const behind = new Map<number, Array<string>>()
      const options: HlsOutputFormatOptions = {
        segmentFormat: segmentFormatOf(),
        mediaTimestampBase: opened,
        adMarkers: output.adMarkers,
        programDateTime: output.programDateTime === NO_PROGRAM_DATE_TIME ? null : new Date(output.programDateTime.now() - opened * 1000),
        targetDuration: channel.segmentSeconds,
        live: true,
        maxLiveSegmentCount: output.playlistSegments,
        onSegmentPopped: (path, { playlist: { n } }) => {
          const kept = behind.get(n) ?? []
          behind.set(n, kept)
          kept.push(path)
          return kept.length > output.keepSegments - output.playlistSegments ? output.remove(kept.shift()!) : undefined
        }
      }
      if (sheet !== undefined) options.imageStream = sheet.source
      const file = muxedFileOf(output, new Output({ format: new HlsOutputFormat(options), target: new PathedTarget("master.m3u8", ({ path }) => output.targetOf(path)) }), channel, configs)
      const muxed = muxedConnectionOf(() => file, opened, (carried) => {
        switch (carried.type) {
          case "cue":
            return output.adMarkers === NO_AD_MARKERS ? [] : [stepOf(async () => addScte35Section(file.output, carried.section, { outOfNetwork: carried.out, breakDuration: carried.seconds }))]
          case "id3":
            return output.timedMetadataPid === NO_PASSTHROUGH || carried.time < opened ? [] : [stepOf(async () => addId3Metadata(file.output, { time: carried.time, data: carried.data }))]
          case "text": {
            const { text } = file
            return text === undefined || carried.cue.timestamp < opened - NEAR ? [] : [stepOf(() => text(carried.cue))]
          }
          case "picture":
            return sheet === undefined ? [] : sheetStepsOf(sheet, carried.sample, carried.time)
          default:
            return []
        }
      }, (track) => file.adds.get(track))
      return {
        ...muxed,
        cancel: () => {
          muxed.cancel()
          sheet?.tiles.splice(0).forEach((tile) => tile.close())
        },
        finish: () => {
          sheet?.tiles.splice(0).forEach((tile) => tile.close())
          return muxed.finish()
        }
      }
    }
  }
}

const smoothCarrierOf = (output: SmoothOutput, track: string, channel: OutputChannel): Carrier => {
  if (!channel.tracks.includes(track)) throw new Error(`the Smooth output ${output.name} names ${track}, which is no pushed video or audio track`)
  const url = urlUnder(output.publishingPoint, `Streams(${track})`)
  return {
    name: output.name,
    reconnects: true,
    passes: NO_PASSES,
    opensAt: (carried) => (carried.type === "segment" && carried.track === track ? 0 : undefined),
    connect: (_, failed) => {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
      const writer = writable.getWriter()
      let closing = false
      const answered = output.push(new Request(url, { method: "POST", body: readable, duplex: "half", headers: { "Content-Type": "video/mp4" } }))
      const refusalOf = async (response: Response) => new PushRefused({ url, status: response.status, error: response.ok ? `${url} answered before its stream ended` : await response.text() })
      const early = answered.then(async (response) => {
        if (!closing) throw await refusalOf(response)
      })
      early.catch(failed)
      let headed = false
      return {
        start: () => Promise.resolve(),
        steps: (carried) => {
          if (carried.type !== "segment" || carried.track !== track) return []
          const { init, kind, seconds, segment } = carried
          const [timing] = getInitSegmentTimescales(init)
          if (timing === undefined) throw new Error("a CMAF init states its track's timescale")
          const [trackId, timescale] = timing
          const fragment = smoothFragmentOf(segment, trackId, Math.round(seconds * timescale))
          const chunk = headed ? fragment : concat(smoothHeaderOf(init, smoothManifestOf([{ name: track, kind, trackId, bitrate: (segment.length * 8) / seconds }])), fragment)
          headed = true
          return [stepOf(() => Promise.race([writer.write(chunk), early]), chunk.length)]
        },
        finish: async () => {
          closing = true
          await writer.close()
          const response = await answered
          if (!response.ok) throw await refusalOf(response)
        },
        cancel: () => void writer.abort(new Error("the output is dropped")).catch(() => undefined)
      }
    }
  }
}

const st2110CarrierOf = (output: St2110Output, channel: OutputChannel): Carrier => {
  refuseSt2110Output(output)
  const bytes = frameSizeOf(output.format)
  return {
    name: output.name,
    reconnects: false,
    passes: NO_PASSES,
    opensAt: (carried) => (carried.type === "picture" ? carried.time : undefined),
    connect: () => {
      const sender = st2110SenderOf(output, channel.clock, channel.signal)
      return {
        start: () => Promise.resolve(),
        steps: (carried) => {
          if (carried.type !== "picture") return []
          const frame = carried.sample.clone()
          return [{ bytes, run: () => sender.send(frame), settle: () => frame.close() }]
        },
        finish: () => sender.close(),
        cancel: () => sender.abort(new Error("the output is dropped"))
      }
    }
  }
}

const frameCaptureCarrierOf = (capture: FrameCapture): Carrier => ({
  name: capture.name,
  reconnects: true,
  passes: NO_PASSES,
  opensAt: (carried) => (carried.type === "picture" ? carried.time : undefined),
  connect: () => {
    const picked = pickerOf(capture.everySeconds, 0)
    return {
      start: () => Promise.resolve(),
      steps: (carried) => {
        if (carried.type !== "picture") return []
        const n = picked(carried.time, carried.sample.duration)?.n
        return n === undefined ? [] : [pictureStepOf(carried.sample, async (frame) => writtenTo(capture.targetOf(n), await imageOf(frame, capture.height, "jpeg", capture.quality)))]
      },
      finish: () => Promise.resolve(),
      cancel: () => undefined
    }
  }
})

const carriersOf = (output: LiveOutput, channel: OutputChannel, configs: Configs): ReadonlyArray<Carrier> => {
  switch (output.container) {
    case "mpegts":
      return [mpegTsCarrierOf(output, channel, configs)]
    case "archive":
      return [archiveCarrierOf(output, channel, configs)]
    case "fmp4":
      return [fragmentedMp4CarrierOf(output, channel, configs)]
    case "hls":
      return [hlsCarrierOf(output, channel, configs)]
    case "mss":
      return output.tracks.map((track) => smoothCarrierOf(output, track, channel))
    case "st2110":
      return [st2110CarrierOf(output, channel)]
  }
}

/**
 * The channel's outputs and frame captures, every container on one set of relay links: each refused as the channel
 * starts if it cannot be written as stated, opened by the first thing carried that opens it, its every step queued on its
 * own link, so a slow or failed output never holds up the channel or another, and reconnected `reconnectSeconds` after a
 * failure where its container can be. The PES carried since the leading track's last key frame are handed to an output
 * as it opens; `passes` is the PES of each kind some output passes through.
 * @internal
 */
export const outputsOf = (outputs: ReadonlyArray<LiveOutput>, captures: ReadonlyArray<FrameCapture>, channel: OutputChannel) => {
  const configs: Configs = { video: new Map(), audio: new Map() }
  const carriers = [...outputs.flatMap((output) => carriersOf(output, channel, configs)), ...captures.map(frameCaptureCarrierOf)]
  const waiting = new Set(carriers)
  const leading = channel.renditions.some(({ type }) => type === "video") ? "video" : "audio"
  let ahead: Array<HeardPes> = []
  const links = outputLinksOf<Carrier, Connection>({
    backlogBytes: channel.backlogBytes,
    reconnectSeconds: channel.reconnectSeconds,
    drainSeconds: channel.drainSeconds,
    clock: channel.clock,
    onOutputError: channel.onOutputError,
    reconnect: (carrier) => {
      if (carrier.reconnects) waiting.add(carrier)
    },
    cancel: (connection) => connection.cancel()
  })
  const queued = (carrier: Carrier, link: OutputLink<Connection>, steps: ReadonlyArray<Step>) => {
    let admitted = true
    for (const step of steps) {
      admitted &&= links.admits(carrier, link, step.bytes)
      if (!admitted) {
        step.settle?.()
        continue
      }
      links.queue(carrier, link, step.run)
      links.afterQueued(link, () => {
        links.release(link, step.bytes)
        step.settle?.()
      })
    }
  }
  const open = (carrier: Carrier, opened: number) => {
    waiting.delete(carrier)
    let link: OutputLink<Connection> | undefined
    link = links.open(carrier, () => carrier.connect(opened, (error) => {
      if (link !== undefined) links.queue(carrier, link, () => Promise.reject(error))
    }))
    if (link === undefined) return
    links.queue(carrier, link, link.connection.start)
    for (const pes of ahead) queued(carrier, link, link.connection.steps({ type: "pes", pes }))
  }
  return {
    passes: { teletext: carriers.some(({ passes }) => passes.teletext), dvbSubtitles: carriers.some(({ passes }) => passes.dvbSubtitles) },
    carry: (carried: Carried) => {
      if (carried.type === "video" && carried.config !== undefined) configs.video.set(carried.track, carried.config)
      if (carried.type === "audio" && carried.config !== undefined) configs.audio.set(carried.track, carried.config)
      if ((carried.type === "video" || carried.type === "audio") && carried.type === leading && carried.packet.type === "key") ahead = ahead.filter(({ time }) => time >= carried.packet.timestamp)
      if (carried.type === "pes") ahead.push(carried.pes)
      for (const carrier of waiting) {
        const opened = carrier.opensAt(carried)
        if (opened !== undefined) open(carrier, opened)
      }
      for (const [carrier, link] of links.entries()) queued(carrier, link, link.connection.steps(carried))
    },
    finish: () => {
      waiting.clear()
      return links.finish((connection) => connection.finish())
    },
    cancel: () => {
      waiting.clear()
      links.cancel()
    }
  }
}
