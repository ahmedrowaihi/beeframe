import { type Result } from "beeframe/base/Result"
import { EPSILON, round3, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { base64Of } from "beeframe/base/Bytes"
import { Element, type Node } from "@xmldom/xmldom"
import { SCTE35_SCHEMES } from "beeframe/scte35"
import type { BreakPlan } from "beeframe/breaks/Plan"
import { AD_PATH, AD_SCHEME, breakIdOf, breakTimes, coverOf, isoDurationOf, landingOf, markerIdOf, overlaps, SNAP_SECONDS, spliceEventIdOf } from "beeframe/breaks/Domain"
import { type AdAsset, type ClipCodec, clipCodecOf, unmatchedOf } from "beeframe/breaks/Clips"
import type { TrackName } from "beeframe/breaks/Hls"
import { childrenOf, DASH_TIMESCALE_DEFAULT, eventsOf, mpdRootOf, periodsOf, secondsOf } from "beeframe/breaks/Mpd"
import { breakSectionsOf } from "beeframe/breaks/Scte35"
import { type CueFlaws, framedWith } from "./Scte35.ts"
import type { Marker, StitchClock } from "./StitchClock.ts"
import {
  appendedTo,
  chainAt,
  type Clock,
  clockOf,
  createIn,
  descendantsOf,
  expand,
  inherited,
  isTrickMode,
  type Listed,
  mainOf,
  namespacesOf,
  numberedFrom,
  parsedElement,
  serializer,
  timelineOf,
  timingOf,
  trackOf,
  writeTimeline
} from "./MpdWalk.ts"

/** A live break is pinned once due within this many segments of the listed edge (DASH-IF Timing Model 13.6.3's "a few"), so its Periods are announced before their media is available. */
export const LOOKAHEAD_SEGMENTS = 3

/** A static MPD has no wall clock: its break dates count from its presentation's zero. */
const PRESENTATION_EPOCH_MS = 0
const SCTE35_NS = "http://www.scte.org/schemas/35/2016"
/** ISO/IEC 23009-1 AdaptationSet children that follow InbandEventStream. */
const AFTER_INBAND = new Set(["Switching", "RandomAccess", "GroupLabel", "Label", "ProducerReferenceTime", "ContentPopularityRate", "Resync", "Accessibility", "Role", "Rating", "Viewpoint", "ContentComponent", "BaseURL", "SegmentBase", "SegmentList", "SegmentTemplate", "Representation"])

export interface DashBreak {
  /** `<stitch index>.<k>` */
  readonly id: string
  readonly stitch: number
  readonly k: number
  /** MPD timeline seconds where the ad Period starts and where upstream resumes. */
  readonly out: number
  readonly back: number
  /** Per track, the run's segment n of the break's first ad segment and of the return, once numbered. */
  readonly markers: Readonly<Partial<Record<TrackName, { readonly from: number | null; readonly to: number | null }>>>
  /** The track of each clip rendition the ad Period lists, by `<clip stream>/<its id in the clip MPD>`. */
  readonly tracks: ReadonlyMap<string, TrackName>
  /** The id the return Period was first served with. */
  readonly returnId: string | null
  /** Seconds: upstream's sample time at the break through the Period it splits; the SCTE-35 pts_time before ticks. */
  readonly pts: number | null
  /** Seconds: upstream's main segment at the break. */
  readonly segment: number
}

export interface DashStitch {
  readonly breaks: ReadonlyArray<DashBreak>
  readonly next: ReadonlyArray<number>
}

export interface MpdStitching {
  readonly state: DashStitch
  readonly clock: StitchClock
  readonly stitches: ReadonlyArray<BreakPlan>
  readonly flaws: CueFlaws
  /** Per stitch, each clip stream's codec and where its media is. */
  readonly clips: ReadonlyArray<ReadonlyArray<{ readonly codec: ClipCodec; readonly asset: AdAsset }>>
  /** The BaseURL an ad Period's clip stream is served under. */
  readonly baseOf: (breakId: string, stream: number) => string
  /** Where a live stream will end on the MPD timeline, `undefined` when it will not: a break whose return has no segment by then is not started. */
  readonly ends: number | undefined
  /** Upstream segments carry SCTE-35 emsg boxes, so every video AdaptationSet declares them. */
  readonly inband: boolean
  /** Segment indices one timeline expands to at most; `LISTED_MAX` is the default a deployment moves. */
  readonly listedMax: number
  /** Segments of lookahead before a break's Period is pinned; `LOOKAHEAD_SEGMENTS` is the default a deployment moves. */
  readonly lookahead: number
}

export interface Pinning {
  readonly state: DashStitch
  readonly origin: StitchClock["origin"]
}

interface Splicing {
  /** The latest break the served MPD lists. */
  readonly spliced: DashBreak | null
  readonly state: DashStitch
  /** A splice_info_section was written, so the scenario's SCTE-35 faults shaped this copy. */
  readonly signalled: boolean
}

type Pinned = Omit<DashBreak, "tracks" | "returnId" | "pts"> & { readonly tracks: Map<string, TrackName>; returnId: string | null; pts: number | null }

const TRACKS = ["video", "audio"] as const

/** Where under a prefix a break's ad files for clip stream `stream` are served, the `baseOf` a stitcher under `AD_PATH` states. */
export const dashAdPathOf = (breakId: string, stream: number) => `${AD_PATH}${breakId}/${stream}/`

const DASH_AD = new RegExp(`^${AD_PATH}([^/]+)/(\\d+)/([^/]+)$`)

/** The break, clip stream and file a path under `dashAdPathOf` names, or `null`. */
export const dashAdOf = (path: string): { readonly breakId: string; readonly stream: number; readonly file: string } | null => {
  const [, breakId, stream, file] = DASH_AD.exec(path) ?? []
  return file === undefined ? null : { breakId: breakId!, stream: Number(stream), file }
}

export const emptyDashStitch = (stitches: number): DashStitch => ({ breaks: [], next: Array<number>(stitches).fill(0) })

/** The track a break is marked on: video, unless the ad Period lists only audio. */
export const markedTrackOf = (each: DashBreak): TrackName => {
  const tracks = [...each.tracks.values()]
  return tracks.includes("audio") && !tracks.includes("video") ? "audio" : "video"
}

export const markerOf = (each: DashBreak, track: TrackName): Marker => {
  const { from = null, to = null } = each.markers[track] ?? {}
  return { break: each.id, track, from, to }
}

export const markersOf = (state: DashStitch | null): ReadonlyArray<Marker> =>
  (state?.breaks ?? []).flatMap((each) => TRACKS.flatMap((track) => (each.markers[track] === undefined ? [] : [markerOf(each, track)])))

interface ClipSets {
  readonly namespaces: string
  readonly sets: ReadonlyMap<string, string>
}

const clipSets = new WeakMap<AdAsset, ClipSets | null>()

const clipSetsOf = (asset: AdAsset | undefined): ClipSets | null => {
  if (asset === undefined) return null
  const known = clipSets.get(asset)
  if (known !== undefined) return known
  const parsed = mpdRootOf(asset.manifest("dash"))
  const root = parsed.ok ? parsed.value : null
  const sets = new Map<string, string>()
  for (const set of root === null ? [] : childrenOf(root, "Period").slice(0, 1).flatMap((period) => childrenOf(period, "AdaptationSet"))) {
    const track = trackOf(set)
    if (track !== null && !sets.has(track)) sets.set(track, serializer.serializeToString(set))
  }
  const found = root === null ? null : { namespaces: namespacesOf(root), sets }
  clipSets.set(asset, found)
  return found
}

const mainRepresentationOf = (period: Element) => {
  const sets = childrenOf(period, "AdaptationSet")
  const set = mainOf(sets.filter((each) => trackOf(each) === "video")) ?? mainOf(sets.filter((each) => trackOf(each) === "audio"))
  return set === undefined ? undefined : childrenOf(set, "Representation")[0]
}

/** SCTE 214-1 7.7.3: an upstream video AdaptationSet whose segments may carry SCTE-35 emsg declares the scheme. */
const declareInband = (root: Element) => {
  for (const { element } of periodsOf(root)) {
    for (const set of childrenOf(element, "AdaptationSet")) {
      if (trackOf(set) !== "video" || childrenOf(set, "InbandEventStream").some((each) => each.getAttribute("schemeIdUri") === SCTE35_SCHEMES.inband)) continue
      const declared = createIn(root, "InbandEventStream")
      declared.setAttribute("schemeIdUri", SCTE35_SCHEMES.inband)
      declared.setAttribute("value", "")
      let before: Node | null = set.firstChild
      while (before !== null && !(before instanceof Element && AFTER_INBAND.has(before.localName ?? ""))) before = before.nextSibling
      set.insertBefore(declared, before)
    }
  }
}

/** The segments the main video AdaptationSet, else the audio one, lists now, on the MPD timeline. */
const mainSegmentsOf = (root: Element, clock: Clock, listedMax: number): Array<{ readonly start: number; readonly end: number }> => {
  const segments: Array<{ readonly start: number; readonly end: number }> = []
  for (const { element, end, start } of periodsOf(root)) {
    const representation = mainRepresentationOf(element)
    if (representation === undefined) continue
    const chain = chainAt(representation)
    const { mediaTime, offset, timescale } = timingOf(chain, start)
    const until = Math.min(end ?? Infinity, clock.dynamic ? clock.now : Infinity)
    const timeline = timelineOf(chain)
    if (timeline !== undefined) {
      for (const { d, t } of expand(timeline, { start: clock.dynamic ? mediaTime(clock.now - clock.depth) : -Infinity, end: mediaTime(until) }, listedMax)) {
        const from = start + (t - offset) / timescale
        if (from + d / timescale <= until + SNAP_SECONDS) segments.push({ start: from, end: from + d / timescale })
      }
      continue
    }
    const duration = Number(inherited(chain, "duration")) / timescale
    if (!(duration > 0) || !Number.isFinite(until)) continue
    const last = Math.floor((until - start) / duration + EPSILON) - 1
    for (let index = numberedFrom(last, { start, duration, clock }, listedMax); index <= last; index++) segments.push({ start: start + index * duration, end: start + (index + 1) * duration })
  }
  return segments.sort((a, b) => a.start - b.start)
}

/**
 * Pins breaks on the run's timeline (0 s is the end of the last main segment its first load listed; static: the first
 * segment), once due within a few segments of the listed edge (DASH-IF Timing Model 13.6.3), each where it lands
 * (`landingOf`) unless it `overlaps` one pinned before it.
 */
const pinBreaks = ({ clock, ends, listedMax, lookahead, state, stitches }: MpdStitching, root: Element, now: number, wall: Clock): Pinning => {
  const segments = mainSegmentsOf(root, wall, listedMax)
  const last = segments.at(-1)
  if (last === undefined) return { state, origin: clock.origin }
  const { dynamic } = wall
  const epochMs = wall.dynamic ? wall.availabilityStartMs : PRESENTATION_EPOCH_MS
  const update = secondsOf(root.getAttribute("minimumUpdatePeriod"))
  if (dynamic && update !== null && update > last.end - last.start + EPSILON) root.setAttribute("minimumUpdatePeriod", isoDurationOf(last.end - last.start))
  const origin = clock.origin ?? { at: now, date: epochMs + (dynamic ? last.end : segments[0]!.start) * 1000 }
  const zero = origin.date === null ? 0 : (origin.date - epochMs) / 1000
  const edge = Math.max(last.start + SNAP_SECONDS, dynamic ? last.end + lookahead * (last.end - last.start) : -Infinity)
  const next = [...state.next]
  const breaks = [...state.breaks]
  const starts = segments.map(({ start }) => start)
  stitches.forEach((stitch, index) => {
    for (const { at, k } of breakTimes(stitch, next[index]!, edge - zero)) {
      const due = zero + at
      const listed = segments[landingOf(starts, due)]
      const duration = (listed ?? last).end - (listed ?? last).start
      next[index] = k + 1
      const out = listed?.start ?? last.end + Math.max(0, Math.ceil((due - SNAP_SECONDS - last.end) / duration)) * duration
      if (dynamic && out < last.end - SNAP_SECONDS) continue
      const back = out + round3(coverOf(Array<number>(Math.ceil(stitch.duration / duration) + 1).fill(duration), stitch.duration).covered)
      if (breaks.some((earlier) => overlaps({ out, back }, earlier))) continue
      if (ends !== undefined && back + duration > ends + SNAP_SECONDS) continue
      breaks.push({ id: breakIdOf(index, k), stitch: index, k, out: round3(out), back: round3(back), markers: {}, tracks: new Map(), returnId: null, pts: null, segment: round3(duration) })
    }
  })
  return { state: { breaks: breaks.sort((a, b) => a.out - b.out), next }, origin }
}

interface Cut {
  /** Where the Period the piece copies starts. */
  readonly period: number
  readonly from: number
  readonly to: number
  /** Where the next piece starts: an Event at or after it belongs there. */
  readonly next: number
  readonly window: Clock
  /** Segment indices one timeline expands to at most, as `MpdStitching` carries it. */
  readonly listedMax: number
}

const templateCut = (template: Element, { from, listedMax, period, to, window }: Cut) => {
  const shift = from - period
  const chain = template.parentNode instanceof Element ? chainAt(template.parentNode) : [template]
  const { mediaTime, startNumber, timescale } = timingOf(chain, period)
  const own = (name: string) => template.getAttribute(name) !== null
  const attributes: Array<readonly [string, string]> = []
  const timeline = childrenOf(template, "SegmentTimeline")[0]
  let segments: ReadonlyArray<{ readonly t: number; readonly d: number }> = []
  let listed: ReadonlyArray<{ readonly t: number; readonly d: number }> = []
  let offsetAtFrom = Math.round(mediaTime(from))
  if (timeline !== undefined) {
    listed = expand(timeline, { start: window.dynamic ? mediaTime(window.now - window.depth) : -Infinity, end: mediaTime(Math.min(to, window.dynamic ? window.now : Infinity)) }, listedMax)
    const first = listed.findIndex(({ d, t }) => t + d > mediaTime(from))
    segments = listed.filter(({ d, t }) => t + d > mediaTime(from) && t < mediaTime(to))
    const aligned = segments[0]
    if (aligned !== undefined && Math.abs(aligned.t - mediaTime(from)) <= timescale / 1000) offsetAtFrom = aligned.t
    if ((inherited(chain, "media") ?? "").includes("$Number") && first !== 0) attributes.push(["startNumber", String(startNumber + (first === -1 ? listed.length : first))])
  }
  if (shift > 0 && (chain[0] === template || own("timescale") || own("presentationTimeOffset"))) attributes.push(["presentationTimeOffset", String(offsetAtFrom)])
  const duration = Number(inherited(chain, "duration")) / timescale
  if (timeline === undefined && shift > 0 && (own("duration") || own("startNumber")) && duration > 0) {
    attributes.push(["startNumber", String(startNumber + Math.round(shift / duration))])
  }
  let state: Listed | null = null
  if (timeline !== undefined) {
    if (segments.length > 0) state = "listed"
    else state = listed.some(({ d, t }) => t + d > mediaTime(from)) ? "empty" : "future"
  } else if (own("duration") && duration > 0) {
    state = !window.dynamic || from + duration <= window.now + EPSILON ? "listed" : "future"
  }
  const apply = () => {
    for (const [name, value] of attributes) template.setAttribute(name, value)
    if (timeline !== undefined) writeTimeline(timeline, segments)
  }
  return { state, apply }
}

const eventsCut = (piece: Element, { from, next, period }: Cut) => {
  const shift = from - period
  for (const stream of childrenOf(piece, "EventStream")) {
    const { events, timescale } = eventsOf(stream, period)
    for (const { at, element: event, time } of events) {
      if ((shift > 0 && at < from) || at >= next) stream.removeChild(event)
      else if (shift > 0) event.setAttribute("presentationTime", String(time - Math.round(shift * timescale)))
    }
  }
}

/**
 * Cuts a Period copy to [from, to) of the MPD timeline, every sample where it was: @presentationTimeOffset moves with the
 * start (DASH-IF Timing Model 9.1), @startNumber to the first segment kept, and each Event stays in the piece its start falls in.
 */
const cut = (piece: Element, options: Cut): Listed => {
  const { from, period, to } = options
  const edits = descendantsOf(piece, "SegmentTemplate").map((template) => templateCut(template, options))
  for (const { apply } of edits) apply()
  eventsCut(piece, options)
  if (from > period || piece.getAttribute("start") === null) piece.setAttribute("start", isoDurationOf(from))
  if (piece.getAttribute("duration") !== null) {
    if (Number.isFinite(to)) piece.setAttribute("duration", isoDurationOf(to - from))
    else piece.removeAttribute("duration")
  }
  const states = edits.map(({ state }) => state)
  if (states.includes("future")) return "future"
  return states.includes("empty") ? "empty" : "listed"
}

interface AdPlacing {
  readonly root: Element
  readonly each: Pinned
  readonly stitching: MpdStitching
  /** Seconds into the break its segments are available until. */
  readonly until: number
  readonly clipSetOf: (stitch: number, stream: number, track: TrackName) => Element | undefined
}

/**
 * SCTE 214-1 7.7.2.1: one Event per splice_info_section, its id the splice_event_id, in a Binary element; the EventStream's
 * @presentationTimeOffset is the splice's sample time, so the Event starts with the ad Period.
 */
const scte35Events = (period: Element, { each, stitching: { flaws, stitches } }: AdPlacing, pts: number) => {
  const stitch = stitches[each.stitch]!
  const id = spliceEventIdOf(each.k, each.stitch, stitches.length)
  const stream = appendedTo(period, "EventStream")
  stream.setAttribute("schemeIdUri", SCTE35_SCHEMES.xmlBin)
  stream.setAttribute("timescale", String(TICKS_PER_SECOND))
  stream.setAttribute("presentationTimeOffset", String(Math.round(pts * TICKS_PER_SECOND)))
  const event = appendedTo(stream, "Event")
  event.setAttribute("presentationTime", String(Math.round(pts * TICKS_PER_SECOND)))
  event.setAttribute("duration", String(Math.round((each.back - each.out) * TICKS_PER_SECOND)))
  event.setAttribute("id", String(id))
  const document = period.ownerDocument!
  const signal = document.createElementNS(SCTE35_NS, "Signal")
  const binary = document.createElementNS(SCTE35_NS, "Binary")
  binary.textContent = base64Of(breakSectionsOf(stitch, framedWith(flaws), { id, start: pts, planned: stitch.duration, back: null }).out)
  signal.appendChild(binary)
  event.appendChild(signal)
}

const adEvents = (period: Element, { each, stitching: { stitches } }: AdPlacing) => {
  const stream = appendedTo(period, "EventStream")
  stream.setAttribute("schemeIdUri", AD_SCHEME)
  stream.setAttribute("timescale", "1000")
  const event = appendedTo(stream, "Event")
  event.setAttribute("presentationTime", "0")
  event.setAttribute("duration", String(Math.round((each.back - each.out) * 1000)))
  event.setAttribute("id", String(spliceEventIdOf(each.k, each.stitch, stitches.length)))
  event.textContent = markerIdOf(each.id)
}

/** Keeps the clip segments that end by the return and by `until`; whether any is left. */
const adTimelinesCut = (copy: Element, { each, stitching, until }: AdPlacing, clip: { readonly stream: number; readonly track: TrackName }) => {
  let available = true
  for (const template of descendantsOf(copy, "SegmentTemplate")) {
    const timescale = Number(template.getAttribute("timescale") ?? DASH_TIMESCALE_DEFAULT)
    const timeline = childrenOf(template, "SegmentTimeline")[0]
    if (timeline !== undefined) {
      const kept = expand(timeline, { start: 0, end: Infinity }, stitching.listedMax).filter(({ d, t }) => t + d <= Math.min(each.back - each.out, until) * timescale + EPSILON)
      available &&= kept.length > 0
      writeTimeline(timeline, kept)
    }
  }
  for (const representation of childrenOf(copy, "Representation")) each.tracks.set(`${clip.stream}/${representation.getAttribute("id")}`, clip.track)
  return available
}

/** The clip's AdaptationSet standing in for an upstream one, with its Role and lang; `null` when none can. */
const adSetOf = (placing: AdPlacing, set: Element, added: Set<number>, id: number) => {
  const { clipSetOf, each, root, stitching } = placing
  const streams = stitching.clips[each.stitch] ?? []
  const track = trackOf(set)
  if (track === null || isTrickMode(set)) return null
  const codecs = set.getAttribute("codecs") ?? childrenOf(set, "Representation")[0]?.getAttribute("codecs") ?? null
  if (stitching.stitches[each.stitch]!.clip === null && unmatchedOf(track, codecs) !== null) return null
  const stream = track === "audio" ? 0 : Math.max(0, streams.findIndex(({ codec }) => codec === clipCodecOf(codecs)))
  if (streams[stream] === undefined || (track === "video" && added.has(stream))) return null
  const copy = clipSetOf(each.stitch, stream, track)
  if (copy === undefined) return null
  if (track === "video") added.add(stream)
  copy.setAttribute("id", String(id))
  const first = childrenOf(copy, "Representation")[0] ?? null
  for (const role of childrenOf(set, "Role")) copy.insertBefore(role.cloneNode(true), first)
  const base = createIn(root, "BaseURL")
  base.textContent = stitching.baseOf(each.id, stream)
  copy.insertBefore(base, first)
  const lang = set.getAttribute("lang")
  if (lang !== null) copy.setAttribute("lang", lang)
  return { copy, stream, track }
}

/**
 * A break's sample time through the Period it splits, before that Period is cut: the main Representation's S@t at the
 * break, or its last listed S continued to it; without a SegmentTimeline, the template's own mapping.
 */
const spliceTimeOf = ({ element, start }: ReturnType<typeof periodsOf>[number], out: number, listedMax: number): number | null => {
  const representation = mainRepresentationOf(element)
  if (representation === undefined) return null
  const chain = chainAt(representation)
  const { mediaTime, timescale } = timingOf(chain, start)
  const at = mediaTime(out)
  const timeline = timelineOf(chain)
  const last = (timeline === undefined ? [] : expand(timeline, { start: at - timescale, end: at + timescale }, listedMax)).findLast(({ t }) => t <= at + SNAP_SECONDS * timescale)
  const time = last === undefined ? at : last.t + Math.round((at - last.t) / last.d) * last.d
  return (Math.abs(time - at) <= SNAP_SECONDS * timescale ? time : at) / timescale
}

/** An ad Period at the break: per upstream video or audio AdaptationSet, the clip's set of its codec family; with `signal`, an EventStream. */
const adPeriodOf = (host: ReturnType<typeof periodsOf>[number], placing: AdPlacing) => {
  const { each, root, stitching } = placing
  const period = createIn(root, "Period")
  period.setAttribute("id", markerIdOf(each.id))
  period.setAttribute("start", isoDurationOf(each.out))
  const { signal } = stitching.stitches[each.stitch]!
  if (signal === "daterange") adEvents(period, placing)
  if (signal === "scte35" && each.pts !== null) scte35Events(period, placing, each.pts)
  const added = new Set<number>()
  let available = true
  for (const set of childrenOf(host.element, "AdaptationSet")) {
    const clip = adSetOf(placing, set, added, childrenOf(period, "AdaptationSet").length)
    if (clip === null) continue
    const trimmed = adTimelinesCut(clip.copy, placing, clip)
    available &&= trimmed
    period.appendChild(clip.copy)
  }
  return { element: period, available: available && childrenOf(period, "AdaptationSet").length > 0, signalled: signal === "scte35" && each.pts !== null }
}

interface Placed {
  readonly start: number
  readonly end: number
  readonly element: Element
  readonly state: Listed
  readonly break: Pinned | null
  readonly returns: Pinned | null
}

/** Upstream up to the first break the Period overlaps and from each return, left out once behind the time-shift buffer. */
const piecesOf = (
  { element, end, start }: ReturnType<typeof periodsOf>[number],
  { breaks, listedMax, namespaces, oldest, window }: {
    readonly breaks: ReadonlyArray<Pinned>
    readonly namespaces: string
    readonly oldest: number
    readonly window: Clock
    readonly listedMax: number
  }
): ReadonlyArray<Placed> => {
  const until = end ?? Infinity
  const pieces: Array<{ readonly from: number; readonly to: number; readonly after: Pinned | null }> = []
  let cursor = start
  let after: Pinned | null = null
  for (const each of breaks) {
    if (each.back <= start || each.out >= until) continue
    if (each.out > cursor) pieces.push({ from: cursor, to: each.out, after })
    cursor = Math.max(cursor, each.back)
    after = each
  }
  if (cursor < until) pieces.push({ from: cursor, to: until, after })
  const kept = pieces.filter(({ to }) => to > oldest)
  const xml = kept.some(({ from }) => from !== start) ? serializer.serializeToString(element) : null
  return kept.flatMap(({ after: prior, from, to }): Array<Placed> => {
    const own = from === start
    let piece: typeof element | undefined
    if (own) piece = element
    else if (xml !== null) piece = parsedElement(xml, namespaces)
    if (piece === undefined) return []
    if (!own) piece.setAttribute("id", prior!.returnId ?? `${element.getAttribute("id") ?? "live"}-${markerIdOf(prior!.id)}`)
    const next = pieces[pieces.findIndex((each) => each.from === from) + 1]?.from ?? Infinity
    const state = !own || to !== until ? cut(piece, { period: start, from, to, next, window, listedMax }) : "listed"
    return [{ start: from, end: to, element: piece, state, break: null, returns: own ? null : prior }]
  })
}

/**
 * Splits each Period around the breaks it overlaps (DASH-IF IOP Part 5): upstream up to the first break, a copy from each
 * return, and an ad Period per break. A Period is listed once every track has a segment available. Returns the latest break listed.
 */
const splicePeriods = (stitching: MpdStitching, root: Element, window: Clock): Splicing => {
  const periods = periodsOf(root)
  const { dynamic } = window
  const oldest = window.dynamic ? window.now - window.depth : -Infinity
  const behind = stitching.state.breaks.findLastIndex((each) => each.back <= oldest)
  const pinned = stitching.state.breaks.slice(Math.max(0, behind)).map((each): Pinned => ({ ...each, tracks: new Map(each.tracks) }))
  const state = { breaks: pinned, next: stitching.state.next }
  const breaks = pinned.filter((each) => periods.some(({ end, start }) => each.out < (end ?? Infinity) && each.back > start))
  if (breaks.length === 0) return { spliced: null, state, signalled: false }
  const clipSetOf = (stitch: number, stream: number, track: TrackName) => {
    const clip = clipSetsOf(stitching.clips[stitch]?.[stream]?.asset)
    const xml = clip?.sets.get(track)
    return clip === null || xml === undefined ? undefined : parsedElement(xml, clip.namespaces)
  }
  const hostOf = (each: Pinned) => [...periods].reverse().find(({ start }) => start <= each.out + SNAP_SECONDS) ?? periods[0]!
  for (const each of breaks) if (each.pts === null && stitching.stitches[each.stitch]!.signal === "scte35") each.pts = spliceTimeOf(hostOf(each), each.out, stitching.listedMax)
  const placed = periods.flatMap((period) => piecesOf(period, { breaks, namespaces: namespacesOf(root), oldest, window, listedMax: stitching.listedMax }))
  const signalled = new Set<Element>()
  for (const each of breaks) {
    if (each.back <= oldest) continue
    const ad = adPeriodOf(hostOf(each), { root, each, stitching, until: window.dynamic ? window.now - each.out : Infinity, clipSetOf })
    if (ad.signalled) signalled.add(ad.element)
    placed.push({ start: each.out, end: each.back, element: ad.element, state: ad.available ? "listed" : "future", break: each, returns: null })
  }
  placed.sort((a, b) => a.start - b.start)
  const pending = placed.findIndex(({ state }) => state === "future")
  const shown = (pending === -1 ? placed : placed.slice(0, pending)).filter(({ state }) => state === "listed")
  if (dynamic && pending !== -1) shown.at(-1)?.element.removeAttribute("duration")
  for (const { element, returns } of shown) if (returns !== null) returns.returnId ??= element.getAttribute("id")
  const anchor = periods.at(-1)!.element.nextSibling
  for (const { element } of periods) root.removeChild(element)
  for (const { element } of shown) root.insertBefore(element, anchor)
  return { spliced: [...shown].reverse().find((each) => each.break !== null)?.break ?? null, state, signalled: shown.some(({ element }) => signalled.has(element)) }
}

/**
 * What splicing an MPD's ad Periods in left: the run's break state, to thread with `origin` into the next refresh or a
 * break may change id or move mid-stream; the latest break the MPD lists; and whether it signalled one in band.
 */
export interface StitchedMpd extends Pinning {
  readonly spliced: DashBreak | null
  readonly signalled: boolean
}

/**
 * `root` at epoch ms `now` with its ad Periods spliced in, in place: declared in band, pinned, split around, and emptied
 * Periods left out. Fails on a dynamic MPD with no clock to read. Links stay as named.
 */
export const stitchMpd = (root: Element, stitching: MpdStitching, now: number): Result<StitchedMpd, string> => {
  const clock = clockOf(root, now)
  if (!clock.ok) return clock
  if (stitching.inband) declareInband(root)
  const pinned = pinBreaks(stitching, root, now, clock.value)
  const split = splicePeriods({ ...stitching, state: pinned.state }, root, clock.value)
  withoutEmptyPeriods(root)
  return { ok: true, value: { state: split.state, origin: pinned.origin, spliced: split.spliced, signalled: split.signalled } }
}

/** A SegmentTimeline needs an S (ISO/IEC 23009-1 schema): a Period a fault emptied is left out, and a last Period left open. */
export const withoutEmptyPeriods = (root: Element) => {
  const periods = childrenOf(root, "Period")
  const empty = periods.filter((period) => descendantsOf(period, "SegmentTimeline").some((timeline) => childrenOf(timeline, "S").length === 0))
  if (empty.length === 0 || empty.length === periods.length) return
  const last = periods.at(-1)!
  for (const period of empty) root.removeChild(period)
  if (empty.includes(last) && root.getAttribute("type") === "dynamic") childrenOf(root, "Period").at(-1)?.removeAttribute("duration")
}
