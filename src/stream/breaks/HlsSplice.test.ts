import { describe, expect, it } from "vitest"
import { DATES_KEPT, emptyStitchTrack, noteStitches } from "./Domain.ts"
import { HORIZON, parsedOf, segmentsIn } from "./Hls.ts"
import { insertedMediaPlaylist, type ServedAd, splicedMediaPlaylist } from "./HlsSplice.ts"
import type { BreakPlan } from "./Plan.ts"

const EPOCH = Date.parse("2026-09-14T19:15:42.720Z")

/** A USP-shaped live window of fMP4 segments, dated on every fifth, as this origin's upstreams send it. */
const liveWindow = (first: number) => {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6", `#EXT-X-MEDIA-SEQUENCE:${first}`, "#EXT-X-TARGETDURATION:3", `#EXT-X-MAP:URI="/out/v/init.m4s"`]
  for (let msn = first; msn < first + 8; msn++) {
    if (msn % 5 === 0) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(EPOCH + msn * 1920).toISOString()}`)
    lines.push("#EXTINF:1.92, no desc", `/out/v/${msn}.m4s`)
  }
  return `${lines.join("\n")}\n`
}

const planOf = (over: Partial<BreakPlan> = {}): BreakPlan => ({
  at: 4,
  every: null,
  duration: 6,
  clip: null,
  delivery: "spliced",
  assetList: { duration: "number" },
  timestamps: "continuous",
  signal: "none",
  scte35: { command: "time_signal", hls: [] },
  ...over
})

const adOf = (seconds: number, count: number): ServedAd => ({
  map: "https://ads.example/one/init.mp4",
  segments: Array.from({ length: count }, (_, index) => ({ uri: `https://ads.example/one/${index}.m4s`, seconds })),
  codecs: null,
  timeline: null
})

const AD = adOf(1.92, 5)

const splice = (text: string, stitches: ReadonlyArray<BreakPlan>, ads: ReadonlyArray<ServedAd>) => {
  const pinned = noteStitches({
    dates: new Map(),
    ending: undefined,
    track: emptyStitchTrack(stitches.length),
    stitches,
    segments: segmentsIn(text),
    endlist: false,
    anchor: 0,
    horizon: HORIZON,
    datesKept: DATES_KEPT
  })
  return splicedMediaPlaylist(parsedOf(text), { track: pinned.track, dates: pinned.dates, stitches, ads, breaksInBuffer: 32 })
}

const uris = (text: string) => text.split("\n").filter((line) => line !== "" && !line.startsWith("#"))
const maps = (text: string) => text.split("\n").filter((line) => line.startsWith("#EXT-X-MAP"))

describe("a spliced break over an ad served from its own origin", () => {
  it.each([
    ["a negative duration", "#EXTINF:-1,", /segment 103 states no valid duration/],
    ["an exponent", "#EXTINF:1e1,", /segment 103 states no valid duration/],
    ["two decimal points", "#EXTINF:1.2.3,", /segment 103 states no valid duration/],
    ["no EXTINF", null, /segment 103 states no valid duration/]
  ])("refuses a playlist with %s rather than reading the previous segment's duration", (_, tag, reason) => {
    const text = liveWindow(100).replace(/#EXTINF:1\.92, no desc\n\/out\/v\/103\.m4s/, `${tag === null ? "" : `${tag}\n`}/out/v/103.m4s`)
    const { refusals, text: out } = splice(text, [planOf()], [AD])
    expect(refusals.join("; ")).toMatch(reason)
    expect(out).toBe(text)
  })

  it("lists the ad's absolute URLs in place of the upstream segments it replaces", () => {
    const { refusals, text } = splice(liveWindow(100), [planOf()], [AD])
    expect(refusals).toEqual([])
    const listed = uris(text)
    expect(listed.length, "every upstream segment is still a line: a slot keeps its media sequence number").toBe(8)
    expect(listed.filter((uri) => uri.startsWith("https://ads.example/one/")))
      .toEqual(["https://ads.example/one/0.m4s", "https://ads.example/one/1.m4s", "https://ads.example/one/2.m4s", "https://ads.example/one/3.m4s"])
    expect(listed.slice(0, 3)).toEqual(["/out/v/100.m4s", "/out/v/101.m4s", "/out/v/102.m4s"])
    expect(listed.slice(7)).toEqual(["/out/v/107.m4s"])
    expect(maps(text)).toEqual([`#EXT-X-MAP:URI="/out/v/init.m4s"`, `#EXT-X-MAP:URI="https://ads.example/one/init.mp4"`, `#EXT-X-MAP:URI="/out/v/init.m4s"`])
    expect(text).toContain("#EXT-X-DISCONTINUITY")
  })

  /** The property that keeps the packager out of this origin: not one ad file is addressed under its paths. */
  it("writes no ad URL that would resolve against this origin", () => {
    const { text } = splice(liveWindow(100), [planOf()], [AD])
    const ad = [...uris(text), ...maps(text)].filter((line) => line.includes("ads.example"))
    expect(ad.length).toBe(5)
    for (const line of ad) expect(line).toMatch(/(?:^|URI=")https:\/\/ads\.example\//)
  })

  it("refuses an ad URL that is not absolute, and splices nothing", () => {
    const text = liveWindow(100)
    const spliced = splice(text, [planOf()], [{ map: "https://ads.example/one/init.mp4", segments: [{ uri: "ad-0.m4s", seconds: 1.92 }], codecs: null, timeline: null }])
    expect(spliced.refusals).toEqual(["ad-0.m4s is not an absolute URL; a spliced ad plays from its own origin, so no ad byte passes through this one"])
    expect(spliced.text).toBe(text)
  })

  it("refuses an ad packaged shorter than the segments it replaces, naming what the slot would take", () => {
    const text = liveWindow(100)
    const spliced = splice(text, [planOf()], [adOf(0.96, 10)])
    expect(spliced.refusals.join("; ")).toMatch(/the break at 4 s takes 2 of the ad's segments to fill one 1.92 s slot/)
    expect(spliced.text).toBe(text)
  })

  it("carries every reason the playlist itself cannot be spliced", () => {
    expect(splice(liveWindow(100).replace("#EXT-X-TARGETDURATION:3", "#EXT-X-TARGETDURATION:3\n#EXT-X-PART-INF:PART-TARGET=0.48"), [planOf()], [AD]).refusals.join("; ")).toMatch(/LL-HLS \(EXT-X-PART-INF\)/)
    expect(splice(liveWindow(100).replace(`#EXT-X-MAP:URI="/out/v/init.m4s"\n`, ""), [planOf()], [AD]).refusals.join("; ")).toMatch(/not fMP4 \(no EXT-X-MAP\)/)
  })

  it("plays the ad of an encrypted playlist in the clear, and restates the content's keys where it resumes", () => {
    const keys = [`#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"`, `#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:text/plain;base64,AA==",KEYFORMAT="urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e"`]
    const { refusals, text } = splice(liveWindow(100).replace("#EXT-X-MAP", `${keys.join("\n")}\n#EXT-X-MAP`), [planOf()], [AD])
    expect(refusals).toEqual([])
    const lines = text.split("\n")
    const opened = lines.indexOf(`#EXT-X-MAP:URI="https://ads.example/one/init.mp4"`)
    expect(lines[opened - 1], "the ad's map and segments under no key").toBe("#EXT-X-KEY:METHOD=NONE")
    expect(lines.filter((line) => line.startsWith("#EXT-X-KEY:")), "one clear key, no other key inside the break").toEqual([...keys, "#EXT-X-KEY:METHOD=NONE", ...keys])
    const resumed = lines.indexOf(`#EXT-X-MAP:URI="/out/v/init.m4s"`, opened)
    expect(lines.slice(resumed - 2, resumed), "every KEYFORMAT the content was under, before its map").toEqual(keys)
    expect(uris(text).filter((uri) => uri.startsWith("https://ads.example/one/"))).toHaveLength(4)
  })

  it("refuses an announced delivery, which belongs beside the segments and not in them", () => {
    expect(splice(liveWindow(100), [planOf({ delivery: "interstitial" })], [AD]).refusals).toEqual(["the break at 4 s requests interstitial delivery, which is announced beside the segments and not spliced into them"])
  })

  it("leaves a playlist no break was pinned to exactly as upstream sent it", () => {
    const text = liveWindow(100)
    expect(splice(text, [planOf({ at: 600 })], [AD]).text).toBe(text)
  })
})

describe("insertedMediaPlaylist", () => {
  const VOD = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:1",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-MAP:URI="init.mp4"`,
    "#EXTINF:2.000,",
    "1.m4s",
    "#EXTINF:2.000,",
    "2.m4s",
    "#EXT-X-ENDLIST",
    ""
  ].join("\n")
  const SPOT: ServedAd = {
    map: "https://ads.example/spot/init.mp4",
    segments: [{ uri: "https://ads.example/spot/1.m4s", seconds: 2 }, { uri: "https://ads.example/spot/2.m4s?sessionId=s", seconds: 2.6 }],
    codecs: null,
    timeline: null
  }
  const spot = ["#EXT-X-MAP:URI=\"https://ads.example/spot/init.mp4\"", "#EXTINF:2,", "https://ads.example/spot/1.m4s", "#EXTINF:2.6,", "https://ads.example/spot/2.m4s?sessionId=s"]

  it("plays a pre-roll, a mid-roll and a post-roll around the content, restating the content's map after each", () => {
    const { refusals, text } = insertedMediaPlaylist(parsedOf(VOD), [{ at: 4, ad: SPOT }, { at: 0, ad: SPOT }, { at: 2, ad: SPOT }], 0)
    expect(refusals).toEqual([])
    expect(text.split("\n")).toEqual([
      "#EXTM3U",
      "#EXT-X-VERSION:6",
      "#EXT-X-TARGETDURATION:3",
      "#EXT-X-MEDIA-SEQUENCE:1",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      `#EXT-X-MAP:URI="init.mp4"`,
      ...spot,
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-MAP:URI="init.mp4"`,
      "#EXTINF:2.000,",
      "1.m4s",
      "#EXT-X-DISCONTINUITY",
      ...spot,
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-MAP:URI="init.mp4"`,
      "#EXTINF:2.000,",
      "2.m4s",
      "#EXT-X-DISCONTINUITY",
      ...spot,
      "#EXT-X-ENDLIST",
      ""
    ])
  })

  it("inserts an ad into an encrypted playlist in the clear, the content's key restated after it", () => {
    const key = `#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:text/plain;base64,AA==",KEYFORMAT="urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e"`
    const { refusals, text } = insertedMediaPlaylist(parsedOf(VOD.replace(`#EXT-X-MAP:URI="init.mp4"`, `${key}\n#EXT-X-MAP:URI="init.mp4"`)), [{ at: 2, ad: SPOT }], 0)
    expect(refusals).toEqual([])
    const lines = text.split("\n")
    expect(lines.slice(lines.indexOf("1.m4s") + 1, lines.indexOf("2.m4s") - 1)).toEqual(["#EXT-X-DISCONTINUITY", "#EXT-X-KEY:METHOD=NONE", ...spot, "#EXT-X-DISCONTINUITY", key, `#EXT-X-MAP:URI="init.mp4"`])
  })

  it("leaves a dated segment its own program date time and markers, the ad before them", () => {
    const pdt = (seconds: number) => `#EXT-X-PROGRAM-DATE-TIME:${new Date(EPOCH + seconds * 1000).toISOString()}`
    const daterange = `#EXT-X-DATERANGE:ID="x",START-DATE="${new Date(EPOCH + 2000).toISOString()}",DURATION=2`
    const dated = VOD.replace(`#EXT-X-MAP:URI="init.mp4"\n`, `#EXT-X-MAP:URI="init.mp4"\n${pdt(0)}\n`).replace("1.m4s\n", `1.m4s\n${pdt(2)}\n${daterange}\n`)
    const { refusals, text } = insertedMediaPlaylist(parsedOf(dated), [{ at: 0, ad: SPOT }, { at: 2, ad: SPOT }], 0)
    expect(refusals).toEqual([])
    const lines = text.split("\n")
    expect(lines.slice(lines.indexOf(`#EXT-X-MAP:URI="init.mp4"`) + 1, lines.indexOf("1.m4s") - 1)).toEqual([...spot, "#EXT-X-DISCONTINUITY", `#EXT-X-MAP:URI="init.mp4"`, pdt(0)])
    expect(lines.slice(lines.indexOf("1.m4s") + 1, lines.indexOf("2.m4s") - 1)).toEqual(["#EXT-X-DISCONTINUITY", ...spot, "#EXT-X-DISCONTINUITY", `#EXT-X-MAP:URI="init.mp4"`, pdt(2), daterange])
  })

  it("inserts nothing outside the listing, and refuses a live or an MPEG-TS playlist", () => {
    expect(insertedMediaPlaylist(parsedOf(VOD), [{ at: 1, ad: SPOT }], 2).text).toBe(VOD)
    expect(insertedMediaPlaylist(parsedOf(VOD.replace("#EXT-X-ENDLIST\n", "")), [{ at: 0, ad: SPOT }], 0).refusals[0]).toMatch(/only into a finished playlist/)
    expect(insertedMediaPlaylist(parsedOf(VOD.replace(`#EXT-X-MAP:URI="init.mp4"\n`, "")), [{ at: 0, ad: SPOT }], 0).refusals[0]).toMatch(/MPEG-TS/)
  })
})
