import { crc32 } from "beeframe/base/Bytes"
import { payloadAt, SYNC, TS_PACKET_BYTES } from "../Ts.ts"

export const PAYLOAD_BYTES = TS_PACKET_BYTES - 4

export const PMT_PID = 0x100
export const VIDEO_PID = 0x101
export const AUDIO_PID = 0x102

export const packetsOf = (ts: Uint8Array) => Array.from({ length: ts.length / TS_PACKET_BYTES }, (_, at) => ts.subarray(at * TS_PACKET_BYTES, (at + 1) * TS_PACKET_BYTES))

export const payloadOf = (packet: Uint8Array) => packet.subarray(payloadAt(packet, 0))

/** A PES already stuffed to whole packets, cut into TS packets on `pid` numbered on from `continuity`, the first opening the unit. */
export const packetsOfPes = (pid: number, continuity: number, pes: Uint8Array) =>
  Array.from({ length: pes.length / PAYLOAD_BYTES }, (_, n) =>
    Uint8Array.from([SYNC, (n === 0 ? 0x40 : 0) | (pid >> 8), pid & 0xff, 0x10 | ((continuity + n) & 0x0f), ...pes.subarray(n * PAYLOAD_BYTES, (n + 1) * PAYLOAD_BYTES)]))

/** ISO/IEC 13818-1 2.4.3.7: a PTS field of `'0010'`, in 90 kHz ticks, with its marker bits. */
export const ptsBytesOf = (pts: number) => [0x21 | ((Math.floor(pts / 2 ** 30) & 0x07) << 1), Math.floor(pts / 2 ** 22) & 0xff, ((Math.floor(pts / 2 ** 15) & 0x7f) << 1) | 1, Math.floor(pts / 2 ** 7) & 0xff, ((pts & 0x7f) << 1) | 1]

/** ISO/IEC 13818-1 2.4.3.5: a PCR in 27 MHz ticks as its six bytes, base and extension. */
export const pcrBytesOf = (pcr: number) => {
  const base = Math.floor(pcr / 300)
  const extension = pcr % 300
  return [Math.floor(base / 2 ** 25) & 0xff, Math.floor(base / 2 ** 17) & 0xff, Math.floor(base / 2 ** 9) & 0xff, Math.floor(base / 2) & 0xff, ((base & 1) << 7) | 0x7e | (extension >> 8), extension & 0xff]
}

export interface PacketFields {
  readonly pid: number
  readonly cc: number
  /** Defaults to whether it carries a section or opens a PES. */
  readonly unit?: boolean
  readonly payload?: boolean
  /** In 27 MHz ticks, in an adaptation field. */
  readonly pcr?: number
  readonly discontinuity?: boolean
  /** A whole section, behind a zero `pointer_field`. */
  readonly section?: ReadonlyArray<number>
  /** A video PES header stating this PTS. */
  readonly pts?: number
}

/** One transport packet, stuffed with `0xff`; without a payload it is all adaptation field. */
export const packetOf = ({ cc, discontinuity = false, payload = true, pcr, pid, pts, section, unit = section !== undefined || pts !== undefined }: PacketFields) => {
  const packet = new Uint8Array(TS_PACKET_BYTES).fill(0xff)
  const stuffing = payload ? [] : [TS_PACKET_BYTES - 5, 0]
  const flags = discontinuity ? 0x90 : 0x10
  const adaptation = pcr === undefined ? stuffing : [7, flags, ...pcrBytesOf(pcr)]
  packet.set([SYNC, (unit ? 0x40 : 0) | (pid >> 8), pid & 0xff, (adaptation.length > 0 ? 0x20 : 0) | (payload ? 0x10 : 0) | (cc & 0xf), ...adaptation])
  const at = 4 + adaptation.length
  if (section !== undefined) packet.set([0, ...section], at)
  if (pts !== undefined) packet.set([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, ...ptsBytesOf(pts)], at)
  return packet
}

/** A long-form section of `table` around `body`, its CRC_32 stated. */
export const sectionOf = (table: number, body: ReadonlyArray<number>) => {
  const section = Uint8Array.from([table, 0xb0 | ((body.length + 4) >> 8), (body.length + 4) & 0xff, ...body, 0, 0, 0, 0])
  new DataView(section.buffer).setUint32(section.length - 4, crc32(section.subarray(0, -4)))
  return [...section]
}

/** A PAT naming the NIT on 0x10 and program 1 on `PMT_PID`. */
export const patOf = (cc: number) => packetOf({ pid: 0, cc, section: sectionOf(0, [0, 1, 0xc1, 0, 0, 0, 0, 0xe0, 0x10, 0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]) })

/** Program 1's PMT: AVC on `VIDEO_PID`, which carries the PCR, and AAC on `AUDIO_PID`. */
export const pmtOf = (cc: number) =>
  packetOf({ pid: PMT_PID, cc, section: sectionOf(2, [0, 1, 0xc1, 0, 0, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0, 0x1b, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0, 0x0f, 0xe0 | (AUDIO_PID >> 8), AUDIO_PID & 0xff, 0xf0, 0]) })
