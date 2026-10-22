import { type Json } from "beeframe/base/Json"
import { describe, expect, it } from "vitest"
import { decodeOrThrow, array } from "beeframe/schema/Schema"
import { Fault, isScte35Fault, Stitch } from "beeframe/spec/media/Spec"
import { decodeCue } from "beeframe/scte35"
import { PTS_WRAP } from "beeframe/base/Numbers"
import { cueFlawsOf, flawedSectionsOf } from "./Scte35.ts"

const faultsOf = (input: Json) => decodeOrThrow(array(Fault), input)
describe("the scenario's SCTE-35 faults", () => {
  it("names only the two that change a section", () => {
    expect(faultsOf([{ kind: "scte35-bad-crc" }, { kind: "scte35-pts-wrap" }, { kind: "omit-length" }, { kind: "gap", segment: 1 }]).filter(isScte35Fault).map(({ kind }) => kind)).toEqual(["scte35-bad-crc", "scte35-pts-wrap"])
  })

  it("reads each one as what a cue is set to get wrong", () => {
    expect(cueFlawsOf(faultsOf([]))).toEqual({ badCrc: false, ptsWrap: false })
    expect(cueFlawsOf(faultsOf([{ kind: "scte35-bad-crc" }]))).toEqual({ badCrc: true, ptsWrap: false })
    expect(cueFlawsOf(faultsOf([{ kind: "scte35-pts-wrap" }, { kind: "omit-length" }]))).toEqual({ badCrc: false, ptsWrap: true })
  })
})

describe("flawedSectionsOf", () => {
  const stitch = decodeOrThrow(Stitch, { at: 0, duration: 20, signal: "scte35" })
  const cue = { id: 7, start: 30, planned: 20, back: 20.5 }

  it("badCrc breaks every CRC and ptsWrap sends each time as 0 once adjusted", () => {
    const bad = flawedSectionsOf(stitch, { badCrc: true, ptsWrap: false }, cue)
    expect([decodeCue(bad.out)!.crcValid, decodeCue(bad.in!)!.crcValid]).toEqual([false, false])
    const wrapped = flawedSectionsOf(stitch, { badCrc: false, ptsWrap: true }, cue)
    for (const section of [wrapped.out, wrapped.in!]) {
      const { crcValid, ptsAdjustment, ptsTime } = decodeCue(section)!
      expect([crcValid, ptsAdjustment > 0, (ptsTime! + ptsAdjustment) % PTS_WRAP]).toEqual([true, true, 0])
    }
  })

  it("a splice_immediate section has no pts_time to wrap", () => {
    expect(decodeCue(flawedSectionsOf(stitch, { badCrc: false, ptsWrap: true }, { ...cue, start: null }).out)).toMatchObject({ ptsTime: null, ptsAdjustment: 0, crcValid: true })
  })
})
