import { type Result } from "beeframe/base/Result"
import type { Element } from "@xmldom/xmldom"
import { childrenNamed, textOf } from "beeframe/breaks/Xml"
import { clockOf, documentOf, percentOf, type Vast, vastFrom } from "./Vast.ts"

/** One VMAP 1.0.1 2.3.1 `<AdBreak>` that may hold linear or non-linear ads, and where its ads come from (2.3.2). */
export interface VmapBreak {
  /** `timeOffset` as written: `start`, `end`, `HH:MM:SS(.mmm)`, `n%` or `#m`. */
  readonly timeOffset: string
  readonly breakId: string | null
  /** Whether its `breakType` admits `linear` ads, and `nonlinear` ones: an overlay. */
  readonly linear: boolean
  readonly nonLinear: boolean
  /** `<VASTAdData>` read in place (`null` when it holds no VAST), an `<AdTagURI>` to request, or `null` for a break with no `<AdSource>`. */
  readonly source: { readonly vast: Vast | null } | { readonly adTagUri: string } | null
  /** The 2.3.3 tracking events sent as the break starts and ends, and with `[ERRORCODE]` filled when its ads cannot be had. */
  readonly breakStart: ReadonlyArray<string>
  readonly breakEnd: ReadonlyArray<string>
  readonly error: ReadonlyArray<string>
}

const trackingOf = (adBreak: Element, event: string) =>
  childrenNamed(adBreak, "TrackingEvents").flatMap((events) =>
    childrenNamed(events, "Tracking").filter((tracking) => tracking.getAttribute("event") === event).map(textOf)
  ).filter((url) => url !== "")


const sourceOf = (adBreak: Element): VmapBreak["source"] => {
  const source = childrenNamed(adBreak, "AdSource")[0]
  if (source === undefined) return null
  const data = childrenNamed(source, "VASTAdData")[0]
  if (data !== undefined) {
    const vast = childrenNamed(data, "VAST")[0]
    const read = vast === undefined ? null : vastFrom(vast)
    return { vast: read?.ok === true ? read.value : null }
  }
  const tag = childrenNamed(source, "AdTagURI")[0]
  return tag === undefined || textOf(tag) === "" ? null : { adTagUri: textOf(tag) }
}

/** An ad server's VMAP response: its linear and non-linear breaks in document order, or why it is not one (VMAP error 1002). */
export const vmapOf = (text: string): Result<ReadonlyArray<VmapBreak>, string> => {
  const document = documentOf(text)
  if (!document.ok) return document
  const root = document.value
  if (root.localName !== "VMAP") return { ok: false, error: `the document is a <${root.localName}>, not <VMAP>` }
  return {
    ok: true,
    value: childrenNamed(root, "AdBreak").flatMap((adBreak) => {
      const types = adBreak.getAttribute("breakType")?.split(",").map((type) => type.trim()) ?? []
      const timeOffset = adBreak.getAttribute("timeOffset")
      const linear = types.includes("linear")
      const nonLinear = types.includes("nonlinear")
      if (!(linear || nonLinear) || timeOffset === null) return []
      return [{
        timeOffset,
        breakId: adBreak.getAttribute("breakId"),
        linear,
        nonLinear,
        source: sourceOf(adBreak),
        breakStart: trackingOf(adBreak, "breakStart"),
        breakEnd: trackingOf(adBreak, "breakEnd"),
        error: trackingOf(adBreak, "error")
      }]
    })
  }
}

/**
 * Where a break's `timeOffset` falls on a finished stream of `duration` seconds (VMAP 1.0.1 2.3.1), or `null`
 * for an offset that names no second: a positional `#m`, which only a live stream's opportunities can number.
 */
export const positionOf = (timeOffset: string, duration: number): number | null => {
  const offset = timeOffset.trim()
  if (offset === "start") return 0
  if (offset === "end") return duration
  const percent = percentOf(offset)
  if (percent !== null) return Math.min(1, percent) * duration
  const at = clockOf(offset)
  return at === null ? null : Math.min(at, duration)
}
