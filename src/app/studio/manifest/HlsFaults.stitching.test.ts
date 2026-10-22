import { describe, expect, it } from "vitest"
import { type Encoded, type Infer, array, decodeOrThrow } from "beeframe/schema/Schema"
import { Fault, Stitch } from "beeframe/spec/media/Spec"
import { type BreakDates, DATES_KEPT, emptyStitchTrack, HORIZON, noteStitches } from "beeframe/breaks/Domain"
import { parsedOf, segmentsIn } from "beeframe/breaks/Hls"
import { stitchMediaPlaylist } from "beeframe/breaks/HlsStitch"
import { NOTHING_HELD } from "./Held.ts"
import { faultPlaylist } from "./HlsFaults.ts"
import { adFileOf } from "./Paths.ts"

const stitchOf = (fields: Encoded<typeof Stitch>) => decodeOrThrow(Stitch, fields)
const uris = (text: string) => text.split("\n").filter((line) => line !== "" && !line.startsWith("#"))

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

const clip = { stream: 0, codec: "avc1" as const, id: "2", resolution: { width: 1280, height: 720 }, codecs: "avc1.64001f", durations: [2, 2, 2, 2, 2, 2] }

/** The stitched copy of each load, as `beeframe/breaks` writes it before any fault is applied. */
const loadAll = (stitches: ReadonlyArray<Infer<typeof Stitch>>, firsts: ReadonlyArray<number>) => {
  let track = emptyStitchTrack(stitches.length)
  let dates: ReadonlyMap<string, BreakDates> = new Map()
  return firsts.map((first) => {
    const text = liveWindow(first)
    const noted = noteStitches({ horizon: HORIZON, datesKept: DATES_KEPT, anchor: undefined, ending: undefined, track, stitches, segments: segmentsIn(text), endlist: false, dates })
    const stitched = stitchMediaPlaylist(parsedOf(text), { track: noted.track, dates: noted.dates, stitches, splice: { clipOf: () => clip, uriOf: adFileOf }, assetOf: (stitch, want) => `~interstitial/${stitch}/${want === "list" ? "assets.json" : "master.m3u8"}` })
    track = stitched.track
    dates = stitched.dates
    return { first, ...stitched }
  })
}

/** Stitched copies come from `beeframe/breaks`; what a fault then does to one is this package's. */
describe("a fault over a stitched playlist", () => {
  it("drop-segment removes an ad slot but keeps its DISCONTINUITY and MAP; sequence-shift moves MEDIA-SEQUENCE only", () => {
    const stitches = [stitchOf({ at: 4, duration: 5 })]
    const { text } = loadAll(stitches, [100, 105, 108]).at(-1)!
    const faults = decodeOrThrow(array(Fault), [{ kind: "drop-segment", segment: 10 }, { kind: "sequence-shift", segment: 1, by: 5 }])
    const faulted = faultPlaylist({ text, faults, tracks: ["video"], msn0: { video: 100 }, held: NOTHING_HELD, now: 0, key: "k" })
    expect(uris(faulted.text)).not.toContain("segment-0-2-109.m4s")
    expect(uris(faulted.text)).toContain("segment-0-2-110.m4s")
    const lines = faulted.text.split("\n")
    expect(lines.slice(lines.indexOf("segment-0-2-110.m4s") - 4, lines.indexOf("segment-0-2-110.m4s"))).toEqual([
      "#EXT-X-DISCONTINUITY",
      `#EXT-X-MAP:URI="init-0-2.m4s"`,
      "#EXT-X-PROGRAM-DATE-TIME:2026-09-14T19:19:14.000Z",
      "#EXTINF:2,"
    ])
    expect(faulted.text).toContain("#EXT-X-MEDIA-SEQUENCE:113")
    expect(faulted.faults.map(({ kind }) => kind).sort()).toEqual(["drop-segment", "sequence-shift"])
  })
})
