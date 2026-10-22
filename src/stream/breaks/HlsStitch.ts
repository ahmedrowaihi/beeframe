import { round3, sum } from "beeframe/base/Numbers"
import { hexOf } from "beeframe/base/Bytes"
import { breakSectionsOf, type Frame, framedCorrectly } from "./Scte35.ts"
import { cueOutTagsOf } from "beeframe/scte35/HlsTags"
import type { BreakPlan } from "./Plan.ts"
import { AD_CLASS, type Break, CREATIVE_SIGNALING_CLASS, type BreakDates, codecFamilyOf, deliveryRefusalsOf, discontinuitySequenceOf, markerIdOf, OVERLAY_CLASS, type Plan, planBreak, spliceEventIdOf, type StitchTrack } from "./Domain.ts"
import { clipCodecOf, clipFor, type ClipPlaylists, type StitchedClip } from "./Clips.ts"
import { bodyOf, CLEAR_KEY_TAG, crOf, DISCONTINUITY_SEQUENCE_DEFAULT, type Group, insertBefore, keysAt, listedOf, type Playlist, segmentsOf, TAG, tagsOf, untimedOf, withInserted } from "./Hls.ts"

/** One ad file a stitched playlist lists: an init segment when `msn` is null. */
export interface Placed {
  readonly tail: string
  readonly break: Break
  readonly stream: number
  readonly clip: string
  readonly msn: number | null
  readonly pieces: ReadonlyArray<number>
  /** Clip seconds before each piece since the break began. */
  readonly offsets: ReadonlyArray<number>
  /** Upstream seconds before the slot since the break began. */
  readonly upstreamOffset: number
  /** The replaced upstream segment's URI line and the EXT-X-MAP URI in effect, as the playlist listed them. */
  readonly replaced: string | null
  readonly map: string | null
}

/** A stitched playlist and what went into it: what a caller serves, and what it records. */
export interface Stitched {
  readonly text: string
  readonly placed: ReadonlyArray<Placed>
  readonly listed: { readonly break: Break; readonly from: number; readonly to: number | null } | null
  readonly track: StitchTrack
  readonly dates: ReadonlyMap<string, BreakDates>
  /** A splice_info_section was written, so this copy signals the break in SCTE-35. */
  readonly signalled: boolean
}

export interface PlaylistStitching {
  readonly track: StitchTrack
  readonly dates: ReadonlyMap<string, BreakDates>
  readonly stitches: ReadonlyArray<BreakPlan>
  /**
   * A spliced break's clip, and the URI an ad file is listed at: its `tail` names it within the break, and its pieces are
   * the clip segments it plays. `null` leaves every spliced break out.
   */
  readonly splice: { readonly clipOf: (stitch: number) => StitchedClip; readonly uriOf: (placed: Placed) => string } | null
  /**
   * Where an announced break's ad asset is served, or the list naming it; the names are the caller's URL space, not this
   * package's. `null` leaves every announced break out.
   */
  readonly assetOf: ((stitch: number, want: "asset" | "list") => string) | null
}

interface Page {
  readonly source: ReadonlyArray<string>
  readonly lines: Array<string | null>
  readonly groups: ReadonlyArray<Group>
  readonly dated: ReadonlyArray<number>
  readonly cr: string
  readonly before: Map<number, Array<string>>
  readonly dates: Map<string, BreakDates>
  readonly cues: { sent: boolean }
  readonly frame: Frame
}

type Owned = Omit<Break, "own"> & { readonly own: { start: boolean; back: boolean } }

interface Planned {
  readonly each: Owned
  readonly clip: StitchedClip
  readonly plan: Plan
}

interface At {
  readonly group: Group
  readonly index: number
  /** The EXT-X-MAP line in effect. */
  readonly map: string | null
}

const isoOf = (ms: number) => new Date(Math.round(ms)).toISOString()

const insert = ({ before, cr }: Page, at: number, tags: ReadonlyArray<string>) => insertBefore(before, at, tags, cr)

const discontinuous = ({ source }: Page, group: Group) => tagsOf(source, group).includes("#EXT-X-DISCONTINUITY")

const keyed = ({ source }: Page, group: Group) => tagsOf(source, group).some((tag) => tag.startsWith("#EXT-X-KEY:"))

const pdtAt = ({ dated, groups }: Page, index: number): number | null => {
  if (dated.length === 0) return null
  const nearest = dated.reduce((best, candidate) => (Math.abs(candidate - index) < Math.abs(best - index) ? candidate : best))
  const between = groups.slice(Math.min(nearest, index), Math.max(nearest, index)).map(({ extinf }) => extinf)
  return groups[nearest]!.pdt! + (nearest <= index ? 1 : -1) * sum(between) * 1000
}

const datesOf = ({ dates }: Page, each: Break): BreakDates => dates.get(each.id) ?? { startDate: null, duration: null, pts: null }

const dateRange = (each: Break, startDate: number, end: string) =>
  `#EXT-X-DATERANGE:ID="${markerIdOf(each.id)}",CLASS="${AD_CLASS}",START-DATE="${isoOf(startDate)}",${end}`

/**
 * The break as an HLS Interstitial: `X-RESUME-OFFSET` the seconds of primary content it replaces, `0` for an inserted
 * one, and `X-PLAYOUT-LIMIT` bounding the asset to them, left out for an inserted one; no `DURATION`, since
 * every segment stays listed; `X-ASSET-LIST` or `X-ASSET-URI`, never both. Inserted above the segment's own
 * `#EXTINF`, not its group's start, which for the first group is above `#EXTM3U`.
 */
const interstitial = (page: Page, stitches: ReadonlyArray<BreakPlan>, assetOf: (stitch: number, want: "asset" | "list") => string, each: Break, at: At) => {
  const startDate = datesOf(page, each).startDate ?? pdtAt(page, at.index)
  if (startDate === null) return
  const { delivery, duration } = stitches[each.stitch]!
  const line = at.group.extinfAt === -1 ? at.group.uriAt : at.group.extinfAt
  if (delivery === "creative-signaling") {
    insert(page, line, [
      `#EXT-X-DATERANGE:ID="${markerIdOf(each.id)}",CLASS="${CREATIVE_SIGNALING_CLASS}",START-DATE="${isoOf(startDate)}"`
      + `,DURATION=${round3(duration)},X-AD-CREATIVE-SIGNALING="${assetOf(each.stitch, "list")}"`
    ])
    return
  }
  if (delivery === "overlay") {
    insert(page, line, [
      `#EXT-X-DATERANGE:ID="${markerIdOf(each.id)}",CLASS="${OVERLAY_CLASS}",START-DATE="${isoOf(startDate)}"`
      + `${duration > 0 ? `,DURATION=${round3(duration)}` : ""},X-ASSET-LIST="${assetOf(each.stitch, "list")}"`
    ])
    return
  }
  const names = delivery === "interstitial-list"
    ? `X-ASSET-LIST="${assetOf(each.stitch, "list")}"`
    : `X-ASSET-URI="${assetOf(each.stitch, "asset")}"`
  insert(page, line, [
    `#EXT-X-DATERANGE:ID="${markerIdOf(each.id)}",CLASS="com.apple.hls.interstitial",START-DATE="${isoOf(startDate)}"`
    + `,${names},X-RESUME-OFFSET=${round3(duration)}${duration > 0 ? `,X-PLAYOUT-LIMIT=${round3(duration)}` : ""}`
  ])
}

/** What follows a stream's prefix for a file of a stitch's ad asset, as `AD_PATH` is for a spliced break's slots. */
export const INTERSTITIAL_PATH = "~interstitial/"

/** The file an interstitial's `X-ASSET-LIST` names, under a stitch's own `INTERSTITIAL_PATH`. */
export const ASSET_LIST = "assets.json"

/**
 * The document `X-ASSET-LIST` names, `DURATION` as the number shaka reads or the string hls.js types it as; any other
 * field of an asset, such as SVTA2053-2's `X-AD-CREATIVE-SIGNALING`, is written after them as it is.
 */
export const assetListOf = <Asset extends { readonly uri: string; readonly seconds: number }>(
  assets: ReadonlyArray<Asset>,
  duration: "number" | "string"
): string =>
  JSON.stringify({
    ASSETS: assets.map(({ seconds, uri, ...fields }) => ({ URI: uri, DURATION: duration === "string" ? String(round3(seconds)) : round3(seconds), ...fields }))
  })

const carries = ({ scte35, signal }: BreakPlan, form: BreakPlan["scte35"]["hls"][number]) => signal === "scte35" && scte35.hls.includes(form)

const datedBy = (stitch: BreakPlan) => stitch.signal === "daterange" || carries(stitch, "daterange")

/** The break's sections once its splice time is settled; `null` before, or without signal scte35. */
const sectionsOf = (page: Page, { stitches }: PlaylistStitching, each: Break, back: number | null) => {
  const stitch = stitches[each.stitch]!
  const { pts } = datesOf(page, each)
  if (stitch.signal !== "scte35" || pts === null) return null
  page.cues.sent = true
  const id = spliceEventIdOf(each.k, each.stitch, stitches.length)
  return breakSectionsOf(stitch, page.frame, { id, start: pts === "immediate" ? null : pts, planned: stitch.duration, back })
}

/** RFC 8216bis 4.4.5.1.1 SCTE35-OUT, USP's CUE-OUT and AWS Elemental's OATCLS and CUE-OUT-CONT, as `scte35.hls` picks. */
const outTags = (page: Page, stitching: PlaylistStitching, each: Break, { clipOffset, opens, slot }: { readonly slot: number; readonly opens: boolean; readonly clipOffset: number }) => {
  const stitch = stitching.stitches[each.stitch]!
  const { duration, signal } = stitch
  const { startDate } = datesOf(page, each)
  const tags: Array<string> = []
  if (opens && startDate !== null && datedBy(stitch)) {
    const out = signal === "scte35" ? sectionsOf(page, stitching, each, null)?.out : null
    if (out !== undefined) tags.push(dateRange(each, startDate, `PLANNED-DURATION=${duration}${out === null ? "" : `,SCTE35-OUT=0x${hexOf(out).toUpperCase()}`}`))
  }
  const oatcls = carries(stitch, "oatcls") ? sectionsOf(page, stitching, each, null)?.out : undefined
  tags.push(...cueOutTagsOf(oatcls ?? null, duration, slot === 0 ? null : clipOffset, carries(stitch, "cue")))
  return tags
}

const slotted = (page: Page, stitching: PlaylistStitching, uriOf: (placed: Placed) => string, { clip, each, plan }: Planned, { group, index, map }: At): ReadonlyArray<Placed> => {
  const { cr, lines } = page
  const slot = group.msn - each.first
  const upstreamOffset = sum(each.durations.slice(0, slot))
  const clipOffset = sum(plan.slots.slice(0, slot).map(({ extinf }) => extinf))
  const upstreamDate = pdtAt(page, index)
  if (datesOf(page, each).startDate === null && upstreamDate !== null) page.dates.set(each.id, { ...datesOf(page, each), startDate: upstreamDate - upstreamOffset * 1000 })
  for (let at = group.from; at < group.uriAt; at++) if (lines[at] !== null && TAG.slot.test(bodyOf(lines[at]!))) lines[at] = null
  const opens = slot === 0 || index === 0
  const init = `init-${clip.stream}-${clip.id}.m4s`
  const tags: Array<string> = []
  const placed: Array<Placed> = []
  if (slot === 0) {
    each.own.start = !discontinuous(page, group)
    if (each.own.start) tags.push("#EXT-X-DISCONTINUITY")
  }
  if ((opens || keyed(page, group)) && keysAt(page.source, group.uriAt).length > 0) tags.push(CLEAR_KEY_TAG)
  if (opens) {
    const opened: Placed = { tail: init, break: each, stream: clip.stream, clip: clip.id, msn: null, pieces: [], offsets: [], upstreamOffset: 0, replaced: null, map: null }
    tags.push(`#EXT-X-MAP:URI="${uriOf(opened)}"`)
    placed.push(opened)
  }
  const { startDate } = datesOf(page, each)
  if (startDate !== null) tags.push(`#EXT-X-PROGRAM-DATE-TIME:${isoOf(startDate + clipOffset * 1000)}`)
  tags.push(...outTags(page, stitching, each, { slot, opens, clipOffset }))
  const { extinf, pieces } = plan.slots[slot]!
  tags.push(`#EXTINF:${extinf},`)
  insert(page, group.uriAt, tags)
  const tail = `segment-${clip.stream}-${clip.id}-${group.msn}.m4s`
  let offset = clipOffset
  const offsets = pieces.map((piece) => {
    const at = offset
    offset += clip.durations[piece]!
    return at
  })
  const written: Placed = { tail, break: each, stream: clip.stream, clip: clip.id, msn: group.msn, pieces, offsets, upstreamOffset, replaced: bodyOf(lines[group.uriAt]!).trim(), map }
  placed.push(written)
  lines[group.uriAt] = uriOf(written) + cr
  return placed
}

/** A break's closing tags on its return segment; `podded` when the next break opens there, whose own discontinuity, keys, map and date the segment takes. */
const returned = (page: Page, stitching: PlaylistStitching, { each, plan }: Planned, { group, index, map }: At, podded: boolean) => {
  const stitch = stitching.stitches[each.stitch]!
  each.own.back = !podded && !discontinuous(page, group)
  const tags = each.own.back ? ["#EXT-X-DISCONTINUITY"] : []
  if (!podded && !keyed(page, group)) tags.push(...keysAt(page.source, group.from))
  if (!podded && group.mapAt === -1 && map !== null) tags.push(map)
  const date = pdtAt(page, index)
  if (!podded && group.pdt === null && date !== null) tags.push(`#EXT-X-PROGRAM-DATE-TIME:${isoOf(date)}`)
  const dates = datesOf(page, each)
  if (dates.startDate !== null && datedBy(stitch)) {
    const duration = dates.duration ?? plan.slotSeconds
    if (dates.duration === null) page.dates.set(each.id, { ...dates, duration })
    const back = stitch.signal === "scte35" ? sectionsOf(page, stitching, each, duration)?.in : null
    if (back !== undefined) tags.push(dateRange(each, dates.startDate, `DURATION=${duration}${back === null ? "" : `,SCTE35-IN=0x${hexOf(back).toUpperCase()}`}`))
  }
  if (carries(stitch, "cue")) tags.push("#EXT-X-CUE-IN")
  insert(page, group.extinfAt === -1 ? group.uriAt : group.extinfAt, tags)
}

const sequenceOf = ({ groups, source }: Page, track: StitchTrack, plans: ReadonlyArray<Planned>) => {
  const at = source.findIndex((line) => TAG.discontinuitySequence.test(bodyOf(line)))
  const upstream = at === -1 ? DISCONTINUITY_SEQUENCE_DEFAULT : Number(TAG.discontinuitySequence.exec(bodyOf(source[at]!))![1])
  const breaks = plans.filter(({ each }) => each.first <= groups.at(-1)!.msn).map(({ each, plan }) => ({ first: each.first, replaced: plan.complete ? plan.replaced : null, own: each.own }))
  return { at, upstream, sequence: discontinuitySequenceOf(upstream + track.slid, breaks, groups[0]!.msn) }
}

const writeSequence = ({ cr, lines, source }: Page, { at, sequence, upstream }: ReturnType<typeof sequenceOf>) => {
  if (at !== -1) lines[at] = `#EXT-X-DISCONTINUITY-SEQUENCE:${sequence}${cr}`
  else if (sequence !== upstream) {
    const anchor = Math.max(source.findIndex((line) => TAG.sequence.test(bodyOf(line)) || TAG.target.test(bodyOf(line))), 0)
    lines[anchor] = `${lines[anchor]}\n#EXT-X-DISCONTINUITY-SEQUENCE:${sequence}${cr}`
  }
}

/**
 * Replaces each pinned break's segments with the clip (RFC 8216bis 4.4.4.3, 4.4.4.5, 4.4.4.6, 4.4.5.1); slots keep
 * upstream's sequence numbers, and DISCONTINUITY-SEQUENCE counts the stitch tags that slid out (6.2.2).
 */
export const stitchMediaPlaylist = (playlist: Playlist, stitching: PlaylistStitching): Stitched => stitchFramed(playlist, stitching, framedCorrectly)

/**
 * `stitchMediaPlaylist` with every splice_info_section framed by `frame`.
 * @internal
 */
export const stitchFramed = ({ groups, lines: source, target, text }: Playlist, stitching: PlaylistStitching, frame: Frame): Stitched => {
  const { assetOf, dates, splice, stitches, track } = stitching
  const unchanged: Stitched = { text, placed: [], listed: null, track, dates, signalled: false }
  if (groups.length === 0 || target === null || (track.breaks.length === 0 && track.slid === 0)) return unchanged
  const page: Page = { source, lines: [...source], groups, dated: groups.flatMap((group, index) => (group.pdt === null ? [] : [index])), cr: crOf(text), before: new Map(), dates: new Map(dates), cues: { sent: false }, frame }
  const breaks = track.breaks.map((each): Owned => ({ ...each, own: { ...each.own } }))
  const announced = breaks.filter((each) => stitches[each.stitch]!.delivery !== "spliced")
  const plans = splice === null ? [] : breaks.filter((each) => stitches[each.stitch]!.delivery === "spliced").map((each): Planned => {
    const clip = splice.clipOf(each.stitch)
    return { each, clip, plan: planBreak(each.durations, stitches[each.stitch]!.duration, clip.durations, target) }
  })
  const placed: Array<Placed> = []
  let listed: Stitched["listed"] = null
  let map: string | null = null
  groups.forEach((group, index) => {
    if (group.mapAt !== -1) map = bodyOf(page.lines[group.mapAt]!)
    const at = { group, index, map }
    if (assetOf !== null) for (const announce of announced) if (group.msn === announce.first) interstitial(page, stitches, assetOf, announce, at)
    const slot = plans.find(({ each, plan }) => group.msn >= each.first && group.msn < each.first + plan.slots.length)
    const back = plans.find(({ each, plan }) => plan.complete && group.msn === each.first + plan.replaced)
    if (slot !== undefined && splice !== null) {
      if (back !== undefined) returned(page, stitching, back, at, true)
      placed.push(...slotted(page, stitching, splice.uriOf, slot, at))
      listed = { break: slot.each, from: slot.each.first, to: slot.plan.complete ? slot.each.first + slot.plan.replaced : null }
    } else if (back !== undefined) {
      returned(page, stitching, back, at, false)
      listed ??= { break: back.each, from: back.each.first, to: back.each.first + back.plan.replaced }
    }
  })
  const sequence = sequenceOf(page, track, plans)
  if (placed.length === 0 && page.before.size === 0 && sequence.sequence === sequence.upstream) return unchanged
  writeSequence(page, sequence)
  return { text: withInserted(page.lines, page.before), placed, listed, track: { ...track, breaks }, dates: page.dates, signalled: page.cues.sent }
}

/**
 * RFC 8216bis 4.4.6.2: CODECS lists every format in a variant's segments, so it gains each clip codec in a family it already
 * lists. Another family is never added: Shaka then gives the rendition's own segments that codec's SourceBuffer.
 */
export const withClipCodecs = (master: string, clips: ReadonlyArray<ClipPlaylists>): string =>
  master.split("\n").map((line) => {
    const listed = line.startsWith("#EXT-X-STREAM-INF:") ? /CODECS="([^"]*)"/.exec(line) : null
    if (listed === null) return line
    const codecs = listedOf(listed[1]!)
    const families = new Set(codecs.map(codecFamilyOf))
    const height = /RESOLUTION=\d+x(\d+)/.exec(line)?.[1]
    const known = new Set(codecs.map((codec) => codec.toLowerCase()))
    const added = clips
      .flatMap((each) => listedOf(clipFor(each, "video", height === undefined ? null : Number(height), clipCodecOf(listed[1]!))?.codecs ?? null))
      .filter((codec) => {
        if (!families.has(codecFamilyOf(codec)) || known.has(codec.toLowerCase())) return false
        known.add(codec.toLowerCase())
        return true
      })
    return added.length === 0 ? line : line.replace(listed[0], `CODECS="${[...codecs, ...added].join(",")}"`)
  }).join("\n")

/** @internal */
export const segmentRefusalsOf = (parsed: Playlist): ReadonlyArray<string> => {
  const untimed = untimedOf(parsed)
  return [
    ...(parsed.target === null ? ["no EXT-X-TARGETDURATION, which RFC 8216bis 4.4.3.1 requires of a media playlist"] : []),
    ...(untimed === undefined ? [] : [`segment ${untimed.msn} states no valid duration: EXTINF is a non-negative decimal (RFC 8216bis 4.4.4.1)`]),
    ...(TAG.map.test(parsed.text) ? [] : ["not fMP4 (no EXT-X-MAP): segments after an fMP4 ad cannot return to MPEG-TS"])
  ]
}

/** Why this media playlist cannot carry the stitches; empty when it can. */
export const stitchRefusalsOf = (parsed: Playlist, stitches: ReadonlyArray<BreakPlan>, breaksInBuffer: number): ReadonlyArray<string> => {
  const playlist = parsed.text
  const ended = TAG.endlist.test(playlist)
  const window = sum(segmentsOf(parsed).map(({ extinf }) => extinf))
  const breaksOf = (every: number) => Math.ceil(window / every) + 1
  const crowded = ended ? [] : stitches.flatMap(({ every }) => (every !== null && breaksOf(every) > breaksInBuffer ? [every] : [])).slice(0, 1)
  const rules: ReadonlyArray<readonly [boolean, string]> = [
    [/^#EXT-X-PART-INF:/m.test(playlist), "LL-HLS (EXT-X-PART-INF): the clip's parts cannot keep the part cadence"],
    [TAG.byterange.test(playlist), "byte ranges (EXT-X-BYTERANGE): an ad slot replaces whole segment files"],
    [ended && stitches.some(({ every }) => every !== null), "VOD with every: repeating breaks need a live upstream"],
    ...crowded.map((every) => [true, `every ${every} s puts ${breaksOf(every)} breaks in the ${round3(window)} s live window; at most ${breaksInBuffer}`] as const),
    [stitches.some(({ signal }) => signal !== "none") && !TAG.pdt.test(playlist), "signal needs EXT-X-PROGRAM-DATE-TIME, which this upstream does not send"]
  ]
  return [...deliveryRefusalsOf(stitches, "hls"), ...segmentRefusalsOf(parsed), ...rules.flatMap(([refused, reason]) => (refused ? [reason] : []))]
}
