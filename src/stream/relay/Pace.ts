import { type Clock, MONOTONIC_CLOCK, slept } from "beeframe/gen/Gen"
import { marksDiscontinuity, pcrOf, pidOf, TS_PACKET_BYTES } from "beeframe/ts"
import { StreamTarget, type Target, TargetWriter } from "mediabunny"
import { DATAGRAM_PACKETS } from "./Rtp.ts"

/** MediaConnect's smoothing latency for an RTP or RIST output, in milliseconds. */
export const SMOOTHING_LATENCY_MS = 1000

const PCR_HZ = 27_000_000
const PCR_WRAP = 2 ** 33 * 300
/** A PCR further than this from where the last one put it starts a new time base, flagged or not. */
const JUMP_MS = 1000

interface Pacer {
  pid: number | undefined
  anchor: { readonly pcr: number; readonly at: number } | undefined
  due: number
  held: Array<Uint8Array>
}

const pacerOf = (): Pacer => ({ pid: undefined, anchor: undefined, due: 0, held: [] })

/**
 * Each packet of `packets` when it is due: the first PCR `latencyMs` after it arrives, each later PCR as far after it
 * as the stream's clock says, and the packets between two PCRs spread evenly between them in groups of
 * `groupPackets`, each due with its last packet, so the output is sent at the rate it was encoded at and a packet
 * carrying a PCR never early. Packets after the last PCR are held for the next. A PCR that jumps starts a new time base
 * from where the last one was due.
 */
const paced = (pacer: Pacer, packets: Uint8Array, now: number, latencyMs: number, groupPackets: number): Array<{ readonly at: number; readonly packets: ReadonlyArray<Uint8Array> }> => {
  const out: Array<{ readonly at: number; readonly packets: ReadonlyArray<Uint8Array> }> = []
  for (let at = 0; at + TS_PACKET_BYTES <= packets.length; at += TS_PACKET_BYTES) {
    const packet = packets.subarray(at, at + TS_PACKET_BYTES)
    pacer.held.push(packet)
    const pcr = pcrOf(packet, 0)
    if (pcr === undefined || (pacer.pid !== undefined && pidOf(packet, 0) !== pacer.pid)) continue
    pacer.pid = pidOf(packet, 0)
    const { anchor } = pacer
    const from = anchor === undefined ? now + latencyMs : pacer.due
    let due = anchor === undefined ? from : anchor.at + (((pcr - anchor.pcr + PCR_WRAP) % PCR_WRAP) / PCR_HZ) * 1000
    if (anchor === undefined || marksDiscontinuity(packet, 0) || Math.abs(due - from) > JUMP_MS) {
      due = from
      pacer.anchor = { pcr, at: due }
    }
    const held = pacer.held.splice(0)
    for (let index = 0; index < held.length; index += groupPackets) {
      const last = Math.min(index + groupPackets, held.length)
      out.push({ at: from + ((due - from) * last) / held.length, packets: held.slice(index, last) })
    }
    pacer.due = due
  }
  return out
}

export interface PacedTargetOptions {
  /** Where the paced packets go: an `RtpTarget`, a `RistTarget`, any `Target`. */
  readonly target: Target
  /** Milliseconds each packet is held past its arrival at most, the room the pacing has: `SMOOTHING_LATENCY_MS`. */
  readonly smoothingLatencyMs: number
  /** Packets handed to `target` at once: `DATAGRAM_PACKETS`. */
  readonly datagramPackets: number
  /** What the packets are timed by: `MONOTONIC_CLOCK`. */
  readonly clock: Clock
}

/** MediaConnect's smoothing, seven packets at a time on the system clock. */
export const PACED_DEFAULTS = { smoothingLatencyMs: SMOOTHING_LATENCY_MS, datagramPackets: DATAGRAM_PACKETS, clock: MONOTONIC_CLOCK } satisfies Partial<PacedTargetOptions>

/**
 * An MPEG-TS `Target` that sends what it is written at the stream's own rate, read from its PCRs, rather than in the
 * bursts a relay's input delivered: MediaConnect's output smoothing, for an IRD or other receiver with a small buffer.
 * It takes whole packets, as a relay writes them. A write settles once its packets have been handed on, so a relay's
 * backlog counts what is waiting here. Closing it sends what it holds at once.
 */
export class PacedTarget extends StreamTarget {
  readonly target: Target

  constructor({ clock, datagramPackets, smoothingLatencyMs, target }: PacedTargetOptions) {
    const pacer = pacerOf()
    const writer = new TargetWriter(target)
    const aborting = new AbortController()
    const hand = async (packets: ReadonlyArray<Uint8Array>) => {
      packets.forEach((packet) => writer.write(packet))
      await writer.flush()
    }
    super(new WritableStream({
      write: async ({ data }) => {
        for (const { at, packets } of paced(pacer, data.slice(), clock.now(), smoothingLatencyMs, datagramPackets)) {
          if (aborting.signal.aborted) return
          if (at > clock.now()) await slept(clock, at - clock.now(), aborting.signal)
          await hand(packets)
        }
      },
      close: async () => {
        await hand(pacer.held.splice(0))
        await writer.close()
      },
      abort: async () => {
        aborting.abort()
        await writer.close().catch(() => undefined)
      }
    }))
    this.target = target
  }
}
