import { windowDepthOf } from "beeframe/base/Numbers"
import type { Gen } from "beeframe/gen/Gen"
import type { SegmentIndex } from "./Engine.ts"
import { hostCall, type OriginFailure, SourceUnreadable } from "./Errors.ts"

/**
 * A growing stream, read from whatever backend holds it. `beeframe/ingest`'s `Ingest.liveSourceOf`
 * is one; a host with its own packager writes another. The origin never writes through it, and serves a rejection
 * as `SourceUnreadable` unless it is one of the origin's own failures.
 */
export interface LiveSource {
  /** The stream as it stands, as fresh as the source keeps it. */
  window(): Promise<LiveWindow>
  /** The stream as it stands now, past any cache: a held reload polls for a segment or part that has just landed. */
  latestWindow(): Promise<LiveWindow>
  /** One object's bytes by the key a `LiveChannel` names, or `undefined` once it is no longer held. */
  bytesOf(key: string): Promise<Uint8Array | undefined>
  /** An object a publisher packaged itself, served as it was pushed, by its path under the stream. */
  objectOf(path: string): Promise<PushedObject | undefined>
}

/** @internal */
export interface GrowingSource<E> {
  readonly window: () => Gen<LiveWindow, E>
  readonly latestWindow: () => Gen<LiveWindow, E>
  readonly bytesOf: (key: string) => Gen<Uint8Array | undefined, E>
  readonly objectOf: (path: string) => Gen<PushedObject | undefined, E>
}

/** @internal */
export const GROWN = Symbol("beeframe/packager/LiveSource/grown")

/**
 * A live source the packager built itself, which carries the growing source its promises are run from, so the origin
 * reads it with the request's own signal and failures.
 *
 * @internal
 */
export interface GrownSource extends LiveSource {
  readonly [GROWN]: GrowingSource<OriginFailure>
}

const isGrown = (source: LiveSource): source is GrownSource => GROWN in source

/**
 * A host's live backend read as the origin reads any source: a rejection the origin does not name is `SourceUnreadable`,
 * its message after `what`. One the packager built is read as it was built, with no promise between.
 *
 * @internal
 */
export const readAsSource = (what: string, source: LiveSource): GrowingSource<OriginFailure> => {
  if (isGrown(source)) return source[GROWN]
  const unreadable = <A>(read: () => Promise<A>) => hostCall(read, (message) => new SourceUnreadable({ error: `${what}: ${message}` }))
  return {
    window: () => unreadable(() => source.window()),
    latestWindow: () => unreadable(() => source.latestWindow()),
    bytesOf: (key) => unreadable(() => source.bytesOf(key)),
    objectOf: (path) => unreadable(() => source.objectOf(path))
  }
}

/**
 * `source` with each window it reads listing what `listedOf` makes of it: one call per window read, so a mapping that
 * depends on when the window was read decides it once.
 *
 * @internal
 */
export const channelsMapped = <E>(source: GrowingSource<E>, listedOf: (window: LiveWindow) => LiveWindow["listed"]): GrowingSource<E> => {
  function* at(read: Gen<LiveWindow, E>): Gen<LiveWindow, E> {
    const window = yield* read
    return { revision: window.revision, passedThrough: window.passedThrough, listed: listedOf(window) }
  }
  return { ...source, window: () => at(source.window()), latestWindow: () => at(source.latestWindow()) }
}

export interface PushedObject {
  readonly bytes: Uint8Array
  readonly contentType: string
  /** The store's version of the held object: it changes with every push of the name, whatever the bytes' length. */
  readonly revision: string
}

export interface LiveWindow {
  /** Counts up with every change and never resets: a live manifest's validator, since one is never stored. */
  readonly revision: number
  /** The publisher writes its own playlists, so every path is served from `objectOf`. */
  readonly passedThrough: boolean
  /** What a manifest lists of it, or `undefined` while nothing whole is playable. */
  readonly listed: (listing: Listing) => LiveChannel | undefined
}

/** What a manifest lists of the window. Each segment keeps its number in the whole window, listed or not. */
export interface Listing {
  /** Seconds back from the live edge; `null` lists all of them. Ignored when `within` is set. */
  readonly seconds: number | null
  /** Epoch seconds `[start, end)` a request named, or `null` for the live edge. */
  readonly within: { readonly start: number; readonly end: number } | null
}

/** Seconds, and epoch milliseconds for `availabilityStartTime`. */
export interface LiveEdge {
  readonly availabilityStartTime: number
  /** `null` once the stream has ended: its manifests are never updated again (DASH-IF Timing Model 13.6.1). */
  readonly minimumUpdatePeriod: number | null
  readonly timeShiftBufferDepth: number
}

/** One `EXT-X-PART`: where it lies in the segment it belongs to, and how long it lasts. */
export interface LivePart {
  readonly offset: number
  readonly size: number
  readonly duration: number
  readonly independent: boolean
}

/** The segment a publisher is still writing: the parts that exist, and where the next one begins. */
export interface LivePartial {
  readonly n: number
  readonly parts: ReadonlyArray<LivePart>
  /** The byte the next part starts at, for `EXT-X-PRELOAD-HINT`; `null` when nothing is pending. */
  readonly hint: number | null
  readonly partTarget: number
  /** What the segment is expected to last, for a DASH timeline that lists it before it is whole. */
  readonly duration: number
  /** RFC 8216bis 6.2.2 keeps an `EXT-X-PART` until it is more than three target durations from the end. */
  readonly retained: ReadonlyMap<number, ReadonlyArray<LivePart>>
}

/**
 * Epoch seconds a channel's timeline starts at, its MPD's `availabilityStartTime`.
 *
 * @internal
 */
export const epochOf = ({ edge }: Pick<LiveChannel, "edge">) => edge.availabilityStartTime / 1000

/**
 * Whether a channel has ended: its manifests state no update period.
 *
 * @internal
 */
export const hasEnded = ({ edge }: Pick<LiveChannel, "edge">) => edge.minimumUpdatePeriod === null

/**
 * A channel of whole segments a source holds as files rather than pushes: refreshed every `target`, its window as deep
 * as it lists, never written in parts, every object written once (revision `0`) where `keyOf` names it, and no score.
 *
 * @internal
 */
export const finishedSegmentsChannelOf = (
  index: SegmentIndex,
  availabilityStartTime: number,
  target: number,
  keyOf: LiveChannel["keyOf"],
  initKeyOf: LiveChannel["initKeyOf"]
): LiveChannel => ({
  index,
  edge: { availabilityStartTime, minimumUpdatePeriod: target, timeShiftBufferDepth: windowDepthOf(index.renditions) },
  target,
  partTarget: 0,
  heardAt: null,
  keyOf,
  initKeyOf,
  pushedAtOf: (rendition, n) => (keyOf(rendition, n) === undefined ? undefined : 0),
  qualityOf: () => null,
  initPushedAtOf: (rendition, n) => (initKeyOf(rendition, n) === undefined ? undefined : 0),
  partialOf: () => undefined,
  partsOf: () => []
})

export interface LiveChannel {
  readonly index: SegmentIndex
  readonly edge: LiveEdge
  /** The longest segment listed, which is how long a manifest of it stays worth holding. */
  readonly target: number
  /** The longest part any rendition holds; `0` while nothing is pushed in pieces. */
  readonly partTarget: number
  /**
   * Epoch milliseconds the publisher last delivered a segment of the listed rendition it has gone longest without
   * delivering; `null` where the source does not know, which is never stale.
   */
  readonly heardAt: number | null
  keyOf(rendition: string, n: number): string | undefined
  /** The init segment `n` decodes under, which a Period with an init of its own changes; `undefined` asks for the rendition's `init.mp4`. */
  initKeyOf(rendition: string, n: number | undefined): string | undefined
  /** The revision that last wrote this object: a publisher reuses names, so a name and a length do not tell two apart. */
  pushedAtOf(rendition: string, n: number): number | undefined
  /** The media quality confidence score, 0 to 100, its publisher stated for segment `n`; `null` where it stated none. */
  qualityOf(rendition: string, n: number): number | null
  initPushedAtOf(rendition: string, n: number | undefined): number | undefined
  partialOf(rendition: string): LivePartial | undefined
  /** Segment `n`'s parts, whether it is still being written or whole; none for one written in a single piece. */
  partsOf(rendition: string, n: number): ReadonlyArray<LivePart>
}
