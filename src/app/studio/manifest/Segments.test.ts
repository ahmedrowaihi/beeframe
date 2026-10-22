import { describe, expect, it } from "vitest"
import { parseHlsPlaylist } from "mediabunny"
import { createHash } from "node:crypto"
import { HORIZON } from "beeframe/breaks/Domain"
import { localOf } from "./Links.ts"
import { emptyRunSegments, noteSegments, type RunSegments, type Segmenting } from "./Segments.ts"

const tailOf = (id: string) => id.replace(/^~[0-9a-f]{10}\//, "")
const inOrder = (segments: ReadonlyMap<number, ReadonlyArray<string>>) => [...segments].sort(([a], [b]) => a - b).map(([, files]) => files.map(tailOf))
const noteParsed = (run: RunSegments, segmenting: Omit<Segmenting, "playlist">) => noteSegments(run, { ...segmenting, playlist: parseHlsPlaylist(segmenting.text) })
const pathOf = (url: URL) => localOf(url, false, (named) => createHash("sha256").update(`run_1 ${named}`).digest("hex").slice(0, 10)).path

describe("segment numbering", () => {
  const playlist = (msn: number, count: number) =>
    ["#EXTM3U", "#EXT-X-TARGETDURATION:2", `#EXT-X-MEDIA-SEQUENCE:${msn}`, ...Array.from({ length: count }, (_, i) => `#EXTINF:2,\ns-${msn + i}.ts`)].join("\n")

  it("counts n from the oldest segment of the run's first load, across reloads and renditions", () => {
    let run = emptyRunSegments()
    const hi = new URL("https://cdn.example/hi/index.m3u8")
    run = noteParsed(run, { tracks: ["video"], text: playlist(100, 3), from: hi, pathOf, horizon: HORIZON })
    run = noteParsed(run, { tracks: ["video"], text: playlist(102, 3), from: hi, pathOf, horizon: HORIZON })
    run = noteParsed(run, { tracks: ["video"], text: playlist(101, 2), from: new URL("https://cdn.example/lo/index.m3u8"), pathOf, horizon: HORIZON })
    expect(run.msn0).toEqual({ video: 100 })
    expect(inOrder(run.segments.video)).toEqual([["s-100.ts"], ["s-101.ts", "s-101.ts"], ["s-102.ts", "s-102.ts"], ["s-103.ts"], ["s-104.ts"]])
    expect(run.segments.video.get(2)![0]).not.toBe(run.segments.video.get(2)![1])
    expect(run.segments.audio.size).toBe(0)
  })

  it("RFC 8216bis 4.4.5.2: a delta update's first listed segment follows the skipped ones", () => {
    const delta = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=12\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-SKIP:SKIPPED-SEGMENTS=3\n#EXTINF:2,\ns103.m4s\n#EXTINF:2,\ns104.m4s\n#EXTINF:2,\ns105.m4s\n"
    const run = noteParsed({ ...emptyRunSegments(), msn0: { video: 100 } }, { tracks: ["video"], text: delta, from: new URL("https://cdn.example/hi/index.m3u8?_HLS_skip=YES"), pathOf, horizon: HORIZON })
    expect(run.segments.video.get(5)?.map(tailOf)).toEqual(["s104.m4s"])
  })

  it("a byte-range segment is its file plus its range", () => {
    const ranged = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000@0\nall.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000\nall.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000\nall.mp4\n"
    const run = noteParsed(emptyRunSegments(), { tracks: ["video"], text: ranged, from: new URL("https://cdn.example/v/index.m3u8"), pathOf, horizon: HORIZON })
    expect(inOrder(run.segments.video)).toEqual([["all.mp4#bytes=0-999"], ["all.mp4#bytes=1000-1999"], ["all.mp4#bytes=2000-2999"]])
  })

  it("RFC 8216bis 4.4.4.9: a part's byte range with no offset and no earlier range of its file names no bytes", () => {
    const unanchored = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART-INF:PART-TARGET=1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PART:DURATION=1,URI=\"all.mp4\",BYTERANGE=\"100\"\n#EXT-X-PART:DURATION=1,URI=\"all.mp4\",BYTERANGE=\"100@100\"\n"
    const run = noteParsed(emptyRunSegments(), { tracks: ["video"], text: unanchored, from: new URL("https://cdn.example/v/index.m3u8"), pathOf, horizon: HORIZON })
    expect(inOrder(run.segments.video)).toEqual([["all.mp4#bytes=100-199"]])
  })

  it("RFC 8216bis 4.4.4.9: parts and a preload hint belong to the segment they are part of, delta updates included", () => {
    const low = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:4",
      "#EXT-X-PART-INF:PART-TARGET=1",
      "#EXT-X-MEDIA-SEQUENCE:5590",
      "#EXTINF:4,",
      "5590.m4s",
      `#EXT-X-PART:DURATION=1,URI="5591.0.m4s"`,
      `#EXT-X-PART:DURATION=1,URI="5591.1.m4s"`,
      "#EXTINF:4,",
      "5591.m4s",
      `#EXT-X-PART:DURATION=1,URI="all.mp4",BYTERANGE="100@0"`,
      `#EXT-X-PART:DURATION=1,URI="all.mp4",BYTERANGE="100"`,
      `#EXT-X-PRELOAD-HINT:TYPE=PART,URI="all.mp4",BYTERANGE-START=200`,
      ""
    ].join("\n")
    let run = noteParsed(emptyRunSegments(), { tracks: ["video"], text: low, from: new URL("https://cdn.example/hi/index.m3u8"), pathOf, horizon: HORIZON })
    expect(inOrder(run.segments.video)).toEqual([
      ["5590.m4s"],
      ["5591.0.m4s", "5591.1.m4s", "5591.m4s"],
      ["all.mp4#bytes=0-99", "all.mp4#bytes=100-199", "all.mp4#bytes=200-"]
    ])
    const delta = low.replace("#EXT-X-MEDIA-SEQUENCE:5590", "#EXT-X-MEDIA-SEQUENCE:5590\n#EXT-X-SKIP:SKIPPED-SEGMENTS=1").replace("#EXTINF:4,\n5590.m4s\n", "")
      .replace(`#EXT-X-PRELOAD-HINT:TYPE=PART,URI="all.mp4",BYTERANGE-START=200`, `#EXTINF:4,\nall.mp4\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="5593.0.m4s"`)
    run = noteParsed(run, { tracks: ["video"], text: delta, from: new URL("https://cdn.example/hi/index.m3u8?_HLS_skip=YES"), pathOf, horizon: HORIZON })
    expect(run.segments.video.get(3)?.map(tailOf)).toContain("all.mp4")
    expect(run.segments.video.get(4)?.map(tailOf)).toEqual(["5593.0.m4s"])
  })

  it("forgets segments that slid out of the window, keeping a horizon", () => {
    const url = new URL("https://cdn.example/hi/index.m3u8")
    const slid = (horizon: number) => {
      let run = emptyRunSegments()
      for (let msn = 100; msn < 1100; msn++) run = noteParsed(run, { tracks: ["video"], text: playlist(msn, 5), from: url, pathOf, horizon })
      return run
    }
    const run = slid(HORIZON)
    expect(run.segments.video.size).toBeLessThanOrEqual(5 + HORIZON + 1)
    expect(run.segments.video.get(1004)?.map(tailOf)).toEqual(["s-1103.ts"])

    expect(slid(4).segments.video.size, "a smaller horizon kept as much as the default").toBeLessThan(run.segments.video.size)
    expect(slid(500).segments.video.size, "a larger horizon kept no more than the default").toBeGreaterThan(run.segments.video.size)
  })
})
