import { bytesOfBase64 } from "beeframe/base/Bytes"
import { cueOutTagsOf } from "beeframe/scte35/HlsTags"
import { ASSET_PREFIX } from "beeframe/breaks/Cues"
import { decodeCue, type Decoded } from "beeframe/scte35"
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
const SEGMENTATION_TYPES = {
  PROGRAM: [0x10, 0x11],
  BREAK: [0x22, 0x23],
  PROVIDER_ADVERTISEMENT: [0x30, 0x31],
  DISTRIBUTOR_ADVERTISEMENT: [0x32, 0x33],
  PROVIDER_PLACEMENT_OPPORTUNITY: [0x34, 0x35],
  DISTRIBUTOR_PLACEMENT_OPPORTUNITY: [0x36, 0x37],
  PROVIDER_OVERLAY_PLACEMENT_OPPORTUNITY: [0x38, 0x39],
  DISTRIBUTOR_OVERLAY_PLACEMENT_OPPORTUNITY: [0x3a, 0x3b]
} as const

export type ScteType = "SPLICE_INSERT" | keyof typeof SEGMENTATION_TYPES

const SPLICE_INSERT = 0x05

/** The sections MediaPackage's `ScteFilter` of `types` keeps: a `splice_insert`, or a `time_signal` by its segmentation type. */
export const scteTypesOf = (types: ReadonlyArray<ScteType>) => {
  const segmentation = new Set(types.flatMap((type): ReadonlyArray<number> => (type === "SPLICE_INSERT" ? [] : SEGMENTATION_TYPES[type])))
  const spliceInsert = types.includes("SPLICE_INSERT")
  return (section: Decoded | null) =>
    section !== null && (section.command === SPLICE_INSERT ? spliceInsert : section.segmentationTypeId !== null && segmentation.has(section.segmentationTypeId))
}

/** SCTE 214-1: an `emsg` carries its section under a `urn:scte:scte35:` scheme; any other scheme is not a splice signal. */
const SCTE35_SCHEME = /^urn:scte:scte35:/

/** An event a manifest carries: an SCTE-35 signal with its section's bytes and fields, or another scheme's, `bytes` `null`. */
export interface Marked {
  readonly event: TimedEvent
  readonly bytes: Uint8Array | null
  readonly decoded: Decoded | null
}

/** The SCTE-35 signals `markers` keeps, and every event of any other scheme as it is. @internal */
export const markedOf = (events: ReadonlyArray<TimedEvent>, markers: AdMarkers): ReadonlyArray<Marked> =>
  events.flatMap((event): ReadonlyArray<Marked> => {
    if (!SCTE35_SCHEME.test(event.scheme)) return [{ event, bytes: null, decoded: null }]
    const bytes = bytesOfBase64(event.message.trim())
    if (bytes === undefined) return []
    const decoded = decodeCue(bytes)
    return markers.signals(decoded) ? [{ event, bytes, decoded }] : []
  })

const SCTE35_NS = "http://www.scte.org/schemas/35/2016"

/** SCTE 35 13: a decoded section as `<scte35:SpliceInfoSection>`, of the fields `decodeCue` reads; `null` for a command it cannot state. */
export const spliceInfoXmlOf = (decoded: Decoded): string | null => {
  const time = decoded.ptsTime === null ? "" : `<scte35:SpliceTime ptsTime="${decoded.ptsTime}"/>`
  const open = `<scte35:SpliceInfoSection xmlns:scte35="${SCTE35_NS}" ptsAdjustment="${decoded.ptsAdjustment}">`
  if (decoded.command === SPLICE_INSERT) {
    const cancelled = decoded.out === null
    const attributes = cancelled
      ? `spliceEventId="${decoded.id}" spliceEventCancelIndicator="true"`
      : `spliceEventId="${decoded.id}" spliceEventCancelIndicator="false" outOfNetworkIndicator="${decoded.out}" spliceImmediateFlag="${decoded.ptsTime === null}"`
    const program = cancelled || decoded.ptsTime === null ? "" : `<scte35:Program>${time}</scte35:Program>`
    const duration = decoded.duration === null ? "" : `<scte35:BreakDuration autoReturn="${decoded.autoReturn}" duration="${decoded.duration}"/>`
    return `${open}<scte35:SpliceInsert ${attributes}>${program}${duration}</scte35:SpliceInsert></scte35:SpliceInfoSection>`
  }
  if (decoded.segmentationTypeId === null) return null
  const duration = decoded.duration === null ? "" : ` segmentationDuration="${decoded.duration}"`
  return `${open}<scte35:TimeSignal>${time}</scte35:TimeSignal>`
    + `<scte35:SegmentationDescriptor segmentationEventId="${decoded.id}" segmentationEventCancelIndicator="false"${duration} segmentationTypeId="${decoded.segmentationTypeId}"/>`
    + `</scte35:SpliceInfoSection>`
}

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

/** The seconds a signal's break lasts: its section's duration, else its event's; `0` for none. */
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
