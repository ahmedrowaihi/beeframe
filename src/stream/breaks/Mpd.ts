import { type Result } from "beeframe/base/Result"
import { Element, type Node } from "@xmldom/xmldom"
import { parseISODuration } from "mediabunny"
import { childrenNamed, xmlRootOf } from "./Xml.ts"

const DASH = "urn:mpeg:dash:schema:mpd:2011"

/** ISO/IEC 23009-1 5.3.9.2 (SegmentBase) and 5.10.2 (EventStream): `@timescale` when no level states one. */
export const DASH_TIMESCALE_DEFAULT = 1
/** ISO/IEC 23009-1 5.3.9.2 (SegmentBase) and 5.10.2 (EventStream, `default="0"` in DASH-MPD.xsd): `@presentationTimeOffset` when absent. */
export const DASH_PRESENTATION_TIME_OFFSET_DEFAULT = 0
/** ISO/IEC 23009-1 5.10.2 (`default="0"` in DASH-MPD.xsd): `Event@presentationTime` when absent. */
const DASH_PRESENTATION_TIME_DEFAULT = 0
/** ISO/IEC 23009-1 5.3.9.2 (MultipleSegmentBase): `@startNumber` when no level states one. */
export const DASH_START_NUMBER_DEFAULT = 1
/** ISO/IEC 23009-1 5.3.9.6: the first `S` with no `@t` starts at 0; each later one where the one before it ends. */
export const DASH_TIMELINE_START_DEFAULT = 0
/** ISO/IEC 23009-1 5.3.9.6 (`default="0"` in DASH-MPD.xsd): `S@r` when absent. */
export const DASH_REPEAT_DEFAULT = 0
/** ISO/IEC 23009-1 5.3.1.2: an `MPD@timeShiftBufferDepth` that is absent is infinite. */
export const DASH_TIME_SHIFT_BUFFER_DEPTH_DEFAULT = Infinity

/** @internal */
export const mpdRootOf = (text: string): Result<Element, string> => {
  const root = xmlRootOf(text)
  return root.ok ? root : { ok: false, error: `Invalid MPD: ${root.error}` }
}

/** @internal */
export const isDash = (node: Node): node is Element => node instanceof Element && (node.namespaceURI === DASH || node.namespaceURI === null)

/** @internal */
export const childrenOf = (element: Element, name: string): Array<Element> => childrenNamed(element, name).filter(isDash)

/** @internal */
export const secondsOf = (value: string | null | undefined) => parseISODuration(value ?? null)

/**
 * Each Period's span on the MPD timeline; `end` is `null` for a last Period without one.
 * @internal
 */
export const periodsOf = (root: Element): Array<{ readonly element: Element; readonly start: number; readonly end: number | null }> => {
  const elements = childrenOf(root, "Period")
  const presentationDuration = secondsOf(root.getAttribute("mediaPresentationDuration"))
  let start = 0
  return elements.map((element, index) => {
    start = secondsOf(element.getAttribute("start")) ?? start
    const duration = secondsOf(element.getAttribute("duration"))
    const end = duration !== null ? start + duration : secondsOf(elements[index + 1]?.getAttribute("start")) ?? presentationDuration
    const period = { element, start, end }
    start = end ?? start
    return period
  })
}

/** One `Event` of an EventStream: its `@presentationTime` in the stream's timescale, and where that falls on the MPD timeline. @internal */
export interface TimedEvent {
  readonly element: Element
  readonly time: number
  readonly at: number
}

/** @internal */
export interface EventStreamTiming {
  readonly timescale: number
  readonly events: ReadonlyArray<TimedEvent>
}

/**
 * ISO/IEC 23009-1 5.10.2: an EventStream's timescale and each Event on the MPD timeline of the Period starting at
 * `periodStart`. A `@timescale` of 0 divides nothing, so it reads as the default.
 * @internal
 */
export const eventsOf = (stream: Element, periodStart: number): EventStreamTiming => {
  const timescale = Number(stream.getAttribute("timescale") ?? DASH_TIMESCALE_DEFAULT) || DASH_TIMESCALE_DEFAULT
  const offset = Number(stream.getAttribute("presentationTimeOffset") ?? DASH_PRESENTATION_TIME_OFFSET_DEFAULT)
  return {
    timescale,
    events: childrenOf(stream, "Event").map((element) => {
      const time = Number(element.getAttribute("presentationTime") ?? DASH_PRESENTATION_TIME_DEFAULT)
      return { element, time, at: periodStart + (time - offset) / timescale }
    })
  }
}
