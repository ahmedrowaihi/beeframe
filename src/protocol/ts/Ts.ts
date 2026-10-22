import { concat } from "beeframe/base/Bytes"
import { decodedUri } from "beeframe/base/Uri"
import { PTS_WRAP, TICKS_PER_SECOND } from "beeframe/base/Numbers"

/** ISO/IEC 13818-1 2.4.3.2: every transport packet is 188 bytes and opens with the sync byte. */
export const TS_PACKET_BYTES = 188

/** The sync byte every transport packet opens with. */
export const SYNC = 0x47
/** The PID the PAT is carried on. */
export const PAT_PID = 0
/** The PID of null packets, whose continuity counter means nothing. */
export const NULL_PID = 0x1fff
/** The `table_id` of a PMT section. */
export const PMT_TABLE = 2
/** The PID the CAT is carried on, and its `table_id`. */
export const CAT_PID = 1
export const CAT_TABLE = 1

const PCR_FLAG = 0x10
const DISCONTINUITY = 0x80

/** The PID of the packet at `at`. */
export const pidOf = (bytes: Uint8Array, at: number) => ((bytes[at + 1]! & 0x1f) << 8) | bytes[at + 2]!

/** Whether the packet at `at` sets `transport_error_indicator`. */
export const hasTransportError = (bytes: Uint8Array, at: number) => (bytes[at + 1]! & 0x80) !== 0

/** Whether the packet at `at` states a `transport_scrambling_control` other than `00`. */
export const isScrambled = (bytes: Uint8Array, at: number) => bytes[at + 3]! >> 6 !== 0

/** Whether the packet at `at` sets `payload_unit_start_indicator`. */
export const startsUnit = (bytes: Uint8Array, at: number) => (bytes[at + 1]! & 0x40) !== 0
const controlOf = (bytes: Uint8Array, at: number) => (bytes[at + 3]! >> 4) & 0x3
/** Whether the packet at `at` carries a payload. */
export const hasPayload = (bytes: Uint8Array, at: number) => (controlOf(bytes, at) & 0x1) !== 0
const hasAdaptation = (bytes: Uint8Array, at: number) => (controlOf(bytes, at) & 0x2) !== 0

/** The continuity counter of the packet at `at`. */
export const ccOf = (bytes: Uint8Array, at: number) => bytes[at + 3]! & 0xf

const flagged = (bytes: Uint8Array, at: number, flag: number) => hasAdaptation(bytes, at) && bytes[at + 4]! > 0 && (bytes[at + 5]! & flag) !== 0

const carriesPcr = (bytes: Uint8Array, at: number) => flagged(bytes, at, PCR_FLAG)

/** ISO/IEC 13818-1 2.4.3.5: the PCR the packet at `at` carries, base × 300 + extension in 27 MHz ticks, or `undefined`. */
export const pcrOf = (bytes: Uint8Array, at: number) => {
  if (!carriesPcr(bytes, at) || bytes[at + 4]! < 7) return undefined
  const base = bytes[at + 6]! * 2 ** 25 + bytes[at + 7]! * 2 ** 17 + bytes[at + 8]! * 2 ** 9 + bytes[at + 9]! * 2 + (bytes[at + 10]! >> 7)
  return base * 300 + (((bytes[at + 10]! & 1) << 8) | bytes[at + 11]!)
}

/** Whether the packet at `at` sets the `discontinuity_indicator`. */
export const marksDiscontinuity = (bytes: Uint8Array, at: number) => flagged(bytes, at, DISCONTINUITY)

/** Where the payload of the packet at `at` begins, past any adaptation field. */
export const payloadAt = (bytes: Uint8Array, at: number) => at + 4 + (hasAdaptation(bytes, at) ? 1 + bytes[at + 4]! : 0)

/** Where the section the packet at `at` opens begins, past its `pointer_field`. */
export const sectionAt = (bytes: Uint8Array, at: number) => {
  const payload = payloadAt(bytes, at)
  return payload + 1 + bytes[payload]!
}

/** ISO/IEC 13818-1 2.4.3.6: whether the packet at `at` opens a PES, a unit starting with the `00 00 01` start code. */
export const opensPes = (bytes: Uint8Array, at: number) => {
  if (!startsUnit(bytes, at)) return false
  const payload = payloadAt(bytes, at)
  return payload + 3 <= at + TS_PACKET_BYTES && bytes[payload] === 0 && bytes[payload + 1] === 0 && bytes[payload + 2] === 1
}

/** Whole 188-byte packets, each opening on the sync byte. */
export const isMpegTs = (bytes: Uint8Array): boolean => {
  if (bytes.length === 0 || bytes.length % TS_PACKET_BYTES !== 0) return false
  for (let at = 0; at < bytes.length; at += TS_PACKET_BYTES) if (bytes[at] !== SYNC) return false
  return true
}

/** ISO/IEC 13818-1 2.4.3.7: the 33-bit PTS or DTS at `at`, five bytes with marker bits, in 90 kHz ticks. */
const ptsAt = (bytes: Uint8Array, at: number) =>
  ((bytes[at]! >> 1) & 0x07) * 2 ** 30 + (((bytes[at + 1]! << 8) | bytes[at + 2]!) >> 1) * 2 ** 15 + (((bytes[at + 3]! << 8) | bytes[at + 4]!) >> 1)

/**
 * ISO/IEC 13818-1 2.4.3.6: the PTS and DTS of the PES `payload` opens with, in 90 kHz ticks, the PTS again where it
 * states no DTS; `undefined` for a payload that opens no PES or states no PTS.
 */
export const pesTimesOf = (payload: Uint8Array): { readonly pts: number; readonly dts: number } | undefined => {
  if (payload.length < 14 || payload[0] !== 0 || payload[1] !== 0 || payload[2] !== 1 || (payload[7]! & 0x80) === 0) return undefined
  const pts = ptsAt(payload, 9)
  return { pts, dts: payload[7]! >> 6 === 3 && payload.length >= 19 ? ptsAt(payload, 14) : pts }
}

const synced = (bytes: Uint8Array, at: number) => bytes[at] === SYNC && (at + TS_PACKET_BYTES >= bytes.length || bytes[at + TS_PACKET_BYTES] === SYNC)

/** `carry` then `bytes` as whole packets, each a sync the next one confirms, and the packet still arriving. */
export const aligned = (carry: Uint8Array, bytes: Uint8Array) => {
  const joined = concat(carry, bytes)
  const packets: Array<number> = []
  let at = 0
  while (at + TS_PACKET_BYTES <= joined.length) {
    if (synced(joined, at)) {
      packets.push(at)
      at += TS_PACKET_BYTES
    } else at++
  }
  const whole = new Uint8Array(packets.length * TS_PACKET_BYTES)
  packets.forEach((from, index) => whole.set(joined.subarray(from, from + TS_PACKET_BYTES), index * TS_PACKET_BYTES))
  return { packets: whole, rest: joined.slice(at) }
}

/** One elementary stream a PMT lists, and its codec as `codecOf` names it. */
export interface ElementaryStream {
  readonly pid: number
  readonly streamType: number
  readonly codec: string | undefined
  /** ISO 639-2, from its ISO_639_language_descriptor, else its teletext or subtitling descriptor's first entry. */
  readonly language: string | undefined
}

/** A service as the SDT names it, EN 300 468 6.2.33. */
export interface Service {
  readonly serviceName: string
  readonly providerName: string
}

/** One program, as its PMT states it. */
export interface Program {
  readonly programNumber: number
  readonly pmtPid: number
  readonly pcrPid: number
  readonly streams: ReadonlyArray<ElementaryStream>
}

/** A program's tables as its PAT and PMTs state them. */
export interface Tables {
  readonly pmts: Set<number>
  /** Each PMT PID's elementary PIDs. */
  readonly streams: Map<number, ReadonlyArray<number>>
  /** Each PMT PID's program, once its PMT has been read. */
  readonly programs: Map<number, Program>
  /** Each program number's service, once the SDT has named it. */
  readonly services: Map<number, Service>
  pcr: number | undefined
  /** The PAT's transport_stream_id. */
  transportStreamId: number | undefined
}

/** Tables before any PAT has been read. */
export const tablesOf = (): Tables => ({ pmts: new Set(), streams: new Map(), programs: new Map(), services: new Map(), pcr: undefined, transportStreamId: undefined })

/** EN 300 468: the PID of the SDT, which names each service. */
export const SDT_PID = 0x11
const SDT_ACTUAL = 0x42
const SERVICE_DESCRIPTOR = 0x48
const LANGUAGE_DESCRIPTORS = new Set([0x0a, 0x56, 0x59])

/** EN 300 468 Annex A: a leading byte below 0x20 selects a character table; UTF-8 (0x15) is read as such, every other as Latin. */
const textOf = (bytes: Uint8Array) => {
  if (bytes[0] === 0x15) return decodedUri(Array.from(bytes.subarray(1), (byte) => `%${byte.toString(16).padStart(2, "0")}`).join("")) ?? ""
  if (bytes[0] === undefined || bytes[0] >= 0x20) return String.fromCharCode(...bytes)
  return String.fromCharCode(...bytes.subarray(bytes[0] === 0x10 ? 3 : 1))
}

const describedLanguageOf = (descriptors: Uint8Array) => {
  for (let at = 0; at + 2 <= descriptors.length; at += 2 + descriptors[at + 1]!) {
    if (LANGUAGE_DESCRIPTORS.has(descriptors[at]!) && descriptors[at + 1]! >= 3) return String.fromCharCode(...descriptors.subarray(at + 2, at + 5))
  }
  return undefined
}

const readServices = (tables: Tables, packets: Uint8Array, section: number, end: number) => {
  for (let entry = section + 11; entry + 5 <= end; ) {
    const loop = ((packets[entry + 3]! & 0xf) << 8) | packets[entry + 4]!
    const descriptors = packets.subarray(entry + 5, Math.min(end, entry + 5 + loop))
    for (let at = 0; at + 2 <= descriptors.length; at += 2 + descriptors[at + 1]!) {
      if (descriptors[at] !== SERVICE_DESCRIPTOR) continue
      const provider = descriptors[at + 3]!
      const name = descriptors[at + 4 + provider]!
      tables.services.set((packets[entry]! << 8) | packets[entry + 1]!, { providerName: textOf(descriptors.subarray(at + 4, at + 4 + provider)), serviceName: textOf(descriptors.subarray(at + 5 + provider, at + 5 + provider + name)) })
    }
    entry += 5 + loop
  }
}

/** The PCR PID of every program whose PMT has been read: an MPTS carries one per program. */
export const pcrPidsOf = (tables: Tables): ReadonlySet<number> => new Set(Array.from(tables.programs.values(), (program) => program.pcrPid))

const PRIVATE_STREAM = 0x06
const REGISTRATION = 0x05

const STREAM_CODECS = new Map([[0x01, "mpeg1"], [0x02, "mpeg2"], [0x03, "mpeg-audio"], [0x04, "mpeg-audio"], [0x0f, "aac"], [0x11, "aac"], [0x15, "timed-metadata"], [0x1b, "avc"], [0x24, "hevc"], [0x81, "ac3"], [0x86, "scte35"], [0x87, "eac3"]])
const DESCRIBED_CODECS = new Map([[0x6a, "ac3"], [0x7a, "eac3"], [0x56, "teletext"], [0x59, "dvb-subtitles"]])
const REGISTERED_CODECS = new Map([["AC-3", "ac3"], ["EAC3", "eac3"], ["Opus", "opus"], ["HEVC", "hevc"], ["CUEI", "scte35"]])

const METADATA_DESCRIPTOR = 0x26
const FORMAT_IDENTIFIED = 0xff
const ID3_FORMAT = [0x49, 0x44, 0x33, 0x20]

/** ISO/IEC 13818-1 2.6.60: a metadata_descriptor whose metadata_format_identifier is `ID3 `, as Apple's Timed Metadata for HTTP Live Streaming states it. */
const describesId3 = (descriptors: Uint8Array) => {
  for (let at = 0; at + 2 <= descriptors.length; at += 2 + descriptors[at + 1]!) {
    if (descriptors[at] !== METADATA_DESCRIPTOR) continue
    const format = at + 4 + (descriptors[at + 2] === 0xff && descriptors[at + 3] === 0xff ? 4 : 0)
    if (descriptors[format] === FORMAT_IDENTIFIED && ID3_FORMAT.every((byte, index) => descriptors[format + 1 + index] === byte)) return true
  }
  return false
}

/**
 * The codec an elementary stream carries: `id3` for timed metadata a metadata_descriptor names `ID3 `, else by its
 * ISO/IEC 13818-1 Table 2-34 `stream_type`, else the `format_identifier` of a registration descriptor in its ES_info
 * `descriptors`, else, for a private stream, its EN 300 468 descriptor; `undefined` for one nothing names.
 */
export const codecOf = (streamType: number, descriptors: Uint8Array): string | undefined => {
  if (streamType === METADATA_STREAM_TYPE && describesId3(descriptors)) return "id3"
  const named = STREAM_CODECS.get(streamType)
  if (named !== undefined) return named
  let described: string | undefined
  for (let at = 0; at + 2 <= descriptors.length; at += 2 + descriptors[at + 1]!) {
    const tag = descriptors[at]!
    const registered = tag === REGISTRATION && at + 6 <= descriptors.length ? REGISTERED_CODECS.get(String.fromCharCode(...descriptors.subarray(at + 2, at + 6))) : undefined
    if (registered !== undefined) return registered
    if (streamType === PRIVATE_STREAM) described ??= DESCRIBED_CODECS.get(tag)
  }
  return described
}

/**
 * `tables` updated from every PAT and PMT section `packets` open, each read from the packet it opens in, as encoders
 * write them.
 */
export const readTables = (tables: Tables, packets: Uint8Array) => {
  for (let at = 0; at < packets.length; at += TS_PACKET_BYTES) {
    const pid = pidOf(packets, at)
    if (!startsUnit(packets, at) || !hasPayload(packets, at) || (pid !== PAT_PID && pid !== SDT_PID && !tables.pmts.has(pid))) continue
    const section = sectionAt(packets, at)
    const end = Math.min(at + TS_PACKET_BYTES, section + 3 + (((packets[section + 1]! & 0xf) << 8) | packets[section + 2]!)) - 4
    if (pid === SDT_PID) {
      if (packets[section] === SDT_ACTUAL) readServices(tables, packets, section, end)
    } else if (pid === PAT_PID && packets[section] === 0) {
      tables.transportStreamId = (packets[section + 3]! << 8) | packets[section + 4]!
      tables.pmts.clear()
      for (let entry = section + 8; entry + 4 <= end; entry += 4) {
        if (((packets[entry]! << 8) | packets[entry + 1]!) !== 0) tables.pmts.add(((packets[entry + 2]! & 0x1f) << 8) | packets[entry + 3]!)
      }
      tables.streams.forEach((_, pmt) => {
        if (!tables.pmts.has(pmt)) tables.streams.delete(pmt)
      })
      tables.programs.forEach((_, pmt) => {
        if (!tables.pmts.has(pmt)) tables.programs.delete(pmt)
      })
    } else if (packets[section] === PMT_TABLE) {
      tables.pcr = ((packets[section + 8]! & 0x1f) << 8) | packets[section + 9]!
      const streams: Array<ElementaryStream> = []
      for (let entry = section + 12 + (((packets[section + 10]! & 0xf) << 8) | packets[section + 11]!); entry + 5 <= end; entry += 5 + (((packets[entry + 3]! & 0xf) << 8) | packets[entry + 4]!)) {
        const info = packets.subarray(entry + 5, Math.min(end, entry + 5 + (((packets[entry + 3]! & 0xf) << 8) | packets[entry + 4]!)))
        streams.push({ pid: ((packets[entry + 1]! & 0x1f) << 8) | packets[entry + 2]!, streamType: packets[entry]!, codec: codecOf(packets[entry]!, info), language: describedLanguageOf(info) })
      }
      tables.streams.set(pid, streams.map((stream) => stream.pid))
      tables.programs.set(pid, { programNumber: (packets[section + 3]! << 8) | packets[section + 4]!, pmtPid: pid, pcrPid: tables.pcr, streams })
    }
  }
}

const STUFFING = 0xff
const sectionLengthOf = (bytes: Uint8Array, at: number) => 3 + (((bytes[at + 1]! & 0xf) << 8) | bytes[at + 2]!)

/**
 * ISO/IEC 13818-1 2.4.4: the PSI and SI sections carried on a PID, reassembled across packets, each returned by the
 * packet that completes it. A packet that opens a section drops any still unfinished, and payload before the first
 * opening is skipped.
 */
export const sectionReaderOf = () => {
  const partial = new Map<number, Uint8Array>()
  return (packets: Uint8Array, at: number): ReadonlyArray<Uint8Array> => {
    if (!hasPayload(packets, at)) return []
    const pid = pidOf(packets, at)
    const payload = payloadAt(packets, at)
    const end = at + TS_PACKET_BYTES
    if (payload >= end) return []
    const opens = startsUnit(packets, at)
    const held = partial.get(pid)
    partial.delete(pid)
    const opening = payload + 1 + packets[payload]!
    const rest = opens ? packets.subarray(payload + 1, Math.min(end, opening)) : packets.subarray(payload, end)
    const pending = held === undefined ? undefined : concat(held, rest)
    const whole: Array<Uint8Array> = []
    if (pending !== undefined && pending.length >= 3 && pending.length >= sectionLengthOf(pending, 0)) whole.push(pending.slice(0, sectionLengthOf(pending, 0)))
    else if (pending !== undefined && !opens) partial.set(pid, pending)
    if (!opens) return whole
    for (let section = opening; section < end && packets[section] !== STUFFING; ) {
      if (section + 3 > end) {
        partial.set(pid, packets.slice(section, end))
        break
      }
      const length = sectionLengthOf(packets, section)
      if (section + length > end) {
        partial.set(pid, packets.slice(section, end))
        break
      }
      whole.push(packets.slice(section, section + length))
      section += length
    }
    return whole
  }
}

/** The offset of the first packet in `packets` that opens a PAT, or -1. */
export const patAt = (packets: Uint8Array) => {
  for (let at = 0; at < packets.length; at += TS_PACKET_BYTES) if (pidOf(packets, at) === PAT_PID && startsUnit(packets, at)) return at
  return -1
}

/**
 * Each PID's last continuity counter sent, and the offset its packets are restamped by until the next cut
 * (`offsets.clear()`), where it is taken again from what was sent.
 */
export interface Continuity {
  readonly sent: Map<number, number>
  readonly offsets: Map<number, number>
}

/** Continuity before anything has been sent. */
export const continuityOf = (): Continuity => ({ sent: new Map(), offsets: new Map() })

/**
 * What a restamp does to the `discontinuity_indicator`: sets it on the first PCR on each PID of `pcrs` not yet in
 * `marked`, adding the PID there, clears it on every packet, or keeps it as it is.
 */
export type Discontinuity = { readonly pcrs: ReadonlySet<number>; readonly marked: Set<number> } | "clear" | "keep"

/**
 * ISO/IEC 13818-1 2.4.3.3: `packets`' continuity counters, in place, run on from what `continuity` last sent on each
 * PID, each packet keeping its distance from the PID's first after the cut, so a packet with no payload repeats the
 * counter and a gap in the input stays one. Null packets are left as they are. A caller copies packets it does not own
 * first.
 */
export const restamp = (continuity: Continuity, packets: Uint8Array, discontinuity: Discontinuity) => {
  for (let at = 0; at < packets.length; at += TS_PACKET_BYTES) {
    const pid = pidOf(packets, at)
    if (pid === NULL_PID) continue
    const cc = ccOf(packets, at)
    let offset = continuity.offsets.get(pid)
    if (offset === undefined) {
      const sent = continuity.sent.get(pid)
      offset = sent === undefined ? 0 : (sent + Number(hasPayload(packets, at)) - cc) & 0xf
      continuity.offsets.set(pid, offset)
    }
    const stamped = (cc + offset) & 0xf
    packets[at + 3] = (packets[at + 3]! & 0xf0) | stamped
    continuity.sent.set(pid, stamped)
    if (discontinuity === "clear") {
      if (hasAdaptation(packets, at) && packets[at + 4]! > 0) packets[at + 5] = packets[at + 5]! & ~DISCONTINUITY
    } else if (discontinuity !== "keep" && discontinuity.pcrs.has(pid) && !discontinuity.marked.has(pid) && carriesPcr(packets, at)) {
      packets[at + 5]! |= DISCONTINUITY
      discontinuity.marked.add(pid)
    }
  }
}

/** A PES packet's payload, past its header, and its PTS in seconds. */
export interface PesPayload {
  readonly time: number
  readonly data: Uint8Array
}

/** One PES packet of `pid`. */
export interface Pes extends PesPayload {
  readonly pid: number
}

const PTS_WRAP_SECONDS = PTS_WRAP / TICKS_PER_SECOND

/** Seconds on the 33-bit PTS clock, those in its upper half read as before zero: a stream starting just short of the wrap runs on through it. */
export const unwrapped = (time: number) => (time >= PTS_WRAP_SECONDS / 2 ? time - PTS_WRAP_SECONDS : time)

/** ISO/IEC 13818-1 2.4.3.6: bytes before `PES_packet_length`'s count starts, and before the header data. */
const LENGTH_FROM = 6
const HEADER_DATA_FROM = 9

const pesLengthOf = (unit: Uint8Array) => (unit[4]! << 8) | unit[5]!

const pesOf = (pid: number, unit: Uint8Array): Pes | undefined => {
  const times = pesTimesOf(unit)
  if (times === undefined) return undefined
  const length = pesLengthOf(unit)
  return { pid, time: times.pts / TICKS_PER_SECOND, data: unit.slice(HEADER_DATA_FROM + unit[8]!, length === 0 ? unit.length : LENGTH_FROM + length) }
}

/**
 * The PES packets of an MPEG-TS stream read as its bytes arrive, each once it is whole: when its `PES_packet_length` is
 * reached, or, for one that states none, when the next one on its PID opens. Only the PIDs `wanted` names are kept, and a
 * PES that states no PTS is dropped.
 */
export const pesReaderOf = () => {
  let carry = new Uint8Array(0)
  const units = new Map<number, { parts: Array<Uint8Array>; size: number }>()
  const finished = (pid: number, found: Array<Pes>) => {
    const unit = units.get(pid)
    units.delete(pid)
    const pes = unit === undefined ? undefined : pesOf(pid, concat(...unit.parts))
    if (pes !== undefined) found.push(pes)
  }
  return (bytes: Uint8Array, wanted: (pid: number) => boolean): ReadonlyArray<Pes> => {
    const { packets, rest } = aligned(carry, bytes)
    carry = rest
    const found: Array<Pes> = []
    for (let at = 0; at < packets.length; at += TS_PACKET_BYTES) {
      const pid = pidOf(packets, at)
      if (!wanted(pid) || !hasPayload(packets, at)) continue
      const payload = packets.slice(payloadAt(packets, at), at + TS_PACKET_BYTES)
      let unit = units.get(pid)
      if (startsUnit(packets, at)) {
        finished(pid, found)
        unit = { parts: [payload], size: payload.length }
        units.set(pid, unit)
      } else {
        if (unit === undefined) continue
        unit.parts.push(payload)
        unit.size += payload.length
      }
      const head = unit.parts[0]!
      if (head.length >= LENGTH_FROM && pesLengthOf(head) > 0 && unit.size >= LENGTH_FROM + pesLengthOf(head)) finished(pid, found)
    }
    return found
  }
}

/** ISO/IEC 13818-1 Table 2-34: metadata carried in PES packets. */
export const METADATA_STREAM_TYPE = 0x15

/** The PID timed ID3 rides as its own PES, as MediaLive's default. */
export const TIMED_METADATA_PID = 502

/** ISO/IEC 13818-1 2.6.60's metadata_descriptor as Apple's Timed Metadata for HTTP Live Streaming states it: format `ID3 `, service 0, no locator. */
export const ID3_METADATA_DESCRIPTOR = Uint8Array.of(0x26, 13, 0xff, 0xff, 0x49, 0x44, 0x33, 0x20, 0xff, 0x49, 0x44, 0x33, 0x20, 0x00, 0x0f)

/** A three-digit teletext page as EN 300 468 6.2.43 and EN 300 706 send it: its magazine (8 as 0) and its page number's two BCD digits. */
export const teletextPageOf = (page: number) => {
  if (!Number.isInteger(page) || page < 100 || page > 899) throw new Error(`teletext page ${page} is not a page from 100 to 899`)
  return { magazine: Math.floor(page / 100) % 8, pageByte: (Math.floor(page / 10) % 10 << 4) | (page % 10) }
}

/** An ISO 639 language code's three bytes, padded with spaces. */
const languageOf = (language: string) => Array.from(language.padEnd(3, " ").slice(0, 3), (char) => char.charCodeAt(0) & 0xff)

/** One page a teletext_descriptor lists: its ISO 639 language, `teletext_type` and three-digit number. */
export interface TeletextListing {
  readonly language: string
  readonly type: number
  readonly page: number
}

/** A teletext_descriptor (EN 300 468 6.2.43) listing `pages`. */
export const teletextDescriptorOf = (pages: ReadonlyArray<TeletextListing>) =>
  Uint8Array.of(0x56, pages.length * 5, ...pages.flatMap(({ language, page, type }) => {
    const { magazine, pageByte } = teletextPageOf(page)
    return [...languageOf(language), (type << 3) | magazine, pageByte]
  }))

/** One service a subtitling_descriptor lists. */
export interface SubtitlingListing {
  readonly language: string
  readonly type: number
  readonly compositionPageId: number
  readonly ancillaryPageId: number
}

/** A subtitling_descriptor (EN 300 468 6.2.41) listing `services`. */
export const subtitlingDescriptorOf = (services: ReadonlyArray<SubtitlingListing>) =>
  Uint8Array.of(0x59, services.length * 8, ...services.flatMap(({ ancillaryPageId, compositionPageId, language, type }) => [...languageOf(language), type, compositionPageId >> 8, compositionPageId & 0xff, ancillaryPageId >> 8, ancillaryPageId & 0xff]))
