import { concat, hexOf } from "beeframe/base/Bytes"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import type { Decoded } from "beeframe/scte35"
import { TS_PACKET_BYTES, unwrapped } from "beeframe/ts"
import { readScte35Sections } from "mediabunny"

/** Seconds of a timeline an avail, or a blackout, spans. @internal */
export interface Span {
  readonly start: number
  readonly end: number
}

/** A section's break in seconds: a splice_insert's break_duration, a time_signal's segmentation_duration, `null` where it states none. @internal */
export const breakSecondsOf = ({ duration }: Pick<Decoded, "duration">) => (duration === null ? null : duration / TICKS_PER_SECOND)

/**
 * `spans` after a splice at `time`: an out (`true`) opens one for its break's `seconds`, or until a return where it states
 * none, and a return (`false`) ends each still open there, never before it starts; `null` changes nothing. @internal
 */
export const spansAfter = (spans: ReadonlyArray<Span>, out: boolean | null, seconds: number | null, time: number): ReadonlyArray<Span> => {
  if (out === false) return spans.map(({ end, start }) => ({ start, end: Math.min(end, Math.max(start, time)) }))
  if (out === true) return [...spans, { start: time, end: seconds === null ? Infinity : time + seconds }]
  return spans
}

/**
 * An MPEG-TS stream's SCTE-35 sections as its bytes arrive: each read is scanned with the last `windowBytes` before it,
 * cut on a packet boundary, so a section across two reads is found, and a section is given once however often it is
 * sent, at its splice time unwrapped. Returns the bytes it scanned beside the sections. @internal
 */
export const sectionScannerOf = (windowBytes: number) => {
  const seen = new Set<string>()
  let tail: Uint8Array = new Uint8Array(0)
  return (bytes: Uint8Array) => {
    const scanned = concat(tail, bytes)
    tail = scanned.subarray(Math.max(0, Math.ceil((scanned.length - windowBytes) / TS_PACKET_BYTES) * TS_PACKET_BYTES))
    const sections = readScte35Sections(scanned).flatMap(({ ptsAdjustment, section, time }) => {
      const key = hexOf(section)
      if (time === null || seen.has(key)) return []
      seen.add(key)
      return [{ section, time: unwrapped(time), ptsAdjustment }]
    })
    return { scanned, sections }
  }
}
