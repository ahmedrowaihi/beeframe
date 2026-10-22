import { assert, describe, expect, it } from "vitest"
import { uriLines } from "./fixtures/Served.ts"
import type { ServedAd } from "beeframe/breaks/HlsSplice"
import type { BreakPlan } from "beeframe/breaks/Plan"
import { BREAKS_IN_BUFFER } from "beeframe/breaks/Domain"
import { base64Of } from "beeframe/base/Bytes"
import { encodeCue, SCTE35_SCHEMES, ticks } from "beeframe/scte35"
import { announced, cueAvailsOf, deliverableInto, type PlannedBreak, servableOf, spliced, subtitlesBeside } from "./Breaks.ts"

const EPOCH = Date.parse("2026-09-14T19:15:42.720Z")

const window = () => {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-MEDIA-SEQUENCE:100", "#EXT-X-TARGETDURATION:3", `#EXT-X-MAP:URI="/out/v/init.m4s"`]
  for (let msn = 100; msn < 108; msn++) {
    if (msn % 5 === 0) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(EPOCH + msn * 1920).toISOString()}`)
    lines.push("#EXTINF:1.92, no desc", `/out/v/${msn}.m4s`)
  }
  return `${lines.join("\n")}\n`
}

const planOf = (over: Partial<BreakPlan> = {}): BreakPlan => ({
  at: 4,
  every: null,
  duration: 6,
  delivery: "interstitial",
  signal: "none",
  scte35: { command: "time_signal", hls: [] },
  ...over
})

const AD: ServedAd = {
  map: "https://ads.example/one/init.mp4",
  segments: Array.from({ length: 5 }, (_, index) => ({ uri: `https://ads.example/one/${index}.m4s`, seconds: 1.92 })),
  codecs: null,
  timeline: null
}

const announce: PlannedBreak = { asset: "https://ads.example/one/index.m3u8", plan: planOf() }
const splice: PlannedBreak = { asset: "https://ads.example/one/index.m3u8", plan: planOf({ delivery: "spliced" }), spliced: AD }

describe("spliced", () => {
  it("leaves a playlist whose plans are all announced byte-identical", () => {
    const text = window()
    expect(spliced(text, [announce], 0, BREAKS_IN_BUFFER)).toBe(text)
    expect(spliced(text, [], 0, BREAKS_IN_BUFFER)).toBe(text)
    expect(announced(text, [announce], 0)).not.toBe(text)
  })

  it("replaces the primary segments with the ad's own absolute URLs", () => {
    const text = spliced(window(), [splice], 0, BREAKS_IN_BUFFER)
    const listed = uriLines(text)
    expect(listed.filter((uri) => uri.startsWith("https://ads.example/one/")).length).toBe(4)
    expect(listed.length, "the primary timeline keeps every one of its media sequence numbers").toBe(8)
    expect(text).toContain(`#EXT-X-MAP:URI="https://ads.example/one/init.mp4"`)
    expect(text, "an interstitial is announced by the other entry point, never by this one").not.toContain("com.apple.hls.interstitial")
  })

  it("splices only the spliced breaks of a mixed plan", () => {
    const text = spliced(window(), [announce, splice], 0, BREAKS_IN_BUFFER)
    expect(text).not.toContain("EXT-X-DATERANGE")
    expect(text).toContain("https://ads.example/one/0.m4s")
  })

  it("leaves a spliced break to `spliced` when the same plans are then announced, as the origin composes them", () => {
    const text = spliced(window(), [splice], 0, BREAKS_IN_BUFFER)
    expect(announced(text, [splice], 0)).toBe(text)
    expect(announced(spliced(window(), [announce, splice], 0, BREAKS_IN_BUFFER), [announce, splice], 0)).toContain("com.apple.hls.interstitial")
  })

  it("gives the playlist back whole when the break cannot be spliced into it", () => {
    const text = window().replace(`#EXT-X-MAP:URI="/out/v/init.m4s"\n`, "")
    expect(spliced(text, [splice], 0, BREAKS_IN_BUFFER)).toBe(text)
  })
})

describe("servableOf", () => {
  const refusalsOf = (plans: ReadonlyArray<PlannedBreak>, playlist: string | undefined) => servableOf(plans, playlist, BREAKS_IN_BUFFER).refusals.join("; ")

  it("serves a spliced break that states its ad, and leaves out one that does not", () => {
    expect(servableOf([splice], undefined, BREAKS_IN_BUFFER)).toEqual({ served: [splice], refusals: [] })
    expect(refusalsOf([{ asset: "https://ads.example/one/index.m3u8", plan: planOf({ delivery: "spliced" }) }], undefined))
      .toContain("requests spliced delivery without an ad to splice; state the ad's own absolute segment URLs")
  })

  it("still leaves out a repeating break", () => {
    expect(refusalsOf([{ ...splice, plan: planOf({ delivery: "spliced", every: 30 }) }], undefined)).toContain("repeats every 30 s; state each break once")
  })

  it("carries the reason the playlist cannot carry the splice, and splices into an encrypted one", () => {
    const parted = window().replace("#EXT-X-MAP", `#EXT-X-PART-INF:PART-TARGET=0.5\n#EXT-X-MAP`)
    expect(refusalsOf([splice], parted)).toMatch(/LL-HLS \(EXT-X-PART-INF\)/)
    expect(refusalsOf([splice], window().replace("#EXT-X-MAP", `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXT-X-MAP`))).toBe("")
    expect(refusalsOf([splice], window())).toBe("")
  })

  it("refuses nothing in a playlist no break splices into", () => {
    const encrypted = window().replace("#EXT-X-MAP", `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXT-X-MAP`)
    expect(refusalsOf([announce], encrypted)).toBe("")
  })
})

/**
 * A spliced ad is appended to the buffer the player opened for this rendition, so one from another
 * codec family cannot be decoded there. Rather than drop the break, it is announced as an interstitial:
 * the player fetches and plays the ad in its own pipeline, where its codec is its own business.
 */
describe("an ad this rendition cannot decode", () => {
  const hevc = { ...splice, spliced: { ...AD, codecs: "hvc1.1.6.L93.B0" } }

  it("is announced instead of spliced, so the ad still plays", () => {
    const [carried] = deliverableInto([hevc], { codecs: "avc1.4d401e" })
    assert.strictEqual(carried!.plan.delivery, "interstitial")

    const text = announced(spliced(window(), [carried!], 0, BREAKS_IN_BUFFER), [carried!], 0)
    assert.include(text, "com.apple.hls.interstitial", "the ad is announced")
    assert.notInclude(text, "https://ads.example/one/0.m4s", "and its segments are not in this timeline")
  })

  it("is spliced when the families match, whatever the profile or level", () => {
    const [carried] = deliverableInto([{ ...splice, spliced: { ...AD, codecs: "avc1.64001f" } }], { codecs: "avc1.4d401e" })
    assert.strictEqual(carried!.plan.delivery, "spliced", "a different profile is the same decoder")
    assert.include(spliced(window(), [carried!], 0, BREAKS_IN_BUFFER), "https://ads.example/one/0.m4s")
  })

  it("is spliced when the ad's sample entry is the family's other one: avc3 into avc1, hev1 into hvc1", () => {
    const [avc3] = deliverableInto([{ ...splice, spliced: { ...AD, codecs: "avc3.64001f,mp4a.40.2" } }], { codecs: "avc1.4d401e,mp4a.40.2" })
    const [hev1] = deliverableInto([{ ...hevc, spliced: { ...AD, codecs: "hev1.1.6.L93.B0" } }], { codecs: "hvc1.1.6.L93.B0" })
    assert.deepStrictEqual([avc3!.plan.delivery, hev1!.plan.delivery], ["spliced", "spliced"])
  })

  it("compares every codec the rendition lists: MP3 is not AAC, and an audio rendition reads the ad's audio", () => {
    const [mp3] = deliverableInto([{ ...splice, spliced: { ...AD, codecs: "avc1.64001f,mp4a.6B" } }], { codecs: "avc1.4d401e,mp4a.40.2" })
    const [audio] = deliverableInto([{ ...splice, spliced: { ...AD, codecs: "avc1.64001f,mp4a.40.5" } }], { codecs: "mp4a.40.2" })
    assert.deepStrictEqual([mp3!.plan.delivery, audio!.plan.delivery], ["interstitial", "spliced"])
  })

  /** Stating codecs is how a deployment opts in; one that states none is spliced exactly as before. */
  it("leaves an ad that states no codecs alone", () => {
    assert.deepStrictEqual(deliverableInto([splice], { codecs: "hvc1.1.6.L93.B0" }), [splice])
    assert.deepStrictEqual(deliverableInto([hevc], { codecs: null }), [hevc], "and a rendition whose codec the probe could not read keeps the ad")
  })

  /** A trick-play playlist lists no media of ours, so there is nothing for a codec to disagree with. */
  it("leaves the breaks alone when the playlist is not a rendition's", () => {
    assert.deepStrictEqual(deliverableInto([hevc], undefined), [hevc])
  })

  it("never touches a break that was already an interstitial", () => {
    assert.deepStrictEqual(deliverableInto([announce], { codecs: "hvc1.1.6.L93.B0" }), [announce])
  })
})

describe("subtitlesBeside", () => {
  const playlist = (lines: ReadonlyArray<string>) => `${lines.join("\n")}\n`
  const PLAIN = playlist(["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:7", `#EXT-X-MAP:URI="init.mp4"`, `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"`, "#EXTINF:2,", "7.m4s", "#EXTINF:2,", "8.m4s", "#EXTINF:2,", "9.m4s"])
  const SPLICED = playlist([
    "#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:7", `#EXT-X-MAP:URI="init.mp4"`, `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"`,
    "#EXTINF:2,", "7.m4s",
    "#EXT-X-DISCONTINUITY", `#EXT-X-MAP:URI="https://ads.example/init.mp4"`, "#EXT-X-KEY:METHOD=NONE", "#EXTINF:2,", "https://ads.example/0.m4s",
    "#EXT-X-DISCONTINUITY", `#EXT-X-MAP:URI="init.mp4"`, `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"`, "#EXTINF:2,", "9.m4s"
  ])
  const WEBVTT = playlist(["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:7", "#EXTINF:2,", "7.vtt", "#EXTINF:2,", "8.vtt", "#EXTINF:2,", "9.vtt"])

  it("lists each of the media's segments as the subtitle segment of its number and each ad segment as a gap, under the media's discontinuities, with no key and no init for WebVTT", () => {
    assert.strictEqual(subtitlesBeside(SPLICED, PLAIN, WEBVTT), playlist([
      "#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:7",
      "#EXTINF:2,", "7.vtt",
      "#EXT-X-DISCONTINUITY", "#EXTINF:2,", "#EXT-X-GAP", "https://ads.example/0.m4s",
      "#EXT-X-DISCONTINUITY", "#EXTINF:2,", "9.vtt"
    ]))
  })

  it("names the subtitles' own init and server control wherever the media states its own", () => {
    const ttml = playlist(["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES", "#EXT-X-MEDIA-SEQUENCE:7", `#EXT-X-MAP:URI="init.m4s"`, "#EXTINF:2,", "7.m4s", "#EXTINF:2,", "8.m4s", "#EXTINF:2,", "9.m4s"])
    const controlled = SPLICED.replace("#EXT-X-TARGETDURATION:2\n", "#EXT-X-TARGETDURATION:2\n#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=3\n")
    const listed = subtitlesBeside(controlled, PLAIN, ttml)
    assert.deepStrictEqual(listed.split("\n").filter((line) => line.startsWith("#EXT-X-MAP") || line.startsWith("#EXT-X-SERVER-CONTROL")), [
      "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES", `#EXT-X-MAP:URI="init.m4s"`, `#EXT-X-MAP:URI="init.m4s"`, `#EXT-X-MAP:URI="init.m4s"`
    ])
  })

  it("stops before the first of the media's segments the subtitles do not list yet, and gives the subtitles back when that is the first", () => {
    const behind = playlist(["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:7", "#EXTINF:2,", "7.vtt"])
    assert.strictEqual(subtitlesBeside(SPLICED, PLAIN, behind), playlist([
      "#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:7",
      "#EXTINF:2,", "7.vtt",
      "#EXT-X-DISCONTINUITY", "#EXTINF:2,", "#EXT-X-GAP", "https://ads.example/0.m4s"
    ]))
    const later = playlist(["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:9", "#EXTINF:2,", "9.vtt"])
    assert.strictEqual(subtitlesBeside(SPLICED, PLAIN, later), later)
  })
})

describe("cueAvailsOf", () => {
  it("adds an event's own variables, as an upstream's EXT-X-ASSET states them, to the cue's scte.* ones", () => {
    const message = base64Of(encodeCue({ command: "splice_insert", id: 7, out: true, pts: null, duration: ticks(4) }))
    const [avail] = cueAvailsOf([{ scheme: SCTE35_SCHEMES.inband, id: 7, start: 2, duration: 4, message, variables: { "asset.GENRE": "CV" } }], 10)
    expect(avail?.at).toBe(12)
    expect(avail?.variables["asset.GENRE"]).toBe("CV")
    expect(Object.keys(avail?.variables ?? {}).some((name) => name.startsWith("scte."))).toBe(true)
  })
})

describe("cueAvailsOf, through breaks' cueBreakOf", () => {
  it("takes an in-band cue's break_duration over its emsg's unknown duration, and the emsg's when the cue states none", () => {
    const stating = (seconds: number | null) => base64Of(encodeCue({ command: "splice_insert", id: 7, out: true, pts: null, duration: seconds === null ? null : ticks(seconds) }))
    const [unknown, unstated] = cueAvailsOf([
      { scheme: SCTE35_SCHEMES.inband, id: 7, start: 2, duration: (2 ** 32 - 1) / 90_000, message: stating(30) },
      { scheme: SCTE35_SCHEMES.inband, id: 8, start: 40, duration: 8, message: stating(null) }
    ], 0)
    expect(unknown?.duration).toBe(30)
    expect(unstated?.duration).toBe(8)
  })
})
