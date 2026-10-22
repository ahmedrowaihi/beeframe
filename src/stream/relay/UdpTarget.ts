import { concat } from "beeframe/base/Bytes"
import { TS_PACKET_BYTES } from "beeframe/ts"
import { StreamTarget } from "mediabunny"

export interface UdpTargetOptions {
  /** UDP datagrams, each chunk written one datagram: the host's socket. */
  readonly datagrams: WritableStream<Uint8Array>
  /** TS packets per datagram: `DATAGRAM_PACKETS`. */
  readonly datagramPackets: number
}

/**
 * An MPEG-TS `Target` sending plain UDP, `datagramPackets` TS packets to a datagram and no RTP header: MediaConnect's
 * `udp` output, for a receiver that takes raw MPEG-TS over UDP. Closing it sends what is left as a shorter datagram.
 */
export class UdpTarget extends StreamTarget {
  readonly #counts: { sent: number }

  constructor({ datagramPackets, datagrams }: UdpTargetOptions) {
    const writer = datagrams.getWriter()
    const size = datagramPackets * TS_PACKET_BYTES
    let carry = new Uint8Array(0)
    const counts = { sent: 0 }
    super(new WritableStream({
      write: async ({ data }) => {
        const bytes = concat(carry, data)
        const whole = bytes.length - (bytes.length % size)
        carry = bytes.slice(whole)
        const writes: Array<Promise<void>> = []
        for (let at = 0; at < whole; at += size) writes.push(writer.write(bytes.slice(at, at + size)))
        counts.sent += writes.length
        await Promise.all(writes)
      },
      close: async () => {
        if (carry.length > 0) {
          counts.sent++
          await writer.write(carry)
        }
        await writer.close()
      },
      abort: (reason) => writer.abort(reason)
    }))
    this.#counts = counts
  }

  /** Datagrams written so far. */
  get sentDatagrams() {
    return this.#counts.sent
  }
}
