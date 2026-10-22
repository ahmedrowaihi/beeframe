import { Bounded } from "beeframe/base/Bounded"
import { EPSILON, round3, sum } from "beeframe/base/Numbers"
import type { Segment } from "./Hls.ts"
import type { BreakPlan } from "./Plan.ts"

/** What planning a break needs of one: seconds in to the first, seconds between repeats, and seconds it replaces. */
export interface BreakSpec {
  readonly at: number
  readonly every: number | null
  readonly duration: number
}

interface Slot {
  /** Indexes into the clip playlist's segments. */
  readonly pieces: ReadonlyArray<number>
  readonly extinf: number
}

/** @internal */
export interface Plan {
  readonly replaced: number
  /** The upstream EXTINFs seen so far cover the break. */
  readonly complete: boolean
  /** Every slot has clip pieces of its own: the clip never repeats. */
  readonly fits: boolean
  readonly slotSeconds: number
  readonly clipSeconds: number
  readonly returnShift: number
  readonly slots: ReadonlyArray<Slot>
}

export interface Break {
  /** `<stitch index>.<k>` */
  readonly id: string
  readonly stitch: number
  readonly k: number
  readonly first: number
  /** Upstream EXTINFs from `first`, as listed. */
  readonly durations: ReadonlyArray<number>
  /** Whether the stitch adds the DISCONTINUITY at the first slot and at the return, or upstream already has one there. */
  readonly own: { readonly start: boolean; readonly back: boolean }
}

/** DATERANGE values of a break, fixed once computed and shared by every track. */
export interface BreakDates {
  /** Epoch ms of the splice. */
  readonly startDate: number | null
  /** Seconds of upstream the break replaced: the return's DATERANGE DURATION. */
  readonly duration: number | null
  /** Seconds: upstream's sample time at the splice, the first replaced segment's `tfdt`; SCTE-35 pts_time before ticks. `immediate` when it could not be read in time. */
  readonly pts: number | "immediate" | null
}

/** One per track: its media sequence numbers on the stream's timeline, and the breaks pinned to them. */
export interface StitchTrack {
  /** Media sequence number to seconds on the stream's timeline. */
  readonly starts: ReadonlyMap<number, number>
  readonly next: ReadonlyArray<number>
  readonly breaks: ReadonlyArray<Break>
  /** Stitch DISCONTINUITY tags of breaks forgotten behind the window. */
  readonly slid: number
}

/** A segment starting this close before a break time or a return counts as at it: AAC segments drift around video ones (3.989 s against 4 s). */
export const SNAP_SECONDS = 0.05
/** Splitting this many breaks adds under 10 ms to a refresh of a 376-Period upstream: the default a deployment raises or lowers. */
export const BREAKS_IN_BUFFER = 32
/** DATERANGE values remembered per session: a cache size, so what a deployment spends on it is its own. */
export const DATES_KEPT = 256

/** ISO 8601's `PT<seconds>S`, to the millisecond, as an MPD's durations and MediaTailor's tracking state them. */
export const isoDurationOf = (seconds: number) => `PT${round3(seconds)}S`

/** What follows a stream's prefix for a spliced break's ad slots. */
export const AD_PATH = "~ad/"

/** A codec string's four-character code, lowercased: `avc1` of `avc1.64001f`, `ec-3` of `ec-3`. */
export const fourccOf = (codec: string) => codec.trim().split(".")[0]!.toLowerCase()

const FAMILIES: ReadonlyMap<string, string> = new Map([["avc3", "avc1"], ["hev1", "hvc1"]])

/**
 * The decoder family of one codec string: its four-character code, with `avc3` as `avc1` and `hev1` as `hvc1`, which
 * differ only in where the parameter sets travel, and `mp4a` by its object type, every AAC (`mp4a.40.*`) as `aac`. A player's buffer decodes any profile or level of the family it was
 * opened for; another family needs its own pipeline.
 */
export const codecFamilyOf = (codec: string): string => {
  const fourcc = fourccOf(codec)
  if (fourcc === "mp4a") return /^mp4a\.40(\.|$)/i.test(codec.trim()) ? "aac" : codec.trim().split(".").slice(0, 2).join(".").toLowerCase()
  return FAMILIES.get(fourcc) ?? fourcc
}

/**
 * The SCTE-35 `segmentation_event_id` of an overlay at `at` seconds, its millisecond wrapped to 32 bits, and the
 * `availId` its tracking lists it under: epoch seconds on a live stream, seconds into a finished one.
 */
export const overlayIdOf = (at: number) => Math.round(at * 1000) % 2 ** 32

/** The index of the first of `starts` (seconds, ascending) a break at `at` lands on: the first starting at or after it, within `SNAP_SECONDS`; `-1` past the last. */
export const landingOf = (starts: ReadonlyArray<number>, at: number) => starts.findIndex((start) => start >= at - SNAP_SECONDS)

/** Where a break plays on a timeline, in seconds: from `out` until `back`, where the content resumes; `back` is `out` for one that inserts. */
export interface Span {
  readonly out: number
  readonly back: number
}

/**
 * Two breaks overlap when each starts before the other ends, within `SNAP_SECONDS`: back to back is not overlapping, nor
 * is an insert at the start or the return of another, nor two inserts at one point, as a pod's ads are.
 */
export const overlaps = (a: Span, b: Span) => a.out < b.back - SNAP_SECONDS && b.out < a.back - SNAP_SECONDS

export const breakIdOf = (stitch: number, k: number) => `${stitch}.${k}`

/** What a break is named in a manifest: its `EXT-X-DATERANGE` ID, its ad Period's id, its EventStream Event's message. */
export const markerIdOf = (breakId: string) => `cb-${breakId}`

/** The `EXT-X-DATERANGE` class of a spliced break's dates. */
export const AD_CLASS = "com.beeframe.ad"

/**
 * The `EXT-X-DATERANGE` class of an overlay: a non-linear ad over the content, which plays on beneath it, so no
 * interstitial; `X-ASSET-LIST` names the document of its creatives the player renders, `DURATION` how long.
 */
export const OVERLAY_CLASS = "com.beeframe.overlay"

/**
 * SVTA2053-2 Ad Creative Signaling of a spliced ad: the `EXT-X-DATERANGE` class whose `X-AD-CREATIVE-SIGNALING` is the
 * ad's slot as base64 JSON, and the EventStream scheme of the Event an MPD carries it by.
 */
export const CREATIVE_SIGNALING_CLASS = "urn:svta:advertising-wg:ad-creative-signaling"

/** The EventStream scheme a DASH ad Period's dates are an Event of. */
export const AD_SCHEME = "urn:com:beeframe:ad"

/** The manifests a break is written into. */
export type Format = "hls" | "dash"

/**
 * Which format carries each delivery, and why the other does not: an announced break is an `EXT-X-DATERANGE` the player
 * schedules itself, which an MPD has none of; a spliced one is ad segments in either.
 */
const DELIVERIES = {
  spliced: { hls: null, dash: null },
  interstitial: { hls: null, dash: "an interstitial break is announced with EXT-X-DATERANGE, which only HLS has; play the HLS stream, or state delivery spliced" },
  "interstitial-list": { hls: null, dash: "an interstitial-list break is announced with EXT-X-DATERANGE, which only HLS has; play the HLS stream, or state delivery spliced" },
  overlay: { hls: null, dash: "an overlay is announced with EXT-X-DATERANGE over content that plays on, and an MPD stitch replaces the content with an ad Period" },
  "creative-signaling": { hls: null, dash: null }
} satisfies Readonly<Record<BreakPlan["delivery"], Readonly<Record<Format, string | null>>>>

/** Why `format` cannot carry some of the `stitches`' deliveries, each reason once; empty when it can. */
export const deliveryRefusalsOf = (stitches: ReadonlyArray<Pick<BreakPlan, "delivery">>, format: Format): ReadonlyArray<string> =>
  [...new Set(stitches.flatMap(({ delivery }) => DELIVERIES[delivery][format] ?? []))]

/**
 * The fewest upstream segments whose EXTINFs cover `seconds`, and the seconds they cover.
 * @internal
 */
export const coverOf = (upstream: ReadonlyArray<number>, seconds: number) => {
  let replaced = 0
  let covered = 0
  while (replaced < upstream.length && covered < seconds - EPSILON) covered += upstream[replaced++]!
  return { replaced, covered }
}

/**
 * Segments of the median EXTINF enough to cover `seconds`, for a break planned before it is pinned to real ones.
 * @internal
 */
export const medianFilledOf = (extinfs: ReadonlyArray<number>, seconds: number): ReadonlyArray<number> => {
  const median = [...extinfs].sort((a, b) => a - b)[Math.floor(extinfs.length / 2)]!
  return Array<number>(Math.ceil(seconds / median) + 1).fill(median)
}

/**
 * Replace mode: the fewest upstream segments whose EXTINFs cover `seconds`, each slot served as the clip segments whose
 * running end lands nearest the slot's, at least one per slot and never rounding above `target`. Past the clip's end a
 * slot repeats its last piece.
 * @internal
 */
export const planBreak = (upstream: ReadonlyArray<number>, seconds: number, clip: ReadonlyArray<number>, target: number): Plan => {
  const { covered, replaced } = coverOf(upstream, seconds)
  const slots: Array<Slot> = []
  let next = 0
  let upEnd = 0
  let clipEnd = 0
  const pieceAt = (index: number) => Math.min(index, clip.length - 1)
  for (let index = 0; index < replaced; index++) {
    upEnd += upstream[index]!
    const pieces: Array<number> = []
    let taken = 0
    const following = () => clip[pieceAt(next)]!
    do {
      pieces.push(pieceAt(next))
      taken += following()
      clipEnd += following()
      next++
    } while (clipEnd + following() / 2 <= upEnd + EPSILON && Math.round(taken + following()) <= target)
    slots.push({ pieces, extinf: round3(taken) })
  }
  return {
    replaced,
    complete: covered >= seconds - EPSILON,
    fits: next <= clip.length,
    slotSeconds: round3(covered),
    clipSeconds: round3(clipEnd),
    returnShift: round3(clipEnd - covered),
    slots
  }
}

/**
 * The SCTE-35 splice_event_id of break `k` of stitch `stitch` among `stitches`: distinct across every stitch's breaks.
 * @internal
 */
export const spliceEventIdOf = (k: number, stitch: number, stitches: number) => k * stitches + stitch

/**
 * Break k starts `at + k * every` seconds in; from break `from`, every start up to `until`.
 * @internal
 */
export const breakTimes = (stitch: BreakSpec, from: number, until: number): ReadonlyArray<{ readonly k: number; readonly at: number }> => {
  const { at, every } = stitch
  if (every === null) return from === 0 && at <= until ? [{ k: 0, at }] : []
  const times = []
  for (let k = from; at + k * every <= until; k++) times.push({ k, at: at + k * every })
  return times
}

/**
 * RFC 8216bis 6.2.2: each DISCONTINUITY the stitch added that slid out of the window counts.
 * @internal
 */
export const discontinuitySequenceOf = (
  upstream: number,
  breaks: ReadonlyArray<{ readonly first: number; readonly replaced: number | null; readonly own: Break["own"] }>,
  firstMsn: number
): number =>
  breaks.reduce((sequence, { first, own, replaced }) =>
    sequence + (own.start && first < firstMsn ? 1 : 0) + (own.back && replaced !== null && first + replaced < firstMsn ? 1 : 0), upstream)

export const emptyStitchTrack = (stitches: number): StitchTrack => ({ starts: new Map(), next: Array<number>(stitches).fill(0), breaks: [], slid: 0 })

export interface PinnedTrack {
  readonly track: StitchTrack
  readonly dates: ReadonlyMap<string, BreakDates>
}

const covers = (durations: ReadonlyArray<number>, seconds: number) => coverOf(durations, seconds).covered >= seconds - EPSILON

/** A live track that will end: its final media sequence number, and each segment's EXTINF up to it. */
export interface Ending {
  readonly last: number
  readonly extinfOf: (msn: number) => number
}

export interface Noting {
  readonly track: StitchTrack
  readonly stitches: ReadonlyArray<BreakSpec>
  readonly segments: ReadonlyArray<Pick<Segment, "msn" | "extinf">>
  readonly endlist: boolean
  /** Where the track's first load starts on the stream's timeline; `undefined` past it. */
  readonly anchor: number | undefined
  /** DATERANGE values shared by every track of the stream. */
  readonly dates: ReadonlyMap<string, BreakDates>
  /** A break whose return would not be listed by the end is not started; `undefined` for a track that will not end. */
  readonly ending: Ending | undefined
  /** The bounds this noting is held to; `HORIZON` and `DATES_KEPT` are what each means. */
  readonly horizon: number
  readonly datesKept: number
}

interface Working {
  readonly noting: Noting
  readonly starts: Map<number, number>
  readonly next: Array<number>
  breaks: Array<Break & { readonly durations: Array<number> }>
  slid: number
  readonly dates: Map<string, BreakDates>
}

/** Seconds each listed segment starts at on the stream's timeline; returns where the last one ends. A reload gap longer than the window extrapolates from the first EXTINF. */
const placeStarts = ({ noting: { anchor, endlist, horizon, segments }, starts }: Working): number => {
  const known = segments.findIndex(({ msn }) => starts.has(msn))
  let start: number
  if (known !== -1) start = starts.get(segments[known]!.msn)! - sum(segments.slice(0, known).map(({ extinf }) => extinf))
  else if (starts.size === 0) start = anchor ?? (endlist ? 0 : -sum(segments.map(({ extinf }) => extinf)))
  else {
    const latest = Math.max(...starts.keys())
    start = starts.get(latest)! + (segments[0]!.msn - latest) * segments[0]!.extinf
  }
  for (const { extinf, msn } of segments) {
    if (!starts.has(msn)) starts.set(msn, start)
    start = starts.get(msn)! + extinf
  }
  for (const msn of starts.keys()) if (msn < segments[0]!.msn - horizon) starts.delete(msn)
  return start
}

const completeBreaks = ({ breaks, noting: { segments, stitches } }: Working, extinfs: ReadonlyMap<number, number>) => {
  const head = segments[0]!
  for (const each of breaks) {
    const seconds = stitches[each.stitch]!.duration
    while (!covers(each.durations, seconds)) {
      const msn = each.first + each.durations.length
      const extinf = extinfs.get(msn) ?? (msn < head.msn ? head.extinf : undefined)
      if (extinf === undefined) break
      each.durations.push(extinf)
    }
  }
}

const datesIn = (dates: ReadonlyMap<string, BreakDates>, datesKept: number) => {
  const kept = new Bounded<string, BreakDates>({ capacity: datesKept })
  for (const [id, each] of dates) kept.set(id, each)
  return kept
}

const shareDates = ({ dates }: Working, id: string) => {
  if (!dates.has(id)) dates.set(id, { startDate: null, duration: null, pts: null })
}

/**
 * An HLS break's span runs through its return segment, whose tags close it, so no other break starts there, except the
 * next of its pod — one planned to start where it is planned to end — which shares those tags; an incomplete one runs on.
 */
const heldOf = ({ noting: { segments }, starts }: Working, extinfs: ReadonlyMap<number, number>, first: number, durations: ReadonlyArray<number>, seconds: number, podded: boolean): Span => {
  const out = starts.get(first) ?? -Infinity
  if (!covers(durations, seconds)) return { out, back: Infinity }
  const { covered, replaced } = coverOf(durations, seconds)
  return { out, back: out + covered + (podded ? 0 : (extinfs.get(first + replaced) ?? segments[0]!.extinf)) }
}

const listedFrom = (extinfs: ReadonlyMap<number, number>, first: number, seconds: number) => {
  const listed: Array<number> = []
  for (let msn = first; extinfs.has(msn); msn++) listed.push(extinfs.get(msn)!)
  return [...listed, ...medianFilledOf(listed.length === 0 ? [...extinfs.values()] : listed, seconds)]
}

const overlapsPinned = (working: Working, extinfs: ReadonlyMap<number, number>, first: number, seconds: number, at: number) => {
  const { breaks, noting: { stitches } } = working
  const span = heldOf(working, extinfs, first, listedFrom(extinfs, first, seconds), seconds, false)
  return breaks.some((earlier) => {
    const stitch = stitches[earlier.stitch]!
    const podded = Math.abs(stitch.at + earlier.k * (stitch.every ?? 0) + stitch.duration - at) <= SNAP_SECONDS
    return overlaps(span, heldOf(working, extinfs, earlier.first, earlier.durations, stitch.duration, podded))
  })
}

const pastEnd = ({ noting: { ending } }: Working, first: number, seconds: number) => {
  if (ending === undefined) return false
  let msn = first
  for (let covered = 0; covered < seconds - EPSILON; msn++) covered += ending.extinfOf(msn)
  return msn > ending.last
}

const pinNew = (working: Working, edge: number, extinfs: ReadonlyMap<number, number>) => {
  const { breaks, next, noting: { segments, stitches }, starts } = working
  const head = segments[0]!
  const overdue = starts.get(head.msn)! - head.extinf + SNAP_SECONDS
  const landings = segments.map(({ msn }) => starts.get(msn)!)
  stitches.forEach((stitch, index) => {
    for (const { at, k } of breakTimes(stitch, next[index]!, edge)) {
      const found = segments[landingOf(landings, at)]
      if (found === undefined) break
      next[index] = k + 1
      if ((found === head && at <= overdue) || overlapsPinned(working, extinfs, found.msn, stitch.duration, at) || pastEnd(working, found.msn, stitch.duration)) continue
      const id = breakIdOf(index, k)
      breaks.push({ id, stitch: index, k, first: found.msn, durations: [], own: { start: true, back: true } })
      shareDates(working, id)
      completeBreaks(working, extinfs)
    }
  })
}

const forgetSlid = (working: Working, oldest: number) => {
  working.breaks = working.breaks.filter((each) => {
    if (each.first + each.durations.length >= oldest) return true
    working.slid += (each.own.start ? 1 : 0) + (each.own.back && covers(each.durations, working.noting.stitches[each.stitch]!.duration) ? 1 : 0)
    return false
  })
}

/**
 * Break k begins at the first segment starting at or after its time (`landingOf`) and replaces segments until their EXTINFs
 * cover it. A break that `overlaps` one pinned before it, each held through its return segment unless it is the next of
 * its pod, or that would begin at a
 * segment that slid out unseen is skipped.
 */
export const noteStitches = (noting: Noting): PinnedTrack => {
  const { dates, segments, track } = noting
  const [head] = segments
  if (head === undefined) return { track, dates }
  const working: Working = {
    noting,
    starts: new Map(track.starts),
    next: [...track.next],
    breaks: track.breaks.map((each) => ({ ...each, durations: [...each.durations] })),
    slid: track.slid,
    dates: datesIn(dates, noting.datesKept)
  }
  const edge = placeStarts(working)
  const extinfs = new Map(segments.map(({ extinf, msn }) => [msn, extinf]))
  completeBreaks(working, extinfs)
  pinNew(working, edge, extinfs)
  working.breaks.sort((a, b) => a.first - b.first)
  completeBreaks(working, extinfs)
  forgetSlid(working, head.msn - noting.horizon)
  return { track: { starts: working.starts, next: working.next, breaks: working.breaks, slid: working.slid }, dates: working.dates }
}
