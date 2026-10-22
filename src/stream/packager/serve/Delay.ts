import { SNAP_SECONDS } from "beeframe/breaks/Domain"
import type { Clock } from "beeframe/gen/Gen"
import type { IndexedSegment } from "../Engine.ts"
import { channelsMapped, epochOf, type GrowingSource, hasEnded, type LiveChannel } from "../LiveSource.ts"

const before = <S extends Pick<IndexedSegment, "start" | "duration">>(segments: ReadonlyArray<S>, cutoff: number) =>
  segments.filter(({ duration, start }) => start + duration <= cutoff + SNAP_SECONDS)

/**
 * A channel as it stood `seconds` behind the wall clock `now`: the segments that ended by then, which no part follows.
 * An ended channel is listed whole, since nothing more will come for its viewers to wait on.
 */
const delayedChannel = (live: LiveChannel, now: number, seconds: number): LiveChannel | undefined => {
  if (hasEnded(live)) return live
  const cutoff = now / 1000 - epochOf(live) - seconds
  const renditions = live.index.renditions.map((rendition) => ({ ...rendition, segments: before(rendition.segments, cutoff) }))
  if (renditions.every(({ segments }) => segments.length === 0)) return undefined
  const { events, text } = live.index
  return {
    ...live,
    index: {
      ...live.index,
      renditions,
      text: text?.map((track) => ({ ...track, segments: before(track.segments, cutoff) })),
      events: events?.filter(({ start }) => start < cutoff)
    },
    partTarget: 0,
    partialOf: () => undefined
  }
}

/**
 * A live source served `seconds` behind its live edge (MediaPackage's `TimeDelaySeconds`), for every format at once,
 * since each lists what the window does. Segments keep their numbers and program date-times; a publisher's own
 * playlists, served as pushed, are not delayed.
 *
 * @internal
 */
export const delayedBy = <E>(source: GrowingSource<E>, seconds: number, clock: Clock): GrowingSource<E> => {
  if (seconds <= 0) return source
  return channelsMapped(source, (window) => {
    const now = clock.now()
    return (listing) => {
      const live = window.listed(listing.within === null && listing.seconds !== null ? { ...listing, seconds: listing.seconds + seconds } : listing)
      return live === undefined ? undefined : delayedChannel(live, now, seconds)
    }
  })
}

