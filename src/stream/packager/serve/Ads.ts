import { filter, filtered, type FilterSpec } from "beeframe/ladder"
import { attempt, type Clock, fail, forEach, type Gen, timeout } from "beeframe/gen/Gen"
import { type Manifest, serializeManifest } from "mediabunny"
import {
  type AdPeriod,
  announced,
  type BreakRequest,
  BreaksUnavailable,
  deliverableInto,
  leadOf,
  type MpdTraits,
  NO_BREAKS,
  overlayEventsOf,
  type PlannedBreak,
  servableMpdOf,
  servableOf,
  slatedOf,
  spliced
} from "../Breaks.ts"
import type { SegmentIndex, TimedEvent } from "../Engine.ts"
import { hostCall } from "../Errors.ts"
import type { LiveChannel } from "../LiveSource.ts"
import { leadingSegmentsOf, versioned } from "../Manifest.ts"
import type { Stream } from "../Stream.ts"
import { digestOf } from "./Address.ts"
import type { Hashing } from "beeframe/packager/drm/Hash"
import type { Bounded } from "beeframe/base/Bounded"

/**
 * What one instance decides ads with, and the last answers it keeps per request.
 *
 * @internal
 */
export interface AdState {
  readonly config: { readonly breaksInBuffer: number; readonly decisionTimeoutSeconds: number; readonly clock: Clock; readonly hashing: Hashing }
  /** The last ad decision per `BreakRequest`. */
  readonly decisions: Bounded<string, ReadonlyArray<PlannedBreak>>
  /** The last breaks a media playlist carried whole per `BreakRequest`. */
  readonly carried: Bounded<string, ReadonlyArray<PlannedBreak>>
  /** The same for an MPD: the ad Periods it last carried whole per request. */
  readonly carriedPeriods: Bounded<string, ReadonlyArray<AdPeriod>>
}

/**
 * What `request` is served when its decision or splice does not hold: `warned`, then the last answer this instance
 * kept, else `otherwise`, the content beneath it. An ad server that is down, slow or throwing is a reason to serve the
 * content, never to hold or 502 a manifest the player is already playing, and the last answer keeps a refresh from
 * dropping a break an earlier one listed (RFC 8216bis 6.2.1), as MediaTailor fills an unanswered avail.
 */
const lastOr = <A>(budget: Bounded<string, A>, request: string, otherwise: A, warned: (held: boolean) => void) => {
  const last = budget.get(request)
  warned(last !== undefined)
  return last === undefined ? otherwise : last
}

/**
 * Which earlier decision a request may be served: a live playlist's `edge` and `avails` move on every refresh, and a
 * finished stream's `boundaries` and `avails` are its own, which the stream's name and window already say, so none is in it.
 */
const requestKeyOf = (requested: Omit<BreakRequest, "rendition"> | BreakRequest) =>
  JSON.stringify(requested, (key, value) => (key === "edge" || key === "boundaries" || key === "avails" ? undefined : value))

/**
 * The breaks a media playlist was decided, the digest that addresses them, and the `BreakRequest` they answer, as JSON.
 *
 * @internal
 */
export interface Announced {
  readonly plans: ReadonlyArray<PlannedBreak>
  readonly key: string
  readonly request: string
}

/** @internal */
export const NOTHING_ANNOUNCED: Announced = { plans: NO_BREAKS, key: "", request: "" }

/**
 * The ad Periods an MPD carries, the overlays the lead rendition's decision placed as its events, and the digest of
 * the decisions they were read from, which addresses it.
 *
 * @internal
 */
export interface CarriedPeriods {
  readonly overlays: ReadonlyArray<TimedEvent>
  readonly periods: ReadonlyArray<AdPeriod>
  readonly key: string
}

/** @internal */
export const NO_PERIODS: CarriedPeriods = { periods: [], key: "", overlays: [] }

/**
 * The breaks to announce in a media playlist, and the digest that puts them in its address. A break this origin
 * cannot honour is one more way of having no ad: it is logged and left out, and the content plays where it would have.
 *
 * @internal
 */
export const announcingOf = ({ config: { breaksInBuffer, clock, decisionTimeoutSeconds, hashing }, decisions }: AdState) => {
  function* decidedOf(breaks: NonNullable<Stream["breaks"]>, requested: BreakRequest, key: string) {
    const decided = yield* attempt(timeout(hostCall((signal) => breaks(requested, signal), (message) => new BreaksUnavailable({ error: message })), decisionTimeoutSeconds * 1000, clock))
    if (decided.ok) {
      decisions.set(key, decided.value)
      return decided.value
    }
    return lastOr(decisions, key, NO_BREAKS, (held) => console.warn(`origin ${requested.name}: no ad decision, serving ${held ? "the last decision" : "without ads"}`, decided.error))
  }
  return function*(stream: Stream, requested: BreakRequest): Gen<Announced> {
    const key = requestKeyOf(requested)
    const { breaks } = stream
    const plans = breaks === undefined ? NO_BREAKS : yield* decidedOf(breaks, requested, key)
    const { refusals, served } = servableOf(plans, undefined, breaksInBuffer)
    if (refusals.length > 0) console.warn(`origin ${requested.name}: ${refusals.join("; ")}; the content plays in their place`)
    return { plans: served, key: served.length === 0 ? "" : yield* digestOf(hashing, [JSON.stringify(served)]), request: key }
  }
}

/**
 * What a manifest becomes once it is filtered to the ladder requested and this rendition's breaks are spliced or
 * announced: the one stretch a finished and a live stream share.
 *
 * The playlist's own shape is checked here rather than where the plan was fetched, because only here does the text
 * exist: a spliced break is refused by what the playlist carries — its parts, its key, its byteranges, an ad not cut one
 * segment per segment it replaces — and is never half spliced. An ad this rendition's buffer could not decode is
 * announced instead of spliced into it. `anchor` is where the listing starts on a finished stream's timeline, and
 * `null` on a live one, whose plan is stated against the wall clock its program date times carry.
 *
 * @internal
 */
export const announcedTextOf = ({ carried: kept, config: { breaksInBuffer } }: AdState) =>
  function*(
    name: string,
    built: Manifest,
    renditions: SegmentIndex["renditions"],
    rendition: string,
    spec: FilterSpec | undefined,
    { plans, request }: Announced,
    anchor: number | null
  ) {
    const narrowed = filtered(built, spec === undefined ? [] : filter(spec))
    if (!narrowed.ok) return yield* fail(narrowed.error)
    const listed = serializeManifest(versioned(narrowed.value))
    const carried = deliverableInto(plans, renditions.find(({ id }) => id === rendition))
    const { refusals, served } = servableOf(carried, listed, breaksInBuffer)
    if (refusals.length === 0) {
      if (carried.length > 0) kept.set(request, carried)
      return announced(spliced(listed, carried, anchor, breaksInBuffer), carried, anchor)
    }
    const last = lastOr(kept, request, served, (held) =>
      console.warn(`origin ${name}: ${refusals.join("; ")}; serving ${held ? "the breaks it last carried" : "the content in their place"}`))
    const fallback = servableOf(last, listed, breaksInBuffer).served
    return announced(spliced(listed, fallback, anchor, breaksInBuffer), fallback, anchor)
  }

/**
 * The ad Periods an MPD carries: each listed rendition's breaks decided as its HLS media playlist's are, with the same
 * session, so the decision is the one every rendition shares, and what of them the MPD can carry.
 *
 * @internal
 */
export const adPeriodsOf = (state: AdState) => {
  const announcing = announcingOf(state)
  const { carriedPeriods, config: { breaksInBuffer, hashing } } = state
  return function*(stream: Stream, asked: Omit<BreakRequest, "rendition">, index: SegmentIndex, epoch: number, traits: Omit<MpdTraits, "breaksInBuffer">): Gen<CarriedPeriods> {
    if (stream.breaks === undefined) return NO_PERIODS
    const decided = yield* forEach(index.renditions, function*({ id }) {
      return { id, announced: yield* announcing(stream, { ...asked, rendition: id }) }
    }, { concurrency: Math.max(1, index.renditions.length) })
    const { refusals, served } = servableMpdOf(new Map(decided.map(({ announced: each, id }) => [id, each.plans])), index, epoch, { ...traits, breaksInBuffer })
    const key = decided.every(({ announced: each }) => each.key === "") ? "" : yield* digestOf(hashing, decided.map(({ announced: each, id }) => `${id} ${each.key}`))
    const lead = leadOf(index)
    const overlays = overlayEventsOf(decided.find(({ id }) => id === lead?.id)?.announced.plans ?? NO_BREAKS, epoch)
    const request = requestKeyOf(asked)
    if (refusals.length === 0) {
      if (served.length > 0) carriedPeriods.set(request, served)
      return { periods: served, key, overlays }
    }
    const periods = lastOr(carriedPeriods, request, served, (held) =>
      console.warn(`origin ${asked.name}: ${refusals.join("; ")}; serving ${held ? "the ad Periods it last carried" : "the content in their place"}`))
    return { periods, key, overlays }
  }
}

/**
 * Where each of a finished stream's leading segments starts on its playlists' timeline, which opens at `0` and runs on
 * by each `EXTINF`, as an inserted break is placed.
 *
 * @internal
 */
export const boundariesOf = (index: SegmentIndex) => {
  let end = 0
  return leadingSegmentsOf(index).map(({ duration }) => {
    const start = end
    end += duration
    return start
  })
}

/** @internal */
export const overlaidOf = (index: SegmentIndex, overlays: ReadonlyArray<TimedEvent>): SegmentIndex =>
  overlays.length === 0 ? index : { ...index, events: [...(index.events ?? []), ...overlays] }

/** @internal */
export const liveEdgeOf = ({ edge, index }: LiveChannel) =>
  edge.availabilityStartTime / 1000 + Math.max(0, ...index.renditions.flatMap(({ segments }) => segments.slice(-1).map(({ duration, start }) => start + duration)))

/** @internal */
export const liveBoundariesOf = ({ edge, index }: LiveChannel) =>
  (leadOf(index)?.segments ?? []).map(({ start }) => edge.availabilityStartTime / 1000 + start)

/**
 * The Periods `slate` fills a live stream's silences with, by the wall clock; a slate it cannot play is logged, and the silences left.
 *
 * @internal
 */
export const slatePeriodsOf = (name: string, live: LiveChannel, slate: NonNullable<Stream["slate"]>, afterSeconds: number, now: number): ReadonlyArray<AdPeriod> => {
  const slated = slatedOf(live.index, slate, live.edge.minimumUpdatePeriod === null ? null : (now - live.edge.availabilityStartTime) / 1000, afterSeconds)
  if (slated.ok) return slated.value
  console.warn(`origin ${name}: ${slated.error}; serving its holes unfilled`)
  return []
}
