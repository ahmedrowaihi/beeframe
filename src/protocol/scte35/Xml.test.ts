import { describe, expect, it } from "vitest"
import { decodeCue, encodeCue, ticks } from "./Scte35.ts"
import { textUpidOf, UPID_TYPES } from "./Segmentation.ts"
import { spliceInfoXmlOf } from "./Xml.ts"

describe("spliceInfoXmlOf", () => {
  it("states a splice_insert's event, out-of-network, splice time and break duration (SCTE 35 13)", () => {
    const xml = spliceInfoXmlOf(decodeCue(encodeCue({ command: "splice_insert", id: 42, out: true, pts: ticks(4), duration: ticks(6) }))!)!
    expect(xml).toContain(`<scte35:SpliceInsert spliceEventId="42" spliceEventCancelIndicator="false" outOfNetworkIndicator="true" spliceImmediateFlag="false">`)
    expect(xml).toContain(`<scte35:Program><scte35:SpliceTime ptsTime="${ticks(4)}"/></scte35:Program>`)
    expect(xml).toContain(`<scte35:BreakDuration autoReturn="true" duration="${ticks(6)}"/>`)
  })

  it("states a time_signal's first segmentation descriptor by its type, with its UPID as hexBinary", () => {
    const upid = textUpidOf(UPID_TYPES.adId, "AB")
    const xml = spliceInfoXmlOf(decodeCue(encodeCue({ command: "time_signal", id: 43, out: true, pts: ticks(10), duration: ticks(4), segmentation: { typeId: 0x34, upid } }))!)!
    expect(xml).toContain(`<scte35:TimeSignal><scte35:SpliceTime ptsTime="${ticks(10)}"/></scte35:TimeSignal>`)
    expect(xml).toContain(`segmentationEventId="43" segmentationEventCancelIndicator="false" segmentationDuration="${ticks(4)}" segmentationTypeId="52"`)
    expect(xml).toContain(`<scte35:SegmentationUpid segmentationUpidType="3">4142</scte35:SegmentationUpid>`)
  })
})
