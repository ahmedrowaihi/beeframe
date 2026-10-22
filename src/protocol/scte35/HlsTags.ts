import { base64Of, bytesOfBase64, bytesOfHex } from "beeframe/base/Bytes"
import { type Decoded } from "./Scte35.ts"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"

/** What one HLS tag line says of a splice: the section it carries, or a bare `EXT-X-CUE-OUT`/`EXT-X-CUE-IN`. */
export type HlsSpliceTag =
  | { readonly tag: "daterange"; readonly section: Uint8Array; readonly duration: number | null; readonly startDate: number | null }
  | { readonly tag: "oatcls"; readonly section: Uint8Array; readonly duration: null }
  | { readonly tag: "cue-out"; readonly duration: number | null }
  | { readonly tag: "cue-in" }

const OATCLS = /^#EXT-OATCLS-SCTE35:(.+)$/
const CUE_OUT = /^#EXT-X-CUE-OUT(?![\w-])(?::(?:DURATION=)?([\d.]+))?/
const CUE_IN = /^#EXT-X-CUE-IN\s*$/

/** The SCTE-35 attributes of an `EXT-X-DATERANGE`, hex with or without its `0x`. */
export interface DateRangeSplice {
  readonly scte35Out: string | null
  readonly scte35Cmd: string | null
  readonly scte35In: string | null
  readonly duration: number | null
  readonly plannedDuration: number | null
}

/**
 * The section a date range carries, its `SCTE35-OUT` before `-CMD` before `-IN`, and its seconds, its actual
 * `DURATION` before its `PLANNED-DURATION`; `undefined` for a date range with no section, or one that is not hex.
 */
export const dateRangeSpliceOf = (range: DateRangeSplice): { readonly section: Uint8Array; readonly duration: number | null } | undefined => {
  const hex = range.scte35Out ?? range.scte35Cmd ?? range.scte35In
  const section = hex === null ? undefined : bytesOfHex(hex.replace(/^0x/i, ""))
  return section === undefined ? undefined : { section, duration: range.duration ?? range.plannedDuration }
}

/**
 * An `EXT-X-DATERANGE` with a `SCTE35-OUT`/`-CMD`/`-IN` section, its `DURATION` or `PLANNED-DURATION` and its
 * `START-DATE` in epoch ms, `EXT-OATCLS-SCTE35`'s base64 section, `EXT-X-CUE-OUT` bare, `:30` or `:DURATION=30`
 * (MediaLive's `ELEMENTAL` markers), or `EXT-X-CUE-IN`; `undefined` for any other line, `EXT-X-CUE-OUT-CONT` among
 * them, and for a section that is not hex or base64.
 */
export const hlsSpliceTagOf = (line: string): HlsSpliceTag | undefined => {
  if (line.startsWith("#EXT-X-DATERANGE:")) {
    const attribute = (name: string, value: string) => new RegExp(`[:,]${name}=(${value})`).exec(line)?.[1] ?? null
    const number = (name: string) => {
      const stated = attribute(name, "[\\d.]+")
      return stated === null ? null : Number(stated)
    }
    const hex = (name: string) => attribute(name, "0[xX][0-9a-fA-F]+")
    const splice = dateRangeSpliceOf({
      scte35Out: hex("SCTE35-OUT"),
      scte35Cmd: hex("SCTE35-CMD"),
      scte35In: hex("SCTE35-IN"),
      duration: number("DURATION"),
      plannedDuration: number("PLANNED-DURATION")
    })
    if (splice === undefined) return undefined
    const startDate = Date.parse(attribute("START-DATE", `"[^"]*"`)?.slice(1, -1) ?? "")
    return { tag: "daterange", ...splice, startDate: Number.isNaN(startDate) ? null : startDate }
  }
  const oatcls = OATCLS.exec(line)?.[1]
  if (oatcls !== undefined) {
    const section = bytesOfBase64(oatcls)
    return section === undefined ? undefined : { tag: "oatcls", section, duration: null }
  }
  const out = CUE_OUT.exec(line)
  if (out !== null) return { tag: "cue-out", duration: out[1] === undefined ? null : Number(out[1]) }
  return CUE_IN.test(line) ? { tag: "cue-in" } : undefined
}

/**
 * What one segment's tag lines, date ranges aside, say of its splice: each `EXT-OATCLS-SCTE35` and
 * `EXT-X-SPLICEPOINT-SCTE35` section and its `EXT-X-CUE-OUT`/`-IN`.
 */
export interface SegmentSplice {
  readonly sections: ReadonlyArray<Uint8Array>
  /** `true` for an `EXT-X-CUE-OUT`, `false` for an `EXT-X-CUE-IN`, `null` for neither. */
  readonly out: boolean | null
  /** The `EXT-X-CUE-OUT`'s seconds, which its sections last too: `cueOutTagsOf` and MediaLive's `ELEMENTAL` markers write the pair. */
  readonly duration: number | null
}

const SPLICEPOINT = /^#EXT-X-SPLICEPOINT-SCTE35:(.+)$/

const segmentSpliceOf = (lines: ReadonlyArray<string>): SegmentSplice => {
  const tags = lines.flatMap((line) => hlsSpliceTagOf(line) ?? [])
  const cue = tags.find((tag) => tag.tag === "cue-out" || tag.tag === "cue-in")
  const splicePoints = lines.flatMap((line) => {
    const base64 = SPLICEPOINT.exec(line)?.[1]
    return base64 === undefined ? [] : (bytesOfBase64(base64.trim()) ?? [])
  })
  return {
    sections: [...tags.flatMap((tag) => (tag.tag === "oatcls" ? [tag.section] : [])), ...splicePoints],
    out: cue === undefined ? null : cue.tag === "cue-out",
    duration: cue?.tag === "cue-out" ? cue.duration : null
  }
}

/** A splice's seconds: what its tag states (a date range's actual `DURATION` before its planned), else its section's `break_duration`; `null` when neither does. */
export const spliceSecondsOf = (stated: number | null, section: Decoded | null): number | null =>
  stated ?? (section?.duration == null ? null : section.duration / TICKS_PER_SECOND)

/** RFC 8216bis 4.4.4.6: each segment's date in epoch ms, the last one stated on by the durations since it; `null` before any. */
export const segmentDatesOf = (segments: ReadonlyArray<{ readonly pdt: number | null; readonly seconds: number }>): ReadonlyArray<number | null> => {
  let next: number | null = null
  return segments.map(({ pdt, seconds }) => {
    const dated = pdt ?? next
    next = dated === null ? null : dated + seconds * 1000
    return dated
  })
}

/**
 * RFC 8216bis 4.4.5.1: the seconds into a segment dated `dated` and lasting `seconds` that a date range starting at
 * `startDate` (epoch ms) is placed at, wherever its line sits; `undefined` when the segment's dated span does not hold it.
 */
export const dateRangeOffsetOf = (startDate: number, dated: number | null, seconds: number): number | undefined =>
  dated !== null && startDate >= dated && startDate < dated + seconds * 1000 ? (startDate - dated) / 1000 : undefined

/** A date range's section, its seconds and its `START-DATE` in epoch ms. */
export interface DatedSplice {
  readonly section: Uint8Array
  readonly duration: number | null
  readonly startDate: number
}

/** One segment's splices: its own tags' and each date range's its dated span holds, at its seconds into the segment. */
export interface PlacedSplices extends SegmentSplice {
  readonly dated: ReadonlyArray<{ readonly section: Uint8Array; readonly duration: number | null; readonly offset: number }>
}

/**
 * Each segment's splices, read from its tag lines and placed from `dateRanges` by the dates `segmentDatesOf` gives the
 * whole playlist once.
 */
export const segmentSplicesOf = (
  segments: ReadonlyArray<{ readonly tags: ReadonlyArray<string>; readonly pdt: number | null; readonly seconds: number }>,
  dateRanges: ReadonlyArray<DatedSplice>
): ReadonlyArray<PlacedSplices> => {
  const dates = segmentDatesOf(segments)
  return segments.map(({ seconds, tags }, index) => ({
    ...segmentSpliceOf(tags),
    dated: dateRanges.flatMap(({ duration, section, startDate }) => {
      const offset = dateRangeOffsetOf(startDate, dates[index] ?? null, seconds)
      return offset === undefined ? [] : [{ section, duration, offset }]
    })
  }))
}

/**
 * AWS Elemental's enhanced SCTE-35 tags on a segment of a break of `duration` seconds: at its first segment (`elapsed`
 * `null`) `#EXT-OATCLS-SCTE35` with the section and, when `cue`, `#EXT-X-CUE-OUT`; on each later one
 * `#EXT-X-CUE-OUT-CONT` with the seconds elapsed and the section. A break ends with `#EXT-X-CUE-IN`.
 */
export const cueOutTagsOf = (section: Uint8Array | null, duration: number, elapsed: number | null, cue: boolean): ReadonlyArray<string> => {
  if (elapsed !== null) return section === null ? [] : [`#EXT-X-CUE-OUT-CONT:ElapsedTime=${elapsed.toFixed(3)},Duration=${duration},SCTE35=${base64Of(section)}`]
  return [...(section === null ? [] : [`#EXT-OATCLS-SCTE35:${base64Of(section)}`]), ...(cue ? [`#EXT-X-CUE-OUT:${duration}`] : [])]
}
