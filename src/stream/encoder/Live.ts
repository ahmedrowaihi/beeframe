import { concat } from "beeframe/base/Bytes"
import { type CueSegmentation, decodeCue, encodeCue, ptsAdjustmentShifted, SCTE35_SCHEMES, SEGMENTATION_TYPES, ticks, withPtsAdjustment } from "beeframe/scte35"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { mqcsEntryOf } from "beeframe/cmcd/Cmsd"
import { emsgOf, type InbandEvent, LAST_SEGMENT_BRAND } from "beeframe/scte35/Emsg"
import { type Clock, MONOTONIC_CLOCK, slept, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { teletextPageOf } from "beeframe/ts"
import {
  AudioSample,
  AudioSampleSink,
  BufferTarget,
  chunksOf,
  type ClosedCaptionBytePair,
  CmafOutputFormat,
  type EncodedPacket,
  EncodedVideoPacketSource,
  getInitSegmentTimescales,
  getSegmentPresentationTime,
  HlsInputFormat,
  HlsOutputFormat,
  ID3_EMSG_SCHEME,
  Input,
  insertBoxesBeforeMoof,
  iterateIsobmffBoxes,
  Mp4OutputFormat,
  NullTarget,
  Output,
  PathedTarget,
  ReadableStreamSource,
  VideoSample,
  VideoSampleSink
} from "mediabunny"
import { CODECS, codingOf, type HardwareAcceleration, refuseRung } from "./Coding.ts"
import { bytesOf } from "./Conversions.ts"
import { BLACK_LEVEL, BLACK_SECONDS, blackOf, NEVER, quietOf, SILENCE_LEVEL, SILENCE_SECONDS } from "./Detect.ts"
import { audioMetadataOf, audioSourceOf, type AudioSourceOptions, audioTrackOf, externalInputsOf, refuseRemix, remixerOf, sampleOf, silenceOf } from "./Audio.ts"
import { type AudioRendition, type AudioTrackSelection, type BurnIn, EMBEDDED_TIMECODE, type ImageOverlay, type VideoRung } from "./Encode.ts"
import { LOSS_SECONDS, OUTPUT_BACKLOG_BYTES, OUTPUT_DRAIN_SECONDS, OUTPUT_RECONNECT_SECONDS } from "beeframe/relay/Relay"
import { LiveNormaliser } from "./Normalise.ts"
import { ERASED_PAIRS, popOnPairsOf } from "./Cea608.ts"
import { CC_COUNT_MAX } from "./CcData.ts"
import type { DvbBurnIn } from "./DvbSubtitles.ts"
import { type DecoderConfig, looksOf, videoRungOf } from "./Picture.ts"
import type { RungStatMux } from "./Multiplex.ts"
import { type St2110Pictures, st2110PicturesOf } from "./St2110.ts"
import { composedOf, type Multiview, refuseMultiview } from "./Multiview.ts"
import { isEmbedded, type LiveTextFormat, liveTextOf, TEXT_TRACK, WEBVTT_TEXT } from "./LiveText.ts"
import { microsecondOf, millisecondOf, NEAR } from "./LiveTiming.ts"
import { type InputScan, type LiveInput, listenerOf, NO_TEXT_TRACK, pacerOf, TS_SCAN_BYTES, EMSG_BYTES } from "./LiveInputs.ts"
import { type FrameCapture, type LiveOutput, outputsOf, sent, urlUnder } from "./LiveOutputs.ts"
import { breakSecondsOf, type Span, spansAfter } from "./Splices.ts"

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

/** A black picture: the slate of a channel with none of its own, fitted to every rung. */
export const BLACK = new VideoSample(new Uint8Array(16 * 16 * 4), { format: "RGBX", codedWidth: 16, codedHeight: 16, timestamp: 0, duration: 0 })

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

/** A channel that is scheduled nothing. */
export const noActions: ActionsOf = () => []

/** A fixed schedule as an `ActionsOf`: each action applied where the first segment at or after its `at` opens. */
export const scheduled = (schedule: ReadonlyArray<{ readonly at: number; readonly action: ScheduledAction }>): ActionsOf => (after, until) =>
  schedule.filter(({ at }) => at > after && at <= until).map(({ action }) => action)

/** MediaLive's primary input preference: back to an input earlier in `inputs` than the one on air once it is clear. */
export const PRIMARY_INPUT_PREFERRED = "primary"

/** MediaLive's equal input preference: the input on air stays on while it is healthy, and becomes the preferred one. */
export const EQUAL_INPUT_PREFERENCE = "equal"

/** Seconds an input must go without loss, black or silence before the channel returns to it from a later one. */
export const ERROR_CLEAR_SECONDS = 1

/** Seconds an HLS input is played out behind the first picture it delivers: two 6-second segments, so a playlist reloaded once a target duration never runs dry. */
export const HLS_BUFFER_SECONDS = 12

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
export const NETWORK_START = SEGMENTATION_TYPES.network.start

/** SCTE 35's segmentation_type_id for Network End, which opens a network blackout. */
export const NETWORK_END = SEGMENTATION_TYPES.network.end

/** MediaLive's input end action `NONE`: an input that ends is lost, and the channel fails over as on any loss. */
export const NO_END_ACTION = "none"

/** MediaLive's input end action `SWITCH_AND_LOOP_INPUTS`: the input on air that ends goes to a held `follow` switch's input, else opens again from its start at once and plays on. */
export const SWITCH_AND_LOOP_INPUTS = "switch-and-loop"

/** MediaLive's input loss behaviour `RepeatFrameMsec` default: seconds the last picture is repeated before the slate. */
export const REPEAT_FRAME_SECONDS = 1

/** No repeated picture: the slate at once on a loss. */
export const NO_REPEAT_FRAME = 0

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
  /** What losses, failovers, drains, reconnects and the slate's pace are timed by: `MONOTONIC_CLOCK`. */
  readonly clock: Clock
  /** What an unlocked channel's segment names and event ids are dated by as it begins: `SYSTEM_CLOCK`. */
  readonly wall: Clock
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
  clock: MONOTONIC_CLOCK,
  wall: SYSTEM_CLOCK
} as const satisfies Partial<LiveEncodeOptions>

const LAST_SEGMENT = new TextEncoder().encode(LAST_SEGMENT_BRAND)

/** Frames of silence per sample while no input is live: an AAC frame's worth. */
const SILENCE_FRAMES = 1024

/** An ID3 `emsg`'s duration when its tag states none: `0xFFFFFFFF`, AOM's Carriage of ID3 Timed Metadata in CMAF. */
const UNTIMED = 0xffffffff / TICKS_PER_SECOND

const WATCH_MS = 100

/** A CEA-608 field-1 null pair, both bytes padding with their parity bit: what declares a track's captions before any arrive. */
const NULL_PAIR: ClosedCaptionBytePair = { type: 0, byte0: 0x80, byte1: 0x80 }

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
  /** The ISO 639-2 language of the track it read as it started, which its audio rungs state unless they state their own. */
  language: string | undefined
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
  blackoutOf: ((at: number) => Sample) | undefined
}

interface Switch {
  readonly at: number
  readonly feed: Feed | undefined
  readonly offset: number | undefined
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
interface Feed extends InputScan {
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
  captioned: boolean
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
 * milliseconds `wall` states as the call begins, or `<n>.cmfv` under `PIPELINE_LOCKING`), which `beeframe/ingest`'s receiver takes.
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
  const session = options.wall.now()
  const began = clock.now()
  const stopped = Promise.withResolvers<void>()
  const opening = new AbortController()
  const aborted = new Promise<undefined>((resolve) => opening.signal.addEventListener("abort", () => resolve(undefined), { once: true }))
  let stopping = false
  for (const rendition of options.renditions) {
    if (rendition.type === "audio") {
      refuseRemix(rendition)
      continue
    }
    refuseRung(rendition, options.hardwareAcceleration)
    if (rendition.timecode === EMBEDDED_TIMECODE) throw new Error("a live channel has no first input to take its timecode from: state a timecode or ZERO_BASED_TIMECODE")
    if (codingOf(rendition).average !== undefined) throw new Error("a live channel cannot encode a rung again to its average: a QVBR rung's maxAverageBitrate is null")
    if (rendition.multiview !== undefined) refuseMultiview(rendition.multiview, inputs.map(({ name }) => name))
  }
  const multiviewing = options.renditions.some((rendition) => rendition.type === "video" && rendition.multiview !== undefined)
  for (const { teletextPage, textTrackPage } of inputs) for (const page of [teletextPage, textTrackPage]) if (page !== null && !isEmbedded(page)) teletextPageOf(page)
  const texting = inputs.some(({ textTrackPage }) => textTrackPage !== NO_TEXT_TRACK)
  if (texting && options.renditions.every(({ type }) => type !== "video")) throw new Error("a text track is timed on the video's segments: a channel pushing one encodes a video rendition")
  const burning = options.renditions.some((rendition) => rendition.type === "video" && rendition.burnInCaptions !== undefined)
  if (burning && !texting) throw new Error("burnInCaptions burns the text track's captions in: a channel burning them names a textTrackPage on an input")
  const tracks = tracksOf(options.renditions)
  const textCarrier = tracks[options.renditions.findIndex(({ type }) => type === "video")]
  const placed = options.renditions.map((rendition, at) => ({ rendition, track: tracks[at]!, selection: rendition.type === "audio" ? rendition.audioTrack : undefined }))
  const laneOf = (kind: Lane["kind"], renditions: typeof placed): Lane => ({
    kind,
    selection: renditions[0]!.selection,
    renditions,
    language: undefined,
    switches: [],
    normaliser: undefined,
    rungs: [],
    frame: 0,
    next: 0,
    last: -Infinity,
    chain: Promise.resolve(),
    fillerOf: undefined,
    blankOf: undefined,
    blackoutOf: undefined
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
  let blanks: ReadonlyArray<Span> = []
  let blackouts: ReadonlyArray<Span> = []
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
  let images: Array<{ readonly layer: number; readonly overlay: ImageOverlay }> = []
  const drawn: Array<{ readonly fixed: ReadonlyArray<ImageOverlay>; readonly overlays: Array<ImageOverlay> }> = []
  await using looks = looksOf()
  await using layouts = new AsyncDisposableStack()
  using externals = externalInputsOf()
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
    const headers = quality === undefined ? {} : { "CMSD-Static": mqcsEntryOf(quality) }
    await sent(push, new Request(urlUnder(receiver, [channel, track, file].map(encodeURIComponent).join("/")), { method: "PUT", body: bytes, headers })).catch(fail)
  }
  const signalled = (reach: { reached: number }, bytes: Uint8Array, init: Uint8Array, timescale: number) => {
    reach.reached = getSegmentPresentationTime(bytes, init) / timescale
    const end = reach.reached + secondsIn(bytes, init, timescale)
    const carried = events.filter(({ presentation }) => presentation > reach.reached - NEAR && presentation < end - NEAR)
    events = events.filter(({ presentation }) => lanes.some((lane) => lane.rungs.some((rung) => rung.reach.reached - NEAR < presentation)))
    return carried.length === 0 ? bytes : insertBoxesBeforeMoof(bytes, carried.map((event) => emsgOf(event, TICKS_PER_SECOND)))
  }
  const text = liveTextOf<Feed>({ format: options.textFormat, texting, burning, segmentSeconds, put: (file, bytes) => put(TEXT_TRACK, file, bytes), carry: (cue) => outputs.carry({ type: "text", cue }) })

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
          outputs.carry({ type: "segment", track, kind: rendition.type, init, segment: bytes, seconds: secondsIn(bytes, init, timescale) })
          if (track === textCarrier) await text.push(name, start, secondsIn(bytes, init, timescale), mediaTimestampBase)
        }
      }),
      target: new PathedTarget("index.m3u8", () => new BufferTarget())
    })
    if (rendition.type === "audio") {
      const source = await audioRungOf(rendition, first, (packet, meta) => outputs.carry({ type: "audio", track, packet: movedBy(packet, mediaTimestampBase), config: meta?.decoderConfig }))
      pushed.addAudioTrack(source, audioMetadataOf(rendition, language))
      await pushed.start()
      const remixer = rendition.remix === undefined ? undefined : remixerOf(rendition.remix)
      return {
        audio: remixer === undefined ? (sample) => source.add(sample) : async (sample) => {
          using mixed = await remixer.remixed(sample)
          await source.add(mixed)
        },
        reach,
        muxed: () => Promise.resolve(),
        finish: async () => {
          source.close()
          await pushed.finalize()
        },
        cancel: () => void pushed.cancel(),
        close: () => remixer?.close()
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
    const { statMux } = rendition
    const rung = await videoRungOf(rendition.burnInCaptions === undefined ? { ...rendition, overlays } : { ...rendition, overlays, burnIn: { ...rendition.burnInCaptions, captions: text.burned } }, { ...pictured, colorSpace: first.colorSpace, config, frameRate: 1 / first.duration }, {
      keyFrameInterval: segmentSeconds,
      hardwareAcceleration: options.hardwareAcceleration,
      threading: "free",
      pass: undefined,
      onEncodedPacket: (packet, meta) => {
        statMux?.mux.report(statMux.program, packet.byteLength, packet.timestamp)
        muxed = muxed.then(() => packets.add(packet, meta?.decoderConfig === undefined ? {} : { decoderConfig: meta.decoderConfig })).catch(fail)
        outputs.carry({ type: "video", track, packet: movedBy(packet, mediaTimestampBase), config: meta?.decoderConfig })
      }
    }, { base: mediaTimestampBase, dvb: font === undefined ? undefined : { font, at: (time) => subtitlesOn(time - mediaTimestampBase) }, keyFrameAt: (time) => cuts.includes(time) })
    const shown = statMux === undefined ? rung : { ...rung, add: (picture: VideoSample) => rung.source.add(picture, statMuxedOf(statMux, cuts.includes(picture.timestamp))) }
    pushed.addVideoTrack(packets, CODECS[rendition.codec].captions === "sei" ? { ...rung.metadata, closedCaptions: { channels: ["CC1"], announceInManifest: false } } : rung.metadata)
    encoder.addVideoTrack(rung.source, rung.metadata)
    await (multiview === undefined ? looks : viewOf(multiview).looks).join(rendition, shown)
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
    lane.language = feed.languages.get(lane)
    const { language } = lane
    lane.rungs = await Promise.all(lane.renditions.map(({ rendition, track }) => rungOf(rendition, track, first, mediaTimestampBase, opensAt, feed.config, language === undefined ? "und" : language)))
    lane.fillerOf = fillerOf(slate, first)
    lane.blankOf = availBlanking === NO_AVAIL_BLANKING ? undefined : fillerOf(availBlanking, first)
    lane.blackoutOf = blackout === NO_BLACKOUT ? undefined : fillerOf(blackout, first)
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
  const cue = (at: number, presentation: number, message: Uint8Array) => {
    if (cutAtSplices) cuts.push(at)
    const decoded = decodeCue(message)
    const time = presentation - base!
    const out = decoded === null ? null : decoded.out
    const seconds = decoded === null ? null : breakSecondsOf(decoded)
    blanks = spansAfter(blanks, out, seconds, time)
    const types = decoded === null ? [] : decoded.segmentations.map(({ typeId }) => typeId)
    if (types.includes(NETWORK_START)) blackouts = spansAfter(blackouts, false, null, time)
    if (types.includes(NETWORK_END)) blackouts = spansAfter(blackouts, true, null, time)
    signal(SCTE35_SCHEMES.inband, presentation, seconds === null ? 0 : seconds, message)
    outputs.carry({ type: "cue", section: message, time: presentation, out, id: decoded === null ? null : decoded.id, seconds })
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
        return cue(presented - shift, presented, encodeCue(segmentation === undefined ? spliced : { ...spliced, segmentation }))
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
        return outputs.carry({ type: "id3", time: presented, data: action.id3 })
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
    if (lane.blackoutOf !== undefined && within(blackouts, at)) return lane.blackoutOf
    return lane.blankOf !== undefined && within(blanks, at) ? lane.blankOf : undefined
  }
  const showLayout = async ({ looks: shown, multiview }: { readonly multiview: Multiview; readonly looks: ReturnType<typeof looksOf> }, played: VideoSample) => {
    using composed = await composedOf(multiview, pictureOf, played)
    composed.setClosedCaptions(played.closedCaptions)
    await shown.show(composed, composed.colorSpace)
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
        if (base !== undefined) outputs.carry({ type: "picture", sample: played, time: at + base })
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
      cue(at, time + shift + outputBase, withPtsAdjustment(section, ptsAdjustmentShifted(ptsAdjustment, shift + outputBase)))
    }
    const { pes } = feed
    feed.pes = pes.filter(({ time }) => time + shift > at + NEAR)
    for (const { data, kind, time } of pes) if (time + shift > leader.last - NEAR && time + shift <= at + NEAR) outputs.carry({ type: "pes", pes: { kind, time: time + shift + outputBase, data } })
    const { id3 } = feed
    feed.id3 = id3.filter(({ time }) => time + shift > at + NEAR)
    for (const { data, time } of id3) {
      if (time + shift <= leader.last - NEAR || time + shift > at + NEAR) continue
      signal(ID3_EMSG_SCHEME, time + shift + outputBase, UNTIMED, data)
      outputs.carry({ type: "id3", time: time + shift + outputBase, data })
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
    if (sample instanceof VideoSample) text.record(at, sample.duration, feed, shift)
    if (base !== undefined) text.burn(at + base)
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
    if (endFeed(feed)) await Promise.race([feed.read, slept(clock, drainSeconds * 1000, opening.signal)])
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
    if (textTrackPage !== NO_TEXT_TRACK && isEmbedded(textTrackPage) && sample instanceof VideoSample && sample.closedCaptions !== null) feed.texts = text.embeddedTextsOf(feed, sample.timestamp, sample.closedCaptions, textTrackPage)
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
    endFeed(feed)
    if (input === from) void queue(leader, async () => airFrom(leader.next, input))
  }
  const samplesOf = async (input: number, source: Input | St2110Pictures, lane: Lane) => {
    if (!(source instanceof Input)) return lane.kind === "video" ? source.samples() : undefined
    const selection = lane.selection === undefined ? inputs[input]!.audioTrack : lane.selection
    const track = lane.kind === "video" ? await source.getPrimaryVideoTrack() : await audioTrackOf(source, selection, externals)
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
        const unheard = source instanceof Input ? listenerOf(inputs[input]!, source, () => feeds[input]!, { passes: outputs.passes, tsScanBytes, emsgBytes, onLanguage: text.heard, onError: (error) => onInputError(inputs[input]!.name, error) }) : () => undefined
        opened.read = stopping ? undefined : Promise.all(lanes.map(async (lane) => {
          const samples = await samplesOf(input, source, lane)
          if (samples === undefined) return
          const { clip } = inputs[input]!
          const pace = lane === leader && source instanceof Input && (await source.getFormat()) instanceof HlsInputFormat ? pacerOf(clock, hlsBufferSeconds, lossSeconds, opening.signal) : undefined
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
            await pace?.(sample.timestamp)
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

  const languageOf = (track: string) => {
    if (track === TEXT_TRACK) return text.languageOf()
    const lane = lanes.find(({ renditions }) => renditions.some((placed) => placed.track === track))!
    const language = lane.language === undefined ? feeds[from]?.languages.get(lane) : lane.language
    return language === undefined ? "und" : language
  }
  const outputs = outputsOf(options.outputs, options.frameCaptures, {
    renditions: options.renditions,
    tracks,
    segmentSeconds,
    texting,
    passingOf: (kind) => order.map((input) => feeds[input]!.passing[kind]).find((stream) => stream !== undefined),
    languageOf,
    backlogBytes: options.outputBacklogBytes,
    reconnectSeconds: options.outputReconnectSeconds,
    drainSeconds: options.outputDrainSeconds,
    onOutputError: options.onOutputError,
    clock,
    signal: opening.signal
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
    if (failures.length === 0) await outputs.finish()
  } finally {
    outputs.cancel()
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

const secondsIn = (segment: Uint8Array, init: Uint8Array, timescale: number) =>
  chunksOf(segment, init).reduce((total, { duration }) => {
    if (duration === null) throw new Error("the segmented writer wrote a fragment stating no duration")
    return total + duration
  }, 0) / timescale

const heldAt = (samples: Array<AudioSample>, offset: number, at: number, half: number): AudioSample | "silence" | "unheard" => {
  while (samples.length > 0 && samples[0]!.timestamp + offset < at - half) samples.shift()!.close()
  const [head] = samples
  if (head === undefined) return "unheard"
  return head.timestamp + offset <= at + half ? samples.shift()! : "silence"
}

const within = (spans: ReadonlyArray<{ readonly start: number; readonly end: number }>, at: number) => spans.some(({ end, start }) => at >= start - NEAR && at < end - NEAR)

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

const audioRungOf = async (rendition: AudioRendition, first: Sample, onEncodedPacket: NonNullable<AudioSourceOptions["onEncodedPacket"]>) => {
  if (!(first instanceof AudioSample)) throw new Error("an audio rung starts on an audio sample")
  return (await audioSourceOf(rendition, { channels: first.numberOfChannels, sampleRate: first.sampleRate }, { onEncodedPacket })).encoder
}

const movedBy = (packet: EncodedPacket, seconds: number) => packet.clone({ timestamp: packet.timestamp + seconds, decodeTimestamp: packet.decodeTimestamp + seconds })

const statMuxedOf = (statMux: RungStatMux, keyFrame: boolean) => {
  const muxed = statMux.mux.encodeOptions(statMux.program)
  return keyFrame ? { ...muxed, keyFrame } : muxed
}

const endFeed = ({ opened }: Pick<Feed, "opened">) => {
  if (!(opened instanceof Input && opened.source instanceof ReadableStreamSource)) return false
  opened.source.end()
  return true
}
