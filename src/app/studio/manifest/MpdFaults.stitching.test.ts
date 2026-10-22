import { type Json } from "beeframe/base/Json"
import { base64Of } from "beeframe/base/Bytes"
import { DOMParser } from "@xmldom/xmldom"
import { decodeOrThrow, array } from "beeframe/schema/Schema"
import { describe, expect, it } from "vitest"
import { vi } from "vitest"
import { valueOf } from "beeframe/gen/Testing"
import { type MpdPeriod, parseMpd } from "mediabunny"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { AdAsset } from "beeframe/breaks/Clips"
import { decodeCue, encodeCue, ticks } from "beeframe/scte35"
import { Fault, Stitch } from "beeframe/spec/media/Spec"
import { emptyStitchClock } from "./StitchClock.ts"
import { cueFlawsOf } from "./Scte35.ts"
import { type ListingDraft, listPath, localOf } from "./Links.ts"
import { type Held, NOTHING_HELD } from "./Held.ts"
import { HORIZON } from "beeframe/breaks/Hls"
import { emptyRunSegments } from "./Segments.ts"
import { faultMpd } from "./MpdFaults.ts"
import { DASH_PRESENTATION_TIME_OFFSET_DEFAULT } from "beeframe/breaks/Mpd"
import { DASH_REPEAT_DEFAULT, DASH_TIMELINE_START_DEFAULT, LISTED_MAX, TEMPLATES_KEPT } from "./MpdWalk.ts"
import { type DashStitch, dashAdPathOf, emptyDashStitch, LOOKAHEAD_SEGMENTS } from "./MpdStitch.ts"

const PREFIX = "/play/run_1/"
const FROM = new URL("https://cdn.example/live/dash/Manifest.mpd?token=t")
const local = (url: URL, playlist: boolean) => `${PREFIX}${localOf(url, playlist, (named) => createHash("sha256").update(`run_1 ${named}`).digest("hex").slice(0, 10)).path}`
const faultsOf = (input: Json) => decodeOrThrow(array(Fault), input)
const video = (inner: string, attributes = "") => `<AdaptationSet contentType="video" mimeType="video/mp4" ${attributes}>${inner}</AdaptationSet>`

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
const CLIP: AdAsset = { manifest: () => fixture("clip.mpd"), textAt: () => "", idOf: () => "", initOf: () => null }
const faultMpdOnce = (text: string) =>
  valueOf(faultMpd({ text, faults: [], run: emptyRunSegments(), held: NOTHING_HELD, now: Date.parse("2026-09-14T22:05:57.300Z"), from: FROM, prefix: PREFIX, local, key: "mpd", listing: { paths: new Map(), patterns: [] }, ...BOUNDS })).text
const stitchesOf = (input: Json) => decodeOrThrow(array(Stitch), input)
/** What a deployment would supply; a test about one of these overrides it. */
const BOUNDS = { horizon: HORIZON, listedMax: LISTED_MAX, lookahead: LOOKAHEAD_SEGMENTS, templatesKept: TEMPLATES_KEPT }

/** Loads MPDs into one stitched run, each at its time: what was served, the Periods a player parses, and the break state. */
const stitchedLoads = (stitches: ReadonlyArray<Json>, times: ReadonlyArray<readonly [now: number, text: string]>, faults: ReadonlyArray<Json> = []) => {
  const decoded = stitchesOf(stitches)
  let run = emptyRunSegments()
  let state: DashStitch = emptyDashStitch(decoded.length)
  let clock = emptyStitchClock()
  let held = NOTHING_HELD
  const loads = times.map(([now, text]) => {
    const listing: ListingDraft = { paths: new Map(), patterns: [] }
    const tracked = (url: URL, playlist: boolean) => {
      const path = local(url, playlist)
      listPath(listing, path.slice(PREFIX.length))
      return path
    }
    const stitching = { flaws: cueFlawsOf(faultsOf(faults)), state, clock, stitches: decoded, clips: decoded.map(() => [{ codec: "avc1" as const, asset: CLIP }]), baseOf: (id: string, stream: number) => `${PREFIX}${dashAdPathOf(id, stream)}`, listedMax: LISTED_MAX, lookahead: LOOKAHEAD_SEGMENTS, ends: undefined, inband: false }
    const result = valueOf(faultMpd({ text, faults: faultsOf(faults), run, held, now, from: FROM, prefix: PREFIX, local: tracked, key: "mpd", listing, stitching, ...BOUNDS }))
    held = result.held
    run = result.segments
    if (result.stitch !== null) {
      state = result.stitch.state
      clock = { ...clock, origin: result.stitch.origin }
    }
    return { ...result, listing, periods: parseMpd(result.text, { domParser: DOMParser }).periods }
  })
  return { loads, run, state }
}

const spans = (periods: ReadonlyArray<MpdPeriod>) => periods.map(({ id, start }) => [id, start])
const periodOf = (periods: ReadonlyArray<MpdPeriod>, id: string) => periods.find((period) => period.id === id)!
const templateOf = (period: MpdPeriod, type: "video" | "audio") => {
  const set = period.adaptationSets.find((each) => each.contentType === type)!
  return set.representations[0]!.segmentTemplate ?? set.segmentTemplate!
}
const starts = (template: ReturnType<typeof templateOf>) => {
  const out: Array<number> = []
  let t = template.timeline![0]?.t ?? DASH_TIMELINE_START_DEFAULT
  for (const { d, r } of template.timeline!) for (let repeat = 0; repeat <= r; repeat++, t += d) out.push(t)
  return { starts: out, end: t }
}
const timelineEnd = (template: ReturnType<typeof templateOf>) => starts(template).end
/** The end of the last explicit S of the video AdaptationSet, in its timescale. */
const videoEdgeOf = (text: string) => {
  const video = /contentType="video"[\s\S]*?<\/SegmentTimeline>/.exec(text)![0]
  let end = 0
  for (const [, t, d, r] of video.matchAll(/<S (?:t="(\d+)" )?d="(\d+)"(?: r="(\d+)")?/g)) end = (t === undefined ? end : Number(t)) + Number(d) * (Number(r ?? DASH_REPEAT_DEFAULT) + 1)
  return end
}
/** Upstream publishes more S entries after the last one of each SegmentTimeline. */
const published = (text: string, video: string, audio: string) => {
  let index = 0
  return text.replace(/(<\/S>|\/>)(\s*)(<\/SegmentTimeline>)/g, (_, close: string, space: string, end: string) => {
    const [set] = /contentType="(\w+)"/.exec(text.slice(0, text.indexOf(end, index)).split("<AdaptationSet").at(-1)!)!.slice(1)
    index = text.indexOf(end, index) + end.length
    return `${close}${space}${set === "video" ? video : audio}${space}${end}`
  })
}

describe("DASH ad stitching", () => {
  const T0 = Date.parse("2026-09-14T22:05:57.300Z")

  it("splits a $Number$ Period: the ad Period starts at the break and the return keeps upstream's numbers at its sample times (Timing Model 9.1)", () => {
    const text = fixture("livesim-number.mpd")
    const { loads: [announced, served] } = stitchedLoads([{ at: 4, duration: 10 }], [[T0, text], [T0 + 15_000, text]])
    expect(spans(announced!.periods)).toEqual([["P0", 0]])
    expect(announced!.text).toContain(`<Period id="P0" start="PT0S">`)
    expect(spans(served!.periods)).toEqual([["P0", 0], ["cb-0.0", 1789423560], ["P0-cb-0.0", 1789423570]])
    const back = periodOf(served!.periods, "P0-cb-0.0")
    for (const type of ["video", "audio"] as const) expect(templateOf(back, type)).toMatchObject({ startNumber: 1789423570 / 2, presentationTimeOffset: 1789423570 })
    const ad = periodOf(served!.periods, "cb-0.0")
    expect(timelineEnd(templateOf(ad, "video")) / 90000).toBe(10)
    expect(starts(templateOf(ad, "audio")).starts.every((t) => t < 10 * 48000)).toBe(true)
    expect(timelineEnd(templateOf(ad, "audio")) / 48000).toBeGreaterThan(9.9)
    const adPeriod = /<Period id="cb-0\.0"[\s\S]*?<\/Period>/.exec(served!.text)![0]
    expect(adPeriod.match(/<BaseURL>[^<]*<\/BaseURL>/g)).toEqual([`<BaseURL>${PREFIX}~ad/0.0/0/</BaseURL>`, `<BaseURL>${PREFIX}~ad/0.0/0/</BaseURL>`])
    expect(adPeriod.match(/<Role [^>]*value="main"/g)).toHaveLength(2)
    expect(served!.listing.patterns.some((pattern) => pattern.test("~ad/0.0/0/segment-2-3.m4s"))).toBe(true)
    expect([...served!.listing.paths.values()]).toContain("~ad/0.0/0/init-2.m4s")
  })

  it("lists an ad or return Period only once each of its tracks has a segment available, the last Period listed staying open until then", () => {
    const [, served] = stitchedLoads([{ at: 4, duration: 10 }], [[T0, fixture("livesim-number.mpd")], [T0 + 5000, fixture("livesim-number.mpd")]]).loads
    expect(spans(served!.periods)).toEqual([["P0", 0], ["cb-0.0", 1789423560]])
    expect(served!.text).toMatch(/<Period id="cb-0\.0" start="PT1789423560S">/)
    expect(served!.text).not.toMatch(/<Period id="P0"[^>]*duration=/)
    const ad = periodOf(served!.periods, "cb-0.0")
    expect(templateOf(ad, "video").timeline).toEqual([{ t: 0, d: 180000, r: 0 }])
    expect(starts(templateOf(ad, "audio")).end / 48000).toBeLessThanOrEqual(2.3)
  })

  it("$Time$ SegmentTimeline: upstream's Period ends at the break, and the return's first S and @presentationTimeOffset are upstream's sample time there", () => {
    const text = fixture("livesim-timeline.mpd")
    const edge = videoEdgeOf(text) / 90000
    const { loads } = stitchedLoads([{ at: 0, duration: 10 }], [[edge * 1000 + 300, text], [edge * 1000 + 12_300, published(text, `<S d="180000" r="5"></S>`, `<S d="96256" r="6"></S>`)]])
    expect(spans(loads[0]!.periods)).toEqual([["P0", 0]])
    const { periods } = loads[1]!
    expect(spans(periods)).toEqual([["P0", 0], ["cb-0.0", edge], ["P0-cb-0.0", edge + 10]])
    expect(timelineEnd(templateOf(periodOf(periods, "P0"), "video"))).toBe(edge * 90000)
    const video = templateOf(periodOf(periods, "P0-cb-0.0"), "video")
    expect(video.presentationTimeOffset).toBe((edge + 10) * 90000)
    expect(video.timeline![0]!.t).toBe((edge + 10) * 90000)
    const audio = templateOf(periodOf(periods, "P0-cb-0.0"), "audio")
    const first = audio.timeline![0]!
    expect(audio.presentationTimeOffset).toBe(Math.round((edge + 10) * 48000))
    expect(first.t! <= audio.presentationTimeOffset && audio.presentationTimeOffset < first.t! + first.d).toBe(true)
  })

  it("$Number$ SegmentTimeline: the return's @startNumber names the first segment it keeps", () => {
    const text = fixture("generated-live.mpd")
    const availabilityStart = Date.parse("2024-01-01T00:00:00.000Z")
    const edge = videoEdgeOf(text) / 90000
    const { loads } = stitchedLoads([{ at: 0, duration: 10 }], [[availabilityStart + edge * 1000 + 300, text], [availabilityStart + edge * 1000 + 12_300, published(text, `<S d="180000" r="5"/>`, `<S d="95232" r="6"/>`)]])
    expect(spans(loads[0]!.periods)).toEqual([["0", 0]])
    expect(loads[0]!.text).toContain(`<Period id="0" start="PT0S">`)
    const { periods } = loads[1]!
    expect(spans(periods), "upstream's piece ended before the 10 s time-shift buffer").toEqual([["cb-0.0", edge], ["0-cb-0.0", edge + 10]])
    expect(templateOf(periodOf(periods, "0-cb-0.0"), "video")).toMatchObject({ startNumber: 42678385 + 10, presentationTimeOffset: (edge + 10) * 90000 })
    expect(templateOf(periodOf(periods, "0-cb-0.0"), "video").timeline![0]!.t).toBe((edge + 10) * 90000)
  })

  it("keeps each Period's id and start across reloads, and removes ad and live pieces that left the time-shift buffer", () => {
    const text = fixture("livesim-number.mpd")
    const { loads, state } = stitchedLoads([{ at: 4, duration: 10, every: 30 }], Array.from({ length: 120 }, (_, index) => [T0 + index * 2000, text] as const))
    const starts = new Map<string | null, number | null>()
    loads.forEach(({ periods }, index) => {
      const oldest = (T0 + index * 2000) / 1000 - 60
      periods.forEach((period, at) => {
        expect(starts.get(period.id) ?? period.start, `load ${index}: ${period.id}`).toBe(period.start)
        starts.set(period.id, period.start)
        expect(periods[at + 1]?.start ?? Infinity, `load ${index}: ${period.id} ended before the time-shift buffer`).toBeGreaterThan(oldest)
      })
      for (const each of state.breaks) {
        const at = periods.findIndex(({ id }) => id === `cb-${each.id}`)
        if (at !== -1 && at + 1 < periods.length) expect(periods[at + 1]!.start).toBe(each.back)
      }
    })
    expect(state.breaks.map(({ id }) => id), "the newest break behind the buffer is kept: it names the live Period after it").toEqual(["0.5", "0.6", "0.7", "0.8"])
    const last = loads.at(-1)!.periods.map(({ id }) => id)
    expect(last).not.toContain("P0")
    expect(last).not.toContain("cb-0.0")
    expect(last.at(-1)).toMatch(/^P0-cb-0\.\d$/)
  })

  it("an upstream Period added inside an announced break takes over the return, at the same start", () => {
    const after = fixture("livesim-periods-after.mpd")
    const { loads } = stitchedLoads([{ at: 0, duration: 10 }], [[1789423978_500, fixture("livesim-periods-before.mpd")], [1789423981_500, after], [1789423990_500, after]])
    expect(spans(loads[0]!.periods)).toEqual([["P29823731", 1789423860], ["P29823732", 1789423920]])
    expect(loads[0]!.text).toMatch(/<Period id="P29823732" start="PT497062H12M">/)
    expect(spans(loads[1]!.periods)).toEqual([["P29823732", 1789423920], ["cb-0.0", 1789423978]])
    expect(spans(loads[2]!.periods)).toEqual([["P29823732", 1789423920], ["cb-0.0", 1789423978], ["P29823733-cb-0.0", 1789423988]])
    const upstream = /<Period id="P29823733"[\s\S]*?startNumber="(\d+)" presentationTimeOffset="(\d+)"/.exec(after)!
    expect(templateOf(periodOf(loads[2]!.periods, "P29823733-cb-0.0"), "video")).toMatchObject({
      startNumber: Number(upstream[1]) + 4,
      presentationTimeOffset: Number(upstream[2]) + 8
    })
  })

  it("keeps each upstream Event in the piece its start falls in, its presentationTime shifted with that piece", () => {
    const text = fixture("usp-scte35.mpd")
    const edge = videoEdgeOf(text) / 600
    const at = (served: string, id: string) => new RegExp(`<Period\\s+id="${id.replace(".", "\\.")}"[\\s\\S]*?</Period>`).exec(served)![0]
    const later = (mpd: string) => published(mpd, `<S d="1152" r="7" />`, `<S d="92160" r="7" />`)
    const future = text.replace(/presentationTime="\d+"/, `presentationTime="${(edge + 20) * 1000}"`)
    const { loads: [, ahead] } = stitchedLoads([{ at: 0, duration: 10 }], [[edge * 1000 + 300, future], [edge * 1000 + 15_500, later(future)]])
    expect(spans(ahead!.periods).map(([id]) => id)).toEqual(["1", "cb-0.0", "1-cb-0.0"])
    expect(at(ahead!.text, "1")).not.toMatch(/<Event\s/)
    expect(at(ahead!.text, "1-cb-0.0")).toContain(`presentationTime="8480"`)
    const { loads: [, past] } = stitchedLoads([{ at: 0, duration: 10 }], [[edge * 1000 + 300, text], [edge * 1000 + 15_500, later(text)]])
    expect(at(past!.text, "1")).toMatch(/<Event\s/)
    expect(at(past!.text, "1-cb-0.0")).not.toMatch(/<Event\s/)
  })

  it("reads an EventStream @timescale of 0 as the default, as the cue reader does, so its Event is kept rather than placed at infinity", () => {
    const text = fixture("usp-scte35.mpd")
    const edge = videoEdgeOf(text) / 600
    const at = (served: string, id: string) => new RegExp(`<Period\\s+id="${id.replace(".", "\\.")}"[\\s\\S]*?</Period>`).exec(served)![0]
    const later = (mpd: string) => published(mpd, `<S d="1152" r="7" />`, `<S d="92160" r="7" />`)
    const unscaled = text.replace(`timescale="1000">`, `timescale="0">`).replace(/presentationTime="\d+"/, `presentationTime="${Math.ceil(edge + 20)}"`)
    const { loads: [, ahead] } = stitchedLoads([{ at: 0, duration: 10 }], [[edge * 1000 + 300, unscaled], [edge * 1000 + 15_500, later(unscaled)]])
    expect(at(ahead!.text, "1")).not.toMatch(/<Event\s/)
    expect(at(ahead!.text, "1-cb-0.0")).toMatch(/<Event\s/)
  })

  it("signal daterange marks the ad Period with an EventStream spanning the break", () => {
    const { loads: [, served] } = stitchedLoads([{ at: 4, duration: 10, signal: "daterange" }], [[T0, fixture("livesim-number.mpd")], [T0 + 15_000, fixture("livesim-number.mpd")]])
    expect(served!.text).toContain(`<Period id="cb-0.0" start="PT1789423560S"><EventStream schemeIdUri="urn:com:beeframe:ad" timescale="1000"><Event presentationTime="0" duration="10000" id="0">cb-0.0</Event></EventStream>`)
  })

  it("SCTE 214-1 7.7.2.1: signal scte35 gives the ad Period one xml+bin Event whose Binary is the OUT section at the splice's sample time", () => {
    const loads = (faults: ReadonlyArray<Json>) =>
      stitchedLoads([{ at: 4, duration: 10, signal: "scte35" }], [[T0, fixture("livesim-number.mpd")], [T0 + 15_000, fixture("livesim-number.mpd")]], faults).loads[1]!
    const served = loads([])
    const out = base64Of(encodeCue({ command: "splice_insert", id: 0, out: true, pts: ticks(1789423560), duration: 900_000 }, {}))
    expect(served.text).toContain(
      `<Period id="cb-0.0" start="PT1789423560S"><EventStream schemeIdUri="urn:scte:scte35:2014:xml+bin" timescale="90000" presentationTimeOffset="161048120400000"><Event presentationTime="161048120400000" duration="900000" id="0"><Signal xmlns="http://www.scte.org/schemas/35/2016"><Binary>${out}</Binary></Signal></Event></EventStream>`
    )
    expect(served.signalled).toBe(true)
    const binary = /<Binary>([^<]+)<\/Binary>/.exec(loads([{ kind: "scte35-bad-crc" }]).text)![1]!
    expect(decodeCue(Uint8Array.from(Buffer.from(binary, "base64")))).toMatchObject({ id: 0, out: true, crcValid: false })
  })


  it("sequence-shift moves upstream's @startNumber in every live piece and never the ad's", () => {
    const text = fixture("livesim-number.mpd")
    const { loads: [, served] } = stitchedLoads([{ at: 4, duration: 10 }], [[T0, text], [T0 + 15_000, text]], [{ kind: "sequence-shift", segment: 1, by: 5 }])
    expect(served!.faults).toMatchObject([{ kind: "sequence-shift" }])
    expect(served!.text.match(/startNumber="\d+"/g)).toEqual(["0", "5", "1", "1", "1", "894711785", "894711790"].map((n) => `startNumber="${n}"`))
  })

  describe("faults on a stitched $Time$ SegmentTimeline", () => {
    const text = fixture("livesim-timeline.mpd")
    const edge = videoEdgeOf(text) / 90000
    const count = Number(/<S t="\d+" d="180000" r="(\d+)"/.exec(text)![1]) + 1
    const times = [[edge * 1000 + 300, text], [edge * 1000 + 12_300, published(text, `<S d="180000" r="5"></S>`, `<S d="96256" r="6"></S>`)]] as const
    const returned = (faults: ReadonlyArray<Json>) => {
      const { loads, state } = stitchedLoads([{ at: 0, duration: 10 }], times, faults)
      return { served: loads[1]!, video: () => templateOf(periodOf(loads[1]!.periods, "P0-cb-0.0"), "video"), state }
    }

    it("the SCTE-35 Event's time is the sample time of the first segment the break replaces, off the millisecond grid too", () => {
      const shifted = text.replace(`t="161048113740000"`, `t="161048113740007"`)
      const at = videoEdgeOf(shifted) / 90000
      const { loads } = stitchedLoads([{ at: 0, duration: 10, signal: "scte35" }], [[at * 1000 + 300, shifted], [at * 1000 + 12_300, published(shifted, `<S d="180000" r="5"></S>`, `<S d="96256" r="6"></S>`)]])
      const time = Number(/<Event presentationTime="(\d+)"/.exec(loads[1]!.text)![1])
      expect((time - 161048113740007) % 180_000, "on an upstream S boundary").toBe(0)
      expect(time).toBeGreaterThan(161048113740007)
    })

    it("numbers the ad's segments after upstream's and the return after them, and marks the break with both", () => {
      expect(returned([]).state.breaks[0]!.markers.video).toEqual({ from: count + 1, to: count + 6 })
    })

    it("a break announced ahead numbers the upstream segments listed before it first, and its ad segments only once due", () => {
      const { run, state } = stitchedLoads([{ at: 4, duration: 6 }], times)
      expect(state.breaks[0]).toMatchObject({ out: edge + 4, back: edge + 10 })
      expect(state.breaks[0]!.markers.video).toEqual({ from: count + 3, to: count + 6 })
      expect(run.segments.video.get(count + 1)).toEqual([expect.stringMatching(new RegExp(`/V300/${edge * 90000}\\.m4s$`))])
    })

    it("extinf misstates the return's first S@d; drop-segment leaves a hole there", () => {
      expect(returned([{ kind: "extinf", segment: count + 6, factor: 1.5 }]).video().timeline).toEqual([{ t: (edge + 10) * 90000, d: 270000, r: 0 }])
      const dropped = returned([{ kind: "drop-segment", segment: count + 6 }])
      expect(dropped.served.faults).toMatchObject([{ kind: "drop-segment" }])
      expect(dropped.served.text).not.toMatch(/<SegmentTimeline>\s*<\/SegmentTimeline>|<SegmentTimeline\/>/)
      expect(spans(dropped.served.periods).map(([id]) => id)).toEqual(["P0", "cb-0.0"])
    })

    it("endlist-early before the break ends the MPD without its ad Period or return", () => {
      const { loads } = stitchedLoads([{ at: 4, duration: 6 }], times)
      expect(spans(loads[1]!.periods).map(([id]) => id)).toEqual(["P0", "cb-0.0", "P0-cb-0.0"])
      const { loads: [, ended] } = stitchedLoads([{ at: 4, duration: 6 }], times, [{ kind: "endlist-early", segment: count + 2 }])
      expect(spans(ended!.periods)).toEqual([["P0", 0]])
      expect(ended!.text).toContain(`mediaPresentationDuration="PT${edge + 4}S"`)
    })
  })
})

/** livesim2's rule: an S is listed while its end is at or after the origin's now - timeShiftBufferDepth. */
const livesimTimeline = (originNow: number) => {
  const from = originNow - 60
  const videoS: Array<string> = []
  for (let t = Math.ceil(from / 2) * 2 - 2; t + 2 <= originNow; t += 2) if (t + 2 >= from) videoS.push(videoS.length === 0 ? `<S t="${t * 90000}" d="180000"/>` : `<S d="180000"/>`)
  const pattern = [95232, 96256, 96256, 96256]
  const audio: Array<string> = []
  let t = (Math.floor(from / 8) - 1) * 384000
  for (let i = 0; (t + pattern[i % 4]!) / 48000 <= originNow; t += pattern[i++ % 4]!) {
    if ((t + pattern[i % 4]!) / 48000 >= from) audio.push(audio.length === 0 ? `<S t="${t}" d="${pattern[i % 4]}"/>` : `<S d="${pattern[i % 4]}"/>`)
  }
  return `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:xlink="http://www.w3.org/1999/xlink" type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT2S" timeShiftBufferDepth="PT1M" maxSegmentDuration="PT2S"><Period id="P0" start="PT0S">
<AdaptationSet contentType="audio" mimeType="audio/mp4"><SegmentTemplate media="$RepresentationID$/$Time$.m4s" initialization="$RepresentationID$/init.mp4" timescale="48000"><SegmentTimeline>${audio.join("")}</SegmentTimeline></SegmentTemplate><Representation id="A48" bandwidth="1" codecs="mp4a.40.2"/></AdaptationSet>
${video(`<SegmentTemplate media="$RepresentationID$/$Time$.m4s" initialization="$RepresentationID$/init.mp4" timescale="90000"><SegmentTimeline>${videoS.join("")}</SegmentTimeline></SegmentTemplate><Representation id="V300" bandwidth="1" codecs="avc1.64001e"/>`)}</Period></MPD>`
}

describe("DASH ad stitching around a pending break", () => {
  const T0 = Date.parse("2026-09-14T22:05:57.300Z")
  const lastPeriodTag = (text: string) => text.match(/<Period\b[^>]*>/g)!.at(-1)!

  it("never serves a last Period with @duration in a dynamic MPD, so dash.js never ends the stream before the ad Period is listed", () => {
    const text = fixture("livesim-number.mpd")
    const { loads } = stitchedLoads([{ at: 4, duration: 10 }], [[T0, text], [T0 + 5000, text], [T0 + 12_000, text], [T0 + 15_000, text]])
    expect(loads.map(({ periods }) => periods.length)).toEqual([1, 2, 2, 3])
    for (const { text: served } of loads) expect(lastPeriodTag(served)).not.toMatch(/duration=/)
  }, 30_000)

  it("no ad segment ends after the return on any track, so dash.js can finish buffering the ad Period before the return is listed", () => {
    const text = fixture("livesim-number.mpd")
    const { loads: [, served] } = stitchedLoads([{ at: 4, duration: 10 }], [[T0, text], [T0 + 15_000, text]])
    const ad = periodOf(served!.periods, "cb-0.0")
    const back = periodOf(served!.periods, "P0-cb-0.0").start! - ad.start!
    for (const type of ["video", "audio"] as const) {
      const template = templateOf(ad, type)
      expect(starts(template).end / template.timescale, type).toBeLessThanOrEqual(back + 1e-6)
    }
  })

  it("copies no namespace declaration into the Periods it splices, since the served root declares them", () => {
    const text = fixture("livesim-number.mpd")
    const { loads: [, served] } = stitchedLoads([{ at: 4, duration: 10 }], [[T0, text], [T0 + 15_000, text]])
    const declared = [...served!.text.matchAll(/<Period\b[^>]*>[\s\S]*?<\/Period>/g)].map(([period]) => [/id="([^"]*)"/.exec(period)![1], (period.match(/\sxmlns(:\w+)?="/g) ?? []).length])
    expect(declared).toEqual([["P0", 0], ["cb-0.0", 0], ["P0-cb-0.0", 0]])
  })

  it("a piece with no segment left in the window hides no later Period, with the origin's clock 1 s ahead", () => {
    const times = Array.from({ length: 100 }, (_, index) => [T0 + index * 1000, livesimTimeline((T0 + index * 1000 + 1000) / 1000)] as const)
    const { loads } = stitchedLoads([{ at: 5, duration: 10, every: 25 }], times)
    loads.forEach(({ periods }, index) => {
      if (index === 0) return
      const oldest = times[index]![0] / 1000 - 60
      const ids = new Set(periods.map(({ id }) => id))
      const before = loads[index - 1]!.periods
      before.forEach(({ id }, at) => {
        if ((before[at + 1]?.start ?? Infinity) > oldest + 2) expect(ids.has(id), `load ${index}: ${id}`).toBe(true)
      })
    })
  })

  it("parses the whole upstream MPD once per refresh, however many breaks the window holds", () => {
    const text = fixture("livesim-number.mpd")
    let run = emptyRunSegments()
    let stitching = { flaws: cueFlawsOf([]), state: emptyDashStitch(1), clock: emptyStitchClock(), stitches: stitchesOf([{ at: 3, duration: 2, every: 3 }]), clips: [[{ codec: "avc1" as const, asset: CLIP }]], baseOf: (id: string, stream: number) => `${PREFIX}${dashAdPathOf(id, stream)}`, listedMax: LISTED_MAX, lookahead: LOOKAHEAD_SEGMENTS, ends: undefined, inband: false }
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString")
    const counts: Array<number> = []
    let held: Held = NOTHING_HELD
    for (let index = 0; index < 60; index++) {
      parse.mockClear()
      const result = valueOf(faultMpd({ text, faults: [], run, held, now: T0 + index * 2000, from: FROM, prefix: PREFIX, local, key: "mpd", listing: { paths: new Map(), patterns: [] }, stitching, ...BOUNDS }))
      held = result.held
      run = result.segments
      if (result.stitch !== null) stitching = { ...stitching, state: result.stitch.state, clock: { ...stitching.clock, origin: result.stitch.origin } }
      counts.push(parse.mock.calls.filter(([source]) => source.length >= text.length).length)
    }
    parse.mockRestore()
    expect(stitching.state.breaks.length).toBeGreaterThan(10)
    expect(Math.max(...counts)).toBe(1)
  })

  it("an ad AdaptationSet per upstream audio set, each with its @lang and Role, all using the clip's audio", () => {
    const text = fixture("livesim-number.mpd")
    const english = /<AdaptationSet lang="en"[\s\S]*?<\/AdaptationSet>/.exec(text)![0]
    const dubbed = english.replace(`lang="en"`, `lang="es"`).replace(`value="main"`, `value="dub"`).replaceAll("A48", "A48es")
    const two = text.replace(english, `${english}\n${dubbed}`)
    const { loads: [, served] } = stitchedLoads([{ at: 4, duration: 10 }], [[T0, two], [T0 + 15_000, two]])
    const ad = /<Period id="cb-0\.0"[\s\S]*?<\/Period>/.exec(served!.text)![0]
    const audio = [...ad.matchAll(/<AdaptationSet[^>]*contentType="audio"[\s\S]*?<\/AdaptationSet>/g)].map(([set]) => [/lang="(\w+)"/.exec(set)?.[1], /<Role [^>]*value="(\w+)"/.exec(set)?.[1], /<BaseURL>([^<]*)</.exec(set)?.[1]])
    expect(audio).toEqual([["en", "main", `${PREFIX}~ad/0.0/0/`], ["es", "dub", `${PREFIX}~ad/0.0/0/`]])
    expect(new Set([...ad.matchAll(/<AdaptationSet[^>]*\bid="([^"]*)"/g)].map(([, id]) => id)).size).toBe(3)
  })

  it("endlist-early inside a break ends every Period and every track's timeline at the ended segment", () => {
    const text = fixture("livesim-timeline.mpd")
    const edge = videoEdgeOf(text) / 90000
    const count = Number(/<S t="\d+" d="180000" r="(\d+)"/.exec(text)![1]) + 1
    const { loads: [, ended] } = stitchedLoads([{ at: 0, duration: 10 }], [[edge * 1000 + 300, text], [edge * 1000 + 12_300, published(text, `<S d="180000" r="5"></S>`, `<S d="96256" r="6"></S>`)]], [{ kind: "endlist-early", segment: count + 2 }])
    const end = Number(/mediaPresentationDuration="PT([\d.]+)S"/.exec(ended!.text)![1])
    expect(end).toBe(edge + 4)
    for (const period of ended!.periods) {
      expect(lastPeriodTag(ended!.text)).not.toMatch(/duration=/)
      for (const set of period.adaptationSets) {
        const template = set.representations[0]!.segmentTemplate ?? set.segmentTemplate!
        const seconds = starts(template).starts.map((t) => period.start! + (t - (template.presentationTimeOffset ?? DASH_PRESENTATION_TIME_OFFSET_DEFAULT)) / template.timescale)
        expect(seconds.every((start) => start < end - 1e-6), `${period.id} ${set.contentType}`).toBe(true)
      }
    }
  })

  it("serves a shorter @minimumUpdatePeriod while stitching, so a player learns of the ad Period within a segment", () => {
    const text = fixture("livesim-number.mpd").replace(`minimumUpdatePeriod="PT2S"`, `minimumUpdatePeriod="PT30S"`)
    const { loads: [served] } = stitchedLoads([{ at: 4, duration: 10 }], [[T0, text]])
    expect(served!.text).toContain(`minimumUpdatePeriod="PT2S"`)
    expect(faultMpdOnce(text)).toContain(`minimumUpdatePeriod="PT30S"`)
  })

  it("a return already listed keeps its id when upstream later adds a Period starting inside the break", () => {
    const text = fixture("livesim-number.mpd")
    const p0 = /<Period id="P0"[\s\S]*?<\/Period>/.exec(text)![0]
    const p1 = p0.replace(`id="P0" start="PT0S"`, `id="P1" start="PT1789423566S"`).replaceAll(`startNumber="0"`, `startNumber="894711783" presentationTimeOffset="1789423566"`)
    const added = text.replace(p0, `${p0}\n${p1}`)
    const { loads } = stitchedLoads([{ at: 4, duration: 10 }], [[T0, text], [T0 + 15_000, text], [T0 + 17_000, added]])
    expect(spans(loads[1]!.periods)).toEqual([["P0", 0], ["cb-0.0", 1789423560], ["P0-cb-0.0", 1789423570]])
    expect(spans(loads[2]!.periods)).toEqual([["P0", 0], ["cb-0.0", 1789423560], ["P0-cb-0.0", 1789423570]])
    expect(templateOf(periodOf(loads[2]!.periods, "P0-cb-0.0"), "video")).toMatchObject({ startNumber: 894711785, presentationTimeOffset: 1789423570 })
  })
})
