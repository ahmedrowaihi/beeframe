import type { Result } from "beeframe/base/Result"
import { EPSILON, round3 } from "beeframe/base/Numbers"
import type { Element } from "@xmldom/xmldom"
import { MalformedInputError, parseMpd } from "mediabunny"
import { type Fault, isPlaylistFault, type PlaylistFault } from "beeframe/spec/media/Spec"
import { isoDurationOf } from "beeframe/breaks/Domain"
import { AD_PATH } from "./Paths.ts"
import { changing, type FaultedPlaylist, type Held, type Holding, holdOf, settle, type StaleFault } from "./Held.ts"
import type { TrackName } from "beeframe/breaks/Hls"
import { markBreaks, note, type RunSegments } from "./Segments.ts"
import { inherited, invalid, type Listings, listingsOf, clockOf, localize, msOf, type Representation, type Rewriting, serialize, startOf, type Timeline, timelineOf, timingOf, UNRESOLVED, walk, walked, writeTimeline } from "./MpdWalk.ts"
import { mpdRootOf, periodsOf, secondsOf } from "beeframe/breaks/Mpd"
import { type DashBreak, type MpdStitching, type Pinning, stitchMpd, withoutEmptyPeriods } from "./MpdStitch.ts"

type Of<K extends PlaylistFault["kind"]> = Extract<PlaylistFault, { kind: K }>

interface MpdFaulting extends Rewriting {
  readonly text: string
  readonly faults: ReadonlyArray<Fault>
  readonly run: RunSegments
  readonly held: Held
  readonly now: number
  /** The bounds this rewrite is held to; `HORIZON`, `LISTED_MAX` and `TEMPLATES_KEPT` are what each means. */
  readonly horizon: number
  readonly listedMax: number
  readonly templatesKept: number
  readonly stitching?: MpdStitching | undefined
}

type FaultedMpd = FaultedPlaylist & {
  readonly spliced: DashBreak | null
  readonly segments: RunSegments
  /** The run's break state after this load; `null` without stitching or when a held copy was served. */
  readonly stitch: Pinning | null
  /** A splice_info_section was written, so the scenario's SCTE-35 faults shaped this copy. */
  readonly signalled: boolean
}

interface Page {
  readonly root: Element
  readonly run: RunSegments
  readonly listings: Listings
  readonly shiftable: ReadonlyMap<Element, { readonly track: TrackName; readonly startNumber: number }>
  readonly firstStart: number
  readonly held: Held
  readonly hold: Holding | null
  readonly dirty: Set<Timeline>
}

const shiftableOf = (representations: ReadonlyArray<Representation>) =>
  new Map(representations.flatMap(({ scope: { bases, main, period, templates, track } }) => {
    const media = inherited(templates, "media")
    if (track === null || !main || media === null || media.includes("$Time") || bases.some(({ local }) => local.startsWith(AD_PATH))) return []
    return [[templates.at(-1)!, { track, startNumber: timingOf(templates, period.start).startNumber }] as const]
  }))

interface Draft {
  readonly changed: ReadonlySet<PlaylistFault>
  readonly freeze: StaleFault | null
  readonly ending: { readonly fault: PlaylistFault; readonly at: number } | null
}

const nAt = ({ run }: Page, track: TrackName, key: number) => run.times[track].get(key)
const nOf = (page: Page, timeline: Timeline, index: number) => nAt(page, timeline.track, msOf(startOf(timeline, timeline.segments[index]!.t)))
const lastOf = (page: Page, track: TrackName) =>
  Math.max(0, ...page.listings.listed.filter((each) => each.track === track).flatMap((each) => nAt(page, track, each.key) ?? []))
const timelinesOf = ({ listings }: Page, track: TrackName) => listings.timelines.filter((timeline) => timeline.track === track)

const dropSegment = (page: Page, draft: Draft, fault: Of<"drop-segment">, target: number | null): Draft => {
  let next = draft
  for (const timeline of timelinesOf(page, fault.track).filter((candidate) => candidate.time)) {
    const remaining = timeline.segments.filter((_, index) => nOf(page, timeline, index) !== target)
    if (remaining.length === timeline.segments.length) continue
    timeline.segments = remaining
    page.dirty.add(timeline)
    next = changing(next, fault)
  }
  return next
}

const stale = (page: Page, draft: Draft, fault: Of<"stale-playlist">, target: number | null): Draft =>
  page.hold === null && page.held.stale[fault.track] === undefined && lastOf(page, fault.track) >= target! && draft.freeze === null ? { ...draft, freeze: fault } : draft

const sequenceShift = (page: Page, draft: Draft, fault: Of<"sequence-shift">, target: number | null): Draft => {
  if (lastOf(page, fault.track) < target!) return draft
  let next = draft
  for (const [template, { startNumber, track }] of page.shiftable) {
    if (track !== fault.track) continue
    template.setAttribute("startNumber", String(Math.max(0, startNumber + fault.by)))
    next = changing(next, fault)
  }
  return next
}

const extinf = (page: Page, draft: Draft, fault: Of<"extinf">, target: number | null): Draft => {
  let next = draft
  for (const timeline of timelinesOf(page, fault.track)) {
    timeline.segments = timeline.segments.map((segment, index) => {
      if (target !== null && nOf(page, timeline, index) !== target) return segment
      page.dirty.add(timeline)
      next = changing(next, fault)
      return { t: segment.t, d: Math.max(1, Math.round(segment.d * fault.factor)) }
    })
  }
  return next
}

const endEarly = (page: Page, draft: Draft, fault: Of<"endlist-early">, target: number | null): Draft => {
  const { held, hold, listings, root } = page
  const last = lastOf(page, fault.track)
  const endedAt = hold?.kind === "ended" && hold.track === fault.track ? hold.value.at : null
  const at = endedAt ?? target ?? last
  if (last < at || (endedAt === null && (hold !== null || held.ended[fault.track] !== undefined))) return draft
  const keys = listings.listed.filter((entry) => entry.track === fault.track && nAt(page, fault.track, entry.key) === at)
  if (keys.length === 0) return draft
  for (const timeline of timelinesOf(page, fault.track)) {
    const index = timeline.segments.findIndex((_, candidate) => nOf(page, timeline, candidate) === at)
    if (index === -1) continue
    timeline.segments = timeline.segments.slice(0, index + 1)
    page.dirty.add(timeline)
  }
  const end = Math.max(...keys.map((entry) => entry.end))
  for (const timeline of listings.timelines) {
    const before = timeline.segments.filter(({ t }) => startOf(timeline, t) < end - EPSILON)
    if (before.length === timeline.segments.length) continue
    timeline.segments = before
    page.dirty.add(timeline)
  }
  for (const period of periodsOf(root)) if (period.start >= end - EPSILON) root.removeChild(period.element)
  periodsOf(root).at(-1)?.element.removeAttribute("duration")
  root.removeAttribute("minimumUpdatePeriod")
  root.setAttribute("mediaPresentationDuration", isoDurationOf(end - page.firstStart))
  return draft.ending === null ? { ...draft, ending: { fault, at } } : draft
}

const applied = (page: Page, draft: Draft, fault: PlaylistFault, target: number | null): Draft => {
  switch (fault.kind) {
    case "drop-segment":
      return dropSegment(page, draft, fault, target)
    case "stale-playlist":
      return stale(page, draft, fault, target)
    case "sequence-shift":
      return sequenceShift(page, draft, fault, target)
    case "extinf":
      return extinf(page, draft, fault, target)
    case "endlist-early":
      return endEarly(page, draft, fault, target)
    case "gap":
    case "endlist-remove":
    case "hide-discontinuity":
      return draft
  }
}

const faulted = (root: Element, { held, hold }: ReturnType<typeof holdOf>, options: MpdFaulting): Result<FaultedMpd, string> => {
  const { faults, horizon, key, listedMax, now, run, stitching, templatesKept } = options
  const clock = clockOf(root, now)
  if (!clock.ok) return clock
  const stitched = stitching === undefined ? null : stitchMpd(root, stitching, now)
  if (stitched !== null && !stitched.ok) return stitched
  const split = stitched === null ? null : stitched.value
  const found = walk(root, options)
  if (!found.ok) return found
  const { firstStart, representations } = found.value
  localize(representations, options)
  const listings = listingsOf(representations, clock.value, options, listedMax)
  const segments = note(run, listings, { horizon, templatesKept })
  const breaks = split === null ? [] : markBreaks(segments, split.state.breaks)
  const page: Page = { root, run: segments, listings, shiftable: shiftableOf(representations), firstStart, held, hold, dirty: new Set() }
  const empty: Draft = { changed: new Set(), freeze: null, ending: null }
  const segmentOf = (fault: PlaylistFault) => ("segment" in fault && fault.segment !== undefined ? fault.segment : null)
  const { changed, ending, freeze } = faults.filter(isPlaylistFault).reduce(
    (draft, fault) => (lastOf(page, fault.track) === 0 ? draft : applied(page, draft, fault, segmentOf(fault))),
    empty
  )
  for (const { element, segments } of page.dirty) writeTimeline(element, segments)
  if (stitching !== undefined) withoutEmptyPeriods(root)
  const settled = settle(held, {
    text: serialize(root),
    faults: [...changed],
    key,
    now,
    hold,
    cut: true,
    ending,
    freeze: freeze === null ? null : { fault: freeze, at: lastOf(page, freeze.track) }
  })
  const stitch = split === null ? null : { state: { ...split.state, breaks }, origin: split.origin }
  return { ok: true, value: { ...settled, spliced: breaks.find((each) => each.id === split?.spliced?.id) ?? null, segments, stitch, signalled: split === null ? false : split.signalled } }
}

/**
 * The run's copy of an MPD with every URL under `/play/<runId>/` and its playlist faults applied to each track's main
 * AdaptationSet; with `stitching`, Periods are split around each break first. Fails on an MPD that does not parse.
 */
export const faultMpd = (options: MpdFaulting): Result<FaultedMpd, string> => {
  const tracks = [...new Set(options.faults.filter(isPlaylistFault).map((fault) => fault.track))]
  const state = holdOf(options.held, tracks, options.now)
  const copy = state.hold?.value.copies[options.key]
  if (copy !== undefined) return { ok: true, value: { ...copy, held: state.held, spliced: null, segments: options.run, stitch: null, signalled: false } }
  const root = mpdRootOf(options.text)
  return root.ok ? faulted(root.value, state, options) : root
}

/** Why a playlist fault cannot be expressed in this MPD, empty when every one can; a failure when the MPD is malformed. */
export const mpdRefusals = (text: string, faults: ReadonlyArray<Fault>): Result<ReadonlyArray<string>, MalformedInputError> => {
  try {
    parseMpd(text)
  } catch (error) {
    if (error instanceof MalformedInputError) return { ok: false, error }
    throw error
  }
  const found = walked(text, UNRESOLVED)
  return { ok: true, value: found.ok ? faultRefusalsIn(found.value.root, found.value.representations, faults) : invalid(found.error) }
}

const faultRefusalsIn = (root: Element, representations: ReadonlyArray<Representation>, faults: ReadonlyArray<Fault>): ReadonlyArray<string> => {
  const update = secondsOf(root.getAttribute("minimumUpdatePeriod"))
  const addressing = (track: TrackName) =>
    new Set(representations.filter(({ scope }) => scope.track === track && scope.main).map(({ scope }) => {
      const media = inherited(scope.templates, "media")
      if (media === null) return scope.list === null ? "base" : "list"
      return `${media.includes("$Time") ? "time" : "number"}-${timelineOf(scope.templates) === undefined ? "duration" : "timeline"}`
    }))
  return faults.filter(isPlaylistFault).flatMap((fault): Array<string> => {
    const kinds = addressing(fault.track)
    switch (fault.kind) {
      case "hide-discontinuity":
        return ["hide-discontinuity: an MPD has no discontinuity marker to hide; periods carry discontinuities"]
      case "endlist-remove":
        return ["endlist-remove: an ended MPD cannot be reopened without inventing availability times"]
      case "gap":
        return ["gap: DASH has no per-segment gap marker; drop-segment makes a SegmentTimeline hole, missing-segment responds 404"]
      case "endlist-early":
        return []
      case "drop-segment":
        return kinds.size === 1 && kinds.has("time-timeline")
          ? []
          : [`drop-segment: the ${fault.track} track is not addressed by $Time$ with a SegmentTimeline; a hole in a $Number$ timeline renumbers every later segment`]
      case "sequence-shift":
        return kinds.has("number-timeline") || kinds.has("number-duration") ? [] : [`sequence-shift: the ${fault.track} track has no $Number$ template for @startNumber to address`]
      case "extinf":
        return kinds.has("time-timeline") || kinds.has("number-timeline") ? [] : [`extinf: the ${fault.track} track has no SegmentTimeline@d to misstate`]
      case "stale-playlist":
        if (root.getAttribute("type") !== "dynamic") return ["stale-playlist: a static MPD is never reloaded"]
        if (update === null) return ["stale-playlist: a dynamic MPD without @minimumUpdatePeriod is never reloaded"]
        if (update > fault.seconds) {
          return [`stale-playlist: @minimumUpdatePeriod ${round3(update)} s is longer than seconds ${fault.seconds}, so the player reloads only after the freeze`]
        }
        return []
    }
  })
}
