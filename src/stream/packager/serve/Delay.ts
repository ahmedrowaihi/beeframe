import { SNAP_SECONDS } from "beeframe/breaks/Domain"
import type { Clock, Gen } from "beeframe/gen/Gen"
import type { IndexedSegment, SegmentIndex } from "../Engine.ts"
import type { GrowingSource, LiveChannel, LiveWindow } from "../LiveSource.ts"

const before = <S extends Pick<IndexedSegment, "start" | "duration">>(segments: ReadonlyArray<S>, cutoff: number) =>
  segments.filter(({ duration, start }) => start + duration <= cutoff + SNAP_SECONDS)

/**
 * A channel as it stood `seconds` behind the wall clock `now`: the segments that ended by then, which no part follows.
 * An ended channel is listed whole, since nothing more will come for its viewers to wait on.
 */
const delayedChannel = (live: LiveChannel, now: number, seconds: number): LiveChannel | undefined => {
  if (live.edge.minimumUpdatePeriod === null) return live
  const cutoff = (now - live.edge.availabilityStartTime) / 1000 - seconds
  const renditions = live.index.renditions.map((rendition) => ({ ...rendition, segments: before(rendition.segments, cutoff) }))
  if (renditions.every(({ segments }) => segments.length === 0)) return undefined
  const { events, text } = live.index
  const index: SegmentIndex = {
    ...live.index,
    renditions,
    text: text?.map((track) => ({ ...track, segments: before(track.segments, cutoff) })),
    events: events?.filter(({ start }) => start < cutoff)
  }
  return {
    index,
    edge: live.edge,
    target: live.target,
    partTarget: 0,
    heardAt: live.heardAt,
    keyOf: (rendition, n) => live.keyOf(rendition, n),
    initKeyOf: (rendition, n) => live.initKeyOf(rendition, n),
    pushedAtOf: (rendition, n) => live.pushedAtOf(rendition, n),
    qualityOf: (rendition, n) => live.qualityOf(rendition, n),
    initPushedAtOf: (rendition, n) => live.initPushedAtOf(rendition, n),
    partialOf: () => undefined,
    partsOf: (rendition, n) => live.partsOf(rendition, n)
  }
}

const delayedWindow = (window: LiveWindow, now: number, seconds: number): LiveWindow => ({
  revision: window.revision,
  passedThrough: window.passedThrough,
  listed: (listing) => {
    const live = window.listed(listing.within === null && listing.seconds !== null ? { ...listing, seconds: listing.seconds + seconds } : listing)
    return live === undefined ? undefined : delayedChannel(live, now, seconds)
  }
})

/**
 * A live source served `seconds` behind its live edge (MediaPackage's `TimeDelaySeconds`), for every format at once,
 * since each lists what the window does. Segments keep their numbers and program date-times; a publisher's own
 * playlists, served as pushed, are not delayed.
 */
export const delayedBy = <E>(source: GrowingSource<E>, seconds: number, clock: Clock): GrowingSource<E> => {
  if (seconds <= 0) return source
  function* at(read: Gen<LiveWindow, E>): Gen<LiveWindow, E> {
    const window = yield* read
    return delayedWindow(window, clock.now(), seconds)
  }
  return { ...source, window: () => at(source.window()), latestWindow: () => at(source.latestWindow()) }
}

/**
 * What a live listing's documents depend on besides the identity and the request: its window's revision, its timeline's
 * start, and under a delay the edge it has reached, which the revision does not change with.
 *
 * @internal
 */
export const liveVersionOf = (revision: number, live: LiveChannel, timeDelaySeconds: number): ReadonlyArray<string> => [
  String(revision),
  String(live.edge.availabilityStartTime),
  ...(timeDelaySeconds > 0 ? [`delayed ${live.index.renditions.map(({ segments }) => segments.at(-1)?.n ?? -1).join(",")}`] : [])
]
