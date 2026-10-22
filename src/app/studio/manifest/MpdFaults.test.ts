import { type Json } from "beeframe/base/Json"
import { DOMParser, Element } from "@xmldom/xmldom"
import { decodeOrThrow, array } from "beeframe/schema/Schema"
import { describe, expect, it } from "vitest"
import { valueOf } from "beeframe/gen/Testing"
import { createHash } from "node:crypto"
import { MalformedInputError } from "mediabunny"
import { Fault } from "beeframe/spec/media/Spec"
import { localOf } from "./Links.ts"
import { type Held, NOTHING_HELD } from "./Held.ts"
import { HORIZON } from "beeframe/breaks/Hls"
import { emptyRunSegments, noteFile, type RunSegments, withSegments } from "./Segments.ts"
import { LISTED_MAX, TEMPLATES_KEPT } from "./MpdWalk.ts"
import { faultMpd, mpdRefusals } from "./MpdFaults.ts"
import { type ListingDraft, listPath } from "./Links.ts"

const PREFIX = "/play/run_1/"
const FROM = new URL("https://cdn.example/live/dash/Manifest.mpd?token=t")
const NS = "urn:mpeg:dash:schema:mpd:2011"
const hashed = (named: string) => createHash("sha256").update(`run_1 ${named}`).digest("hex").slice(0, 10)
const local = (url: URL, playlist: boolean) => `${PREFIX}${localOf(url, playlist, hashed).path}`
const faultsOf = (input: Json) => decodeOrThrow(array(Fault), input)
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

const TIMED = (start: number, count: number) => `<?xml version="1.0" encoding="UTF-8"?>
<mpd:MPD xmlns:mpd="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT4S" timeShiftBufferDepth="PT1M">
  <mpd:BaseURL>media/</mpd:BaseURL>
  <mpd:Period id="0" start="PT0S">
    <mpd:AdaptationSet contentType="video" mimeType="video/mp4">
      <mpd:SegmentTemplate media="v/$Time$.m4s" initialization="v/init.mp4" timescale="90000">
        <mpd:SegmentTimeline>
          <S t="${start * 90000}" d="180000" r="${count - 1}"/>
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
const video = (inner: string, attributes = "") => `<AdaptationSet contentType="video" mimeType="video/mp4" ${attributes}>${inner}</AdaptationSet>`
const LIVE = `type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT2S"`

/** What a deployment would supply; a test about one of these overrides it. */
const BOUNDS = { horizon: HORIZON, listedMax: LISTED_MAX, templatesKept: TEMPLATES_KEPT }

/** A run's segments across loads, each load replacing them. */
const runOf = () => ({ current: emptyRunSegments() })

const recorded = (run: { current: RunSegments }, file: string) => {
  const noted = noteFile(run.current, file)
  if (noted !== null) run.current = withSegments(run.current, { noted: [noted] }, HORIZON)
}

const attempt = (
  text: string,
  faults: ReadonlyArray<Json> = [],
  run: { current: RunSegments } = runOf(),
  held: Held = NOTHING_HELD,
  now = 20_500,
  from = FROM,
  bounds: typeof BOUNDS = BOUNDS
) => {
  const listing: ListingDraft = { paths: new Map(), patterns: [] }
  const tracked = (url: URL, playlist: boolean) => {
    const path = local(url, playlist)
    listPath(listing, path.slice(PREFIX.length))
    return path
  }
  const result = faultMpd({ text, faults: faultsOf(faults), run: run.current, held, now, from, prefix: PREFIX, local: tracked, key: "mpd", listing, ...bounds })
  if (result.ok) run.current = result.value.segments
  return { result, listing }
}

const served = (...args: Parameters<typeof attempt>) => {
  const { listing, result } = attempt(...args)
  return { ...valueOf(result), listing }
}

const flat = (segments: ReadonlyMap<number, ReadonlyArray<string>>) => [...segments.values()].flat()
const keyOf = (href: string, playlist = false) => localOf(new URL(href), playlist, hashed).path
const entries = (mpd: string, set: "video" | "audio") =>
  [...new RegExp(`contentType="${set}"[\\s\\S]*?</mpd:AdaptationSet>`).exec(mpd)![0].matchAll(/<mpd:S\b[^>]*\/>/g)].map(([entry]) => entry)
const rootOf = (text: string) => new DOMParser().parseFromString(text, "application/xml").documentElement!
const byId = (root: Element, id: string) => [...root.getElementsByTagName("Representation")].find((element) => element.getAttribute("id") === id)!

/** How a player resolves a Representation's `$Number$` media URL: the lowest template, against each BaseURL level. */
const playerUrlOf = (text: string, id: string, number: number) => {
  const chain: Array<Element> = []
  let node: unknown = byId(rootOf(text), id)
  while (node instanceof Element) {
    chain.unshift(node)
    node = node.parentNode
  }
  let base = new URL(`http://proxy${PREFIX}master.mpd`)
  let media: string | null = null
  for (const element of chain) {
    for (let child = element.firstChild; child !== null; child = child.nextSibling) {
      if (!(child instanceof Element)) continue
      if (child.localName === "BaseURL") base = new URL(child.textContent!, base)
      if (child.localName === "SegmentTemplate" && child.getAttribute("media") !== null) media = child.getAttribute("media")
    }
  }
  return new URL(media!.replace("$Number$", String(number)), base).pathname
}
describe("faultMpd rewrite", () => {
  it("puts every URL under the run, keeps relative templates and BaseURLs as upstream wrote them, and passes the rest through", () => {
    const { faults, text } = served(NUMBERED)
    expect(faults).toEqual([])
    expect(text).toContain(`<ProgramInformation><Title>t</Title></ProgramInformation><BaseURL>${PREFIX}${keyOf("https://cdn.example/live/dash/")}</BaseURL>`)
    expect(text).toContain(`<Location>${PREFIX}${keyOf("https://cdn.example/live/dash/Manifest.mpd?session=1", true)}</Location>`)
    expect(text).toContain(`media="$RepresentationID$/$Number%05d$.m4s" initialization="$RepresentationID$/init.mp4"`)
    expect(text).toContain(`media="${PREFIX}${keyOf("https://cdn.example/live/audio/$Bandwidth$/$Number$.m4a")}"`)
    expect(keyOf("https://cdn.example/live/audio/$Bandwidth$/$Number$.m4a")).toMatch(/^~[0-9a-f]{10}\/\$Bandwidth\$\/\$Number\$\.m4a$/)
    expect(text).toContain(`<BaseURL>${PREFIX}${keyOf("https://other.example/p1/")}</BaseURL>`)
    expect(text).toContain(`<BaseURL>hd/</BaseURL>`)
    expect(text).toContain("<dashif:Laurl>https://cdn.example/live/licence?kid=1</dashif:Laurl>")
    expect(text).toContain(`value="https://cdn.example/time?iso"`)
    expect(text).toContain(`<vendor:Beacon url="https://beacon.example/x" when="start"/>`)
    expect(text).toContain(`<EventStream schemeIdUri="urn:scte:scte35:2014:xml+bin" timescale="1"><Event presentationTime="4" duration="2" id="1"><Signal xmlns="http://www.scte.org/schemas/35/2016"><Binary>/DAlAAAAAAAAAP/wFAUAAAABf+/+AAAAAH4AKTLgAAEAAAAAAAA=</Binary></Signal></Event></EventStream>`)
    expect(text.match(/<Period /g)).toHaveLength(2)
  })

  it("never writes the source URL's userinfo into the license and clock URLs it makes absolute", () => {
    const { text } = served(NUMBERED, [], runOf(), NOTHING_HELD, 0, new URL("https://user:secret@cdn.example/live/dash/Manifest.mpd"))
    expect(text).toContain("<dashif:Laurl>https://cdn.example/live/licence?kid=1</dashif:Laurl>")
    expect(text).toContain(`value="https://cdn.example/time?iso"`)
    expect(text).not.toContain("secret")
  })

  it("rewrites an existing top-level BaseURL rather than adding one, keeping a prefixed namespace", () => {
    const { text } = served(TIMED(100, 3))
    expect(text).toContain(`<mpd:BaseURL>${PREFIX}${keyOf("https://cdn.example/live/dash/media/")}</mpd:BaseURL>`)
    expect(text.match(/BaseURL>/g)).toHaveLength(2)
    expect(text).toContain(`media="v/$Time$.m4s"`)
  })

  it("an inherited template that is not plainly relative resolves against each Representation's own BaseURL", () => {
    const mpd = mpdOf(`type="static" mediaPresentationDuration="PT10S"`, `<Period>${video(`<SegmentTemplate media="./$Number$.m4s" duration="2" startNumber="1"/><Representation id="r1" bandwidth="1"><BaseURL>rep1/</BaseURL></Representation><Representation id="r2" bandwidth="1"/>`)}</Period>`)
    const { text } = served(mpd)
    expect(playerUrlOf(text, "r1", 1)).toBe(`${PREFIX}${keyOf("https://cdn.example/live/dash/rep1/1.m4s")}`)
    expect(playerUrlOf(text, "r2", 1)).toBe(`${PREFIX}${keyOf("https://cdn.example/live/dash/1.m4s")}`)
  })

  it("removes PatchLocation, whose patch documents no MPD path can serve", () => {
    const { text } = served(mpdOf(`${LIVE} id="m" publishTime="2024-01-01T00:00:00Z"`, `<PatchLocation ttl="60">patch.mpp</PatchLocation><Period id="0"/>`))
    expect(text).not.toContain("PatchLocation")
  })

  it("makes xlink, content steering, chaining and fallback URLs absolute to upstream", () => {
    const mpd = mpdOf(`type="static" mediaPresentationDuration="PT10S"`, `<ContentSteering defaultServiceLocation="a">steering/sts.json</ContentSteering><Period xlink:href="ads/period.xml" xlink:actuate="onLoad"/><Period><SupplementalProperty schemeIdUri="urn:mpeg:dash:chaining:2016" value="next.mpd"/><SupplementalProperty schemeIdUri="urn:mpeg:dash:fallback:2016" value="https://backup.example/b.mpd"/>${video(`<SegmentTemplate media="$Number$.m4s" duration="2"/><Representation id="v" bandwidth="1"/>`)}</Period>`)
    const { text } = served(mpd)
    expect(text).toContain(`xlink:href="https://cdn.example/live/dash/ads/period.xml"`)
    expect(text).toContain(`<ContentSteering defaultServiceLocation="a">https://cdn.example/live/dash/steering/sts.json</ContentSteering>`)
    expect(text).toContain(`value="https://cdn.example/live/dash/next.mpd"`)
    expect(text).toContain(`value="https://backup.example/b.mpd"`)
  })

  it("keeps BaseURLs below several alternatives relative, and lists each alternative's templates", () => {
    const mpd = mpdOf(`type="static" mediaPresentationDuration="PT2S"`, `<BaseURL serviceLocation="a">https://a.example/x/</BaseURL><BaseURL serviceLocation="b">https://b.example/x/</BaseURL><Period>${video(`<BaseURL>video/</BaseURL><SegmentTemplate media="$Number$.m4s" duration="2"/><Representation id="v" bandwidth="1"/>`)}</Period>`)
    const { listing, text } = served(mpd)
    expect(text).toContain("<BaseURL>video/</BaseURL>")
    for (const alternative of ["https://a.example/x/", "https://b.example/x/"]) {
      expect(listing.patterns.some((pattern) => pattern.test(`${keyOf(alternative)}video/7.m4s`))).toBe(true)
    }
  })
})

describe("DASH segment numbering", () => {
  it("$Number$ by the clock: n=1 is the oldest segment available at the run's first load, whatever file the player computes", () => {
    const run = runOf()
    served(NUMBERED, [], run, NOTHING_HELD, 20_500)
    const video = `${keyOf("https://cdn.example/live/dash/")}V300/00007.m4s`
    recorded(run, video)
    const audio = `${keyOf("https://cdn.example/live/audio/$Bandwidth$/")}`.replace("$Bandwidth$/", "48000/6.m4a")
    recorded(run, audio)
    recorded(run, `${keyOf("https://cdn.example/live/dash/")}V300/00002.m4s`)
    expect(run.current.segments.video.get(3)).toEqual([video])
    expect(flat(run.current.segments.video)).not.toContain(`${keyOf("https://cdn.example/live/dash/")}V300/00002.m4s`)
    expect(run.current.segments.audio.get(2)).toEqual([audio])
  })

  it("$Time$ by start time across reloads and renditions, SegmentTimeline $Number$ by number", () => {
    const run = runOf()
    served(TIMED(100, 3), [], run)
    served(TIMED(104, 3), [], run)
    const base = keyOf("https://cdn.example/live/dash/media/")
    expect([...run.current.segments.video].sort(([a], [b]) => a - b).map(([, files]) => files.map((file) => file.slice(base.length)))).toEqual([
      ["v/9000000.m4s"],
      ["v/9180000.m4s"],
      ["v/9360000.m4s"],
      ["v/9540000.m4s"],
      ["v/9720000.m4s"]
    ])
    expect(run.current.segments.audio.get(5)).toEqual([`${base}a/54.m4s`])
  })

  it("reads an availabilityStartTime without a zone as UTC, whatever the host's zone", () => {
    const zone = process.env.TZ
    process.env.TZ = "Asia/Riyadh"
    try {
      const [zoned, zoneless] = [runOf(), runOf()]
      served(NUMBERED, [], zoned)
      served(NUMBERED.replace(`availabilityStartTime="1970-01-01T00:00:00Z"`, `availabilityStartTime="1970-01-01T00:00:00"`), [], zoneless)
      expect([...zoneless.current.times.video.keys()]).toEqual([...zoned.current.times.video.keys()])
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  it("numbers only the main AdaptationSet of a track, not a trick-mode one", () => {
    const mpd = mpdOf(`${LIVE} timeShiftBufferDepth="PT60S"`, `<Period start="PT0S">${video(`<SegmentTemplate media="main/$Number$.m4s" duration="2" startNumber="0"/><Representation id="v" bandwidth="1"/>`, `id="1"`)}${video(`<EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/><SegmentTemplate media="trick/$Number$.m4s" duration="20" startNumber="0"/><Representation id="t" bandwidth="1"/>`, `id="2"`)}</Period>`)
    const run = runOf()
    served(mpd, [], run, NOTHING_HELD, 1_000_000)
    const base = keyOf("https://cdn.example/live/dash/")
    expect(run.current.segments.video.get(31)).toEqual([`${base}main/499.m4s`])
    expect(flat(run.current.segments.video).some((file) => file.includes("trick/"))).toBe(false)
  })

  it("numbers Periods whose $Number$ restarts one after another, so n names one Period's segment", () => {
    const period = (id: string, start: number) => `<Period id="${id}" start="PT${start}S">${video(`<SegmentTemplate media="$RepresentationID$/$Number$.m4s" duration="2" startNumber="1"/><Representation id="v" bandwidth="1"/>`)}</Period>`
    const mpd = mpdOf(`${LIVE} timeShiftBufferDepth="PT30S"`, `${period("p0", 0)}${period("p1", 60)}`)
    const run = runOf()
    const { text } = served(mpd, [{ kind: "endlist-early", segment: 3 }], run, NOTHING_HELD, 70_000)
    const file = `${keyOf("https://cdn.example/live/dash/")}v/3.m4s`
    recorded(run, file)
    expect(run.current.segments.video.get(3)).toEqual([`${keyOf("https://cdn.example/live/dash/")}v/22.m4s`])
    expect(run.current.segments.video.get(14)).toEqual([file])
    expect(text).toContain(`mediaPresentationDuration="PT44S"`)
  })

  it("tells segments apart by a $Number$ or $Time$ in the query", () => {
    const mpd = mpdOf(`${LIVE} timeShiftBufferDepth="PT10S"`, `<Period start="PT0S">${video(`<SegmentTemplate media="seg.m4s?n=$Number$" duration="2"/><Representation id="v" bandwidth="1"/>`)}<AdaptationSet contentType="audio" mimeType="audio/mp4"><SegmentTemplate media="audio.m4s?t=$Time$" timescale="1"><SegmentTimeline><S t="10" d="2" r="3"/></SegmentTimeline></SegmentTemplate><Representation id="a" bandwidth="1"/></AdaptationSet></Period>`)
    const run = runOf()
    served(mpd, [], run)
    const base = keyOf("https://cdn.example/live/dash/")
    expect([...run.current.segments.audio].sort(([a], [b]) => a - b).map(([, files]) => files.map((each) => each.slice(base.length)))).toEqual([["audio.m4s?t=10"], ["audio.m4s?t=12"], ["audio.m4s?t=14"], ["audio.m4s?t=16"]])
    expect(run.current.segments.video.get(2)).toEqual([`${base}seg.m4s?n=7`])
    recorded(run, `${base}seg.m4s?n=12`)
    expect(run.current.segments.video.get(7)).toEqual([`${base}seg.m4s?n=12`])
  })

  it("expands a last S@r=-1 to the segments available now within the time-shift buffer", () => {
    const mpd = mpdOf(`${LIVE} timeShiftBufferDepth="PT10S"`, `<Period start="PT0S">${video(`<SegmentTemplate media="v/$Time$.m4s" timescale="1"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate><Representation id="v" bandwidth="1"/>`)}</Period>`)
    const run = runOf()
    served(mpd, [], run, NOTHING_HELD, 20_500)
    expect([...run.current.times.video.keys()]).toEqual([10_000, 12_000, 14_000, 16_000, 18_000])
  })
})

describe("DASH playlist faults", () => {
  it("drop-segment leaves a hole in a $Time$ SegmentTimeline, keeping later start times", () => {
    const { faults, text } = served(TIMED(100, 4), [{ kind: "drop-segment", segment: 2 }])
    expect(faults).toMatchObject([{ kind: "drop-segment", segment: 2 }])
    expect(entries(text, "video")).toEqual([`<mpd:S t="9000000" d="180000"/>`, `<mpd:S t="9360000" d="180000" r="1"/>`])
    expect(entries(text, "audio")).toEqual([`<mpd:S t="4800000" d="96000" r="3"/>`])
  })

  it("extinf misstates S@d for one segment, keeping the next one's start", () => {
    const { text } = served(TIMED(100, 4), [{ kind: "extinf", segment: 2, factor: 1.5 }])
    expect(entries(text, "video")).toEqual([`<mpd:S t="9000000" d="180000"/>`, `<mpd:S d="270000"/>`, `<mpd:S t="9360000" d="180000" r="1"/>`])
    expect(served(TIMED(100, 2), [{ kind: "extinf", factor: 0.5, track: "audio" }]).text).toContain(`<mpd:S t="4800000" d="48000"/>`)
  })

  it("sequence-shift moves @startNumber of the track's $Number$ template once segment n is listed", () => {
    const run = runOf()
    expect(served(TIMED(100, 3), [{ kind: "sequence-shift", segment: 4, by: 7, track: "audio" }], run).faults).toEqual([])
    const shifted = served(TIMED(102, 3), [{ kind: "sequence-shift", segment: 4, by: 7, track: "audio" }], run)
    expect(shifted.faults).toMatchObject([{ kind: "sequence-shift" }])
    expect(shifted.text).toContain(`startNumber="58"`)
    expect(served(NUMBERED, [{ kind: "sequence-shift", segment: 1, by: -3 }]).text.match(/startNumber="\d+"/g)).toEqual([
      `startNumber="0"`,
      `startNumber="0"`,
      `startNumber="27"`
    ])
  })

  it("sequence-shift writes the startNumber each Representation actually uses", () => {
    const mpd = mpdOf(`${LIVE} timeShiftBufferDepth="PT10S"`, `<Period start="PT0S">${video(`<SegmentTemplate media="$RepresentationID$/$Number$.m4s" duration="2"/><Representation id="r1" bandwidth="1"><SegmentTemplate startNumber="100"/></Representation>`)}</Period>`)
    const { faults, text } = served(mpd, [{ kind: "sequence-shift", segment: 1, by: 50 }])
    expect(faults).toMatchObject([{ kind: "sequence-shift" }])
    expect(text.match(/<SegmentTemplate[^>]*>/g)).toEqual([`<SegmentTemplate media="$RepresentationID$/$Number$.m4s" duration="2"/>`, `<SegmentTemplate startNumber="150"/>`])
  })

  it("endlist-early ends the live MPD after segment n: dynamic without MPD@minimumUpdatePeriod, and holds it for the run", () => {
    const run = runOf()
    const early = served(TIMED(100, 4), [{ kind: "endlist-early", segment: 2 }], run)
    expect(early.faults).toMatchObject([{ kind: "endlist-early" }])
    expect(early.text).toMatch(/<mpd:MPD [^>]*type="dynamic"/)
    expect(early.text).not.toContain("minimumUpdatePeriod")
    expect(early.text).toContain(`mediaPresentationDuration="PT104S"`)
    expect(entries(early.text, "video")).toEqual([`<mpd:S t="9000000" d="180000" r="1"/>`])
    const again = served(TIMED(106, 4), [{ kind: "endlist-early", segment: 2 }], run, early.held)
    expect({ text: again.text, faults: again.faults, held: again.held }).toEqual({ text: early.text, faults: early.faults, held: early.held })
    expect(served(NUMBERED, [{ kind: "endlist-early", segment: 2 }]).text).toContain(`mediaPresentationDuration="PT14S"`)
  })

  it("endlist-early on a clock-based $Number$ window keeps the availability timeline the window lives on", () => {
    const ast = "2026-09-14T00:00:00Z"
    const mpd = mpdOf(`type="dynamic" availabilityStartTime="${ast}" minimumUpdatePeriod="PT2S" timeShiftBufferDepth="PT30S" suggestedPresentationDelay="PT6S"`, `<Period start="PT0S">${video(`<SegmentTemplate media="$Number$.m4s" duration="2" startNumber="1"/><Representation id="v" bandwidth="1"/>`)}</Period>`)
    const { text } = served(mpd, [{ kind: "endlist-early", segment: 2 }], runOf(), NOTHING_HELD, Date.parse(ast) + 3_600_000)
    const root = /<MPD[^>]*>/.exec(text)![0]
    expect(root).toContain(`type="dynamic"`)
    expect(root).toContain(`availabilityStartTime="${ast}"`)
    expect(root).not.toContain("minimumUpdatePeriod")
    expect(root).toContain(`mediaPresentationDuration="PT3572S"`)
  })

  it("endlist-early states MPD@mediaPresentationDuration from the first Period's start", () => {
    const period = (start: number) => `<Period start="PT${start}S">${video(`<SegmentTemplate media="v/$Time$.m4s" timescale="1"><SegmentTimeline><S t="0" d="2" r="3"/></SegmentTimeline></SegmentTemplate><Representation id="v" bandwidth="1"/>`)}</Period>`
    const mpd = mpdOf(LIVE, `${period(1_790_000_000)}${period(1_790_000_008)}`)
    const { text } = served(mpd, [{ kind: "endlist-early", segment: 2 }], runOf(), NOTHING_HELD, 1_790_000_020_000)
    expect(text).toContain(`mediaPresentationDuration="PT4S"`)
  })

  it("stale-playlist freezes the served MPD for `seconds` once segment n is listed, then follows upstream", () => {
    const run = runOf()
    const fault = [{ kind: "stale-playlist", segment: 3, seconds: 4 }]
    const first = served(TIMED(100, 3), fault, run, NOTHING_HELD, 1000)
    expect(first).toMatchObject({ faults: [], held: { stale: { video: { until: 5000 } } } })
    expect(served(TIMED(102, 3), fault, run, first.held, 4999)).toMatchObject({ text: first.text, faults: [{ kind: "stale-playlist" }] })
    const resumed = served(TIMED(102, 3), fault, run, first.held, 5000)
    expect(resumed).toMatchObject({ faults: [], held: { stale: { video: "done" } } })
    expect(resumed.text).not.toBe(first.text)
  })

  it("fails on an MPD that does not parse, for the caller to report as an upstream failure", () => {
    const { result } = attempt(`<MPD xmlns="${NS}" type="dynamic"><Period>`)
    expect(result.ok ? "" : result.error).toMatch(/^Invalid MPD: /)
  })
})

describe("mpdRefusals", () => {
  it("refuses stale-playlist on an MPD the player will not reload within `seconds`", () => {
    const refused = (text: string, seconds: number) => valueOf(mpdRefusals(text, faultsOf([{ kind: "stale-playlist", segment: 1, seconds }]))).join("; ")
    expect(refused(TIMED(100, 3), 4)).toBe("")
    expect(refused(TIMED(100, 3), 3)).toBe("stale-playlist: @minimumUpdatePeriod 4 s is longer than seconds 3, so the player reloads only after the freeze")
    expect(refused(TIMED(100, 3).replace(`minimumUpdatePeriod="PT4S"`, `minimumUpdatePeriod="P1D"`), 600)).toContain("@minimumUpdatePeriod 86400 s")
    expect(refused(TIMED(100, 3).replace(`type="dynamic"`, `type="static"`), 4)).toBe("stale-playlist: a static MPD is never reloaded")
    expect(refused(TIMED(100, 3).replace(` minimumUpdatePeriod="PT4S"`, ""), 4)).toBe("stale-playlist: a dynamic MPD without @minimumUpdatePeriod is never reloaded")
  })


  it("refuses what the MPD cannot express and accepts what it can", () => {
    const refused = (text: string, faults: ReadonlyArray<Json>) => valueOf(mpdRefusals(text, faultsOf(faults))).map((reason: string) => reason.split(":")[0])
    expect(refused(TIMED(100, 3), [{ kind: "drop-segment", segment: 1 }, { kind: "extinf", factor: 2 }, { kind: "sequence-shift", segment: 1, by: 1, track: "audio" }, { kind: "missing-segment", segment: 1 }, { kind: "stale-playlist", segment: 1, seconds: 4 }, { kind: "endlist-early" }])).toEqual([])
    expect(refused(TIMED(100, 3), [{ kind: "drop-segment", segment: 1, track: "audio" }, { kind: "sequence-shift", segment: 1, by: 1 }, { kind: "hide-discontinuity" }, { kind: "endlist-remove" }, { kind: "gap", segment: 1 }])).toEqual(["drop-segment", "sequence-shift", "hide-discontinuity", "endlist-remove", "gap"])
    expect(refused(NUMBERED, [{ kind: "extinf", factor: 2 }])).toEqual(["extinf"])
  })

  it("fails, rather than refusing a fault, on an MPD the parser finds malformed: cut short, declaring an entity, or with no Period", () => {
    const declared = `<?xml version="1.0"?><!DOCTYPE MPD [<!ENTITY a "PT2S">]><MPD xmlns="${NS}" type="static" mediaPresentationDuration="&a;"><Period>${video(`<SegmentTemplate media="$Number$.m4s" duration="2"/><Representation id="v" bandwidth="1"/>`)}</Period></MPD>`
    for (const text of [TIMED(100, 3).slice(0, 200), declared, "<MPD/>"]) {
      const result = mpdRefusals(text, [])
      expect(!result.ok && result.error instanceof MalformedInputError, text).toBe(true)
    }
  })
})

describe("DASH listing bounds", () => {
  /**
   * `r` repeats a segment, so one `S` can stand for a whole day: a 24 h buffer at 2 s is 43 200 of them.
   * The cap is why the default truncates such a window to its newest, and why a deployment with a long
   * time-shift buffer has to be able to raise it — a truncated MPD is a seek that fails with no error.
   */
  it("how many segments one repeating timeline lists is the deployment's", () => {
    const window = TIMED(0, 6000)
    const listed = (listedMax: number) => {
      const run = runOf()
      attempt(window, [], run, NOTHING_HELD, 12_000_500, FROM, { ...BOUNDS, listedMax })
      return run.current.segments.video.size
    }
    expect(listed(10), "the cap did not hold the listing down").toBe(10)
    expect(listed(100)).toBe(100)
    expect(listed(10_000), "a raised cap did not list more of the window").toBeGreaterThan(100)
  })
})
