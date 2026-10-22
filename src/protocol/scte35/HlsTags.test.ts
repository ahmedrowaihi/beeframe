import { bytesOfHex } from "beeframe/base/Bytes"
import { describe, expect, it } from "vitest"
import { cueOutTagsOf, dateRangeOffsetOf, hlsSpliceTagOf, segmentDatesOf, segmentSplicesOf, spliceSecondsOf } from "./HlsTags.ts"
import { decodeCue } from "./Scte35.ts"

const SECTION = "0xFC302000000000000000FFF00F0500E1BB267FFFFE0034BC00C00000000000E4612424"

describe("hlsSpliceTagOf", () => {
  it.each([
    ["#EXT-X-CUE-OUT", { tag: "cue-out", duration: null }],
    ["#EXT-X-CUE-OUT:30", { tag: "cue-out", duration: 30 }],
    ["#EXT-X-CUE-OUT:DURATION=30.5", { tag: "cue-out", duration: 30.5 }],
    ["#EXT-X-CUE-IN", { tag: "cue-in" }],
    ["#EXT-X-CUE-OUT-CONT:ElapsedTime=2,Duration=30", undefined],
    ["#EXT-OATCLS-SCTE35:not base64!", undefined],
    ["#EXTINF:2,", undefined]
  ])("%s", (line, read) => {
    expect(hlsSpliceTagOf(line)).toEqual(read)
  })

  it("reads a DATERANGE's section, OUT before IN, and its DURATION before its PLANNED-DURATION", () => {
    const read = hlsSpliceTagOf(`#EXT-X-DATERANGE:ID="1",START-DATE="2026-01-01T00:00:00Z",PLANNED-DURATION=40,DURATION=38.4,SCTE35-IN=0xFC,SCTE35-OUT=${SECTION}`)
    expect(read?.tag === "daterange" ? [read.section.length, read.duration, read.startDate] : read).toEqual([35, 38.4, Date.parse("2026-01-01T00:00:00Z")])
    expect(hlsSpliceTagOf(`#EXT-X-DATERANGE:ID="1",START-DATE="2026-01-01T00:00:00Z"`)).toBeUndefined()
  })

  it("reads an OATCLS section as base64", () => {
    const read = hlsSpliceTagOf("#EXT-OATCLS-SCTE35:/DAgAAAAAAAAAP/wDwUA4bsmf//+ADS8AMAAAAAAAORhJCQ=")
    expect(read?.tag === "oatcls" ? read.section.length : read).toBe(35)
  })
})

describe("cueOutTagsOf", () => {
  it("writes what hlsSpliceTagOf reads back: the section and the break's seconds", () => {
    const section = bytesOfHex(SECTION.slice(2))!
    expect(cueOutTagsOf(section, 30, null, true).map(hlsSpliceTagOf)).toEqual([{ tag: "oatcls", section, duration: null }, { tag: "cue-out", duration: 30 }])
    expect(cueOutTagsOf(section, 30, 2, true).map(hlsSpliceTagOf)).toEqual([undefined])
  })
})

describe("a splice's place and seconds", () => {
  it("takes the tag's seconds before the section's break_duration", () => {
    const section = decodeCue(bytesOfHex(SECTION.slice(2))!)
    expect([spliceSecondsOf(30, section), spliceSecondsOf(null, section), spliceSecondsOf(null, null)]).toEqual([30, 38.4, null])
  })

  it("dates each segment from the last program date time and places a date range in the segment whose span holds it", () => {
    const dates = segmentDatesOf([{ pdt: null, seconds: 2 }, { pdt: 10_000, seconds: 2 }, { pdt: null, seconds: 2 }])
    expect(dates).toEqual([null, 10_000, 12_000])
    expect([dateRangeOffsetOf(13_500, dates[2]!, 2), dateRangeOffsetOf(14_000, dates[2]!, 2), dateRangeOffsetOf(0, dates[0]!, 2)]).toEqual([1.5, undefined, undefined])
  })
  it("reads each segment's OATCLS and SPLICEPOINT sections and its cue, and places each date range in the segment that holds it", () => {
    const section = bytesOfHex(SECTION.slice(2))!
    const splices = segmentSplicesOf([
      { tags: ["#EXT-OATCLS-SCTE35:/DAgAAAAAAAAAP/wDwUA4bsmf//+ADS8AMAAAAAAAORhJCQ=", "#EXT-X-CUE-OUT:30"], pdt: 10_000, seconds: 2 },
      { tags: ["#EXT-X-SPLICEPOINT-SCTE35:/DAgAAAAAAAAAP/wDwUA4bsmf//+ADS8AMAAAAAAAORhJCQ="], pdt: null, seconds: 2 }
    ], [{ section, duration: 10, startDate: 12_500 }])
    expect(splices).toEqual([
      { sections: [section], out: true, duration: 30, dated: [] },
      { sections: [section], out: null, duration: null, dated: [{ section, duration: 10, offset: 0.5 }] }
    ])
  })
})
