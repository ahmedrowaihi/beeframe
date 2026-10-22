import { sum } from "beeframe/base/Numbers"
import type { BreakDates, StitchTrack } from "beeframe/breaks/Domain"
import type { Segment } from "beeframe/breaks/Hls"
import type { ServedRequest } from "beeframe/spec/sessions/Domain"

/** A run's timeline: 0 s is the live edge of its first playlist load (VOD: its first segment), at wall clock `at` and PDT `date`. */
export interface StitchClock {
  readonly origin: { readonly at: number; readonly date: number | null } | null
  /** By break id. */
  readonly dates: ReadonlyMap<string, BreakDates>
}

export const emptyStitchClock = (): StitchClock => ({ origin: null, dates: new Map() })

/** Segment numbers `from` and `to` count like fault segments: from the run's first load of the track. */
export type Marker = NonNullable<ServedRequest["stitch"]>

interface Anchored {
  readonly anchor: number
  readonly origin: NonNullable<StitchClock["origin"]>
}

interface Anchoring {
  readonly clock: StitchClock
  readonly others: ReadonlyArray<StitchTrack>
  readonly segments: ReadonlyArray<Segment>
  readonly endlist: boolean
  /** Epoch ms. */
  readonly now: number
}

/**
 * Where a track's first listed segment starts on the run's timeline, for the track's first load: from its PDT when the
 * run's first load had one, else from another track listing the same sequence numbers, else from the wall clock.
 */
export const anchorOf = ({ clock, endlist, now, others, segments }: Anchoring): Anchored => {
  const before = (index: number) => sum(segments.slice(0, index).map(({ extinf }) => extinf))
  const total = before(segments.length)
  const dated = segments.findIndex(({ pdt }) => pdt !== null)
  const firstDate = dated === -1 ? null : segments[dated]!.pdt! - before(dated) * 1000
  const { origin } = clock
  const played = endlist ? 0 : total * 1000
  if (origin === null) {
    return { anchor: endlist ? 0 : -total, origin: { at: now, date: firstDate === null ? null : firstDate + played } }
  }
  if (origin.date !== null && firstDate !== null) return { anchor: (firstDate - origin.date) / 1000, origin }
  for (const other of others) {
    const index = segments.findIndex(({ msn }) => other.starts.has(msn))
    if (index !== -1) return { anchor: other.starts.get(segments[index]!.msn)! - before(index), origin }
  }
  return { anchor: endlist ? 0 : (now - origin.at) / 1000 - total, origin }
}
