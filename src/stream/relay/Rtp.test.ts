import { describe, expect, it } from "vitest"
import { decoderOf, DATAGRAM_PACKETS, heardMedia, packetised, packetiserOf, recovered, released, rtpPacketOf, sequenced, sequencerOf } from "./Rtp.ts"
import { RTP_TARGET_DEFAULTS, RtpTarget } from "./RtpTarget.ts"
import { TS_PACKET_BYTES } from "beeframe/ts"

const RTP_HEADER_BYTES = 12
const MP2T_PAYLOAD_TYPE = 33
const FEC_HEADER_BYTES = 16
const FEC_PAYLOAD_TYPE = 96

const tsOf = (packets: number, from = 0) => {
  const ts = new Uint8Array(packets * TS_PACKET_BYTES)
  for (let packet = 0; packet < packets; packet++) {
    const at = packet * TS_PACKET_BYTES
    ts.set([0x47, 0x01, 0x00, 0x10 | ((from + packet) & 0xf)], at)
    for (let byte = 4; byte < TS_PACKET_BYTES; byte++) ts[at + byte] = (from + packet) * 31 + byte * 7
  }
  return ts
}

const DATAGRAM_BYTES = DATAGRAM_PACKETS * TS_PACKET_BYTES

/** Every media datagram's payload through one decoder and sequencer, the lost ones withheld and every FEC datagram heard after its matrix. */
const receivedOf = (media: ReadonlyArray<Uint8Array>, fec: ReadonlyArray<Uint8Array>, lost: ReadonlySet<number>) => {
  const decoder = decoderOf()
  const sequencer = sequencerOf()
  const out: Array<Uint8Array> = []
  media.forEach((datagram, index) => {
    if (lost.has(index)) return
    const packet = rtpPacketOf(datagram)!
    heardMedia(decoder, packet.sequence, packet.payload)
    sequenced(sequencer, packet.sequence, packet.payload, 0)
  })
  for (const { payload, sequence } of recovered(decoder, fec.map((datagram) => rtpPacketOf(datagram)!.payload))) sequenced(sequencer, sequence, payload, 0)
  out.push(...released(sequencer, 1000, 200))
  return Buffer.concat(out)
}

describe("packetised", () => {
  it("writes seven TS packets to a datagram behind an RFC 3550 header, and carries the rest", () => {
    const packetiser = packetiserOf(0xdeadbeef, 0xfffe, DATAGRAM_PACKETS, null)
    const ts = tsOf(17)
    const { columns, media, rows } = packetised(packetiser, ts, 123_456)
    expect(media.map((datagram) => datagram.length)).toEqual([RTP_HEADER_BYTES + DATAGRAM_BYTES, RTP_HEADER_BYTES + DATAGRAM_BYTES])
    expect([columns, rows]).toEqual([[], []])
    expect(media.map((datagram) => rtpPacketOf(datagram)!).map(({ payloadType, sequence, ssrc, timestamp }) => [payloadType, sequence, ssrc, timestamp])).toEqual([
      [MP2T_PAYLOAD_TYPE, 0xfffe, 0xdeadbeef, 123_456],
      [MP2T_PAYLOAD_TYPE, 0xffff, 0xdeadbeef, 123_456]
    ])
    expect(media[0]![0]).toBe(0x80)
    expect(Buffer.concat(media.map((datagram) => datagram.subarray(RTP_HEADER_BYTES)))).toEqual(Buffer.from(ts.subarray(0, 14 * TS_PACKET_BYTES)))
    expect(packetiser.carry).toEqual(ts.subarray(14 * TS_PACKET_BYTES))
    expect(rtpPacketOf(packetised(packetiser, tsOf(4), 0).media[0]!)!.sequence, "the sequence wraps").toBe(0)
  })

  it("sends a column FEC packet per column of the L x D matrix and a row FEC packet per row", () => {
    const packetiser = packetiserOf(1, 100, DATAGRAM_PACKETS, { l: 5, d: 4, rowFec: true })
    const { columns, media, rows } = packetised(packetiser, tsOf(20 * DATAGRAM_PACKETS), 0)
    expect(media).toHaveLength(20)
    expect(columns).toHaveLength(5)
    expect(rows).toHaveLength(4)
    const column = rtpPacketOf(columns[1]!)!
    expect([column.payloadType, column.ssrc, column.payload.length]).toEqual([FEC_PAYLOAD_TYPE, 0, FEC_HEADER_BYTES + DATAGRAM_BYTES])
    const view = new DataView(column.payload.buffer, column.payload.byteOffset)
    expect([view.getUint16(0), column.payload[12], column.payload[13], column.payload[14]], "SNBase, D bit, offset L, NA D").toEqual([101, 0, 5, 4])
    const row = rtpPacketOf(rows[2]!)!.payload
    expect([new DataView(row.buffer, row.byteOffset).getUint16(0), row[12], row[13], row[14]], "SNBase, D bit, offset 1, NA L").toEqual([110, 0x40, 1, 5])
  })
})

describe("recovered", () => {
  const { columns, media, rows } = packetised(packetiserOf(7, 65_530, DATAGRAM_PACKETS, { l: 4, d: 4, rowFec: true }), tsOf(32 * DATAGRAM_PACKETS), 9)
  const whole = Buffer.concat(media.map((datagram) => datagram.subarray(RTP_HEADER_BYTES)))

  it("delivers every payload when nothing is lost", () => {
    expect(receivedOf(media, [], new Set())).toEqual(whole)
  })

  it("recovers a row lost in a burst from the column FEC, across the sequence wrap", () => {
    expect(receivedOf(media, columns, new Set([4, 5, 6, 7]))).toEqual(whole)
  })

  it("recovers two losses in one column from the row FEC, then what that leaves from the column FEC", () => {
    expect(receivedOf(media, [...columns, ...rows], new Set([1, 5, 6]))).toEqual(whole)
    expect(receivedOf(media, columns, new Set([1, 5])), "without row FEC, the column cannot recover two").not.toEqual(whole)
  })

  it("skips what it cannot recover once the recovery window has passed", () => {
    const received = receivedOf(media, [], new Set([3]))
    expect(received).toEqual(Buffer.concat([whole.subarray(0, 3 * DATAGRAM_BYTES), whole.subarray(4 * DATAGRAM_BYTES)]))
  })
})

describe("sequenced", () => {
  const { media } = packetised(packetiserOf(7, 65_534, DATAGRAM_PACKETS, null), tsOf(12 * DATAGRAM_PACKETS), 0)
  const payloads = media.map((datagram) => rtpPacketOf(datagram)!)

  it("merges two paths that lose different packets into the whole stream, in order, each packet once", () => {
    const sequencer = sequencerOf()
    const out: Array<Uint8Array> = []
    payloads.forEach((packet, index) => {
      if (index % 3 !== 1) sequenced(sequencer, packet.sequence, packet.payload, index)
      out.push(...released(sequencer, index, 200))
      if (index % 3 !== 2) sequenced(sequencer, packet.sequence, packet.payload, index)
      out.push(...released(sequencer, index, 200))
    })
    expect(Buffer.concat(out)).toEqual(Buffer.concat(payloads.map(({ payload }) => payload)))
  })

  it("holds packets behind a gap until the recovery window passes, and takes the late packet that fills it within it", () => {
    const sequencer = sequencerOf()
    sequenced(sequencer, payloads[0]!.sequence, payloads[0]!.payload, 0)
    sequenced(sequencer, payloads[2]!.sequence, payloads[2]!.payload, 10)
    expect(released(sequencer, 10, 200)).toHaveLength(1)
    expect(released(sequencer, 209, 200)).toHaveLength(0)
    sequenced(sequencer, payloads[1]!.sequence, payloads[1]!.payload, 209)
    expect(released(sequencer, 209, 200)).toEqual([payloads[1]!.payload, payloads[2]!.payload])
    sequenced(sequencer, payloads[4]!.sequence, payloads[4]!.payload, 300)
    expect(released(sequencer, 499, 200)).toHaveLength(0)
    expect(released(sequencer, 500, 200)).toEqual([payloads[4]!.payload])
    sequenced(sequencer, payloads[3]!.sequence, payloads[3]!.payload, 501)
    expect(released(sequencer, 501, 200), "too late, and dropped").toHaveLength(0)
  })

  it("waits on a gap from the first copy of the packet beyond it, not from its copy on the slower path", () => {
    const sequencer = sequencerOf()
    sequenced(sequencer, payloads[0]!.sequence, payloads[0]!.payload, 0)
    sequenced(sequencer, payloads[2]!.sequence, payloads[2]!.payload, 10)
    sequenced(sequencer, payloads[2]!.sequence, payloads[2]!.payload, 150)
    expect(released(sequencer, 210, 200)).toEqual([payloads[0]!.payload, payloads[2]!.payload])
  })

  it("starts again at a sender that restarts far behind", () => {
    const sequencer = sequencerOf()
    sequenced(sequencer, 30_000, payloads[0]!.payload, 0)
    released(sequencer, 0, 200)
    sequenced(sequencer, 5, payloads[1]!.payload, 1)
    expect(released(sequencer, 1, 200)).toEqual([payloads[1]!.payload])
  })
})

describe("rtpPacketOf", () => {
  it("finds the payload past a CSRC list, a header extension and padding, and refuses what is not RTP version 2", () => {
    const datagram = Uint8Array.of(0xb1, 33, 0, 9, 0, 0, 0, 1, 0, 0, 0, 2, 1, 1, 1, 1, 0xbe, 0xde, 0, 1, 2, 2, 2, 2, 0x47, 5, 0, 0, 2)
    expect(rtpPacketOf(datagram)!.payload).toEqual(Uint8Array.of(0x47, 5, 0))
    expect(rtpPacketOf(Uint8Array.of(0x47, ...new Uint8Array(20)))).toBeUndefined()
  })
})

describe("RtpTarget", () => {
  it("refuses a matrix SMPTE 2022-1 does not allow", () => {
    const fecOf = (l: number, d: number) => ({ l, d, columns: new WritableStream<Uint8Array>(), rows: null })
    expect(() => new RtpTarget({ media: new WritableStream(), fec: fecOf(5, 3), ...RTP_TARGET_DEFAULTS })).toThrow(RangeError)
    expect(() => new RtpTarget({ media: new WritableStream(), fec: fecOf(11, 10), ...RTP_TARGET_DEFAULTS })).toThrow(RangeError)
    expect(new RtpTarget({ media: new WritableStream(), fec: fecOf(10, 10), ...RTP_TARGET_DEFAULTS }).fecDatagrams).toBe(0)
  })
})
