import { hexOf } from "beeframe/base/Bytes"
import { describe, expect, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { decodeCue, ticks } from "beeframe/scte35"
import { Stitch } from "beeframe/spec/media/Spec"
import { breakSectionsOf, framedCorrectly } from "./Scte35.ts"

describe("breakSectionsOf", () => {
  const stitch = decodeOrThrow(Stitch, { at: 0, duration: 20, signal: "scte35" })
  const cue = { id: 7, start: 30, planned: 20, back: 20.5 }

  it("OUT carries the start and planned duration, IN the return, both under the break's id", () => {
    const { in: back, out } = breakSectionsOf(stitch, framedCorrectly, cue)
    expect(decodeCue(out)).toMatchObject({ id: 7, out: true, ptsTime: ticks(30), duration: ticks(20), crcValid: true })
    expect(decodeCue(back!)).toMatchObject({ id: 7, out: false, ptsTime: ticks(50.5), duration: null, crcValid: true })
    expect(breakSectionsOf(stitch, framedCorrectly, { ...cue, back: null }).in).toBeNull()
  })

  it("without a start both sections are splice_immediate, as USP sends them", () => {
    const { in: back, out } = breakSectionsOf(stitch, framedCorrectly, { ...cue, start: null })
    expect(decodeCue(out)).toMatchObject({ id: 7, out: true, ptsTime: null, ptsAdjustment: 0, duration: ticks(20), crcValid: true })
    expect(decodeCue(back!)).toMatchObject({ id: 7, out: false, ptsTime: null, duration: null, crcValid: true })
    expect(hexOf(breakSectionsOf(stitch, framedCorrectly, { id: 42, start: null, planned: 20.02, back: null }).out), "the research's threefive-checked vector").toBe("fc302000000000000000fff00f050000002a7ffffe001b7e480000000000007a5f9267")
  })

  it("time_signal sends a Provider Placement Opportunity start and end", () => {
    const signalled = breakSectionsOf({ ...stitch, scte35: { command: "time_signal", hls: ["daterange", "cue"] } }, framedCorrectly, cue)
    expect(decodeCue(signalled.out)).toMatchObject({ command: 6, id: 7, out: true, ptsTime: ticks(30), duration: ticks(20) })
    expect(decodeCue(signalled.in!)).toMatchObject({ command: 6, id: 7, out: false, ptsTime: ticks(50.5), duration: null })
  })
})
