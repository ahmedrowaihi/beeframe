import { type Continuity, patAt, restamp } from "beeframe/ts"

interface Splicer extends Continuity {
  from: number | undefined
  to: number | undefined
  marked: Set<number> | undefined
}

/** @internal */
export const splicerOf = (): Splicer => ({ from: undefined, to: undefined, marked: undefined, sent: new Map(), offsets: new Map() })

/** @internal */
export const switchTo = (splicer: Splicer, input: number | undefined) => {
  if (input === undefined) splicer.from = undefined
  splicer.to = input === splicer.from ? undefined : input
}

const restamped = (splicer: Splicer, packets: Uint8Array, pcrs: ReadonlySet<number>) => {
  const marked = splicer.marked
  restamp(splicer, packets, marked === undefined ? "keep" : { pcrs, marked })
  if (marked !== undefined && pcrs.size > 0 && [...pcrs].every((pid) => marked.has(pid))) splicer.marked = undefined
}

/**
 * The output carries `from` until `to`'s next PAT, where it cuts over on a packet boundary. Each PID's continuity
 * counter then runs on from the last one sent, so the output's counters never jump, and each program's first PCR
 * after the cut carries the discontinuity_indicator for its new time base. The packets are restamped in place, so
 * they must be the relay's own copy, as Tr101290's `monitored` gives. @internal
 */
export const spliced = (splicer: Splicer, input: number, packets: Uint8Array, pcrs: ReadonlySet<number>) => {
  if (input === splicer.to) {
    const pat = patAt(packets)
    if (pat < 0) return packets.subarray(0, 0)
    splicer.marked = splicer.from === undefined ? undefined : new Set()
    splicer.from = input
    splicer.to = undefined
    splicer.offsets.clear()
    const cut = packets.subarray(pat)
    restamped(splicer, cut, pcrs)
    return cut
  }
  if (input !== splicer.from) return packets.subarray(0, 0)
  restamped(splicer, packets, pcrs)
  return packets
}
