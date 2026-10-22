import { describe, expect, it } from "vitest"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { readFileSync } from "node:fs"
import { decodeCue, encodeCue, ticks } from "beeframe/scte35"
import { PTS_WRAP } from "beeframe/base/Numbers"
import { Stitch } from "beeframe/spec/media/Spec"
import { type BreakDates, BREAKS_IN_BUFFER, coverOf, DATES_KEPT, emptyStitchTrack, noteStitches, OVERLAY_CLASS, type StitchTrack } from "./Domain.ts"
import { DISCONTINUITY_SEQUENCE_DEFAULT, HORIZON, parsedOf, segmentsIn } from "./Hls.ts"
import { assetListOf, stitchFramed, stitchMediaPlaylist, stitchRefusalsOf } from "./HlsStitch.ts"
import type { BreakPlan } from "./Plan.ts"
import { type Frame, framedCorrectly } from "./Scte35.ts"

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
const extinfs = (text: string) => segmentsIn(text).map(({ extinf }) => extinf)
const stitchOf = (fields: Encoded<typeof Stitch>) => decodeOrThrow(Stitch, fields)
const clipVideo = extinfs(fixture("clip-video.m3u8"))
const uris = (text: string) => text.split("\n").filter((line) => line !== "" && !line.startsWith("#"))

/** What a deployment would supply; a test about one of these overrides it. */
const BOUNDS = { horizon: HORIZON, datesKept: DATES_KEPT, anchor: undefined, dates: new Map<string, BreakDates>(), ending: undefined }

const EPOCH = Date.parse("2026-09-14T19:15:42.720Z")

/** A USP-shaped live window: 1.92 s segments, a date on every fifth. */
const liveWindow = (first: number, count = 6) => {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6", `#EXT-X-MEDIA-SEQUENCE:${first}`, "#EXT-X-TARGETDURATION:3", `#EXT-X-MAP:URI="/play/r/~up/init.m4s"`]
  for (let msn = first; msn < first + count; msn++) {
    if (msn % 5 === 0) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(EPOCH + msn * 1920).toISOString()}`)
    lines.push("#EXTINF:1.92, no desc", `/play/r/~up/v-${msn}.m4s`)
  }
  return `${lines.join("\n")}\n`
}

const clip = { stream: 0, codec: "avc1" as const, id: "2", resolution: { width: 1280, height: 720 }, codecs: "avc1.64001f", durations: clipVideo }

/** With `pts`, each break's splice time is settled as the run's first load that lists it would settle it. */
const loadAll = (stitches: ReadonlyArray<BreakPlan>, firsts: ReadonlyArray<number>, pts: BreakDates["pts"] = null) => {
  let track = emptyStitchTrack(stitches.length)
  let dates: ReadonlyMap<string, BreakDates> = new Map()
  return firsts.map((first) => {
    const text = liveWindow(first)
    const noted = noteStitches({ ...BOUNDS, track, stitches, segments: segmentsIn(text), endlist: false, dates })
    const stitched = stitchMediaPlaylist(parsedOf(text), { track: noted.track, dates: new Map([...noted.dates].map(([id, each]) => [id, { ...each, pts: each.pts ?? pts }])), stitches, splice: { clipOf: () => clip, uriOf: ({ tail }) => tail }, assetOf: (stitch, want) => `~interstitial/${stitch}/${want === "list" ? "assets.json" : "master.m3u8"}` })
    track = stitched.track
    dates = stitched.dates
    return { first, ...stitched }
  })
}

describe("an interstitial break", () => {
  const loads = Array.from({ length: 8 }, (_, index) => 100 + index)
  const uris = (served: string) => served.split("\n").filter((line) => line !== "" && !line.startsWith("#"))
  const announced = () => loadAll([stitchOf({ at: 4, duration: 6, delivery: "interstitial" })], loads)
  const tagsIn = (served: string) => served.split("\n").filter((line) => line.startsWith("#EXT-X-DATERANGE"))

  /**
   * The player schedules the asset itself, so the primary timeline is the one thing that must not move:
   * every segment the upstream listed is still listed, with its own EXTINF, and the tag is the only
   * difference. The spliced break of the same shape is the control, since that one does replace segments.
   */
  it("announces the asset and leaves the primary timeline exactly as upstream sent it", () => {
    for (const { first, text } of announced()) {
      expect(uris(text), `a break the player fetches itself replaced segments at ${first}`).toEqual(uris(liveWindow(first)))
    }
    expect(announced().flatMap(({ placed }) => placed), "an interstitial listed ad slots of its own").toEqual([])

    expect(loadAll([stitchOf({ at: 4, duration: 6 })], loads).some(({ first, text }) => uris(text).join() !== uris(liveWindow(first)).join()), "the spliced control replaced nothing, so this proves nothing").toBe(true)
  })

  /**
   * `joined` keys insertions by line, and this one passed the group's number, so the tag landed on whatever
   * line that number was — line 0 for a break on the window's first group, ahead of `#EXTM3U`, which shaka
   * refuses with HLS_PLAYLIST_HEADER_MISSING. Two live reloads in twenty-six were served that way while
   * every unit test passed, because they read the tag's attributes and the segment list, never its position.
   */
  it("leaves the playlist a playlist: the header first, and the tag never inside a segment", () => {
    const pinned = announced().at(-1)!.track.breaks[0]!.first
    expect(loads, "the break never lands on a window's first segment, so this proves nothing").not.toContain(pinned)
    for (const { first, text } of loadAll([stitchOf({ at: 4, duration: 6, delivery: "interstitial" })], [...loads, pinned])) {
      const lines = text.split("\n").map((line) => line.replace("\r", ""))
      expect(lines[0], `load at ${first} does not begin with #EXTM3U`).toBe("#EXTM3U")
      const at = lines.findIndex((line) => line.startsWith("#EXT-X-DATERANGE"))
      if (at === -1) continue
      expect(lines[at - 1]?.startsWith("#EXTINF"), `load at ${first} wedged the tag between EXTINF and its URI`).toBe(false)
      expect(lines.slice(0, at).some((line) => line.startsWith("#EXTM3U")), `load at ${first} put the tag above the header`).toBe(true)
    }
  })

  /**
   * `X-ASSET-LIST` names a document instead of the ad, which is what an ad server returns. A player reads
   * whichever of the two it finds, so sending both would be two different instructions for one break.
   */
  it("names a list instead of an asset when the break is delivered that way, and never both", () => {
    const tagsOf = (delivery: "interstitial" | "interstitial-list") =>
      loadAll([stitchOf({ at: 4, duration: 6, delivery })], loads).flatMap(({ text }) => tagsIn(text))

    const uri = tagsOf("interstitial")
    const list = tagsOf("interstitial-list")
    expect(uri.length, "no interstitial was announced at all").toBeGreaterThan(0)
    expect(list.length).toBe(uri.length)
    for (const tag of uri) {
      expect(tag).toContain(`X-ASSET-URI="~interstitial/0/master.m3u8"`)
      expect(tag, "a break naming an asset also named a list").not.toContain("X-ASSET-LIST")
    }
    for (const tag of list) {
      expect(tag).toContain(`X-ASSET-LIST="~interstitial/0/assets.json"`)
      expect(tag, "a break naming a list also named an asset").not.toContain("X-ASSET-URI")
      expect(tag, "the list form lost the playout limit").toContain("X-PLAYOUT-LIMIT=6")
    }
  })

  /**
   * The keys are the ones both players read: `ASSETS`, each with `URI` and `DURATION`. `DURATION` goes out
   * as a number — shaka reads it as one, and hls.js types it as a string but parses it with `parseFloat`,
   * which takes either, so a number is the safer of the two to send.
   */
  it("writes an asset list both players can read", () => {
    expect(assetListOf([{ uri: "/play/run_1/~interstitial/0/master.m3u8", seconds: 6 }], "number"))
      .toBe(`{"ASSETS":[{"URI":"/play/run_1/~interstitial/0/master.m3u8","DURATION":6}]}`)
    expect(assetListOf([{ uri: "a.m3u8", seconds: 6 }], "string"), "the string form was not quoted").toBe(
      `{"ASSETS":[{"URI":"a.m3u8","DURATION":"6"}]}`
    )
    expect(assetListOf([{ uri: "a.m3u8", seconds: 1.9208 }], "number"), "a duration was written to more places than a playlist states").toBe(
      `{"ASSETS":[{"URI":"a.m3u8","DURATION":1.921}]}`
    )
    expect(assetListOf([{ uri: "a.m3u8", seconds: 1.9208 }], "string")).toBe(`{"ASSETS":[{"URI":"a.m3u8","DURATION":"1.921"}]}`)
    expect(assetListOf([], "number"), "an empty list is still a document with an ASSETS array").toBe(`{"ASSETS":[]}`)
  })

  it("announces an overlay as its own date range over content that plays on: its creatives' list and how long it shows, no interstitial", () => {
    const overlaid = loadAll([{ ...stitchOf({ at: 4, duration: 6, delivery: "interstitial" }), delivery: "overlay" }], loads)
    const tags = overlaid.flatMap(({ text }) => tagsIn(text))
    expect(tags.length, "no overlay was announced at all").toBeGreaterThan(0)
    for (const tag of tags) {
      expect(tag).toContain(`CLASS="${OVERLAY_CLASS}"`)
      expect(tag).toContain(`X-ASSET-LIST="~interstitial/0/assets.json"`)
      expect(tag).toContain(",DURATION=6")
      expect(tag, "an overlay was announced as an interstitial").not.toContain("X-RESUME-OFFSET")
    }
    for (const { first, text } of overlaid) expect(uris(text), `an overlay replaced segments at ${first}`).toEqual(uris(liveWindow(first)))
    const unbounded = loadAll([{ ...stitchOf({ at: 4, duration: 6, delivery: "interstitial" }), delivery: "overlay", duration: 0 }], loads).flatMap(({ text }) => tagsIn(text))
    expect(unbounded.some((tag) => /(^|,)DURATION=/.test(tag)), "an overlay of no stated length stated a DURATION").toBe(false)
  })

  it("carries the attributes a player reads: the class, a start date, the asset, and the seconds it replaces as its resume offset and playout limit", () => {
    const tags = announced().flatMap(({ text }) => tagsIn(text))
    expect(tags.length, "no interstitial was announced at all").toBeGreaterThan(0)
    for (const tag of tags) {
      expect(tag).toContain(`CLASS="com.apple.hls.interstitial"`)
      expect(tag).toContain(`X-ASSET-URI="~interstitial/0/master.m3u8"`)
      expect(tag, "a live player paused under the ad would fall behind the edge by the break").toContain("X-RESUME-OFFSET=6")
      expect(tag).toContain("X-PLAYOUT-LIMIT=6")
      expect(/(^|,)DURATION=/.test(tag), `a break that leaves every segment listed stated a DURATION: ${tag}`).toBe(false)
      expect(/START-DATE="\d{4}-\d{2}-\d{2}T[\d:.]+Z"/.test(tag), `START-DATE is not an ISO date: ${tag}`).toBe(true)
    }
  })
})

describe("stitchMediaPlaylist", () => {
  it("places the break's tags in RFC order on a VOD upstream and returns to upstream's MAP and dates", () => {
    const text = `${fixture("usp-video.m3u8")}#EXT-X-ENDLIST\n`
    const stitches = [stitchOf({ at: 2, duration: 5, signal: "daterange" })]
    const { dates, track } = noteStitches({ ...BOUNDS, track: emptyStitchTrack(1), stitches, segments: segmentsIn(text), endlist: true })
    const { listed, placed, text: served } = stitchMediaPlaylist(parsedOf(text), { track, dates, stitches, splice: { clipOf: () => clip, uriOf: ({ tail }) => tail }, assetOf: (stitch, want) => `~interstitial/${stitch}/${want === "list" ? "assets.json" : "master.m3u8"}` })
    const lines = served.split("\n")
    const at = lines.indexOf("segment-0-2-931986119.m4s")
    expect(lines.slice(at - 5, at + 1)).toEqual([
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-MAP:URI="init-0-2.m4s"`,
      "#EXT-X-PROGRAM-DATE-TIME:2026-09-14T19:15:46.560Z",
      `#EXT-X-DATERANGE:ID="cb-0.0",CLASS="com.beeframe.ad",START-DATE="2026-09-14T19:15:46.560Z",PLANNED-DURATION=5`,
      "#EXTINF:2,",
      "segment-0-2-931986119.m4s"
    ])
    const back = lines.indexOf("hls/scte35-video=500000-931986122.m4s")
    expect(lines.slice(back - 5, back + 1)).toEqual([
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-MAP:URI="hls/scte35-video=500000.m4s"`,
      "#EXT-X-PROGRAM-DATE-TIME:2026-09-14T19:15:52.320Z",
      `#EXT-X-DATERANGE:ID="cb-0.0",CLASS="com.beeframe.ad",START-DATE="2026-09-14T19:15:46.560Z",DURATION=5.76`,
      "#EXTINF:1.92, no desc",
      "hls/scte35-video=500000-931986122.m4s"
    ])
    expect(uris(served)).toHaveLength(uris(text).length)
    expect(served).not.toContain("DISCONTINUITY-SEQUENCE")
    expect(placed.map(({ msn, tail }) => [tail, msn])).toEqual([
      ["init-0-2.m4s", null],
      ["segment-0-2-931986119.m4s", 931986119],
      ["segment-0-2-931986120.m4s", 931986120],
      ["segment-0-2-931986121.m4s", 931986121]
    ])
    expect(placed[2]).toMatchObject({ offsets: [2], upstreamOffset: 1.92, replaced: "hls/scte35-video=500000-931986120.m4s", map: `#EXT-X-MAP:URI="hls/scte35-video=500000.m4s"` })
    expect(listed).toMatchObject({ from: 931986119, to: 931986122 })
  })

  describe("signal scte35 on a USP VOD playlist", () => {
    const text = `${fixture("usp-video.m3u8")}#EXT-X-ENDLIST\n`
    const PTS = 7_312.95
    const served = (fields: Partial<Encoded<typeof Stitch>>, frame: Frame = framedCorrectly, pts: BreakDates["pts"] = PTS) => {
      const stitches = [stitchOf({ at: 2, duration: 5, signal: "scte35", ...fields })]
      const noted = noteStitches({ ...BOUNDS, track: emptyStitchTrack(1), stitches, segments: segmentsIn(text), endlist: true })
      const stitched = stitchFramed(parsedOf(text), { track: noted.track, dates: new Map([...noted.dates].map(([id, each]) => [id, { ...each, pts }])), stitches, splice: { clipOf: () => clip, uriOf: ({ tail }) => tail }, assetOf: (stitch, want) => `~interstitial/${stitch}/${want === "list" ? "assets.json" : "master.m3u8"}` }, frame)
      const lines = stitched.text.split("\n")
      const out = lines.indexOf("segment-0-2-931986119.m4s")
      const back = lines.indexOf("hls/scte35-video=500000-931986122.m4s")
      return { ...stitched, out: lines.slice(out - 6, out + 1), back: lines.slice(back - 6, back + 1) }
    }
    const sectionOf = (line: string, name: string) => decodeCue(Uint8Array.from(Buffer.from(new RegExp(`${name}=0x([0-9A-F]+)`).exec(line)![1]!, "hex")))

    it("RFC 8216bis 4.4.5.1.1: one DATERANGE ID carries SCTE35-OUT with PLANNED-DURATION and SCTE35-IN with DURATION, each followed by its CUE tag", () => {
      const { back, out, signalled } = served({})
      const dateRange = (end: string) => new RegExp(`^#EXT-X-DATERANGE:ID="cb-0\\.0",CLASS="com\\.beeframe\\.ad",START-DATE="2026-09-14T19:15:46\\.560Z",${end}=0x[0-9A-F]+$`)
      expect(out.slice(0, 3)).toEqual(["#EXT-X-DISCONTINUITY", `#EXT-X-MAP:URI="init-0-2.m4s"`, "#EXT-X-PROGRAM-DATE-TIME:2026-09-14T19:15:46.560Z"])
      expect(out[3]).toMatch(dateRange("PLANNED-DURATION=5,SCTE35-OUT"))
      expect(out.slice(4)).toEqual(["#EXT-X-CUE-OUT:5", "#EXTINF:2,", "segment-0-2-931986119.m4s"])
      expect(back.slice(0, 3)).toEqual(["#EXT-X-DISCONTINUITY", `#EXT-X-MAP:URI="hls/scte35-video=500000.m4s"`, "#EXT-X-PROGRAM-DATE-TIME:2026-09-14T19:15:52.320Z"])
      expect(back[3]).toMatch(dateRange("DURATION=5.76,SCTE35-IN"))
      expect(back.slice(4)).toEqual(["#EXT-X-CUE-IN", "#EXTINF:1.92, no desc", "hls/scte35-video=500000-931986122.m4s"])
      expect(sectionOf(out[3]!, "SCTE35-OUT")).toEqual({ tableId: 0xfc, command: 5, id: 0, out: true, ptsTime: ticks(PTS), ptsAdjustment: 0, duration: ticks(5), autoReturn: true, segmentationTypeId: null, insert: { uniqueProgramId: 0, availNum: 0, availsExpected: 0 }, segmentations: [], crcValid: true })
      expect(sectionOf(back[3]!, "SCTE35-IN")).toEqual({ tableId: 0xfc, command: 5, id: 0, out: false, ptsTime: ticks(PTS + 5.76), ptsAdjustment: 0, duration: null, autoReturn: null, segmentationTypeId: null, insert: { uniqueProgramId: 0, availNum: 0, availsExpected: 0 }, segmentations: [], crcValid: true })
      expect(signalled).toBe(true)
    })

    it("time_signal sends Placement Opportunity start and end; every section goes through the stitch's framing", () => {
      const signal = served({ scte35: { command: "time_signal" } })
      expect(sectionOf(signal.out[3]!, "SCTE35-OUT")).toMatchObject({ command: 6, id: 0, out: true, ptsTime: ticks(PTS), duration: ticks(5) })
      expect(sectionOf(signal.back[3]!, "SCTE35-IN")).toMatchObject({ command: 6, id: 0, out: false, ptsTime: ticks(PTS + 5.76) })
      const bad = served({}, (cue) => encodeCue(cue, { badCrc: true }))
      expect([sectionOf(bad.out[3]!, "SCTE35-OUT")!.crcValid, sectionOf(bad.back[3]!, "SCTE35-IN")!.crcValid]).toEqual([false, false])
      const wrapped = sectionOf(served({}, (cue) => encodeCue(cue, { ptsAdjustment: PTS_WRAP - cue.pts! })).out[3]!, "SCTE35-OUT")!
      expect((wrapped.ptsTime! + wrapped.ptsAdjustment) % PTS_WRAP).toBe(0)
    })

    it("oatcls: AWS Elemental's EXT-OATCLS-SCTE35 on the first slot and EXT-X-CUE-OUT-CONT on each later one carry the SCTE35-OUT section in base64", () => {
      const { text: playlist } = served({ scte35: { hls: ["daterange", "cue", "oatcls"] } })
      const lines = playlist.split("\n")
      const hex = /SCTE35-OUT=0x([0-9A-F]+)/.exec(playlist)![1]!
      const base64 = Buffer.from(hex, "hex").toString("base64")
      const first = lines.indexOf("segment-0-2-931986119.m4s")
      expect(lines[first - 4]).toMatch(/^#EXT-X-DATERANGE:.*,SCTE35-OUT=0x/)
      expect(lines.slice(first - 3, first + 1)).toEqual([`#EXT-OATCLS-SCTE35:${base64}`, "#EXT-X-CUE-OUT:5", "#EXTINF:2,", "segment-0-2-931986119.m4s"])
      expect(lines.filter((line) => line.startsWith("#EXT-OATCLS-SCTE35:"))).toHaveLength(1)
      for (const [msn, elapsed] of [[931986120, "2.000"], [931986121, "4.000"]] as const) {
        const at = lines.indexOf(`segment-0-2-${msn}.m4s`)
        expect(lines.slice(at - 2, at)).toEqual([`#EXT-X-CUE-OUT-CONT:ElapsedTime=${elapsed},Duration=5,SCTE35=${base64}`, "#EXTINF:2,"])
      }
      expect(lines.filter((line) => line.startsWith("#EXT-X-CUE-OUT-CONT:"))).toHaveLength(2)
      const decoded = decodeCue(Uint8Array.from(Buffer.from(base64, "base64")))
      expect(decoded).toEqual(decodeCue(Uint8Array.from(Buffer.from(hex, "hex"))))
      expect(decoded).toMatchObject({ out: true, ptsTime: ticks(PTS), duration: ticks(5), crcValid: true })
    })

    it("scte35.hls picks the carriage: the default has no AWS tags, cue alone no DATERANGE, daterange alone no CUE tags, oatcls alone neither", () => {
      expect(served({}).text).not.toMatch(/OATCLS|CUE-OUT-CONT/)
      const cue = served({ scte35: { hls: ["cue"] } })
      expect([cue.text.includes("#EXT-X-DATERANGE"), cue.text.includes("#EXT-X-CUE-OUT:5"), cue.text.includes("#EXT-X-CUE-IN"), cue.signalled]).toEqual([false, true, true, false])
      const dated = served({ scte35: { hls: ["daterange"] } }).text
      expect([dated.match(/SCTE35-(OUT|IN)=/g)?.length, /CUE-/.test(dated)]).toEqual([2, false])
      const aws = served({ scte35: { hls: ["oatcls"] } })
      expect([/DATERANGE|CUE-OUT:|CUE-IN/.test(aws.text), aws.text.match(/^#EXT-OATCLS-SCTE35:/gm)?.length, aws.text.match(/^#EXT-X-CUE-OUT-CONT:/gm)?.length, aws.signalled]).toEqual([false, 1, 2, true])
    })

    it("a splice time that could not be read is sent as splice_immediate in every carriage, the DATERANGE still present", () => {
      const { text: playlist } = served({ scte35: { hls: ["daterange", "cue", "oatcls"] } }, framedCorrectly, "immediate")
      const out = decodeCue(Uint8Array.from(Buffer.from(/SCTE35-OUT=0x([0-9A-F]+)/.exec(playlist)![1]!, "hex")))
      expect(out).toMatchObject({ out: true, ptsTime: null, duration: ticks(5), crcValid: true })
      expect(decodeCue(Uint8Array.from(Buffer.from(/SCTE35-IN=0x([0-9A-F]+)/.exec(playlist)![1]!, "hex")))).toMatchObject({ out: false, ptsTime: null, crcValid: true })
      expect(decodeCue(Uint8Array.from(Buffer.from(/^#EXT-OATCLS-SCTE35:(.+)$/m.exec(playlist)![1]!, "base64")))).toEqual(out)
    })

    it("a break whose splice time is not read yet sends its CUE tags but no DATERANGE, so no ID changes its attributes later", () => {
      const { back, out, signalled, text: playlist } = served({}, framedCorrectly, null)
      expect(playlist).not.toContain("#EXT-X-DATERANGE")
      expect(out.at(-3)).toBe("#EXT-X-CUE-OUT:5")
      expect(back.at(-3)).toBe("#EXT-X-CUE-IN")
      expect(signalled).toBe(false)
    })
  })

  it("an upstream without dates gets no dates or DATERANGE, and 4 s slots list two clip pieces", () => {
    const text = fixture("shaka-video.m3u8")
    const stitches = [stitchOf({ at: 0, duration: 10 })]
    const once = noteStitches({ ...BOUNDS, track: emptyStitchTrack(1), stitches, segments: segmentsIn(text).slice(0, 4), endlist: false })
    const { dates, track } = noteStitches({ ...BOUNDS, track: once.track, dates: once.dates, stitches, segments: segmentsIn(text), endlist: false })
    const { placed, text: served } = stitchMediaPlaylist(parsedOf(text), { track, dates, stitches, splice: { clipOf: () => clip, uriOf: ({ tail }) => tail }, assetOf: (stitch, want) => `~interstitial/${stitch}/${want === "list" ? "assets.json" : "master.m3u8"}` })
    expect(served).not.toMatch(/PROGRAM-DATE-TIME|DATERANGE/)
    expect(placed.filter(({ msn }) => msn !== null).map(({ msn, pieces }) => [msn, pieces])).toEqual([[75687, [0, 1]], [75688, [2, 3]], [75689, [4, 5]]])
    expect(served.split("\n").filter((line) => line.startsWith("#EXT-X-MAP"))).toEqual([
      `#EXT-X-MAP:URI="player-source/video_720p_2M_h264_init.mp4"`,
      `#EXT-X-MAP:URI="init-0-2.m4s"`,
      `#EXT-X-MAP:URI="player-source/video_720p_2M_h264_init.mp4"`
    ])
    expect(served.match(/#EXT-X-DISCONTINUITY\n/g)).toHaveLength(2)
  })

  it("as the window slides: DISCONTINUITY-SEQUENCE counts the tags that left, a mid-break window keeps the clip MAP, DATERANGE values never change", () => {
    const served = loadAll([stitchOf({ at: 4, duration: 5, signal: "daterange" })], [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114])
    expect(served.map(({ text }) => Number(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/.exec(text)?.[1] ?? DISCONTINUITY_SEQUENCE_DEFAULT))).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 2, 2])
    for (const { first, text } of served.filter(({ first }) => first === 110 || first === 111)) {
      const lines = text.split("\n")
      const firstUri = lines.findIndex((line) => line.startsWith("segment-") || line.startsWith("/play/"))
      expect(lines.slice(0, firstUri), `window at ${first}`).toContain(`#EXT-X-MAP:URI="init-0-2.m4s"`)
      expect(lines[firstUri]).toBe(`segment-0-2-${first}.m4s`)
    }
    expect([...new Set(served.flatMap(({ text }) => text.split("\n").filter((line) => line.startsWith("#EXT-X-DATERANGE"))))].map((line) => /ID="([^"]+)"/.exec(line)![1])).toEqual(["cb-0.0", "cb-0.0"])
    expect(served.map(({ text }) => text.includes("cb-0.0"))).toEqual(served.map(({ first }) => first >= 104 && first <= 112))
    expect(served.at(-1)!.text).not.toContain("DISCONTINUITY\n")
  })

  it("oatcls as the window slides: OATCLS only while the first slot is listed, and a window joining mid-break reads ElapsedTime from the break's start", () => {
    const served = loadAll([stitchOf({ at: 4, duration: 5, signal: "scte35", scte35: { hls: ["daterange", "cue", "oatcls"] } })], Array.from({ length: 13 }, (_, index) => 100 + index), 7_312.95)
    const joins: Array<number> = []
    for (const { first, placed, text } of served) {
      const lines = text.split("\n")
      const hex = /SCTE35-OUT=0x([0-9A-F]+)/.exec(text)?.[1]
      for (const { break: each, msn } of placed.filter(({ msn }) => msn !== null)) {
        const at = lines.indexOf(`segment-0-2-${msn}.m4s`)
        const block = lines.slice(lines.slice(0, at).findLastIndex((line) => line !== "" && !line.startsWith("#")) + 1, at)
        const slot = msn! - each.first
        const base64 = Buffer.from(hex!, "hex").toString("base64")
        expect(block.filter((line) => /^#EXT-(OATCLS-SCTE35|X-CUE-OUT-CONT):/.test(line)), `window ${first}, slot ${slot}`)
          .toEqual([slot === 0 ? `#EXT-OATCLS-SCTE35:${base64}` : `#EXT-X-CUE-OUT-CONT:ElapsedTime=${(2 * slot).toFixed(3)},Duration=5,SCTE35=${base64}`])
        if (slot > 0 && lines.findIndex((line) => line !== "" && !line.startsWith("#")) === at) joins.push(first)
      }
    }
    expect(joins.length, "some windows open inside the break").toBeGreaterThan(0)
    expect(new Set(served.flatMap(({ text }) => text.split("\n").filter((line) => line.startsWith("#EXT-OATCLS-SCTE35:")))).size).toBe(1)
  })

  it("repeating breaks get new IDs and never overlap", () => {
    const stitches = [stitchOf({ at: 0, duration: 4, every: 8 })]
    let track = emptyStitchTrack(1)
    for (let first = 100; first < 130; first++) track = noteStitches({ ...BOUNDS, track, stitches, segments: segmentsIn(liveWindow(first)), endlist: false }).track
    expect(track.breaks.map(({ id }) => id)).toEqual(["0.0", "0.1", "0.2", "0.3", "0.4", "0.5", "0.6"].slice(-track.breaks.length))
    const firsts = track.breaks.map(({ first }) => first)
    expect(firsts.every((first, index) => index === 0 || first - firsts[index - 1]! >= 3)).toBe(true)
    expect(new Set(loadAll(stitches, Array.from({ length: 30 }, (_, index) => 100 + index)).flatMap(({ placed }) => placed.map(({ break: each }) => each.id))).size).toBeGreaterThan(3)
  })
})

describe("stitchRefusalsOf", () => {
  const every = [stitchOf({ at: 0, duration: 10, every: 60, signal: "daterange" })]
  it.each([
    ["LL-HLS", fixture("mux-video.m3u8"), /LL-HLS/],
    ["no PDT for signal", fixture("shaka-video.m3u8"), /PROGRAM-DATE-TIME/],
    ["VOD with every", `${fixture("usp-video.m3u8")}#EXT-X-ENDLIST\n`, /VOD with every/],
    ["TS", "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n#EXTINF:6,\na.ts\n", /not fMP4/],
    ["byte ranges", fixture("usp-video.m3u8").replace("#EXTINF", "#EXT-X-BYTERANGE:1000@0\n#EXTINF"), /EXT-X-BYTERANGE/],
    ["no target duration", fixture("usp-video.m3u8").replace(/^#EXT-X-TARGETDURATION:\d+\r?\n/m, ""), /no EXT-X-TARGETDURATION/]
  ])("refuses %s", (_, playlist, reason) => {
    expect(stitchRefusalsOf(parsedOf(playlist), every, BREAKS_IN_BUFFER).join("; ")).toMatch(reason)
  })

  it("refuses an every that puts more than 32 breaks in the live window", () => {
    const window = liveWindow(100, 400)
    expect(stitchRefusalsOf(parsedOf(window), [stitchOf({ at: 0, duration: 4, every: 20 })], BREAKS_IN_BUFFER)).toEqual(["every 20 s puts 40 breaks in the 768 s live window; at most 32"])
    expect(stitchRefusalsOf(parsedOf(window), [stitchOf({ at: 0, duration: 4, every: 30 })], BREAKS_IN_BUFFER)).toEqual([])
    expect(stitchRefusalsOf(parsedOf(window), [stitchOf({ at: 0, duration: 4, every: 30 })], 26)).toEqual(["every 30 s puts 27 breaks in the 768 s live window; at most 26"])
  })

  it("accepts a live fMP4 playlist with dates", () => {
    expect(stitchRefusalsOf(parsedOf(fixture("usp-video.m3u8")), every, BREAKS_IN_BUFFER)).toEqual([])
    expect(stitchRefusalsOf(parsedOf(fixture("usp-video.m3u8").replace("#EXT-X-MAP", `#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP`)), every, BREAKS_IN_BUFFER)).toEqual([])
    expect(stitchRefusalsOf(parsedOf(fixture("usp-video.m3u8").replace("#EXT-X-MAP", `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n#EXT-X-MAP`)), every, BREAKS_IN_BUFFER), "a clip plays under METHOD=NONE").toEqual([])
  })
})

/** Per URI of a served playlist: its media sequence number, its discontinuity sequence number (RFC 8216bis 6.2.2) and its DISCONTINUITY tags. */
const numbered = (text: string) => {
  let msn = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)![1])
  let dsn = Number(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/.exec(text)?.[1] ?? DISCONTINUITY_SEQUENCE_DEFAULT)
  let tags = 0
  const segments: Array<{ readonly msn: number; readonly dsn: number; readonly tags: number }> = []
  for (const line of text.split("\n")) {
    if (line === "#EXT-X-DISCONTINUITY") {
      dsn++
      tags++
    } else if (line !== "" && !line.startsWith("#")) {
      segments.push({ msn: msn++, dsn, tags })
      tags = 0
    }
  }
  return segments
}

/** A live window of 4 s segments ending at `last`; upstream's own DISCONTINUITY-SEQUENCE counts its tags that slid out. */
const sliding = (last: number, discontinuities: ReadonlySet<number> = new Set()) => {
  const first = last - 9
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:5", `#EXT-X-MEDIA-SEQUENCE:${first}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${[...discontinuities].filter((msn) => msn < first).length}`]
  lines.push(`#EXT-X-MAP:URI="init.mp4"`)
  for (let msn = first; msn <= last; msn++) {
    if (discontinuities.has(msn)) lines.push("#EXT-X-DISCONTINUITY")
    lines.push("#EXTINF:4,", `u-${msn}.m4s`)
  }
  return `${lines.join("\n")}\n`
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)

const reloaded = (stitches: ReadonlyArray<Stitch>, lasts: ReadonlyArray<number>, discontinuities?: ReadonlySet<number>) => {
  let track = emptyStitchTrack(stitches.length)
  let dates: ReadonlyMap<string, BreakDates> = new Map()
  const served = lasts.map((last) => {
    const text = sliding(last, discontinuities)
    const noted = noteStitches({ ...BOUNDS, track, stitches, segments: segmentsIn(text), endlist: false, dates })
    const stitched = stitchMediaPlaylist(parsedOf(text), { track: noted.track, dates: noted.dates, stitches, splice: { clipOf: () => clip, uriOf: ({ break: each, tail }) => `~ad/${each.id}/${tail}` }, assetOf: (stitch, want) => `~interstitial/${stitch}/${want === "list" ? "assets.json" : "master.m3u8"}` })
    track = stitched.track
    dates = stitched.dates
    return stitched.text
  })
  return { track, served }
}

const expectNumbersKept = (served: ReadonlyArray<string>) => {
  const known = new Map<number, number>()
  let sequence = 0
  served.forEach((text, reload) => {
    const now = Number(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/.exec(text)?.[1] ?? DISCONTINUITY_SEQUENCE_DEFAULT)
    expect(now, `reload ${reload}`).toBeGreaterThanOrEqual(sequence)
    sequence = now
    for (const { dsn, msn, tags } of numbered(text)) {
      expect(tags, `reload ${reload}: DISCONTINUITY tags on msn ${msn}`).toBeLessThanOrEqual(1)
      expect(dsn, `reload ${reload}: discontinuity number of msn ${msn}`).toBe(known.get(msn) ?? dsn)
      known.set(msn, dsn)
    }
  })
}

const returnsOf = (track: StitchTrack) => track.breaks.map(({ durations, first }) => ({ first, back: first + coverOf(durations, 10).replaced }))

describe("breaks across reloads", () => {
  it("DISCONTINUITY-SEQUENCE never decreases, and every segment keeps its number, as breaks are forgotten behind the window", () => {
    const { served, track } = reloaded([stitchOf({ at: 8, every: 30, duration: 10 })], range(1009, 1409))
    expectNumbersKept(served)
    expect(track.slid).toBeGreaterThan(0)
  })

  it("a break due at the previous break's return is skipped, so upstream plays at least one segment between breaks", () => {
    const { served, track } = reloaded([stitchOf({ at: 8, every: 11, duration: 10 })], range(1009, 1069))
    const breaks = returnsOf(track)
    expect(breaks.length).toBeGreaterThan(3)
    breaks.slice(1).forEach(({ first }, index) => expect(first).toBeGreaterThan(breaks[index]!.back))
    expectNumbersKept(served)
  })

  it("the next break of a pod, planned where the one before ends, starts on that one's return segment with one DISCONTINUITY between them", () => {
    const { served, track } = reloaded([stitchOf({ at: 8, duration: 8 }), stitchOf({ at: 16, duration: 8 })], range(1009, 1016))
    const [first, second] = track.breaks
    expect(second!.first).toBe(first!.first + first!.durations.length)
    const text = served.at(-1)!
    const listed = text.split("\n")
    const opened = listed.findIndex((line) => line.startsWith("~ad/1.0/segment-"))
    expect(listed.slice(listed.findLastIndex((line, at) => at < opened && !line.startsWith("#")) + 1, opened).filter((line) => line === "#EXT-X-DISCONTINUITY")).toHaveLength(1)
    expect(uris(text).filter((uri) => uri.startsWith("~ad/"))).toHaveLength(4)
    expectNumbersKept(served)
  })

  it("an upstream DISCONTINUITY on a break's first segment or its return is not doubled", () => {
    const { served } = reloaded([stitchOf({ at: 8, duration: 10 })], range(1009, 1040), new Set([1012, 1015]))
    expect(served[6]).toContain("~ad/0.0/")
    expectNumbersKept(served)
  })

  it("a reload gap longer than the window completes the break in progress and skips, rather than collapses, the breaks due during it", () => {
    const stitches = [stitchOf({ at: 8, every: 20, duration: 10 })]
    let track = emptyStitchTrack(1)
    for (const last of [1009, 1010, 1011, 1012, ...range(1030, 1090)]) track = noteStitches({ ...BOUNDS, track, stitches, segments: segmentsIn(sliding(last)), endlist: false }).track
    expect(track.breaks.map(({ first, id }) => [id, first])).toEqual(range(2, 16).map((k) => [`0.${k}`, 1012 + 5 * k]))
    expect(track.breaks.every(({ durations }) => durations.length === 3)).toBe(true)
  })
})
