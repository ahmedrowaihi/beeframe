import { StreamTarget, type StreamTargetChunk } from "mediabunny"
import { type Clock, MONOTONIC_CLOCK } from "beeframe/gen/Gen"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { DATAGRAM_PACKETS, FEC_BOUNDS, type FecMatrix, packetised, packetiserOf } from "./Rtp.ts"
import { NULL_PID, SYNC, TS_PACKET_BYTES } from "beeframe/ts"

/** SMPTE 2022-1 FEC beside an RTP output: an L x D matrix, its column FEC always, its row FEC when `rows` is given. */
export interface RtpFec {
  readonly l: number
  readonly d: number
  /** Column FEC datagrams, by convention to the media port plus 2. */
  readonly columns: WritableStream<Uint8Array>
  /** Row FEC datagrams, by convention to the media port plus 4, or `null` for column FEC alone. */
  readonly rows: WritableStream<Uint8Array> | null
}

export interface RtpTargetOptions {
  /** RTP datagrams, each chunk written one UDP datagram: the host's socket. */
  readonly media: WritableStream<Uint8Array>
  /** SMPTE 2022-1 FEC, or `null` for plain RTP. */
  readonly fec: RtpFec | null
  /** TS packets per datagram: `DATAGRAM_PACKETS`. */
  readonly datagramPackets: number
  /** What the 90 kHz timestamps are read from: `MONOTONIC_CLOCK`. */
  readonly clock: Clock
}

/** `DATAGRAM_PACKETS` TS packets to a datagram, timed on the monotonic clock. */
export const RTP_TARGET_DEFAULTS = { datagramPackets: DATAGRAM_PACKETS, clock: MONOTONIC_CLOCK } satisfies Partial<RtpTargetOptions>

/** A run of null packets, which pads the last datagram to the matrix's one payload length. */
const nullPackets = (count: number) => {
  const packets = new Uint8Array(count * TS_PACKET_BYTES).fill(0xff)
  for (let at = 0; at < packets.length; at += TS_PACKET_BYTES) packets.set([SYNC, NULL_PID >> 8, NULL_PID & 0xff, 0x10], at)
  return packets
}

const random32 = () => crypto.getRandomValues(new Uint32Array(1))[0]!

/**
 * An MPEG-TS `Target` sending RTP (RFC 3550, RFC 2250: `DATAGRAM_PACKETS` TS packets to a datagram, sequence numbers
 * and a 90 kHz timestamp from a random start, a random SSRC), with SMPTE 2022-1 FEC beside it. Closing it sends the
 * last datagram padded with null packets, then closes every stream it was given.
 */
export class RtpTarget extends StreamTarget {
  readonly #counts: { media: number; fec: number }

  constructor({ clock, datagramPackets, fec, media }: RtpTargetOptions) {
    if (fec !== null) {
      const { d, l } = fec
      const { d: [dLeast, dMost], l: [lLeast, lMost], packets } = FEC_BOUNDS
      if (!Number.isInteger(l) || l < lLeast || l > lMost || !Number.isInteger(d) || d < dLeast || d > dMost || l * d > packets) {
        throw new RangeError(`SMPTE 2022-1 takes L ${lLeast} to ${lMost} and D ${dLeast} to ${dMost} with L x D at most ${packets}, not ${l} x ${d}.`)
      }
    }
    const matrix: FecMatrix | null = fec === null ? null : { l: fec.l, d: fec.d, rowFec: fec.rows !== null }
    const packetiser = packetiserOf(random32(), random32() & 0xffff, datagramPackets, matrix)
    const ticks = () => Math.round(clock.now() * (TICKS_PER_SECOND / 1000))
    const start = random32() - ticks()
    const counts = { media: 0, fec: 0 }
    const writers = { media: media.getWriter(), columns: fec?.columns.getWriter(), rows: fec?.rows?.getWriter() }
    const opened = [writers.media, writers.columns, writers.rows].filter((writer) => writer !== undefined)
    const written = (writer: WritableStreamDefaultWriter<Uint8Array> | undefined, datagrams: ReadonlyArray<Uint8Array>) =>
      writer === undefined ? [] : datagrams.map((datagram) => writer.write(datagram))
    const send = async (ts: Uint8Array) => {
      const { columns, media: datagrams, rows } = packetised(packetiser, ts, (start + ticks()) >>> 0)
      counts.media += datagrams.length
      counts.fec += columns.length + rows.length
      await Promise.all([...written(writers.media, datagrams), ...written(writers.columns, columns), ...written(writers.rows, rows)])
    }
    super(new WritableStream<StreamTargetChunk>({
      write: (chunk) => send(chunk.data),
      close: async () => {
        if (packetiser.carry.length > 0) await send(nullPackets(datagramPackets - packetiser.carry.length / TS_PACKET_BYTES))
        await Promise.all(opened.map((writer) => writer.close()))
      },
      abort: async (reason) => {
        await Promise.all(opened.map((writer) => writer.abort(reason)))
      }
    }))
    this.#counts = counts
  }

  /** RTP media datagrams written so far. */
  get sentDatagrams() {
    return this.#counts.media
  }

  /** FEC datagrams written so far, column and row. */
  get fecDatagrams() {
    return this.#counts.fec
  }
}
