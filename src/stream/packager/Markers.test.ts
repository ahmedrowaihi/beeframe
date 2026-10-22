import { base64Of } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { decodeCue, encodeCue, ticks } from "beeframe/scte35"
import { serializeManifest } from "mediabunny"
import type { SegmentIndex } from "./Engine.ts"
import { hlsMediaOf, type LiveEdge, manifestOf, PLAIN_MANIFEST, type MediaPlaylistOptions, SERVE_NAMING } from "./Manifest.ts"
import { AD_MARKERS, type AdMarkers, scteTypesOf, spliceInfoXmlOf } from "./Markers.ts"
import { cueBreaksOf } from "beeframe/breaks/Cues"
import { valueOf } from "beeframe/gen/Testing"

const mediaOf = (index: SegmentIndex, id: string, more: Partial<MediaPlaylistOptions> = {}) =>
  hlsMediaOf(index, index.renditions.find((each) => each.id === id)!, { segments: "cmaf", protection: undefined, live: undefined, partial: undefined, naming: SERVE_NAMING, file: undefined, epoch: undefined, targetDuration: undefined, markers: AD_MARKERS, reports: [], start: null, ...more })


const insert = encodeCue({ command: "splice_insert", id: 42, out: true, pts: ticks(4), duration: ticks(6) }, {})
const placement = encodeCue({ command: "time_signal", id: 43, out: true, pts: ticks(10), duration: ticks(4) }, {})

const AST = Date.UTC(2026, 0, 1, 12, 0, 0)
const edge: LiveEdge = { availabilityStartTime: AST, minimumUpdatePeriod: 2, timeShiftBufferDepth: 30 }

const index: SegmentIndex = {
  stream: "channel",
  renditions: [{
    id: "v0",
    kind: "video",
    trackId: 1,
    timescale: 90_000,
    init: { _tag: "InFile", begin: 0, end: 99 },
    codecs: "avc1.64001f",
    bandwidth: 1_000_000,
    width: 1280,
    height: 720,
    language: null,
    segments: Array.from({ length: 8 }, (_, at) => ({ n: at + 1, start: at * 2, duration: 2, decodeTime: at * 180_000, location: { _tag: "InFile" as const, begin: 0, end: 0 } }))
  }],
  events: [
    { scheme: "urn:scte:scte35:2013:bin", id: 42, start: 4, duration: 6, message: base64Of(insert) },
    { scheme: "urn:scte:scte35:2013:bin", id: 43, start: 10, duration: 4, message: base64Of(placement) }
  ]
}

const hlsOf = (markers: AdMarkers) => serializeManifest(mediaOf(index, "v0", { segments: "cmaf", live: edge, markers }))
const mpdOf = (markers: AdMarkers) => serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, markers }))

/** The tags written above segment `n`'s `#EXTINF`. */
const tagsAbove = (playlist: string, n: number) => {
  const lines = playlist.split("\n")
  const at = lines.indexOf(`${n}.m4s`)
  const extinf = lines.slice(0, at).findLastIndex((line) => line.startsWith("#EXTINF"))
  const previous = lines.slice(0, extinf).findLastIndex((line) => line.endsWith(".m4s"))
  return lines.slice(previous + 1, extinf).filter((line) => line.startsWith("#EXT-X-CUE") || line.startsWith("#EXT-OATCLS"))
}

describe("scteTypesOf", () => {
  it("keeps a splice_insert by SPLICE_INSERT and a time_signal by its segmentation type", () => {
    const inserts = scteTypesOf(["SPLICE_INSERT"])
    const placements = scteTypesOf(["PROVIDER_PLACEMENT_OPPORTUNITY"])
    const breaks = scteTypesOf(["BREAK", "PROVIDER_ADVERTISEMENT"])
    assert.isTrue(inserts(decodeCue(insert)))
    assert.isFalse(inserts(decodeCue(placement)))
    assert.isTrue(placements(decodeCue(placement)))
    assert.isFalse(placements(decodeCue(insert)))
    assert.isFalse(breaks(decodeCue(placement)))
    assert.isFalse(inserts(null))
  })
})

describe("spliceInfoXmlOf", () => {
  it("states a splice_insert's event, out-of-network, splice time and break duration (SCTE 35 13)", () => {
    const xml = spliceInfoXmlOf(decodeCue(insert)!)!
    assert.include(xml, `<scte35:SpliceInsert spliceEventId="42" spliceEventCancelIndicator="false" outOfNetworkIndicator="true" spliceImmediateFlag="false">`)
    assert.include(xml, `<scte35:Program><scte35:SpliceTime ptsTime="${ticks(4)}"/></scte35:Program>`)
    assert.include(xml, `<scte35:BreakDuration autoReturn="true" duration="${ticks(6)}"/>`)
  })

  it("states a time_signal's segmentation descriptor by its type", () => {
    const xml = spliceInfoXmlOf(decodeCue(placement)!)!
    assert.include(xml, `<scte35:TimeSignal><scte35:SpliceTime ptsTime="${ticks(10)}"/></scte35:TimeSignal>`)
    assert.include(xml, `segmentationEventId="43"`)
    assert.include(xml, `segmentationTypeId="52"`)
    assert.include(xml, `segmentationDuration="${ticks(4)}"`)
  })
})

describe("HLS ad markers", () => {
  it("marks each signal as an EXT-X-DATERANGE by default", () => {
    const text = hlsOf(AD_MARKERS)
    assert.strictEqual(text.match(/#EXT-X-DATERANGE/g)?.length, 2)
    assert.notInclude(text, "#EXT-X-CUE-OUT")
  })

  it("writes AWS Elemental's enhanced tags: OATCLS and CUE-OUT where a break opens, CUE-OUT-CONT over it, CUE-IN where it ends", () => {
    const text = hlsOf({ ...AD_MARKERS, hls: "scte35-enhanced" })
    assert.notInclude(text, "#EXT-X-DATERANGE")
    assert.deepStrictEqual(tagsAbove(text, 3), [`#EXT-OATCLS-SCTE35:${base64Of(insert)}`, "#EXT-X-CUE-OUT:6"])
    assert.deepStrictEqual(tagsAbove(text, 4), [`#EXT-X-CUE-OUT-CONT:ElapsedTime=2.000,Duration=6,SCTE35=${base64Of(insert)}`])
    assert.deepStrictEqual(tagsAbove(text, 5), [`#EXT-X-CUE-OUT-CONT:ElapsedTime=4.000,Duration=6,SCTE35=${base64Of(insert)}`])
    assert.deepStrictEqual(tagsAbove(text, 6), ["#EXT-X-CUE-IN", `#EXT-OATCLS-SCTE35:${base64Of(placement)}`, "#EXT-X-CUE-OUT:4"])
    assert.deepStrictEqual(tagsAbove(text, 8), ["#EXT-X-CUE-IN"])
  })

  it("opens no enhanced break on a Program Start, which is no avail", () => {
    const program = encodeCue({ command: "time_signal", id: 44, out: true, pts: ticks(2), duration: ticks(600), segmentation: { typeId: 0x10, upid: { type: 0, bytes: new Uint8Array() } } }, {})
    const events = [{ scheme: "urn:scte:scte35:2013:bin", id: 44, start: 2, duration: 600, message: base64Of(program) }]
    const text = serializeManifest(mediaOf({ ...index, events }, "v0", { segments: "cmaf", live: edge, markers: { ...AD_MARKERS, hls: "scte35-enhanced" } }))
    assert.notInclude(text, "#EXT-X-CUE")
  })

  it("marks nothing under none", () => {
    const text = hlsOf({ ...AD_MARKERS, hls: "none" })
    assert.notInclude(text, "#EXT-X-DATERANGE")
    assert.notInclude(text, "#EXT-X-CUE")
    assert.notInclude(text, "#EXT-OATCLS")
  })

  it("marks only the signals the filter keeps, in either style", () => {
    const daterange = hlsOf({ ...AD_MARKERS, signals: scteTypesOf(["SPLICE_INSERT"]) })
    assert.strictEqual(daterange.match(/#EXT-X-DATERANGE/g)?.length, 1)
    assert.include(daterange, `ID="42"`)
    const enhanced = hlsOf({ hls: "scte35-enhanced", dash: "binary", signals: scteTypesOf(["PROVIDER_PLACEMENT_OPPORTUNITY"]) })
    assert.notInclude(enhanced, base64Of(insert))
    assert.include(enhanced, `#EXT-OATCLS-SCTE35:${base64Of(placement)}`)
  })
})

describe("DASH ad markers", () => {
  it("carries each section base64 under its own scheme by default", () => {
    const text = mpdOf(AD_MARKERS)
    assert.include(text, `<EventStream schemeIdUri="urn:scte:scte35:2013:bin"`)
    assert.include(text, base64Of(insert))
    assert.notInclude(text, "SpliceInfoSection")
  })

  it("carries each section as a scte35:SpliceInfoSection under the XML scheme", () => {
    const text = mpdOf({ ...AD_MARKERS, dash: "xml" })
    assert.include(text, `<EventStream schemeIdUri="urn:scte:scte35:2013:xml"`)
    assert.notInclude(text, "urn:scte:scte35:2013:bin")
    assert.strictEqual(text.match(/<scte35:SpliceInfoSection /g)?.length, 2)
    assert.include(text, `spliceEventId="42"`)
    assert.notInclude(text, base64Of(insert))
  })

  it("writes XML that cueBreaksOf reads back to the same breaks as the binary sections", () => {
    const breaksOf = (markers: AdMarkers) => valueOf(cueBreaksOf(mpdOf(markers))).map(({ at, duration, id, variables }) => ({ at, duration, id, variables }))
    const xml = breaksOf({ ...AD_MARKERS, dash: "xml" })
    assert.deepStrictEqual(xml.map(({ at, duration, id }) => ({ at, duration, id })), [{ at: 4, duration: 6, id: 42 }, { at: 10, duration: 4, id: 43 }])
    assert.deepStrictEqual(xml, breaksOf(AD_MARKERS))
  })

  it("carries only the signals the filter keeps", () => {
    const text = mpdOf({ ...AD_MARKERS, signals: scteTypesOf(["PROVIDER_PLACEMENT_OPPORTUNITY"]) })
    assert.strictEqual(text.match(/<Event /g)?.length, 1)
    assert.include(text, base64Of(placement))
  })
})

describe("a finished stream's HLS markers", () => {
  const vodOf = (markers: AdMarkers, events = index.events) => serializeManifest(mediaOf({ ...index, events }, "v0", { markers }))

  it("marks its own signals as AWS Elemental's enhanced tags on the segments they fall on", () => {
    const text = vodOf({ ...AD_MARKERS, hls: "scte35-enhanced" })
    assert.include(tagsAbove(text, 3)[0], "#EXT-OATCLS-SCTE35:")
    assert.include(tagsAbove(text, 3), "#EXT-X-CUE-OUT:6")
    assert.include(tagsAbove(text, 6), "#EXT-X-CUE-IN")
    assert.include(text, "#EXT-X-ENDLIST")
  })

  it("dates an undated playlist from 1970 so its EXT-X-DATERANGE has a program date time to fall on, and leaves one without signals undated", () => {
    const text = vodOf(AD_MARKERS)
    assert.include(text, "#EXT-X-PROGRAM-DATE-TIME:1970-01-01T00:00:00.000Z")
    assert.match(text, /#EXT-X-DATERANGE:ID="42",START-DATE="1970-01-01T00:00:04.000Z"/)
    assert.notInclude(vodOf(AD_MARKERS, []), "#EXT-X-PROGRAM-DATE-TIME")
    assert.notInclude(vodOf({ ...AD_MARKERS, hls: "none" }), "#EXT-X-PROGRAM-DATE-TIME")
  })
})
