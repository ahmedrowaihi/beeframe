import { type Result } from "beeframe/base/Result"
import { round3 } from "beeframe/base/Numbers"
import { bytesOfBase64, bytesOfHex } from "beeframe/base/Bytes"
import { TaggedError } from "beeframe/gen/Gen"
import { type Decoded, decodeCue, encodeCue, SCTE35_SCHEMES, ticks } from "beeframe/scte35"
import { scteVariablesOf } from "beeframe/scte35/Segmentation"
import { dateRangeOffsetOf, hlsSpliceTagOf, segmentDatesOf, segmentSpliceOf, spliceSecondsOf } from "beeframe/scte35/HlsTags"
import type { Element } from "@xmldom/xmldom"
import { bodyOf, groupsOf, kindOf, tagsOf } from "./Hls.ts"
import { childrenOf, eventsOf, mpdRootOf, periodsOf } from "./Mpd.ts"
import { textOf } from "./Xml.ts"

/** The text is no playlist, or an MPD that does not parse. */
export class CueError extends TaggedError("CueError")<{ readonly error: string }> {}

/** One ad break an upstream SCTE-35 cue marks, on the manifest's own timeline. */
export interface CueBreak {
  readonly at: number
  /** Seconds the cue plans for the break; `null` when it states none. */
  readonly duration: number | null
  readonly id: number | null
  /**
   * Whether the section's `CRC_32` checks out; `null` for a break marked without a section (a bare `EXT-X-CUE-OUT`) or as
   * XML, which states none. A break is placed either way: origins in the field serve wrong CRCs over real breaks.
   */
  readonly crcValid: boolean | null
  /** The section's MediaTailor `scte.*` ad variables (`scteVariablesOf`), an avail's `variables`; empty for a break marked without one. */
  readonly variables: Readonly<Record<string, string>>
}

const SCTE35_SCHEME_URIS: ReadonlySet<string> = new Set(Object.values(SCTE35_SCHEMES))

const decodedOf = (bytes: Uint8Array | null) => (bytes === null ? null : decodeCue(bytes))

const outOf = (bytes: Uint8Array | null) => {
  const cue = decodedOf(bytes)
  return cue?.out === true ? cue : undefined
}

const plannedOf = (cue: Decoded) => {
  const seconds = spliceSecondsOf(null, cue)
  return seconds === null ? null : round3(seconds)
}

/** A break as a manifest marks it, with the section that marks it: `null` for a bare `EXT-X-CUE-OUT`. */
interface Marked extends CueBreak {
  readonly section: Uint8Array | null
}

const SPLICEPOINT = /^#EXT-X-SPLICEPOINT-SCTE35:(.+)$/

/** What a variable read from an `EXT-X-ASSET` attribute is named by: `asset.<NAME>`. */
export const ASSET_PREFIX = "asset."

/** MediaTailor's `EXT-X-ASSET` attributes as `asset.<NAME>` variables, each value as the origin wrote it, URL-encoded. */
const assetVariablesOf = (tags: ReadonlyArray<string>): Readonly<Record<string, string>> =>
  Object.fromEntries(tags.filter((tag) => tag.startsWith("#EXT-X-ASSET:")).flatMap((tag) =>
    [...tag.slice("#EXT-X-ASSET:".length).matchAll(/([^=,]+)=("[^"]*"|[^,]*)/g)].map(([, name, value]) => [`${ASSET_PREFIX}${name!.trim()}`, value!.replace(/^"(.*)"$/, "$1")])))

const variablesOf = (cue: Decoded | null) => (cue === null ? {} : scteVariablesOf(cue))

const hlsCueBreaks = (text: string): ReadonlyArray<Marked> => {
  const lines = text.split("\n")
  const groups = groupsOf(lines)
  const dates = segmentDatesOf(groups.map(({ extinf, pdt }) => ({ pdt, seconds: extinf })))
  const ranges = lines.flatMap((line) => {
    const tag = hlsSpliceTagOf(bodyOf(line))
    return tag?.tag === "daterange" && tag.startDate !== null ? [{ ...tag, startDate: tag.startDate }] : []
  })
  const breaks: Array<Marked> = []
  const returnAt = (back: number) => {
    for (const [index, open] of breaks.entries()) {
      if (open.at < back && (open.duration === null || open.at + open.duration > back)) breaks[index] = { ...open, duration: round3(back - open.at) }
    }
  }
  let at = 0
  for (const [index, group] of groups.entries()) {
    const dated = ranges.flatMap((range) => {
      const offset = dateRangeOffsetOf(range.startDate, dates[index] ?? null, group.extinf)
      return offset === undefined ? [] : [{ ...range, offset, cue: decodedOf(range.section) }]
    })
    const tags = tagsOf(lines, group)
    const splice = segmentSpliceOf(tags)
    const splicePoints = tags.flatMap((tag) => bytesOfBase64(SPLICEPOINT.exec(tag)?.[1]?.trim() ?? "") ?? [])
    const sections = [...splice.sections, ...splicePoints].map((section) => ({ duration: null, offset: 0, section, cue: decodedOf(section) }))
    const returns = [...dated, ...sections].filter(({ cue }) => cue?.out === false).map(({ offset }) => at + offset)
    returnAt(Math.min(...returns, splice.out === false ? at : Infinity))
    const sectioned = dated.find(({ cue }) => cue?.out === true) ?? sections.find(({ cue }) => cue?.out === true)
    if (sectioned !== undefined || splice.out === true) {
      const cue = sectioned?.cue ?? null
      const seconds = sectioned === undefined ? splice.duration : spliceSecondsOf(sectioned.duration ?? splice.duration, cue)
      breaks.push({
        at: round3(at + (sectioned?.offset ?? 0)),
        duration: seconds === null ? null : round3(seconds),
        id: cue?.id ?? null,
        crcValid: cue === null ? null : cue.crcValid,
        variables: { ...variablesOf(cue), ...assetVariablesOf(tags) },
        section: sectioned?.section ?? null
      })
    }
    at += group.extinf
  }
  return breaks
}

/** SCTE 35 13: a `<scte35:SpliceInfoSection>` as the section it states, its UPID hexBinary; `null` for a cancelled event or a command it cannot state. */
const sectionOfXml = (info: Element): Uint8Array | null => {
  const first = (name: string): Element | undefined => info.getElementsByTagNameNS("*", name)[0]
  const number = (element: Element | undefined, name: string) => {
    const stated = element?.getAttribute(name) ?? ""
    return stated === "" ? null : Number(stated)
  }
  const framing = { ptsAdjustment: number(info, "ptsAdjustment") ?? 0 }
  const pts = number(first("SpliceTime"), "ptsTime")
  const insert = first("SpliceInsert")
  if (insert !== undefined) {
    if (insert.getAttribute("spliceEventCancelIndicator") === "true") return null
    const out = insert.getAttribute("outOfNetworkIndicator") === "true"
    const immediate = insert.getAttribute("spliceImmediateFlag") === "true"
    return encodeCue({ command: "splice_insert", id: number(insert, "spliceEventId") ?? 0, out, pts: immediate ? null : pts, duration: number(first("BreakDuration"), "duration") }, framing)
  }
  const descriptor = first("SegmentationDescriptor")
  const typeId = number(descriptor, "segmentationTypeId")
  if (first("TimeSignal") === undefined || descriptor === undefined || typeId === null || descriptor.getAttribute("segmentationEventCancelIndicator") === "true") return null
  const upid = first("SegmentationUpid")
  const bytes = (upid === undefined ? undefined : bytesOfHex(textOf(upid))) ?? new Uint8Array()
  const segmentation = { typeId, upid: { type: number(upid, "segmentationUpidType") ?? 0, bytes } }
  return encodeCue({ command: "time_signal", id: number(descriptor, "segmentationEventId") ?? 0, out: true, pts, duration: number(descriptor, "segmentationDuration"), segmentation }, framing)
}

/**
 * An event's section: base64 in a `<scte35:Binary>`, in its `@messageData` or its text under `@contentEncoding="base64"`
 * (ISO/IEC 23009-1 5.10.2), or stated as a `<scte35:SpliceInfoSection>`.
 */
const eventSectionOf = (event: Element) => {
  const binary = event.getElementsByTagNameNS("*", "Binary")[0]
  if (binary !== undefined) return { xml: false, bytes: bytesOfBase64(textOf(binary)) ?? null }
  const info = event.getElementsByTagNameNS("*", "SpliceInfoSection")[0]
  if (info !== undefined) return { xml: true, bytes: sectionOfXml(info) }
  const base64 = event.getAttribute("contentEncoding") === "base64" ? (event.getAttribute("messageData") ?? textOf(event)) : ""
  return { xml: false, bytes: bytesOfBase64(base64.trim()) ?? null }
}

const dashCueBreaks = (text: string): Result<ReadonlyArray<Marked>, CueError> => {
  const root = mpdRootOf(text)
  if (!root.ok) return { ok: false, error: new CueError({ error: root.error }) }
  return {
    ok: true,
    value: periodsOf(root.value).flatMap(({ element, start }) =>
      childrenOf(element, "EventStream")
        .filter((stream) => SCTE35_SCHEME_URIS.has(stream.getAttribute("schemeIdUri") ?? ""))
        .flatMap((stream) => {
          const { events, timescale } = eventsOf(stream, start)
          return events.flatMap(({ at, element: event }): Array<Marked> => {
            const { bytes, xml } = eventSectionOf(event)
            const cue = outOf(bytes)
            if (cue === undefined) return []
            const duration = event.getAttribute("duration")
            const id = event.getAttribute("id")
            return [{
              at: round3(at),
              duration: duration === null ? plannedOf(cue) : round3(Number(duration) / timescale),
              id: id !== null && /^\d+$/.test(id) ? Number(id) : cue.id,
              crcValid: xml ? null : cue.crcValid,
              variables: scteVariablesOf(cue),
              section: bytes
            }]
          })
        })
    )
  }
}

const markedOf = (text: string): Result<ReadonlyArray<Marked>, CueError> =>
  kindOf(text) === "hls" ? { ok: true, value: hlsCueBreaks(text) } : dashCueBreaks(text)

/**
 * The linear ad breaks a manifest's own cues mark: `EXT-X-DATERANGE` where its `START-DATE` falls on the program date
 * times, `EXT-OATCLS-SCTE35`, `EXT-X-SPLICEPOINT-SCTE35` and `EXT-X-CUE-OUT` on the segment they tag, and DASH
 * `urn:scte:scte35` events, binary or XML. A section opens a break when `decodeCue` reads it as `out` (`AVAIL_STARTS`);
 * in HLS an IN (`EXT-X-CUE-IN`, a section of `AVAIL_ENDS`) ends every break still open at it, the earlier end winning,
 * and is the only end a bare `EXT-X-CUE-OUT` has. An `EXT-X-ASSET` on a break's segment states its `asset.*` variables.
 * A text that is no playlist or MPD fails with a `CueError`.
 */
export const cueBreaksOf = (text: string): Result<ReadonlyArray<CueBreak>, CueError> => {
  const marked = markedOf(text)
  return marked.ok ? { ok: true, value: marked.value.map(({ at, crcValid, duration, id, variables }) => ({ at, duration, id, crcValid, variables })) } : marked
}

/**
 * Each break `cueBreaksOf` reads, at its second and for its seconds (`null` when nothing ends it yet), with the section
 * that marks it, and for a bare `EXT-X-CUE-OUT` a `splice_insert` out lasting the break, its event id the break's
 * millisecond: what a manifest's markers are as in-band events.
 */
export const cueSectionsOf = (text: string): Result<ReadonlyArray<{ readonly at: number; readonly duration: number | null; readonly section: Uint8Array; readonly assets: Readonly<Record<string, string>> }>, CueError> => {
  const marked = markedOf(text)
  if (!marked.ok) return marked
  return {
    ok: true,
    value: marked.value.map(({ at, duration, section, variables }) => ({
      at,
      duration,
      assets: Object.fromEntries(Object.entries(variables).filter(([name]) => name.startsWith("asset."))),
      section: section ?? encodeCue({ command: "splice_insert", id: Math.round(at * 1000) % 2 ** 32, out: true, pts: null, duration: duration === null ? null : ticks(duration) }, {})
    }))
  }
}
