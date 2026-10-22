import { payloadAt, SYNC, TS_PACKET_BYTES } from "../Ts.ts"

export const PAYLOAD_BYTES = TS_PACKET_BYTES - 4

export const packetsOf = (ts: Uint8Array) => Array.from({ length: ts.length / TS_PACKET_BYTES }, (_, at) => ts.subarray(at * TS_PACKET_BYTES, (at + 1) * TS_PACKET_BYTES))

export const payloadOf = (packet: Uint8Array) => packet.subarray(payloadAt(packet, 0))

/** A PES already stuffed to whole packets, cut into TS packets on `pid` numbered on from `continuity`, the first opening the unit. */
export const packetsOfPes = (pid: number, continuity: number, pes: Uint8Array) =>
  Array.from({ length: pes.length / PAYLOAD_BYTES }, (_, n) =>
    Uint8Array.from([SYNC, (n === 0 ? 0x40 : 0) | (pid >> 8), pid & 0xff, 0x10 | ((continuity + n) & 0x0f), ...pes.subarray(n * PAYLOAD_BYTES, (n + 1) * PAYLOAD_BYTES)]))
