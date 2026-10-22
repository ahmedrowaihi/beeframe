import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { valueOf } from "beeframe/gen/Testing"
import { positionOf, vmapOf } from "./Vmap.ts"

const breaks = valueOf(vmapOf(readFileSync(join(import.meta.dirname, "fixtures", "vmap.xml"), "utf8")))

describe("vmapOf", () => {
  it("reads the linear and non-linear breaks of a namespaced VMAP 1.0.1 document, each with the types it admits", () => {
    assert.deepStrictEqual(breaks.map(({ breakId }) => breakId), ["preroll", "midroll-1", "overlay", "postroll", "positional"])
    assert.deepStrictEqual(breaks.map(({ linear, nonLinear }) => [linear, nonLinear]), [[true, false], [true, false], [false, true], [true, true], [true, false]])
  })

  it("reads an AdTagURI to request, VASTAdData in place, and a break without an AdSource", () => {
    assert.deepStrictEqual(breaks[0]!.source, { adTagUri: "https://ads.example/vast?pos=preroll" })
    const inline = breaks[1]!.source
    assert.isTrue(inline !== null && "vast" in inline && inline.vast?.ads[0]?.kind === "InLine")
    assert.isNull(breaks[4]!.source)
  })

  it("reads the break's own tracking", () => {
    assert.deepStrictEqual(breaks[0]!.breakStart, ["https://ads.example/break/preroll/start"])
    assert.deepStrictEqual(breaks[0]!.breakEnd, ["https://ads.example/break/preroll/end"])
  })

  it("keeps a break whose VASTAdData holds no VAST, its source unreadable, and reads its error tracking", () => {
    const [unread] = valueOf(vmapOf(`<vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0">
  <vmap:AdBreak timeOffset="start" breakType="linear">
    <vmap:AdSource><vmap:VASTAdData><VMAP/></vmap:VASTAdData></vmap:AdSource>
    <vmap:TrackingEvents><vmap:Tracking event="error"><![CDATA[https://ads.example/error/[ERRORCODE]]]></vmap:Tracking></vmap:TrackingEvents>
  </vmap:AdBreak>
</vmap:VMAP>`))
    assert.deepStrictEqual(unread?.source, { vast: null })
    assert.deepStrictEqual(unread?.error, ["https://ads.example/error/[ERRORCODE]"])
  })

  it("refuses what is not VMAP", () => {
    assert.isFalse(vmapOf("<VAST/>").ok)
  })
})

describe("positionOf", () => {
  it("places start, end, a clock and a percentage on a finished stream, and no positional offset", () => {
    assert.deepStrictEqual(["start", "end", "00:00:10.000", "25%", "00:10:00", "#1"].map((offset) => positionOf(offset, 60)), [0, 60, 10, 15, 60, null])
  })
})
