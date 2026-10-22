import { base64Of } from "beeframe/base/Bytes"
import { describe, expect, it } from "vitest"
import { valueOf } from "beeframe/gen/Testing"
import { decodeCue, encodeCue, ticks, withPtsAdjustment } from "beeframe/scte35"
import { textUpidOf, UPID_TYPES } from "beeframe/scte35/Segmentation"
import { spliceInfoXmlOf } from "beeframe/scte35/Xml"
import { cueBreakOf, cueBreaksOf, cueSectionsOf } from "./Cues.ts"

const NO_UPID = { type: 0, bytes: new Uint8Array() }

const SECTION = "0xFC302000000000000000FFF00F0500E1BB267FFFFE0034BC00C00000000000E4612424"

const playlistOf = (...middle: ReadonlyArray<string>) =>
  [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z",
    "#EXTINF:2,",
    "1.m4s",
    ...middle,
    "#EXTINF:2,",
    "2.m4s",
    "#EXTINF:2,",
    "3.m4s",
    "#EXT-X-ENDLIST",
    ""
  ].join("\n")

describe("cueBreaksOf", () => {
  it("places a date range where its START-DATE falls on the program date times, not where its line sits", () => {
    const text = playlistOf(`#EXT-X-DATERANGE:ID="1",START-DATE="2026-01-01T00:00:05.000Z",DURATION=30,SCTE35-OUT=${SECTION}`)
    expect(valueOf(cueBreaksOf(text)).map(({ at, duration }) => ({ at, duration }))).toEqual([{ at: 5, duration: 30 }])
  })

  it("takes the section's break_duration where the tag states none", () => {
    const text = playlistOf(`#EXT-X-DATERANGE:ID="1",START-DATE="2026-01-01T00:00:02.000Z",SCTE35-OUT=${SECTION}`)
    expect(valueOf(cueBreaksOf(text)).map(({ at, duration }) => ({ at, duration }))).toEqual([{ at: 2, duration: 38.4 }])
  })

  it("takes the seconds of an EXT-OATCLS-SCTE35 section that states none from the EXT-X-CUE-OUT beside it, as cueOutTagsOf writes the pair", () => {
    const section = encodeCue({ command: "time_signal", id: 5, out: true, pts: null, duration: null })
    const text = playlistOf(`#EXT-OATCLS-SCTE35:${base64Of(section)}`, "#EXT-X-CUE-OUT:30")
    expect(valueOf(cueBreaksOf(text)).map(({ at, duration }) => ({ at, duration }))).toEqual([{ at: 2, duration: 30 }])
  })

  it("states each break's scte.* ad variables from its section's segmentation descriptor, the spec's Placement Opportunity Start", () => {
    const text = playlistOf("#EXT-OATCLS-SCTE35:/DA0AAAAAAAA///wBQb+cr0AUAAeAhxDVUVJSAAAjn/PAAGlmbAICAAAAAAsoKGKNAIAmsnRfg==")
    const [cue] = valueOf(cueBreaksOf(text))
    expect(cue!.variables).toMatchObject({ "scte.segmentation_type_id": "52", "scte.segmentation_upid": "000000002ca0a18a", "scte.segment_num": "2" })
  })

  it("marks no break for a Program Start or Content Identification time_signal, whatever its parity", () => {
    const program = encodeCue({ command: "time_signal", id: 6, out: true, pts: null, duration: ticks(1800), segmentation: { typeId: 0x10, upid: NO_UPID } })
    const content = encodeCue({ command: "time_signal", id: 7, out: true, pts: null, duration: null, segmentation: { typeId: 0x01, upid: NO_UPID } })
    const text = playlistOf(`#EXT-OATCLS-SCTE35:${base64Of(program)}`, "#EXTINF:2,", "1b.m4s", `#EXT-OATCLS-SCTE35:${base64Of(content)}`)
    expect(valueOf(cueBreaksOf(text))).toEqual([])
  })

  it("marks no linear break for a Provider Overlay Placement Opportunity Start", () => {
    const overlay = encodeCue({ command: "time_signal", id: 8, out: true, pts: null, duration: ticks(10), opportunity: "overlay" })
    expect(valueOf(cueBreaksOf(playlistOf(`#EXT-OATCLS-SCTE35:${base64Of(overlay)}`)))).toEqual([])
  })

  it("ends a bare EXT-X-CUE-OUT at its EXT-X-CUE-IN", () => {
    const text = playlistOf("#EXT-X-CUE-OUT", "#EXTINF:2,", "1b.m4s", "#EXT-X-CUE-IN")
    expect(valueOf(cueBreaksOf(text)).map(({ at, duration }) => ({ at, duration }))).toEqual([{ at: 2, duration: 2 }])
  })

  it("ends a break at an IN earlier than its stated duration, the earlier end winning", () => {
    const end = encodeCue({ command: "time_signal", id: 9, out: false, pts: null, duration: null })
    const text = playlistOf("#EXT-X-CUE-OUT:30", "#EXTINF:2,", "1b.m4s", `#EXT-OATCLS-SCTE35:${base64Of(end)}`)
    expect(valueOf(cueBreaksOf(text)).map(({ at, duration }) => ({ at, duration }))).toEqual([{ at: 2, duration: 2 }])
  })

  it("reads MediaTailor's documented XML SpliceInsert and TimeSignal events, and no break of a Program Start", () => {
    const mpd = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:scte35="http://www.scte.org/schemas/35/2016" type="static" mediaPresentationDuration="PT120S">
  <Period start="PT0S" id="1">
    <EventStream timescale="90000" schemeIdUri="urn:scte:scte35:2013:xml">
      <Event presentationTime="900000" duration="1350000">
        <scte35:SpliceInfoSection protocolVersion="0" ptsAdjustment="180832" tier="4095">
          <scte35:SpliceInsert spliceEventId="4026531855" spliceEventCancelIndicator="false" outOfNetworkIndicator="true" spliceImmediateFlag="false" uniqueProgramId="1" availNum="1" availsExpected="1">
            <scte35:Program><scte35:SpliceTime ptsTime="5672624400"/></scte35:Program>
            <scte35:BreakDuration autoReturn="true" duration="1350000"/>
          </scte35:SpliceInsert>
        </scte35:SpliceInfoSection>
      </Event>
      <Event presentationTime="4500000">
        <scte35:SpliceInfoSection protocolVersion="0" ptsAdjustment="183003" tier="4095">
          <scte35:TimeSignal><scte35:SpliceTime ptsTime="3442857000"/></scte35:TimeSignal>
          <scte35:SegmentationDescriptor segmentationEventId="1414668" segmentationEventCancelIndicator="false" segmentationDuration="8100000" segmentationTypeId="52" segmentNum="0" segmentsExpected="0">
            <scte35:DeliveryRestrictions webDeliveryAllowedFlag="false" noRegionalBlackoutFlag="false" archiveAllowedFlag="false" deviceRestrictions="3"/>
            <scte35:SegmentationUpid segmentationUpidType="12" segmentationUpidLength="2">0100</scte35:SegmentationUpid>
          </scte35:SegmentationDescriptor>
        </scte35:SpliceInfoSection>
      </Event>
      <Event presentationTime="9000000">
        <scte35:SpliceInfoSection ptsAdjustment="0">
          <scte35:TimeSignal><scte35:SpliceTime ptsTime="1"/></scte35:TimeSignal>
          <scte35:SegmentationDescriptor segmentationEventId="3" segmentationEventCancelIndicator="false" segmentationTypeId="16"/>
        </scte35:SpliceInfoSection>
      </Event>
    </EventStream>
  </Period>
</MPD>`
    expect(valueOf(cueBreaksOf(mpd))).toEqual([
      { at: 10, duration: 15, id: 4026531855, crcValid: null, variables: expect.objectContaining({ "scte.event_id": "4026531855" }) },
      { at: 50, duration: 90, id: 1414668, crcValid: null, variables: expect.objectContaining({ "scte.segmentation_type_id": "52" }) }
    ])
  })

  it("reads back the section spliceInfoXmlOf states, its UPID and segment numbers too", () => {
    const numbering = { segmentNum: 1, segmentsExpected: 2, subSegmentNum: 3, subSegmentsExpected: 4 }
    const time = withPtsAdjustment(encodeCue({ command: "time_signal", id: 11, out: true, pts: ticks(3), duration: ticks(30), segmentation: { typeId: 0x34, upid: textUpidOf(UPID_TYPES.adId, "ABCD0001000H"), numbering } }), ticks(1))
    const insert = encodeCue({ command: "splice_insert", id: 12, out: true, pts: ticks(40), duration: ticks(15) })
    const eventOf = (section: Uint8Array, at: number) => `<Event presentationTime="${at}">${spliceInfoXmlOf(decodeCue(section)!)}</Event>`
    const mpd = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT120S"><Period start="PT0S" id="1">`
      + `<EventStream timescale="1" schemeIdUri="urn:scte:scte35:2013:xml">${eventOf(time, 4)}${eventOf(insert, 40)}</EventStream></Period></MPD>`
    expect(valueOf(cueSectionsOf(mpd)).map(({ section }) => section)).toEqual([time, insert])
  })

  it("reads an EXT-X-SPLICEPOINT-SCTE35's section as an OUT or an IN by its segmentation type, as MediaTailor does", () => {
    const start = encodeCue({ command: "time_signal", id: 10, out: true, pts: null, duration: ticks(30), segmentation: { typeId: 0x34, upid: NO_UPID } })
    const end = encodeCue({ command: "time_signal", id: 10, out: false, pts: null, duration: null, segmentation: { typeId: 0x35, upid: NO_UPID } })
    const text = playlistOf(`#EXT-X-SPLICEPOINT-SCTE35:${base64Of(start)}`, "#EXTINF:2,", "1b.m4s", `#EXT-X-SPLICEPOINT-SCTE35:${base64Of(end)}`)
    expect(valueOf(cueBreaksOf(text)).map(({ at, duration, id }) => ({ at, duration, id }))).toEqual([{ at: 2, duration: 2, id: 10 }])
  })

  it("states an EXT-X-ASSET's attributes as asset.* variables of the break it opens beside, values as written", () => {
    const text = playlistOf('#EXT-X-ASSET:GENRE=CV,CAID=12345678,SERIES="Series%2520Name"', "#EXT-X-CUE-OUT:30")
    const [cue] = valueOf(cueBreaksOf(text))
    expect(cue!.variables).toEqual({ "asset.GENRE": "CV", "asset.CAID": "12345678", "asset.SERIES": "Series%2520Name" })
  })

  it("keeps each break's own section, and writes one for a bare EXT-X-CUE-OUT lasting to its EXT-X-CUE-IN", () => {
    const own = encodeCue({ command: "splice_insert", id: 77, out: true, pts: null, duration: ticks(2) })
    const text = playlistOf(`#EXT-OATCLS-SCTE35:${base64Of(own)}`, "#EXTINF:2,", "1b.m4s", "#EXT-X-CUE-OUT", "#EXTINF:2,", "1c.m4s", "#EXT-X-CUE-IN")
    const [kept, written] = valueOf(cueSectionsOf(text))
    expect(kept).toEqual({ at: 2, duration: 2, section: own, assets: {} })
    expect(written!.at).toBe(4)
    expect(decodeCue(written!.section)).toMatchObject({ out: true, duration: ticks(2) })
  })
})

describe("cueBreakOf", () => {
  const stating = (seconds: number | null) => decodeCue(encodeCue({ command: "splice_insert", id: 3, out: true, pts: null, duration: seconds === null ? null : ticks(seconds) }))!

  it("takes the section's break_duration over its event's, which may be unknown, and the event's only when the section states none", () => {
    expect(cueBreakOf(stating(30), 2 ** 32 - 1, 4.0004)).toMatchObject({ at: 4, duration: 30 })
    expect(cueBreakOf(stating(30), 15, 4).duration).toBe(30)
    expect(cueBreakOf(stating(null), 15.00049, 4).duration).toBe(15)
    expect(cueBreakOf(stating(null), 0, 4).duration).toBeNull()
    expect(cueBreakOf(stating(null), null, 4).duration).toBeNull()
  })

  it("reads a DASH event as an in-band one: an Event@duration that disagrees with the section loses to it", () => {
    const section = base64Of(encodeCue({ command: "splice_insert", id: 9, out: true, pts: null, duration: ticks(30) }))
    const mpd = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT120S"><Period start="PT0S">
      <EventStream timescale="1" schemeIdUri="urn:scte:scte35:2014:xml+bin"><Event presentationTime="10" duration="12"><Binary>${section}</Binary></Event></EventStream>
    </Period></MPD>`
    expect(valueOf(cueBreaksOf(mpd)).map(({ at, duration }) => ({ at, duration }))).toEqual([{ at: 10, duration: 30 }])
  })
})
