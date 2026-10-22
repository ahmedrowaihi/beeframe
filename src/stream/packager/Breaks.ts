import { type Result } from "beeframe/base/Result"
import { round3, sum, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { base64Of, bytesOfBase64 } from "beeframe/base/Bytes"
import { codecFamilyOf, DATES_KEPT, overlaps, overlayIdOf, type PinnedTrack, SNAP_SECONDS } from "beeframe/breaks/Domain"
import { bodyOf, codecKindOf, crOf, groupsOf, HORIZON, listedOf, type Playlist, parsedOf, segmentsIn, segmentsOf } from "beeframe/breaks/Hls"
import { insertedMediaPlaylist, insertedRefusalsOf, pinnedTo, relativeUrlOf, type ServedAd, splicedMediaPlaylist, splicedRefusalsOf } from "beeframe/breaks/HlsSplice"
import { stitchMediaPlaylist } from "beeframe/breaks/HlsStitch"
import type { BreakPlan } from "beeframe/breaks/Plan"
import { decodeCue, encodeCue, SCTE35_SCHEMES, ticks } from "beeframe/scte35"
import { scteVariablesOf } from "beeframe/scte35/Segmentation"
import type { CueBreak } from "beeframe/breaks/Cues"
import { TaggedError } from "beeframe/gen/Gen"
import type { IndexedSegment, SegmentIndex, TimedEvent } from "./Engine.ts"

/**
 * One ad break a deployment decided on, and where the player fetches the ad.
 *
 * This origin announces breaks and serves no ad bytes: the URL is the ad's own, wherever its packager
 * put it, and the player loads it beside the primary timeline. One field for both forms, since
 * `delivery` already says which tag names it — `X-ASSET-URI` and `X-ASSET-LIST` are mutually exclusive.
 */
export interface PlannedBreak {
  readonly plan: BreakPlan
  readonly asset: string
  /**
   * The ad `delivery: "spliced"` plays, already packaged at its own absolute URLs; left out by the
   * announced forms, which name their asset in `asset`. A plan of `duration: 0` inserts it into a finished
   * playlist, replacing none of the stream; any other replaces that many seconds.
   */
  readonly spliced?: ServedAd | undefined
  /** A spliced ad's SVTA2053-2 Ad Creative Signaling as base64 JSON, which its MPD ad Period carries as an Event; left out for none. */
  readonly signaling?: string | undefined
}

/**
 * What a stream's `breaks` rule is called with: the stream name, whether it is live, the stretch of it the
 * request addressed, and who asked. An HLS media playlist calls it for its rendition, and an MPD once for each
 * rendition it lists: a break reaches a player as an HLS Interstitial, spliced into its segments, or as an ad
 * Period of the MPD.
 *
 * `window` is what `?start=&end=` selected — seconds into a finished stream, epoch seconds into a live
 * one — or `null` for the whole of it. A decision that depends on none of these returns the same
 * array every time and costs nothing.
 */
export interface BreakRequest {
  readonly name: string
  readonly live: boolean
  readonly window: { readonly start: number; readonly end: number } | null
  /** Epoch seconds the newest segment the request's playlist lists ends at, on a live avail's timeline; `null` for a finished stream. */
  readonly edge: number | null
  /** The rendition whose media playlist asked: a spliced ad is the one of its kind. */
  readonly rendition: string
  /** What asked: an HLS media playlist, or an MPD, so one session may be decided interstitials in HLS and spliced Periods in DASH. */
  readonly format: "hls" | "dash"
  /** Seconds of a finished stream, `null` for a live one: what VMAP's `end` and `n%` offsets are measured on. */
  readonly duration: number | null
  /** The viewer's `sessionId` (`SESSION_PARAM`), `null` when the request named none. */
  readonly session: string | null
  /** Each `playerParams.<name>` the request's query stated (`PLAYER_PARAM_PREFIX`), carried from the master into its playlists. */
  readonly playerParams: Readonly<Record<string, string>>
  /** Seconds each listed segment of the leading rendition starts at: on a finished stream's playlists' timeline from `0`, where an inserted break lands; in epoch seconds on a live one, where a pre-roll lands. */
  readonly boundaries: ReadonlyArray<number>
  /**
   * Every SCTE-35 cue-out the stream carries itself (`SegmentIndex.events`), on `window`'s timeline: the avails MediaTailor
   * reads from its origin's markers, each with its `scte.*` variables.
   */
  readonly avails: ReadonlyArray<CueBreak>
  /** Who asked, read from the request's headers, as MediaTailor's `session.*` variables read them. */
  readonly viewer: Viewer
}

/** `X-Forwarded-For`'s first address, `User-Agent`, `Referer` and `Accept-Language`, each `null` when the request sent none. */
export interface Viewer {
  readonly clientIp: string | null
  readonly userAgent: string | null
  readonly referer: string | null
  readonly acceptLanguage: string | null
}

/** The cue-outs among `events`, `epoch` seconds added to put them on a live request's timeline. */
export const cueAvailsOf = (events: ReadonlyArray<TimedEvent> | undefined, epoch: number): ReadonlyArray<CueBreak> =>
  (events ?? []).flatMap(({ duration, message, scheme, start, variables }) => {
    const bytes = scheme.startsWith("urn:scte:scte35:") ? bytesOfBase64(message) : undefined
    const cue = bytes === undefined ? null : decodeCue(bytes)
    if (cue?.out !== true) return []
    const seconds = cue.duration === null ? duration : cue.duration / TICKS_PER_SECOND
    return [{ at: round3(start + epoch), duration: seconds > 0 ? round3(seconds) : null, id: cue.id, crcValid: cue.crcValid, variables: { ...scteVariablesOf(cue), ...variables } }]
  })

/**
 * A tracking URL each viewer session requests once, sent by the origin when that session fetches the segment of the
 * stream it is stated on that plays second `at`; an `at` at or past the end is sent at the last segment.
 */
export interface Beacon {
  readonly at: number
  readonly urls: ReadonlyArray<string>
}

/**
 * Each overlay break as the event an MPD carries it by, as MediaTailor signals its overlay ads: a `time_signal` whose
 * segmentation descriptor is a Provider Overlay Placement Opportunity Start (`0x38`) lasting the overlay, its
 * segmentation_event_id `overlayIdOf` the break, which is its `availId` in the session's tracking. `epoch` seconds are
 * subtracted to put a live plan's epoch seconds on the index's timeline.
 */
export const overlayEventsOf = (plans: ReadonlyArray<PlannedBreak>, epoch: number): ReadonlyArray<TimedEvent> =>
  plans.flatMap(({ plan }) => {
    if (plan.delivery !== "overlay") return []
    const id = overlayIdOf(plan.at)
    const section = encodeCue({ command: "time_signal", id, out: true, pts: null, duration: ticks(plan.duration), opportunity: "overlay" }, {})
    return [{ scheme: SCTE35_SCHEMES.inband, id, start: plan.at - epoch, duration: plan.duration, message: base64Of(section) }]
  })

/** Shared, so the common case allocates nothing. */
export const NO_BREAKS: ReadonlyArray<PlannedBreak> = []

/**
 * How long a media playlist waits on an ad decision, in seconds. MediaTailor waits 3 s on one ad server
 * request (`AdsRequestTimeoutMilliseconds`); a refresh held that long falls a 2 s segment behind the live
 * edge, so this is one such segment.
 */
export const DECISION_SECONDS = 2

/** An ad decision could not be reached. The origin logs it and serves the last decision for the same request, else no ads. */
export class BreaksUnavailable extends TaggedError("BreaksUnavailable")<{ readonly error: string }> {}

/**
 * Why these plans cannot be served; empty when they can.
 *
 * A repeating break is a stream synthesised forever, which an ad decision does not do: it returns the
 * avails it has. A spliced break states the ad it lists, and with `playlist` in hand every reason that
 * playlist cannot carry a splice is reported here too, rather than discovered halfway through one.
 */
const unsupportedOf = (
  plans: ReadonlyArray<PlannedBreak>,
  playlist: string | undefined,
  breaksInBuffer: number
): ReadonlyArray<string> => [
  ...plans.flatMap(({ plan, spliced }, at) => {
    if (plan.every !== null) return [`break ${at} repeats every ${plan.every} s; state each break once`]
    if (plan.delivery === "spliced" && spliced === undefined) {
      return [`break ${at} requests spliced delivery without an ad to splice; state the ad's own absolute segment URLs`]
    }
    return []
  }),
  ...playlistRefusals(plans, playlist, breaksInBuffer)
]

/** The breaks a media playlist carries, and why each other one of its plans is left out. */
export interface Servable {
  readonly served: ReadonlyArray<PlannedBreak>
  readonly refusals: ReadonlyArray<string>
}

/**
 * The plans `unsupportedOf` accepts together, each taken in order while the set stays supported, and the
 * reasons for the rest: a break that cannot be honoured is one more way of having no ad, so the content
 * plays where it would have, and every other break still plays.
 */
export const servableOf = (plans: ReadonlyArray<PlannedBreak>, playlist: string | undefined, breaksInBuffer: number): Servable =>
  unsupportedOf(plans, playlist, breaksInBuffer).length === 0 ? { served: plans, refusals: [] } : plans.reduce<Servable>(({ refusals, served }, each) => {
    const refused = unsupportedOf([...served, each], playlist, breaksInBuffer)
    return refused.length === 0
      ? { served: [...served, each], refusals }
      : { served, refusals: [...refusals, `the break at ${each.plan.at} s is left out: ${refused.join("; ")}`] }
  }, { served: [], refusals: [] })

const PINNED = { horizon: HORIZON, datesKept: DATES_KEPT }

const decodes = (into: string, ad: string | null) => {
  if (ad === null) return true
  const families = new Set(listedOf(into).map(codecFamilyOf))
  const kinds = new Set(listedOf(into).map(codecKindOf))
  return listedOf(ad).every((codec) => !kinds.has(codecKindOf(codec)) || families.has(codecFamilyOf(codec)))
}

/**
 * The same breaks, with any spliced one whose ad is of another codec family than the rendition `into`
 * re-delivered as an interstitial, which the player plays in its own pipeline. An ad stating no codecs,
 * an absent `into` (a playlist listing none of our media) or one with unread `codecs` changes nothing.
 */
export const deliverableInto = (
  plans: ReadonlyArray<PlannedBreak>,
  into: { readonly codecs: string | null } | undefined
): ReadonlyArray<PlannedBreak> => {
  if (into === undefined || into.codecs === null) return plans
  const { codecs } = into
  return plans.map((each) => {
    if (each.plan.delivery !== "spliced" || each.spliced === undefined || decodes(codecs, each.spliced.codecs)) return each
    return { ...each, plan: { ...each.plan, delivery: "interstitial" as const } }
  })
}

/** The breaks that splice, with the ad each lists; a spliced break without one is `unsupportedOf`'s to refuse. */
const splicedOf = (plans: ReadonlyArray<PlannedBreak>) =>
  plans.flatMap(({ plan, spliced }) => (plan.delivery === "spliced" && spliced !== undefined ? [{ plan, spliced }] : []))

const replacingOf = (plans: ReadonlyArray<PlannedBreak>) => splicedOf(plans).filter(({ plan }) => plan.duration > 0)

const insertingOf = (plans: ReadonlyArray<PlannedBreak>) =>
  splicedOf(plans).flatMap(({ plan, spliced }) => (plan.duration === 0 ? [{ at: plan.at, ad: spliced }] : []))

const playlistRefusals = (
  plans: ReadonlyArray<PlannedBreak>,
  playlist: string | undefined,
  breaksInBuffer: number
): ReadonlyArray<string> => {
  if (playlist === undefined || plans.length === 0) return []
  const parsed = parsedOf(playlist)
  const chosen = replacingOf(plans)
  return [
    ...(chosen.length === 0 ? [] : splicedRefusalsOf(parsed, {
      stitches: chosen.map(({ plan }) => plan),
      ads: chosen.map(({ spliced }) => spliced),
      breaksInBuffer
    })),
    ...insertedRefusalsOf(parsed, insertingOf(plans))
  ]
}

/**
 * The program date time an interstitial is scheduled by, on a playlist that carries none.
 *
 * A VOD media playlist this origin builds is undated — there is no wall clock to date it against — but
 * `START-DATE` is not optional, so one is written for the first listed segment at `anchor` seconds from
 * the epoch. That makes a break at `at` seconds land on `1970-01-01T00:00:<at>Z`, which is a date a
 * player resolves through the playlist like any other and never has to agree with anyone about.
 *
 * Written at the first segment's own `#EXTINF` rather than at the top of the file: the first group
 * begins above `#EXTM3U`, and a tag inserted there makes shaka refuse the whole playlist with
 * HLS_PLAYLIST_HEADER_MISSING.
 */
const dated = (playlist: string, anchor: number): string => {
  const lines = playlist.split("\n")
  const first = groupsOf(lines)[0]
  if (first === undefined) return playlist
  const at = first.extinfAt === -1 ? first.uriAt : first.extinfAt
  const tag = `#EXT-X-PROGRAM-DATE-TIME:${new Date(Math.round(anchor * 1000)).toISOString()}${crOf(playlist)}`
  return [...lines.slice(0, at), tag, ...lines.slice(at)].join("\n")
}

/**
 * The breaks announced in a media playlist as HLS Interstitials, or the playlist unchanged.
 *
 * `anchor` is where the first listed segment sits on the timeline a plan's `at` is stated against:
 * seconds into a finished stream, or `null` on a live one, whose plan is stated in epoch
 * seconds and read off the playlist's own program date times. Everything is read off this one
 * playlist, so two instances announce the same break at the same segment without sharing anything.
 *
 * A channel whose playlist carries no program date time is left alone: a wall clock is the one thing
 * that cannot be invented for it, and an interstitial without `START-DATE` is not one.
 */
export const announced = (playlist: string, planned: ReadonlyArray<PlannedBreak>, anchor: number | null): string => {
  const plans = planned.filter(({ plan }) => plan.delivery !== "spliced")
  if (plans.length === 0) return playlist
  const undated = segmentsIn(playlist).every(({ pdt }) => pdt === null)
  if (undated && anchor === null) return playlist
  const text = undated && anchor !== null ? dated(playlist, anchor) : playlist
  const stitches = plans.map(({ plan }) => plan)
  const pinned = pinnedTo(parsedOf(text), stitches, anchor, PINNED)
  return stitchMediaPlaylist(parsedOf(text), {
    track: pinned.track,
    dates: pinned.dates,
    stitches,
    splice: null,
    assetOf: (stitch) => plans[stitch]!.asset
  }).text
}

/**
 * The spliced breaks' segments replaced by their ads', or the playlist unchanged.
 *
 * `anchor` is as `announced` reads it, and only breaks that splice are read: a plan of announced breaks
 * gives the playlist back byte for byte, so a caller runs this and `announced` over the same text.
 *
 * A break of `duration: 0` is inserted into a finished playlist rather than replacing any of it.
 *
 * The ad plays from its own URLs, so this origin writes a break and serves none of it. A break this
 * playlist cannot carry is not spliced at all — `unsupportedOf` with the playlist in hand states why —
 * since half a break is worse for a player than the content it came to watch.
 */
export const spliced = (
  playlist: string,
  plans: ReadonlyArray<PlannedBreak>,
  anchor: number | null,
  breaksInBuffer: number
): string => {
  const replaced = replacedIn(playlist, replacingOf(plans), anchor, breaksInBuffer)
  const inserting = insertingOf(plans)
  return anchor === null || inserting.length === 0 ? replaced : insertedMediaPlaylist(parsedOf(replaced), inserting, anchor).text
}

/**
 * A live break's start date in this rendition: its plan's `at`, held between where the content before it ends and
 * where the first segment it replaces starts. Every rendition then dates the ad alike, so its audio and video start
 * together, even where the content's own renditions begin a Period apart, as a channel's program's do.
 */
const liveDatesOf = (parsed: Playlist, { dates, track }: PinnedTrack, stitches: ReadonlyArray<BreakPlan>) => {
  const segments = segmentsOf(parsed)
  const seeded = new Map(dates)
  for (const { first, id, stitch } of track.breaks) {
    const at = segments.findIndex(({ msn }) => msn === first)
    const replaced = segments[at]?.pdt
    if (replaced == null) continue
    const before = segments[at - 1]
    const after = before?.pdt == null ? Number.NEGATIVE_INFINITY : before.pdt + before.extinf * 1000
    seeded.set(id, { startDate: Math.min(replaced, Math.max(stitches[stitch]!.at * 1000, after)), duration: null, pts: null })
  }
  return seeded
}

const replacedIn = (
  playlist: string,
  chosen: ReturnType<typeof replacingOf>,
  anchor: number | null,
  breaksInBuffer: number
): string => {
  if (chosen.length === 0) return playlist
  const parsed = parsedOf(playlist)
  if (anchor === null && segmentsOf(parsed).every(({ pdt }) => pdt === null)) return playlist
  const stitches = chosen.map(({ plan }) => plan)
  const pinned = pinnedTo(parsed, stitches, anchor, PINNED)
  return splicedMediaPlaylist(parsed, {
    track: pinned.track,
    dates: anchor === null ? liveDatesOf(parsed, pinned, stitches) : pinned.dates,
    stitches,
    ads: chosen.map(({ spliced }) => spliced),
    breaksInBuffer
  }).text
}


/** An ad as an MPD's ad Period states it: what an HLS splice may leave unstated, stated. */
export interface PeriodAd {
  readonly map: string
  readonly segments: ServedAd["segments"]
  readonly codecs: string
  readonly timeline: { readonly timescale: number; readonly start: number }
}

/**
 * One break an MPD carries as an ad Period of its own (DASH-IF IOP Part 5): `at` seconds on the index's timeline (a
 * live stream's since its `availabilityStartTime`), the seconds of the stream it replaces (`0` inserts into a finished
 * one), and the ad each rendition plays in it, by rendition id.
 */
export interface AdPeriod {
  readonly at: number
  readonly replaces: number
  readonly ads: ReadonlyMap<string, PeriodAd>
  /** The lead rendition's ad's `PlannedBreak.signaling`, `null` for none. */
  readonly signaling: string | null
}

/** The ad Periods an MPD carries, and why each other break it was decided is left out. */
export interface ServableMpd {
  readonly served: ReadonlyArray<AdPeriod>
  readonly refusals: ReadonlyArray<string>
}

/** What an MPD is besides its index, as far as an ad Period is concerned. */
export interface MpdTraits {
  readonly live: boolean
  readonly breaksInBuffer: number
}

/** The seconds an ad plays: what an inserted ad lengthens a finished stream by. */
export const adSecondsOf = (ad: { readonly segments: ServedAd["segments"] }): number => sum(ad.segments.map(({ seconds }) => seconds))

/**
 * The ad segments an ad Period of `seconds` lists, each with its start in the ad: those that start inside the Period
 * and end by `available` seconds into it.
 *
 * @internal
 */
export const listedAdSegmentsOf = (segments: ServedAd["segments"], seconds: number, available: number) => {
  const listed: Array<{ readonly segment: ServedAd["segments"][number]; readonly start: number }> = []
  let start = 0
  for (const segment of segments) {
    if (start < seconds - SNAP_SECONDS && start + segment.seconds <= available + SNAP_SECONDS) listed.push({ segment, start })
    start += segment.seconds
  }
  return listed
}

/**
 * The rendition whose decision an MPD's breaks are read from: its first video, else its first audio. Every other
 * rendition plays the same breaks, each its own kind of the ad.
 *
 * @internal
 */
export const leadOf = (index: Pick<SegmentIndex, "renditions">) => index.renditions.find(({ kind }) => kind === "video") ?? index.renditions[0]

const periodAdOf = (rendition: string, ad: ServedAd): Result<PeriodAd, string> => {
  const { codecs, map, segments, timeline } = ad
  if (segments.length === 0) return { ok: false, error: `has no ad segments for ${rendition}` }
  const relative = relativeUrlOf(ad)
  if (relative !== undefined) return { ok: false, error: `names ${relative}, not an absolute URL; an ad Period plays from the ad's own URLs` }
  if (codecs === null) return { ok: false, error: `states no codecs for ${rendition}'s ad, which its Representation must` }
  if (timeline === null) return { ok: false, error: `states no sample timeline for ${rendition}'s ad, which its @presentationTimeOffset is` }
  if (timeline.start < 0) return { ok: false, error: `starts ${rendition}'s ad before its sample timeline's zero, where no @presentationTimeOffset is` }
  return { ok: true, value: { map, segments, codecs, timeline } }
}

const spanOf = ({ at, replaces }: Pick<AdPeriod, "at" | "replaces">) => ({ out: at, back: at + replaces })

/** An ad Period for one break of the lead's decision, or why the MPD cannot carry it beside those `accepted`. */
const adPeriodOf = (
  { ads, at, replaces, signaling }: { readonly at: number; readonly replaces: number; readonly ads: ReadonlyMap<string, ServedAd>; readonly signaling: string | null },
  { lead, renditions }: { readonly lead: string; readonly renditions: SegmentIndex["renditions"] },
  traits: MpdTraits,
  accepted: ReadonlyArray<AdPeriod>
): Result<AdPeriod, string> => {
  if (traits.live && replaces === 0) return { ok: false, error: "inserts into a live stream, which keeps to a wall clock; state the seconds a live break replaces" }
  const stated = new Map<string, PeriodAd>()
  for (const { id } of renditions) {
    const served = ads.get(id)
    if (served === undefined) return { ok: false, error: `has no ad for ${id}` }
    const ad = periodAdOf(id, served)
    if (!ad.ok) return { ok: false, error: ad.error }
    stated.set(id, ad.value)
  }
  const seconds = adSecondsOf(stated.get(lead)!)
  if (replaces > 0 && seconds < replaces - SNAP_SECONDS) return { ok: false, error: `lasts ${seconds} s, short of the ${replaces} s it replaces` }
  const period = { at, replaces, ads: stated, signaling }
  if (accepted.some((each) => overlaps(spanOf(each), spanOf(period)))) return { ok: false, error: "overlaps a break before it" }
  return accepted.length >= traits.breaksInBuffer ? { ok: false, error: `is past the ${traits.breaksInBuffer} breaks one MPD carries` } : { ok: true, value: period }
}

/**
 * The ad Periods an MPD carries, from each listed rendition's spliced breaks, `epoch` seconds subtracted to put a live
 * plan's epoch seconds on the index's timeline, and why each other is left out: a break is read off the lead
 * rendition's decision and matched in every other rendition by its second, its length and its place among breaks
 * of both, and one missing in any, or that the MPD cannot carry, plays the content. Breaks announced rather than
 * spliced are HLS Interstitials, which an MPD carries none of.
 */
export const servableMpdOf = (
  plans: ReadonlyMap<string, ReadonlyArray<PlannedBreak>>,
  index: SegmentIndex,
  epoch: number,
  traits: MpdTraits
): ServableMpd => {
  const lead = leadOf(index)
  if (lead === undefined) return { served: [], refusals: [] }
  const splicing = (rendition: string) =>
    (plans.get(rendition) ?? NO_BREAKS).flatMap(({ plan, signaling, spliced }) => (plan.delivery === "spliced" && spliced !== undefined ? [{ plan, spliced, signaling: signaling ?? null }] : []))
  const keyOf = ({ plan }: { readonly plan: BreakPlan }, at: number, all: ReadonlyArray<{ readonly plan: BreakPlan }>) =>
    `${plan.at}/${plan.duration}/${all.slice(0, at).filter((each) => each.plan.at === plan.at && each.plan.duration === plan.duration).length}`
  const keyed = index.renditions.map(({ id }) => ({ id, ads: new Map(splicing(id).map((each, at, all) => [keyOf(each, at, all), each.spliced])) }))
  return splicing(lead.id).reduce<ServableMpd>(({ refusals, served }, each, at, all) => {
    const key = keyOf(each, at, all)
    const ads = new Map(keyed.flatMap(({ ads, id }): ReadonlyArray<readonly [string, ServedAd]> => {
      const ad = ads.get(key)
      return ad === undefined ? [] : [[id, ad]]
    }))
    const period = adPeriodOf({ at: each.plan.at - epoch, replaces: each.plan.duration, ads, signaling: each.signaling }, { lead: lead.id, renditions: index.renditions }, traits, served)
    return !period.ok
      ? { served, refusals: [...refusals, `the break at ${each.plan.at} s ${period.error}`] }
      : { served: [...served, period.value], refusals }
  }, { served: [], refusals: [] })
}

/** Seconds a live stream's media may be late before its MPD plays the slate: ingest's `JUMP_SECONDS`, within which a late push still continues its Period. */
export const SLATE_AFTER_SECONDS = 10

/**
 * Where a live index's media stops short of what follows it: from the latest end of each Period's segments to the next
 * Period's start, and from the newest Period's to `until`, open while the media is still to come.
 */
const silencesOf = (index: SegmentIndex, until: number | null) => {
  const segments = index.renditions.flatMap((rendition) => rendition.segments)
  const startOf = ({ period }: IndexedSegment) => period?.start ?? 0
  const starts = [...new Set(segments.map(startOf))].sort((a, b) => a - b)
  return starts.flatMap((start, at) => {
    const from = Math.max(...segments.filter((each) => startOf(each) === start).map(({ duration, start }) => start + duration))
    const to = starts[at + 1] ?? until
    return to !== null && to - from > SNAP_SECONDS ? [{ from, to, open: at === starts.length - 1 }] : []
  })
}

/**
 * The Periods a stream's `slate` fills a live index's silences with (DASH-IF Timing Model 14): from where the media
 * stops, a pass of the slate per Period on the slate's own sample times, the last cut where the media resumes. While
 * the media is still to come, it plays once the media is `after` seconds late, `now` being the wall clock on the
 * index's timeline: the open pass lists each segment that starts before `now` less `after` and has ended by `now`
 * (DASH-IF Timing Model 13.3), so a player that waited at the media's end has one ahead of it. A `now` of `null`, as
 * for an ended stream, plays no slate after the newest media. The slate a rendition has none of, or one an ad Period
 * could not play, is why there are none.
 */
export const slatedOf = (
  index: SegmentIndex,
  slate: Readonly<Record<string, ServedAd>>,
  now: number | null,
  after: number
): Result<ReadonlyArray<AdPeriod>, string> => {
  const lead = leadOf(index)
  const silences = silencesOf(index, now === null ? null : now - after)
  if (lead === undefined || silences.length === 0) return { ok: true, value: [] }
  const ads = new Map<string, PeriodAd>()
  for (const { id } of index.renditions) {
    const served = slate[id]
    if (served === undefined) return { ok: false, error: `the slate has none for ${id}` }
    const ad = periodAdOf(id, served)
    if (!ad.ok) return { ok: false, error: `the slate ${ad.error}` }
    ads.set(id, ad.value)
  }
  const seconds = adSecondsOf(ads.get(lead.id)!)
  const startingBefore = (span: number) =>
    new Map([...ads].map(([id, ad]) => [id, {
      ...ad,
      segments: listedAdSegmentsOf(ad.segments, span, span + after).map(({ segment }) => segment)
    }]))
  return { ok: true, value: silences.flatMap(({ from, open, to }) =>
    Array.from({ length: Math.ceil((to - from - SNAP_SECONDS) / seconds) }, (_, pass) => {
      const at = from + pass * seconds
      const replaces = Math.min(seconds, to - at)
      return { at, replaces, ads: open ? startingBefore(replaces) : ads, signaling: null }
    }).filter((pass) => pass.ads.get(lead.id)!.segments.length > 0)
  ) }
}

const UNCARRIED = /^#EXT-X-(KEY|PART|PART-INF|PRELOAD-HINT|RENDITION-REPORT|BYTERANGE|SKIP)[:\r]?/

const OWN_TAGS = ["#EXT-X-MAP:", "#EXT-X-SERVER-CONTROL:"]

const urisOf = (text: string) => {
  const lines = text.split("\n")
  return groupsOf(lines).map(({ msn, uriAt }) => ({ msn, uri: bodyOf(lines[uriAt]!) }))
}

/**
 * A subtitle rendition's media playlist beside `spliced`, the leading rendition's playlist as its breaks left it:
 * every segment of `plain` (that playlist before them) listed as the segment of `subtitles` of the same media
 * sequence number, and every ad segment an `EXT-X-GAP` (RFC 8216bis 4.4.4.7) of the ad's length, so every rendition
 * carries the break with the same discontinuities, dates and date ranges (6.2.4). Each `EXT-X-MAP` and the
 * `EXT-X-SERVER-CONTROL` are the subtitles' own, so WebVTT, which has no init, lists none; keys, byte ranges and parts
 * are the media's and go.
 *
 * The listing stops before the first of the media's segments `subtitles` does not list yet, which its next refresh
 * does; one whose first segment it does not list gives back `subtitles` unchanged.
 */
export const subtitlesBeside = (spliced: string, plain: string, subtitles: string): string => {
  const ownLines = subtitles.split("\n").map(bodyOf)
  const ownTag = (tag: string) => ownLines.filter((line) => line.startsWith(tag)).slice(0, 1)
  const msns = new Map(urisOf(plain).map(({ msn, uri }) => [uri, msn]))
  const own = new Map(urisOf(subtitles).map(({ msn, uri }) => [msn, uri]))
  const ownOf = (uri: string) => {
    const msn = msns.get(uri)
    return msn === undefined ? undefined : own.get(msn)
  }
  const lines = spliced.split("\n")
  const groups = groupsOf(lines)
  const unlisted = groups.findIndex(({ uriAt }) => {
    const uri = bodyOf(lines[uriAt]!)
    return msns.has(uri) && ownOf(uri) === undefined
  })
  if (unlisted === 0) return subtitles
  const end = groups[unlisted]?.from ?? lines.length
  const written = lines.slice(0, end).flatMap((line) => {
    const body = bodyOf(line)
    const tag = OWN_TAGS.find((each) => body.startsWith(each))
    if (tag !== undefined) return ownTag(tag)
    if (body === "" || body.startsWith("#")) return UNCARRIED.test(body) ? [] : [body]
    const mine = ownOf(body)
    return mine === undefined ? ["#EXT-X-GAP", body] : [mine]
  })
  return unlisted === -1 ? written.join("\n") : `${written.join("\n")}\n`
}
