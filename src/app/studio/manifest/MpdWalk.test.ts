import { type Json } from "beeframe/base/Json"
import { describe, expect, it } from "vitest"
import { decodeOrThrow, array } from "beeframe/schema/Schema"
import { valueOf } from "beeframe/gen/Testing"
import { readFileSync } from "node:fs"
import { Stitch } from "beeframe/spec/media/Spec"
import { BREAKS_IN_BUFFER } from "beeframe/breaks/Domain"
import { kindOf } from "beeframe/breaks/Hls"
import { expand, DURATIONS_KEPT, LISTED_MAX, mpdInitOf, mpdRenditionsOf, mpdStitchRefusals, mpdTtlMs, walked } from "./MpdWalk.ts"
import { mpdRootOf } from "beeframe/breaks/Mpd"

const NS = "urn:mpeg:dash:schema:mpd:2011"

const NUMBERED = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" xmlns:dashif="https://dashif.org/CPS" xmlns:vendor="urn:example:vendor" type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT2S" timeShiftBufferDepth="PT10S" maxSegmentDuration="PT2S">
  <ProgramInformation><Title>t</Title></ProgramInformation>
  <Location>Manifest.mpd?session=1</Location>
  <vendor:Beacon url="https://beacon.example/x" when="start"/>
  <Period id="P0" start="PT0S">
    <EventStream schemeIdUri="urn:scte:scte35:2014:xml+bin" timescale="1"><Event presentationTime="4" duration="2" id="1"><Signal xmlns="http://www.scte.org/schemas/35/2016"><Binary>/DAlAAAAAAAAAP/wFAUAAAABf+/+AAAAAH4AKTLgAAEAAAAAAAA=</Binary></Signal></Event></EventStream>
    <AdaptationSet contentType="video" mimeType="video/mp4" segmentAlignment="true">
      <ContentProtection schemeIdUri="urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e" value="ClearKey1.0"><dashif:Laurl>../licence?kid=1</dashif:Laurl></ContentProtection>
      <SegmentTemplate media="$RepresentationID$/$Number%05d$.m4s" initialization="$RepresentationID$/init.mp4" duration="2" startNumber="0"/>
      <Representation id="V300" bandwidth="300000"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate media="../audio/$Bandwidth$/$Number$.m4a" initialization="../audio/$Bandwidth$/init.m4a" duration="2" startNumber="0"/>
      <Representation id="A48" bandwidth="48000"/>
    </AdaptationSet>
  </Period>
  <Period id="P1" start="PT60S">
    <BaseURL>https://other.example/p1/</BaseURL>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate media="$RepresentationID$/$Number$.m4s" duration="2" startNumber="30" presentationTimeOffset="60"/>
      <Representation id="V300" bandwidth="300000"><BaseURL>hd/</BaseURL></Representation>
    </AdaptationSet>
  </Period>
  <UTCTiming schemeIdUri="urn:mpeg:dash:utc:http-xsdate:2014" value="/time?iso"/>
</MPD>
`

const timelineOf = (start: number, count: number) =>
  `<S t="${start * 90000}" d="180000" r="${count - 1}"/>`

const TIMED = (start: number, count: number) => `<?xml version="1.0" encoding="UTF-8"?>
<mpd:MPD xmlns:mpd="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT4S" timeShiftBufferDepth="PT1M">
  <mpd:BaseURL>media/</mpd:BaseURL>
  <mpd:Period id="0" start="PT0S">
    <mpd:AdaptationSet contentType="video" mimeType="video/mp4">
      <mpd:SegmentTemplate media="v/$Time$.m4s" initialization="v/init.mp4" timescale="90000">
        <mpd:SegmentTimeline>
          ${timelineOf(start, count)}
        </mpd:SegmentTimeline>
      </mpd:SegmentTemplate>
      <mpd:Representation id="v1" bandwidth="1"/>
      <mpd:Representation id="v2" bandwidth="2"/>
    </mpd:AdaptationSet>
    <mpd:AdaptationSet contentType="audio" mimeType="audio/mp4">
      <mpd:SegmentTemplate media="a/$Number$.m4s" timescale="48000" startNumber="${start / 2}">
        <mpd:SegmentTimeline>
          <mpd:S t="${start * 48000}" d="96000" r="${count - 1}"/>
        </mpd:SegmentTimeline>
      </mpd:SegmentTemplate>
      <mpd:Representation id="a1" bandwidth="1"/>
    </mpd:AdaptationSet>
  </mpd:Period>
</mpd:MPD>
`

const mpdOf = (attributes: string, body: string) => `<MPD xmlns="${NS}" xmlns:xlink="http://www.w3.org/1999/xlink" ${attributes}>${body}</MPD>`

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
const stitchesOf = (input: Json) => decodeOrThrow(array(Stitch), input)
describe("DASH policies", () => {
  it("a dynamic MPD is cached for half its update period, capped by a segment; a static one or one with no update period forever", () => {
    expect(mpdTtlMs(TIMED(100, 1), LISTED_MAX, DURATIONS_KEPT)).toBe(1000)
    expect(mpdTtlMs(NUMBERED, LISTED_MAX, DURATIONS_KEPT)).toBe(1000)
    expect(mpdTtlMs(NUMBERED.replace(`minimumUpdatePeriod="PT2S"`, `minimumUpdatePeriod="PT1S"`), LISTED_MAX, DURATIONS_KEPT)).toBe(500)
    expect(mpdTtlMs(NUMBERED.replace(` minimumUpdatePeriod="PT2S"`, ""), LISTED_MAX, DURATIONS_KEPT)).toBe(Infinity)
    expect(mpdTtlMs(NUMBERED.replace(`type="dynamic"`, `type="static"`), LISTED_MAX, DURATIONS_KEPT)).toBe(Infinity)
    expect(mpdTtlMs(`<MPD xmlns='${NS}' type = 'dynamic' minimumUpdatePeriod = 'PT2S'/>`, LISTED_MAX, DURATIONS_KEPT)).toBe(1000)
    expect(mpdTtlMs(`<MPD xmlns='${NS}' type='dynamic' minimumUpdatePeriod='PT10S'/>`, LISTED_MAX, DURATIONS_KEPT), "no @maxSegmentDuration and no segment documented: the update period alone").toBe(5000)
    expect(mpdTtlMs(TIMED(0, 3).replace("</mpd:SegmentTimeline>", `<mpd:S d="90000"/></mpd:SegmentTimeline>`).replace("PT4S", "PT10S"), LISTED_MAX, DURATIONS_KEPT), "the longest segment documented, not the shortest").toBe(1000)
    expect(kindOf(TIMED(100, 1))).toBe("dash")
  })

  /** The bound itself, where a window cannot be what trims the result. */
  it("bounds a timeline's whole expansion, not each `S` of it", () => {
    const whole = { start: -Infinity, end: Infinity }
    const timelineIn = (inner: string) => {
      const root = valueOf(mpdRootOf(TIMED(0, 1).replace(timelineOf(0, 1), inner)))
      return root.getElementsByTagName("mpd:SegmentTimeline")[0] ?? root.getElementsByTagName("SegmentTimeline")[0]!
    }
    const one = timelineIn(timelineOf(0, 500))
    expect(expand(one, whole, 10_000)).toHaveLength(500)
    expect(expand(one, whole, 20), "one `S` outran the cap").toHaveLength(20)

    const many = timelineIn(Array.from({ length: 40 }, (_, n) => timelineOf(n * 20, 20)).join(""))
    expect(expand(many, whole, 10_000)).toHaveLength(800)
    expect(expand(many, whole, 50), "each `S` was under the cap but their sum was not bounded").toHaveLength(50)
    expect(expand(many, whole, 50).at(-1), "the newest were not the ones kept").toEqual(expand(many, whole, 10_000).at(-1))
  })

  /**
   * An upstream states `r`, so an upstream can state half a billion. The cap has to apply before the
   * expansion rather than to its result: trimming afterwards would mean building the array first, and
   * this finishes instantly only because nothing that large is ever allocated.
   */
  it("never expands past the cap, so a hostile `r` costs what the cap costs", () => {
    const root = valueOf(mpdRootOf(TIMED(0, 1).replace(timelineOf(0, 1), `<S t="0" d="180000" r="500000000"/>`)))
    expect(expand(root.getElementsByTagName("mpd:SegmentTimeline")[0] ?? root.getElementsByTagName("SegmentTimeline")[0]!, { start: -Infinity, end: Infinity }, 20)).toHaveLength(20)
  }, 2000)
})

describe("mpdStitchRefusals", () => {
  const every = stitchesOf([{ at: 0, duration: 10, every: 60 }])
  const number = fixture("livesim-number.mpd")
  const reasons = (text: string, stitches = every) => mpdStitchRefusals(text, stitches, BREAKS_IN_BUFFER).join("; ")

  it("accepts the reference upstreams: $Number$, $Time$ SegmentTimeline, multi-period, and USP with an EventStream", () => {
    for (const name of ["livesim-number.mpd", "livesim-timeline.mpd", "livesim-periods-before.mpd", "livesim-periods-after.mpd", "usp-scte35.mpd", "generated-live.mpd"]) {
      expect(mpdStitchRefusals(fixture(name), every, BREAKS_IN_BUFFER), name).toEqual([])
    }
  })

  /** An interstitial is announced with a tag only HLS has, so a DASH copy would silently splice instead. */
  it("refuses an interstitial break, whatever else the MPD could carry", () => {
    expect(reasons(number, stitchesOf([{ at: 0, duration: 10, delivery: "interstitial" }]))).toContain("only HLS has")
    expect(mpdStitchRefusals(number, stitchesOf([{ at: 0, duration: 10 }]), BREAKS_IN_BUFFER), "the spliced control was refused too").toEqual([])
  })

  it("refuses an interstitial-list break and an overlay, which an MPD stitch would splice as an ad Period", () => {
    const overlay = { ...stitchesOf([{ at: 0, duration: 10 }])[0]!, delivery: "overlay" as const }
    expect(reasons(number, stitchesOf([{ at: 0, duration: 10, delivery: "interstitial-list" }]))).toContain("only HLS has")
    expect(mpdStitchRefusals(number, [overlay], BREAKS_IN_BUFFER).join("; ")).toContain("overlay")
  })

  it.each([
    ["LL-DASH", number.replace(`duration="2" startNumber="0"`, `duration="2" startNumber="0" availabilityTimeOffset="1.5"`), /LL-DASH/],
    ["on-demand", mpdOf(`type="static" mediaPresentationDuration="PT10S"`, `<Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL><SegmentBase indexRange="0-99"/></Representation></AdaptationSet></Period>`), /SegmentBase/],
    ["$Time$ without a timeline", number.replaceAll("$Number$", "$Time$"), /\$Time\$ without/],
    ["different @duration", number.replace(`duration="2" startNumber="0"`, `duration="192" timescale="100" startNumber="0"`), /different @duration \(1\.92 s, 2 s\)/],
    ["remote Period", mpdOf(`type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT2S"`, `<Period xlink:href="https://ads.example/p.xml" xlink:actuate="onLoad"/>`), /remote Periods/]
  ])("refuses %s", (_, text, reason) => {
    expect(reasons(text)).toMatch(reason)
  })

  it("refuses an every whose time-shift buffer would hold more breaks than a refresh can split quickly", () => {
    expect(reasons(number.replace(`timeShiftBufferDepth="PT1M"`, `timeShiftBufferDepth="PT6H"`), stitchesOf([{ at: 0, duration: 2, every: 3 }]))).toMatch(/breaks in the time-shift buffer/)
    expect(reasons(number.replace(` timeShiftBufferDepth="PT1M"`, ""), stitchesOf([{ at: 0, duration: 2, every: 3 }]))).toMatch(/breaks in the time-shift buffer/)
    expect(reasons(number.replace(`timeShiftBufferDepth="PT1M"`, `timeShiftBufferDepth="PT6H"`), stitchesOf([{ at: 0, duration: 10 }]))).toBe("")
    expect(reasons(number, every)).toBe("")
    expect(mpdStitchRefusals(number, every, 1).join("; ")).toMatch(/breaks in the time-shift buffer of 60 s; at most 1$/)
  })

  it("refuses every on a static MPD and continuous timestamps", () => {
    expect(reasons(number.replace(`type="dynamic"`, `type="static" mediaPresentationDuration="PT60S"`))).toMatch(/static MPD with every/)
    expect(reasons(number, stitchesOf([{ at: 0, duration: 10, timestamps: "continuous" }]))).toMatch(/@presentationTimeOffset \(DASH-IF Timing Model 9\.1\)/)
  })
})

describe("mpdRenditionsOf", () => {
  it("reads each main Representation of the last Period as a clip must match it", () => {
    const usp = mpdRenditionsOf(fixture("usp-scte35.mpd"), new URL("https://demo.unified-streaming.com/k8s/live/scte35.isml/.mpd"), LISTED_MAX, DURATIONS_KEPT)
    expect(usp.map(({ codecs, frameRate, init, kind, name, resolution }) => [name, kind, codecs, resolution, frameRate, init?.href])).toEqual([
      ["audio_eng=64000", "audio", "mp4a.40.2", null, null, "https://demo.unified-streaming.com/k8s/live/scte35.isml/dash/scte35-audio_eng=64000.dash"],
      ["audio_eng=128000", "audio", "mp4a.40.2", null, null, "https://demo.unified-streaming.com/k8s/live/scte35.isml/dash/scte35-audio_eng=128000.dash"],
      ["video=500000", "video", "avc1.42C01F", { width: 1280, height: 720 }, 25, "https://demo.unified-streaming.com/k8s/live/scte35.isml/dash/scte35-video=500000.dash"],
      ["video=1000000", "video", "avc1.42C01F", { width: 1280, height: 720 }, 25, "https://demo.unified-streaming.com/k8s/live/scte35.isml/dash/scte35-video=1000000.dash"]
    ])
    expect(new Set(usp.flatMap(({ durations }) => durations))).toEqual(new Set([1.92]))
    const livesim = mpdRenditionsOf(fixture("livesim-periods-after.mpd"), new URL("https://cdn.example/live/dash/Manifest.mpd?token=t"), LISTED_MAX, DURATIONS_KEPT)
    expect(livesim.map(({ frameRate, init, name, resolution }) => [name, resolution, frameRate, init?.pathname])).toEqual([
      ["A48", null, null, "/live/dash/A48/init.mp4"],
      ["V300", { width: 640, height: 360 }, 30, "/live/dash/V300/init.mp4"]
    ])
    expect(livesim[1]!.durations.every((seconds) => seconds === 2)).toBe(true)
  })
})

describe("mpdInitOf", () => {
  it("finds the init of the Representation whose media template names a segment, through BaseURL and $RepresentationID$", () => {
    const text = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><BaseURL>https://cdn.example/v/</BaseURL><Period><AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate media="$RepresentationID$/seg-$Number%05d$.m4s" initialization="$RepresentationID$/init.mp4" duration="2" startNumber="1"/><Representation id="hd" bandwidth="1"/><Representation id="sd" bandwidth="2"/></AdaptationSet></Period></MPD>`
    const from = new URL("https://cdn.example/manifest.mpd")
    expect(mpdInitOf(text, from, new URL("https://cdn.example/v/sd/seg-00042.m4s?token=1"))?.href).toBe("https://cdn.example/v/sd/init.mp4")
    expect(mpdInitOf(text, from, new URL("https://cdn.example/v/hd/seg-00042.m4s"))?.href).toBe("https://cdn.example/v/hd/init.mp4")
    expect(mpdInitOf(text, from, new URL("https://cdn.example/v/uhd/seg-00042.m4s"))).toBeNull()
  })
})

describe("walked on a malformed MPD", () => {
  const upstream = new URL("http://upstream/")
  const failureOf = (text: string) => {
    const found = walked(text, upstream)
    return found.ok ? "walked" : found.error
  }
  const one = (representation: string) =>
    `<MPD xmlns="${NS}" type="static" mediaPresentationDuration="PT4S"><Period><AdaptationSet mimeType="video/mp4">${representation}</AdaptationSet></Period></MPD>`

  it("fails on a Representation with no @id", () => {
    expect(failureOf(one(`<Representation bandwidth="1000"/>`))).toContain("no @id")
  })

  it("fails on a Representation with no @bandwidth", () => {
    expect(failureOf(one(`<Representation id="v0"/>`))).toContain("v0 has no @bandwidth")
  })

  it("fails on an MPD with no Period", () => {
    expect(failureOf(`<MPD xmlns="${NS}" type="static" mediaPresentationDuration="PT4S"/>`)).toContain("no Period")
  })
})
