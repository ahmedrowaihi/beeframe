import { crc32 } from "beeframe/base/Bytes"
import { PTS_WRAP, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { opensPes, pesTimesOf, pidOf, startsUnit, TS_PACKET_BYTES } from "beeframe/ts"
import { packetsOf, packetsOfPes, payloadOf } from "beeframe/ts/fixtures/Packets"

/** ETS 300 706 8.2's Hamming 8/4 codewords, written out again here so the decoder's own table is not what the tests check it with. */
const HAMMING_8_4 = [0x15, 0x02, 0x49, 0x5e, 0x64, 0x73, 0x38, 0x2f, 0xd0, 0xc7, 0x8c, 0x9b, 0xa1, 0xb6, 0xfd, 0xea]

const reversed = (byte: number) => {
  let out = 0
  for (let bit = 0; bit < 8; bit++) out |= ((byte >> bit) & 1) << (7 - bit)
  return out
}

const hammed = (nibble: number) => reversed(HAMMING_8_4[nibble]!)

const withOddParity = (code: number) => {
  let ones = 0
  for (let bits = code; bits !== 0; bits >>= 1) ones += bits & 1
  return reversed(ones % 2 === 1 ? code : code | 0x80)
}

const STUFFING = [0xff, 0x2c, ...Array.from({ length: 44 }, () => 0xff)]

/** An EBU subtitle data unit (EN 300 472 4.3): id, length, field and line, framing code, then the packet's address and block, reversed. */
const unitOf = (magazine: number, row: number, block: ReadonlyArray<number>) => [0x03, 0x2c, 0xe7, 0xe4, hammed(magazine | ((row & 1) << 3)), hammed(row >> 1), ...block]

export interface HeaderBits {
  readonly erase: boolean
  readonly subtitle: boolean
  readonly national: number
}

/** An X/0 page header on the wire: `magazine` as sent (0 for 8) and `page` the byte of its two hex digits, C4, C6, C11 off, and C12–C14 from `national`. */
export const headerOf = (magazine: number, page: number, { erase, national, subtitle }: HeaderBits) =>
  unitOf(magazine, 0, [...[page & 0x0f, page >> 4, 0, erase ? 0x08 : 0, 0, subtitle ? 0x08 : 0, 0, national << 1].map(hammed), ...Array.from({ length: 32 }, () => withOddParity(0x20))])

/** Row `row` of `magazine`'s page, `text` padded to 40 columns with each byte at odd parity. */
export const rowOf = (magazine: number, row: number, text: string) => unitOf(magazine, row, Array.from(text.padEnd(40, " "), (char) => withOddParity(char.charCodeAt(0))))

/** A PES's data, from its `data_identifier`, as the fork's `readPrivatePesPayloads` gives it. */
export const dataOf = (units: ReadonlyArray<ReadonlyArray<number>>) => Uint8Array.from([0x10, ...units.flat()])

export const ptsOf = (pts: number) => [0x21 | ((Math.floor(pts / 2 ** 30) & 0x07) << 1), Math.floor(pts / 2 ** 22) & 0xff, ((Math.floor(pts / 2 ** 15) & 0x7f) << 1) | 1, Math.floor(pts / 2 ** 7) & 0xff, ((pts & 0x7f) << 1) | 1]

/** A teletext PES on `pid` at `seconds`, header length 0x24 and stuffed with data units to whole packets as EN 300 472 requires, cut into TS packets numbered on from `continuity`. */
export const pesPacketsOf = (pid: number, continuity: number, seconds: number, units: ReadonlyArray<ReadonlyArray<number>>) => {
  const stuffed = [...units, ...Array.from({ length: (3 - (units.length % 4) + 4) % 4 }, () => STUFFING)]
  const body = [0x84, 0x80, 0x24, ...ptsOf(Math.round(seconds * TICKS_PER_SECOND) % PTS_WRAP), ...Array.from({ length: 31 }, () => 0xff), ...dataOf(stuffed)]
  return packetsOfPes(pid, continuity, Uint8Array.from([0, 0, 1, 0xbd, body.length >> 8, body.length & 0xff, ...body]))
}

/** One table section in a packet of its own on `pid`, padded with stuffing. */
export const packetOf = (pid: number, continuity: number, section: Uint8Array) => {
  const packet = new Uint8Array(TS_PACKET_BYTES).fill(0xff)
  packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10 | (continuity & 0x0f), 0, ...section])
  return packet
}

/** `ts` cut into packets, with the elementary stream `entry` added to every PMT, and where each PMT is. */
export const listed = (ts: Uint8Array, entry: ReadonlyArray<number>) => {
  const packets = packetsOf(ts)
  const pat = packets.find((packet) => pidOf(packet, 0) === 0)!
  const pmtPid = ((pat[15]! & 0x1f) << 8) | pat[16]!
  const pmts = packets.flatMap((packet, at) => (pidOf(packet, 0) === pmtPid ? [at] : []))
  for (const at of pmts) {
    const packet = packets[at]!
    const length = ((packet[6]! & 0x0f) << 8) | packet[7]!
    const body = [...packet.subarray(5, 5 + 3 + length - 4), ...entry]
    body[1] = (body[1]! & 0xf0) | ((length + entry.length) >> 8)
    body[2] = (length + entry.length) & 0xff
    const section = Uint8Array.from([...body, 0, 0, 0, 0])
    new DataView(section.buffer).setUint32(section.length - 4, crc32(section.subarray(0, -4)))
    packets[at] = packetOf(pmtPid, packet[3]!, section)
  }
  return { packets, pmts }
}

export const TELETEXT_PID = 0x1f1

const SUBTITLE_PAGE = 2

/** The PTS of the PES a packet opens on `pid`, in seconds, or `null` if it opens none. */
const ptsOpenedBy = (packet: Uint8Array, pid: number) => {
  const times = pidOf(packet, 0) === pid && startsUnit(packet, 0) ? pesTimesOf(payloadOf(packet)) : undefined
  return times === undefined ? null : times.pts / TICKS_PER_SECOND
}

/** `ts` with the elementary stream `entry` in every PMT, and the PES `pesOf` makes of each of `sends` just before the first video PES at or after its PTS, as a multiplexer interleaves them. */
export const interleaved = <T extends { readonly time: number }>(ts: Uint8Array, entry: ReadonlyArray<number>, sends: ReadonlyArray<T>, pesOf: (continuity: number, send: T) => ReadonlyArray<Uint8Array>) => {
  const { packets } = listed(ts, entry)
  const videoPid = pidOf(packets.find((packet) => opensPes(packet, 0) && payloadOf(packet)[3] === 0xe0)!, 0)
  let continuity = 0
  const sent = sends.map((send) => {
    const pes = pesOf(continuity, send)
    continuity += pes.length
    return { time: send.time, pes }
  })
  return Buffer.concat(packets.flatMap((packet) => {
    const pts = ptsOpenedBy(packet, videoPid)
    const due = pts === null ? [] : sent.filter(({ time }) => time <= pts)
    sent.splice(0, due.length)
    return [...due.flatMap(({ pes }) => pes), packet]
  }))
}

/** `ts` with a teletext stream (type 0x06, its teletext_descriptor listing subtitle page 888 as magazine 0, page 0x88), each of `pages` sent on it. */
export const subtitled = (ts: Uint8Array, pages: ReadonlyArray<{ readonly time: number; readonly units: ReadonlyArray<ReadonlyArray<number>> }>) =>
  interleaved(ts, [0x06, 0xe0 | (TELETEXT_PID >> 8), TELETEXT_PID & 0xff, 0xf0, 7, 0x56, 5, ...new TextEncoder().encode("eng"), (SUBTITLE_PAGE << 3) | 0, 0x88], pages, (continuity, { time, units }) => pesPacketsOf(TELETEXT_PID, continuity, time, units))

export const SUBTITLE = { erase: true, subtitle: true, national: 0 }
