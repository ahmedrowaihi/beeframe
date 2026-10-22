import { type Json } from "beeframe/base/Json"
import { describe, expect, it } from "vitest"
import { decodeOrThrow, array } from "beeframe/schema/Schema"
import { Fault } from "beeframe/spec/media/Spec"
import { type Held, NOTHING_HELD } from "./Held.ts"
import { targetDurationOf } from "beeframe/breaks/Hls"
import { parseHlsPlaylist } from "mediabunny"
import { faultPlaylist, hlsRefusals } from "./HlsFaults.ts"
import { unshifted } from "./Links.ts"

const uris = (playlist: string) => playlist.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"))

const LIVE = [
  "#EXTM3U",
  "#EXT-X-VERSION:4",
  "## Created with Unified Streaming Platform (version=1.15.13-32113)",
  "#EXT-X-MEDIA-SEQUENCE:100",
  "#EXT-X-DISCONTINUITY-SEQUENCE:7",
  "#EXT-X-INDEPENDENT-SEGMENTS",
  "#EXT-X-TARGETDURATION:3",
  "#USP-X-TIMESTAMP-MAP:MPEGTS=900000,LOCAL=2026-09-14T15:50:20.160000Z",
  "#EXT-X-PROGRAM-DATE-TIME:2026-09-14T15:50:20.160000Z",
  "#EXTINF:1.92, no desc",
  "s-100.ts",
  `#EXT-X-DATERANGE:ID="ad",START-DATE="2026-09-14T15:50:22Z",PLANNED-DURATION=38.4`,
  "#EXT-X-CUE-OUT:38.4",
  "#EXT-X-DISCONTINUITY",
  "#EXT-X-PROGRAM-DATE-TIME:2026-09-14T15:50:22.080000Z",
  "#EXTINF:1.92, no desc",
  "s-101.ts",
  "#EXTINF:1.92, no desc",
  "s-102.ts",
  ""
]

const crlf = (lines: ReadonlyArray<string>) => lines.join("\r\n")
const faultsOf = (input: Json) => decodeOrThrow(array(Fault), input)
const applied = (faults: ReadonlyArray<Json>, text = crlf(LIVE), held: Held = NOTHING_HELD, now = 0, key = "k") =>
  faultPlaylist({ text, faults: faultsOf(faults), tracks: ["video"], msn0: { video: 100 }, held, now, key })
const edited = (edit: (lines: Array<string>) => void) => {
  const lines = [...LIVE]
  edit(lines)
  return crlf(lines)
}
const at = (line: string) => LIVE.indexOf(line)
const windowOf = (msn: number, count = 3) =>
  ["#EXTM3U", "#EXT-X-TARGETDURATION:2", `#EXT-X-MEDIA-SEQUENCE:${msn}`, ...Array.from({ length: count }, (_, i) => `#EXTINF:2,\ns-${msn + i}.ts`), ""].join("\n")


describe("policies", () => {
  it("maps _HLS_msn back to upstream's numbering and keeps every other byte of the query", () => {
    expect(unshifted(new URL("https://cdn.example/i.m3u8?a=%2F&_HLS_msn=1005&_HLS_part=2"), 1000).href).toBe("https://cdn.example/i.m3u8?a=%2F&_HLS_msn=5&_HLS_part=2")
    expect(applied([{ kind: "sequence-shift", segment: 3, by: 5 }]).shift).toBe(5)
  })
})

describe("faultPlaylist", () => {
  it("passes the playlist through untouched without a playlist fault for its track", () => {
    const text = crlf(LIVE)
    expect(applied([], text)).toEqual({ text, faults: [], held: NOTHING_HELD, shift: 0 })
    expect(applied([{ kind: "status", status: 404, segment: 2 }, { kind: "drop-segment", segment: 2, track: "audio" }], text).text).toBe(text)
  })

  it("drop-segment removes the segment's own lines, keeps tags that may apply beyond it, and leaves EXT-X-MEDIA-SEQUENCE", () => {
    const result = applied([{ kind: "drop-segment", segment: 2 }])
    expect(result.text).toBe(edited((lines) => lines.splice(at("#EXT-X-PROGRAM-DATE-TIME:2026-09-14T15:50:22.080000Z"), 3)))
    expect(result.faults).toMatchObject([{ kind: "drop-segment", segment: 2 }])
    expect(applied([{ kind: "drop-segment", segment: 4 }]).faults).toEqual([])
  })

  it("gap tags the segment with EXT-X-GAP; missing-segment leaves the playlist as it is", () => {
    expect(applied([{ kind: "gap", segment: 3 }]).text).toBe(edited((lines) => lines.splice(at("s-102.ts"), 0, "#EXT-X-GAP")))
    expect(applied([{ kind: "missing-segment", segment: 3 }])).toMatchObject({ text: crlf(LIVE), faults: [] })
  })

  it("sequence-shift moves EXT-X-MEDIA-SEQUENCE once segment n is listed, never below zero", () => {
    expect(applied([{ kind: "sequence-shift", segment: 3, by: 5 }]).text).toBe(edited((lines) => (lines[at("#EXT-X-MEDIA-SEQUENCE:100")] = "#EXT-X-MEDIA-SEQUENCE:105")))
    expect(applied([{ kind: "sequence-shift", segment: 4, by: 5 }]).faults).toEqual([])
    expect(applied([{ kind: "sequence-shift", segment: 1, by: -200 }]).text).toContain("\r\n#EXT-X-MEDIA-SEQUENCE:0\r\n")
    const implicit = faultPlaylist({ text: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.ts\n", faults: faultsOf([{ kind: "sequence-shift", segment: 1, by: 3 }]), tracks: ["video"], msn0: { video: 0 }, held: NOTHING_HELD, now: 0, key: "k" })
    expect(implicit.text).toBe("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.ts\n")
  })

  it("hide-discontinuity removes EXT-X-DISCONTINUITY but not EXT-X-DISCONTINUITY-SEQUENCE", () => {
    expect(applied([{ kind: "hide-discontinuity" }]).text).toBe(edited((lines) => lines.splice(at("#EXT-X-DISCONTINUITY"), 1)))
  })

  it("extinf scales one segment's duration or all of them, keeping the stream", () => {
    expect(applied([{ kind: "extinf", segment: 2, factor: 2 }]).text).toBe(edited((lines) => (lines[at("s-101.ts") - 1] = "#EXTINF:3.84, no desc")))
    expect(applied([{ kind: "extinf", factor: 0.5 }]).text).toBe(crlf(LIVE.map((line) => (line.startsWith("#EXTINF:") ? "#EXTINF:0.96, no desc" : line))))
  })

  it("endlist-remove strips EXT-X-ENDLIST; endlist-early ends after segment n and holds that playlist for the run", () => {
    const vod = crlf([...LIVE.slice(0, -1), "#EXT-X-ENDLIST", ""])
    expect(applied([{ kind: "endlist-remove" }], vod).text).toBe(crlf(LIVE))

    const early = applied([{ kind: "endlist-early", segment: 2 }])
    expect(early.text).toBe(crlf([...LIVE.slice(0, at("s-101.ts") + 1), "#EXT-X-ENDLIST", ""]))
    const later = edited((lines) => {
      lines[at("#EXT-X-MEDIA-SEQUENCE:100")] = "#EXT-X-MEDIA-SEQUENCE:101"
      lines.splice(at("s-102.ts") + 1, 0, "#EXTINF:1.92, no desc", "s-103.ts")
    })
    expect(applied([{ kind: "endlist-early", segment: 2 }], later, early.held)).toEqual({ text: early.text, faults: early.faults, held: early.held })
    expect(applied([{ kind: "endlist-early" }]).text).toBe(crlf([...LIVE.slice(0, -1), "#EXT-X-ENDLIST", ""]))
  })

  it("endlist-early ends every variant of the track at the same segment", () => {
    const fault = [{ kind: "endlist-early" }]
    const hi = applied(fault, windowOf(100), NOTHING_HELD, 0, "hi")
    expect(hi.held.ended.video).toMatchObject({ at: 3 })
    const lo = applied(fault, windowOf(101, 4), hi.held, 1000, "lo")
    expect(uris(lo.text)).toEqual(["s-101.ts", "s-102.ts"])
    expect(lo.text).toContain("#EXT-X-ENDLIST")
    expect(applied(fault, windowOf(103, 4), lo.held, 2000, "lo").text).toBe(lo.text)
  })

  it("stale-playlist freezes the copy served when segment n is listed for `seconds`, then follows upstream for good", () => {
    const fault = [{ kind: "stale-playlist", segment: 3, seconds: 4 }]
    const first = applied(fault, crlf(LIVE), NOTHING_HELD, 1000)
    expect(first).toMatchObject({ text: crlf(LIVE), faults: [], held: { stale: { video: { until: 5000 } } } })
    const moved = crlf([...LIVE.slice(0, -1), "#EXTINF:1.92, no desc", "s-103.ts", ""])
    expect(applied(fault, moved, first.held, 4999)).toMatchObject({ text: crlf(LIVE), faults: [{ kind: "stale-playlist" }] })
    const resumed = applied(fault, moved, first.held, 5000)
    expect(resumed).toMatchObject({ text: moved, faults: [], held: { stale: { video: "done" } } })
    expect(applied(fault, moved, resumed.held, 6000)).toMatchObject({ text: moved, held: resumed.held })
    expect(applied([{ kind: "stale-playlist", segment: 4, seconds: 4 }]).held).toBe(NOTHING_HELD)
  })

  it("stale-playlist freezes the track: a variant first loaded during the freeze is cut where the track froze, then held", () => {
    const fault = [{ kind: "stale-playlist", segment: 1, seconds: 4 }]
    const hi = applied(fault, windowOf(100), NOTHING_HELD, 1000, "hi")
    expect(hi.held.stale.video).toMatchObject({ at: 3, until: 5000 })
    const lo = applied(fault, windowOf(101), hi.held, 2000, "lo")
    expect(uris(lo.text)).toEqual(["s-101.ts", "s-102.ts"])
    expect(lo.faults).toMatchObject([{ kind: "stale-playlist" }])
    expect(applied(fault, windowOf(102), lo.held, 3000, "lo").text).toBe(lo.text)
    expect(applied(fault, windowOf(102), lo.held, 5000, "lo")).toMatchObject({ text: windowOf(102), held: { stale: { video: "done" } } })
  })

  it("records every fault that changed one playlist, and a held copy carries the hold's fault with them", () => {
    expect(applied([{ kind: "sequence-shift", segment: 3, by: 5 }, { kind: "extinf", factor: 2 }]).faults.map((f) => f.kind)).toEqual(["sequence-shift", "extinf"])
    const faults = [{ kind: "stale-playlist", segment: 3, seconds: 4 }, { kind: "hide-discontinuity" }]
    const first = applied(faults, crlf(LIVE), NOTHING_HELD, 1000)
    expect(first.faults.map((f) => f.kind)).toEqual(["hide-discontinuity"])
    expect(applied(faults, crlf(LIVE), first.held, 2000).faults.map((f) => f.kind)).toEqual(["stale-playlist", "hide-discontinuity"])
  })

  it("the same run state and upstream window give the same output", () => {
    const faults = [{ kind: "drop-segment", segment: 1 }, { kind: "gap", segment: 2 }, { kind: "extinf", factor: 1.5 }, { kind: "sequence-shift", segment: 1, by: -1 }]
    expect(applied(faults)).toEqual(applied(faults))
    expect(targetDurationOf(applied(faults).text)).toBe(3)
  })
})

describe("drop-segment and what a playlist's own addressing makes of it", () => {
  /** RFC 8216bis 4.4.5.2: the skipped segments still count, so segment 5 of a delta update is its second listed one. */
  it("drops the right segment of a delta update, counting the ones it skipped", () => {
    const delta = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=12\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-SKIP:SKIPPED-SEGMENTS=3\n#EXTINF:2,\ns103.m4s\n#EXTINF:2,\ns104.m4s\n#EXTINF:2,\ns105.m4s\n"
    const dropped = faultPlaylist({ text: delta, faults: faultsOf([{ kind: "drop-segment", segment: 5 }]), tracks: ["video"], msn0: { video: 100 }, held: NOTHING_HELD, now: 0, key: "k" })
    expect(uris(dropped.text)).toEqual(["s103.m4s", "s105.m4s"])
  })

  it("states the next segment's own offset when the dropped one carried it", () => {
    const ranged = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000@0\nall.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000\nall.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000\nall.mp4\n"
    const { text } = faultPlaylist({ text: ranged, faults: faultsOf([{ kind: "drop-segment", segment: 2 }]), tracks: ["video"], msn0: { video: 0 }, held: NOTHING_HELD, now: 0, key: "k" })
    expect(text).toBe("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000@0\nall.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000@2000\nall.mp4\n")
  })
})

describe("hlsRefusals", () => {
  const live = parseHlsPlaylist("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns-1.m4s\n")
  const vod = parseHlsPlaylist("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns-1.m4s\n#EXT-X-ENDLIST\n")
  const stale = (track: string) => faultsOf([{ kind: "stale-playlist", segment: 1, seconds: 4, track }])

  it("refuses a stale-playlist by the playlist of the track it names", () => {
    expect(hlsRefusals({ video: live, audio: vod }, stale("video"))).toEqual([])
    expect(hlsRefusals({ video: live, audio: vod }, stale("audio"))).toEqual(["stale-playlist: the audio playlist is VOD (EXT-X-ENDLIST), and a VOD playlist is never reloaded"])
    expect(hlsRefusals({ video: live }, stale("audio"))).toEqual(["stale-playlist: the master lists no audio playlist to reload"])
  })

  it("carries every other playlist fault on any playlist", () => {
    expect(hlsRefusals({}, faultsOf([{ kind: "drop-segment", segment: 1 }, { kind: "endlist-remove" }, { kind: "hide-discontinuity" }]))).toEqual([])
  })
})
