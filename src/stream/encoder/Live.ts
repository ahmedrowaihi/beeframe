import { base64Of, concat, hexOf } from "beeframe/base/Bytes"
import { type CueSegmentation, decodeCue, encodeCue, SCTE35_SCHEMES, ticks, withPtsAdjustment } from "beeframe/scte35"
import { PTS_WRAP, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { boxWalk, emsgOf, type InbandEvent, LAST_SEGMENT_BRAND } from "beeframe/scte35/Emsg"
import { type Clock, MONOTONIC_CLOCK, slept, SYSTEM_CLOCK, TaggedError } from "beeframe/gen/Gen"
import {
  aligned,
  ID3_METADATA_DESCRIPTOR,
  METADATA_STREAM_TYPE,
  type PesPayload,
  pesReaderOf,
  readTables,
  subtitlingDescriptorOf,
  tablesOf,
  teletextDescriptorOf,
  teletextPageOf,
  TS_PACKET_BYTES,
  unwrapped
} from "beeframe/ts"
import {
  addId3Metadata,
  addPrivatePesPayload,
  addScte35Section,
  AudioSample,
  AudioSampleSink,
  BufferTarget,
  chunksOf,
  type ClosedCaptionBytePair,
  CmafOutputFormat,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedVideoPacketSource,
  getInitSegmentTimescales,
  getSegmentPresentationTime,
  type MpegTsPrivateStream,
  type MpegTsPrivateStreamDeclaration,
  HlsImageStreamSource,
  HlsOutputFormat,
  Input,
  insertBoxesBeforeMoof,
  HlsInputFormat,
  ID3_EMSG_SCHEME,
  IsobmffInputFormat,
  iterateIsobmffBoxes,
  Mp4OutputFormat,
  MpegTsInputFormat,
  MpegTsOutputFormat,
  type HlsOutputFormatOptions,
  type MpegTsOutputFormatOptions,
  NullTarget,
  Output,
  PathedTarget,
  Quality,
  ReadableStreamSource,
  SCTE35_BINARY_SCHEME,
  readEmsgs,
  readMpegTsPrivateStreams,
  readScte35Sections,
  setSegmentDecodeTime,
  StreamTarget,
  type SubtitleCodec,
  SubtitleCueSource,
  type SubtitleCueSourceOptions,
  type Target,
  TargetWriter,
  VideoSample,
  VideoSampleSink
} from "mediabunny"
import { CODECS, codingOf, type HardwareAcceleration, refuseRung } from "./Coding.ts"
import { bytesOf, CREATION_TIME, refuseUncarried } from "./Conversions.ts"
import { audioSourceOf, type AudioSourceOptions, audioTrackOf, planesOf, sampleOf, silenceOf } from "./Audio.ts"
import { type AudioRendition, type AudioTrackSelection, type BurnIn, describedOf, EMBEDDED_TIMECODE, type ImageOverlay, M2TS_DEFAULTS, type M2tsSettings, m2tsOptionsOf, type VideoRung } from "./Encode.ts"
import { LOSS_SECONDS, OUTPUT_BACKLOG_BYTES, OUTPUT_DRAIN_SECONDS, OUTPUT_RECONNECT_SECONDS, type OutputLink, outputLinksOf } from "beeframe/relay/Relay"
import { LiveNormaliser } from "./Normalise.ts"
import { imageOf, sheetOf } from "./Thumbnails.ts"
import { cea708ReaderOf } from "./Cea708.ts"
import { type Cea608Channel, cea608ReaderOf, ERASED_PAIRS, fieldOf, popOnPairsOf } from "./Cea608.ts"
import { type Caption, textOf as captionTextOf } from "./Captions.ts"
import { type DvbDisplaySet, dvbSubtitleDecoderOf, followedBy } from "./DvbSubtitles.ts"
import { type DecoderConfig, looksOf, videoRungOf } from "./Picture.ts"
import type { RungStatMux } from "./Multiplex.ts"
import { type St2110Input, type St2110Output, type St2110Pictures, st2110PicturesOf, type St2110Sender, st2110SenderOf } from "./St2110.ts"
import { frameSizeOf, RtmpTarget } from "@mediabunny/server"
import { composedOf, type Multiview, refuseMultiview, scaledOf } from "./Multiview.ts"
import { fragmentTimingOf, smoothFragmentOf, smoothHeaderOf, smoothManifestOf, smoothStreamOf } from "./Smooth.ts"
import { teletextCuesOf, type TeletextCue } from "./Teletext.ts"

/** The receiver answered a push with something other than `2xx`: DASH-IF Live Media Ingest's `403`, `412`, `415`, `400` or a `5xx`. */
export class PushRefused extends TaggedError("PushRefused")<{ readonly error: string; readonly url: string; readonly status: number }> {}

/**
 * How a rung draws DVB subtitles' character-coded objects, which carry codes rather than pixels: through `drawtext` in
 * `fontFile`, a TrueType or OpenType font on the host's disk, at `fontSize` pixels of the subtitle display, scaled with it.
 */
export interface DvbBurnIn {
  readonly fontFile: string
  readonly fontSize: number
}

/**
 * A video rung of a live channel, pushed as CMAF, so it states no container and has no first pass to run. A QVBR rung's
 * `maxAverageBitrate` is `null`: a channel cannot encode a rung again to its average.
 */
export interface LiveVideoRendition extends VideoRung {
  /**
   * Burn the DVB subtitles (EN 300 743) of the input on air into the picture, scaled from their display to the rung's,
   * over its overlays, from each input's `dvbSubtitles`.
   */
  readonly burnInDvbSubtitles?: DvbBurnIn
  /**
   * Burn the text track's captions into the picture as they air, as MediaLive's burn-in from embedded or teletext
   * captions: each input's `textTrackPage`, its teletext page or CEA-608 channel, drawn in this font and style.
   */
  readonly burnInCaptions?: Omit<BurnIn, "captions">
  /**
   * The rung's picture composed of several inputs at once, as MediaLive's multiview: each tile the latest picture of
   * the input it names scaled into its rectangle, every input decoded as the channel reads it, on air or not, and the
   * layout the picture the rung scales, processes and encodes in place of the input on air's.
   */
  readonly multiview?: Multiview
  /** Its quantizer set each frame by a statistical multiplex, `multiplexOf`'s, so its `quality` states the `quantizer` it opens at. */
  readonly statMux?: RungStatMux
}

/**
 * An audio rung of a live channel, pushed as CMAF and mixed by `numberOfChannels` or `remix` (as `encode`'s, each row's
 * gains one per channel of the input on air), made from the audio track
 * `audioTrack` selects of whichever input is on air, or, left out, from that input's own `audioTrack`: MediaLive's
 * audio selector per audio output. Renditions selecting the same track share one lane of the input's sound. Its init
 * states its `language`, else that of the track it reads on the input on air when it opens.
 */
export type LiveAudioRendition = Omit<AudioRendition, "container" | "tracks" | "loudness" | "m2ts"> & { readonly audioTrack?: AudioTrackSelection }

export type LiveRendition = LiveVideoRendition | LiveAudioRendition

/** Seconds a lost input gets, once its source is declared ended, to emit what its demuxer and decoder hold before it is disposed: the end of a source that never answers it would otherwise hang the channel. */
export const DRAIN_SECONDS = 2

/** Bytes of an MPEG-TS input kept from the reads before, and scanned for SCTE-35, teletext and DVB subtitles with every byte the next read adds: enough to hold the PAT and PMT a section's or a page's PID is found by, which an encoder repeats every 100 ms. */
export const TS_SCAN_BYTES = 256 * 1024

/** An `emsg` carrying a SCTE-35 section is a few hundred bytes. */
export const EMSG_BYTES = 64 * 1024

/** A black picture: the slate of a channel with none of its own, fitted to every rung. */
export const BLACK = new VideoSample(new Uint8Array(16 * 16 * 4), { format: "RGBX", codedWidth: 16, codedHeight: 16, timestamp: 0, duration: 0 })

/** An input whose teletext the channel does not carry. */
export const NO_TELETEXT = null

/** An input whose teletext the channel pushes no text track of. */
export const NO_TEXT_TRACK = null

/** An input whose own CEA-608 CC1, in its AVC or HEVC SEI, the channel pushes as its text track, as MediaLive's embedded-to-WebVTT. */
export const EMBEDDED_CC1 = "CC1"

/** A CEA-608 channel of an input's SEI its text track is read from, as MediaLive's embedded caption selector: CC1 and CC2 in field 1, CC3 and CC4 in field 2. */
export type EmbeddedChannel = typeof EMBEDDED_CC1 | "CC2" | "CC3" | "CC4"

const EMBEDDED_CHANNELS = { CC1: 1, CC2: 2, CC3: 3, CC4: 4 } as const satisfies Record<EmbeddedChannel, Cea608Channel>

/** A CEA-708 service (1 to 63) of an input's AVC or HEVC SEI its text track is read from, as MediaLive's embedded 708 to WebVTT. */
export interface Cea708Service {
  readonly cea708Service: number
}

type Embedded = EmbeddedChannel | Cea708Service

const isEmbedded = (page: number | Embedded): page is Embedded => !Number.isInteger(page)

const isChannel = (page: Embedded): page is EmbeddedChannel => page === "CC1" || page === "CC2" || page === "CC3" || page === "CC4"

const embeddedReaderOf = (page: Embedded, closed: (cue: TeletextCue) => void) => {
  if (!isChannel(page)) {
    const read = cea708ReaderOf(page.cea708Service, ({ shown, start }, end) => closed({ start, end, lines: shown.text.split("\n") }))
    return {
      frame: (time: number, pairs: ReadonlyArray<ClosedCaptionBytePair>) => read.frame(time, pairs),
      open: () => {
        const open = read.open()
        return open === null ? null : { start: open.start, lines: open.shown.text.split("\n") }
      }
    }
  }
  const channel = EMBEDDED_CHANNELS[page]
  const read = cea608ReaderOf(channel, ({ shown, start }, end) => closed({ start, end, lines: captionTextOf(shown).split("\n") }))
  return {
    frame: (time: number, pairs: ReadonlyArray<ClosedCaptionBytePair>) => read.frame(time, pairs.filter(({ type }) => type === fieldOf(channel))),
    open: () => {
      const open = read.open()
      return open === null ? null : { start: open.start, lines: captionTextOf(open.shown).split("\n") }
    }
  }
}

/** The text track a channel pushes an input's teletext page or embedded captions as, beside its video and audio. */
export const TEXT_TRACK = "t0"

/** An input whose DVB subtitles the channel does not burn in. */
export const NO_DVB_SUBTITLES = null

/** One DVB subtitle service of an input, as its subtitling_descriptor lists it: by its ISO 639 language (`eng`), or by its composition page. */
export type DvbSubtitleSelection = { readonly language: string } | { readonly compositionPage: number }

/** Seconds of an input's own timeline it plays from `start` up to `end`, as MediaLive's input clipping of a file input. */
export interface InputClip {
  readonly start: number
  readonly end: number
}

export interface LiveInput {
  /** What a scheduled `switch` names it by. */
  readonly name: string
  /** Left out, the whole input; opened again, as on a loop, it plays the clip again. */
  readonly clip?: InputClip
  /**
   * The teletext subtitle page (`888`, say) of an MPEG-TS input carried as pop-on CEA-608 CC1 on every AVC and HEVC
   * rung, or `NO_TELETEXT`. An input whose frames carry captions in their SEI keeps those, and its teletext is not carried.
   */
  readonly teletextPage: number | typeof NO_TELETEXT
  /**
   * The teletext subtitle page of an MPEG-TS input pushed as WebVTT text track `t0` in the language its teletext_descriptor
   * states, `EMBEDDED_CC1` (or `"CC2"` to `"CC4"`) for that CEA-608 channel its video carries, a `Cea708Service` for that CEA-708 service (language `und`), or `NO_TEXT_TRACK`; a channel none of
   * whose inputs names one pushes no text track.
   */
  readonly textTrackPage: number | EmbeddedChannel | Cea708Service | typeof NO_TEXT_TRACK
  /** The audio track each audio rendition that selects none is made from while this input is on air: `PRIMARY_AUDIO`, or by index, PID or language. */
  readonly audioTrack: AudioTrackSelection
  /** The DVB subtitle service of an MPEG-TS input burned into the rungs that state `burnInDvbSubtitles`, or `NO_DVB_SUBTITLES`. */
  readonly dvbSubtitles: DvbSubtitleSelection | typeof NO_DVB_SUBTITLES
  /**
   * Opens the input as a live mediabunny `Input`, whose packets arrive as its feed does; called again once it ends.
   * An HLS `Input` (a `UrlSource` read with the fork's `HLS` format, as MediaLive's HLS pull input) arrives a segment at a
   * time, so its pictures are played out at their own pace on the clock, `hlsBufferSeconds` behind.
   * `signal` aborts when the channel stops: an open still pending then is abandoned, and the `Input` it later gives is disposed.
   * `urlPath` is the last a scheduled `switch` to it stated, as MediaLive's dynamic input fills its `$urlPath$`, or
   * `undefined` before any has. An `St2110Input` is MediaLive's SMPTE 2110 input: ST 2110-20 pictures and no sound.
   */
  readonly open: (signal: AbortSignal, urlPath: string | undefined) => Promise<Input | St2110Input>
}

/**
 * A SCTE-35 `splice_insert` (SCTE 35 9.7.3) or `time_signal` (9.7.4, with a segmentation descriptor for a Provider
 * Placement Opportunity) whose splice time is where the segment opens: `out` starts a break and `false` ends one, and
 * `duration` is the break's seconds, or `null` for none stated.
 */
export type Splice = SpliceOf<"splice_insert"> | TimeSignal

interface SpliceOf<C extends string> {
  readonly type: "splice"
  readonly command: C
  readonly id: number
  readonly out: boolean
  readonly duration: number | null
}

export interface TimeSignal extends SpliceOf<"time_signal"> {
  /** Its segmentation descriptor's segmentation_type_id and UPID, as MediaLive's scheduled time signal states them, in place of the Provider Placement Opportunity's and none. */
  readonly segmentation?: CueSegmentation
}

/**
 * From the segment it opens, the channel prefers the input named, the others after it in their order. `follow`, as
 * MediaLive's follow mode at the end of the input on air: held until that input ends of itself, then the named input is
 * opened again from its start and aired from its first picture.
 */
export interface InputSwitch {
  readonly type: "switch"
  readonly input: string
  readonly follow?: boolean
  /** MediaLive's dynamic input: the input is opened again with this `urlPath`, from this switch or, under `follow`, at the end. */
  readonly urlPath?: string
}

/** The slate (and silence) from the segment it opens until the first segment opening at or after `until`. */
export interface SlateSpan {
  readonly type: "slate"
  readonly until: number
}

/**
 * A whole ID3v2 tag timed where the segment opens, as MediaLive's HLS timed metadata and ID3 segment tagging write
 * one: returned for every segment, it tags each.
 */
export interface TimedMetadata {
  readonly type: "id3"
  readonly id3: Uint8Array
}

/** A still image shown on `layer` (0 the lowest, drawn first) of every video rung from where the segment opens, replacing what that layer showed, for `duration` seconds or, when `null`, until its layer is deactivated. */
export interface ImageActivate {
  readonly type: "activateImage"
  readonly layer: number
  readonly image: Omit<ImageOverlay, "start" | "end">
  readonly duration: number | null
}

/** The image on `layer` taken off from where the segment opens. */
export interface ImageDeactivate {
  readonly type: "deactivateImage"
  readonly layer: number
}

/** `paused`: the slate (and silence) from where the segment opens until a `pause` that is not, the inputs read on throughout. */
export interface PauseState {
  readonly type: "pause"
  readonly paused: boolean
}

export type ScheduledAction = Splice | InputSwitch | SlateSpan | TimedMetadata | ImageActivate | ImageDeactivate | PauseState

/**
 * The actions due after `after` and up to `at`, on the channel's output timeline (seconds, as its segments' own
 * timestamps), each applied where the segment opens at `at`: called once for every segment, as its first frame is
 * encoded, with `after` where the segment before it opened (`-Infinity` for the first). A `switch` to an input the
 * channel does not have is reported to `onInputError` under the name it states, and skipped.
 */
export type ActionsOf = (after: number, at: number) => ReadonlyArray<ScheduledAction>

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

/**
 * An output beside the ingest push: the pushed tracks it names (`v0`, `a0`, …; one video at most) muxed as a single
 * program into the `Target` that `targetOf` returns, asked for again each time the output reconnects. `mpegts` is
 * MediaLive's UDP, SRT and RIST output groups, into `@mediabunny/server`'s `SrtTarget` or `RistTarget` or any other; `fmp4` is its
 * RTMP output group, fragmented MP4 into the fork's `RtmpTarget`, which publishes it as FLV; `hls` is its HLS output group.
 */
type MuxedOutput = MpegTsOutput | FragmentedMp4Output | HlsOutput | ArchiveOutput

export type LiveOutput = MuxedOutput | SmoothOutput | St2110Output

const isMuxed = (output: LiveOutput): output is MuxedOutput => output.container !== "mss" && output.container !== "st2110"

/**
 * MediaLive's Microsoft Smooth output group: each track it names pushed by Smooth Streaming ingest, one long-lived
 * chunked POST per track to `<publishingPoint>/Streams(<track>)` through `push`, the CMAF init as its head with a Live
 * Server Manifest Box, then each segment's `moof` and `mdat` with a `tfxd` of its decode time and duration, as it is
 * pushed. A dropped POST opens again `outputReconnectSeconds` later, at the head of the next segment.
 */
export interface SmoothOutput {
  /** What `onOutputError` reports it by. */
  readonly name: string
  readonly container: "mss"
  readonly tracks: ReadonlyArray<string>
  /** The publishing point's URL, `https://ingest.example/live.isml`. */
  readonly publishingPoint: string
  readonly push: (request: Request) => Promise<Response>
}

interface OutputOf<C extends string> {
  /** What `onOutputError` reports it by. */
  readonly name: string
  readonly container: C
  readonly tracks: ReadonlyArray<string>
  readonly targetOf: () => Target
}

export interface MpegTsOutput extends OutputOf<"mpegts"> {
  /** The PID its SCTE-35 sections ride, listed in the PMT with stream type 0x86: `TS_SCTE35_PID`. */
  readonly scte35Pid: number
  /** The PID the on-air input's teletext stream rides, every page of the first its PMT lists with a teletext_descriptor, PES for PES: `TS_TELETEXT_PID`, or `NO_PASSTHROUGH`. */
  readonly teletextPid: number | typeof NO_PASSTHROUGH
  /** The PID the DVB subtitle stream the on-air input's `dvbSubtitles` selects rides, PES for PES: `TS_DVB_SUBTITLES_PID`, or `NO_PASSTHROUGH`. */
  readonly dvbSubtitlesPid: number | typeof NO_PASSTHROUGH
  /** The PID each scheduled ID3 tag rides as a PES of its own, stream type 0x15 with an `ID3 ` metadata_descriptor: `TS_TIMED_METADATA_PID`, or `NO_PASSTHROUGH`. */
  readonly timedMetadataPid: number | typeof NO_PASSTHROUGH
  /** Its multiplex: `M2TS_DEFAULTS`. */
  readonly m2ts: M2tsSettings
}

/**
 * MediaLive's RTMP ad markers `ON_CUE_POINT_SCTE35`: every SCTE-35 splice the channel carries or schedules sent on an
 * `RtmpTarget` as an AMF0 `onCuePoint` at its splice time, Elemental's shape: `name` `scte35`, `type` `event`, `time` in
 * seconds, and string `parameters` of the section in base64 (`cue`), its splice_event_id (`id`) and break duration in
 * seconds (`duration`) where it states them.
 */
export const ON_CUE_POINT_SCTE35 = "on-cue-point-scte35"

/** An RTMP output with no ad markers. */
export const NO_RTMP_AD_MARKERS = null

export type RtmpAdMarkers = typeof ON_CUE_POINT_SCTE35 | typeof NO_RTMP_AD_MARKERS

/** MediaLive's default: no ad markers. */
export const RTMP_AD_MARKERS: RtmpAdMarkers = NO_RTMP_AD_MARKERS

export interface FragmentedMp4Output extends OutputOf<"fmp4"> {
  /** `RTMP_AD_MARKERS`; `ON_CUE_POINT_SCTE35` on a target that is not an `RtmpTarget` is refused. */
  readonly adMarkers: RtmpAdMarkers
}

/** MediaLive's archive rollover default: seconds of each archive file. */
export const ARCHIVE_ROLLOVER_SECONDS = 300

/**
 * MediaLive's archive output group: the tracks it names muxed as one MPEG-TS program, SCTE-35 on `scte35Pid`, into a
 * new file each `rolloverSeconds` of the channel's timeline, cut on the first key frame of its video (or its first
 * track) at or after each whole multiple, each file written to the `Target` `targetOf(path)` returns for `<n>.ts`, `n`
 * the multiple it opens in. `rolloverSeconds` is a multiple of `segmentSeconds`, where the key frames are.
 */
export interface ArchiveOutput {
  /** What `onOutputError` reports it by. */
  readonly name: string
  readonly container: "archive"
  readonly tracks: ReadonlyArray<string>
  /** `ARCHIVE_ROLLOVER_SECONDS`. */
  readonly rolloverSeconds: number
  /** `TS_SCTE35_PID`. */
  readonly scte35Pid: number
  readonly targetOf: (path: string) => Target
}

/** Segments a live HLS media playlist lists, as MediaLive's default (10). */
export const HLS_PLAYLIST_SEGMENTS = 10

/** Segments of each HLS media playlist kept at its destination, those it lists among them, as MediaLive's default (21). */
export const HLS_KEEP_SEGMENTS = 21

/**
 * MediaLive's ad markers: every SCTE-35 splice the channel carries or schedules as HLS tags on the segment it opens,
 * `EXT-X-DATERANGE` (`SCTE35-OUT`/`-IN`, or `SCTE35-CMD` for one that opens or closes no avail), Elemental's
 * `EXT-X-CUE-OUT`/`-CONT`/`-IN`, those beside `EXT-OATCLS-SCTE35`, or none.
 */
export type HlsAdMarkers = "none" | "daterange" | "elemental-scte35" | "elemental"

/** MediaLive's default: no ad markers. */
export const HLS_AD_MARKERS: HlsAdMarkers = "none"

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
 * channel's own timeline, an `mpegts` one carrying the splices `adMarkers` marks on `TS_SCTE35_PID`.
 */
export interface HlsOutput {
  /** What `onOutputError` reports it by. */
  readonly name: string
  readonly container: "hls"
  readonly tracks: ReadonlyArray<string>
  readonly segmentFormat: "cmaf" | "mpegts"
  /** `HLS_PLAYLIST_SEGMENTS`. */
  readonly playlistSegments: number
  /** `HLS_KEEP_SEGMENTS`, at least `playlistSegments`. */
  readonly keepSegments: number
  readonly targetOf: (path: string) => Target
  readonly remove: (path: string) => Promise<void>
  /** `HLS_AD_MARKERS`. */
  readonly adMarkers: HlsAdMarkers
  /** Timed metadata `PASSTHROUGH`, every ID3 tag the schedule or the on-air input carries: a PES on this PID of an `mpegts` segment, an `emsg` of the fork's `ID3_EMSG_SCHEME` in a `cmaf` one (any PID stating it): `TS_TIMED_METADATA_PID`, or `NO_PASSTHROUGH`. */
  readonly timedMetadataPid: number | typeof NO_PASSTHROUGH
  /** Program date time `INCLUDE` on every segment, dated by this clock (Program date time clock `SYSTEM_CLOCK`) as the output opens, or `NO_PROGRAM_DATE_TIME`; `daterange` markers need it. */
  readonly programDateTime: Clock | typeof NO_PROGRAM_DATE_TIME
  /** A trick-play image stream of the picture on air, or `NO_IMAGE_STREAM`. */
  readonly imageStream: HlsImageStream | typeof NO_IMAGE_STREAM
}

/**
 * An `HlsOutput`'s `targetOf` and `remove` over WebDAV or HTTP, as MediaLive's WebDAV and basic PUT destinations: each
 * file `PUT` whole through the host's `push` to `<base>/<path>` and each segment the output removes `DELETE`d there, a
 * refusal failing the output with `PushRefused` and any retry the host's own.
 */
export const putTo = (push: (request: Request) => Promise<Response>, base: string): Pick<HlsOutput, "remove" | "targetOf"> => {
  const urlOf = (path: string) => new URL(path, base.endsWith("/") ? base : `${base}/`).href
  const sent = async (url: string, init: RequestInit) => {
    const response = await push(new Request(url, init))
    if (!response.ok) throw new PushRefused({ url, status: response.status, error: await response.text() })
  }
  return {
    targetOf: (path) => {
      const writes: Array<{ readonly data: Uint8Array; readonly position: number }> = []
      return new StreamTarget(new WritableStream({
        write: ({ data, position }) => void writes.push({ data: data.slice(), position }),
        close: () => {
          const bytes = new Uint8Array(writes.reduce((end, { data, position }) => Math.max(end, position + data.length), 0))
          for (const { data, position } of writes) bytes.set(data, position)
          return sent(urlOf(path), { method: "PUT", body: bytes })
        }
      }))
    },
    remove: (path) => sent(urlOf(path), { method: "DELETE" })
  }
}

/** A channel that is scheduled nothing. */
export const noActions: ActionsOf = () => []

/** A fixed schedule as an `ActionsOf`: each action applied where the first segment at or after its `at` opens. */
export const scheduled = (schedule: ReadonlyArray<{ readonly at: number; readonly action: ScheduledAction }>): ActionsOf => (after, until) =>
  schedule.filter(({ at }) => at > after && at <= until).map(({ action }) => action)

/** A failover condition the channel never meets. */
export const NEVER = Infinity

/** Seconds of black picture after which an input fails over. */
export const BLACK_SECONDS = 2

/** MediaLive's `blackDetectThreshold`: a pixel is black at or below this fraction of its depth's full code value, 0.1 being 25 of 255. */
export const BLACK_LEVEL = 0.1

/** Seconds of silent sound after which an input fails over. */
export const SILENCE_SECONDS = 2

/** MediaLive's primary input preference: back to an input earlier in `inputs` than the one on air once it is clear. */
export const PRIMARY_INPUT_PREFERRED = "primary"

/** MediaLive's equal input preference: the input on air stays on while it is healthy, and becomes the preferred one. */
export const EQUAL_INPUT_PREFERENCE = "equal"

/** Seconds an input must go without loss, black or silence before the channel returns to it from a later one. */
export const ERROR_CLEAR_SECONDS = 1

/** Seconds an HLS input is played out behind the first picture it delivers: two 6-second segments, so a playlist reloaded once a target duration never runs dry. */
export const HLS_BUFFER_SECONDS = 12

/** dBFS at or below which every sample of a stretch of sound is silence. */
export const SILENCE_LEVEL = -50

/** A channel whose sound is carried at the level its inputs give it. */
export const NO_AUDIO_NORMALISATION = null

/** Seconds of sound the running loudness is gated over. */
export const NORMALISATION_WINDOW_SECONDS = 10

/** dB the live normalisation gains or cuts at most. */
export const NORMALISATION_MAX_GAIN = 20

/**
 * Loudness correction of every audio rung, as MediaLive's audio normalization: `loudness` in LUFS (`EBU_R128`,
 * `ATSC_A85`), `truePeak` in dBTP, over the last `windowSeconds` (`NORMALISATION_WINDOW_SECONDS`), at most `maxGain` dB
 * (`NORMALISATION_MAX_GAIN`) either way.
 */
export interface AudioNormalisation {
  readonly loudness: number
  readonly truePeak: number
  readonly windowSeconds: number
  readonly maxGain: number
}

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

/** A channel whose timeline opens on its first input's first picture, its segments named `<session>-<n>` from there. */
export const UNLOCKED = null

/**
 * MediaLive's pipeline locking: the channel opens on its input's first picture at or past a whole multiple of
 * `segmentSeconds` of the input's own timeline, keeps the input's timestamps, sound and picture, and numbers each
 * segment by that multiple (`<n>.cmfv`; one a splice opens off it `<n>-<ms past it>`), so two channels fed the same
 * input, started at any moments, push the same segments under the same names, every track cut on the first packet at or
 * after each multiple: redundant pipelines `beeframe/ingest`'s `pipelineChoice` picks between. A pipeline started late
 * opens on a partial first audio segment, its cuts the other's after it.
 */
export const PIPELINE_LOCKING = "pipeline"

/**
 * MediaLive's epoch locking: the channel's timeline is the UTC epoch in seconds by `epoch` from its first picture on,
 * every track cut on whole multiples of `segmentSeconds` of it and each segment numbered by that multiple
 * (`<n>.cmfv`, the first, opened off it, `<n>-<ms past it>`), so channels started apart push the same names for the same
 * wall-clock seconds. From there the timeline runs at the inputs' own pace.
 */
export interface EpochLocking {
  readonly epoch: Clock
}

/** Epoch locking on the system's wall clock. */
export const EPOCH_LOCKING: EpochLocking = { epoch: SYSTEM_CLOCK }

/** A channel that shows its inputs through every ad avail. */
export const NO_AVAIL_BLANKING = null

/** A channel that shows its inputs through every blackout. */
export const NO_BLACKOUT = null

/** SCTE 35's segmentation_type_id for Network Start, which ends a network blackout. */
export const NETWORK_START = 0x50

/** SCTE 35's segmentation_type_id for Network End, which opens a network blackout. */
export const NETWORK_END = 0x51

/** MediaLive's input end action `NONE`: an input that ends is lost, and the channel fails over as on any loss. */
export const NO_END_ACTION = "none"

/** MediaLive's input end action `SWITCH_AND_LOOP_INPUTS`: the input on air that ends goes to a held `follow` switch's input, else opens again from its start at once and plays on. */
export const SWITCH_AND_LOOP_INPUTS = "switch-and-loop"

/** MediaLive's input loss behaviour `RepeatFrameMsec` default: seconds the last picture is repeated before the slate. */
export const REPEAT_FRAME_SECONDS = 1

/** No repeated picture: the slate at once on a loss. */
export const NO_REPEAT_FRAME = 0

/** The pushed text track's samples: `wvtt` WebVTT, or `stpp` TTML (ISO/IEC 14496-30) as IMSC1 or EBU-TT-D. */
export type LiveTextFormat = "webvtt" | "ttml" | "ebu-tt-d"

/** Each text format's writer: the fork's `stpp` entry states the TTML profile its documents are written in. */
const TEXT_WRITERS = {
  webvtt: { codec: "webvtt", description: "WEBVTT", options: {} },
  ttml: { codec: "ttml", description: "", options: { ttmlProfile: "imsc1" } },
  "ebu-tt-d": { codec: "ttml", description: "", options: { ttmlProfile: "ebu-tt-d" } }
} as const satisfies Record<LiveTextFormat, {
  readonly codec: SubtitleCodec
  readonly description: string
  readonly options: SubtitleCueSourceOptions
}>

/** The text track pushed as WebVTT, `wvtt` samples. */
export const WEBVTT_TEXT = "webvtt"

/** The text track pushed as TTML, `stpp` samples, as MediaLive's TTML in a CMAF ingest output. */
export const TTML_TEXT = "ttml"

/** The text track pushed as EBU-TT-D (EBU Tech 3380), `stpp` samples, the distribution profile European broadcasters ask for. */
export const EBU_TT_D_TEXT = "ebu-tt-d"

export interface LiveEncodeOptions {
  /** The format text track `t0` is pushed in: `WEBVTT_TEXT`, `TTML_TEXT` or `EBU_TT_D_TEXT`. An HLS output's own text rendition is WebVTT either way. */
  readonly textFormat: LiveTextFormat
  /** `UNLOCKED`, `PIPELINE_LOCKING`, or `EPOCH_LOCKING`. */
  readonly outputLocking: typeof PIPELINE_LOCKING | typeof UNLOCKED | EpochLocking
  /** What an input that ends of itself (a file) does: `NO_END_ACTION`, or `SWITCH_AND_LOOP_INPUTS`. */
  readonly inputEndAction: typeof NO_END_ACTION | typeof SWITCH_AND_LOOP_INPUTS
  /** Seconds the last picture of a lost input is repeated before the slate, as MediaLive's `RepeatFrameMsec`: `REPEAT_FRAME_SECONDS`, or `NO_REPEAT_FRAME`. */
  readonly repeatFrameSeconds: number
  /**
   * MediaLive's network end blackout: this picture, fitted as the slate is, on every video rung and every audio rung
   * silent, from a SCTE-35 segmentation of `NETWORK_END` (carried or scheduled) to one of `NETWORK_START`: `NO_BLACKOUT`,
   * or an image. It covers avail blanking.
   */
  readonly blackout: VideoSample | typeof NO_BLACKOUT
  /**
   * A key frame and a new segment of every track exactly where a splice an input carries takes effect, as MediaLive's
   * IDR at a SCTE-35 splice point, besides the segment grid, the audio on its first frame at or after it; a scheduled
   * splice already lands where a segment opens.
   */
  readonly cutAtSplices: boolean
  /**
   * MediaLive's ad avail blanking: from a splice out to its return, or for the break's duration, every video rung
   * shows this picture, fitted as the slate is, and every audio rung is silent: the host's `slate`, another image, or
   * `NO_AVAIL_BLANKING`.
   */
  readonly availBlanking: VideoSample | typeof NO_AVAIL_BLANKING
  /** The inputs in order of preference, the primary first. */
  readonly inputs: ReadonlyArray<LiveInput>
  /** Seconds with no decoded picture after which an input is lost, and the most the channel then waits for the frames its decoder has handed over: `LOSS_SECONDS`. */
  readonly lossSeconds: number
  /**
   * Seconds an HLS input's pictures are played out behind the first it delivers, as MediaLive's HLS input buffers
   * segments: `HLS_BUFFER_SECONDS`. A picture more than `lossSeconds` late, or that much past the buffer early, as after a
   * stall or a discontinuity, opens the pace again this far behind it.
   */
  readonly hlsBufferSeconds: number
  /** Seconds of the input's own timeline its every picture is black for before it fails over: `BLACK_SECONDS`, or `NEVER`. */
  readonly blackSeconds: number
  /** The fraction of full code value a black pixel is at or below: `BLACK_LEVEL`. */
  readonly blackLevel: number
  /** Seconds of the input's own timeline the sound of the first audio rendition's track is silent for before it fails over, beside a video rendition: `SILENCE_SECONDS`, or `NEVER`. */
  readonly silenceSeconds: number
  /** dBFS silence is at or below: `SILENCE_LEVEL`. */
  readonly silenceLevel: number
  /** What a recovered input earlier in `inputs` gets, as MediaLive's input preference: `PRIMARY_INPUT_PREFERRED` (the channel returns to it), or `EQUAL_INPUT_PREFERENCE` (it does not). */
  readonly inputPreference: typeof PRIMARY_INPUT_PREFERRED | typeof EQUAL_INPUT_PREFERENCE
  /** Seconds, on `clock`, an input earlier in `inputs` than the one on air, once it has failed, must meet no failover condition before the channel returns to it, as MediaLive's error clear time: `ERROR_CLEAR_SECONDS`. */
  readonly errorClearSeconds: number
  readonly audioNormalisation: AudioNormalisation | typeof NO_AUDIO_NORMALISATION
  /** `[]` for none. */
  readonly frameCaptures: ReadonlyArray<FrameCapture>
  /** The most the channel waits, after ending a lost input's `ReadableStreamSource`, for the frames that drain out of it: `DRAIN_SECONDS`. */
  readonly drainSeconds: number
  /** The picture encoded while no input is live, fitted to each rung: `BLACK`, or the host's own. */
  readonly slate: VideoSample
  /** Pushed as tracks `v0`, `v1`, … and `a0`, `a1`, … in the order given within each type; every audio track follows the video's input switches. */
  readonly renditions: ReadonlyArray<LiveRendition>
  /** Seconds per segment, and so between key frames: every segment of every rung opens on one. */
  readonly segmentSeconds: number
  readonly hardwareAcceleration: HardwareAcceleration
  /** The host's schedule: `noActions`, `scheduled(...)`, or its own. */
  readonly actionsOf: ActionsOf
  /** Bytes of an MPEG-TS input kept from the reads before, scanned for SCTE-35 sections, teletext and DVB subtitles with every byte the next read adds: `TS_SCAN_BYTES`. */
  readonly tsScanBytes: number
  /** The most bytes an `emsg` of a fragmented MP4 input may state before the input's events are no longer read: `EMSG_BYTES`. */
  readonly emsgBytes: number
  /** The host's fetch: one `PUT` per init and segment, and any retry is its own. */
  readonly push: (request: Request) => Promise<Response>
  /** The receiver's base URL, under which each object is `<channel>/<track>/<file>`. */
  readonly receiver: string
  readonly channel: string
  /** Called with the input's name when it fails to open, decode or be scanned for SCTE-35, or a scheduled `switch` names an input the channel does not have: `noInputErrors`. The channel carries on without that input and opens it again. */
  readonly onInputError: (input: string, error: Error) => void
  /** Outputs carrying the packets the push carries: `[]` for none. */
  readonly outputs: ReadonlyArray<LiveOutput>
  /** Seconds a failed output waits before it reconnects: `OUTPUT_RECONNECT_SECONDS`. */
  readonly outputReconnectSeconds: number
  /** Bytes an output may hold that its target has not taken before it fails with `OutputBehind`: `OUTPUT_BACKLOG_BYTES`. */
  readonly outputBacklogBytes: number
  /** Seconds each output is given, once `signal` aborts, to send what it holds before it is cancelled with `OutputUndrained`: `OUTPUT_DRAIN_SECONDS`. */
  readonly outputDrainSeconds: number
  /** Called with the output's name each time its target fails, the encoder and every other output carrying on: `noOutputErrors`. */
  readonly onOutputError: (output: string, error: Error) => void
  /** What losses, failovers, drains, reconnects and the slate's pace are timed by: `MONOTONIC_CLOCK`. Unlocked, segment names and event ids are dated on the wall clock. */
  readonly clock: Clock
  /** Aborting ends the stream: the only thing that does. */
  readonly signal: AbortSignal
}

/** The limits a host spreads and overrides: an input's and an output's as `beeframe/relay`'s, failing over on black or silence after their seconds, unlocked, cut on the segment grid alone, blanking no avail and blacking nothing out, an ended input lost and a lost one slated at once. */
export const LIVE_DEFAULTS = {
  textFormat: WEBVTT_TEXT,
  outputLocking: UNLOCKED,
  inputEndAction: NO_END_ACTION,
  repeatFrameSeconds: NO_REPEAT_FRAME,
  blackout: NO_BLACKOUT,
  cutAtSplices: false,
  availBlanking: NO_AVAIL_BLANKING,
  lossSeconds: LOSS_SECONDS,
  hlsBufferSeconds: HLS_BUFFER_SECONDS,
  blackSeconds: BLACK_SECONDS,
  blackLevel: BLACK_LEVEL,
  silenceSeconds: SILENCE_SECONDS,
  silenceLevel: SILENCE_LEVEL,
  inputPreference: PRIMARY_INPUT_PREFERRED,
  errorClearSeconds: ERROR_CLEAR_SECONDS,
  drainSeconds: DRAIN_SECONDS,
  tsScanBytes: TS_SCAN_BYTES,
  emsgBytes: EMSG_BYTES,
  outputReconnectSeconds: OUTPUT_RECONNECT_SECONDS,
  outputBacklogBytes: OUTPUT_BACKLOG_BYTES,
  outputDrainSeconds: OUTPUT_DRAIN_SECONDS,
  clock: MONOTONIC_CLOCK
} as const satisfies Partial<LiveEncodeOptions>

const LAST_SEGMENT = new TextEncoder().encode(LAST_SEGMENT_BRAND)

/** The CMSD-Static key MediaLive states each pushed segment's media quality confidence score under, which MediaPackage's MQCS pipeline selection reads. */
const MQCS_KEY = "com.amazonaws-mqcs"

/** Frames of silence per sample while no input is live: an AAC frame's worth. */
const SILENCE_FRAMES = 1024

/** An ID3 `emsg`'s duration when its tag states none: `0xFFFFFFFF`, AOM's Carriage of ID3 Timed Metadata in CMAF. */
const UNTIMED = 0xffffffff / TICKS_PER_SECOND

/** Milliseconds between looks at the input on air for loss, black or silence: a failover lands within this of its condition. */
const WATCH_MS = 100

/** A CEA-608 field-1 null pair, both bytes padding with their parity bit: what declares a track's captions before any arrive. */
const NULL_PAIR: ClosedCaptionBytePair = { type: 0, byte0: 0x80, byte1: 0x80 }

/** ATSC A/53 `cc_count` is five bits: the most pairs a frame carries. */
const CC_COUNT_MAX = 31

/** Seconds within which two times are one: a track's timescale (57600 for 25 fps) rounds where a segment opens by microseconds, so a splice there or a cue cut there is that close. */
const NEAR = 0.001

const lastOf = (segment: Uint8Array): Uint8Array => {
  const styp = iterateIsobmffBoxes(segment).next().value
  if (styp?.type !== "styp") throw new Error("the segment opens with no styp")
  const { size } = styp
  const marked = concat(segment.subarray(0, size), LAST_SEGMENT, segment.subarray(size))
  new DataView(marked.buffer).setUint32(0, size + LAST_SEGMENT.length)
  return marked
}

const tracksOf = (renditions: ReadonlyArray<LiveRendition>) => {
  const counted = { video: 0, audio: 0 }
  return renditions.map((rendition) => `${rendition.type === "video" ? "v" : "a"}${counted[rendition.type]++}`)
}

type Sample = VideoSample | AudioSample

interface Rung {
  /** An audio rung's encoding of a sample; a video rung's pictures arrive through its look. */
  readonly audio: ((sample: AudioSample) => Promise<void>) | undefined
  /** Settles once every packet encoded so far is in the pushed track. */
  readonly muxed: () => Promise<void>
  readonly finish: () => Promise<void>
  readonly cancel: () => void
  readonly close: () => void
  /** Where the last segment this rung pushed begins, in seconds of decode time. */
  readonly reach: { reached: number }
}

interface Lane {
  readonly kind: "video" | "audio"
  /** An audio lane's track selection, or `undefined` for each input's own `audioTrack`. */
  readonly selection: AudioTrackSelection | undefined
  readonly renditions: ReadonlyArray<{ readonly rendition: LiveRendition; readonly track: string }>
  /** The moves a following lane walks, its own as it plays them out. */
  readonly switches: Array<Switch>
  normaliser: LiveNormaliser | undefined
  rungs: ReadonlyArray<Rung>
  /** Seconds of one filler: a frame of the input the lane started on, or an AAC frame's worth of silence. */
  frame: number
  next: number
  last: number
  chain: Promise<void>
  /** Set once the lane starts, which every filling waits for. */
  fillerOf: ((at: number) => Sample) | undefined
  blankOf: ((at: number) => Sample) | undefined
  blackOf: ((at: number) => Sample) | undefined
}

/** From `at` in the channel's time the channel carries what `feed` delivered, whose timestamps plus `offset` are the channel's; the slate has neither. */
interface Switch {
  readonly at: number
  readonly feed: Feed | undefined
  readonly offset: number | undefined
}

type Passed = "teletext" | "dvbSubtitles"

interface HeardPes extends PesPayload {
  readonly kind: Passed
}

/** A splice an input carried: its section, verbatim, and its splice time in seconds on that input's own timeline. */
interface HeardCue {
  readonly section: Uint8Array
  readonly time: number
  readonly ptsAdjustment: number
}

/**
 * One following lane's sound from one input: when it was last heard, on the channel's `clock`, whether a sample is being
 * held, and the samples held. `loud` is the timestamp of its last sound that was not silent, its first counting as such;
 * `played` its last sound's.
 */
interface Heard {
  sounded: number
  played: number
  loud: number
  holding: boolean
  readonly held: Array<AudioSample>
}

/**
 * What one input has delivered since it was last opened: when its video was last heard, on the channel's `clock`, its
 * last picture's timestamp, whether one is being offered, the read of the input `opened` until it ends, the splices it
 * holds, and each following lane's sound. Its reader takes nothing more of a track while the channel encodes and pushes
 * what it was handed, so that track is heard again once that returns, and is silent only while nothing is being offered
 * or held: a slow receiver or encoder is never a lost input or silent audio. `lit` is the timestamp of its last picture
 * that was not black, its first counting as such.
 */
interface Feed {
  heard: number
  pictured: number
  lit: number
  offering: boolean
  config: DecoderConfig
  readonly sounds: ReadonlyMap<Lane, Heard>
  /** The ISO 639-2 language of the track each lane reads. */
  readonly languages: Map<Lane, string>
  opened: Input | St2110Pictures | undefined
  read: Promise<void> | undefined
  cues: Array<HeardCue>
  subtitles: ReadonlyArray<TeletextCue>
  texts: ReadonlyArray<TeletextCue>
  captioned: boolean
  displays: ReadonlyArray<DvbDisplaySet>
  pes: Array<HeardPes>
  passing: Record<Passed, MpegTsPrivateStream | undefined>
  /** The PID of its first timed ID3 stream (`codecOf`'s `id3`), and each tag heard on it on the input's timeline. */
  id3Pid: number | undefined
  id3: Array<PesPayload>
  /** Set once the channel loses it or disposes it as silent, so its end is not one of its own. */
  lost: boolean
  /** Set once every track it was read for has ended of itself. */
  ended: boolean
  /** Its latest picture, held while a multiview rung draws it. */
  latest: VideoSample | undefined
}

const unheardFeed = (followers: ReadonlyArray<Lane>): Feed => ({
  heard: -Infinity,
  pictured: -Infinity,
  lit: -Infinity,
  offering: false,
  config: null,
  sounds: new Map(followers.map((lane) => [lane, { sounded: -Infinity, played: -Infinity, loud: -Infinity, holding: false, held: [] }])),
  languages: new Map(),
  opened: undefined,
  read: undefined,
  cues: [],
  subtitles: [],
  texts: [],
  captioned: false,
  displays: [],
  pes: [],
  passing: { teletext: undefined, dvbSubtitles: undefined },
  id3Pid: undefined,
  id3: [],
  lost: false,
  ended: false,
  latest: undefined
})

/**
 * Encode a live channel into an ABR ladder and push it as CMAF with DASH-IF Live Media Ingest Interface-1 to
 * `<receiver>/<channel>/<track>/<file>` (`init.cmfv`, then `<session>-<n>.cmfv` or `.cmfa`, `<session>` the epoch
 * milliseconds the call began, or `<n>.cmfv` under `PIPELINE_LOCKING`), which `beeframe/ingest`'s receiver takes.
 *
 * The channel airs the first of `inputs`, in order of preference, that is live, failing over on loss (`lossSeconds`),
 * black (`blackSeconds`) or silence (`silenceSeconds`) to the next, or to `slate`, and back, under `inputPreference`, once
 * clear for `errorClearSeconds` and only where a segment opens;
 * each rung's timeline runs on across every move. `actionsOf` is asked at each segment what to do there. Each of
 * `outputs` muxes the pushed packets into its own target and never holds the encoder back. A slow receiver slows the
 * encoder; aborting `signal` closes every rung's last segment with `lmsg` and is the only way it ends.
 * The README's Live section states each behaviour and limit.
 *
 * @throws {PushRefused} when the receiver refuses a push, after stopping every rung.
 */
export const encodeLive = async (options: LiveEncodeOptions): Promise<void> => {
  options.signal.throwIfAborted()
  const { actionsOf, audioNormalisation, availBlanking, blackout, inputEndAction, repeatFrameSeconds, blackLevel, blackSeconds, channel, clock, cutAtSplices, drainSeconds, errorClearSeconds, inputPreference, inputs, hlsBufferSeconds, lossSeconds, onInputError, outputLocking, push, receiver, tsScanBytes, emsgBytes, segmentSeconds, silenceLevel, silenceSeconds, slate } = options
  const SLATE = inputs.length
  const failures: Array<Error> = []
  const session = Date.now()
  const began = clock.now()
  const stopped = Promise.withResolvers<void>()
  const opening = new AbortController()
  const aborted = new Promise<undefined>((resolve) => opening.signal.addEventListener("abort", () => resolve(undefined), { once: true }))
  let stopping = false
  for (const rendition of options.renditions) {
    if (rendition.type === "audio" && rendition.remix !== undefined && rendition.numberOfChannels !== undefined) throw new Error("a remix decides the channel count: state it without numberOfChannels")
    if (rendition.type === "audio" && rendition.remix?.some((row) => row.some((gain) => gain < 0)) === true) throw new Error("a remix gain is a level, never negative")
    if (rendition.type === "audio") continue
    refuseRung(rendition, options.hardwareAcceleration)
    if (rendition.timecode === EMBEDDED_TIMECODE) throw new Error("a live channel has no first input to take its timecode from: state a timecode or ZERO_BASED_TIMECODE")
    if (codingOf(rendition).average !== undefined) throw new Error("a live channel cannot encode a rung again to its average: a QVBR rung's maxAverageBitrate is null")
    if (rendition.multiview !== undefined) refuseMultiview(rendition.multiview, inputs.map(({ name }) => name))
    if (rendition.statMux !== undefined && !(rendition.quality instanceof Quality && rendition.quality.quantizer !== undefined)) throw new Error("a statmuxed rung encodes by quantizer: its quality states the quantizer it opens at")
  }
  const multiviewing = options.renditions.some((rendition) => rendition.type === "video" && rendition.multiview !== undefined)
  for (const { teletextPage, textTrackPage } of inputs) for (const page of [teletextPage, textTrackPage]) if (page !== null && !isEmbedded(page)) teletextPageOf(page)
  const texting = inputs.some(({ textTrackPage }) => textTrackPage !== NO_TEXT_TRACK)
  if (texting && options.renditions.every(({ type }) => type !== "video")) throw new Error("a text track is timed on the video's segments: a channel pushing one encodes a video rendition")
  const burning = options.renditions.some((rendition) => rendition.type === "video" && rendition.burnInCaptions !== undefined)
  if (burning && !texting) throw new Error("burnInCaptions burns the text track's captions in: a channel burning them names a textTrackPage on an input")
  const burned: Array<Caption> = []
  const tracks = tracksOf(options.renditions)
  const passesTeletext = options.outputs.some((output) => output.container === "mpegts" && output.teletextPid !== NO_PASSTHROUGH)
  const passesDvbSubtitles = options.outputs.some((output) => output.container === "mpegts" && output.dvbSubtitlesPid !== NO_PASSTHROUGH)
  const textCarrier = tracks[options.renditions.findIndex(({ type }) => type === "video")]
  const placed = options.renditions.map((rendition, at) => ({ rendition, track: tracks[at]!, selection: rendition.type === "audio" ? rendition.audioTrack : undefined }))
  const laneOf = (kind: Lane["kind"], renditions: typeof placed): Lane => ({
    kind,
    selection: renditions[0]!.selection,
    renditions,
    switches: [],
    normaliser: undefined,
    rungs: [],
    frame: 0,
    next: 0,
    last: -Infinity,
    chain: Promise.resolve(),
    fillerOf: undefined,
    blankOf: undefined,
    blackOf: undefined
  })
  const pictured = placed.filter(({ rendition }) => rendition.type === "video")
  const sounded = Map.groupBy(placed.filter(({ rendition }) => rendition.type === "audio"), ({ selection }) => JSON.stringify(selection === undefined ? null : selection))
  const lanes = [...(pictured.length === 0 ? [] : [laneOf("video", pictured)]), ...[...sounded.values()].map((renditions) => laneOf("audio", renditions))]
  const [leader, ...followers] = lanes
  if (leader === undefined) throw new Error("a channel encodes at least one rendition")
  const main = leader.kind === "video" ? followers[0] : undefined
  const feeds = inputs.map(() => unheardFeed(followers))
  const heardOnce = inputs.map(() => false)
  const failedAt = inputs.map(() => -Infinity)
  let from = SLATE
  let offset: number | undefined
  let base: number | undefined
  let losing = false
  let anchor = { wall: 0, media: 0 }
  let order = inputs.map((_, at) => at)
  let slatedUntil = -Infinity
  let acted = -Infinity
  let events: Array<InbandEvent> = []
  let eventId = Math.floor(session / 1000) % 2 ** 32
  let cuts: Array<number> = []
  let blanks: Array<{ readonly start: number; end: number }> = []
  let blackouts: Array<{ readonly start: number; end: number }> = []
  let repeated: VideoSample | undefined
  let repeatUntil = -Infinity
  let following: number | undefined
  const restarting = new Set<number>()
  const urlPaths: Array<string | undefined> = inputs.map(() => undefined)
  let graded: Array<{ readonly at: number; readonly good: boolean }> = []
  const locked = outputLocking === PIPELINE_LOCKING
  const epoch = outputLocking === UNLOCKED || outputLocking === PIPELINE_LOCKING ? undefined : outputLocking.epoch
  const gridded = locked || epoch !== undefined
  const nameOf = (n: number, start: number) => {
    if (!gridded) return `${session}-${n}`
    const slot = Math.round(start / segmentSeconds)
    if (Math.abs(start - slot * segmentSeconds) < Math.max(...lanes.map(({ frame }) => frame)) + NEAR) return String(slot)
    const opened = Math.floor(start / segmentSeconds)
    return `${opened}-${millisecondOf(start - opened * segmentSeconds)}`
  }
  let showing: { readonly feed: Feed | undefined; readonly start: number } | undefined
  const loading: Array<readonly [number, number]> = []
  const airings: Array<Switch> = []
  const aired: Array<AiredText> = []
  let airing: { readonly feed: Feed; readonly cue: TeletextCue; readonly at: number } | undefined
  let textLanguage: string | undefined
  let textInit = false
  const embedded = new WeakMap<Feed, { readonly read: ReturnType<typeof embeddedReaderOf>; readonly closed: Array<TeletextCue> }>()
  let images: Array<{ readonly layer: number; readonly overlay: ImageOverlay }> = []
  const drawn: Array<{ readonly fixed: ReadonlyArray<ImageOverlay>; readonly overlays: Array<ImageOverlay> }> = []
  const captures = options.frameCaptures.map((capture) => ({ capture, taken: -Infinity, chain: Promise.resolve() }))
  const senders = options.outputs.filter((output): output is St2110Output => output.container === "st2110").map((output) => ({ output, sender: st2110SenderOf(output, clock, opening.signal) }))
  const uncompressed = outputLinksOf<St2110Output, St2110Sender>({
    backlogBytes: options.outputBacklogBytes,
    reconnectSeconds: options.outputReconnectSeconds,
    drainSeconds: options.outputDrainSeconds,
    onOutputError: options.onOutputError,
    reconnect: () => undefined,
    cancel: (sender) => sender.abort(new Error("the output is dropped")),
    clock
  })
  for (const { output, sender } of senders) uncompressed.open(output, () => sender)
  await using looks = looksOf()
  await using layouts = new AsyncDisposableStack()
  const views = new Map<string, { readonly multiview: Multiview; readonly looks: ReturnType<typeof looksOf> }>()
  const viewOf = (multiview: Multiview) => {
    const key = JSON.stringify(multiview)
    const view = views.get(key) ?? { multiview, looks: layouts.use(looksOf()) }
    views.set(key, view)
    return view
  }
  const pictureOf = (name: string) => feeds[inputs.findIndex((input) => input.name === name)]!.latest

  const stop = () => {
    stopping = true
    opening.abort()
    feeds.forEach(({ opened }) => opened?.dispose())
    stopped.resolve()
  }
  const fail = (error: Error) => {
    if (failures.length === 0) lanes.forEach((lane) => lane.rungs.forEach((rung) => rung.cancel()))
    failures.push(error)
    stop()
  }
  const put = async (track: string, file: string, bytes: Uint8Array, quality?: number) => {
    if (failures.length > 0) return
    const url = new URL([channel, track, file].map(encodeURIComponent).join("/"), receiver.endsWith("/") ? receiver : `${receiver}/`).href
    const headers = quality === undefined ? {} : { "CMSD-Static": `${MQCS_KEY}=${quality}` }
    const response = await push(new Request(url, { method: "PUT", body: bytes, headers })).catch((error: Error) => error)
    if (response instanceof Response && response.ok) return
    fail(response instanceof Response ? new PushRefused({ url, status: response.status, error: await response.text() }) : response)
  }
  const signalled = (reach: { reached: number }, bytes: Uint8Array, init: Uint8Array, timescale: number) => {
    reach.reached = getSegmentPresentationTime(bytes, init) / timescale
    const end = reach.reached + secondsIn(bytes, init, timescale)
    const carried = events.filter(({ presentation }) => presentation > reach.reached - NEAR && presentation < end - NEAR)
    events = events.filter(({ presentation }) => lanes.some((lane) => lane.rungs.some((rung) => rung.reach.reached - NEAR < presentation)))
    return carried.length === 0 ? bytes : insertBoxesBeforeMoof(bytes, carried.map((event) => emsgOf(event, TICKS_PER_SECOND)))
  }

  const pushText = async (name: string, start: number, seconds: number, base: number) => {
    const shown = [...aired, ...(airing === undefined ? [] : [{ start: airing.at, end: Infinity, text: textOf(airing.cue) }])]
      .map((cue) => ({ ...cue, start: cue.start + base, end: cue.end + base }))
    aired.splice(0, aired.findLastIndex(({ end }) => end + base <= start + seconds) + 1)
    const cues = cueSpanOf(shown, start, seconds)
    ts.text(cues.map((cue) => ({ ...cue, timestamp: cue.timestamp + start })))
    const { fragment, init } = await textFragmentOf(options.textFormat, cues, start, seconds, textLanguage === undefined ? "und" : textLanguage)
    if (!textInit) await put(TEXT_TRACK, "init.cmft", init)
    textInit = true
    await put(TEXT_TRACK, `${name}.cmft`, fragment)
  }

  const rungOf = async (rendition: LiveRendition, track: string, first: Sample, mediaTimestampBase: number, opensAt: number, config: DecoderConfig, language: string): Promise<Rung> => {
    const extension = rendition.type === "video" ? "cmfv" : "cmfa"
    let timescale = 0
    let init = new Uint8Array(0)
    const reach = { reached: -Infinity }
    let firstStart: number | undefined
    const boundaryOf = (start: number) => {
      if (firstStart === undefined) firstStart = start
      const shift = opensAt - firstStart
      const at = start + shift
      const origin = gridded ? mediaTimestampBase : 0
      const grid = (Math.floor((at + origin + NEAR) / segmentSeconds) + 1) * segmentSeconds - origin
      const splice = cutAtSplices ? cuts.find((time) => time > at + NEAR && time < grid - NEAR) : undefined
      if (splice !== undefined) return splice - shift
      return gridded || cutAtSplices ? grid - shift : null
    }
    const pushed = new Output({
      format: new HlsOutputFormat({
        segmentFormat: new CmafOutputFormat(),
        targetDuration: segmentSeconds,
        nextSegmentBoundary: boundaryOf,
        mediaTimestampBase: mediaTimestampBase + opensAt,
        live: true,
        maxLiveSegmentCount: 1,
        onInit: (target) => {
          init = bytesOf(target)
          timescale = [...getInitSegmentTimescales(init).values()][0]!
          return put(track, `init.${extension}`, init)
        },
        onSegment: async (target, { isLast, n }) => {
          const bytes = signalled(reach, bytesOf(target), init, timescale)
          const start = reach.reached
          const name = nameOf(n, start)
          await put(track, `${name}.${extension}`, isLast ? lastOf(bytes) : bytes, qualityOf(start - mediaTimestampBase, secondsIn(bytes, init, timescale)))
          for (const { stream } of smooth.filter((each) => each.track === track)) {
            const seconds = secondsIn(bytes, init, timescale)
            const manifest = () => smoothManifestOf([{ name: track, kind: rendition.type, trackId: fragmentTimingOf(bytes).trackId, bitrate: (bytes.length * 8) / seconds }])
            stream.send(() => smoothHeaderOf(init, manifest()), smoothFragmentOf(bytes, Math.round(seconds * timescale)))
          }
          if (texting && track === textCarrier) await pushText(name, start, secondsIn(bytes, init, timescale), mediaTimestampBase)
        }
      }),
      target: new PathedTarget("index.m3u8", () => new BufferTarget())
    })
    if (rendition.type === "audio") {
      const source = await audioRungOf(rendition, first, (packet, meta) => ts.audio(track, movedBy(packet, mediaTimestampBase), meta?.decoderConfig))
      const stated = rendition.language === undefined ? language : rendition.language
      const metadata = describedOf(rendition)
      if (stated !== "und") metadata.languageCode = stated
      pushed.addAudioTrack(source, metadata)
      await pushed.start()
      const { remix } = rendition
      return {
        audio: remix === undefined ? (sample) => source.add(sample) : async (sample) => {
          using mixed = remixedOf(remix, sample)
          await source.add(mixed)
        },
        reach,
        muxed: () => Promise.resolve(),
        finish: async () => {
          source.close()
          await pushed.finalize()
        },
        cancel: () => void pushed.cancel(),
        close: () => undefined
      }
    }
    if (!(first instanceof VideoSample)) throw new Error("a video rung starts on a video sample")
    const packets = new EncodedVideoPacketSource(rendition.codec)
    let muxed = Promise.resolve()
    const encoder = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target: new NullTarget() })
    const fixed = rendition.overlays === undefined ? [] : rendition.overlays
    const overlays = [...fixed, ...images.map(({ overlay }) => overlay)]
    drawn.push({ fixed, overlays })
    const font = rendition.burnInDvbSubtitles
    const { multiview } = rendition
    const pictured = multiview === undefined
      ? { aspect: first.displayWidth / first.displayHeight, displayHeight: first.displayHeight, pixelAspect: (first.displayWidth / first.displayHeight) / (first.codedWidth / first.codedHeight) }
      : { aspect: multiview.width / multiview.height, displayHeight: multiview.height, pixelAspect: 1 }
    const rung = await videoRungOf(rendition.burnInCaptions === undefined ? { ...rendition, overlays } : { ...rendition, overlays, burnIn: { ...rendition.burnInCaptions, captions: burned } }, { ...pictured, colorSpace: first.colorSpace, config, frameRate: 1 / first.duration }, {
      keyFrameInterval: segmentSeconds,
      hardwareAcceleration: options.hardwareAcceleration,
      threading: "free",
      pass: undefined,
      base: mediaTimestampBase,
      dvb: font === undefined ? undefined : { font, at: (time) => subtitlesOn(time - mediaTimestampBase) },
      keyFrameAt: (time) => cuts.includes(time),
      onEncodedPacket: (packet, meta) => {
        muxed = muxed.then(() => packets.add(packet, meta?.decoderConfig === undefined ? {} : { decoderConfig: meta.decoderConfig })).catch(fail)
        ts.video(track, movedBy(packet, mediaTimestampBase), meta?.decoderConfig)
      },
      statMux: rendition.statMux
    })
    pushed.addVideoTrack(packets, CODECS[rendition.codec].captions === "sei" ? { ...rung.metadata, closedCaptions: { channels: ["CC1"], announceInManifest: false } } : rung.metadata)
    encoder.addVideoTrack(rung.source, rung.metadata)
    await (multiview === undefined ? looks : viewOf(multiview).looks).join(rendition, rung)
    await Promise.all([encoder.start(), pushed.start()])
    return {
      audio: undefined,
      reach,
      muxed: () => muxed,
      finish: async () => {
        await rung.finish()
        await encoder.finalize()
        await muxed
        packets.close()
        await pushed.finalize()
      },
      cancel: () => {
        void encoder.cancel()
        void pushed.cancel()
      },
      close: rung.close
    }
  }
  const start = async (lane: Lane, first: Sample, mediaTimestampBase: number, opensAt: number, feed: Feed) => {
    const language = feed.languages.get(lane)
    lane.rungs = await Promise.all(lane.renditions.map(({ rendition, track }) => rungOf(rendition, track, first, mediaTimestampBase, opensAt, feed.config, language === undefined ? "und" : language)))
    lane.fillerOf = fillerOf(slate, first)
    lane.blankOf = availBlanking === NO_AVAIL_BLANKING ? undefined : fillerOf(availBlanking, first)
    lane.blackOf = blackout === NO_BLACKOUT ? undefined : fillerOf(blackout, first)
    lane.frame = first instanceof VideoSample ? first.duration : SILENCE_FRAMES / first.sampleRate
  }

  const qualityOf = (start: number, seconds: number) => {
    const inside = graded.filter(({ at }) => at > start - NEAR && at < start + seconds - NEAR)
    const showing = graded.findLast(({ at }) => at <= start + NEAR)
    const shown = inside.length === 0 && showing !== undefined ? [showing] : inside
    graded = graded.filter((_, index) => index === graded.length - 1 || lanes.some((lane) => lane.rungs.some((rung) => rung.reach.reached - (base === undefined ? 0 : base) - NEAR < graded[index + 1]!.at)))
    return shown.length === 0 ? undefined : Math.round((100 * shown.filter(({ good }) => good).length) / shown.length)
  }
  const gradeOf = (feed: Feed | undefined) => feed !== undefined && !quiet(feed) && (blackSeconds === NEVER || feed.lit >= feed.pictured)
  const queue = (lane: Lane, step: () => Promise<void>) => (lane.chain = lane.chain.then(step).catch(fail))
  const silent = (feed: Feed) => !feed.offering && clock.now() - feed.heard >= lossSeconds * 1000
  const quiet = (feed: Feed) => {
    const heard = main === undefined ? undefined : feed.sounds.get(main)!
    return heard !== undefined && Math.min(heard.played, feed.pictured) - heard.loud >= silenceSeconds
  }
  const failing = (feed: Feed) => silent(feed) || feed.pictured - feed.lit >= blackSeconds || quiet(feed)
  const unsounded = (feed: Feed, lane: Lane) => {
    const { holding, sounded } = feed.sounds.get(lane)!
    return !feeds.includes(feed) || (!holding && clock.now() - sounded >= lossSeconds * 1000)
  }
  const retire = (feed: Feed | undefined) => {
    if (feed === undefined || feeds.includes(feed) || followers.some(({ switches }) => switches.some((played) => played.feed === feed))) return
    for (const { held } of feed.sounds.values()) held.splice(0).forEach((sample) => sample.close())
  }
  const rankOf = (input: number) => (input === SLATE ? SLATE : order.indexOf(input))
  const cleared = (input: number) => rankOf(input) >= rankOf(from) || clock.now() - failedAt[input]! >= errorClearSeconds * 1000
  const preferredOf = (at: number) => {
    if (at < slatedUntil) return SLATE
    const live = order.find((input) => !failing(feeds[input]!) && cleared(input))
    return live === undefined ? SLATE : live
  }
  const onAir = (input: number) => {
    from = input
    if (inputPreference === EQUAL_INPUT_PREFERENCE && input !== SLATE) order = [input, ...order.filter((other) => other !== input)]
  }
  const opensSegment = (at: number) => Math.floor(at / segmentSeconds) !== Math.floor(leader.last / segmentSeconds)
  const signal = (scheme: string, presentation: number, duration: number, message: Uint8Array) => {
    events.push({ scheme, id: gridded ? millisecondOf(presentation) % 2 ** 32 : eventId, presentation, duration, message })
    eventId = (eventId + 1) % 2 ** 32
  }
  const cue = (at: number, presentation: number, duration: number, message: Uint8Array) => {
    if (cutAtSplices) cuts.push(at)
    const decoded = decodeCue(message)
    const time = presentation - base!
    if (decoded?.out === false) for (const blank of blanks) blank.end = Math.min(blank.end, time)
    if (decoded?.out === true) blanks.push({ start: time, end: duration > 0 ? time + duration : Infinity })
    const types = decoded?.segmentations.map(({ typeId }) => typeId)
    if (types?.includes(NETWORK_START) === true) for (const dark of blackouts) dark.end = Math.min(dark.end, time)
    if (types?.includes(NETWORK_END) === true) blackouts.push({ start: time, end: Infinity })
    signal(SCTE35_SCHEMES.inband, presentation, duration, message)
    ts.cue(message, presentation)
  }
  const show = (layer: number, image: Omit<ImageOverlay, "start" | "end"> | undefined, end: number, at: number) => {
    images = images
      .map((shown) => (shown.layer === layer && shown.overlay.end >= at ? { layer, overlay: { ...shown.overlay, end: at - NEAR } } : shown))
      .filter(({ overlay }) => overlay.end > at - segmentSeconds)
    if (image !== undefined) images = [...images, { layer, overlay: { ...image, start: at, end } }].toSorted((a, b) => a.layer - b.layer)
    for (const { fixed, overlays } of drawn) overlays.splice(0, overlays.length, ...fixed, ...images.map(({ overlay }) => overlay))
  }
  const apply = (action: ScheduledAction, presented: number, shift: number) => {
    switch (action.type) {
      case "splice": {
        const { command, duration, id, out } = action
        const segmentation = action.command === "time_signal" ? action.segmentation : undefined
        const spliced = { command, id, out, pts: ticks(presented), duration: duration === null ? null : ticks(duration) }
        return cue(presented - shift, presented, duration === null ? 0 : duration, encodeCue(segmentation === undefined ? spliced : { ...spliced, segmentation }, {}))
      }
      case "switch": {
        const named = inputs.findIndex(({ name }) => name === action.input)
        if (named === -1) return onInputError(action.input, new Error(`a switch to ${action.input}, which is not one of the channel's inputs`))
        if (action.urlPath !== undefined) urlPaths[named] = action.urlPath
        if (action.follow === true) {
          following = named
          return
        }
        order = [named, ...order.filter((input) => input !== named)]
        if (action.urlPath !== undefined) restart(named)
        return
      }
      case "slate":
        slatedUntil = action.until - shift
        return
      case "pause":
        slatedUntil = action.paused ? Infinity : -Infinity
        return
      case "id3":
        signal(ID3_EMSG_SCHEME, presented, UNTIMED, action.id3)
        return ts.id3(presented, action.id3)
      case "activateImage":
        return show(action.layer, action.image, action.duration === null ? Infinity : presented + action.duration, presented)
      case "deactivateImage":
        return show(action.layer, undefined, Infinity, presented)
    }
  }
  const act = (at: number) => {
    if (base === undefined || !opensSegment(at) || Math.floor(at / segmentSeconds) === Math.floor(acted / segmentSeconds)) return
    const after = acted
    acted = at
    for (const action of actionsOf(after + base, at + base)) apply(action, at + base, base)
  }
  const levelled = (lane: Lane, sample: AudioSample, normalisation: AudioNormalisation) => {
    if (lane.normaliser?.numberOfChannels !== sample.numberOfChannels || lane.normaliser.sampleRate !== sample.sampleRate) lane.normaliser = new LiveNormaliser(sample.numberOfChannels, sample.sampleRate, normalisation)
    return lane.normaliser.push(sample)
  }
  const blankingOf = (lane: Lane, at: number) => {
    if (lane.blackOf !== undefined && within(blackouts, at)) return lane.blackOf
    return lane.blankOf !== undefined && within(blanks, at) ? lane.blankOf : undefined
  }
  const showLayout = async ({ looks: shown, multiview }: { readonly multiview: Multiview; readonly looks: ReturnType<typeof looksOf> }, played: VideoSample) => {
    using composed = await composedOf(multiview, pictureOf, played)
    composed.setClosedCaptions(played.closedCaptions)
    await shown.show(composed, composed.colorSpace)
  }
  const sendUncompressed = (picture: VideoSample) => {
    for (const [output, link] of uncompressed.links) {
      const bytes = frameSizeOf(output.format)
      if (!uncompressed.admits(output, link, bytes)) continue
      const frame = picture.clone()
      uncompressed.queue(output, link, () => link.connection.send(frame))
      link.chain = link.chain.finally(() => {
        frame.close()
        uncompressed.release(link, bytes)
      })
    }
  }
  const emit = async (lane: Lane, given: Sample, at: number) => {
    const picture = blankingOf(lane, at)
    using blanked = picture === undefined ? undefined : blankOf(picture, given, at)
    const sample = blanked === undefined ? given : blanked
    sample.setTimestamp(at)
    if (lane.last === -Infinity && sample instanceof VideoSample && sample.closedCaptions === null) sample.setClosedCaptions([NULL_PAIR])
    const played = sample instanceof AudioSample && audioNormalisation !== NO_AUDIO_NORMALISATION ? levelled(lane, sample, audioNormalisation) : sample
    try {
      if (played instanceof VideoSample) {
        sendUncompressed(played)
        await Promise.all([looks.show(played, played.colorSpace), ...[...views.values()].map((view) => showLayout(view, played))])
      } else await Promise.all(lane.rungs.flatMap(({ audio }) => (audio === undefined ? [] : [audio(played)])))
      await Promise.all(lane.rungs.map((rung) => rung.muxed()))
    } finally {
      if (played !== sample) played.close()
    }
    lane.last = at
    lane.next = microsecondOf(at + sample.duration)
  }
  const timestampOf = (sample: Sample) => {
    if (leader.kind === "audio") return leader.next
    if (offset === undefined || Math.abs(sample.timestamp + offset - leader.next) > lossSeconds) offset = leader.next - sample.timestamp
    return microsecondOf(sample.timestamp + offset)
  }

  /** Under pipeline locking the sound opens on the input's own first sample on the channel's timeline, so its timestamps are the input's too: `undefined` until one is held. */
  const lockedOpening = (lane: Lane) => {
    const [aired] = lane.switches
    if (aired?.feed === undefined || aired.offset === undefined) return undefined
    const shift = aired.offset
    const first = aired.feed.sounds.get(lane)!.held.find(({ timestamp }) => timestamp + shift >= -NEAR)
    return first === undefined ? undefined : Math.max(0, microsecondOf(first.timestamp + shift))
  }
  const onGrid = (sample: Sample) => {
    const into = (((sample.timestamp + NEAR) % segmentSeconds) + segmentSeconds) % segmentSeconds
    return into < sample.duration
  }
  const onEpochGrid = (wall: Clock, sample: Sample) => (wall.now() / 1000) % segmentSeconds < sample.duration
  const follow = async (lane: Lane, final: boolean) => {
    if (lane.rungs.length === 0) {
      const feed = feeds.find((each) => each.sounds.get(lane)!.held.length > 0)
      const first = feed?.sounds.get(lane)!.held[0]
      if (feed === undefined || first === undefined || base === undefined) return
      const opensAt = locked ? lockedOpening(lane) : 0
      if (opensAt === undefined) return
      lane.next = opensAt
      await start(lane, first, base, opensAt, feed)
    }
    const half = lane.frame / 2
    for (let at = lane.next; at + half < leader.next; at = lane.next) {
      const { switches } = lane
      while (switches.length > 1 && switches[1]!.at <= at + half) retire(switches.shift()!.feed)
      const { feed, offset: shift } = switches[0]!
      const sample = feed === undefined || shift === undefined ? "silence" : heldAt(feed.sounds.get(lane)!.held, shift, at, half)
      if (sample === "unheard" && !final && !unsounded(feed!, lane)) return
      if (sample instanceof AudioSample) {
        using played = sample
        await emit(lane, played, at)
      } else {
        using filler = lane.fillerOf!(at)
        await emit(lane, filler, at)
      }
    }
  }
  const carry = (input: number, at: number, shift: number, outputBase: number) => {
    const feed = feeds[input]!
    const { cues } = feed
    feed.cues = cues.filter(({ time }) => time + shift > at + NEAR)
    for (const { ptsAdjustment, section, time } of cues) {
      if (time + shift > at + NEAR || time + shift <= leader.last - NEAR) continue
      cue(at, time + shift + outputBase, durationOf(section), withPtsAdjustment(section, (ptsAdjustment + ticks(shift + outputBase)) % PTS_WRAP))
    }
    const { pes } = feed
    feed.pes = pes.filter(({ time }) => time + shift > at + NEAR)
    for (const { data, kind, time } of pes) if (time + shift > leader.last - NEAR && time + shift <= at + NEAR) ts.pes({ kind, time: time + shift + outputBase, data })
    const { id3 } = feed
    feed.id3 = id3.filter(({ time }) => time + shift > at + NEAR)
    for (const { data, time } of id3) {
      if (time + shift <= leader.last - NEAR || time + shift > at + NEAR) continue
      signal(ID3_EMSG_SCHEME, time + shift + outputBase, UNTIMED, data)
      ts.id3(time + shift + outputBase, data)
    }
  }
  const caption = (sample: Sample, at: number, feed: Feed | undefined, shift: number | undefined) => {
    if (!(sample instanceof VideoSample)) return
    if (feed !== undefined && sample.closedCaptions !== null) feed.captioned = true
    if (feed?.captioned === true) return
    const half = sample.duration / 2
    const due = feed === undefined || shift === undefined ? undefined : feed.subtitles.findLast(({ end, start }) => start + shift <= at + half && end + shift > at + half)
    if (due !== undefined && (showing === undefined || showing.feed !== feed || showing.start !== due.start)) {
      loading.push(...popOnPairsOf(due.lines))
      showing = { feed, start: due.start }
    } else if (due === undefined && showing !== undefined) {
      loading.push(...ERASED_PAIRS)
      showing = undefined
    }
    if (loading.length > 0) sample.setClosedCaptions(loading.splice(0, CC_COUNT_MAX).map(([byte0, byte1]) => ({ type: 0, byte0, byte1 })))
  }
  const record = (sample: Sample, at: number, feed: Feed | undefined, shift: number | undefined) => {
    if (!texting || !(sample instanceof VideoSample)) return
    const half = sample.duration / 2
    const due = feed === undefined || shift === undefined ? undefined : feed.texts.findLast(({ end, start }) => start + shift <= at + half && end + shift > at + half)
    if (due !== undefined && airing !== undefined && airing.feed === feed && airing.cue.start === due.start) {
      airing = { ...airing, cue: due }
      return
    }
    if (airing !== undefined) aired.push({ start: airing.at, end: at, text: textOf(airing.cue) })
    airing = due === undefined || feed === undefined ? undefined : { feed, cue: due, at }
  }
  const burn = (at: number) => {
    if (!burning || base === undefined) return
    const ms = (at + base) * 1000
    const text = airing === undefined ? undefined : textOf(airing.cue)
    const open = burned.at(-1)
    if (open?.end === Infinity && captionTextOf(open) !== text) burned[burned.length - 1] = { ...open, end: ms }
    if (text !== undefined && burned.at(-1)?.end !== Infinity) burned.push({ start: ms, end: Infinity, spans: [{ text, bold: false, italic: false, underline: false, color: null }], align: "center", placement: null, vertical: null, voice: null })
    while (burned.length > 0 && burned[0]!.end < ms - segmentSeconds * 1000) burned.shift()
  }
  const capture = (sample: Sample, at: number) => {
    if (!(sample instanceof VideoSample) || base === undefined) return
    const time = at + base
    ts.picture(sample, time)
    for (const taking of captures) {
      const { capture: { everySeconds, height, name, quality, targetOf } } = taking
      const n = Math.ceil((time - NEAR) / everySeconds)
      if (n <= taking.taken || n * everySeconds >= time + sample.duration - NEAR) continue
      taking.taken = n
      const frame = sample.clone()
      taking.chain = taking.chain.then(async () => {
        using held = frame
        const writer = new TargetWriter(targetOf(n))
        writer.write(await imageOf(held, height, "jpeg", quality))
        await writer.close()
      }).catch((error: Error) => options.onOutputError(name, error))
    }
  }
  const subtitlesOn = (at: number) => {
    const aired = airings.findLast((airing) => airing.at <= at + NEAR)
    if (aired?.feed === undefined || aired.offset === undefined) return []
    const time = at - aired.offset
    return aired.feed.displays.filter(({ end, start }) => start <= time && end > time)
  }
  const lead = async (sample: Sample, at: number, shown: number) => {
    cuts = cuts.filter((time) => time > leader.last - segmentSeconds)
    blanks = blanks.filter(({ end }) => lanes.some((lane) => lane.last < end))
    blackouts = blackouts.filter(({ end }) => lanes.some((lane) => lane.last < end))
    act(at)
    const shift = shown === SLATE ? undefined : offset
    const feed = feeds[shown]
    const aired = airings.at(-1)
    if (aired === undefined || aired.feed !== feed || aired.offset !== shift) airings.push({ at, feed, offset: shift })
    while (airings.length > 1 && airings[1]!.at <= leader.last - segmentSeconds) airings.shift()
    if (shown !== SLATE && shift !== undefined && base !== undefined) carry(shown, at, shift, base)
    caption(sample, at, feed, shift)
    record(sample, at, feed, shift)
    burn(at)
    capture(sample, at)
    if (repeatFrameSeconds > 0 && shown !== SLATE && sample instanceof VideoSample) {
      repeated?.close()
      repeated = sample.clone()
    }
    graded.push({ at, good: gradeOf(feed) })
    for (const { switches } of followers) {
      const tail = switches.at(-1)
      if (tail === undefined || tail.feed !== feed || tail.offset !== shift) switches.push({ at, feed, offset: shift })
    }
    await emit(leader, sample, at)
    for (const follower of followers) void queue(follower, () => follow(follower, false))
  }

  const airFrom = (at: number, input: number) => {
    leader.next = at
    onAir(input)
    offset = undefined
    if (input === SLATE) void slateFor()
  }
  const switchedUp = (at: number) => {
    if (!opensSegment(at)) return false
    act(at)
    if (restarting.has(from)) return true
    const preferred = preferredOf(at)
    if (preferred === from || (preferred === SLATE ? at >= slatedUntil : rankOf(preferred) >= rankOf(from))) return false
    airFrom(at, preferred)
    return true
  }
  const fill = async (until: number) => {
    while (leader.next < until && !stopping) {
      using filler = slateAt(leader.next)
      await lead(filler, leader.next, SLATE)
    }
  }
  const slateFor = async () => {
    while (from === SLATE && !stopping) {
      await slept(clock, Math.max(0, anchor.wall + (leader.next - anchor.media) * 1000 - clock.now()), opening.signal)
      await queue(leader, async () => {
        if (from !== SLATE || stopping || switchedUp(leader.next)) return
        using filler = slateAt(leader.next)
        await lead(filler, leader.next, SLATE)
      })
    }
  }
  const slateAt = (at: number) => {
    if (repeated === undefined || at >= repeatUntil - NEAR) return leader.fillerOf!(at)
    const frame = repeated.clone()
    frame.setTimestamp(at)
    frame.setClosedCaptions(null)
    return frame
  }
  const lose = async (input: number) => {
    losing = true
    const feed = feeds[input]!
    feed.lost = true
    const { opened: lost, read } = feed
    if (lost instanceof Input && lost.source instanceof ReadableStreamSource) {
      lost.source.end()
      await Promise.race([read, slept(clock, drainSeconds * 1000, opening.signal)])
    }
    void queue(leader, async () => {
      repeatUntil = leader.next + repeatFrameSeconds
      await fill(anchor.media + (clock.now() - anchor.wall) / 1000)
      losing = false
      airFrom(leader.next, preferredOf(leader.next))
    })
  }

  const offer = async (input: number, sample: Sample) => {
    const feed = feeds[input]!
    feed.heard = clock.now()
    feed.pictured = sample.timestamp
    if (multiviewing && sample instanceof VideoSample) {
      feed.latest?.close()
      feed.latest = sample.clone()
    }
    if (feed.lit === -Infinity || (blackSeconds !== NEVER && !(sample instanceof VideoSample && (await blackOf(sample, blackLevel))))) feed.lit = sample.timestamp
    if (input !== from) feed.cues = feed.cues.filter(({ time }) => time > sample.timestamp)
    if (input !== from) feed.pes = feed.pes.filter(({ time }) => time > sample.timestamp)
    if (input !== from) feed.id3 = feed.id3.filter(({ time }) => time > sample.timestamp)
    feed.subtitles = feed.subtitles.filter(({ end }) => end > sample.timestamp)
    feed.texts = feed.texts.filter(({ end }) => end > sample.timestamp)
    const { textTrackPage } = inputs[input]!
    if (textTrackPage !== NO_TEXT_TRACK && isEmbedded(textTrackPage) && sample instanceof VideoSample && sample.closedCaptions !== null) feed.texts = embeddedTextsOf(feed, sample, textTrackPage)
    feed.displays = feed.displays.filter(({ end }) => end > sample.timestamp - segmentSeconds)
    if (leader.rungs.length === 0 && input === preferredOf(sample.timestamp) && (input === 0 || clock.now() - began >= lossSeconds * 1000) && (!locked || onGrid(sample)) && (epoch === undefined || onEpochGrid(epoch, sample))) {
      void queue(leader, async () => {
        if (leader.rungs.length > 0) return
        const opened = epoch === undefined ? Math.max(0, sample.timestamp) : Math.floor(epoch.now() / 1000 / segmentSeconds) * segmentSeconds
        await start(leader, sample, opened, 0, feeds[input]!)
        base = opened
        onAir(input)
      })
    }
    await queue(leader, async () => {
      if (from !== input || stopping) return
      const at = timestampOf(sample)
      if (at <= leader.last || switchedUp(at)) return
      anchor = { wall: clock.now(), media: at + sample.duration }
      await lead(sample, at, input)
    }).finally(() => sample.close())
  }
  const embeddedTextsOf = (feed: Feed, sample: VideoSample, page: Embedded) => {
    let reader = embedded.get(feed)
    if (reader === undefined) {
      const closed: Array<TeletextCue> = []
      reader = { read: embeddedReaderOf(page, (cue) => closed.push(cue)), closed }
      embedded.set(feed, reader)
    }
    reader.read.frame(sample.timestamp, sample.closedCaptions!)
    const open = reader.read.open()
    const texts = [...feed.texts.filter(({ end }) => end !== Infinity), ...reader.closed.splice(0)]
    return open === null ? texts : [...texts, { ...open, end: Infinity }]
  }
  const hold = async (lane: Lane, input: number, sample: Sample) => {
    if (!(sample instanceof AudioSample)) throw new Error("only audio follows the video's moves")
    const feed = feeds[input]!
    const heard = feed.sounds.get(lane)!
    const samples = heard.held
    heard.sounded = clock.now()
    heard.played = sample.timestamp
    if (heard.loud === -Infinity || (silenceSeconds !== NEVER && !quietOf(sample, silenceLevel))) heard.loud = sample.timestamp
    samples.push(sample)
    while (input !== from && samples.length > 0 && samples[0]!.timestamp < Math.max(feed.pictured, sample.timestamp - segmentSeconds) - lossSeconds) samples.shift()!.close()
    await queue(lane, () => follow(lane, false))
  }
  const listen = (input: number, source: Input) => {
    const { dvbSubtitles, teletextPage, textTrackPage } = inputs[input]!
    let service: ReturnType<typeof serviceOf>
    const captioned = teletextPage === NO_TELETEXT ? undefined : teletextReaderOf(teletextPage)
    const texted = textTrackPage === NO_TEXT_TRACK || isEmbedded(textTrackPage) ? undefined : teletextReaderOf(textTrackPage)
    const pes = pesReaderOf()
    const discover = (scanned: Uint8Array) => {
      const feed = feeds[input]!
      const unfound = [
        captioned?.pid() === undefined && captioned !== undefined,
        texted?.pid() === undefined && texted !== undefined,
        service === undefined && dvbSubtitles !== NO_DVB_SUBTITLES,
        feed.passing.teletext === undefined && passesTeletext,
        feed.passing.dvbSubtitles === undefined && passesDvbSubtitles && dvbSubtitles !== NO_DVB_SUBTITLES,
        feed.id3Pid === undefined
      ]
      if (!unfound.includes(true)) return
      const streams = readMpegTsPrivateStreams(scanned)
      captioned?.listen(streams)
      texted?.listen(streams)
      if (service === undefined && dvbSubtitles !== NO_DVB_SUBTITLES) service = serviceOf(streams, dvbSubtitles)
      if (feed.passing.teletext === undefined && passesTeletext) feed.passing.teletext = streams.find(({ teletext }) => teletext !== undefined && teletext.length > 0)
      if (feed.passing.dvbSubtitles === undefined && passesDvbSubtitles && dvbSubtitles !== NO_DVB_SUBTITLES) feed.passing.dvbSubtitles = selectedOf(streams, dvbSubtitles)?.stream
      if (feed.id3Pid === undefined) {
        const tables = tablesOf()
        readTables(tables, aligned(new Uint8Array(0), scanned).packets)
        feed.id3Pid = [...tables.programs.values()].flatMap(({ streams }) => streams).find(({ codec }) => codec === "id3")?.pid
      }
    }
    const heardPes = (bytes: Uint8Array) => {
      const feed = feeds[input]!
      const pids = new Set([captioned?.pid(), texted?.pid(), service?.pid, feed.passing.teletext?.pid, feed.passing.dvbSubtitles?.pid, feed.id3Pid])
      const fresh = pes(bytes, (pid) => pids.has(pid)).map((payload) => ({ ...payload, time: unwrapped(payload.time) }))
      if (fresh.length === 0) return
      const on = (pid: number | undefined) => fresh.filter((payload) => payload.pid === pid)
      if (captioned !== undefined) feed.subtitles = captioned.cuesOf(on(captioned.pid()), feed.subtitles)
      if (texted !== undefined) feed.texts = texted.cuesOf(on(texted.pid()), feed.texts)
      if (texted !== undefined && textLanguage === undefined) textLanguage = texted.language()
      if (service !== undefined) for (const payload of on(service.pid)) feed.displays = followedBy(feed.displays, service.decode(payload))
      for (const kind of ["teletext", "dvbSubtitles"] as const) feed.pes.push(...on(feed.passing[kind]?.pid).map(({ data, time }) => ({ kind, data, time })))
      feed.id3.push(...on(feed.id3Pid))
    }
    const seen = new Set<string>()
    const hear = (section: Uint8Array, time: number, ptsAdjustment: number) => {
      const key = hexOf(section)
      if (seen.has(key)) return
      seen.add(key)
      feeds[input]!.cues.push({ section, time, ptsAdjustment })
    }
    const walk = boxWalk((type) => type === "emsg", emsgBytes, ({ reason, size }) => {
      if (reason === "undersize") throw new Error("A box states a size smaller than its own header: the input's events are no longer read.")
      throw new Error(`An emsg states ${size} bytes, past the ${emsgBytes} it may: the input's events are no longer read.`)
    })
    let window: Uint8Array = new Uint8Array(0)
    let upto = 0
    let reading = Promise.resolve()
    const queued = (work: () => Promise<void>) => {
      reading = reading.then(work).catch((error: Error) => onInputError(inputs[input]!.name, error))
    }
    const unheardEvents = source.on("inbandEvent", ({ data, scheme, timestamp }) => queued(async () => {
      if (!((await source.getFormat()) instanceof HlsInputFormat)) return
      if (scheme === ID3_EMSG_SCHEME && timestamp !== null) feeds[input]!.id3.push({ data, time: timestamp })
      const decoded = scheme === SCTE35_BINARY_SCHEME ? decodeCue(data) : null
      if (decoded === null) return
      const { ptsAdjustment, ptsTime } = decoded
      if (timestamp !== null) return hear(data, timestamp, ptsTime === null ? ptsAdjustment : (((ticks(timestamp) - ptsTime) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP)
      if (ptsTime !== null) hear(data, unwrapped(((ptsTime + ptsAdjustment) % PTS_WRAP) / TICKS_PER_SECOND), ptsAdjustment)
    }))
    const unheardReads = source.source.on("read", ({ end, start }) => {
      if (start !== upto) return
      upto = end
      queued(async () => {
        const [bytes, kind] = await Promise.all([source.source.readRange(start, end), source.getFormat()])
        if (bytes === null) return
        if (kind instanceof MpegTsInputFormat) {
          const scanned = concat(window, bytes)
          window = tailOf(scanned, tsScanBytes)
          for (const { ptsAdjustment, section, time } of readScte35Sections(scanned)) if (time !== null) hear(section, unwrapped(time), ptsAdjustment)
          discover(scanned)
          heardPes(bytes)
        } else if (kind instanceof IsobmffInputFormat) {
          for (const { messageData, presentationTime, schemeIdUri, timescale } of walk.push(bytes).flatMap(({ bytes: box }) => readEmsgs(box))) {
            const decoded = decodeCue(messageData)
            if (schemeIdUri === SCTE35_SCHEMES.inband && presentationTime !== undefined && decoded !== null) hear(messageData, presentationTime / timescale, decoded.ptsAdjustment)
          }
        }
      })
    })
    return () => {
      unheardEvents()
      unheardReads()
    }
  }

  const heardNow = (feed: Feed) => {
    feed.heard = clock.now()
    for (const heard of feed.sounds.values()) heard.sounded = clock.now()
  }
  const endedOnAir = (input: number) => {
    const next = following
    following = undefined
    if (next === undefined && inputEndAction === NO_END_ACTION) return
    const aired = next === undefined ? input : next
    if (aired === input) restarting.add(input)
    else {
      restart(aired)
      order = [aired, ...order.filter((other) => other !== aired)]
    }
    void queue(leader, async () => airFrom(leader.next, aired))
  }
  const restart = (input: number) => {
    const feed = feeds[input]!
    if (feed.opened !== undefined) restarting.add(input)
    heardNow(feed)
    feed.lost = true
    if (feed.opened instanceof Input && feed.opened.source instanceof ReadableStreamSource) feed.opened.source.end()
    if (input === from) void queue(leader, async () => airFrom(leader.next, input))
  }
  const pacer = () => {
    let paced = { wall: -Infinity, media: 0 }
    const dueOf = (sample: Sample) => paced.wall + (sample.timestamp - paced.media) * 1000
    return async (sample: Sample) => {
      const early = dueOf(sample) - clock.now()
      if (early < -lossSeconds * 1000 || early > (hlsBufferSeconds + lossSeconds) * 1000) paced = { wall: clock.now() + hlsBufferSeconds * 1000, media: sample.timestamp }
      await slept(clock, Math.max(0, dueOf(sample) - clock.now()), opening.signal)
    }
  }
  const samplesOf = async (input: number, source: Input | St2110Pictures, lane: Lane) => {
    if (!(source instanceof Input)) return lane.kind === "video" ? source.samples() : undefined
    const selection = lane.selection === undefined ? inputs[input]!.audioTrack : lane.selection
    const track = lane.kind === "video" ? await source.getPrimaryVideoTrack() : await audioTrackOf(source, selection)
    if (track === null) return undefined
    if (track.isVideoTrack()) feeds[input]!.config = await track.getDecoderConfig()
    else feeds[input]!.languages.set(lane, await track.getLanguageCode())
    return track.isVideoTrack() ? new VideoSampleSink(track).samples() : new AudioSampleSink(track).samples()
  }
  const read = async (input: number) => {
    let primed = false
    while (!stopping) {
      const pending = (async () => {
        const opened = await inputs[input]!.open(opening.signal, urlPaths[input])
        return opened instanceof Input ? opened : st2110PicturesOf(opened)
      })()
      const source = await Promise.race([pending, aborted]).catch((error: Error) => {
        onInputError(inputs[input]!.name, error)
        return undefined
      })
      if (source === undefined) void pending.then((late) => late.dispose(), () => undefined)
      else {
        const opened = feeds[input]!
        opened.opened = source
        opened.offering = primed
        const unheard = source instanceof Input ? listen(input, source) : () => undefined
        opened.read = stopping ? undefined : Promise.all(lanes.map(async (lane) => {
          const samples = await samplesOf(input, source, lane)
          if (samples === undefined) return
          const { clip } = inputs[input]!
          const pace = lane === leader && source instanceof Input && (await source.getFormat()) instanceof HlsInputFormat ? pacer() : undefined
          for await (const sample of samples) {
            if (stopping || restarting.has(input) || (clip !== undefined && sample.timestamp >= clip.end)) return sample.close()
            const feed = feeds[input]!
            if (clip !== undefined && sample.timestamp < clip.start) {
              heardNow(feed)
              sample.close()
              continue
            }
            if (lane !== leader) {
              const heard = feed.sounds.get(lane)!
              heard.holding = true
              await hold(lane, input, sample).catch(fail)
              heard.holding = false
              heard.sounded = clock.now()
              continue
            }
            await pace?.(sample)
            feed.offering = true
            await offer(input, sample).catch(fail)
            feed.offering = false
            feed.heard = clock.now()
          }
        })).then(() => {
          opened.ended = true
        }, (error: Error) => {
          if (!stopping && !restarting.has(input)) onInputError(inputs[input]!.name, error)
        })
        await opened.read
        opened.opened = undefined
        unheard()
        source.dispose()
      }
      const ended = feeds[input]!
      feeds[input] = unheardFeed(followers)
      ended.latest?.close()
      ended.latest = undefined
      retire(ended)
      if (ended.ended && !ended.lost && !stopping && input === from) endedOnAir(input)
      primed = restarting.delete(input)
      if (primed) heardNow(feeds[input]!)
      else if (!stopping) await slept(clock, lossSeconds * 1000, opening.signal)
    }
  }

  const smooth = options.outputs.filter((output): output is SmoothOutput => output.container === "mss").flatMap((output) => output.tracks.map((track) => {
    if (!tracks.includes(track)) throw new Error(`the Smooth output ${output.name} names ${track}, which is no pushed video or audio track`)
    const url = new URL(`Streams(${track})`, output.publishingPoint.endsWith("/") ? output.publishingPoint : `${output.publishingPoint}/`).href
    return { track, stream: smoothStreamOf({ url, push: output.push, clock, reconnectSeconds: options.outputReconnectSeconds, backlogBytes: options.outputBacklogBytes, drainSeconds: options.outputDrainSeconds, onError: (error) => options.onOutputError(output.name, error) }) }
  }))
  const ts = outputsOf({
    outputs: options.outputs.filter(isMuxed),
    renditions: options.renditions,
    tracks,
    segmentSeconds,
    backlogBytes: options.outputBacklogBytes,
    reconnectSeconds: options.outputReconnectSeconds,
    drainSeconds: options.outputDrainSeconds,
    onOutputError: options.onOutputError,
    clock,
    passingOf: (kind) => order.map((input) => feeds[input]!.passing[kind]).find((stream) => stream !== undefined),
    texting,
    languageOf: () => (textLanguage === undefined ? "und" : textLanguage)
  })
  const watch = () => {
    feeds.forEach((feed, input) => {
      heardOnce[input] ||= feed.heard > -Infinity
      if (heardOnce[input] && failing(feed)) failedAt[input] = clock.now()
    })
    if (from < SLATE && !losing && silent(feeds[from]!)) void lose(from)
    else if (from < SLATE && !losing && failing(feeds[from]!)) void queue(leader, async () => {
      if (from === SLATE || losing || !failing(feeds[from]!)) return
      airFrom(leader.next, preferredOf(leader.next))
    })
    feeds.forEach((feed, input) => {
      if (feed.opened === undefined || input === from || feed.heard === -Infinity || !silent(feed)) return
      feed.lost = true
      feed.opened.dispose()
    })
  }
  const watching = (async () => {
    while (!stopping) {
      await slept(clock, WATCH_MS, opening.signal)
      if (!stopping) watch()
    }
  })()
  options.signal.addEventListener("abort", stop, { once: true })
  const reads = inputs.map((_, input) => read(input))
  try {
    await stopped.promise
    await Promise.allSettled(reads)
    await Promise.all(lanes.map((lane) => lane.chain))
    await Promise.all(followers.map((follower) => queue(follower, () => follow(follower, true))))
    if (failures.length === 0) await Promise.all([looks.flush(), ...[...views.values()].map((view) => view.looks.flush())])
    if (failures.length === 0) await Promise.all(lanes.flatMap((lane) => lane.rungs).map((rung) => rung.finish()))
    if (failures.length === 0) await ts.finish()
    await Promise.all(smooth.map(({ stream }) => stream.close()))
    await Promise.all(captures.map(({ chain }) => chain))
    if (failures.length === 0) await uncompressed.finish((sender) => sender.close())
  } finally {
    ts.cancel()
    uncompressed.cancel()
    repeated?.close()
    lanes.forEach((lane) => lane.rungs.forEach((rung) => rung.close()))
    options.signal.removeEventListener("abort", stop)
    for (const { sounds } of feeds) for (const { held } of sounds.values()) held.forEach((sample) => sample.close())
    for (const feed of feeds) feed.latest?.close()
    for (const { switches } of followers) switches.splice(0).forEach(({ feed }) => retire(feed))
    await watching
  }
  if (failures.length > 0) throw failures[0]
}

/** A teletext page as the text track carries it, on the channel's timeline: shown from `start` to `end`. */
interface AiredText {
  readonly start: number
  readonly end: number
  readonly text: string
}

const textOf = ({ lines }: TeletextCue) => lines.join("\n")

/**
 * A teletext page's cues as an input's PES arrive, each batch adding what it carried to `held`; its PID and its ISO 639
 * language are those of the teletext_descriptor listing the page in the first PMT `listen` is handed that lists it.
 */
const teletextReaderOf = (page: number) => {
  let listed: { readonly pid: number; readonly language: string } | undefined
  let payloads: Array<PesPayload> = []
  return {
    pid: () => listed?.pid,
    language: () => listed?.language,
    listen: (streams: ReadonlyArray<MpegTsPrivateStream>) => {
      if (listed !== undefined) return
      const stream = streams.find(({ teletext }) => teletext?.some((each) => each.page === page) === true)
      const found = stream?.teletext?.find((each) => each.page === page)
      if (stream !== undefined && found !== undefined) listed = { pid: stream.pid, language: found.language }
    },
    cuesOf: (fresh: ReadonlyArray<PesPayload>, held: ReadonlyArray<TeletextCue>): ReadonlyArray<TeletextCue> => {
      const last = fresh.at(-1)
      if (last === undefined) return held
      payloads.push(...fresh)
      const latest = last.time
      const cues = teletextCuesOf(payloads, page, Infinity)
      const kept = [...held.filter(({ start }) => start < payloads[0]!.time), ...cues]
      const open = cues.at(-1)
      payloads = payloads.filter(({ time }) => time >= (open?.end === Infinity ? open.start : latest))
      return kept
    }
  }
}

const secondsIn = (segment: Uint8Array, init: Uint8Array, timescale: number) =>
  chunksOf(segment, init).reduce((total, { duration }) => {
    if (duration === null) throw new Error("the segmented writer wrote a fragment stating no duration")
    return total + duration
  }, 0) / timescale

interface SpanCue {
  readonly timestamp: number
  readonly duration: number
  readonly text: string
}

/** Every page shown from `start` for `seconds`, cut to the span and timed from its start. */
const cueSpanOf = (shown: ReadonlyArray<AiredText>, start: number, seconds: number): ReadonlyArray<SpanCue> => {
  const end = start + seconds
  return shown
    .filter((cue) => cue.start < end && cue.end > start)
    .map((cue) => ({ timestamp: Math.max(cue.start, start) - start, duration: Math.min(cue.end, end) - Math.max(cue.start, start), text: cue.text }))
    .filter(({ duration }) => duration >= NEAR)
}

/**
 * The text track's segment from `start` for `seconds` as one fragment of `format` (ISO/IEC 14496-30) whose `tfdt` is
 * `start`, whatever its cues leave of the span after them an empty cue, so its samples last the segment the video's
 * does: `wvtt` samples, or one `stpp` sample, the fork's one TTML document of the fragment's cues, timed on the
 * track's own media timeline as 14496-30 times a TTML sample.
 */
const textFragmentOf = async (format: LiveTextFormat, cues: ReadonlyArray<SpanCue>, start: number, seconds: number, language: string) => {
  const filledFrom = cues.reduce((last, { duration, timestamp }) => Math.max(last, timestamp + duration), 0)
  const [initTarget, target] = [new BufferTarget(), new BufferTarget()]
  const output = new Output({ format: new CmafOutputFormat(), target, initTarget })
  output.setMetadataTags({ creationTime: CREATION_TIME })
  const { codec, description, options } = TEXT_WRITERS[format]
  const source = new SubtitleCueSource(codec, options)
  output.addSubtitleTrack(source, { languageCode: language })
  await output.start()
  const trailed = seconds - filledFrom >= NEAR ? [...cues, { timestamp: filledFrom, duration: seconds - filledFrom, text: "" }] : cues
  const filled = codec === "ttml" ? trailed.map((cue) => ({ ...cue, timestamp: cue.timestamp + start })) : trailed
  for (const [at, cue] of filled.entries()) await source.add(cue, at === 0 ? { config: { description } } : undefined)
  source.close()
  await output.finalize()
  return { init: bytesOf(initTarget), fragment: setSegmentDecodeTime(bytesOf(target), start, () => WVTT_TIMESCALE) }
}

/** Milliseconds: the timescale mediabunny writes a WebVTT track in. */
const WVTT_TIMESCALE = 1000

/** The held sample that plays at `at`, give or take `half`, once those before it are dropped: `silence` when the next one held starts later, `unheard` when none is held. */
const heldAt = (samples: Array<AudioSample>, offset: number, at: number, half: number): AudioSample | "silence" | "unheard" => {
  while (samples.length > 0 && samples[0]!.timestamp + offset < at - half) samples.shift()!.close()
  const [head] = samples
  if (head === undefined) return "unheard"
  return head.timestamp + offset <= at + half ? samples.shift()! : "silence"
}

/** The stream in `streams` whose subtitling_descriptor lists the DVB subtitle service `selection` names, and that service. */
const selectedOf = (streams: ReadonlyArray<MpegTsPrivateStream>, selection: DvbSubtitleSelection) => {
  for (const stream of streams) {
    const listed = stream.subtitles?.find((service) => ("language" in selection ? service.language === selection.language : service.compositionPageId === selection.compositionPage))
    if (listed !== undefined) return { stream, listed }
  }
  return undefined
}

/** The PID and a decoder of the DVB subtitle service `selection` names, from the subtitling_descriptors of a PMT in `streams`. */
const serviceOf = (streams: ReadonlyArray<MpegTsPrivateStream>, selection: DvbSubtitleSelection) => {
  const selected = selectedOf(streams, selection)
  return selected === undefined ? undefined : { pid: selected.stream.pid, decode: dvbSubtitleDecoderOf({ composition: selected.listed.compositionPageId, ancillary: selected.listed.ancillaryPageId }) }
}

const within = (spans: ReadonlyArray<{ readonly start: number; readonly end: number }>, at: number) => spans.some(({ end, start }) => at >= start - NEAR && at < end - NEAR)

/** Seconds of the break a section states, or none. */
const durationOf = (section: Uint8Array) => {
  const decoded = decodeCue(section)
  return decoded === null || decoded.duration === null ? 0 : decoded.duration / TICKS_PER_SECOND
}

/** The last `limit` bytes of `whole`, or fewer, cut on a packet boundary counted from its start. */
const tailOf = (whole: Uint8Array, limit: number) => whole.subarray(Math.max(0, Math.ceil((whole.length - limit) / TS_PACKET_BYTES) * TS_PACKET_BYTES))

/** Times summed frame by frame drift below a key frame's second; held to the microseconds the encoder counts in, they land on it. */
const microsecondOf = (seconds: number) => Math.round(seconds * 1e6) / 1e6

/** A time to the millisecond, a microsecond's rounding either way still the same one. */
const millisecondOf = (seconds: number) => Math.floor(seconds * 1000 + 0.001)

/** `given` as an avail blanks it: the blanking picture in its place for as long, keeping its captions, or silence as long. */
const blankOf = (picture: (at: number) => Sample, given: Sample, at: number): Sample => {
  if (given instanceof AudioSample) return sampleOf(silenceOf(given.numberOfChannels, given.numberOfFrames), given.sampleRate, at)
  const frame = picture(at)
  if (!(frame instanceof VideoSample)) throw new Error("a video lane blanks with a picture")
  frame.setDuration(given.duration)
  frame.setClosedCaptions(given.closedCaptions)
  return frame
}

const fillerOf = (slate: VideoSample, first: Sample): (at: number) => Sample => {
  if (first instanceof VideoSample) {
    return (at) => {
      const frame = slate.clone()
      frame.setTimestamp(at)
      frame.setDuration(first.duration)
      frame.setClosedCaptions(null)
      return frame
    }
  }
  const { numberOfChannels, sampleRate } = first
  return (at) => sampleOf(silenceOf(numberOfChannels, SILENCE_FRAMES), sampleRate, at)
}

/** `sample` through a remix matrix: each output channel the gain-weighted sum of the input's. */
const remixedOf = (remix: ReadonlyArray<ReadonlyArray<number>>, sample: AudioSample) => {
  const planes = planesOf(sample)
  const mixed = remix.map((row) => {
    if (row.length !== planes.length) throw new Error(`a remix row states ${row.length} gains for an input of ${planes.length} channels`)
    const out = new Float32Array(sample.numberOfFrames)
    row.forEach((gain, channel) => {
      const plane = planes[channel]!
      for (let at = 0; at < out.length; at++) out[at] = out[at]! + gain * plane[at]!
    })
    return out
  })
  return sampleOf(mixed, sample.sampleRate, sample.timestamp)
}

const audioRungOf = async (rendition: AudioRendition, first: Sample, onEncodedPacket: NonNullable<AudioSourceOptions["onEncodedPacket"]>) => {
  if (!(first instanceof AudioSample)) throw new Error("an audio rung starts on an audio sample")
  return (await audioSourceOf(rendition, { channels: first.numberOfChannels, sampleRate: first.sampleRate }, { onEncodedPacket })).encoder
}

const isTiled = ({ columns, rows, tileSeconds, width }: HlsImageStream) => [columns, rows, width].every((count) => Number.isInteger(count) && count > 0) && tileSeconds > 0

const tsSegmentsOf = ({ adMarkers, timedMetadataPid }: HlsOutput) => {
  const options: MpegTsOutputFormatOptions = { timestampOffset: 0 }
  if (adMarkers !== "none") options.scte35Pid = TS_SCTE35_PID
  if (timedMetadataPid !== NO_PASSTHROUGH) options.timedMetadataPid = timedMetadataPid
  return new MpegTsOutputFormat(options)
}

const formatOf = (output: MuxedOutput, privateStreams: Array<MpegTsPrivateStreamDeclaration>, segmentSeconds: number, opened: number, imageStream: HlsImageStreamSource | undefined) => {
  if (output.container === "mpegts" || output.container === "archive") return new MpegTsOutputFormat({ ...m2tsOptionsOf(output.container === "mpegts" ? output.m2ts : M2TS_DEFAULTS), timestampOffset: 0, scte35Pid: output.scte35Pid, privateStreams })
  if (output.container === "fmp4") return new Mp4OutputFormat({ fastStart: "fragmented" })
  const behind = new Map<number, Array<string>>()
  const options: HlsOutputFormatOptions = {
    segmentFormat: output.segmentFormat === "cmaf" ? new CmafOutputFormat() : tsSegmentsOf(output),
    mediaTimestampBase: opened,
    adMarkers: output.adMarkers,
    programDateTime: output.programDateTime === NO_PROGRAM_DATE_TIME ? null : new Date(output.programDateTime.now() - opened * 1000),
    targetDuration: segmentSeconds,
    live: true,
    maxLiveSegmentCount: output.playlistSegments,
    onSegmentPopped: (path, { playlist: { n } }) => {
      const kept = behind.get(n) ?? []
      behind.set(n, kept)
      kept.push(path)
      return kept.length > output.keepSegments - output.playlistSegments ? output.remove(kept.shift()!) : undefined
    }
  }
  if (imageStream !== undefined) options.imageStream = imageStream
  return new HlsOutputFormat(options)
}

/** @internal Every pixel of `sample`'s picture at or below `level` of its depth's full code value: luma for a YUV picture, each of red, green and blue for an RGB one. */
export const blackOf = async (sample: VideoSample, level: number) => {
  const { format, visibleRect: { height, width } } = sample
  if (format === null) return false
  const bytes = new Uint8Array(sample.allocationSize())
  const [plane] = await sample.copyTo(bytes)
  if (plane === undefined) return false
  const view = new DataView(bytes.buffer)
  const deep = /P1[02]$/.exec(format)
  const ceiling = Math.floor(level * (2 ** (deep === null ? 8 : Number(deep[0].slice(1))) - 1))
  const rgb = format.startsWith("RGB") || format.startsWith("BGR")
  for (let y = 0; y < height; y++) {
    const row = plane.offset + y * plane.stride
    for (let x = 0; x < width; x++) {
      if (rgb && Math.max(bytes[row + 4 * x]!, bytes[row + 4 * x + 1]!, bytes[row + 4 * x + 2]!) > ceiling) return false
      if (!rgb && (deep === null ? bytes[row + x]! : view.getUint16(row + 2 * x, true)) > ceiling) return false
    }
  }
  return true
}

/** @internal Every sample of every channel at or below `level` dBFS. */
export const quietOf = (sample: AudioSample, level: number) => {
  const ceiling = 10 ** (level / 20)
  return planesOf(sample).every((plane) => plane.every((value) => Math.abs(value) <= ceiling))
}

const DESCRIBED = {
  teletext: ({ teletext }) => teletextDescriptorOf(teletext === undefined ? [] : teletext),
  dvbSubtitles: ({ subtitles }) => subtitlingDescriptorOf(subtitles === undefined ? [] : subtitles)
} satisfies Record<Passed, (stream: MpegTsPrivateStream) => Uint8Array>

type CuePointParameters = { cue: string; id?: string; duration?: string }

interface Muxing {
  readonly output: Output
  readonly adds: Map<string, (packet: EncodedPacket) => Promise<void>>
  /** The tracks a key frame has opened: each of an output's video tracks opens on its own. */
  readonly keyed: Set<string>
  readonly close: () => void
  readonly pids: Record<Passed, number | undefined>
  readonly id3Pid: number | undefined
  readonly opened: number
  /** The text track's cues, `undefined` for an output that does not name it. */
  readonly text: ((cue: SpanCue) => Promise<void>) | undefined
  /** An archive's step closing its file and opening the next, when `packet` of `track` opens a new rollover. */
  readonly roll: (track: string, packet: EncodedPacket) => (() => Promise<void>) | undefined
  /** An HLS output's image stream: the tiles of the sheet filling, and the last tile taken, numbered from its opening. */
  readonly sheet: Sheet | undefined
  /** An RTMP output's target its `onCuePoint` markers are sent on. */
  readonly cuePoints: RtmpTarget | undefined
}

interface Sheet {
  readonly stream: HlsImageStream
  readonly source: HlsImageStreamSource
  readonly tiles: Array<VideoSample>
  taken: number
  scaling: Promise<void>
}

/** `add` stating the decoder config `configOf` gives with the first packet alone, as a muxer joining mid-stream needs it. */
const configuredOnce = <C>(add: (packet: EncodedPacket, meta: { readonly decoderConfig: C } | undefined) => Promise<void>, configOf: () => C | undefined) => {
  let first = true
  return (packet: EncodedPacket) => {
    const decoderConfig = first ? configOf() : undefined
    first = false
    return add(packet, decoderConfig === undefined ? undefined : { decoderConfig })
  }
}

/** An encoder's packet, timed from the rung's first frame, on the channel's timeline as the push writes it. */
const movedBy = (packet: EncodedPacket, seconds: number) => packet.clone({ timestamp: packet.timestamp + seconds, decodeTimestamp: packet.decodeTimestamp + seconds })

const outputsOf = ({ backlogBytes, clock, drainSeconds, languageOf, onOutputError, outputs, passingOf, reconnectSeconds, renditions, segmentSeconds, texting, tracks }: {
  readonly outputs: ReadonlyArray<MuxedOutput>
  readonly segmentSeconds: number
  readonly renditions: ReadonlyArray<LiveRendition>
  readonly tracks: ReadonlyArray<string>
  readonly backlogBytes: number
  readonly reconnectSeconds: number
  readonly drainSeconds: number
  readonly onOutputError: (output: string, error: Error) => void
  readonly passingOf: (kind: Passed) => MpegTsPrivateStream | undefined
  readonly clock: Clock
  readonly texting: boolean
  readonly languageOf: () => string
}) => {
  const renditionOf = (output: MuxedOutput, track: string) => {
    const rendition = renditions[tracks.indexOf(track)]
    if (rendition === undefined) throw new Error(`the output ${output.name} names ${track}, which is not one of the channel's tracks`)
    return rendition
  }
  const mediaOf = (output: MuxedOutput) => output.tracks.filter((track) => track !== TEXT_TRACK)
  for (const output of outputs) {
    if (output.tracks.includes(TEXT_TRACK) && output.container !== "hls") throw new Error(`the output ${output.name} names the text track, which only an HLS output carries`)
    if (output.tracks.includes(TEXT_TRACK) && !texting) throw new Error(`the output ${output.name} names the text track, which no input pushes`)
    const named = mediaOf(output).map((track) => renditionOf(output, track))
    if (output.container !== "hls" && named.filter(({ type }) => type === "video").length > 1) throw new Error(`the output ${output.name} muxes one video rung at most`)
    if (output.container === "archive" && Math.abs(output.rolloverSeconds / segmentSeconds - Math.round(output.rolloverSeconds / segmentSeconds)) > NEAR) throw new Error(`the output ${output.name} rolls over every ${output.rolloverSeconds} s, which is not a whole number of ${segmentSeconds} s segments`)
    if (output.container === "hls" && output.keepSegments < output.playlistSegments) throw new Error(`the output ${output.name} keeps fewer segments than its playlists list`)
    if (output.container === "hls" && output.adMarkers === "daterange" && output.programDateTime === NO_PROGRAM_DATE_TIME) throw new Error(`the output ${output.name} marks splices as date ranges, which need its program date times`)
    if (output.container === "hls" && output.imageStream !== NO_IMAGE_STREAM && !isTiled(output.imageStream)) throw new Error(`the output ${output.name} states an image stream whose columns, rows or width is not a positive whole number, or whose tileSeconds is not positive`)
    refuseUncarried(`the ${output.container} output ${output.name}`, formatOf(output, [], segmentSeconds, 0, undefined).getSupportedCodecs(), named.map(({ codec }) => codec))
  }
  const videoConfigs = new Map<string, VideoDecoderConfig>()
  const audioConfigs = new Map<string, AudioDecoderConfig>()
  const waiting = new Set<MuxedOutput>()
  let ahead: Array<HeardPes> = []
  const leading = renditions.some(({ type }) => type === "video") ? "video" : "audio"
  const links = outputLinksOf<MuxedOutput, Muxing>({
    backlogBytes,
    reconnectSeconds,
    drainSeconds,
    clock,
    onOutputError,
    reconnect: (output) => void waiting.add(output),
    cancel: ({ output }) => void output.cancel().catch(() => undefined)
  })
  const muxings = links.links
  const muxingOf = (output: MuxedOutput, opened: number): Muxing => {
    const pids: Muxing["pids"] = { teletext: undefined, dvbSubtitles: undefined }
    const declared: Array<MpegTsPrivateStreamDeclaration> = []
    if (output.container === "mpegts") {
      for (const [kind, pid] of [["teletext", output.teletextPid], ["dvbSubtitles", output.dvbSubtitlesPid]] as const) {
        const stream = pid === NO_PASSTHROUGH ? undefined : passingOf(kind)
        if (pid === NO_PASSTHROUGH || stream === undefined) continue
        pids[kind] = pid
        declared.push({ pid, streamType: stream.streamType, descriptors: [DESCRIBED[kind](stream)] })
      }
    }
    const id3Pid = (output.container === "mpegts" || output.container === "hls") && output.timedMetadataPid !== NO_PASSTHROUGH ? output.timedMetadataPid : undefined
    if (output.container === "mpegts" && id3Pid !== undefined) declared.push({ pid: id3Pid, streamType: METADATA_STREAM_TYPE, descriptors: [ID3_METADATA_DESCRIPTOR] })
    const fileOf = (target: Target | PathedTarget<Target>, source: HlsImageStreamSource | undefined) => fileMuxingOf(output, new Output({ format: formatOf(output, declared, segmentSeconds, opened, source), target }))
    if (output.container === "hls") {
      const sheet: Sheet | undefined = output.imageStream === NO_IMAGE_STREAM ? undefined : { stream: output.imageStream, source: new HlsImageStreamSource(), tiles: [], taken: -1, scaling: Promise.resolve() }
      const file = fileOf(new PathedTarget("master.m3u8", ({ path }) => output.targetOf(path)), sheet?.source)
      const close = () => {
        file.close()
        sheet?.tiles.splice(0).forEach((tile) => tile.close())
      }
      return { ...file, close, keyed: new Set(), pids, id3Pid, opened, roll: () => undefined, sheet, cuePoints: undefined }
    }
    if (output.container !== "archive") {
      const target = output.targetOf()
      const marked = output.container === "fmp4" && output.adMarkers === ON_CUE_POINT_SCTE35
      if (marked && !(target instanceof RtmpTarget)) throw new Error(`the output ${output.name} marks splices as RTMP onCuePoint, which only an RtmpTarget carries`)
      const cuePoints = marked && target instanceof RtmpTarget ? target : undefined
      return { ...fileOf(target, undefined), keyed: new Set(), pids, id3Pid, opened, roll: () => undefined, sheet: undefined, cuePoints }
    }
    const { rolloverSeconds } = output
    const slotOf = (at: number) => Math.floor((at + NEAR) / rolloverSeconds)
    let file = fileOf(output.targetOf(`${slotOf(opened)}.ts`), undefined)
    let slot = slotOf(opened)
    let fileSlot = slot
    const tracks = mediaOf(output)
    const video = tracks.find((track) => renditionOf(output, track).type === "video")
    const lead = video === undefined ? tracks[0] : video
    const ahead: Array<{ readonly track: string; readonly packet: EncodedPacket }> = []
    const into = (track: string, packet: EncodedPacket) => {
      if (track === lead || slotOf(packet.timestamp) <= fileSlot) return file.adds.get(track)!(packet)
      ahead.push({ track, packet })
      return Promise.resolve()
    }
    return {
      get output() {
        return file.output
      },
      adds: new Map(tracks.map((track) => [track, (packet: EncodedPacket) => into(track, packet)])),
      close: () => file.close(),
      text: undefined,
      keyed: new Set(),
      pids,
      id3Pid,
      opened,
      sheet: undefined,
      cuePoints: undefined,
      roll: (track, packet) => {
        if (track !== lead || packet.type !== "key" || slotOf(packet.timestamp) <= slot) return undefined
        slot = slotOf(packet.timestamp)
        const opens = slot
        return async () => {
          file.close()
          await file.output.finalize()
          file = fileOf(output.targetOf(`${opens}.ts`), undefined)
          fileSlot = opens
          await file.output.start()
          for (const held of ahead.splice(0)) await into(held.track, held.packet)
        }
      }
    }
  }
  const fileMuxingOf = (output: MuxedOutput, muxed: Output) => {
    const adds = new Map<string, (packet: EncodedPacket) => Promise<void>>()
    const sources: Array<EncodedVideoPacketSource | EncodedAudioPacketSource> = []
    for (const track of mediaOf(output)) {
      const rendition = renditionOf(output, track)
      if (rendition.type === "video") {
        const source = new EncodedVideoPacketSource(rendition.codec)
        muxed.addVideoTrack(source, rendition.afd === undefined ? {} : { activeFormatDescription: rendition.afd })
        sources.push(source)
        adds.set(track, configuredOnce((packet, meta) => source.add(packet, meta), () => videoConfigs.get(track)))
      } else {
        const source = new EncodedAudioPacketSource(rendition.codec)
        muxed.addAudioTrack(source, describedOf(rendition))
        sources.push(source)
        adds.set(track, configuredOnce((packet, meta) => source.add(packet, meta), () => audioConfigs.get(track)))
      }
    }
    const cues = output.tracks.includes(TEXT_TRACK) ? new SubtitleCueSource("webvtt") : undefined
    const language = languageOf()
    if (cues !== undefined) muxed.addSubtitleTrack(cues, language === "und" ? {} : { languageCode: language })
    let described = false
    const text = cues === undefined ? undefined : (cue: SpanCue) => {
      const config = described ? undefined : { config: { description: "WEBVTT" } }
      described = true
      return cues.add(cue, config)
    }
    const close = () => {
      sources.forEach((source) => source.close())
      cues?.close()
    }
    return { output: muxed, adds, close, text }
  }
  const passTo = (output: MuxedOutput, link: OutputLink<Muxing>, { data, kind, time }: HeardPes) => {
    const { connection: muxing } = link
    const pid = muxing.pids[kind]
    if (pid !== undefined && time >= muxing.opened) links.queue(output, link, async () => addPrivatePesPayload(muxing.output, { pid, time, data }))
  }
  const open = (output: MuxedOutput, packet: EncodedPacket) => {
    waiting.delete(output)
    const link = links.open(output, () => muxingOf(output, packet.timestamp))
    if (link === undefined) return
    links.queue(output, link, () => link.connection.output.start())
    for (const pes of ahead) passTo(output, link, pes)
  }
  const tap = (track: string, packet: EncodedPacket) => {
    if (packet.type === "key" && renditions[tracks.indexOf(track)]?.type === leading) ahead = ahead.filter(({ time }) => time >= packet.timestamp)
    for (const output of waiting) {
      const video = mediaOf(output).find((named) => renditionOf(output, named).type === "video")
      if (video === undefined ? output.tracks.includes(track) : track === video && packet.type === "key") open(output, packet)
    }
    for (const [output, link] of muxings) {
      const add = link.connection.adds.get(track)
      if (add === undefined || packet.timestamp < link.connection.opened) continue
      if (!link.connection.keyed.has(track) && packet.type !== "key") continue
      link.connection.keyed.add(track)
      const rolled = link.connection.roll(track, packet)
      if (rolled !== undefined) links.queue(output, link, rolled)
      const bytes = packet.data.byteLength
      if (links.admits(output, link, bytes)) links.queue(output, link, () => add(packet).finally(() => links.release(link, bytes)))
    }
  }
  outputs.forEach((output) => waiting.add(output))
  return {
    cue: (section: Uint8Array, time: number) => {
      const decoded = decodeCue(section)
      const marking = { outOfNetwork: decoded === null ? null : decoded.out, breakDuration: decoded === null || decoded.duration === null ? null : decoded.duration / TICKS_PER_SECOND }
      const parameters: CuePointParameters = { cue: base64Of(section) }
      if (decoded !== null && decoded.id !== null) parameters.id = `${decoded.id}`
      if (marking.breakDuration !== null) parameters.duration = `${marking.breakDuration}`
      for (const [output, link] of muxings) {
        const { cuePoints } = link.connection
        if (cuePoints !== undefined) links.queue(output, link, async () => cuePoints.sendCuePoint({ name: "scte35", type: "event", time, parameters }))
        if (output.container === "mpegts" || output.container === "archive") links.queue(output, link, async () => addScte35Section(link.connection.output, section))
        if (output.container === "hls" && output.adMarkers !== "none") links.queue(output, link, async () => addScte35Section(link.connection.output, section, marking))
      }
    },
    id3: (time: number, data: Uint8Array) => {
      for (const [output, link] of muxings) {
        const { id3Pid: pid, opened, output: muxed } = link.connection
        if (pid === undefined || time < opened) continue
        links.queue(output, link, async () => (output.container === "hls" ? addId3Metadata(muxed, { time, data }) : addPrivatePesPayload(muxed, { pid, time, data })))
      }
    },
    text: (cues: ReadonlyArray<SpanCue>) => {
      for (const [output, link] of muxings) {
        const { opened, text } = link.connection
        if (text === undefined) continue
        for (const cue of cues) if (cue.timestamp >= opened - NEAR) links.queue(output, link, () => text(cue))
      }
    },
    picture: (sample: VideoSample, time: number) => {
      for (const [output, link] of muxings) {
        const { opened, sheet } = link.connection
        if (sheet === undefined) continue
        const { columns, quality, rows, tileSeconds, width } = sheet.stream
        const n = Math.ceil((time - opened - NEAR) / tileSeconds)
        if (n <= sheet.taken || n * tileSeconds >= time - opened + sample.duration - NEAR) continue
        const repeats = n - sheet.taken
        sheet.taken = n
        const frame = sample.clone()
        const tileResolution = { width, height: 2 * Math.round((width * sample.displayHeight) / sample.displayWidth / 2) }
        sheet.scaling = sheet.scaling.then(async () => {
          using held = frame
          for (let tile = 0; tile < repeats; tile++) {
            sheet.tiles.push(await scaledOf(held, tileResolution.width, tileResolution.height))
            if (sheet.tiles.length < columns * rows) continue
            const tiles = sheet.tiles.splice(0)
            links.queue(output, link, async () => sheet.source.add(await sheetOf(tiles, tileResolution, { columns, rows }, quality), { layout: { columns, rows }, tileResolution, tileDuration: tileSeconds }))
          }
        }).catch((error: Error) => onOutputError(output.name, error))
      }
    },
    pes: (pes: HeardPes) => {
      ahead.push(pes)
      for (const [output, link] of muxings) passTo(output, link, pes)
    },
    video: (track: string, packet: EncodedPacket, config: VideoDecoderConfig | undefined) => {
      if (config !== undefined) videoConfigs.set(track, config)
      tap(track, packet)
    },
    audio: (track: string, packet: EncodedPacket, config: AudioDecoderConfig | undefined) => {
      if (config !== undefined) audioConfigs.set(track, config)
      tap(track, packet)
    },
    finish: () => {
      waiting.clear()
      return links.finish((muxing) => {
        muxing.close()
        return muxing.output.finalize()
      })
    },
    cancel: () => {
      waiting.clear()
      links.cancel()
    }
  }
}
