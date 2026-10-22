import { sum } from "beeframe/base/Numbers"
import { Bounded } from "beeframe/base/Bounded"
import { sameBytes } from "beeframe/base/Bytes"
import { parseJson } from "beeframe/base/Json"
import { messageOf } from "beeframe/base/Result"
import { mqcsOf } from "beeframe/cmcd/Cmsd"
import { cappedBytesOf } from "beeframe/http/Body"
import { NO_STORE } from "beeframe/http/Cache"
import { mediaTypeOf, UNKNOWN_MEDIA_TYPE } from "beeframe/http/MediaType"
import { decode, int, type Schema, strippedStruct } from "beeframe/schema/Schema"
import { attempt, type Clock, fail, forEach, type Gen, NEVER, promised, run, type Semaphore, semaphore, SYSTEM_CLOCK, tryWait, uninterruptible } from "beeframe/gen/Gen"
import { type Expect, type Held, type Store, textIn } from "beeframe/store/Store"
import {
  chunksOf,
  getSegmentCompositionOffset,
  getSegmentDecodeTime,
  getSegmentPresentationTime,
  getSegmentTrackIds,
  getInitSegmentTimescales,
  type HlsMediaPlaylistAst,
  isInitializationSegment,
  MalformedInputError
} from "mediabunny"
import { isMpegTs, SYNC } from "beeframe/ts"
import { boxAt, id3TrackOf } from "beeframe/scte35/Emsg"
import { continues, endsTrack, splitter } from "./Objects.ts"
import { cuesOf, hlsObjectOf, id3TagsOf, listedPathOf, mediaPlaylistOf, renditionOf, splicesOf, withCues } from "./Hls.ts"
import { initFactsOf } from "./Init.ts"
import { remuxed, type RemuxedTrack } from "./Remux.ts"
import { BadIngestPath, IngestFailed, MalformedPush, ObjectNotFound, ObjectTooLarge, PartialSegmentRewritten, SegmentBeforeInit, UnsupportedMedia } from "./Errors.ts"
import { type LiveSource, liveWindowOf } from "./Live.ts"
import { type IngestPath, keyOf, namesTrack, pathOf, pathUnder, trackPathOf } from "./Path.ts"
import {
  appended,
  betterCopyOf,
  ChannelWindow,
  channelSecondsOf,
  closedBeyond,
  type Described,
  type Drift,
  driftOf,
  emptyTrack,
  emptyWindow,
  FAILOVER_SEGMENTS,
  folded,
  GAP_RATIO,
  higherQuality,
  type IngestTrack,
  JUMP_SECONDS,
  kindOf,
  nextIdentityOf,
  nothingDropped,
  opensIdentity,
  type PipelineChoice,
  placementOf,
  retentionOf,
  type Revision,
  signalsOf,
  standingBy,
  TRACK_BEHIND_BY,
  trackIn,
  trackOf,
  WindowRecord
} from "./Window.ts"

/** Well under any target duration, so a player reloading its playlist never sees an edge this moved. */
const WINDOW_REFRESH_SECONDS = 0.5

/** Roughly a push a second for a minute: short enough that a cold reader folds little, long enough that compaction is rare. */
export const COMPACT_EVERY = 50

/** Generous for one CMAF object; a track sent down one request is split into objects, each held to it. */
const OBJECT_BYTES = 268_435_456

/** How far back a startover request reaches by default. */
const WINDOW_SECONDS = 20

const WINDOW_BYTES = 268_435_456

/** `docs/production-origin.md` has what this measured. */
const WINDOW_ATTEMPTS = 20

const TRACKED = 256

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

/** What a receiver did that no push's outcome states, for a host to log or count. */
export type ReceiverEvent =
  | { readonly kind: "refused"; readonly path: string; readonly failure: PushFailure }
  | { readonly kind: "defect"; readonly path: string; readonly cause: unknown }
  | { readonly kind: "left-behind"; readonly what: string; readonly failure: unknown }
  | { readonly kind: "drift"; readonly channel: string; readonly track: string; readonly drift: Drift }
  | { readonly kind: "unheld"; readonly playlist: string; readonly uri: string }

export const NO_RECEIVER_EVENTS: (event: ReceiverEvent) => void = () => {}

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
  /** Bytes one pushed object may come to, in a request of its own or cut from a track's body; past it the push is refused. */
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
  /** Hears what the receiver did that no response states: a refusal, a defect, clean-up left behind, a drifting timeline. */
  readonly onEvent: (event: ReceiverEvent) => void
}

export const INGEST_DEFAULTS: IngestOptions = {
  publisherOf: ownChannel,
  failoverSegments: FAILOVER_SEGMENTS,
  pipelineChoice: higherQuality,
  objectBytes: OBJECT_BYTES,
  windowSeconds: WINDOW_SECONDS,
  windowBytes: WINDOW_BYTES,
  gapRatio: GAP_RATIO,
  jumpSeconds: JUMP_SECONDS,
  windowAttempts: WINDOW_ATTEMPTS,
  windowRefreshSeconds: WINDOW_REFRESH_SECONDS,
  compactEvery: COMPACT_EVERY,
  tracked: TRACKED,
  trackBehindBy: TRACK_BEHIND_BY,
  clock: SYSTEM_CLOCK,
  onEvent: NO_RECEIVER_EVENTS
}

/** A window folded up to the push it names, so a reader knows which records are still to apply. */
const Snapshot = strippedStruct({ at: int, window: ChannelWindow })

const decodedText = <S extends Schema<any, any>>(text: string, schema: S) => {
  const json = parseJson(text)
  return json.ok ? decode(schema, json.value) : json
}

/** Records read at once while folding a log; a cold read is the only place more than a couple are outstanding. */
const READ_AT_ONCE = 8

/** Box names a CMAF object may open with; an MPEG-TS packet opens with `0x47` and none of them. */
const OPENS = new Set(["ftyp", "styp", "moov", "moof", "sidx", "free", "skip", "prft", "emsg"])

const typeOfObject = (file: string): string | undefined =>
  hlsObjectOf(file) === undefined ? undefined : (mediaTypeOf(file) ?? UNKNOWN_MEDIA_TYPE)

const isIsobmff = (bytes: Uint8Array): boolean => OPENS.has(boxAt(bytes, 0)?.type ?? "")

/** The store as every function below reads it: a failure of the store itself is the push's `IngestFailed`. */
interface IngestStore {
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

const objectKey = (key: string) => `ingest/${key}`

/**
 * What `receiverOf` builds once and hands every function below. The per-channel memory (`held`, `inits`, `compacted`,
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
function* leftBehind<E>({ config: { onEvent } }: Deps, what: string, body: Gen<void, E>): Gen<void> {
  const result = yield* attempt(body)
  if (!result.ok) onEvent({ kind: "left-behind", what, failure: result.error })
}

const heldAt = ({ store }: Deps, key: string) => store.read(objectKey(key))

function* bytesAt(deps: Deps, key: string) {
  return (yield* heldAt(deps, key)).bytes
}

/** An init's path names its track's newest identity's; a closed identity's is read by the key a listing states for it. */
function* storedOf(deps: Deps, channel: string, key: string) {
  const window = yield* windowOf(deps, channel)
  const track = [...window.standby, ...window.tracks].findLast((each) => each.initKey === key)
  return track?.initStoredAt ?? key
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

const meets = (since: { readonly at: number }, numbers: ReadonlyArray<number>) => {
  const next = numbers.find((n) => n > since.at)
  return next === undefined || next === since.at + 1
}

/**
 * The channel as the log stands now. The log is listed before any snapshot is read, never after:
 * `docs/production-origin.md` has why. A base that does not meet the log is a compaction landing between the listing
 * and the read, so the snapshot read again holds the stretch. @internal
 */
export function* windowAt(deps: Deps, channel: string): Gen<ChannelWindow, IngestFailed> {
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

/** @internal */
export function* windowOf(deps: Deps, channel: string): Gen<ChannelWindow, IngestFailed> {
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
  for (const key of keys.filter((each) => numberIn(each) <= at)) yield* leftBehind(deps, `removing compacted record ${key}`, store.remove(key))
}

/**
 * A push's record, written under a number no other writer holds, and the revision that landed. `change` is replayed on
 * a lost race, so it must not *write* to the store: what it evicts is named in `dropped` and removed after the push
 * is accepted. `absent` and `compactedTo` are the whole of the ownership: two writers that picked the
 * same number cannot both create it, and a number compaction removed is absent again, so a create at or
 * below `compactedTo` is in no window and is removed. Either way the writer forgets what it held and reads
 * again. `read` is what the caller already read under the channel's lock, so the two cannot disagree.
 */
function* revised<R extends Revision, E>(
  deps: Deps,
  channel: string,
  change: (window: ChannelWindow, pushes: number) => Gen<R, E>,
  read: { readonly window: ChannelWindow } | undefined
): Gen<R, E | IngestFailed> {
  const { config: { clock, windowAttempts }, held, store } = deps
  for (let attempt = 1; attempt <= windowAttempts; attempt++) {
    const window = attempt === 1 && read !== undefined ? read.window : yield* windowAt(deps, channel)
    const pushes = window.pushes + 1
    const revision = yield* change(window, pushes)
    if (yield* store.write(recordKey(channel, pushes), JSON.stringify({ n: pushes, change: revision.change }), "absent")) {
      if ((yield* compactedTo(deps, channel)).at < pushes) {
        const now = folded(window, { n: pushes, change: revision.change })
        held.set(channel, { at: pushes, foldedAt: clock.now(), window: now })
        for (const each of revision.dropped) yield* leftBehind(deps, `removing ${each}, which no window names`, store.remove(objectKey(each)))
        yield* leftBehind(deps, `compacting ${channel}`, compacting(deps, channel, now))
        return revision
      }
      yield* leftBehind(deps, `removing ${recordKey(channel, pushes)}, compacted before it landed`, store.remove(recordKey(channel, pushes)))
    }
    held.delete(channel)
  }
  return yield* new IngestFailed({ error: `The window of ${channel} was rewritten by another writer ${windowAttempts} times over.` })
}

function* parsed(path: string): Gen<IngestPath, BadIngestPath> {
  const found = pathOf(path)
  return found === undefined ? yield* new BadIngestPath({ error: `${path} is not an object under a channel and a track.` }) : found
}

/**
 * A track's first init starts the clock its pipeline is held to, so a pipeline that pushes an init and no media is failed
 * over too. An init that opens the track's next identity leaves the closed one its init and its segments, served with
 * its own facts until they leave the window; an init stating the same facts replaces the one before, whose bytes go.
 */
const registerInit = (
  deps: Deps,
  object: IngestPath,
  pipeline: string,
  key: string,
  storedAt: string,
  [trackId, timescale]: readonly [number, number],
  described: Described | undefined,
  read: { readonly window: ChannelWindow }
) =>
  revised(deps, object.channel, function*(window, pushes): Gen<Revision> {
    const held = trackOf(window, object.track, pipeline)
    const track: IngestTrack = {
      ...(held ?? emptyTrack(object.track, "other", pipeline)),
      heardAt: held?.heardAt ?? deps.config.clock.now(),
      segments: [],
      kind: kindOf(object, held),
      ...described,
      initKey: key,
      initStoredAt: storedAt,
      initPushedAt: pushes,
      trackId,
      timescale
    }
    if (held !== undefined && opensIdentity(held, track)) return nothingDropped({ kind: "described", track: nextIdentityOf(held, track) })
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
  return { parsed, decodeTime, presents: init === undefined ? getSegmentCompositionOffset(bytes) : getSegmentPresentationTime(bytes, init) - decodeTime }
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
  const { clock, jumpSeconds, onEvent, pipelineChoice } = config
  const last = endsTrack(bytes)
  const { drift } = yield* revised(deps, object.channel, function*(window, pushes): Gen<Revision & { readonly drift: Drift | undefined }, MalformedPush | IngestFailed> {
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
    if (served !== undefined && served.pipeline !== pipeline) return { ...standingBy(config, window, served, held, pushed, now), drift: undefined }
    const chosen = betterCopyOf(window, object.track, pipeline, pushed, pipelineChoice) ?? pushed
    const { added, dropped, track } = appended(
      { ...held, heardAt: now },
      { ...chosen, ...placementOf(window, held, chosen, now, jumpSeconds) },
      retentionOf(config)
    )
    const startedAt = window.startedAt === null ? now - channelSecondsOf(added) * 1000 : null
    const goes = [...dropped, ...closedBeyond(window, track, retentionOf(config)), ...(chosen === pushed ? [] : [key])]
    return {
      change: { kind: "appended", track: object.track, pipeline, segment: added, dropped: goes, startedAt, described: { ...track, segments: [] }, at: now },
      dropped: goes,
      drift: held.segments.some((each) => each.key === chosen.key) ? undefined : driftOf(track, track.segments.findIndex((each) => each.key === chosen.key) - 1)
    }
  }, read)
  if (drift !== undefined) onEvent({ kind: "drift", channel: object.channel, track: object.track, drift })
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
  yield* store.write(objectKey(key), value, "any")
}

/**
 * Where a passed-through object is kept: under the channel it is served as, since a reader asks for it by that name
 * and no window names it. Every other object is kept under the channel name its pipeline pushed, which is how the
 * window holds each pipeline's copy apart.
 */
const passedThroughKey = (pushed: IngestPath, channel: string) => keyOf({ ...pushed, channel })

/**
 * Interface-2 objects are kept as they arrived, and a push to a name already held replaces it, which is
 * how a playlist refreshes. CMAF is parsed before its bytes are kept, so a push the format refuses leaves
 * nothing in the store. Only segments a window names have had byte ranges published, so only those must
 * continue what they held; and a segment is refused until its track's init states the codec and the
 * timescale, rather than held unreadable.
 */
function* putCmaf(deps: Deps, pushed: IngestPath, bytes: Uint8Array, quality: number | null) {
  const key = keyOf(pushed)
  const { channel, pipeline, servesPlaylists } = deps.config.publisherOf(pushed.channel)
  const object = { ...pushed, channel }
  if (!isIsobmff(bytes)) {
    if (servesPlaylists && typeOfObject(pushed.file) !== undefined) {
      yield* markPassedThrough(deps, channel)
      return yield* keep(deps, passedThroughKey(pushed, channel), bytes)
    }
    return yield* new UnsupportedMedia({
      error: `${key} is neither fragmented CMAF nor an object this receiver passes through.`
    })
  }
  const init = isInitializationSegment(bytes)
  const facts = init
    ? yield* tryWait(
      () => initFactsOf(bytes, object.kind !== "metadata"),
      (error) => new MalformedPush({ error: `${key} cannot be read for whether it is encrypted, or for what its track carries: ${String(error)}` })
    )
    : undefined
  if (facts !== undefined && !facts.readable) return yield* new MalformedPush({ error: `${key} is an init that states no track, or a track a reader cannot read.` })
  if (facts?.encryption != null) {
    return yield* new UnsupportedMedia({
      error: `${key} is encrypted (${facts.encryption.scheme} in its init): an origin packages what it can read, and cannot decrypt a publisher's media to re-package it.`
    })
  }
  yield* locked(deps, channel, function*() {
    const window = yield* windowAt(deps, channel)
    const held = trackOf(window, object.track, pipeline)
    const already = { window }
    if (facts !== undefined) {
      const [first] = facts.timescales
      if (first === undefined || !(first[1] > 0)) return yield* new MalformedPush({ error: `${key} is an init that states no track and no timescale.` })
      const storedAt = `${key}%${crypto.randomUUID()}`
      yield* keep(deps, storedAt, bytes)
      const registered = yield* attempt(registerInit(deps, object, pipeline, key, storedAt, first, facts.described, already))
      if (registered.ok) return
      yield* leftBehind(deps, `removing ${storedAt}, an init no window took`, deps.store.remove(objectKey(storedAt)))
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
    yield* keep(deps, key, bytes)
    yield* registerSegment(deps, object, pipeline, key, bytes, quality, { timing, initPushedAt: held.initPushedAt }, already)
  }())
}

/** What a push did to the name it was made under: `created` where nothing was held there, which HLS ingest answers `201`. */
export type PushOutcome = "created" | "accepted"

function* storedAs({ store }: Deps, key: string, bytes: Uint8Array): Gen<PushOutcome, IngestFailed> {
  if (yield* store.write(objectKey(key), bytes, "absent")) return "created"
  yield* store.write(objectKey(key), bytes, "any")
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

function* startOf(uri: string, track: RemuxedTrack): Gen<number, MalformedPush> {
  const [timescale] = getInitSegmentTimescales(track.init).values()
  const decoded = getSegmentDecodeTime(track.segment)
  if (decoded === null || timescale === undefined) return yield* new MalformedPush({ error: `${uri} remuxes to a segment that states no decode time.` })
  return decoded / timescale
}

const HLS_TRACKS = { video: ["", "cmfv"], audio: ["-audio", "cmfa"], metadata: ["-id3", "cmfm"] } as const

/**
 * A media playlist's segments past the newest its rendition holds, each remuxed into one CMAF track per elementary
 * stream and pushed as Interface-1 objects: `<rendition>` for the video, `<rendition>-audio` for the audio, an MPEG-TS
 * segment's timed ID3 as the event message track `<rendition>-id3`, numbered by
 * media sequence, an init pushed only when its bytes change. A segment not yet held is left out and heard as `unheld`,
 * and one that does not demux is left out and fails the playlist push naming it, after the rest are taken: either way
 * the window goes on without it, as it would past a lost push.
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
    if (pathOf(resolved) === undefined) return yield* new MalformedPush({ error: `${path} lists ${uri}, which names no object a publisher could push.` })
    const found = pathUnder(pushed.channel, resolved)
    return found === undefined ? undefined : yield* bytesAt(deps, keyOf(found))
  }
  const described = new Set<string>()
  const undemuxed: Array<string> = []
  const splices = splicesOf(playlist)
  for (const [index, segment] of playlist.segments.entries()) {
    const sequence = playlist.mediaSequence + index
    if (sequence <= newest) continue
    const bytes = yield* listedBytes(segment.uri)
    const init = segment.map === null ? undefined : yield* listedBytes(segment.map.uri)
    if (bytes === undefined || (segment.map !== null && init === undefined)) {
      deps.config.onEvent({ kind: "unheld", playlist: path, uri: segment.uri })
      continue
    }
    const tracks = yield* attempt(tryWait(() => remuxed(init, bytes), String))
    if (!tracks.ok || tracks.value.length === 0) {
      undemuxed.push(tracks.ok ? segment.uri : `${segment.uri} (${tracks.error})`)
      continue
    }
    const start = yield* startOf(segment.uri, tracks.value[0]!)
    const cues = cuesOf(splices[index]!, sequence, bytes, start)
    const tags = isMpegTs(bytes) ? id3TagsOf(bytes) : []
    const id3 = tags.length === 0 ? [] : [{ kind: "metadata" as const, ...id3TrackOf(tags, start, segment.duration, sequence) }]
    for (const [at, track] of [...tracks.value, ...id3].entries()) {
      const id = idOf(track.kind)
      const extension = HLS_TRACKS[track.kind][1]
      const held = trackOf(window, id, pipeline)
      if (!described.has(id) && !(held !== undefined && sameBytes((yield* initFor(deps, held)) ?? new Uint8Array(0), track.init))) {
        yield* putCmaf(deps, yield* parsed(`${pushed.channel}/${id}/init.${extension}`), track.init, null)
      }
      described.add(id)
      yield* putCmaf(deps, yield* parsed(`${pushed.channel}/${id}/${sequence}.${extension}`), at === 0 ? withCues(track.segment, cues) : track.segment, null)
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
 * read for nothing: the origin writes its own from the window.
 */
function* putObject(deps: Deps, path: string, bytes: Uint8Array, quality: number | null): Gen<PushOutcome, PushFailure> {
  const pushed = yield* parsed(path)
  const hls = deps.config.publisherOf(pushed.channel).servesPlaylists ? undefined : hlsObjectOf(pushed.file)
  if (hls === "segment") return yield* keepHlsSegment(deps, pushed, bytes)
  if (hls === "playlist") {
    const playlist = yield* parsedOr(keyOf(pushed), () => mediaPlaylistOf(bytes))
    const outcome = yield* storedAs(deps, keyOf(pushed), bytes)
    if (playlist !== undefined) yield* registerPlaylist(deps, pushed, path, playlist)
    return outcome
  }
  yield* putCmaf(deps, pushed, bytes, quality)
  return "accepted"
}

const noop = () => {}

/**
 * A whole track down one request: `path` names the track, so its objects are named under it and no two
 * publishers collide, and each object is published the moment it is complete. A segment is named by
 * where it sits on the publisher's own timeline, so one sent again after a reconnection lands on the
 * name it had. Several tracks may share the request: the first keeps the path's name, any other is held
 * apart by its declared id. A body left before its end is cancelled.
 */
function* putTrack(deps: Deps, path: string, body: ReadableStream<Uint8Array>): Gen<void, PushFailure> {
  const object = trackPathOf(path) ?? (yield* new BadIngestPath({ error: `${path} is not a track under a channel.` }))
  const split = splitter(deps.config.objectBytes)
  let unnamed = 0
  const nameOf = (bytes: Uint8Array) =>
    isInitializationSegment(bytes) ? "init" : String(getSegmentDecodeTime(bytes) ?? unnamed++)

  const named = new Map<number, string>()
  const trackFor = (bytes: Uint8Array) => {
    const id = getSegmentTrackIds(bytes)[0] ?? [...getInitSegmentTimescales(bytes).keys()][0]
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
      const objects = split.push(chunk.value)
      if (!objects.ok) return yield* fail(objects.error)
      for (const each of objects.value) {
        yield* putObject(deps, yield* parsedOr(path, () => `${object.channel}/${trackFor(each)}/${nameOf(each)}`), each, null)
      }
    }
    ended = true
  } finally {
    if (!ended) reader.cancel().catch(noop)
  }
}

function* removeObject(deps: Deps, path: string): Gen<void, PushFailure> {
  const pushed = yield* parsed(path)
  const key = keyOf(pushed)
  const { channel, servesPlaylists } = deps.config.publisherOf(pushed.channel)
  const hls = hlsObjectOf(pushed.file)
  if (!servesPlaylists && (hls === "playlist" || hls === "segment")) {
    if ((yield* heldAt(deps, key)).bytes === undefined) return yield* new ObjectNotFound({ error: `${key} is not held, so there is nothing to delete.` })
    return yield* deps.store.remove(objectKey(key))
  }
  yield* locked(deps, channel, revised(deps, channel, function*(window): Gen<Revision> {
    const stored = [...window.tracks, ...window.standby].flatMap((each) => each.initKey === key && each.initStoredAt !== null ? [each.initStoredAt] : [])
    const passed = servesPlaylists ? [passedThroughKey(pushed, channel)] : []
    return { change: { kind: "removed", key }, dropped: [...new Set([key, ...passed, ...stored])] }
  }, undefined))
  deps.inits.delete(key)
}

/** Every failure a push can end in, each the publisher's to act on as `PUSH_STATUS` tells it. */
export type PushFailure = BadIngestPath | IngestFailed | MalformedPush | ObjectNotFound | ObjectTooLarge | PartialSegmentRewritten | SegmentBeforeInit | UnsupportedMedia

const liveSourceOf = (deps: Deps, channel: string): LiveSource => ({
  window: () => promised(function*() {
    return liveWindowOf(yield* windowOf(deps, channel), deps.config.trackBehindBy)
  }(), NEVER),
  latestWindow: () => promised(function*() {
    return liveWindowOf(yield* windowAt(deps, channel), deps.config.trackBehindBy)
  }(), NEVER),
  bytesOf: (key) => promised(function*() {
    return yield* bytesAt(deps, yield* storedOf(deps, channel, key))
  }(), NEVER),
  objectOf: (path) => {
    const contentType = typeOfObject(path)
    if (contentType === undefined) return Promise.resolve(undefined)
    return promised(function*() {
      const object = pathUnder(channel, `${channel}/${path}`)
      if (object === undefined) return undefined
      const held = yield* heldAt(deps, yield* storedOf(deps, channel, keyOf(object)))
      return held.bytes === undefined || held.version === null ? undefined : { bytes: held.bytes, contentType, revision: held.version }
    }(), NEVER)
  }
})

/**
 * The DASH-IF Live Media Ingest statuses a publisher reads to decide whether to resend: `412` sends the
 * init again, and any other `4xx` is not retried as it was.
 */
export const PUSH_STATUS = {
  /** The protocol gives `403` to an incorrect path as well as to a refused one: a source reads the status, not our words. */
  BadIngestPath: 403,
  IngestFailed: 502,
  MalformedPush: 400,
  /** As a WebDAV origin answers a `DELETE` of what it does not hold. */
  ObjectNotFound: 404,
  ObjectTooLarge: 413,
  PartialSegmentRewritten: 400,
  /** The protocol names `412` for a segment before its init, and a source that sees it sends the init again. */
  SegmentBeforeInit: 412,
  UnsupportedMedia: 415
} as const satisfies { readonly [Tag in PushFailure["_tag"]]: number }

const refused = (failure: PushFailure) =>
  Response.json({ _tag: failure._tag, error: failure._tag === "IngestFailed" ? "the window could not be written" : failure.error }, {
    status: PUSH_STATUS[failure._tag],
    headers: { "cache-control": NO_STORE }
  })

const bare = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers: { "cache-control": NO_STORE, ...headers } })

/** The 0 to 100 score a push's `CMSD-Static` header states, as `mqcsOf` reads it. */
export const qualityOf = (headers: Headers): number | null => mqcsOf(headers.get("cmsd-static"))

function* bodyOf(request: Request, limit: number): Gen<Uint8Array, MalformedPush | ObjectTooLarge> {
  const { bytes, whole } = yield* tryWait(() => cappedBytesOf(request.body, limit), () => new MalformedPush({ error: "The body did not arrive whole." }))
  if (!whole) return yield* new ObjectTooLarge({ error: `The body is past the ${limit} bytes an object may hold.` })
  return bytes
}

function* pushed(deps: Deps, request: Request, path: string): Gen<PushOutcome, PushFailure> {
  if (request.method === "DELETE") {
    yield* removeObject(deps, path)
    return "accepted"
  }
  if (request.body !== null && namesTrack(path)) {
    yield* putTrack(deps, path, request.body)
    return "accepted"
  }
  return yield* putObject(deps, path, yield* bodyOf(request, deps.config.objectBytes), qualityOf(request.headers))
}

function* handle(deps: Deps, request: Request, path: string): Gen<Response, PushFailure> {
  if (path === "") return bare(404)
  if (request.method !== "PUT" && request.method !== "POST" && request.method !== "DELETE") return bare(405, { allow: "PUT, POST, DELETE" })
  return bare((yield* pushed(deps, request, path)) === "created" ? 201 : 204)
}

const receive = async (deps: Deps, request: Request): Promise<Response> => {
  const path = new URL(request.url).pathname.slice(1)
  try {
    const handled = await run(handle(deps, request, path), request.signal)
    if (handled.ok) return handled.value
    deps.config.onEvent({ kind: "refused", path, failure: handled.error })
    return refused(handled.error)
  } catch (cause) {
    deps.config.onEvent({ kind: "defect", path, cause })
    return bare(500)
  }
}

/**
 * A DASH-IF Live Media Ingest Interface-1 receiver. A failure of `put` or `remove` is a rejection with one of
 * `PushFailure`'s errors, each tagged as `PUSH_STATUS` names it.
 */
export interface Receiver {
  /**
   * `path` is `<channel>/<track>/<file>`. A re-push must continue what the object held, which is what makes its chunks
   * parts. An HLS segment or playlist is `created` where its name held nothing. `quality` is the media quality
   * confidence score the publisher stated for the object, which `pipelineChoice` weighs.
   */
  readonly put: (path: string, bytes: Uint8Array, quality: number | null) => Promise<PushOutcome>
  /** An HLS segment or playlist that is not held is `ObjectNotFound`; any other name is let go of whether or not it was. */
  readonly remove: (path: string) => Promise<void>
  /**
   * A channel as a reader is served it, which `beeframe/packager` takes as a stream's `live` source.
   * Reading only: a process that serves and never receives builds this over the same `Store`.
   */
  readonly liveSourceOf: (channel: string) => LiveSource
  /**
   * Interface-1 over the fetch contract, at `/<channel>/<track>/<file>`: a host taking pushes under a
   * prefix strips it in its own router. `PUT` and `POST` alike take an object (ffmpeg posts), and a push
   * to `<channel>/Streams(<track>)` is a whole track down one open request, each object published as it
   * completes; `DELETE` lets one go. Neither relies on `Content-Length`, which a chunked request legally lacks.
   * `204` on success (HLS ingest's `201` for a name not held before) and `PUSH_STATUS` otherwise. Who may push is the
   * host's: its router checks a credential, and strips a token from the path, before handing the request on. Reading
   * the body stops with the request's signal; a push's write, once its channel's lock is taken, does not.
   */
  readonly fetch: (request: Request) => Promise<Response>
}

/** @internal */
export const receiverOver = (deps: Deps): Receiver => ({
  put: (path, bytes, quality) => promised(putObject(deps, path, bytes, quality), NEVER),
  remove: (path) => promised(removeObject(deps, path), NEVER),
  liveSourceOf: (channel) => liveSourceOf(deps, channel),
  fetch: (request) => receive(deps, request)
})

/**
 * The receiver, built once over `store`, which holds the windows and the pushed bytes: `memoryStore()` for one
 * process, `bucketStore(options)` for several. The rest is `IngestOptions` (`{ ...INGEST_DEFAULTS, store }` takes
 * today's values). Each push's section under its channel's lock runs to its end once taken. A removal names its key
 * in `dropped`, so the bytes go only once no window names them and a reader never meets a key whose object has gone.
 * It holds nothing that needs closing.
 */
export const receiverOf = (options: IngestOptions & { readonly store: Store }): Receiver => receiverOver(depsOf(options))
