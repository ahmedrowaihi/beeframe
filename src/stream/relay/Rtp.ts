import { concat } from "beeframe/base/Bytes"
import { TS_PACKET_BYTES } from "beeframe/ts"

/** RFC 3550 5.1: the fixed header, with no CSRC list and no extension. */
const RTP_HEADER_BYTES = 12

/** RFC 3551 6: MP2T, MPEG-TS packets on a 90 kHz clock. */
const MP2T_PAYLOAD_TYPE = 33

/** SMPTE 2022-1 8.2: the FEC header after the RTP header. */
const FEC_HEADER_BYTES = 16

/** SMPTE 2022-1: FEC packets take a dynamic payload type, 96 by convention. */
const FEC_PAYLOAD_TYPE = 96

/** SMPTE 2022-2: seven TS packets to a datagram, the most a 1500-byte MTU holds with RTP and FEC headers. */
export const DATAGRAM_PACKETS = 7

/** Sequence numbers further than this behind the newest are forgotten, and a packet that far behind is a sender restart. */
const SEQUENCE_HORIZON = 1024

const SEQUENCE_SPAN = 0x10000

/** SMPTE 2022-1 matrix bounds: L 1 to 20 columns, D 4 to 20 rows, L x D at most 100. */
export const FEC_BOUNDS = { l: [1, 20], d: [4, 20], packets: 100 } as const

export interface FecMatrix {
  /** Columns: the packets in a row. */
  readonly l: number
  /** Rows: the packets in a column. */
  readonly d: number
  readonly rowFec: boolean
}

const sequenceDiff = (a: number, b: number) => ((a - b + 0x8000) & 0xffff) - 0x8000

interface RtpPacket {
  readonly sequence: number
  readonly timestamp: number
  readonly ssrc: number
  readonly payloadType: number
  readonly payload: Uint8Array
}

const rtpOf = ({ payload, payloadType, sequence, ssrc, timestamp }: RtpPacket) => {
  const datagram = new Uint8Array(RTP_HEADER_BYTES + payload.length)
  const view = new DataView(datagram.buffer)
  datagram[0] = 0x80
  datagram[1] = payloadType & 0x7f
  view.setUint16(2, sequence & 0xffff)
  view.setUint32(4, timestamp >>> 0)
  view.setUint32(8, ssrc >>> 0)
  datagram.set(payload, RTP_HEADER_BYTES)
  return datagram
}

/** @internal */
export const rtpPacketOf = (datagram: Uint8Array): RtpPacket | undefined => {
  if (datagram.length < RTP_HEADER_BYTES || datagram[0]! >> 6 !== 2) return undefined
  const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
  const extended = (datagram[0]! & 0x10) !== 0
  const listed = RTP_HEADER_BYTES + 4 * (datagram[0]! & 0xf)
  const start = extended && datagram.length >= listed + 4 ? listed + 4 + 4 * view.getUint16(listed + 2) : listed
  const padding = (datagram[0]! & 0x20) !== 0 ? datagram[datagram.length - 1]! : 0
  if (start + padding > datagram.length) return undefined
  return {
    sequence: view.getUint16(2),
    timestamp: view.getUint32(4),
    ssrc: view.getUint32(8),
    payloadType: datagram[1]! & 0x7f,
    payload: datagram.subarray(start, datagram.length - padding)
  }
}

const xorInto = (into: Uint8Array, bytes: Uint8Array) => {
  for (let at = 0; at < bytes.length; at++) into[at]! ^= bytes[at]!
}

interface Protection {
  base: number
  length: number
  payloadType: number
  timestamp: number
  readonly payload: Uint8Array
}

const protectionOf = (bytes: number): Protection => ({ base: 0, length: 0, payloadType: 0, timestamp: 0, payload: new Uint8Array(bytes) })

const fecOf = (protection: Protection, row: boolean, offset: number, na: number) => {
  const fec = new Uint8Array(FEC_HEADER_BYTES + protection.payload.length)
  const view = new DataView(fec.buffer)
  view.setUint16(0, protection.base & 0xffff)
  view.setUint16(2, protection.length)
  fec[4] = 0x80 | (protection.payloadType & 0x7f)
  view.setUint32(8, protection.timestamp >>> 0)
  fec[12] = row ? 0x40 : 0
  fec[13] = offset
  fec[14] = na
  fec.set(protection.payload, FEC_HEADER_BYTES)
  protection.length = 0
  protection.payloadType = 0
  protection.timestamp = 0
  protection.payload.fill(0)
  return fec
}

const protect = (protection: Protection, packet: RtpPacket, first: boolean) => {
  if (first) protection.base = packet.sequence
  protection.length ^= packet.payload.length
  protection.payloadType ^= packet.payloadType
  protection.timestamp = (protection.timestamp ^ packet.timestamp) >>> 0
  xorInto(protection.payload, packet.payload)
}

interface Packetiser {
  readonly ssrc: number
  readonly datagramPackets: number
  readonly matrix: FecMatrix | null
  readonly columns: ReadonlyArray<Protection>
  readonly row: Protection
  sequence: number
  columnSequence: number
  rowSequence: number
  index: number
  carry: Uint8Array
}

/** @internal */
export const packetiserOf = (ssrc: number, sequence: number, datagramPackets: number, matrix: FecMatrix | null): Packetiser => ({
  ssrc,
  datagramPackets,
  matrix,
  columns: Array.from({ length: matrix === null ? 0 : matrix.l }, () => protectionOf(datagramPackets * TS_PACKET_BYTES)),
  row: protectionOf(datagramPackets * TS_PACKET_BYTES),
  sequence,
  columnSequence: sequence,
  rowSequence: sequence,
  index: 0,
  carry: new Uint8Array(0)
})

/** @internal */
export const datagramsOf = (carry: Uint8Array, ts: Uint8Array, packets: number) => {
  const joined = concat(carry, ts)
  const bytes = packets * TS_PACKET_BYTES
  const whole = joined.length - (joined.length % bytes)
  const datagrams: Array<Uint8Array> = []
  for (let at = 0; at < whole; at += bytes) datagrams.push(joined.slice(at, at + bytes))
  return { datagrams, carry: joined.slice(whole) }
}

interface Packetised {
  readonly media: Array<Uint8Array>
  readonly columns: Array<Uint8Array>
  readonly rows: Array<Uint8Array>
}

/** @internal */
export const packetised = (packetiser: Packetiser, ts: Uint8Array, timestamp: number): Packetised => {
  const { carry, datagrams } = datagramsOf(packetiser.carry, ts, packetiser.datagramPackets)
  const out: Packetised = { media: [], columns: [], rows: [] }
  for (const payload of datagrams) {
    const packet = { sequence: packetiser.sequence, timestamp, ssrc: packetiser.ssrc, payloadType: MP2T_PAYLOAD_TYPE, payload }
    out.media.push(rtpOf(packet))
    packetiser.sequence = (packetiser.sequence + 1) & 0xffff
    const { matrix } = packetiser
    if (matrix === null) continue
    const column = packetiser.index % matrix.l
    const row = Math.floor(packetiser.index / matrix.l)
    protect(packetiser.columns[column]!, packet, row === 0)
    if (row === matrix.d - 1) {
      out.columns.push(rtpOf({ sequence: packetiser.columnSequence, timestamp, ssrc: 0, payloadType: FEC_PAYLOAD_TYPE, payload: fecOf(packetiser.columns[column]!, false, matrix.l, matrix.d) }))
      packetiser.columnSequence = (packetiser.columnSequence + 1) & 0xffff
    }
    if (matrix.rowFec) {
      protect(packetiser.row, packet, column === 0)
      if (column === matrix.l - 1) {
        out.rows.push(rtpOf({ sequence: packetiser.rowSequence, timestamp, ssrc: 0, payloadType: FEC_PAYLOAD_TYPE, payload: fecOf(packetiser.row, true, 1, matrix.l) }))
        packetiser.rowSequence = (packetiser.rowSequence + 1) & 0xffff
      }
    }
    packetiser.index = (packetiser.index + 1) % (matrix.l * matrix.d)
  }
  packetiser.carry = carry
  return out
}

interface Fec {
  readonly base: number
  readonly offset: number
  readonly na: number
  readonly length: number
  readonly payload: Uint8Array
}

interface FecDecoder {
  readonly seen: Map<number, Uint8Array>
  pending: Array<Fec>
  newest: number | undefined
}

/**
 * A column FEC packet protects the D packets of one column of an L x D matrix, a row FEC packet the L packets of
 * one row; either recovers a payload when exactly one of the packets it protects is missing. Every path's media and
 * FEC feed one decoder and one sequencer, so a packet lost on one path is taken from another. @internal
 */
export const decoderOf = (): FecDecoder => ({ seen: new Map(), pending: [], newest: undefined })

const forget = (decoder: FecDecoder) => {
  for (const sequence of decoder.seen.keys()) {
    if (sequenceDiff(decoder.newest!, sequence) <= SEQUENCE_HORIZON) break
    decoder.seen.delete(sequence)
  }
  decoder.pending = decoder.pending.filter(({ base }) => sequenceDiff(decoder.newest!, base) <= SEQUENCE_HORIZON)
}

/** @internal */
export const heardMedia = (decoder: FecDecoder, sequence: number, payload: Uint8Array) => {
  decoder.seen.set(sequence, payload)
  if (decoder.newest === undefined || sequenceDiff(sequence, decoder.newest) > 0) decoder.newest = sequence
  forget(decoder)
}

const membersOf = ({ base, na, offset }: Fec) => Array.from({ length: na }, (_, k) => (base + k * offset) % SEQUENCE_SPAN)

/** The media packets that FEC packets now recover, each a payload missing alone from what one FEC packet protects. @internal */
export const recovered = (decoder: FecDecoder, fecs: ReadonlyArray<Uint8Array>): Array<{ readonly sequence: number; readonly payload: Uint8Array }> => {
  for (const fec of fecs) {
    if (fec.length < FEC_HEADER_BYTES) continue
    const view = new DataView(fec.buffer, fec.byteOffset, fec.byteLength)
    if (fec[14] === 0) continue
    decoder.pending.push({ base: view.getUint16(0), offset: fec[13]!, na: fec[14]!, length: view.getUint16(2), payload: fec.subarray(FEC_HEADER_BYTES) })
  }
  const found: Array<{ readonly sequence: number; readonly payload: Uint8Array }> = []
  for (let progressed = true; progressed;) {
    progressed = false
    decoder.pending = decoder.pending.filter((fec) => {
      const missing = membersOf(fec).filter((sequence) => !decoder.seen.has(sequence))
      if (missing.length > 1) return true
      const [sequence] = missing
      if (sequence === undefined) return false
      const payload = fec.payload.slice()
      let length = fec.length
      for (const each of membersOf(fec)) {
        const member = decoder.seen.get(each)
        if (member === undefined) continue
        xorInto(payload, member)
        length ^= member.length
      }
      const recovery = { sequence, payload: payload.subarray(0, Math.min(length, payload.length)) }
      decoder.seen.set(recovery.sequence, recovery.payload)
      found.push(recovery)
      progressed = true
      return false
    })
  }
  return found
}

interface Sequencer {
  next: number | undefined
  readonly held: Map<number, { readonly payload: Uint8Array; readonly at: number }>
}

/** @internal */
export const sequencerOf = (): Sequencer => ({ next: undefined, held: new Map() })

/** Holds a payload for release in sequence order: a second copy of one, from another path, is dropped. @internal */
export const sequenced = (sequencer: Sequencer, sequence: number, payload: Uint8Array, now: number) => {
  if (sequencer.next === undefined) sequencer.next = sequence
  const ahead = sequenceDiff(sequence, sequencer.next)
  if (ahead < -SEQUENCE_HORIZON) {
    sequencer.held.clear()
    sequencer.next = sequence
  } else if (ahead < 0 || sequencer.held.has(sequence)) return
  sequencer.held.set(sequence, { payload, at: now })
}

/** The payloads now due, in sequence order: a gap is waited on for `recoveryMs` after the first packet beyond it, then skipped. @internal */
export const released = (sequencer: Sequencer, now: number, recoveryMs: number): Array<Uint8Array> => {
  const out: Array<Uint8Array> = []
  while (sequencer.held.size > 0) {
    const due = sequencer.held.get(sequencer.next!)
    if (due !== undefined) {
      out.push(due.payload)
      sequencer.held.delete(sequencer.next!)
      sequencer.next = (sequencer.next! + 1) & 0xffff
      continue
    }
    const waiting = [...sequencer.held].reduce((first, entry) => (entry[1].at < first[1].at ? entry : first))
    if (now - waiting[1].at < recoveryMs) break
    sequencer.next = [...sequencer.held.keys()].reduce((first, sequence) => (sequenceDiff(sequence, first) < 0 ? sequence : first))
  }
  return out
}
