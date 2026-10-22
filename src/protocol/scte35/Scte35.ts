import { type BitReader, bitReaderOf, bitWriterOf } from "beeframe/base/Bits"
import { crc32, descriptorsOf } from "beeframe/base/Bytes"
import { PTS_WRAP, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { type Upid, type UpidBytes, upidOf } from "./Segmentation.ts"

/**
 * SCTE 214-1: an MPD EventStream of XML-wrapped binary sections, the scheme of a binary section in an `emsg` or an MPD
 * event, and an MPD EventStream of sections as `<scte35:SpliceInfoSection>` XML.
 */
export const SCTE35_SCHEMES = { xmlBin: "urn:scte:scte35:2014:xml+bin", inband: "urn:scte:scte35:2013:bin", xml: "urn:scte:scte35:2013:xml" } as const

/** SCTE 35 Table 7: the splice_command_types beeframe reads and writes. */
export const SPLICE_COMMANDS = { spliceInsert: 0x05, timeSignal: 0x06 } as const

const SEGMENTATION_DESCRIPTOR = 0x02
const CUEI = 0x43554549

/** SCTE 35 Table 23: the segmentation_type_ids that start and end each kind of segment beeframe reads. */
export const SEGMENTATION_TYPES = {
  program: { start: 0x10, end: 0x11 },
  break: { start: 0x22, end: 0x23 },
  providerAdvertisement: { start: 0x30, end: 0x31 },
  distributorAdvertisement: { start: 0x32, end: 0x33 },
  providerPlacementOpportunity: { start: 0x34, end: 0x35 },
  distributorPlacementOpportunity: { start: 0x36, end: 0x37 },
  providerOverlayPlacementOpportunity: { start: 0x38, end: 0x39 },
  distributorOverlayPlacementOpportunity: { start: 0x3a, end: 0x3b },
  providerAdBlock: { start: 0x44, end: 0x45 },
  distributorAdBlock: { start: 0x46, end: 0x47 },
  network: { start: 0x50, end: 0x51 }
} as const

type SegmentKind = keyof typeof SEGMENTATION_TYPES

const startsOf = (kinds: ReadonlyArray<SegmentKind>): ReadonlySet<number> => new Set(kinds.map((kind) => SEGMENTATION_TYPES[kind].start))
const endsOf = (kinds: ReadonlyArray<SegmentKind>): ReadonlySet<number> => new Set(kinds.map((kind) => SEGMENTATION_TYPES[kind].end))

/**
 * The 32-bit event id of a splice or an event at `seconds`, its millisecond wrapped to an unsigned 32-bit integer, so a
 * time before zero or past 2^32 ms is an id like any other: a break's `splice_event_id` or `segmentation_event_id` and
 * the `availId` its tracking lists it under, an ID3 event's id; epoch seconds on a live stream, seconds into a
 * finished one.
 */
export const eventIdOf = (seconds: number): number => Math.round(seconds * 1000) >>> 0

export const ticks = (seconds: number): number => ((Math.round(seconds * TICKS_PER_SECOND) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP

/** The pts_adjustment that puts a pts_time of `ptsTime` ticks at `seconds` on the 33-bit clock. */
export const ptsAdjustmentTo = (ptsTime: number, seconds: number): number => (((ticks(seconds) - ptsTime) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP

/** `ptsAdjustment` moved on by `seconds`, as a splicer that shifts a section's timeline writes it. */
export const ptsAdjustmentShifted = (ptsAdjustment: number, seconds: number): number => (ptsAdjustment + ticks(seconds)) % PTS_WRAP

/**
 * Times and durations in 90 kHz ticks. A splice_insert without `pts` is splice_immediate; time_signal carries a Provider
 * Placement Opportunity start (out) or end, or under `opportunity: "overlay"` a Provider Overlay Placement Opportunity's.
 */
export interface Cue {
  readonly command: "splice_insert" | "time_signal"
  readonly id: number
  readonly out: boolean
  readonly pts: number | null
  readonly duration: number | null
  readonly opportunity?: "placement" | "overlay"
  /** A time_signal's segmentation descriptor's own type id and UPID, in place of the opportunity's and none. */
  readonly segmentation?: CueSegmentation
  /** A splice_insert's unique_program_id, avail_num and avails_expected; absent writes 0 for each. */
  readonly insert?: SpliceInsertNumbering | undefined
}

/** SCTE 35 9.7.3: which program and which of its avails a splice_insert opens. */
export interface SpliceInsertNumbering {
  readonly uniqueProgramId: number
  readonly availNum: number
  readonly availsExpected: number
}

/** SCTE 35 10.3.3.1: a segmentation_descriptor's segment_num and segments_expected, and sub_segment_num and sub_segments_expected, written where Table 23 gives the type sub-segments. */
export interface SegmentNumbering {
  readonly segmentNum: number
  readonly segmentsExpected: number
  readonly subSegmentNum: number
  readonly subSegmentsExpected: number
}

const UNNUMBERED: SegmentNumbering = { segmentNum: 0, segmentsExpected: 0, subSegmentNum: 0, subSegmentsExpected: 0 }

/** What a time_signal's segmentation descriptor states of its own: its segmentation_type_id (SCTE 35 Table 23) and UPID (Table 22). */
export interface CueSegmentation {
  readonly typeId: number
  readonly upid: UpidBytes
  /** Absent writes 0 for each. */
  readonly numbering?: SegmentNumbering
}

/** SCTE 35 10.3.3.1: the segmentation_type_ids followed by sub_segment_num and sub_segments_expected. */
const SUB_SEGMENTED = startsOf([
  "providerAdvertisement",
  "distributorAdvertisement",
  "providerPlacementOpportunity",
  "distributorPlacementOpportunity",
  "providerOverlayPlacementOpportunity",
  "distributorOverlayPlacementOpportunity",
  "providerAdBlock",
  "distributorAdBlock"
])

const AVAIL_KINDS = ["break", "providerAdvertisement", "distributorAdvertisement", "providerPlacementOpportunity", "distributorPlacementOpportunity"] as const

const OVERLAY_KINDS = ["providerOverlayPlacementOpportunity", "distributorOverlayPlacementOpportunity"] as const

/**
 * SCTE 35 Table 23: the segmentation_type_ids that open a linear ad avail, as MediaTailor and MediaLive read a
 * time_signal — Break, Provider and Distributor Advertisement, Provider and Distributor Placement Opportunity. Program,
 * Chapter, Content Identification, Network and the rest open none.
 */
export const AVAIL_STARTS = startsOf(AVAIL_KINDS)

/** SCTE 35 Table 23: the segmentation_type_ids that close a linear ad avail. */
export const AVAIL_ENDS = endsOf(AVAIL_KINDS)

/** SCTE 35 Table 23: Provider and Distributor Overlay Placement Opportunity Start, a non-linear ad over content that plays on, never a linear avail. */
export const OVERLAY_STARTS = startsOf(OVERLAY_KINDS)

export const OVERLAY_ENDS = endsOf(OVERLAY_KINDS)

const OPPORTUNITY = { placement: SEGMENTATION_TYPES.providerPlacementOpportunity, overlay: SEGMENTATION_TYPES.providerOverlayPlacementOpportunity } as const

type BitWriter = ReturnType<typeof bitWriterOf>

const spliceTime = (w: BitWriter, pts: number | null) => (pts === null ? w.put(0, 1).put(0x7f, 7) : w.put(1, 1).put(0x3f, 6).put(pts, 33))

const commandOf = ({ command, duration, id, insert, opportunity = "placement", out, pts, segmentation }: Cue) => {
  if (command === "time_signal") {
    const d = bitWriterOf().put(CUEI, 32).put(id, 32).put(0, 1).put(1, 1).put(0x3f, 6)
    d.put(1, 1).put(duration === null ? 0 : 1, 1).put(1, 1).put(0x1f, 5)
    if (duration !== null) d.put(duration, 40)
    const upid = segmentation?.upid.bytes ?? new Uint8Array()
    const typeId = segmentation?.typeId ?? (out ? OPPORTUNITY[opportunity].start : OPPORTUNITY[opportunity].end)
    d.put(segmentation?.upid.type ?? 0, 8).put(upid.length, 8)
    for (const byte of upid) d.put(byte, 8)
    const numbering = segmentation?.numbering ?? UNNUMBERED
    d.put(typeId, 8).put(numbering.segmentNum, 8).put(numbering.segmentsExpected, 8)
    if (SUB_SEGMENTED.has(typeId)) d.put(numbering.subSegmentNum, 8).put(numbering.subSegmentsExpected, 8)
    const descriptor = d.bytes()
    return { type: SPLICE_COMMANDS.timeSignal, command: spliceTime(bitWriterOf(), pts).bytes(), descriptors: [SEGMENTATION_DESCRIPTOR, descriptor.length, ...descriptor] }
  }
  const w = bitWriterOf().put(id, 32).put(0, 1).put(0x7f, 7)
  w.put(out ? 1 : 0, 1).put(1, 1).put(duration === null ? 0 : 1, 1).put(pts === null ? 1 : 0, 1).put(1, 1).put(0x7, 3)
  if (pts !== null) spliceTime(w, pts)
  if (duration !== null) w.put(1, 1).put(0x3f, 6).put(duration, 33)
  w.put(insert?.uniqueProgramId ?? 0, 16).put(insert?.availNum ?? 0, 8).put(insert?.availsExpected ?? 0, 8)
  return { type: SPLICE_COMMANDS.spliceInsert, command: w.bytes(), descriptors: [] }
}

/** A splice_info_section (SCTE 35 9.6): sap_type 3, tier 0xFFF, unencrypted, pts_adjustment 0, CRC_32 last. */
export const encodeCue = (cue: Cue): Uint8Array => {
  const { command, descriptors, type } = commandOf(cue)
  const body = bitWriterOf().put(0, 8).put(0, 1).put(0, 6).put(0, 33).put(0, 8).put(0xfff, 12).put(command.length, 12).put(type, 8).bytes()
  const rest = [...body, ...command, descriptors.length >> 8, descriptors.length & 0xff, ...descriptors]
  const head = bitWriterOf().put(0xfc, 8).put(0, 1).put(0, 1).put(3, 2).put(rest.length + 4, 12).bytes()
  const section = Uint8Array.from([...head, ...rest, 0, 0, 0, 0])
  new DataView(section.buffer).setUint32(section.length - 4, crc32(section.subarray(0, -4)))
  return section
}

/** A complete section with its pts_adjustment (SCTE 35 9.6) set and CRC_32 restated: how a splicer moves a cue onto its output's timeline, the rest of it verbatim. */
export const withPtsAdjustment = (section: Uint8Array, ptsAdjustment: number): Uint8Array => {
  const moved = section.slice()
  const view = new DataView(moved.buffer)
  moved[4] = (moved[4]! & 0xfe) | Math.floor(ptsAdjustment / 2 ** 32)
  view.setUint32(5, ptsAdjustment % 2 ** 32)
  view.setUint32(moved.length - 4, crc32(moved.subarray(0, -4)))
  return moved
}

export interface Decoded {
  readonly tableId: number
  readonly command: number
  /** A splice_insert's splice_event_id, a time_signal's first segmentation_event_id. */
  readonly id: number | null
  /**
   * Whether the section opens (`true`) or closes (`false`) a linear ad avail: a splice_insert's out_of_network_indicator,
   * a time_signal's first segmentation type in `AVAIL_STARTS` or `AVAIL_ENDS`; `null` for a cancelled event and any other type.
   */
  readonly out: boolean | null
  readonly ptsTime: number | null
  readonly ptsAdjustment: number
  /** A splice_insert's break_duration, a time_signal's first segmentation_duration. */
  readonly duration: number | null
  /** A splice_insert's break_duration auto_return; `null` when it states no duration. */
  readonly autoReturn: boolean | null
  /** A splice_insert's unique_program_id, avail_num and avails_expected (SCTE 35 9.7.3); `null` for any other command. */
  readonly insert: SpliceInsertNumbering | null
  /** Every segmentation_descriptor of the section, whatever its command, in order. */
  readonly segmentations: ReadonlyArray<Segmentation>
  readonly crcValid: boolean
}

/** A segmentation_descriptor (SCTE 35 10.3.3.1); a cancelled one states only its event id. */
export interface Segmentation {
  readonly eventId: number
  readonly cancelled: boolean
  readonly typeId: number
  /** In 90 kHz ticks; `null` when it states none. */
  readonly duration: number | null
  readonly upid: Upid
  readonly segmentNum: number
  readonly segmentsExpected: number
  /** Stated for the types Table 23 gives sub-segments, when the descriptor is long enough to hold them. */
  readonly subSegment: { readonly num: number; readonly expected: number } | null
  /** `null` when delivery_not_restricted_flag is set. */
  readonly restrictions: { readonly webDeliveryAllowed: boolean; readonly noRegionalBlackout: boolean; readonly archiveAllowed: boolean; readonly deviceRestrictions: number } | null
}

const CANCELLED: Omit<Segmentation, "eventId"> = {
  cancelled: true,
  typeId: 0,
  duration: null,
  upid: upidOf({ type: 0, bytes: new Uint8Array() }),
  segmentNum: 0,
  segmentsExpected: 0,
  subSegment: null,
  restrictions: null
}

const segmentationOf = (body: Uint8Array): Segmentation | null => {
  if (body.length < 9) return null
  const r = bitReaderOf(body, 0).skip(32)
  const eventId = r.bits(32)
  if (r.bit() === 1) return { ...CANCELLED, eventId }
  r.skip(7)
  const program = r.bit() === 1
  const hasDuration = r.bit() === 1
  const restricted = r.bit() === 0
  const restrictions = restricted
    ? { webDeliveryAllowed: r.bit() === 1, noRegionalBlackout: r.bit() === 1, archiveAllowed: r.bit() === 1, deviceRestrictions: r.bits(2) }
    : (r.skip(5), null)
  if (!program) r.skip(r.bits(8) * 48)
  const duration = hasDuration ? r.bits(40) : null
  const type = r.bits(8)
  const length = r.bits(8)
  const at = r.at >> 3
  if (at + length + 3 > body.length) return null
  const upid = upidOf({ type, bytes: body.slice(at, at + length) })
  r.skip(length * 8)
  const typeId = r.bits(8)
  const segmentNum = r.bits(8)
  const segmentsExpected = r.bits(8)
  const subSegment = SUB_SEGMENTED.has(typeId) && (r.at >> 3) + 2 <= body.length ? { num: r.bits(8), expected: r.bits(8) } : null
  return { eventId, cancelled: false, typeId, duration, upid, segmentNum, segmentsExpected, subSegment, restrictions }
}

const segmentationsOf = (loop: Uint8Array): ReadonlyArray<Segmentation> => {
  const found: Array<Segmentation> = []
  for (const { body, tag } of descriptorsOf(loop)) {
    if (tag !== SEGMENTATION_DESCRIPTOR || body.length < 4 || new DataView(body.buffer, body.byteOffset, 4).getUint32(0) !== CUEI) continue
    const each = segmentationOf(body)
    if (each !== null) found.push(each)
  }
  return found
}

const timeOf = (r: BitReader) => (r.bit() === 1 ? r.skip(6).bits(33) : (r.skip(7), null))

const availOutOf = (segmentation: Segmentation | undefined) => {
  if (segmentation === undefined) return null
  if (AVAIL_STARTS.has(segmentation.typeId)) return true
  return AVAIL_ENDS.has(segmentation.typeId) ? false : null
}

const UNSTATED = { id: null, out: null, ptsTime: null, duration: null, autoReturn: null, insert: null } as const

/** The fields beeframe checks; `null` for a section too short to hold its own length. */
export const decodeCue = (bytes: Uint8Array): Decoded | null => {
  if (bytes.length < 3) return null
  const head = bitReaderOf(bytes, 0)
  const tableId = head.bits(8)
  const length = head.skip(4).bits(12)
  if (bytes.length < 3 + length || length < 17) return null
  const section = bytes.subarray(0, 3 + length)
  const r = bitReaderOf(section, 0).skip(24 + 8 + 1 + 6)
  const ptsAdjustment = r.bits(33)
  const commandLength = r.skip(8 + 12).bits(12)
  const command = r.bits(8)
  const commandEnd = (r.at >> 3) + commandLength
  const loop = commandEnd + 2 <= section.length - 4 ? bitReaderOf(section, commandEnd).bits(16) : 0
  const segmentations = segmentationsOf(section.subarray(commandEnd + 2, Math.min(commandEnd + 2 + loop, section.length - 4)))
  const read = { ...UNSTATED, tableId, command, ptsAdjustment, segmentations, crcValid: crc32(section) === 0 }
  if (command === SPLICE_COMMANDS.timeSignal) {
    const [first] = segmentations
    return { ...read, ptsTime: timeOf(r), id: first?.eventId ?? null, out: availOutOf(first), duration: first?.duration ?? null }
  }
  if (command !== SPLICE_COMMANDS.spliceInsert) return read
  const id = r.bits(32)
  if (r.bit() === 1) return { ...read, id }
  r.skip(7)
  const out = r.bit() === 1
  const program = r.bit() === 1
  const hasDuration = r.bit() === 1
  const immediate = r.bit() === 1
  r.skip(4)
  const ptsTime = program && !immediate ? timeOf(r) : null
  if (!program) {
    for (let components = r.bits(8); components > 0; components--) {
      r.skip(8)
      if (!immediate) timeOf(r)
    }
  }
  const autoReturn = hasDuration ? r.bit() === 1 : null
  const duration = hasDuration ? r.skip(6).bits(33) : null
  return { ...read, id, out, ptsTime, duration, autoReturn, insert: { uniqueProgramId: r.bits(16), availNum: r.bits(8), availsExpected: r.bits(8) } }
}
