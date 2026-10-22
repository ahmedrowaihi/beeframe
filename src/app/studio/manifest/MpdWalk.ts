import { type Result } from "beeframe/base/Result"
import { round3 } from "beeframe/base/Numbers"
import { Element, type Node, XMLSerializer } from "@xmldom/xmldom"
import { parseISODateTime } from "mediabunny"
import type { BreakPlan } from "beeframe/breaks/Plan"
import { type Stitch, TRACKS } from "beeframe/spec/media/Spec"
import { deliveryRefusalsOf } from "beeframe/breaks/Domain"
import { AD_PATH } from "./Paths.ts"
import type { TrackName } from "beeframe/breaks/Hls"
import {
  childrenOf,
  DASH_PRESENTATION_TIME_OFFSET_DEFAULT,
  DASH_REPEAT_DEFAULT,
  DASH_START_NUMBER_DEFAULT,
  DASH_TIME_SHIFT_BUFFER_DEPTH_DEFAULT,
  DASH_TIMELINE_START_DEFAULT,
  DASH_TIMESCALE_DEFAULT,
  isDash,
  mpdRootOf,
  periodsOf,
  secondsOf
} from "beeframe/breaks/Mpd"
import { withoutQuery } from "beeframe/breaks/Url"
import { textOf } from "beeframe/breaks/Xml"
import { type ListingDraft, listPath } from "./Links.ts"

type Local = (url: URL, playlist: boolean) => string

/** A DASH template the player fills from the clock or a timeline: `$Number$` or `$Time$` captured by the pattern. */
export interface Template {
  readonly track: TrackName
  readonly pattern: RegExp
  readonly time: boolean
  readonly periodStart: number
  readonly startNumber: number
  readonly duration: number
  readonly timescale: number
  readonly offset: number
}

const XLINK = "http://www.w3.org/1999/xlink"
/** Where an MPD read for its shape alone is taken to come from: what it names is judged, never fetched. */
export const UNRESOLVED = new URL("http://upstream/")
const UPSTREAM_PROPERTIES = new Set(["urn:mpeg:dash:chaining:2016", "urn:mpeg:dash:fallback:2016"])
/** Relative without `.`/`..` segments: it resolves under a rewritten BaseURL, so the reference can stay as upstream wrote it. */
const SIMPLE = /^(?![a-zA-Z][\w+.-]*:|[/?#.\\])(?!(?:[^?#]*\/)?\.\.?(?:[/?#]|$))/
const IDENTIFIER = /\$(RepresentationID|Number|Bandwidth|Time|SubNumber)(?:%0(\d+)d)?\$|\$\$/g
const COUNTED = /(\$(?:Number|Time|SubNumber)(?:%0\d+d)?\$)/
const PROBE = "0x0PROBE0x0"
const TEMPLATE_URLS = ["media", "initialization", "index", "bitstreamSwitching"]
const SOURCE_URLS = ["Initialization", "RepresentationIndex", "BitstreamSwitching"]
/** Segment indices a `$Number$` range or a SegmentTimeline expands to, whatever `r` an `S` wrote and summed over its entries; a longer window is listed from its newest. */
export const LISTED_MAX = 4096
/** `$Number$`/`$Time$` templates a run keeps across periods. */
export const TEMPLATES_KEPT = 32

interface Period {
  readonly start: number
  readonly end: number | null
}

interface Base {
  readonly up: URL
  readonly local: string
}

interface Scope {
  readonly bases: ReadonlyArray<Base>
  readonly templates: ReadonlyArray<Element>
  readonly list: Element | null
  readonly segmentBase: Element | null
  readonly track: TrackName | null
  readonly main: boolean
  readonly period: Period
}

/** @internal */
export interface Representation {
  readonly element: Element
  scope: Scope
  readonly values: { readonly RepresentationID: string; readonly Bandwidth: string }
}

/** @internal */
export interface Timeline {
  readonly element: Element
  readonly track: TrackName
  readonly time: boolean
  readonly timescale: number
  readonly offset: number
  readonly period: Period
  segments: Array<{ readonly t: number; readonly d: number }>
}

/** How a served MPD's links are rewritten: where it came from, what it is served under, and what it may let the player fetch. */
export interface Rewriting {
  readonly from: URL
  readonly prefix: string
  readonly local: Local
  /** The playlist URL a held copy is kept under. */
  readonly key: string
  /** Filled with every path and template the served MPD lets the player fetch. */
  readonly listing: ListingDraft
}

/** @internal */
export type Listed = "listed" | "future" | "empty"

const valueOr = <A, B>(result: Result<A, unknown>, otherwise: B): A | B => result.ok ? result.value : otherwise

/** @internal */
export const serializer = new XMLSerializer()

/** @internal */
export const serialize = (root: Element) => serializer.serializeToString(root.ownerDocument!)

/** @internal */
export const namespacesOf = (root: Element) => {
  let declared = ""
  for (let index = 0; index < root.attributes.length; index++) {
    const { name, value } = root.attributes.item(index)!
    if (name === "xmlns" || name.startsWith("xmlns:")) declared += ` ${name}="${value.replaceAll("&", "&amp;").replaceAll("\"", "&quot;").replaceAll("<", "&lt;")}"`
  }
  return declared
}

const declarationIn = (element: Element, name: string): string | null => {
  if (element.hasAttribute(name)) return element.getAttribute(name)
  return element.parentNode instanceof Element ? declarationIn(element.parentNode, name) : null
}

const withoutRedundantDeclarations = (element: Element) => {
  const redundant: Array<string> = []
  for (let index = 0; index < element.attributes.length; index++) {
    const { name, value } = element.attributes.item(index)!
    if ((name === "xmlns" || name.startsWith("xmlns:")) && element.parentNode instanceof Element && declarationIn(element.parentNode, name) === value) redundant.push(name)
  }
  for (const name of redundant) element.removeAttribute(name)
  for (let child = element.firstChild; child !== null; child = child.nextSibling) if (child instanceof Element) withoutRedundantDeclarations(child)
}

/**
 * A fresh element parsed from its own text under the root's namespaces (xmldom's deep clone costs three parses). xmldom
 * serializes an element alone with every prefix its ancestors declared restated where it is used, so each declaration the
 * root already makes is dropped, and a ContentProtection's `cenc:` elements read as the upstream wrote them.
 * @internal
 */
export const parsedElement = (xml: string, namespaces: string) => {
  for (let node = valueOr(mpdRootOf(`<MPD${namespaces}>${xml}</MPD>`), null)?.firstChild ?? null; node !== null; node = node.nextSibling) {
    if (!(node instanceof Element)) continue
    const declared: Array<string> = []
    for (let index = 0; index < node.attributes.length; index++) {
      const { name } = node.attributes.item(index)!
      if (name === "xmlns" || name.startsWith("xmlns:")) declared.push(name)
    }
    for (const name of declared) node.removeAttribute(name)
    withoutRedundantDeclarations(node)
    return node
  }
  return undefined
}
/** @internal */
export const createIn = (parent: Element, name: string) =>
  parent.ownerDocument!.createElementNS(parent.namespaceURI, parent.prefix ? `${parent.prefix}:${name}` : name)

/** @internal */
export const appendedTo = (parent: Element, name: string) => {
  const child = createIn(parent, name)
  parent.appendChild(child)
  return child
}

/** @internal */
export const inherited = (templates: ReadonlyArray<Element>, name: string): string | null => {
  for (let index = templates.length - 1; index >= 0; index--) {
    const value = templates[index]!.getAttribute(name)
    if (value !== null) return value
  }
  return null
}

/**
 * A template chain's timescale, `@presentationTimeOffset` and `@startNumber`, and the media time of a second on the MPD
 * timeline in the Period starting at `periodStart`.
 * @internal
 */
export const timingOf = (chain: ReadonlyArray<Element>, periodStart: number) => {
  const timescale = Number(inherited(chain, "timescale") ?? DASH_TIMESCALE_DEFAULT)
  const offset = Number(inherited(chain, "presentationTimeOffset") ?? DASH_PRESENTATION_TIME_OFFSET_DEFAULT)
  const startNumber = Number(inherited(chain, "startNumber") ?? DASH_START_NUMBER_DEFAULT)
  return { timescale, offset, startNumber, mediaTime: (seconds: number) => (seconds - periodStart) * timescale + offset }
}

/**
 * The SegmentTemplates an element inherits, outermost first, up to its Period.
 * @internal
 */
export const chainAt = (element: Element): Array<Element> => {
  const chain: Array<Element> = []
  for (let node: Node | null = element; node instanceof Element; node = node.localName === "Period" ? null : node.parentNode) {
    const template = childrenOf(node, "SegmentTemplate")[0]
    if (template !== undefined) chain.unshift(template)
  }
  return chain
}

/** @internal */
export const descendantsOf = (element: Element, name: string): Array<Element> =>
  childrenOf(element, name).concat(...[...element.childNodes].filter((node) => node instanceof Element).map((child) => descendantsOf(child, name)))

const fill = (template: string, values: Readonly<Record<string, string | number>>): string =>
  template.replace(IDENTIFIER, (whole, name: string | undefined, width: string | undefined) => {
    if (name === undefined) return "$"
    const value = values[name]
    if (value === undefined) return whole
    return width === undefined ? String(value) : String(value).padStart(Number(width), "0")
  })

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** DASH-IF IOP 4.3 3.2.7.2: an xs:dateTime without a zone is UTC, as players read it. */
const utcMs = (value: string | null) => {
  if (value === null) return null
  const stated = value.trim()
  return parseISODateTime(/(Z|[+-]\d\d:?\d\d)$/i.test(stated) ? value : `${stated}Z`)
}

/** @internal */
export const trackOf = (adaptationSet: Element): TrackName | null => {
  const kind = adaptationSet.getAttribute("contentType") ??
    (adaptationSet.getAttribute("mimeType") ?? childrenOf(adaptationSet, "Representation")[0]?.getAttribute("mimeType") ?? "").split("/")[0]
  return kind === "video" || kind === "audio" ? kind : null
}

/** @internal */
export const isTrickMode = (adaptationSet: Element) =>
  [...childrenOf(adaptationSet, "EssentialProperty"), ...childrenOf(adaptationSet, "SupplementalProperty")]
    .some((property) => property.getAttribute("schemeIdUri") === "http://dashif.org/guidelines/trickmode")

/**
 * The AdaptationSet segment-n faults address: not trick mode, `Role` main first.
 * @internal
 */
export const mainOf = (sets: ReadonlyArray<Element>): Element | undefined => {
  const regular = sets.filter((set) => !isTrickMode(set))
  return regular.find((set) => childrenOf(set, "Role").some((role) => role.getAttribute("value") === "main")) ?? regular[0]
}

const pathIn = (prefix: string, here: string, reference: string) => {
  const url = new URL(reference, `http://local${prefix}${here}`)
  return `${url.pathname}${url.search}`.slice(prefix.length)
}

const absolute = (value: string, base: URL) => {
  const url = URL.parse(value.trim(), base)
  if (url === null) return value
  url.username = ""
  url.password = ""
  return url.href
}

/** xlink, content steering, chaining and fallback lead out of this MPD, so they go to upstream, made absolute. */
const absolutiseExits = (element: Element, from: URL) => {
  for (let node = element.firstChild; node !== null; node = node.nextSibling) {
    if (!(node instanceof Element)) continue
    const href = node.getAttributeNodeNS(XLINK, "href")
    if (href !== null && href.value !== "urn:mpeg:dash:resolve-to-zero:2013") node.setAttributeNS(XLINK, href.name, absolute(href.value, from))
    if (isDash(node) && node.localName === "ContentSteering" && textOf(node) !== "") node.textContent = absolute(textOf(node), from)
    const value = node.getAttribute("value")
    if (value !== null && UPSTREAM_PROPERTIES.has(node.getAttribute("schemeIdUri") ?? "")) node.setAttribute("value", absolute(value, from))
    absolutiseExits(node, from)
  }
}

const rootBases = (root: Element, { from, local, prefix }: Rewriting): ReadonlyArray<Base> => {
  const base = createIn(root, "BaseURL")
  base.textContent = local(new URL(".", from), false)
  root.insertBefore(base, childrenOf(root, "ProgramInformation").at(-1)?.nextSibling ?? root.firstChild)
  return [{ up: new URL(".", from), local: textOf(base).slice(prefix.length) }]
}

const alternativesOf = (own: ReadonlyArray<Element>, top: boolean, parent: Scope, { local, prefix }: Rewriting): Array<Base> =>
  own.flatMap((base): Array<Base> => {
    const text = textOf(base)
    if (text.startsWith(`${prefix}${AD_PATH}`)) return [{ up: new URL(text, parent.bases[0]!.up), local: text.slice(prefix.length) }]
    if (!top && SIMPLE.test(text)) return parent.bases.map(({ local: here, up }) => ({ up: new URL(text, up), local: pathIn(prefix, here, text) }))
    const url = URL.parse(text, parent.bases[0]!.up)
    if (url === null) return []
    base.textContent = local(url, false)
    return [{ up: url, local: textOf(base).slice(prefix.length) }]
  })

const licencesIn = (node: Element): Array<Element> => {
  const found: Array<Element> = []
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (!(child instanceof Element)) continue
    if (/^la_?url$/i.test(child.localName ?? "")) found.push(child)
    found.push(...licencesIn(child))
  }
  return found
}

const absolutiseLicences = (element: Element, base: URL) => {
  for (const licence of childrenOf(element, "ContentProtection").flatMap(licencesIn)) {
    const attribute = licence.getAttribute("licenseUrl")
    if (attribute !== null) licence.setAttribute("licenseUrl", absolute(attribute, base))
    else if (textOf(licence) !== "") licence.textContent = absolute(textOf(licence), base)
  }
}

/** ISO/IEC 23009-1 5.6.4: an element's BaseURLs resolve against its parent's; the top ones against the MPD's URL after redirects. */
const scopeOf = (root: Element, element: Element, parent: Scope, context: Rewriting): Scope => {
  const top = element === root
  const own = childrenOf(element, "BaseURL")
  const alternatives = own.length === 0 ? [] : alternativesOf(own, top, parent, context)
  const inheritedBases = alternatives.length > 0 ? alternatives : parent.bases
  const bases = own.length === 0 && top ? rootBases(root, context) : inheritedBases
  absolutiseLicences(element, bases[0]!.up)
  const template = childrenOf(element, "SegmentTemplate")[0]
  return {
    ...parent,
    bases,
    templates: template === undefined ? parent.templates : [...parent.templates, template],
    list: childrenOf(element, "SegmentList")[0] ?? parent.list,
    segmentBase: childrenOf(element, "SegmentBase")[0] ?? parent.segmentBase
  }
}

const rewriteRoot = (root: Element, { from, local }: Rewriting) => {
  for (const location of childrenOf(root, "Location")) {
    const url = URL.parse(textOf(location), from)
    if (url !== null) location.textContent = local(url, true)
  }
  for (const patch of childrenOf(root, "PatchLocation")) root.removeChild(patch)
  for (const timing of childrenOf(root, "UTCTiming")) {
    const value = timing.getAttribute("value")
    if (value !== null && /:http-/.test(timing.getAttribute("schemeIdUri") ?? "")) {
      timing.setAttribute("value", value.split(/\s+/).map((each) => absolute(each, from)).join(" "))
    }
  }
  absolutiseExits(root, from)
}

/**
 * Rewrites every BaseURL that is not plainly relative to `<prefix>~<key>/`, adding one at the top when there is none.
 * @internal
 */
export const walk = (root: Element, context: Rewriting): Result<Walk, string> => {
  const top = scopeOf(root, root, { bases: [{ up: context.from, local: "" }], templates: [], list: null, segmentBase: null, track: null, main: false, period: { start: 0, end: null } }, context)
  rewriteRoot(root, context)
  const periods = periodsOf(root)
  const representations = periods.flatMap(({ element, end, start }) => {
    const scope = scopeOf(root, element, { ...top, period: { start, end } }, context)
    const sets = childrenOf(element, "AdaptationSet")
    const mains = new Set(TRACKS.map((track) => mainOf(sets.filter((set) => trackOf(set) === track))))
    return sets.flatMap((adaptationSet) => {
      const set = scopeOf(root, adaptationSet, { ...scope, track: trackOf(adaptationSet), main: mains.has(adaptationSet) }, context)
      return childrenOf(adaptationSet, "Representation").map((representation): Result<Representation, string> => {
        const [id, bandwidth] = [representation.getAttribute("id"), representation.getAttribute("bandwidth")]
        if (id === null) return { ok: false, error: "Invalid MPD: a Representation has no @id, which ISO/IEC 23009-1 5.3.5.2 requires" }
        if (bandwidth === null) return { ok: false, error: `Invalid MPD: Representation ${id} has no @bandwidth, which ISO/IEC 23009-1 5.3.5.2 requires` }
        return { ok: true, value: { element: representation, scope: scopeOf(root, representation, set, context), values: { RepresentationID: id, Bandwidth: bandwidth } } }
      })
    })
  })
  const [first] = periods
  if (first === undefined) return { ok: false, error: "Invalid MPD: no Period, and ISO/IEC 23009-1 5.3.1.2 requires one" }
  const all: Array<Representation> = []
  for (const each of representations) {
    if (!each.ok) return each
    all.push(each.value)
  }
  return { ok: true, value: { representations: all, firstStart: first.start } }
}

interface Walk {
  readonly representations: ReadonlyArray<Representation>
  readonly firstStart: number
}

const referencesOf = (holder: Element): Array<{ readonly element: Element; readonly name: string }> =>
  holder.localName === "SegmentTemplate"
    ? TEMPLATE_URLS.filter((name) => holder.getAttribute(name) !== null).map((name) => ({ element: holder, name }))
    : [
      ...childrenOf(holder, "SegmentURL").flatMap((url) => ["media", "index"].filter((name) => url.getAttribute(name) !== null).map((name) => ({ element: url, name }))),
      ...SOURCE_URLS.flatMap((name) => childrenOf(holder, name)).filter((source) => source.getAttribute("sourceURL") !== null).map((element) => ({ element, name: "sourceURL" }))
    ]

/**
 * An absolute, rooted or dotted reference escapes its key, so it is made local against each Representation's own BaseURL;
 * Representations sharing an inherited holder that resolve it differently get their own copy.
 * @internal
 */
export const localize = (representations: ReadonlyArray<Representation>, { local }: Rewriting) => {
  const plans = new Map<Element, Map<string, { readonly values: ReadonlyArray<string>; readonly representations: Array<Representation> }>>()
  for (const representation of representations) {
    const { scope } = representation
    for (const holder of new Set([...scope.templates, scope.list, scope.segmentBase])) {
      if (holder === null) continue
      const references = referencesOf(holder)
      if (!references.some(({ element, name }) => !SIMPLE.test(element.getAttribute(name)!))) continue
      const values = references.map(({ element, name }) => {
        const value = element.getAttribute(name)!
        const url = SIMPLE.test(value) ? null : URL.parse(value, scope.bases[0]!.up)
        return url === null ? value : local(url, false)
      })
      const byValues = plans.get(holder) ?? new Map()
      plans.set(holder, byValues)
      const signature = values.join("\n")
      const planned = byValues.get(signature) ?? { values, representations: [] }
      planned.representations.push(representation)
      byValues.set(signature, planned)
    }
  }
  for (const [holder, byValues] of plans) {
    const references = referencesOf(holder)
    const [shared, ...others] = [...byValues.values()]
    references.forEach(({ element, name }, index) => element.setAttribute(name, shared!.values[index]!))
    for (const { representations: owners, values } of others) {
      for (const representation of owners) {
        const { element, scope } = representation
        if (holder.localName === "SegmentTemplate") {
          const own = childrenOf(element, "SegmentTemplate")[0] ?? appendedTo(element, "SegmentTemplate")
          references.forEach(({ name }, index) => {
            if (own === holder || own.getAttribute(name) === null) own.setAttribute(name, values[index]!)
          })
          if (!scope.templates.includes(own)) representation.scope = { ...scope, templates: [...scope.templates, own] }
          continue
        }
        const copy = holder.cloneNode(true)
        if (!(copy instanceof Element)) continue
        element.appendChild(copy)
        referencesOf(copy).forEach(({ element: owner, name }, index) => owner.setAttribute(name, values[index]!))
        representation.scope = holder === scope.list ? { ...scope, list: copy } : { ...scope, segmentBase: copy }
      }
    }
  }
}

/**
 * The SegmentTimeline of the innermost template in `templates` that has one.
 * @internal
 */
export const timelineOf = (templates: ReadonlyArray<Element>): Element | undefined => {
  for (let index = templates.length - 1; index >= 0; index--) {
    const timeline = childrenOf(templates[index]!, "SegmentTimeline")[0]
    if (timeline !== undefined) return timeline
  }
  return undefined
}

/**
 * The first `$Number$` index listed up to `last`: at most LISTED_MAX of them, and live only those still in the time-shift buffer.
 * @internal
 */
export const numberedFrom = (
  last: number,
  { clock, duration, start }: { readonly start: number; readonly duration: number; readonly clock: Clock },
  listedMax: number
) => Math.max(0, last - listedMax + 1, clock.dynamic ? Math.ceil((clock.now - clock.depth - start) / duration - 1) : 0)

/** @internal */
export const expand = (timeline: Element, window: { readonly start: number; readonly end: number }, listedMax: number) => {
  const entries = childrenOf(timeline, "S")
  const segments: Array<{ readonly t: number; readonly d: number }> = []
  let next = DASH_TIMELINE_START_DEFAULT
  entries.forEach((entry, index) => {
    const d = Number(entry.getAttribute("d"))
    let t = entry.getAttribute("t") === null ? next : Number(entry.getAttribute("t"))
    let r = Number(entry.getAttribute("r") ?? DASH_REPEAT_DEFAULT)
    if (!(d > 0)) return
    if (r < 0) {
      const until = entries[index + 1]?.getAttribute("t")
      const end = until == null ? window.end : Number(until)
      const skipped = until == null ? Math.max(0, Math.floor((window.start - t) / d)) : 0
      r = Number.isFinite(end) ? Math.max(0, Math.floor((end - t) / d) - 1 - skipped) : 0
      t += skipped * d
    }
    if (r >= listedMax) {
      t += (r + 1 - listedMax) * d
      r = listedMax - 1
    }
    for (let repeat = 0; repeat <= r; repeat++, t += d) segments.push({ t, d })
    next = t
  })
  return segments.length > listedMax ? segments.slice(-listedMax) : segments
}

/** @internal */
export const writeTimeline = (element: Element, segments: ReadonlyArray<{ readonly t: number; readonly d: number }>) => {
  const first = childrenOf(element, "S")[0]
  const indent = first?.previousSibling?.nodeType === 3 ? first.previousSibling.nodeValue! : ""
  const closing = element.lastChild?.nodeType === 3 ? element.lastChild.nodeValue! : ""
  while (element.firstChild !== null) element.removeChild(element.firstChild)
  let end: number | null = null
  let last: Element | null = null
  let repeat = 0
  for (const { d, t } of segments) {
    if (last !== null && t === end && d === Number(last.getAttribute("d"))) {
      last.setAttribute("r", String(++repeat))
    } else {
      if (indent !== "") element.appendChild(element.ownerDocument!.createTextNode(indent))
      last = createIn(element, "S")
      if (t !== end) last.setAttribute("t", String(t))
      last.setAttribute("d", String(d))
      element.appendChild(last)
      repeat = 0
    }
    end = t + d
  }
  if (closing !== "") element.appendChild(element.ownerDocument!.createTextNode(closing))
}

/** @internal */
export const msOf = (seconds: number) => Math.round(seconds * 1000)

/** @internal */
export const startOf = (timeline: Timeline, t: number) => timeline.period.start + (t - timeline.offset) / timeline.timescale

const patternOf = (path: string) =>
  new RegExp(`^${path.split(COUNTED).map((part, index) => (index % 2 === 0 ? escaped(part) : "(\\d+)")).join("")}$`)

/** A counted template's local paths, cheaply: resolved once with a probe, then the probe replaced per segment. */
const filesOf = (prefix: string, bases: ReadonlyArray<Base>, media: string, values: Readonly<Record<string, string>>) => {
  const width = /\$(?:Number|Time)%0(\d+)d\$/.exec(media)?.[1]
  const probes = bases.map(({ local }) => pathIn(prefix, local, fill(media, { ...values, Number: PROBE, Time: PROBE })))
  const named = (value: number) => (width === undefined ? String(value) : String(value).padStart(Number(width), "0"))
  return (value: number) => probes.map((probe) => probe.replace(PROBE, named(value)))
}

/** @internal */
export type Clock =
  | { readonly dynamic: false }
  | {
    readonly dynamic: true
    readonly availabilityStartMs: number
    /** Seconds since availabilityStartTime. */
    readonly now: number
    readonly depth: number
  }

/**
 * A dynamic MPD's clock at `nowMs`; a static MPD (ISO/IEC 23009-1 5.3.1.2: `@type` defaults to static) has none to read.
 * @internal
 */
export const clockOf = (root: Element, nowMs: number): Result<Clock, string> => {
  if (root.getAttribute("type") !== "dynamic") return { ok: true, value: { dynamic: false } }
  const availabilityStartMs = utcMs(root.getAttribute("availabilityStartTime"))
  if (availabilityStartMs === null) return { ok: false, error: "Invalid MPD: a dynamic MPD with no @availabilityStartTime, which ISO/IEC 23009-1 5.3.1.2 requires" }
  return {
    ok: true,
    value: {
      dynamic: true,
      availabilityStartMs,
      now: (nowMs - availabilityStartMs) / 1000,
      depth: secondsOf(root.getAttribute("timeShiftBufferDepth")) ?? DASH_TIME_SHIFT_BUFFER_DEPTH_DEFAULT
    }
  }
}

interface Found {
  readonly timelines: Map<Element, Timeline>
  readonly listed: Array<{ readonly track: TrackName; readonly key: number; readonly end: number; readonly files: ReadonlyArray<string> }>
  readonly templates: Array<Template>
}

interface Numbered {
  readonly track: TrackName
  readonly period: Period
  readonly time: boolean
  readonly timescale: number
  readonly offset: number
  readonly startNumber: number
  readonly mediaTime: (seconds: number) => number
  readonly files: (value: number) => ReadonlyArray<string>
}

const listFetchable = ({ scope, values }: Representation, { listing, prefix }: Rewriting) => {
  const add = (path: string) => (COUNTED.test(path) ? listing.patterns.push(patternOf(path)) : listPath(listing, path))
  for (const { local } of scope.bases) listPath(listing, local)
  for (const name of TEMPLATE_URLS) {
    const value = inherited(scope.templates, name)
    if (value !== null) for (const { local } of scope.bases) add(pathIn(prefix, local, fill(value, values)))
  }
  for (const holder of [scope.list, scope.segmentBase]) {
    if (holder === null) continue
    for (const { element, name } of referencesOf(holder)) for (const { local } of scope.bases) add(pathIn(prefix, local, element.getAttribute(name)!))
  }
}

const listTimeline = (found: Found, clock: Clock, element: Element, numbered: Numbered, listedMax: number) => {
  const { files, mediaTime, offset, period, startNumber, time, timescale, track } = numbered
  const timeline = found.timelines.get(element) ?? {
    element,
    track,
    time,
    timescale,
    offset,
    period,
    segments: expand(element, {
      start: clock.dynamic ? mediaTime(clock.now - clock.depth) : -Infinity,
      end: Math.min(period.end === null ? Infinity : mediaTime(period.end), clock.dynamic ? mediaTime(clock.now) : Infinity)
    }, listedMax)
  }
  found.timelines.set(element, timeline)
  timeline.segments.forEach(({ d, t }, index) => {
    found.listed.push({ track, key: msOf(startOf(timeline, t)), end: startOf(timeline, t + d), files: files(time ? t : startNumber + index) })
  })
}

const listTemplate = (found: Found, clock: Clock, { scope, values }: Representation, prefix: string, listedMax: number) => {
  const { bases, period, templates } = scope
  const track = scope.track!
  const media = inherited(templates, "media")!
  const { mediaTime, offset, startNumber, timescale } = timingOf(templates, period.start)
  const numbered: Numbered = {
    track,
    period,
    time: media.includes("$Time"),
    timescale,
    offset,
    startNumber,
    mediaTime,
    files: filesOf(prefix, bases, media, values)
  }
  const element = timelineOf(templates)
  if (element !== undefined) return listTimeline(found, clock, element, numbered, listedMax)
  const duration = Number(inherited(templates, "duration")) / timescale
  if (numbered.time || !(duration > 0)) return
  const count = period.end === null ? Infinity : Math.ceil((period.end - period.start) / duration)
  const last = Math.min(count, clock.dynamic ? Math.floor((clock.now - period.start) / duration) : count) - 1
  if (!Number.isFinite(last)) return
  for (let index = numberedFrom(last, { start: period.start, duration, clock }, listedMax); index <= last; index++) {
    const key = period.start + index * duration
    found.listed.push({ track, key: msOf(key), end: key + duration, files: numbered.files(numbered.startNumber + index) })
  }
  for (const { local } of bases) {
    const pattern = patternOf(pathIn(prefix, local, fill(media, values)))
    found.templates.push({ track, pattern, time: false, periodStart: period.start, startNumber: numbered.startNumber, duration, timescale, offset: numbered.offset })
  }
}

const listSegmentList = (found: Found, { scope: { bases, list, period, track } }: Representation, prefix: string) => {
  const timescale = Number(list!.getAttribute("timescale") ?? DASH_TIMESCALE_DEFAULT)
  const stated = list!.getAttribute("duration")
  const duration = stated === null || !(Number(stated) > 0) ? null : Number(stated) / timescale
  childrenOf(list!, "SegmentURL").forEach((url, index) => {
    const reference = url.getAttribute("media")
    if (reference === null) return
    const placed = duration === null
      ? { key: msOf(period.start) + index, end: period.start }
      : { key: msOf(period.start + index * duration), end: period.start + (index + 1) * duration }
    found.listed.push({ track: track!, ...placed, files: bases.map(({ local }) => pathIn(prefix, local, reference)) })
  })
}

/**
 * What each Representation lets the player fetch, and for each track's main AdaptationSet the segments it lists now by
 * start in presentation milliseconds: SegmentTimeline entries, a `$Number$` range by the clock, or SegmentList URLs.
 * @internal
 */
export const listingsOf = (representations: ReadonlyArray<Representation>, clock: Clock, context: Rewriting, listedMax: number) => {
  const found: Found = { timelines: new Map(), listed: [], templates: [] }
  for (const representation of representations) {
    listFetchable(representation, context)
    const { list, main, templates, track } = representation.scope
    if (track === null || !main) continue
    if (inherited(templates, "media") !== null) listTemplate(found, clock, representation, context.prefix, listedMax)
    else if (list !== null) listSegmentList(found, representation, context.prefix)
  }
  return { timelines: [...found.timelines.values()], listed: found.listed, templates: found.templates }
}

/** @internal */
export type Listings = ReturnType<typeof listingsOf>

/**
 * The MPD's root and every Representation under it, read without rewriting anything: what a
 * judgement about this MPD is made on.
 * @internal
 */
export const walked = (text: string, from: URL): Result<Walked, string> => {
  const root = mpdRootOf(text)
  return root.ok ? walkedFrom(root.value, from) : root
}

type Walked = Walk & { readonly root: Element }

const walkedFrom = (root: Element, from: URL): Result<Walked, string> => {
  const found = walk(root, { from, prefix: "/", local: (url) => url.pathname, key: "", listing: { paths: new Map(), patterns: [] } })
  return found.ok ? { ok: true, value: { root, ...found.value } } : found
}

/** @internal */
export const invalid = (reason: string) => [`the upstream is not a valid MPD (${reason})`]

/** Why this MPD cannot carry the stitches; empty when it can. */
export const mpdStitchRefusals = (
  text: string,
  stitches: ReadonlyArray<BreakPlan & Pick<Stitch, "timestamps">>,
  breaksInBuffer: number
): ReadonlyArray<string> => {
  const found = walked(text, UNRESOLVED)
  return found.ok ? stitchRefusalsIn(found.value, stitches, breaksInBuffer) : invalid(found.error)
}

const chunked = (element: Element) => {
  const offset = element.getAttribute("availabilityTimeOffset")
  return (offset !== null && offset !== "INF") || element.getAttribute("availabilityTimeComplete") === "false"
}

const stitchRefusalsIn = (
  found: Walked,
  stitches: ReadonlyArray<BreakPlan & Pick<Stitch, "timestamps">>,
  breaksInBuffer: number
): ReadonlyArray<string> => {
  const main = found.representations.filter(({ scope }) => scope.track !== null && scope.main)
  const timelined = ({ scope }: Representation) => timelineOf(scope.templates) !== undefined
  const durations = new Set(main.flatMap((representation) => {
    const { templates } = representation.scope
    const duration = Number(inherited(templates, "duration")) / timingOf(templates, representation.scope.period.start).timescale
    return inherited(templates, "media") !== null && !timelined(representation) && duration > 0 ? [round3(duration)] : []
  }))
  const depth = secondsOf(found.root.getAttribute("timeShiftBufferDepth")) ?? DASH_TIME_SHIFT_BUFFER_DEPTH_DEFAULT
  const crowded = found.root.getAttribute("type") === "dynamic" ? stitches.find(({ every }) => every !== null && Math.ceil(depth / every) + 1 > breaksInBuffer) : undefined
  const crowdedBy = (every: number) =>
    Number.isFinite(depth)
      ? `every ${every} s puts ${Math.ceil(depth / every) + 1} breaks in the time-shift buffer of ${round3(depth)} s; at most ${breaksInBuffer}`
      : `every ${every} s puts unbounded breaks in the time-shift buffer (no @timeShiftBufferDepth); at most ${breaksInBuffer}`
  const crowding = crowded?.every == null ? "" : crowdedBy(crowded.every)
  const rules: ReadonlyArray<readonly [boolean, string]> = [
    [crowding !== "", crowding],
    [
      chunked(found.root) || Array.from(found.root.getElementsByTagName("*")).some(chunked),
      "LL-DASH (availabilityTimeOffset or availabilityTimeComplete=\"false\"): the clip's whole segments cannot keep the chunked availability"
    ],
    [main.some(({ scope }) => inherited(scope.templates, "media") === null), "SegmentBase or SegmentList (on-demand): an ad Period splits a SegmentTemplate's segments"],
    [
      main.some((representation) => (inherited(representation.scope.templates, "media") ?? "").includes("$Time") && !timelined(representation)),
      "$Time$ without a SegmentTimeline: the return has no segment times to address"
    ],
    [
      durations.size > 1,
      `$Number$ templates of different @duration (${[...durations].join(" s, ")} s): no return starts a segment in every track, and clients without @eptDelta play that wrong (DASH-IF Timing Model 18.4.2)`
    ],
    [childrenOf(found.root, "Period").some((period) => period.hasAttribute("xlink:href")), "remote Periods (xlink:href): a Period not in the MPD cannot be split"],
    [main.length === 0, "no video or audio AdaptationSet for a clip to replace"],
    [found.root.getAttribute("type") !== "dynamic" && stitches.some(({ every }) => every !== null), "static MPD with every: repeating breaks need a dynamic MPD"],
    [
      stitches.some(({ timestamps }) => timestamps === "continuous"),
      "timestamps continuous: each Period maps its samples through its own @presentationTimeOffset (DASH-IF Timing Model 9.1), so a rebased clip plays exactly as a reset one; use reset"
    ]
  ]
  return [...deliveryRefusalsOf(stitches, "dash"), ...rules.flatMap(([refused, reason]) => (refused ? [reason] : []))]
}

export interface MpdRendition {
  /** The id the MPD gave it. */
  readonly name: string
  readonly kind: TrackName
  readonly resolution: { readonly width: number; readonly height: number } | null
  readonly codecs: string | null
  readonly frameRate: number | null
  readonly init: URL | null
  /** Seconds of the segments listed, up to the last `durationsKept`. */
  readonly durations: ReadonlyArray<number>
}

/** How many of a rendition's latest segment durations `mpdRenditionsOf` reads by default: enough for a median. */
export const DURATIONS_KEPT = 32

/** Each Representation of the main video and audio AdaptationSets in the last Period, as a clip must match it. */
export const mpdRenditionsOf = (text: string, from: URL, listedMax: number, durationsKept: number): ReadonlyArray<MpdRendition> =>
  renditionsIn(valueOr(walked(text, from), { representations: [] }).representations, listedMax, durationsKept)

const renditionsIn = (representations: ReadonlyArray<Representation>, listedMax: number, durationsKept: number): ReadonlyArray<MpdRendition> => {
  const last = Math.max(...representations.map(({ scope }) => scope.period.start))
  return representations.flatMap(({ element, scope, values }): Array<MpdRendition> => {
    if (scope.track === null || !scope.main || scope.period.start !== last) return []
    const read = (name: string) => element.getAttribute(name) ?? (element.parentNode instanceof Element ? element.parentNode.getAttribute(name) : null)
    const [width, height] = [Number(read("width")), Number(read("height"))]
    const [numerator = "", denominator = "1"] = (read("frameRate") ?? "").split("/")
    const { timescale } = timingOf(scope.templates, scope.period.start)
    const timeline = timelineOf(scope.templates)
    const durations = timeline === undefined
      ? Array<number>(durationsKept).fill(Number(inherited(scope.templates, "duration")) / timescale)
      : expand(timeline, { start: -Infinity, end: Infinity }, listedMax).slice(-durationsKept).map(({ d }) => d / timescale)
    const initialization = inherited(scope.templates, "initialization")
    return [{
      name: values.RepresentationID,
      kind: scope.track,
      resolution: width > 0 && height > 0 ? { width, height } : null,
      codecs: read("codecs"),
      frameRate: numerator === "" ? null : Number(numerator) / Number(denominator),
      init: initialization === null ? null : URL.parse(fill(initialization, values), scope.bases[0]!.up),
      durations: durations.filter((duration) => duration > 0)
    }]
  })
}

/** The init segment URL of the Representation whose media template names `segment`, query aside; `null` when none does. */
export const mpdInitOf = (text: string, from: URL, segment: URL): URL | null => {
  const { representations } = valueOr(walked(text, from), { representations: [] })
  const wanted = withoutQuery(segment)
  for (const { scope, values } of representations) {
    const [media, initialization] = [inherited(scope.templates, "media"), inherited(scope.templates, "initialization")]
    if (media === null || initialization === null) continue
    for (const { up } of scope.bases) {
      const url = URL.parse(fill(media, values), up)
      if (url !== null && patternOf(withoutQuery(url)).test(wanted)) return URL.parse(fill(initialization, values), up)
    }
  }
  return null
}

/**
 * A dynamic MPD is valid for `@minimumUpdatePeriod` from its download (DASH-IF Timing Model 13.6.1); half of it, capped by
 * the longest segment, keeps a copy fresh. Without `@maxSegmentDuration` that is the longest segment the MPD documents
 * (ISO/IEC 23009-1 5.3.1.2), read from at most `listedMax` per timeline and the last `durationsKept` of each.
 */
export const mpdTtlMs = (text: string, listedMax: number, durationsKept: number): number => {
  const root = mpdRootOf(text)
  if (!root.ok) return 0
  const update = root.value.getAttribute("type") === "dynamic" ? secondsOf(root.value.getAttribute("minimumUpdatePeriod")) : null
  if (update === null) return Infinity
  const stated = secondsOf(root.value.getAttribute("maxSegmentDuration"))
  if (stated !== null) return Math.min(update, stated) * 500
  const found = walkedFrom(root.value, UNRESOLVED)
  const documented = found.ok ? renditionsIn(found.value.representations, listedMax, durationsKept).flatMap(({ durations }) => durations) : []
  return Math.min(update, ...(documented.length === 0 ? [] : [Math.max(...documented)])) * 500
}
