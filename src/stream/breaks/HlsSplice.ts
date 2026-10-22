import { round3, sum } from "beeframe/base/Numbers"
import { type BreakDates, emptyStitchTrack, landingOf, medianFilledOf, noteStitches, type PinnedTrack, planBreak, SNAP_SECONDS, type StitchTrack } from "./Domain.ts"
import { planRefusalOf, type StitchedClip } from "./Clips.ts"
import { bodyOf, CLEAR_KEY_TAG, crOf, type Group, insertBefore, keysAt, mapTagAt, type Playlist, segmentsOf, TAG, withInserted } from "./Hls.ts"
import { segmentRefusalsOf, stitchMediaPlaylist, stitchRefusalsOf } from "./HlsStitch.ts"
import type { BreakPlan } from "./Plan.ts"

/**
 * An already-packaged ad at absolute URLs of its own, listed one segment per replaced upstream segment, so it is
 * packaged at the upstream segment duration (`splicedRefusalsOf` says when it is not).
 */
export interface ServedAd {
  /** The ad's initialisation segment, which every slot's `EXT-X-MAP` names. */
  readonly map: string
  readonly segments: ReadonlyArray<{ readonly uri: string; readonly seconds: number }>
  /** The ad's segments as a `CODECS` string, `null` when unstated: the player's buffer, opened from the master's `CODECS`, decodes no other family. */
  readonly codecs: string | null
  /**
   * The ad's sample timeline: the timescale its samples count in and the second its first segment's `tfdt` is, which
   * an MPD's ad Period states as `@presentationTimeOffset` (DASH-IF Timing Model 9.1); an ad without one splices into
   * HLS only (`null`).
   */
  readonly timeline: { readonly timescale: number; readonly start: number } | null
}

/** The spliced breaks a media playlist carries, and the ad each one plays: `ads[i]` for `stitches[i]`. */
export interface ServedBreaks {
  readonly stitches: ReadonlyArray<BreakPlan>
  readonly ads: ReadonlyArray<ServedAd>
  readonly breaksInBuffer: number
}

/** The same, with the breaks pinned to the playlist's segments as `noteStitches` left them. */
export interface ServedSplicing extends ServedBreaks {
  readonly track: StitchTrack
  readonly dates: ReadonlyMap<string, BreakDates>
}

/** A spliced playlist, or the playlist given back with every reason it could not be spliced. */
export interface Spliced {
  readonly text: string
  readonly refusals: ReadonlyArray<string>
}

const ABSOLUTE = /^https?:\/\/[^\s"']+$/

/** The first of an ad's URLs that is not an absolute `http(s)` one, `undefined` when none is: a served ad plays from its own origin. */
export const relativeUrlOf = ({ map, segments }: ServedAd): string | undefined =>
  [map, ...segments.map(({ uri }) => uri)].find((url) => !ABSOLUTE.test(url))

const adClipOf = (ads: ReadonlyArray<ServedAd>, stitch: number): StitchedClip =>
  ({ stream: 0, id: String(stitch), durations: ads[stitch]!.segments.map(({ seconds }) => seconds) })

/**
 * Why a break of `seconds` cannot be filled one ad segment per replaced segment; `null` when it can.
 *
 * Over the playlist's median EXTINF, since this is computed before a break is pinned to real ones; the
 * pinned durations are checked again by what `stitchMediaPlaylist` placed.
 */
const unalignedOf = (extinfs: ReadonlyArray<number>, seconds: number, clip: ReadonlyArray<number>, target: number) => {
  if (extinfs.length === 0) return null
  const upstream = medianFilledOf(extinfs, seconds)
  const crowded = planBreak(upstream, seconds, clip, target).slots.find(({ pieces }) => pieces.length !== 1)
  if (crowded === undefined) return null
  return `takes ${crowded.pieces.length} of the ad's segments to fill one ${round3(upstream[0]!)} s slot; package the ad at the upstream segment duration`
}

/**
 * Why these spliced breaks cannot be spliced into this media playlist; empty when they can.
 *
 * Everything `stitchRefusalsOf` rejects is rejected here, since a spliced break is exactly what those
 * rules gate: a slot replaces a whole segment file, after an fMP4 clip, without parts.
 */
export const splicedRefusalsOf = (parsed: Playlist, { ads, breaksInBuffer, stitches }: ServedBreaks): ReadonlyArray<string> => {
  const extinfs = segmentsOf(parsed).map(({ extinf }) => extinf)
  const target = parsed.target
  const refusals = stitchRefusalsOf(parsed, stitches, breaksInBuffer)
  if (target === null) return refusals
  return [
    ...refusals,
    ...stitches.flatMap((stitch, at) => {
      const named = `the break at ${stitch.at} s`
      if (stitch.delivery !== "spliced") return [`${named} requests ${stitch.delivery} delivery, which is announced beside the segments and not spliced into them`]
      const ad = ads[at]
      if (ad === undefined || ad.segments.length === 0) return [`${named} has no ad segments to splice`]
      const relative = relativeUrlOf(ad)
      if (relative !== undefined) return [`${relative} is not an absolute URL; a spliced ad plays from its own origin, so no ad byte passes through this one`]
      const clip = ad.segments.map(({ seconds }) => seconds)
      const refusal = planRefusalOf({ clip, extinfs, seconds: stitch.duration, target, format: "hls" })
        ?? unalignedOf(extinfs, stitch.duration, clip, target)
      return refusal === null ? [] : [`${named} ${refusal}`]
    })
  ]
}

/**
 * Each plan pinned to the segments this playlist lists, on the timeline `anchor` states: seconds into a finished
 * playlist, or `null` to read a live one's program date times. A segment followed by a dated
 * one lasts until that date, so a break lands where the program date times place it even where a discontinuity
 * leaves a gap the EXTINFs do not count, as between a channel's programs.
 */
export const pinnedTo = (
  parsed: Playlist,
  stitches: ReadonlyArray<BreakPlan>,
  anchor: number | null,
  { datesKept, horizon }: { readonly horizon: number; readonly datesKept: number }
): PinnedTrack => {
  const { text } = parsed
  const segments = segmentsOf(parsed).map((segment, at, all) => {
    const next = all[at + 1]
    return segment.pdt === null || next?.pdt == null ? segment : { ...segment, extinf: (next.pdt - segment.pdt) / 1000 }
  })
  const first = segments.findIndex(({ pdt }) => pdt !== null)
  const epoch = first === -1 ? 0 : segments[first]!.pdt! / 1000 - sum(segments.slice(0, first).map(({ extinf }) => extinf))
  return noteStitches({
    dates: new Map(),
    ending: undefined,
    track: emptyStitchTrack(stitches.length),
    stitches,
    segments,
    endlist: TAG.endlist.test(text),
    anchor: anchor ?? epoch,
    horizon,
    datesKept
  })
}

/**
 * The pinned breaks' segments replaced by their served ads' segments (RFC 8216bis 4.4.4.3, 4.4.4.5, 4.4.4.6), or the
 * playlist unchanged with the reasons, including a slot that would take more than one ad segment: never half spliced.
 */
export const splicedMediaPlaylist = (parsed: Playlist, splicing: ServedSplicing): Spliced => {
  const { text } = parsed
  const refusals = splicedRefusalsOf(parsed, splicing)
  if (refusals.length > 0) return { text, refusals }
  const { ads, dates, stitches, track } = splicing
  const stitched = stitchMediaPlaylist(parsed, {
    track,
    dates,
    stitches,
    splice: {
      clipOf: (stitch) => adClipOf(ads, stitch),
      uriOf: ({ break: each, msn, pieces }) => {
        const ad = ads[each.stitch]!
        return msn === null ? ad.map : ad.segments[pieces[0]!]!.uri
      }
    },
    assetOf: null
  })
  const repeated = stitched.placed.find(({ pieces }) => pieces.length > 1)
  if (repeated !== undefined) {
    return { text, refusals: [`the break at ${stitches[repeated.break.stitch]!.at} s takes ${repeated.pieces.length} of the ad's segments to fill the slot at ${repeated.msn}`] }
  }
  return { text: stitched.text, refusals: [] }
}

/** An ad played at `at` seconds of a finished playlist, lengthening it rather than replacing any of it. */
export interface InsertedAd {
  readonly at: number
  readonly ad: ServedAd
}

/**
 * Why these ads cannot be inserted into this media playlist; empty when they can.
 *
 * Insertion lengthens the timeline, which only a finished playlist may do: a live one keeps to a wall clock,
 * so a live break replaces. The ad is fMP4, which MPEG-TS segments cannot follow.
 */
export const insertedRefusalsOf = (parsed: Playlist, inserted: ReadonlyArray<InsertedAd>): ReadonlyArray<string> => {
  if (inserted.length === 0) return []
  if (!TAG.endlist.test(parsed.text)) return ["an ad is inserted only into a finished playlist; a live break replaces the stream's segments, so state the seconds it replaces"]
  const refused = segmentRefusalsOf(parsed)
  if (refused.length > 0) return refused
  return inserted.flatMap(({ ad, at }) => {
    if (ad.segments.length === 0) return [`the ad at ${at} s has no segments to insert`]
    const relative = relativeUrlOf(ad)
    return relative === undefined ? [] : [`${relative} is not an absolute URL; an inserted ad plays from its own URLs`]
  })
}

const HEADER = /^(#EXTM3U|#EXT-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|PLAYLIST-TYPE|I-FRAMES-ONLY|INDEPENDENT-SEGMENTS|START|DEFINE|SERVER-CONTROL|PART-INF|KEY|MAP):?|\s*$)/

const insertionOf = (lines: ReadonlyArray<string>, { from, uriAt }: Group) => {
  let line = from
  while (line < uriAt && HEADER.test(bodyOf(lines[line]!))) line++
  return line
}

/**
 * The ads inserted where each `at` lands (`landingOf`; RFC 8216bis 4.4.4.3, 4.4.4.5), before that segment's own date
 * and markers, which stay the content's: a discontinuity, the ad's
 * `EXT-X-MAP` and segments in the clear (`METHOD=NONE`, 4.4.4.4), and another discontinuity with the content's keys and
 * map restated; an `at` at the end plays after the last segment. `anchor` is where the first listed segment sits, and an
 * `at` outside the listing is not inserted. The playlist comes back unchanged with the reasons when it cannot carry
 * them, and `EXT-X-TARGETDURATION` rises to an ad segment longer than it.
 */
export const insertedMediaPlaylist = (parsed: Playlist, inserted: ReadonlyArray<InsertedAd>, anchor: number): Spliced => {
  const { groups, lines, text } = parsed
  const refusals = insertedRefusalsOf(parsed, inserted)
  if (refusals.length > 0 || inserted.length === 0) return { text, refusals }
  const cr = crOf(text)
  let end = anchor
  const starts = groups.map(({ extinf }) => {
    const start = end
    end += extinf
    return start
  })
  const before = new Map<number, Array<string>>()
  const placed = [...inserted].sort((a, b) => a.at - b.at).filter(({ at }) => at >= anchor - SNAP_SECONDS && at <= end + SNAP_SECONDS)
  for (const { ad, at } of placed) {
    const index = landingOf(starts, at)
    const group = groups[index]
    const line = group === undefined ? lines.findIndex((each) => TAG.endlist.test(bodyOf(each))) : insertionOf(lines, group)
    const keys = keysAt(lines, line)
    const resumed = group === undefined ? [] : ["#EXT-X-DISCONTINUITY", ...keys, mapTagAt(lines, group.uriAt)!]
    const tags = [
      ...(index === 0 ? [] : ["#EXT-X-DISCONTINUITY"]),
      ...(keys.length === 0 ? [] : [CLEAR_KEY_TAG]),
      `#EXT-X-MAP:URI="${ad.map}"`,
      ...ad.segments.flatMap(({ seconds, uri }) => [`#EXTINF:${round3(seconds)},`, uri]),
      ...resumed
    ]
    insertBefore(before, line, tags, cr)
  }
  const longest = Math.max(0, ...placed.flatMap(({ ad }) => ad.segments.map(({ seconds }) => Math.round(seconds))))
  const written = withInserted(lines, before)
  return { text: longest > parsed.target! ? written.replace(TAG.target, `#EXT-X-TARGETDURATION:${longest}`) : written, refusals: [] }
}
