import { StreamTarget } from "mediabunny"
import { datagramsOf } from "./Rtp.ts"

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
    let carry = new Uint8Array(0)
    const counts = { sent: 0 }
    super(new WritableStream({
      write: async ({ data }) => {
        const cut = datagramsOf(carry, data, datagramPackets)
        carry = cut.carry
        counts.sent += cut.datagrams.length
        await Promise.all(cut.datagrams.map((datagram) => writer.write(datagram)))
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
