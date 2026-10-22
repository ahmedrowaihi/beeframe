import { sum } from "beeframe/base/Numbers"
import { Bounded } from "beeframe/base/Bounded"
import { base64Of, sameBytes } from "beeframe/base/Bytes"
import { parseJson } from "beeframe/base/Json"
import { decode, int, type Schema, strippedStruct } from "beeframe/schema/Schema"
import { attempt, type Clock, forEach, type Gen, NEVER, promised, type Semaphore, semaphore, SYSTEM_CLOCK, tryWait, uninterruptible } from "beeframe/gen/Gen"
import { type Expect, type Held, type Store, textIn } from "beeframe/store/Store"
import {
  chunksOf,
  getInitSegmentTimescales,
  getSegmentCompositionOffset,
  getSegmentDecodeTime,
  getSegmentPresentationTime,
  type HlsMediaPlaylistAst,
  type Input,
  type InputVideoTrack,
  isInitializationSegment,
  MalformedInputError,
  parseHevcVpsExtension,
  parseHvccConfigRecord,
  parseVexuBox
} from "mediabunny"
import { isMpegTs, SYNC } from "beeframe/ts"
import { recordFactsOf } from "beeframe/ts/Elementary"
import { boxAt, childrenOf, eventsIn, trackedEventsIn } from "beeframe/scte35/Emsg"
import { continues, endsTrack, splitter, trackIdOf } from "./Objects.ts"
import { cuesOf, hlsObjectOf, id3TagsOf, id3TrackOf, listedPathOf, mediaPlaylistOf, renditionOf, withCues } from "./Hls.ts"
import { readInput, remuxed, type RemuxedTrack } from "./Remux.ts"
import { BadIngestPath, IngestFailed, MalformedPush, ObjectNotFound, ObjectTooLarge, PartialSegmentRewritten, SegmentBeforeInit, UnsupportedMedia } from "./Errors.ts"
import { type LiveSource, liveWindowOf } from "./Live.ts"
import { type IngestPath, keyOf, pathOf } from "./Path.ts"
import {
  appended,
  ChannelWindow,
  closedBeyond,
  driftOf,
  emptyTrack,
  emptyWindow,
  EVENT_MESSAGE_BYTES,
  EVENTS_PER_SEGMENT,
  FAILOVER_SEGMENTS,
  type IngestEvent,
  type IngestTrack,
  higherQuality,
  isAhead,
  type PipelineChoice,
  sameSlotIn,
  stoppedServing,
  trackIn,
  trackOf,
  folded,
  type WindowChange,
  WindowRecord,
  GAP_RATIO,
  JUMP_SECONDS,
  nextIdentityOf,
  placementOf,
  type Retention,
  TRACK_BEHIND_BY
} from "./Window.ts"
import { codecsOf, mediaTypeOf, TTML_CODECS, UNKNOWN_MEDIA_TYPE } from "beeframe/http/MediaType"
import { messageOf } from "beeframe/base/Result"

/** Well under any target duration, so a player reloading its playlist never sees an edge this moved. */
export const WINDOW_REFRESH_SECONDS = 0.5

/** Roughly a push a second for a minute: short enough that a cold reader folds little, long enough that compaction is rare. */
export const COMPACT_EVERY = 50

/** Generous for one CMAF object; a track sent down one request is split into objects, each held to it. */
export const OBJECT_BYTES = 268_435_456

/** The channel a push lands on, and which of that channel's publishers pushed it. */
export interface Publisher {
  readonly channel: string
  /** Any name unique among the channel's publishers; `""` for a channel one publisher pushes. */
  readonly pipeline: string
  /**
   * The publisher's HLS playlists are served as it pushed them (DASH-IF Interface-2), rather than read, with the
   * segments they list, into the window and re-packaged as MediaPackage takes an HLS input.
   */
  readonly servesPlaylists: boolean
}

/**
 * The deployment's rule for which channel a pushed channel name publishes. Names that land on one channel
 * are its redundant pipelines, such as a MediaLive `STANDARD` channel's two destinations pushing the same
 * epoch-locked media: the channel serves one of them and fails over to another. `ownChannel` is one rule.
 */
export type PublisherRule = (pushed: string) => Publisher

/** Every pushed channel name is a channel of its own with one publisher, its HLS pushes re-packaged. */
export const ownChannel: PublisherRule = (pushed) => ({ channel: pushed, pipeline: "", servesPlaylists: false })

/** Every pushed channel name is a channel of its own with one publisher, whose HLS playlists are served as pushed. */
export const servedAsPushed: PublisherRule = (pushed) => ({ channel: pushed, pipeline: "", servesPlaylists: true })

/** What a receiver keeps and how hard it tries; `INGEST_DEFAULTS` is a value for each. */
export interface IngestOptions {
  readonly publisherOf: PublisherRule
  /**
   * How many of its own segment durations a channel's serving pipeline may deliver nothing for before another
   * pipeline's next segment is served; the channel then stays on that pipeline until it stops in turn.
   */
  readonly failoverSegments: number
  /**
   * Which pipeline's copy of one segment the channel serves where two pushed the same media, from the quality score
   * each publisher stated: MediaPackage's MQCS input selection is `higherQuality`.
   */
  readonly pipelineChoice: PipelineChoice
  /** Bytes one pushed object may come to, in a request of its own or cut from a track's body; past it the push is refused with `413`. */
  readonly objectBytes: number
  /** How far back a channel's window reaches per track, which is how far a startover request may reach. */
  readonly windowSeconds: number
  /** Bytes that window may come to per track: a publisher chooses the bitrate, so seconds alone leave its cost unbounded. */
  readonly windowBytes: number
  /**
   * How late a push may land, as a multiple of the cadence before it, before a discontinuity is
   * announced. A publisher with jittery output wants a wider ratio and nothing in the receiver can
   * know it.
   */
  readonly gapRatio: number
  /**
   * Seconds past where a track's newest segment ends that the next may start and still continue its
   * timeline; further, or at or before the newest, the publisher is on a new timeline and the channel
   * opens a Period for it.
   */
  readonly jumpSeconds: number
  /** How often a push re-applies itself after losing a race, before the publisher is told it could not land; `docs/production-origin.md` has what each setting measured. */
  readonly windowAttempts: number
  /** How stale an ordinary read of a channel's window may be; a blocking reload folds the log through and is never behind. */
  readonly windowRefreshSeconds: number
  /** Pushes a channel's log takes before it is folded into a snapshot and they go, which is the depth of a cold read. */
  readonly compactEvery: number
  /**
   * How many channels' and tracks' bookkeeping one process keeps: its per-channel lock, the init bytes
   * it reads once per init, and which tracks it has already probed. A channel that ended may restart,
   * so this is bounded by count; past it the least recently touched is let go, which costs a re-read or
   * a lost race and never a wrong response.
   */
  readonly tracked: number
  /** Pushes a channel may take without a track before a reader stops offering that track; `Infinity` never withdraws one. */
  readonly trackBehindBy: number
  /** What every push, failover and refresh is timed by. */
  readonly clock: Clock
}

export const INGEST_DEFAULTS: IngestOptions = {
  publisherOf: ownChannel,
  failoverSegments: FAILOVER_SEGMENTS,
  pipelineChoice: higherQuality,
  objectBytes: OBJECT_BYTES,
  windowSeconds: 20,
  windowBytes: 268_435_456,
  gapRatio: GAP_RATIO,
  jumpSeconds: JUMP_SECONDS,
  windowAttempts: 20,
  windowRefreshSeconds: WINDOW_REFRESH_SECONDS,
  compactEvery: COMPACT_EVERY,
  tracked: 256,
  trackBehindBy: TRACK_BEHIND_BY,
  clock: SYSTEM_CLOCK
}

/** A window folded up to the push it names, so a reader knows which records are still to apply. */
const Snapshot = strippedStruct({ at: int, window: ChannelWindow })

const decodedText = <S extends Schema<any, any>>(text: string, schema: S) => {
  const json = parseJson(text)
  return json.ok ? decode(schema, json.value) : json
}

/** Records read at once while folding a log; a cold read is the only place more than a couple are outstanding. */
const READ_AT_ONCE = 8

/**
 * What a push decided: the change its record carries, and the object keys the window no longer names.
 */
interface Revision {
  readonly change: WindowChange
  readonly dropped: ReadonlyArray<string>
}

const nothingDropped = (change: WindowChange): Revision => ({ change, dropped: [] })

type Probed = Pick<IngestTrack, "kind" | "codecs" | "width" | "height" | "language" | "channels" | "sampleRate" | "colour" | "dolbyVision" | "views" | "projection" | "interlaced">

/** What a track's identity is: an init stating other values of any of these, or another timescale, opens the next. A language alone does not. */
const PROBED_FIELDS = ["kind", "codecs", "width", "height", "channels", "sampleRate", "colour", "dolbyVision", "views", "projection", "interlaced"] as const

const UNPLAYABLE: Probed = {
  kind: "other",
  codecs: null,
  width: null,
  height: null,
  language: null,
  channels: null,
  sampleRate: null,
  colour: null,
  dolbyVision: null,
  views: null,
  projection: null,
  interlaced: false
}

/**
 * A video track's picture as its init states it; its views where its `hvcC`'s VPS declares layers that are views and
 * an `lhvC` carries the layers above the base, its projection where its `vexu` states one, and its scan as its SPS states it.
 */
const pictureOf = async (video: InputVideoTrack) => {
  const { matrix, primaries, transfer } = await video.getColorSpace()
  const config = await video.getDecoderConfig()
  const codec = await video.getCodec()
  const vps = config?.multiview !== undefined && config.description instanceof Uint8Array
    ? parseHvccConfigRecord(config.description)?.find(({ nalUnitType }) => nalUnitType === 32)?.nalUnits[0]
    : undefined
  const layers = vps === undefined ? null : parseHevcVpsExtension(vps)
  const views = layers?.isMultiview ? layers.numViews : null
  const viewExtension = views === null ? undefined : config?.multiview?.viewExtension
  return {
    colour: matrix && primaries && transfer ? { matrix, primaries, transfer } : null,
    dolbyVision: config?.dolbyVision ?? null,
    views,
    projection: viewExtension === undefined ? null : parseVexuBox(viewExtension)?.projection ?? null,
    interlaced: (codec === "avc" || codec === "hevc") && config?.description instanceof Uint8Array && recordFactsOf(codec, config.description)?.scan === "interlaced"
  }
}

const languageOf = (code: string) => (code === "und" ? null : code)

const latin1 = (bytes: Uint8Array) => String.fromCharCode(...bytes)

/**
 * The `codecs` of a `stpp` track (ISO/IEC 14496-30 7.2): IMSC1 Text where the init states CMAF's `im1t` brand
 * (ISO/IEC 23000-19 A.4), EBU-TT-D where its XMLSubtitleSampleEntry's `namespace` or `schema_location` lists an EBU-TT
 * one (`urn:ebu:tt:`), plain `stpp` otherwise.
 */
const stppCodecsOf = (init: Uint8Array) => {
  if (childrenOf(init, "ftyp").some((ftyp) => /^(?:.{4})*im1t/s.test(latin1(ftyp.subarray(8))))) return TTML_CODECS.imsc1
  const [entry] = childrenOf(init, "moov").flatMap((moov) => childrenOf(moov, "trak")).flatMap((trak) => childrenOf(trak, "mdia")).flatMap((mdia) => childrenOf(mdia, "minf"))
    .flatMap((minf) => childrenOf(minf, "stbl")).flatMap((stbl) => childrenOf(stbl, "stsd")).flatMap((stsd) => childrenOf(stsd.subarray(8), "stpp"))
  const [namespace = "", schemaLocation = ""] = entry === undefined ? [] : latin1(entry.subarray(8)).split("\0")
  return `${namespace} ${schemaLocation}`.includes("urn:ebu:tt:") ? TTML_CODECS["ebu-tt-d"] : "stpp"
}

/** A WebVTT (`wvtt`) or TTML (`stpp`) track in ISOBMFF (ISO/IEC 14496-30), the text a manifest offers; any other stays unplayable. */
const textOf = async (input: Input, init: Uint8Array): Promise<Probed> => {
  const [text] = await input.getSubtitleTracks()
  if (text === undefined) return UNPLAYABLE
  const codec = await text.getCodec()
  if (codec !== "webvtt" && codec !== "ttml") return UNPLAYABLE
  return { ...UNPLAYABLE, kind: "text", codecs: codec === "webvtt" ? "wvtt" : stppCodecsOf(init), language: languageOf(await text.getLanguageCode()) }
}

/** What a track carries, read from its init; a track of no codec a manifest offers stays unplayable. */
const probe = (init: Uint8Array): Promise<Probed> =>
  readInput(init, async (input) => {
    const video = await input.getPrimaryVideoTrack()
    const audio = video === null ? await input.getPrimaryAudioTrack() : null
    const track = video ?? audio
    if (track === null) return await textOf(input, init)
    const language = await track.getLanguageCode()
    const described = { ...UNPLAYABLE, codecs: codecsOf(await input.getMimeType()), language: languageOf(language) }
    if (video !== null) {
      return { ...described, kind: "video", width: await video.getCodedWidth(), height: await video.getCodedHeight(), ...(await pictureOf(video)) }
    }
    return { ...described, kind: "audio", channels: await audio!.getNumberOfChannels(), sampleRate: await audio!.getSampleRate() }
  })

/** Timed-metadata tracks (`hdlr` `meta`: MediaLive's id3 `urim` and scte `evte`), which a media reader does not list. */
const metadataTracksIn = (init: Uint8Array): number =>
  childrenOf(init, "moov").flatMap((moov) => childrenOf(moov, "trak")).flatMap((trak) => childrenOf(trak, "mdia")).flatMap((mdia) => childrenOf(mdia, "hdlr"))
    .filter((hdlr) => String.fromCharCode(...hdlr.subarray(8, 12)) === "meta").length

const encryptionOf = (init: Uint8Array) =>
  readInput(init, async (input) => {
    const media = (await input.getPrimaryVideoTrack()) ?? (await input.getPrimaryAudioTrack())
    const stated = getInitSegmentTimescales(init).size
    return { readable: stated > 0 && (await input.getTracks()).length === stated - metadataTracksIn(init), encryption: media === null ? null : await media.getEncryptionInfo() }
  })

/**
 * What the pushed bytes signal, in the track's own timescale. An `emsg` version 1, which SCTE 214-1 7.7.3
 * requires, states an absolute time; a version 0 a delta from the segment's start, and an `emib` a delta from the
 * sample of the event message track that encloses it.
 */
const signalsOf = (bytes: Uint8Array, timescale: number, decodeTime: number): ReadonlyArray<IngestEvent> => {
  const ticks = (seconds: number) => Math.round(seconds * timescale)
  const inband = eventsIn(bytes).filter(({ message }) => message.length <= EVENT_MESSAGE_BYTES).map(({ duration, id, message, presentation, relative, scheme }) => ({
    scheme,
    id,
    presentation: (relative ? decodeTime : 0) + ticks(presentation),
    duration: ticks(duration),
    message: base64Of(message)
  }))
  const tracked = trackedEventsIn(bytes, timescale).filter(({ message }) => message.length <= EVENT_MESSAGE_BYTES).map(({ at, delta, duration, id, message, scheme }) => ({
    scheme,
    id,
    presentation: at + ticks(delta),
    duration: ticks(duration),
    message: base64Of(message)
  }))
  return [...inband, ...tracked].slice(0, EVENTS_PER_SEGMENT)
}

/** Box names a CMAF object may open with; an MPEG-TS packet opens with `0x47` and none of them. */
const OPENS = new Set(["ftyp", "styp", "moov", "moof", "sidx", "free", "skip", "prft", "emsg"])

/** What an Interface-2 publisher pushes is kept as it arrived and never parsed: it owns the manifest. */
const typeOfObject = (file: string): string | undefined =>
  hlsObjectOf(file) === undefined ? undefined : (mediaTypeOf(file) ?? UNKNOWN_MEDIA_TYPE)

const isIsobmff = (bytes: Uint8Array): boolean => OPENS.has(boxAt(bytes, 0)?.type ?? "")


/** The store as every function below reads it: a failure of the store itself is the push's `IngestFailed`. @internal */
export interface IngestStore {
  read(key: string): Gen<Held, IngestFailed>
  write(key: string, value: Uint8Array | string, expect: Expect): Gen<boolean, IngestFailed>
  remove(key: string): Gen<void, IngestFailed>
  keys(prefix: string): Gen<ReadonlyArray<string>, IngestFailed>
}

const storeFailed = (cause: unknown) => new IngestFailed({ error: `The ingest store failed: ${messageOf(cause)}` })

const ingestStoreOf = (store: Store): IngestStore => ({
  read: (key) => tryWait(() => store.read(key), storeFailed),
  write: (key, value, expect) => tryWait(() => store.write(key, value, expect), storeFailed),
  remove: (key) => tryWait(() => store.remove(key), storeFailed),
  keys: (prefix) => tryWait(() => store.keys(prefix), storeFailed)
})

/**
 * What `ingestOf` builds once and hands every function below. The per-channel memory (`held`, `inits`, `compacted`,
 * `flagged`) is bounded by `tracked` and lives here so two functions never keep two copies of one
 * channel. Nothing tells an ingest that a channel will never be pushed to again, so the least recently used goes;
 * dropping one costs a re-read or a lost race and never correctness, since the window's conditional write is what
 * makes a push safe. @internal
 */
export interface Deps {
  readonly config: IngestOptions
  readonly store: IngestStore
  /** A push reads the log and appends to it, so one at a time touches a channel — and only that channel. */
  readonly locks: Bounded<string, Semaphore>
  /** An init changes only when one is pushed, and `initPushedAt` names that push: one read per init rather than per segment. */
  readonly inits: Bounded<string, { readonly at: number; readonly bytes: Uint8Array }>
  /**
   * The channel as this process last folded it. A writer that just wrote record `n` knows the window at
   * `n` without reading the log, and a reader folds only what arrived since. Being behind is safe: a
   * push whose number another writer already took loses its conditional write and reads again, so
   * staleness costs a retry and never a wrong window.
   */
  readonly held: Bounded<string, { readonly at: number; readonly foldedAt: number; readonly window: ChannelWindow }>
  /** Where the snapshot stood when this process last read one, so a push decides to compact without reading. */
  readonly compacted: Bounded<string, number>
  /** Before the object is kept, so a reader that finds the flag unset can never be missing an object that is there. */
  readonly flagged: Bounded<string, true>
}

/** @internal */
export const depsOf = ({ store, ...config }: IngestOptions & { readonly store: Store }): Deps => ({
  config,
  store: ingestStoreOf(store),
  locks: new Bounded({ capacity: config.tracked }),
  inits: new Bounded({ capacity: config.tracked }),
  held: new Bounded({ capacity: config.tracked }),
  compacted: new Bounded({ capacity: config.tracked }),
  flagged: new Bounded({ capacity: config.tracked })
})

/**
 * A compare-and-set write cut short between the record and the window it names would strand the record, so a push's
 * locked section runs to its end once taken, whatever becomes of its request.
 */
const locked = <A, E>({ locks }: Deps, channel: string, body: Gen<A, E>): Gen<A, E> => {
  const held = locks.get(channel)
  const lock = held ?? semaphore(1)
  if (held === undefined) locks.set(channel, lock)
  return lock.withPermit(uninterruptible(body))
}

/**
 * Clean-up whose failure changes no push's outcome: the push it follows has landed or failed already, and failing
 * here would have a publisher retry one the log holds. What it leaves is named by no window, so it costs storage or
 * a longer cold read and never a wrong response.
 */
function* leftBehind<E>(what: string, body: Gen<void, E>): Gen<void> {
  const result = yield* attempt(body)
  if (!result.ok) console.warn(`ingest: ${what} failed and is left in the store`, result.error)
}

const heldAt = ({ store }: Deps, key: string) => store.read(`ingest/${key}`)

function* bytesAt(deps: Deps, key: string) {
  return (yield* heldAt(deps, key)).bytes
}

/** An init's path names its track's newest identity's; a closed identity's is read by the key a listing states for it. */
function* storedOf(deps: Deps, key: string) {
  const found = pathOf(key)
  if (found === undefined) return key
  const window = yield* windowOf(deps, deps.config.publisherOf(found.channel).channel)
  const track = [...window.standby, ...window.tracks].findLast((each) => each.initKey === key)
  return track?.initStoredAt ?? key
}

function* storedBytesOf(deps: Deps, key: string) {
  return yield* bytesAt(deps, yield* storedOf(deps, key))
}

function* initFor(deps: Deps, track: IngestTrack) {
  if (track.initKey === null) return undefined
  const held = deps.inits.get(track.initKey)
  if (held !== undefined && held.at === track.initPushedAt) return held.bytes
  const bytes = yield* bytesAt(deps, track.initStoredAt ?? track.initKey)
  if (bytes !== undefined) deps.inits.set(track.initKey, { at: track.initPushedAt, bytes })
  return bytes
}

const windowKey = (channel: string) => `ingest-window/${channel}/snapshot`
const atKey = (channel: string) => `ingest-window/${channel}/at`
/** One push's record each, under a prefix of their own so a listing never returns the snapshot. */
const recordsKey = (channel: string) => `ingest-window/${channel}/r/`
const recordKey = (channel: string, n: number) => `${recordsKey(channel)}${n}`
const numberIn = (key: string) => Number(key.slice(key.lastIndexOf("/") + 1))

const expectOf = ({ version }: Held): Expect => (version === null ? "absent" : { version })

/** The snapshot a channel was last compacted to, the push it had folded, and the version a write over it expects. */
function* snapshotAt({ store }: Deps, channel: string) {
  const held = yield* store.read(windowKey(channel))
  const text = textIn(held)
  if (text === undefined) return { at: 0, window: emptyWindow(channel), expect: expectOf(held) }
  const snapshot = decodedText(text, Snapshot)
  if (!snapshot.ok) {
    return yield* new IngestFailed({ error: `${windowKey(channel)} could not be read, so ${channel}'s window cannot be folded.` })
  }
  return { ...snapshot.value, expect: expectOf(held) }
}

/**
 * The highest snapshot whose records compaction may have removed, read as 0 before any. A record at or
 * below it is in no window, whoever wrote it: `docs/production-origin.md` has why.
 */
function* compactedTo({ store }: Deps, channel: string) {
  const held = yield* store.read(atKey(channel))
  const text = textIn(held)
  if (text === undefined) return { at: 0, expect: expectOf(held) }
  const at = decodedText(text, int)
  if (!at.ok) {
    return yield* new IngestFailed({ error: `${atKey(channel)} holds no number, so no push to ${channel} can tell whether its own was compacted away.` })
  }
  return { at: at.value, expect: expectOf(held) }
}

/** `compactedTo` raised to `at` and never lowered: two compactors racing leave it at the higher. */
function* raised(deps: Deps, channel: string, at: number) {
  const { config: { windowAttempts }, store } = deps
  for (let attempt = 1; attempt <= windowAttempts; attempt++) {
    const was = yield* compactedTo(deps, channel)
    if (was.at >= at) return
    if (yield* store.write(atKey(channel), JSON.stringify(at), was.expect)) return
  }
  return yield* new IngestFailed({ error: `${atKey(channel)} was raised by another compactor ${windowAttempts} times over.` })
}

function* listed({ store }: Deps, channel: string) {
  return (yield* store.keys(recordsKey(channel))).map(numberIn).sort((a, b) => a - b)
}

/**
 * The channel as its log stands: a base, and every record written since it. A record that will not
 * decode fails the read rather than being skipped: the writer holds a window this reader never
 * would, and folding around the hole is how that difference reaches a manifest.
 */
function* windowFrom(
  { store }: Deps,
  channel: string,
  since: { readonly at: number; readonly window: ChannelWindow },
  numbers: ReadonlyArray<number>
) {
  const after = numbers.filter((n) => n > since.at)
  if (after.length === 0) return since.window
  const held = yield* forEach(after, function*(n) {
    return textIn(yield* store.read(recordKey(channel, n)))
  }, { concurrency: READ_AT_ONCE })
  let window = since.window
  for (const text of held) {
    const record = text === undefined ? undefined : decodedText(text, WindowRecord)
    if (record === undefined || !record.ok) {
      return yield* new IngestFailed({ error: `A record of ${channel}'s window could not be read, so its window cannot be folded.` })
    }
    window = folded(window, record.value)
  }
  return window
}

/** A base and the log meet when the log's next record is the one after it; anything else is a stretch neither holds. */
const meets = (since: { readonly at: number }, numbers: ReadonlyArray<number>) => {
  const next = numbers.find((n) => n > since.at)
  return next === undefined || next === since.at + 1
}

/**
 * The channel as the log stands now. The log is listed before any snapshot is read, never after:
 * `docs/production-origin.md` has why. A base that does not meet the log is a compaction landing between the listing
 * and the read, so the snapshot read again holds the stretch.
 */
function* windowAt(deps: Deps, channel: string): Gen<ChannelWindow, IngestFailed> {
  const { compacted, config: { clock }, held } = deps
  const numbers = yield* listed(deps, channel)
  const known = held.get(channel)
  const backed = known !== undefined && known.at > 0 && numbers.includes(known.at)
  let since = backed ? known : yield* snapshotAt(deps, channel)
  if (!meets(since, numbers)) {
    since = yield* snapshotAt(deps, channel)
    if (!meets(since, numbers)) {
      return yield* new IngestFailed({
        error: `${channel}'s log begins after the window it was compacted to, so no reader here can fold it whole.`
      })
    }
  }
  if (!backed) compacted.set(channel, since.at)
  const window = yield* windowFrom(deps, channel, since, numbers)
  held.set(channel, { at: window.pushes, foldedAt: clock.now(), window })
  return window
}

/** The channel as this process last folded it, folded again once that is older than `windowRefreshSeconds`. */
function* windowOf(deps: Deps, channel: string): Gen<ChannelWindow, IngestFailed> {
  const { config: { clock, windowRefreshSeconds }, held } = deps
  const known = held.get(channel)
  if (known === undefined) return yield* windowAt(deps, channel)
  return clock.now() - known.foldedAt <= windowRefreshSeconds * 1000 ? known.window : yield* windowAt(deps, channel)
}

/**
 * A snapshot of what the log now says, `compactedTo` raised to it, and only then the records it folded
 * removed. Losing the write means another instance compacted the same stretch to the same window, so
 * there is nothing to redo; the records it has not removed yet are folded again by the next reader. A
 * snapshot already at or past this one stays, since the records between them may be gone. A process that
 * has not read a snapshot cannot tell how far the log has grown, so it leaves compaction to one that has.
 */
function* compacting(deps: Deps, channel: string, window: ChannelWindow) {
  const { compacted, config: { compactEvery }, store } = deps
  const was = compacted.get(channel)
  if (was === undefined || window.pushes - was < compactEvery) return
  const at = window.pushes
  const standing = yield* snapshotAt(deps, channel)
  if (standing.at >= at) return void compacted.set(channel, standing.at)
  if (!(yield* store.write(windowKey(channel), JSON.stringify({ at, window }), standing.expect))) return
  compacted.set(channel, at)
  yield* raised(deps, channel, at)
  const keys = yield* store.keys(recordsKey(channel))
  for (const key of keys.filter((each) => numberIn(each) <= at)) yield* leftBehind(`removing compacted record ${key}`, store.remove(key))
}

/**
 * A push's record, written under a number no other writer holds. `change` is replayed on a lost race,
 * so it must not *write* to the store: what it evicts is named in `dropped` and removed after the push
 * is accepted. `absent` and `compactedTo` are the whole of the ownership: two writers that picked the
 * same number cannot both create it, and a number compaction removed is absent again, so a create at or
 * below `compactedTo` is in no window and is removed. Either way the writer forgets what it held and reads
 * again. `read` is what the caller already read under the channel's lock, so the two cannot disagree.
 */
function* revised<E>(
  deps: Deps,
  channel: string,
  change: (window: ChannelWindow, pushes: number) => Gen<Revision, E>,
  read: { readonly window: ChannelWindow } | undefined
): Gen<void, E | IngestFailed> {
  const { config: { clock, windowAttempts }, held, store } = deps
  for (let attempt = 1; attempt <= windowAttempts; attempt++) {
    const window = attempt === 1 && read !== undefined ? read.window : yield* windowAt(deps, channel)
    const pushes = window.pushes + 1
    const { change: made, dropped } = yield* change(window, pushes)
    if (yield* store.write(recordKey(channel, pushes), JSON.stringify({ n: pushes, change: made }), "absent")) {
      if ((yield* compactedTo(deps, channel)).at < pushes) {
        const now = folded(window, { n: pushes, change: made })
        held.set(channel, { at: pushes, foldedAt: clock.now(), window: now })
        for (const each of dropped) yield* leftBehind(`removing ${each}, which no window names`, store.remove(`ingest/${each}`))
        return yield* leftBehind(`compacting ${channel}`, compacting(deps, channel, now))
      }
      yield* leftBehind(`removing ${recordKey(channel, pushes)}, compacted before it landed`, store.remove(recordKey(channel, pushes)))
    }
    held.delete(channel)
  }
  return yield* new IngestFailed({ error: `The window of ${channel} was rewritten by another writer ${windowAttempts} times over.` })
}

function* parsed(path: string): Gen<IngestPath, BadIngestPath> {
  const found = pathOf(path)
  return found === undefined ? yield* new BadIngestPath({ error: `${path} is not an object under a channel and a track.` }) : found
}

const kindOf = (object: IngestPath, held: IngestTrack | undefined): IngestTrack["kind"] => {
  if (object.kind === "video" || object.kind === "audio" || object.kind === "text") return object.kind
  if (object.kind === "unknown" && held !== undefined) return held.kind
  return "other"
}

/** A probed field as the window holds it: a scalar, or a colour or Dolby Vision record compared field by field. */
const sameField = (probed: Probed[keyof Probed], held: Probed[keyof Probed]) => {
  if (probed === held) return true
  if (probed === null || held === null || Object(probed) !== probed || Object(held) !== held) return false
  const [mine, theirs] = [Object.entries(probed), new Map(Object.entries(held))]
  return mine.length === theirs.size && mine.every(([key, value]) => theirs.get(key) === value)
}

/**
 * A track's first init starts the clock its pipeline is held to, so a pipeline that pushes an init and no media is failed
 * over too. An init that states other facts than a track holding segments opens the track's next identity, and the
 * closed one keeps its init and its segments, served with its own facts until they leave the window; an init stating
 * the same facts replaces the one before, whose bytes go.
 */
const registerInit = (
  deps: Deps,
  object: IngestPath,
  pipeline: string,
  key: string,
  storedAt: string,
  [trackId, timescale]: readonly [number, number],
  probed: Probed | undefined,
  read: { readonly window: ChannelWindow }
) =>
  revised(deps, object.channel, function*(window, pushes): Gen<Revision> {
    const held = trackOf(window, object.track, pipeline)
    const track: IngestTrack = {
      ...(held ?? emptyTrack(object.track, "other", pipeline)),
      heardAt: held?.heardAt ?? deps.config.clock.now(),
      segments: [],
      kind: kindOf(object, held),
      ...probed,
      initKey: key,
      initStoredAt: storedAt,
      initPushedAt: pushes,
      trackId,
      timescale
    }
    const opens = held !== undefined && held.segments.length > 0 &&
      (held.timescale !== timescale || PROBED_FIELDS.some((field) => !sameField(track[field], held[field])))
    if (opens) return nothingDropped({ kind: "described", track: nextIdentityOf(held, track) })
    return {
      change: { kind: "described", track },
      dropped: held?.initStoredAt != null && held.initStoredAt !== storedAt ? [held.initStoredAt] : []
    }
  }, read)

const statedTfdt = (decodeTime: number | null, offset: number) => {
  if (decodeTime === null) throw new MalformedInputError(`the fragment at byte ${offset} states no tfdt`)
  return decodeTime
}

const timingOf = (bytes: Uint8Array, init: Uint8Array | undefined) => {
  const parsed = chunksOf(bytes, init).map((chunk) => ({ ...chunk, decodeTime: statedTfdt(chunk.decodeTime, chunk.offset) }))
  const decodeTime = parsed.length === 0 ? statedTfdt(getSegmentDecodeTime(bytes), 0) : parsed[0]!.decodeTime
  return { parsed, decodeTime, presents: init === undefined ? getSegmentCompositionOffset(bytes, init) : getSegmentPresentationTime(bytes, init) - decodeTime }
}

type Timing = ReturnType<typeof timingOf>

/** Bytes the fork finds wrong for the format are the publisher's to fix, so a `4xx`; anything else is this receiver's failure. */
function* parsedOr<A>(key: string, read: () => A): Gen<A, MalformedPush | IngestFailed> {
  try {
    return read()
  } catch (error) {
    if (error instanceof MalformedInputError) return yield* new MalformedPush({ error: `${key} does not parse: ${error.message}` })
    return yield* new IngestFailed({ error: `Reading ${key} failed: ${String(error)}` })
  }
}

function* splitting<A>(key: string, split: () => A): Gen<A, MalformedPush | ObjectTooLarge> {
  try {
    return split()
  } catch (error) {
    if (error instanceof MalformedPush || error instanceof ObjectTooLarge) return yield* error
    return yield* new MalformedPush({ error: `${key} does not parse: ${String(error)}` })
  }
}

type Pushed = Omit<Parameters<typeof appended>[1], "period" | "shift"> & { readonly timescale: number }

const retentionOf = ({ gapRatio, windowBytes, windowSeconds }: IngestOptions): Retention => ({ seconds: windowSeconds, bytes: windowBytes, gapRatio })

/**
 * A push from a pipeline that does not serve the track. It is held in that pipeline's standby track, less
 * whatever the served track has already passed, until the serving pipeline stops (`stoppedServing`): then
 * the held segments past the served newest, and this one, join the served track on its timeline, and the
 * track is this pipeline's from then on. A key the served track names is never let go of here, since its
 * bytes are what a player is served. A copy of a segment the served track holds is served in its place where
 * `pipelineChoice` prefers it: it keeps the slot's number and placement, so a reload reads the same timeline.
 */
const standingBy = (config: IngestOptions, window: ChannelWindow, served: IngestTrack, standby: IngestTrack, pushed: Pushed, now: number): Revision => {
  const { failoverSegments, jumpSeconds, pipelineChoice } = config
  const retention = retentionOf(config)
  const servedKeys = new Set(served.segments.map((each) => each.key))
  if (stoppedServing(served, now, failoverSegments) && isAhead(served, pushed)) {
    const pending = [...standby.segments.filter((each) => each.key !== pushed.key && isAhead(served, each)), pushed]
    let track: IngestTrack = {
      ...served,
      pipeline: standby.pipeline,
      initKey: standby.initKey,
      initPushedAt: standby.initPushedAt,
      trackId: standby.trackId,
      timescale: standby.timescale
    }
    const dropped: Array<string> = []
    for (const each of pending) {
      const step = appended(track, { ...each, ...placementOf(window, track, each, now, jumpSeconds) }, retention)
      track = step.track
      dropped.push(...step.dropped)
    }
    const promoted = new Set(pending.map((each) => each.key))
    const segments = track.segments.filter((each) => promoted.has(each.key))
    const [first] = segments
    const goes = [...dropped, ...standby.segments.filter((each) => !promoted.has(each.key) && !servedKeys.has(each.key)).map((each) => each.key)]
    return {
      change: {
        kind: "failed-over",
        track: { ...track, heardAt: now, segments: [] },
        segments,
        dropped: goes,
        startedAt: window.startedAt === null && first !== undefined ? now - ((first.decodeTime + first.presents) / track.timescale) * 1000 : null,
        at: now
      },
      dropped: goes
    }
  }
  const copied = isAhead(served, pushed) ? undefined : sameSlotIn(served, pushed)
  if (copied !== undefined && copied.key !== pushed.key && pipelineChoice({ pipeline: served.pipeline, quality: copied.quality }, { pipeline: standby.pipeline, quality: pushed.quality })) {
    const segment = { ...pushed, timescale: copied.timescale, discontinuity: copied.discontinuity, gap: copied.gap, period: copied.period, shift: copied.shift }
    return { change: { kind: "replaced", track: served.id, key: copied.key, segment }, dropped: [copied.key] }
  }
  const step = appended(standby, { ...pushed, period: 0, shift: 0 }, retention)
  const goes = [...step.dropped, ...step.track.segments.filter((each) => !isAhead(served, each)).map((each) => each.key)]
    .filter((each) => !servedKeys.has(each))
  return {
    change: { kind: "appended", track: standby.id, pipeline: standby.pipeline, segment: step.added, dropped: goes, startedAt: null, described: null, at: now },
    dropped: goes
  }
}

/**
 * Another pipeline's copy of the segment the serving pipeline just pushed, held in standby because it arrived first,
 * where `choice` serves it instead. Pipelines are epoch-locked, so a copy decodes under the served init.
 */
const betterCopyOf = (window: ChannelWindow, track: string, pipeline: string, pushed: Pushed, choice: PipelineChoice) =>
  window.standby
    .filter((each) => each.id === track && each.pipeline !== pipeline)
    .flatMap((each) => {
      const copied = sameSlotIn(each, pushed)
      return copied !== undefined && choice({ pipeline, quality: pushed.quality }, { pipeline: each.pipeline, quality: copied.quality }) ? [copied] : []
    })
    .at(0)

/**
 * A timing parsed before the lock is parsed again only when another writer replaced the init since. What the
 * track's closed identities hold past the window goes with what its newest lets go of.
 * `startedAt` is stated only by the push that establishes it, so folding the log never moves a channel's
 * zero, and on the timeline the segments state: one anchored on a decode time is out by the offset its
 * first sample waits. A publisher's later timelines are placed by `placementOf` on the wall clock they arrive on.
 */
function* registerSegment(
  deps: Deps,
  object: IngestPath,
  pipeline: string,
  key: string,
  bytes: Uint8Array,
  quality: number | null,
  timed: { readonly timing: Timing; readonly initPushedAt: number },
  read: { readonly window: ChannelWindow }
) {
  const { config } = deps
  const { clock, jumpSeconds, pipelineChoice } = config
  const last = yield* parsedOr(key, () => endsTrack(bytes))
  let drift: ReturnType<typeof driftOf>
  yield* revised(deps, object.channel, function*(window, pushes): Gen<Revision, MalformedPush | IngestFailed> {
    const served = trackIn(window, object.track)
    const held = trackOf(window, object.track, pipeline) ?? emptyTrack(object.track, kindOf(object, undefined), pipeline)
    let timing = timed.timing
    if (held.initPushedAt !== timed.initPushedAt) {
      const init = yield* initFor(deps, held)
      timing = yield* parsedOr(key, () => timingOf(bytes, init))
    }
    const { decodeTime, parsed, presents } = timing
    const chunks = parsed.map(({ decodeTime, independent, offset, size }) => ({
      offset,
      size,
      decodeTime,
      independent: independent ?? false
    }))
    const measured = parsed.length === 0 || parsed.some((each) => each.duration === null)
      ? null
      : sum(parsed.map(({ duration }) => duration!))
    const now = clock.now()
    const pushed = {
      key,
      decodeTime,
      presents,
      measured,
      size: bytes.length,
      chunks,
      pushedAt: pushes,
      events: signalsOf(bytes, held.timescale, decodeTime),
      last,
      quality,
      timescale: held.timescale
    }
    if (served !== undefined && served.pipeline !== pipeline) return standingBy(config, window, served, held, pushed, now)
    const chosen = betterCopyOf(window, object.track, pipeline, pushed, pipelineChoice) ?? pushed
    const { added, dropped, track } = appended(
      { ...held, heardAt: now },
      { ...chosen, ...placementOf(window, held, chosen, now, jumpSeconds) },
      retentionOf(config)
    )
    drift = held.segments.some((each) => each.key === chosen.key)
      ? undefined
      : driftOf(track, track.segments.findIndex((each) => each.key === chosen.key) - 1)
    const shown = (decodeTime + added.presents) / track.timescale
    const startedAt = window.startedAt === null ? now - shown * 1000 : null
    const goes = [...dropped, ...closedBeyond(window, track, retentionOf(config)), ...(chosen === pushed ? [] : [key])]
    return {
      change: { kind: "appended", track: object.track, pipeline, segment: added, dropped: goes, startedAt, described: { ...track, segments: [] }, at: now },
      dropped: goes
    }
  }, read)
  if (drift !== undefined) {
    console.warn(`ingest ${object.channel}/${object.track}: ${drift.key} holds ${drift.measured} ticks of samples across ${drift.spanned} ticks of timeline`, drift)
  }
}

function* markPassedThrough(deps: Deps, channel: string) {
  if (deps.flagged.get(channel) === true) return
  yield* locked(deps, channel, function*() {
    const window = yield* windowAt(deps, channel)
    if (!window.passedThrough) {
      yield* revised(deps, channel, function*(): Gen<Revision> {
        return nothingDropped({ kind: "passed-through" })
      }, { window })
    }
    deps.flagged.set(channel, true)
  }())
}

function* keep({ store }: Deps, key: string, value: Uint8Array) {
  yield* store.write(key, value, "any")
}

/**
 * Interface-2 objects are kept as they arrived, and a push to a name already held replaces it, which is
 * how a playlist refreshes. CMAF is parsed before its bytes are kept, so a push the format refuses leaves
 * nothing in the store. Only segments a window names have had byte ranges published, so only those must
 * continue what they held; and a segment is refused until its track's init states the codec and the
 * timescale, rather than held unreadable.
 */
function* putCmaf(deps: Deps, path: string, bytes: Uint8Array, quality: number | null) {
  const pushed = yield* parsed(path)
  const key = keyOf(pushed)
  const { channel, pipeline, servesPlaylists } = deps.config.publisherOf(pushed.channel)
  const object = { ...pushed, channel }
  if (!isIsobmff(bytes)) {
    if (servesPlaylists && typeOfObject(pushed.file) !== undefined) {
      yield* markPassedThrough(deps, channel)
      return yield* keep(deps, `ingest/${keyOf(object)}`, bytes)
    }
    return yield* new UnsupportedMedia({
      error: `${key} is neither fragmented CMAF nor an object this receiver passes through.`
    })
  }
  const init = isInitializationSegment(bytes)
  const { encryption, readable } = init
    ? yield* tryWait(
      () => encryptionOf(bytes),
      (error) => new MalformedPush({ error: `${key} cannot be read for whether it is encrypted, so it is not served as clear: ${String(error)}` })
    )
    : { encryption: null, readable: true }
  if (!readable) return yield* new MalformedPush({ error: `${key} is an init that states no track, or a track a reader cannot read.` })
  if (encryption !== null) {
    return yield* new UnsupportedMedia({
      error: `${key} is encrypted (${encryption.scheme} in its init): an origin packages what it can read, and cannot decrypt a publisher's media to re-package it.`
    })
  }
  const probed = init && object.kind !== "metadata"
    ? yield* tryWait(() => probe(bytes), (error) => new MalformedPush({ error: `${key} cannot be read for what its track carries: ${String(error)}` }))
    : undefined
  yield* locked(deps, channel, function*() {
    const window = yield* windowAt(deps, channel)
    const held = trackOf(window, object.track, pipeline)
    const already = { window }
    if (init) {
      const [first] = yield* parsedOr(key, () => getInitSegmentTimescales(bytes))
      if (first === undefined || !(first[1] > 0)) return yield* new MalformedPush({ error: `${key} is an init that states no track and no timescale.` })
      const storedAt = `${key}%${crypto.randomUUID()}`
      yield* keep(deps, `ingest/${storedAt}`, bytes)
      const registered = yield* attempt(registerInit(deps, object, pipeline, key, storedAt, first, probed, already))
      if (registered.ok) return
      yield* leftBehind(`removing ${storedAt}, an init no window took`, deps.store.remove(`ingest/${storedAt}`))
      return yield* registered.error
    }
    if ([held, trackIn(window, object.track)].some((track) => track?.segments.some((each) => each.key === key)) && !continues(yield* bytesAt(deps, key), bytes)) {
      return yield* new PartialSegmentRewritten({ error: `${key} was pushed again with bytes that do not continue what it held.` })
    }
    if (held === undefined || held.initKey === null) {
      return yield* new SegmentBeforeInit({
        error: `${key} arrived before an initialization segment for ${object.channel}/${object.track}.`
      })
    }
    const initBytes = yield* initFor(deps, held)
    const timing = yield* parsedOr(key, () => timingOf(bytes, initBytes))
    yield* keep(deps, `ingest/${key}`, bytes)
    yield* registerSegment(deps, object, pipeline, key, bytes, quality, { timing, initPushedAt: held.initPushedAt }, already)
  }())
}

/** What a push did to the name it was made under: `created` where nothing was held there, which HLS ingest answers `201`. */
export type PushOutcome = "created" | "accepted"

function* storedAs({ store }: Deps, key: string, bytes: Uint8Array): Gen<PushOutcome, IngestFailed> {
  if (yield* store.write(`ingest/${key}`, bytes, "absent")) return "created"
  yield* store.write(`ingest/${key}`, bytes, "any")
  return "accepted"
}

/** A segment is held as pushed until a playlist lists it: MediaLive pushes several before its first playlist. */
function* keepHlsSegment(deps: Deps, pushed: IngestPath, bytes: Uint8Array) {
  const key = keyOf(pushed)
  if (isMpegTs(bytes) || isIsobmff(bytes)) return yield* storedAs(deps, key, bytes)
  if (bytes[0] === SYNC) return yield* new MalformedPush({ error: `${key} is MPEG-TS cut short of whole 188-byte packets.` })
  return yield* new UnsupportedMedia({ error: `${key} is neither MPEG-TS nor fragmented MP4, which is what HLS ingest re-packages.` })
}

const sequenceIn = (key: string) => Number(key.slice(key.lastIndexOf("/") + 1, key.lastIndexOf(".")))

/** Seconds a remuxed track's first sample is decoded at, on the timeline its init's timescale states. */
function* startOf(uri: string, track: RemuxedTrack): Gen<number, MalformedPush> {
  const [timescale] = getInitSegmentTimescales(track.init).values()
  const decoded = getSegmentDecodeTime(track.segment)
  if (decoded === null || timescale === undefined) return yield* new MalformedPush({ error: `${uri} remuxes to a segment that states no decode time.` })
  return decoded / timescale
}

/** The track each elementary stream of an HLS push is pushed as: its suffix on the rendition, and its CMAF extension. */
const HLS_TRACKS = { video: ["", "cmfv"], audio: ["-audio", "cmfa"], metadata: ["-id3", "cmfm"] } as const

/**
 * A media playlist's segments past the newest its rendition holds, each remuxed into one CMAF track per elementary
 * stream and pushed as Interface-1 objects: `<rendition>` for the video, `<rendition>-audio` for the audio, an MPEG-TS
 * segment's timed ID3 as the event message track `<rendition>-id3`, numbered by
 * media sequence, an init pushed only when its bytes change. A segment not yet held is left out and logged, and one
 * that does not demux is left out and fails the playlist push naming it, after the rest are taken: either way the
 * window goes on without it, as it would past a lost push.
 */
function* registerPlaylist(deps: Deps, pushed: IngestPath, path: string, playlist: HlsMediaPlaylistAst) {
  const { channel, pipeline } = deps.config.publisherOf(pushed.channel)
  const rendition = renditionOf(pushed.track, pushed.file)
  const idOf = (kind: keyof typeof HLS_TRACKS) => `${rendition}${HLS_TRACKS[kind][0]}`
  const window = yield* windowAt(deps, channel)
  const newest = Math.max(-1, ...(["video", "audio"] as const).flatMap((kind) => {
    const last = trackOf(window, idOf(kind), pipeline)?.segments.at(-1)
    return last === undefined ? [] : [sequenceIn(last.key)]
  }))
  const listedBytes = function*(uri: string) {
    const resolved = listedPathOf(path, uri)
    if (resolved === undefined) return undefined
    const found = pathOf(resolved)
    if (found === undefined) return yield* new MalformedPush({ error: `${path} lists ${uri}, which names no object a publisher could push.` })
    return found.channel !== pushed.channel ? undefined : yield* bytesAt(deps, keyOf(found))
  }
  const described = new Set<string>()
  const undemuxed: Array<string> = []
  for (const [index, segment] of playlist.segments.entries()) {
    const sequence = playlist.mediaSequence + index
    if (sequence <= newest) continue
    const bytes = yield* listedBytes(segment.uri)
    const init = segment.map === null ? undefined : yield* listedBytes(segment.map.uri)
    if (bytes === undefined || (segment.map !== null && init === undefined)) {
      console.warn(`ingest ${pushed.channel}/${pushed.file}: ${segment.uri} is listed and not held`)
      continue
    }
    const tracks = yield* attempt(tryWait(() => remuxed(init, bytes), String))
    if (!tracks.ok || tracks.value.length === 0) {
      undemuxed.push(tracks.ok ? segment.uri : `${segment.uri} (${tracks.error})`)
      continue
    }
    const start = yield* startOf(segment.uri, tracks.value[0]!)
    const cues = cuesOf(playlist, index, bytes, start)
    const tags = isMpegTs(bytes) ? id3TagsOf(bytes) : []
    const id3 = tags.length === 0 ? [] : [{ kind: "metadata" as const, ...id3TrackOf(tags, start, segment.duration, sequence) }]
    for (const [at, track] of [...tracks.value, ...id3].entries()) {
      const id = idOf(track.kind)
      const extension = HLS_TRACKS[track.kind][1]
      const held = trackOf(window, id, pipeline)
      if (!described.has(id) && !(held !== undefined && sameBytes((yield* initFor(deps, held)) ?? new Uint8Array(0), track.init))) {
        yield* putCmaf(deps, `${pushed.channel}/${id}/init.${extension}`, track.init, null)
      }
      described.add(id)
      yield* putCmaf(deps, `${pushed.channel}/${id}/${sequence}.${extension}`, at === 0 ? withCues(track.segment, cues) : track.segment, null)
    }
  }
  if (undemuxed.length > 0) {
    return yield* new MalformedPush({ error: `${pushed.channel}/${pushed.file} lists segments that do not demux, which the window goes on without: ${undemuxed.join(", ")}` })
  }
}

/**
 * One object at `<channel>/<track>/<file>`. HLS as MediaLive's HLS output group and ffmpeg's `-f hls -method PUT` push
 * it: a segment is held until a media playlist lists it, and a media playlist registers what it lists. A publisher
 * whose `servesPlaylists` is set takes every object as Interface-1 and Interface-2 do. A master playlist is held and
 * read for nothing: the origin writes its own from the window. @internal
 */
export function* putObject(deps: Deps, path: string, bytes: Uint8Array, quality: number | null): Gen<PushOutcome, PushFailure> {
  const pushed = yield* parsed(path)
  const hls = deps.config.publisherOf(pushed.channel).servesPlaylists ? undefined : hlsObjectOf(pushed.file)
  if (hls === "segment") return yield* keepHlsSegment(deps, pushed, bytes)
  if (hls === "playlist") {
    const key = keyOf(pushed)
    const playlist = yield* parsedOr(key, () => mediaPlaylistOf(bytes))
    const outcome = yield* storedAs(deps, key, bytes)
    if (playlist !== undefined) yield* registerPlaylist(deps, pushed, path, playlist)
    return outcome
  }
  yield* putCmaf(deps, path, bytes, quality)
  return "accepted"
}

const noop = () => {}

/**
 * A whole track down one request: `path` names the track, so its objects are named under it and no two
 * publishers collide, and each object is published the moment it is complete. A segment is named by
 * where it sits on the publisher's own timeline, so one sent again after a reconnection lands on the
 * name it had. Several tracks may share the request: the first keeps the path's name, any other is held
 * apart by its declared id. A body left before its end is cancelled. @internal
 */
export function* putTrack(deps: Deps, path: string, body: ReadableStream<Uint8Array>): Gen<number, PushFailure> {
  const object = yield* parsed(`${path}/track`)
  const split = splitter(deps.config.objectBytes)
  let published = 0
  const nameOf = (bytes: Uint8Array) =>
    isInitializationSegment(bytes) ? "init" : String(getSegmentDecodeTime(bytes) ?? published)

  const named = new Map<number, string>()
  const trackFor = (bytes: Uint8Array) => {
    const id = trackIdOf(bytes) ?? [...getInitSegmentTimescales(bytes).keys()][0]
    if (id === undefined) return object.track
    const held = named.get(id)
    if (held !== undefined) return held
    const name = named.size === 0 ? object.track : `${object.track}-${id}`
    named.set(id, name)
    return name
  }

  const reader = body.getReader()
  let ended = false
  try {
    for (;;) {
      const chunk = yield* tryWait(() => reader.read(), () => new MalformedPush({ error: "The body did not arrive whole." }))
      if (chunk.done) break
      for (const each of yield* splitting(path, () => split.push(chunk.value))) {
        yield* putObject(deps, yield* parsedOr(path, () => `${object.channel}/${trackFor(each)}/${nameOf(each)}`), each, null)
        published++
      }
    }
    ended = true
  } finally {
    if (!ended) reader.cancel().catch(noop)
  }
  return published
}

/** An HLS segment or playlist that is not held is `ObjectNotFound`; any other name is let go of whether or not it was. @internal */
export function* removeObject(deps: Deps, path: string): Gen<void, PushFailure> {
  const pushed = yield* parsed(path)
  const key = keyOf(pushed)
  const { channel, servesPlaylists } = deps.config.publisherOf(pushed.channel)
  const hls = hlsObjectOf(pushed.file)
  if (!servesPlaylists && (hls === "playlist" || hls === "segment")) {
    if ((yield* heldAt(deps, key)).bytes === undefined) return yield* new ObjectNotFound({ error: `${key} is not held, so there is nothing to delete.` })
    return yield* deps.store.remove(`ingest/${key}`)
  }
  yield* locked(deps, channel, revised(deps, channel, function*(window): Gen<Revision> {
    const stored = [...window.tracks, ...window.standby].flatMap((each) => each.initKey === key && each.initStoredAt !== null ? [each.initStoredAt] : [])
    const passed = servesPlaylists ? [keyOf({ ...pushed, channel })] : []
    return { change: { kind: "removed", key }, dropped: [...new Set([key, ...passed, ...stored])] }
  }, undefined))
  deps.inits.delete(key)
}

/** Every failure a push can end in, each the publisher's to act on as `PUSH_STATUS` tells it. */
export type PushFailure = BadIngestPath | IngestFailed | MalformedPush | ObjectNotFound | ObjectTooLarge | PartialSegmentRewritten | SegmentBeforeInit | UnsupportedMedia

/** @internal */
export const liveSourceOf = (deps: Deps, channel: string): LiveSource => ({
  window: () => promised(function*() {
    return liveWindowOf(yield* windowOf(deps, channel), deps.config.trackBehindBy)
  }(), NEVER),
  latestWindow: () => promised(function*() {
    return liveWindowOf(yield* windowAt(deps, channel), deps.config.trackBehindBy)
  }(), NEVER),
  bytesOf: (key) => promised(storedBytesOf(deps, key), NEVER),
  objectOf: (path) => {
    const contentType = typeOfObject(path)
    if (contentType === undefined) return Promise.resolve(undefined)
    return promised(function*() {
      const object = pathOf(`${channel}/${path}`)
      if (object === undefined || object.channel !== channel) return undefined
      const held = yield* heldAt(deps, yield* storedOf(deps, keyOf(object)))
      return held.bytes === undefined || held.version === null ? undefined : { bytes: held.bytes, contentType, revision: held.version }
    }(), NEVER)
  }
})

/**
 * A DASH-IF Live Media Ingest Interface-1 receiver called without HTTP: the host hands it an object, it keeps the
 * window. A failure is a rejection with one of `PushFailure`'s errors, each tagged as `PUSH_STATUS` names it.
 */
export interface Ingest {
  /**
   * `path` is `<channel>/<track>/<file>`. A re-push must continue what the object held, which is what makes its chunks
   * parts. An HLS segment or playlist is `created` where its name held nothing. `quality` is the media quality
   * confidence score the publisher stated for the object, which `pipelineChoice` weighs.
   */
  readonly put: (path: string, bytes: Uint8Array, quality: number | null) => Promise<PushOutcome>
  /** An HLS segment or playlist that is not held is `ObjectNotFound`; any other name is let go of whether or not it was. */
  readonly remove: (path: string) => Promise<void>
  /** The channel as this process last folded it, which a refresh keeps within `windowRefreshSeconds`. */
  readonly windowOf: (channel: string) => Promise<ChannelWindow>
  /** The channel as the log stands now. A blocking reload polls for news, so it cannot wait on a refresh. */
  readonly latestWindowOf: (channel: string) => Promise<ChannelWindow>
  /** One held object's bytes, by the key a window states. */
  readonly bytesOf: (key: string) => Promise<Uint8Array | undefined>
  /**
   * A channel as a reader is served it, which `beeframe/packager` takes as a stream's `live` source.
   * Reading only: a process that serves and never receives builds this over the same `Store`.
   */
  readonly liveSourceOf: (channel: string) => LiveSource
}

/** @internal */
export const ingestOver = (deps: Deps): Ingest => ({
  put: (path, bytes, quality) => promised(putObject(deps, path, bytes, quality), NEVER),
  remove: (path) => promised(removeObject(deps, path), NEVER),
  windowOf: (channel) => promised(windowOf(deps, channel), NEVER),
  latestWindowOf: (channel) => promised(windowAt(deps, channel), NEVER),
  bytesOf: (key) => promised(storedBytesOf(deps, key), NEVER),
  liveSourceOf: (channel) => liveSourceOf(deps, channel)
})

/**
 * The receiver, built once over `store`, which holds the window and the pushed bytes: a memory one for one instance, a
 * shared one for several. Each push's section under its channel's lock runs to its end once taken. A removal names
 * its key in `dropped`, so the bytes go only once no window names them and a reader never meets a key whose object
 * has gone.
 */
export const ingestOf = (options: IngestOptions & { readonly store: Store }): Ingest => ingestOver(depsOf(options))
