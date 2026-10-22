import { type Result } from "beeframe/base/Result"
import { round3 } from "beeframe/base/Numbers"
import { bytesOfBase64 } from "beeframe/base/Bytes"
import { TaggedError } from "beeframe/gen/Gen"
import { type Decoded, decodeCue, encodeCue, eventIdOf, SCTE35_SCHEMES, ticks } from "beeframe/scte35"
import { sectionOfXml } from "beeframe/scte35/Xml"
import { scteVariablesOf } from "beeframe/scte35/Segmentation"
import { hlsSpliceTagOf, segmentSplicesOf, spliceSecondsOf } from "beeframe/scte35/HlsTags"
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

/** Whether an event stream's `schemeIdUri` is one SCTE 214-1 carries a splice_info_section by (`SCTE35_SCHEMES`). */
export const isScte35Scheme = (scheme: string) => SCTE35_SCHEME_URIS.has(scheme)

const decodedOf = (bytes: Uint8Array | null) => (bytes === null ? null : decodeCue(bytes))

/**
 * The break a decoded cue-out marks at `at` seconds, carried by an event lasting `eventDuration` seconds (`null` when
 * it states none): the section's own `break_duration` (SCTE 35 9.8.2) first, since an event's duration may be unknown
 * (an `emsg` of `0xFFFFFFFF`), then the event's when positive; both to the millisecond.
 */
export const cueBreakOf = (cue: Decoded, eventDuration: number | null, at: number): CueBreak => {
  const seconds = spliceSecondsOf(null, cue) ?? (eventDuration !== null && eventDuration > 0 ? eventDuration : null)
  return { at: round3(at), duration: seconds === null ? null : round3(seconds), id: cue.id, crcValid: cue.crcValid, variables: scteVariablesOf(cue) }
}

/** A break as a manifest marks it, with the section that marks it: `null` for a bare `EXT-X-CUE-OUT`. */
interface Marked extends CueBreak {
  readonly section: Uint8Array | null
}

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
  const ranges = lines.flatMap((line) => {
    const tag = hlsSpliceTagOf(bodyOf(line))
    return tag?.tag === "daterange" && tag.startDate !== null ? [{ ...tag, startDate: tag.startDate }] : []
  })
  const splices = segmentSplicesOf(groups.map((group) => ({ tags: tagsOf(lines, group), pdt: group.pdt, seconds: group.extinf })), ranges)
  const breaks: Array<Marked> = []
  const returnAt = (back: number) => {
    for (const [index, open] of breaks.entries()) {
      if (open.at < back && (open.duration === null || open.at + open.duration > back)) breaks[index] = { ...open, duration: round3(back - open.at) }
    }
  }
  let at = 0
  for (const [index, group] of groups.entries()) {
    const splice = splices[index]!
    const dated = splice.dated.map((range) => ({ ...range, cue: decodedOf(range.section) }))
    const sections = splice.sections.map((section) => ({ duration: null, offset: 0, section, cue: decodedOf(section) }))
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
        variables: { ...variablesOf(cue), ...assetVariablesOf(tagsOf(lines, group)) },
        section: sectioned?.section ?? null
      })
    }
    at += group.extinf
  }
  return breaks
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
        .filter((stream) => isScte35Scheme(stream.getAttribute("schemeIdUri") ?? ""))
        .flatMap((stream) => {
          const { events, timescale } = eventsOf(stream, start)
          return events.flatMap(({ at, element: event }): Array<Marked> => {
            const { bytes, xml } = eventSectionOf(event)
            const cue = decodedOf(bytes)
            if (cue?.out !== true) return []
            const duration = event.getAttribute("duration")
            const id = event.getAttribute("id")
            return [{
              ...cueBreakOf(cue, duration === null ? null : Number(duration) / timescale, at),
              id: id !== null && /^\d+$/.test(id) ? Number(id) : cue.id,
              crcValid: xml ? null : cue.crcValid,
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
      assets: Object.fromEntries(Object.entries(variables).filter(([name]) => name.startsWith(ASSET_PREFIX))),
      section: section ?? encodeCue({ command: "splice_insert", id: eventIdOf(at), out: true, pts: null, duration: duration === null ? null : ticks(duration) })
    }))
  }
}
