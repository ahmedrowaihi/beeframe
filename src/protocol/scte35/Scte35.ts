import { crc32 } from "beeframe/base/Bytes"
import { PTS_WRAP, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { type Upid, type UpidBytes, upidOf } from "./Segmentation.ts"

/**
 * SCTE 214-1: an MPD EventStream of XML-wrapped binary sections, the scheme of a binary section in an `emsg` or an MPD
 * event, and an MPD EventStream of sections as `<scte35:SpliceInfoSection>` XML.
 */
export const SCTE35_SCHEMES = { xmlBin: "urn:scte:scte35:2014:xml+bin", inband: "urn:scte:scte35:2013:bin", xml: "urn:scte:scte35:2013:xml" } as const

const SPLICE_INSERT = 0x05
const TIME_SIGNAL = 0x06
const PROVIDER_PO_START = 0x34
const PROVIDER_PO_END = 0x35
const CUEI = 0x43554549

export const ticks = (seconds: number): number => ((Math.round(seconds * TICKS_PER_SECOND) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP

class Writer {
  readonly bytes: Array<number> = []
  private byte = 0
  private used = 0
  put(value: number, width: number): this {
    for (let bit = width - 1; bit >= 0; bit--) {
      this.byte = (this.byte << 1) | (Math.floor(value / 2 ** bit) % 2)
      if (++this.used === 8) {
        this.bytes.push(this.byte)
        this.byte = 0
        this.used = 0
      }
    }
    return this
  }
}

class Reader {
  private at = 0
  private readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }
  get(width: number): number {
    let value = 0
    for (let bit = 0; bit < width; bit++, this.at++) value = value * 2 + ((this.bytes[this.at >> 3]! >> (7 - (this.at & 7))) & 1)
    return value
  }
  skip(width: number): this {
    this.at += width
    return this
  }
  get byte(): number {
    return this.at >> 3
  }
}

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
const SUB_SEGMENTED: ReadonlySet<number> = new Set([0x30, 0x32, 0x34, 0x36, 0x38, 0x3a, 0x44, 0x46])

/**
 * SCTE 35 Table 23: the segmentation_type_ids that open a linear ad avail, as MediaTailor and MediaLive read a
 * time_signal — Break, Provider and Distributor Advertisement, Provider and Distributor Placement Opportunity. Program,
 * Chapter, Content Identification, Network and the rest open none.
 */
export const AVAIL_STARTS: ReadonlySet<number> = new Set([0x22, 0x30, 0x32, 0x34, 0x36])

/** SCTE 35 Table 23: the segmentation_type_ids that close a linear ad avail, each one past its start's. */
export const AVAIL_ENDS: ReadonlySet<number> = new Set([...AVAIL_STARTS].map((start) => start + 1))

/** SCTE 35 Table 23: Provider and Distributor Overlay Placement Opportunity Start, a non-linear ad over content that plays on, never a linear avail. */
export const OVERLAY_STARTS: ReadonlySet<number> = new Set([0x38, 0x3a])

export const OVERLAY_ENDS: ReadonlySet<number> = new Set([...OVERLAY_STARTS].map((start) => start + 1))

const availOutOf = (typeId: number) => {
  if (AVAIL_STARTS.has(typeId)) return true
  return AVAIL_ENDS.has(typeId) ? false : null
}

/** SCTE 35 Table 23: each opportunity's segmentation_type_id, start and end. */
const OPPORTUNITY = { placement: [PROVIDER_PO_START, PROVIDER_PO_END], overlay: [0x38, 0x39] } as const

export interface Framing {
  readonly ptsAdjustment?: number
  readonly badCrc?: boolean
}

const spliceTime = (w: Writer, pts: number | null) => (pts === null ? w.put(0, 1).put(0x7f, 7) : w.put(1, 1).put(0x3f, 6).put(pts, 33))

const commandOf = ({ command, duration, id, insert, opportunity = "placement", out, pts, segmentation }: Cue) => {
  if (command === "time_signal") {
    const d = new Writer().put(CUEI, 32).put(id, 32).put(0, 1).put(1, 1).put(0x3f, 6)
    d.put(1, 1).put(duration === null ? 0 : 1, 1).put(1, 1).put(0x1f, 5)
    if (duration !== null) d.put(duration, 40)
    const upid = segmentation?.upid.bytes ?? new Uint8Array()
    const typeId = segmentation?.typeId ?? OPPORTUNITY[opportunity][out ? 0 : 1]
    d.put(segmentation?.upid.type ?? 0, 8).put(upid.length, 8)
    for (const byte of upid) d.put(byte, 8)
    const numbering = segmentation?.numbering ?? UNNUMBERED
    d.put(typeId, 8).put(numbering.segmentNum, 8).put(numbering.segmentsExpected, 8)
    if (SUB_SEGMENTED.has(typeId)) d.put(numbering.subSegmentNum, 8).put(numbering.subSegmentsExpected, 8)
    return { type: TIME_SIGNAL, command: spliceTime(new Writer(), pts).bytes, descriptors: [0x02, d.bytes.length, ...d.bytes] }
  }
  const w = new Writer().put(id, 32).put(0, 1).put(0x7f, 7)
  w.put(out ? 1 : 0, 1).put(1, 1).put(duration === null ? 0 : 1, 1).put(pts === null ? 1 : 0, 1).put(1, 1).put(0x7, 3)
  if (pts !== null) spliceTime(w, pts)
  if (duration !== null) w.put(1, 1).put(0x3f, 6).put(duration, 33)
  w.put(insert?.uniqueProgramId ?? 0, 16).put(insert?.availNum ?? 0, 8).put(insert?.availsExpected ?? 0, 8)
  return { type: SPLICE_INSERT, command: w.bytes, descriptors: [] }
}

/** A splice_info_section (SCTE 35 9.6): sap_type 3, tier 0xFFF, unencrypted, CRC_32 last. */
export const encodeCue = (cue: Cue, { badCrc = false, ptsAdjustment = 0 }: Framing): Uint8Array => {
  const { command, descriptors, type } = commandOf(cue)
  const body = new Writer().put(0, 8).put(0, 1).put(0, 6).put(ptsAdjustment, 33).put(0, 8).put(0xfff, 12).put(command.length, 12).put(type, 8).bytes
  const rest = [...body, ...command, descriptors.length >> 8, descriptors.length & 0xff, ...descriptors]
  const head = new Writer().put(0xfc, 8).put(0, 1).put(0, 1).put(3, 2).put(rest.length + 4, 12).bytes
  const section = Uint8Array.from([...head, ...rest, 0, 0, 0, 0])
  const crc = (crc32(section.subarray(0, -4)) ^ (badCrc ? 0xffffffff : 0)) >>> 0
  new DataView(section.buffer).setUint32(section.length - 4, crc)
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
  readonly id: number | null
  /**
   * Whether the section opens (`true`) or closes (`false`) a linear ad avail: a splice_insert's out_of_network_indicator,
   * a time_signal's segmentation type in `AVAIL_STARTS` or `AVAIL_ENDS`; `null` for a cancelled event and any other type.
   */
  readonly out: boolean | null
  readonly ptsTime: number | null
  readonly ptsAdjustment: number
  readonly duration: number | null
  /** A splice_insert's break_duration auto_return; `null` when it states no duration. */
  readonly autoReturn: boolean | null
  /** A time_signal's first segmentation_descriptor's segmentation_type_id (SCTE 35 Table 23). */
  readonly segmentationTypeId: number | null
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
  const r = new Reader(body).skip(32)
  const eventId = r.get(32)
  if (r.get(1) === 1) return { ...CANCELLED, eventId }
  r.skip(7)
  const program = r.get(1) === 1
  const hasDuration = r.get(1) === 1
  const restricted = r.get(1) === 0
  const restrictions = restricted
    ? { webDeliveryAllowed: r.get(1) === 1, noRegionalBlackout: r.get(1) === 1, archiveAllowed: r.get(1) === 1, deviceRestrictions: r.get(2) }
    : (r.skip(5), null)
  if (!program) r.skip(r.get(8) * 48)
  const duration = hasDuration ? r.get(40) : null
  const type = r.get(8)
  const length = r.get(8)
  const at = r.byte
  if (at + length + 3 > body.length) return null
  const upid = upidOf({ type, bytes: body.slice(at, at + length) })
  r.skip(length * 8)
  const typeId = r.get(8)
  const segmentNum = r.get(8)
  const segmentsExpected = r.get(8)
  const subSegment = SUB_SEGMENTED.has(typeId) && r.byte + 2 <= body.length ? { num: r.get(8), expected: r.get(8) } : null
  return { eventId, cancelled: false, typeId, duration, upid, segmentNum, segmentsExpected, subSegment, restrictions }
}

/** Each segmentation_descriptor of a descriptor loop, skipping every other descriptor and any not of the `CUEI` identifier. */
const segmentationsOf = (loop: Uint8Array): ReadonlyArray<Segmentation> => {
  const found: Array<Segmentation> = []
  for (let at = 0; at + 2 <= loop.length; at += 2 + loop[at + 1]!) {
    const body = loop.subarray(at + 2, at + 2 + loop[at + 1]!)
    if (loop[at] !== 0x02 || body.length < 4 || new DataView(body.buffer, body.byteOffset, 4).getUint32(0) !== CUEI) continue
    const each = segmentationOf(body)
    if (each !== null) found.push(each)
  }
  return found
}

const timeOf = (r: Reader) => (r.get(1) === 1 ? r.skip(6).get(33) : (r.skip(7), null))

/** The fields beeframe checks; `null` for a section too short to hold its own length. */
export const decodeCue = (bytes: Uint8Array): Decoded | null => {
  if (bytes.length < 3) return null
  const head = new Reader(bytes)
  const tableId = head.get(8)
  const length = head.skip(4).get(12)
  if (bytes.length < 3 + length || length < 17) return null
  const section = bytes.subarray(0, 3 + length)
  const r = new Reader(section).skip(24 + 8 + 1 + 6)
  const ptsAdjustment = r.get(33)
  const commandLength = r.skip(8 + 12).get(12)
  const command = r.get(8)
  const commandEnd = r.byte + commandLength
  let id: number | null = null
  let out: boolean | null = null
  let ptsTime: number | null = null
  let duration: number | null = null
  let autoReturn: boolean | null = null
  let segmentationTypeId: number | null = null
  let insert: Decoded["insert"] = null
  if (command === SPLICE_INSERT) {
    id = r.get(32)
    if (r.get(1) === 0) {
      r.skip(7)
      out = r.get(1) === 1
      const program = r.get(1) === 1
      const hasDuration = r.get(1) === 1
      const immediate = r.get(1) === 1
      r.skip(4)
      if (program && !immediate) ptsTime = timeOf(r)
      if (!program) {
        for (let components = r.get(8); components > 0; components--) {
          r.skip(8)
          if (!immediate) timeOf(r)
        }
      }
      if (hasDuration) {
        autoReturn = r.get(1) === 1
        duration = r.skip(6).get(33)
      }
      insert = { uniqueProgramId: r.get(16), availNum: r.get(8), availsExpected: r.get(8) }
    }
  } else if (command === TIME_SIGNAL) {
    ptsTime = timeOf(r)
    const loop = new Reader(section.subarray(commandEnd)).get(16)
    const descriptors = new Reader(section.subarray(commandEnd + 2, commandEnd + 2 + loop))
    if (loop >= 17 && descriptors.get(8) === 0x02 && descriptors.skip(8).get(32) === CUEI) {
      id = descriptors.get(32)
      if (descriptors.get(1) === 0) {
        descriptors.skip(7)
        const program = descriptors.get(1) === 1
        const hasDuration = descriptors.get(1) === 1
        descriptors.skip(6)
        if (!program) descriptors.skip(descriptors.get(8) * 48)
        if (hasDuration) duration = descriptors.get(40)
        descriptors.skip(8)
        descriptors.skip(descriptors.get(8) * 8)
        segmentationTypeId = descriptors.get(8)
        out = availOutOf(segmentationTypeId)
      }
    }
  }
  const loop = commandEnd + 2 <= section.length - 4 ? new Reader(section.subarray(commandEnd)).get(16) : 0
  const segmentations = segmentationsOf(section.subarray(commandEnd + 2, Math.min(commandEnd + 2 + loop, section.length - 4)))
  return { tableId, command, id, out, ptsTime, ptsAdjustment, duration, autoReturn, segmentationTypeId, insert, segmentations, crcValid: crc32(section) === 0 }
}
