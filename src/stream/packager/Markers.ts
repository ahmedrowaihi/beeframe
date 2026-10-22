import { bytesOfBase64 } from "beeframe/base/Bytes"
import { cueOutTagsOf } from "beeframe/scte35/HlsTags"
import { ASSET_PREFIX, isScte35Scheme } from "beeframe/breaks/Cues"
import { decodeCue, type Decoded, SEGMENTATION_TYPES, SPLICE_COMMANDS } from "beeframe/scte35"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import type { IndexedSegment, TimedEvent } from "./Engine.ts"

/**
 * How a stream's manifests mark the SCTE-35 signals its publisher placed, as MediaPackage's endpoint states its ad
 * markers. HLS: one `EXT-X-DATERANGE` per signal, AWS Elemental's enhanced `#EXT-OATCLS-SCTE35` / `#EXT-X-CUE-OUT` /
 * `-CONT` / `#EXT-X-CUE-IN`, or none. DASH: the section as it arrived, base64 under its own scheme, or as a
 * `<scte35:SpliceInfoSection>` under `urn:scte:scte35:2013:xml`. `signals` is which sections become a marker; one
 * that does not decode is offered to it as `null`.
 */
export interface AdMarkers {
  readonly hls: "daterange" | "scte35-enhanced" | "none"
  readonly dash: "binary" | "xml"
  readonly signals: (section: Decoded | null) => boolean
}

export const ALL_SIGNALS = (_section: Decoded | null) => true

export const AD_MARKERS: AdMarkers = { hls: "daterange", dash: "binary", signals: ALL_SIGNALS }

/** SCTE 35 Table 23: the segmentation_type_ids each of MediaPackage's `ScteFilter` names covers, start and end. */
const SCTE_FILTER_TYPES = {
  PROGRAM: SEGMENTATION_TYPES.program,
  BREAK: SEGMENTATION_TYPES.break,
  PROVIDER_ADVERTISEMENT: SEGMENTATION_TYPES.providerAdvertisement,
  DISTRIBUTOR_ADVERTISEMENT: SEGMENTATION_TYPES.distributorAdvertisement,
  PROVIDER_PLACEMENT_OPPORTUNITY: SEGMENTATION_TYPES.providerPlacementOpportunity,
  DISTRIBUTOR_PLACEMENT_OPPORTUNITY: SEGMENTATION_TYPES.distributorPlacementOpportunity,
  PROVIDER_OVERLAY_PLACEMENT_OPPORTUNITY: SEGMENTATION_TYPES.providerOverlayPlacementOpportunity,
  DISTRIBUTOR_OVERLAY_PLACEMENT_OPPORTUNITY: SEGMENTATION_TYPES.distributorOverlayPlacementOpportunity
} as const

export type ScteType = "SPLICE_INSERT" | keyof typeof SCTE_FILTER_TYPES

/** The sections MediaPackage's `ScteFilter` of `types` keeps: a `splice_insert`, or a `time_signal` by its segmentation type. */
export const scteTypesOf = (types: ReadonlyArray<ScteType>) => {
  const segmentation = new Set(types.flatMap((type): ReadonlyArray<number> => (type === "SPLICE_INSERT" ? [] : [SCTE_FILTER_TYPES[type].start, SCTE_FILTER_TYPES[type].end])))
  const spliceInsert = types.includes("SPLICE_INSERT")
  return (section: Decoded | null) =>
    section !== null && (section.command === SPLICE_COMMANDS.spliceInsert ? spliceInsert : section.segmentations.slice(0, 1).some(({ typeId }) => segmentation.has(typeId)))
}

/**
 * The SCTE-35 section an event carries, its message read as base64; `undefined` for another scheme's or an unreadable one.
 *
 * @internal
 */
export const sectionOf = ({ message, scheme }: TimedEvent): Uint8Array | undefined =>
  isScte35Scheme(scheme) ? bytesOfBase64(message.trim()) : undefined

/** An event a manifest carries: an SCTE-35 signal with its section's bytes and fields, or another scheme's, `bytes` `null`. */
export interface Marked {
  readonly event: TimedEvent
  readonly bytes: Uint8Array | null
  readonly decoded: Decoded | null
}

/** The SCTE-35 signals `markers` keeps, and every event of any other scheme as it is. @internal */
export const markedOf = (events: ReadonlyArray<TimedEvent>, markers: AdMarkers): ReadonlyArray<Marked> =>
  events.flatMap((event): ReadonlyArray<Marked> => {
    if (!isScte35Scheme(event.scheme)) return [{ event, bytes: null, decoded: null }]
    const bytes = sectionOf(event)
    if (bytes === undefined) return []
    const decoded = decodeCue(bytes)
    return markers.signals(decoded) ? [{ event, bytes, decoded }] : []
  })

const assetsOf = ({ variables }: TimedEvent) =>
  Object.entries(variables ?? {}).flatMap(([name, value]) => (name.startsWith(ASSET_PREFIX) ? [[name.slice(ASSET_PREFIX.length), value] as const] : []))

/** An event's `asset.<NAME>` variables as MediaTailor's `EXT-X-ASSET`, each value as the variable holds it, URL-encoded; none for an event without. */
const assetTagsOf = (event: TimedEvent) => {
  const assets = assetsOf(event)
  return assets.length === 0 ? [] : [`#EXT-X-ASSET:${assets.map(([name, value]) => `${name}="${value}"`).join(",")}`]
}

/** An event's `asset.<NAME>` variables as an `EXT-X-DATERANGE`'s client attributes (RFC 8216bis 4.4.5.1), `X-<NAME>` in upper case, each value as the variable holds it. @internal */
export const dateRangeAttributesOf = (event: TimedEvent) =>
  Object.fromEntries(assetsOf(event).map(([name, value]) => [`X-${name.toUpperCase().replace(/[^A-Z0-9-]/g, "-")}`, { type: "string" as const, value }]))

const breakSecondsOf = ({ decoded, event }: Marked) => (decoded === null || decoded.duration === null ? event.duration : decoded.duration / TICKS_PER_SECOND)

/**
 * The enhanced tags each listed segment carries, by its number: a break opens on the first segment starting at or after
 * its signal, each segment it covers after that continues it, and the first one starting at or after its end returns.
 * A signal that closes an avail (`out` false) returns at its own segment; one that neither opens nor closes one (`out`
 * null: a Program, Chapter or overlay type, a cancelled event) is tagged nowhere.
 *
 * @internal
 */
export const enhancedTagsOf = (signals: ReadonlyArray<Marked>, segments: ReadonlyArray<Pick<IndexedSegment, "n" | "start">>, slack: number) => {
  const tags = new Map<number, Array<string>>()
  const tag = (n: number, lines: ReadonlyArray<string>) => tags.set(n, [...(tags.get(n) ?? []), ...lines])
  const firstFrom = (at: number) => segments.find(({ start }) => start >= at - slack)
  for (const signal of signals) {
    const { bytes } = signal
    if (bytes === null) continue
    const opening = firstFrom(signal.event.start)
    if (opening === undefined) continue
    const seconds = breakSecondsOf(signal)
    const out = signal.decoded === null ? true : signal.decoded.out
    if (out !== true || seconds <= 0) {
      if (out === false) tag(opening.n, ["#EXT-X-CUE-IN"])
      continue
    }
    const end = signal.event.start + seconds
    for (const segment of segments.filter(({ start }) => start >= opening.start && start < end - slack)) {
      const elapsed = segment === opening ? null : segment.start - opening.start
      tag(segment.n, [...(elapsed === null ? assetTagsOf(signal.event) : []), ...cueOutTagsOf(bytes, seconds, elapsed, segment === opening)])
    }
    const back = firstFrom(end)
    if (back !== undefined) tag(back.n, ["#EXT-X-CUE-IN"])
  }
  return tags
}
