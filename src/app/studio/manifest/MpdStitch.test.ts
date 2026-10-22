import { type Json } from "beeframe/base/Json"
import { DOMParser, Element } from "@xmldom/xmldom"
import { decodeOrThrow, array } from "beeframe/schema/Schema"
import { describe, expect, it } from "vitest"
import { valueOf } from "beeframe/gen/Testing"
import { parseMpd } from "mediabunny"
import { readFileSync } from "node:fs"
import { Stitch } from "beeframe/spec/media/Spec"
import type { AdAsset } from "./Clips.ts"
import { BREAKS_IN_BUFFER } from "beeframe/breaks/Domain"
import { emptyStitchClock } from "./StitchClock.ts"
import { DASH_REPEAT_DEFAULT, mpdRootOf } from "beeframe/breaks/Mpd"
import { LISTED_MAX, mpdStitchRefusals, serialize } from "./MpdWalk.ts"
import { emptyDashStitch, LOOKAHEAD_SEGMENTS, type MpdStitching, stitchMpd } from "./MpdStitch.ts"
import { dashAdOf, dashAdPathOf } from "./Paths.ts"
import { cueFlawsOf } from "./Scte35.ts"

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
const CLIP: AdAsset = { manifest: () => fixture("clip.mpd"), textAt: () => "", idOf: () => "", initOf: () => null }
const stitchesOf = (input: Json) => decodeOrThrow(array(Stitch), input)
const stitched = (text: string, stitching: MpdStitching, now: number) => {
  const root = mpdRootOf(text)
  if (!root.ok) return root
  const done = stitchMpd(root.value, stitching, now)
  return done.ok ? { ok: true as const, value: { ...done.value, root: root.value, text: serialize(root.value) } } : done
}

/** The end of the last explicit S of the video AdaptationSet, in its timescale. */
const videoEdgeOf = (text: string) => {
  let end = 0
  for (const [, t, d, r] of /contentType="video"[\s\S]*?<\/SegmentTimeline>/.exec(text)![0].matchAll(/<S (?:t="(\d+)" )?d="(\d+)"(?: r="(\d+)")?/g)) end = (t === undefined ? end : Number(t)) + Number(d) * (Number(r ?? DASH_REPEAT_DEFAULT) + 1)
  return end
}

describe("a break's ad path", () => {
  it("reads back the break, clip stream and file it was written for", () => {
    expect(dashAdOf(`${dashAdPathOf("2.3", 1)}segment-1-4.m4s`)).toEqual({ breakId: "2.3", stream: 1, file: "segment-1-4.m4s" })
    expect(dashAdOf("~ad/2.3/ab12cd34ef/segment-1-4.m4s")).toBeNull()
  })
})

describe("pinning a break", () => {
  it("a break whose return would have no segment by the end of a live stream is not started", () => {
    const text = fixture("generated-live.mpd")
    const edge = videoEdgeOf(text) / 90000
    const now = Date.parse("2024-01-01T00:00:00.000Z") + edge * 1000 + 300
    const pinned = (ends: number) =>
      valueOf(stitched(text, { flaws: cueFlawsOf([]), state: emptyDashStitch(1), clock: emptyStitchClock(), stitches: stitchesOf([{ at: 0, duration: 4 }]), clips: [], baseOf: () => "", ends, inband: false, listedMax: LISTED_MAX, lookahead: LOOKAHEAD_SEGMENTS }, now)).state.breaks
    expect(pinned(edge + 6)).toMatchObject([{ id: "0.0", out: edge, back: edge + 4 }])
    expect(pinned(edge + 5)).toEqual([])
  })
})

describe("in-band events", () => {
  it("each video AdaptationSet declares the SCTE-35 emsg scheme once, ahead of its SegmentTemplate and Representations", () => {
    const inband: MpdStitching = { flaws: cueFlawsOf([]), state: emptyDashStitch(0), clock: emptyStitchClock(), stitches: [], clips: [], baseOf: () => "", ends: undefined, inband: true, listedMax: LISTED_MAX, lookahead: LOOKAHEAD_SEGMENTS }
    const once = valueOf(stitched(fixture("generated-live.mpd"), inband, 0))
    const { root } = valueOf(stitched(once.text, inband, 0))
    const sets = [...root.getElementsByTagName("AdaptationSet")]
    const childrenOf = (set: (typeof sets)[number]) => [...set.childNodes].flatMap((node) => (node instanceof Element ? [node.localName] : []))
    const video = sets.find((set) => set.getAttribute("contentType") === "video")!
    expect(childrenOf(video).filter((name) => name === "InbandEventStream")).toHaveLength(1)
    expect(childrenOf(video).indexOf("InbandEventStream")).toBeLessThan(childrenOf(video).indexOf("Representation"))
    expect(video.getElementsByTagName("InbandEventStream")[0]!.getAttribute("schemeIdUri")).toBe("urn:scte:scte35:2013:bin")
    expect(childrenOf(sets.find((set) => set.getAttribute("contentType") === "audio")!)).not.toContain("InbandEventStream")
  })
})

/** A service splices ads into its own MPD with none of core's run state; the fixture's availabilityStartTime is the epoch, so "now" is the window's own edge. */
describe("stitching an MPD without the fault path", () => {
  const text = fixture("usp-scte35.mpd")
  const edge = videoEdgeOf(text) / 600
  const stitches = stitchesOf([{ at: 0, duration: 4 }])
  const stitching = {
    flaws: cueFlawsOf([]),
    state: emptyDashStitch(stitches.length),
    clock: emptyStitchClock(),
    stitches,
    clips: stitches.map(() => [{ codec: "avc1" as const, asset: CLIP }]),
    baseOf: (id: string, stream: number) => `https://ads.example/${id}/${stream}/`,
    listedMax: LISTED_MAX, lookahead: LOOKAHEAD_SEGMENTS, ends: undefined, inband: false
  }
  const refreshed = () => {
    const first = valueOf(stitched(text, stitching, edge * 1000 + 300))
    return valueOf(stitched(text, { ...stitching, state: first.state, clock: { ...stitching.clock, origin: first.origin } }, edge * 1000 + 12_300))
  }

  it("fails on a dynamic MPD with no availabilityStartTime, which has no live edge to pin a break at", () => {
    const undated = text.replace(/ availabilityStartTime="[^"]*"/, "")
    expect(undated).not.toBe(text)
    const undatedStitch = stitched(undated, stitching, edge * 1000 + 300)
    expect(undatedStitch.ok ? "stitched" : undatedStitch.error).toContain("no @availabilityStartTime")
  })

  it("splices the ad Period with no run state, no hold key and no link rewriting", () => {
    expect(parseMpd(refreshed().text, { domParser: DOMParser }).periods.length, "nothing was spliced, so the ad Period never appeared").toBeGreaterThan(1)
  })

  it("names what the ad asset and the upstream named, leaving a service's own urls alone", () => {
    const served = refreshed().text
    expect(served, "a run prefix was written into an MPD nobody requested to rebase").not.toContain("/play/run_")
    expect(served, "the ad Period did not use the base it was given").toContain("https://ads.example/")
  })

  it("pins a break at another's return, back to back, and splits the Period around both", () => {
    const pod = stitchesOf([{ at: 0, duration: 4 }, { at: 4, duration: 4 }])
    const both = { ...stitching, stitches: pod, state: emptyDashStitch(2), clips: pod.map(() => [{ codec: "avc1" as const, asset: CLIP }]) }
    const first = valueOf(stitched(text, both, edge * 1000 + 300))
    const { state, text: served } = valueOf(stitched(text, { ...both, state: first.state, clock: { ...both.clock, origin: first.origin } }, edge * 1000 + 12_300))
    expect(state.breaks.map(({ id }) => id)).toEqual(["0.0", "1.0"])
    expect(state.breaks[1]!.out).toBe(state.breaks[0]!.back)
    expect([...served.matchAll(/<Period\b[^>]*\bid="(cb-[^"]+)"/g)].map(([, id]) => id)).toEqual(["cb-0.0", "cb-1.0"])
  })

  it("carries a break's identity across refreshes, which is what the state is for", () => {
    const first = valueOf(stitched(text, stitching, edge * 1000 + 300))
    const second = valueOf(stitched(text, { ...stitching, state: first.state, clock: { ...stitching.clock, origin: first.origin } }, edge * 1000 + 12_300))
    expect(first.state.breaks.length, "the first refresh pinned nothing to carry").toBeGreaterThan(0)
    expect(second.state.breaks.map((each) => each.id)).toEqual(first.state.breaks.map((each) => each.id))
  })

  it("refuses an MPD that does not parse, rather than returning something", () => {
    expect(stitched("not an mpd at all", stitching, 0).ok).toBe(false)
  })
})

/** ISO/IEC 23009-1 5.8.4.1: an AdaptationSet with no ContentProtection is unprotected, so the ad Period plays clear between protected content. */
describe("stitching a protected MPD", () => {
  const KID = "10000000-1000-1000-1000-100000000000"
  const PSSH = "AAAAQHBzc2gBAAAAEHfv7MCyTQKs4zweUuL7SwAAAAEQAAAAEAAQABAAEAAAAAAAAAAAAAAAAA=="
  const protections = {
    video: [
      `<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="${KID}"/>`,
      `<ContentProtection schemeIdUri="urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e" value="ClearKey1.0"><cenc:pssh>${PSSH}</cenc:pssh></ContentProtection>`,
      `<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" value="Widevine"><cenc:pssh>${PSSH}</cenc:pssh></ContentProtection>`
    ],
    audio: [
      `<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" default_KID="${KID}"/>`,
      `<ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95" value="PlayReady"><cenc:pssh>${PSSH}</cenc:pssh></ContentProtection>`
    ]
  }
  const text = fixture("clip.mpd")
    .replace(`<MPD `, `<MPD xmlns:cenc="urn:mpeg:cenc:2013" `)
    .replace(`contentType="audio" startWithSAP="1" segmentAlignment="true">`, `$&${protections.audio.join("")}`)
    .replace(`contentType="video" maxWidth="1280" maxHeight="720" segmentAlignment="true">`, `$&${protections.video.join("")}`)
  const stitches = stitchesOf([{ at: 10, duration: 4 }])
  const stitching = {
    flaws: cueFlawsOf([]),
    state: emptyDashStitch(stitches.length),
    clock: emptyStitchClock(),
    stitches,
    clips: stitches.map(() => [{ codec: "avc1" as const, asset: CLIP }]),
    baseOf: (id: string, stream: number) => `https://ads.example/${id}/${stream}/`,
    listedMax: LISTED_MAX,
    lookahead: LOOKAHEAD_SEGMENTS,
    ends: undefined,
    inband: false
  }
  const served = valueOf(stitched(text, stitching, 0)).text
  const periods = [...served.matchAll(/<Period\b[^>]*\bid="([^"]+)"[\s\S]*?<\/Period>/g)].map(([xml, id]) => ({ id: id!, xml }))
  const protectionsOf = (xml: string, track: string) =>
    new RegExp(`<AdaptationSet\\b[^>]*contentType="${track}"[\\s\\S]*?</AdaptationSet>`).exec(xml)![0].match(/<ContentProtection\b[\s\S]*?(?:\/>|<\/ContentProtection>)/g)

  it("is not refused for its ContentProtection", () => {
    expect(mpdStitchRefusals(text, stitches, BREAKS_IN_BUFFER)).toEqual([])
  })

  it("splits the protected content around a clear ad Period", () => {
    expect(periods.map(({ id }) => id)).toEqual(["0", "cb-0.0", "0-cb-0.0"])
    expect(periods[1]!.xml).not.toContain("ContentProtection")
    expect(periods[1]!.xml).not.toContain("pssh")
  })

  it("keeps each content AdaptationSet's ContentProtection as the upstream wrote it: both @default_KID forms, each pssh and system id", () => {
    for (const { id, xml } of periods.filter(({ id }) => id !== "cb-0.0")) {
      expect(protectionsOf(xml, "video"), id).toEqual(protections.video)
      expect(protectionsOf(xml, "audio"), id).toEqual(protections.audio)
    }
    expect(served.match(/<ContentProtection\b/g)).toHaveLength(2 * (protections.video.length + protections.audio.length))
  })
})
