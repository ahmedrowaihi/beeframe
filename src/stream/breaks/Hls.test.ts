import { describe, expect, it } from "vitest"
import { containerOf, groupsOf, kindOf, mapOf, mapTagAt, MASTER_TTL_MS, parsedOf, tracksOf, trimmedTo, ttlMsOf } from "./Hls.ts"

const FROM = new URL("https://cdn.example/live/hls/master.m3u8?token=t")


describe("tracksOf", () => {
  it("assigns master playlists to the tracks they carry", () => {
    const master = [
      "#EXTM3U",
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="en.m3u8?x=1"`,
      `#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"`,
      "hi.m3u8"
    ].join("\n")
    expect([...tracksOf(master, FROM)]).toEqual([
      ["https://cdn.example/live/hls/hi.m3u8", ["video"]],
      ["https://cdn.example/live/hls/en.m3u8", ["audio"]]
    ])
  })

  it("counts a muxed variant's AC-3, E-AC-3 or Opus as its audio", () => {
    for (const audio of ["ac-3", "ec-3", "opus", "mp4a.40.2"]) {
      const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64001f,${audio}"\nhi.m3u8`
      expect([...tracksOf(master, FROM)], audio).toEqual([["https://cdn.example/live/hls/hi.m3u8", ["video", "audio"]]])
    }
  })
})

describe("trimmedTo", () => {
  const vod = (count: number, extinf = 2) =>
    `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:${Math.ceil(extinf)}\n#EXT-X-MAP:URI="init.m4s"\n`
    + Array.from({ length: count }, (_, n) => `#EXTINF:${extinf.toFixed(3)},\nv${n + 1}.m4s\n`).join("")
    + "#EXT-X-ENDLIST\n"
  const uris = (text: string) => text.split("\n").filter((line) => line !== "" && !line.startsWith("#"))

  it("keeps whole segments covering the requested seconds, never fewer", () => {
    expect(uris(trimmedTo(vod(30), 6))).toEqual(["v1.m4s", "v2.m4s", "v3.m4s"])
    expect(uris(trimmedTo(vod(30), 5))).toEqual(["v1.m4s", "v2.m4s", "v3.m4s"])
    expect(uris(trimmedTo(vod(30), 2))).toEqual(["v1.m4s"])
  })

  it("ends the cut, since the playlist no longer ends where its own did", () => {
    const cut = trimmedTo(vod(30), 6)
    expect(cut.trimEnd().endsWith("#EXT-X-ENDLIST")).toBe(true)
    expect(cut.split("\n").filter((line) => line === "#EXT-X-ENDLIST")).toHaveLength(1)
    expect(cut.startsWith("#EXTM3U"), "the header did not survive the cut").toBe(true)
    expect(cut).toContain(`#EXT-X-MAP:URI="init.m4s"`)
    expect(cut).toContain("#EXT-X-TARGETDURATION:2")
  })

  it("returns a playlist no longer than the cut unchanged, and never cuts a master", () => {
    const short = vod(2)
    expect(trimmedTo(short, 6)).toBe(short)
    expect(trimmedTo(short, 600)).toBe(short)
    const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.4d401f"\nhi.m3u8\n`
    expect(trimmedTo(master, 1)).toBe(master)
  })

  it("keeps CRLF where the playlist used it, so the cut line is not the one odd ending", () => {
    expect(trimmedTo(vod(30).split("\n").join("\r\n"), 4).split("\n").filter((line) => line !== "" && !line.endsWith("\r")), "a line lost its carriage return").toEqual([])
  })
})

describe("policies", () => {
  it("a live playlist is cached for half a target duration, an ended one forever", () => {
    expect(ttlMsOf("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.ts", MASTER_TTL_MS)).toBe(3000)
    expect(ttlMsOf("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.ts\n#EXT-X-ENDLIST", MASTER_TTL_MS)).toBe(Infinity)
  })

  it("a live playlist without a target duration has no TTL to read", () => {
    expect(ttlMsOf("#EXTM3U\n#EXTINF:6,\na.ts", MASTER_TTL_MS)).toBeNull()
  })

  it("how long a master is cached is the deployment's, since a rendition list changes on its own schedule", () => {
    const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.4d401f"\nhi.m3u8\n`
    expect(ttlMsOf(master, MASTER_TTL_MS)).toBe(MASTER_TTL_MS)
    expect(ttlMsOf(master, 5000)).toBe(5000)
    expect(ttlMsOf("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.ts", 5000), "a media playlist took the master's age").toBe(3000)
  })

  it("classifies a playlist body", () => {
    expect(kindOf("\n#EXTM3U\n")).toBe("hls")
    expect(kindOf("\uFEFF#EXTM3U\n")).toBe("hls")
    expect(kindOf("\uFEFF\n  #EXTM3U\n")).toBe("hls")
    expect(kindOf(`<?xml version="1.0"?><MPD type="dynamic">`)).toBe("dash")
    expect(kindOf("<html>")).toBeNull()
  })
})

describe("groupsOf", () => {
  it("reads each segment's own EXTINF, and marks one that is not a non-negative decimal", () => {
    const groups = groupsOf(["#EXTINF:4.5,", "a.ts", "#EXTINF:-1,", "b.ts", "b2.ts", "#EXTINF:6.,", "c.ts", "#EXTINF:1e1,", "d.ts", "#EXTINF:1.2.3,", "e.ts"])
    expect(groups.map(({ extinf, timed }) => [extinf, timed])).toEqual([[4.5, true], [0, false], [0, false], [6, true], [0, false], [0, false]])
  })
})

describe("mapOf", () => {
  it("reads the URI and the BYTERANGE as a Range, and refuses one with no offset or no URI", () => {
    expect(mapOf(`#EXT-X-MAP:URI="init.mp4"`)).toEqual({ ok: true, value: { uri: "init.mp4", range: null } })
    expect(mapOf(`#EXT-X-MAP:URI="all.mp4",BYTERANGE="720@100"`)).toEqual({ ok: true, value: { uri: "all.mp4", range: "bytes=100-819" } })
    expect(mapOf(`#EXT-X-MAP:URI="all.mp4",BYTERANGE="720"`).ok).toBe(false)
    expect(mapOf(`#EXT-X-MAP:BYTERANGE="720@0"`).ok).toBe(false)
  })

  it("takes the map in force at a line", () => {
    const lines = [`#EXT-X-MAP:URI="a.mp4"\r`, "#EXTINF:2,", "1.m4s", `#EXT-X-MAP:URI="b.mp4"`, "#EXTINF:2,", "2.m4s"]
    expect([mapTagAt(lines, 0), mapTagAt(lines, 2), mapTagAt(lines, 5)]).toEqual([undefined, `#EXT-X-MAP:URI="a.mp4"`, `#EXT-X-MAP:URI="b.mp4"`])
  })
})

describe("containerOf", () => {
  it("is CMAF under an EXT-X-MAP or for segments that do not name themselves .ts", () => {
    expect(containerOf(parsedOf(`#EXTM3U\n#EXT-X-MAP:URI="i.mp4"\n#EXTINF:2,\n1.m4s\n`))).toBe("cmaf")
    expect(containerOf(parsedOf("#EXTM3U\n#EXTINF:2,\n1.ts?x=1\n"))).toBe("ts")
    expect(containerOf(parsedOf("#EXTM3U\n#EXTINF:2,\n1.aac\n"))).toBe("cmaf")
  })
})
