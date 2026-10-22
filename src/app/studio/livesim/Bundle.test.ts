import { assert, describe, it } from "vitest"
import { type Bundle, BUNDLE_NAMING, bundleFileOf, segmentsOf } from "./Bundle.ts"

describe("bundleFileOf", () => {
  it("reads back every name BUNDLE_NAMING writes and nothing else", () => {
    assert.deepStrictEqual(bundleFileOf(BUNDLE_NAMING.playlist("3")), { kind: "playlist", rendition: "3" })
    assert.deepStrictEqual(bundleFileOf(BUNDLE_NAMING.init("2", undefined)), { kind: "init", rendition: "2" })
    assert.deepStrictEqual(bundleFileOf(BUNDLE_NAMING.segment("1", 42, "vtt")), { kind: "segment", rendition: "1", n: 42, extension: "vtt" })
    for (const other of ["master.m3u8", "segments-2.mp4", "~ad/segment-1-2.m4s", "segment-1-$Number$.m4s", "playlist-1.m3u8?x=1"]) {
      assert.isUndefined(bundleFileOf(other))
    }
  })
})

const bundleOf = (texts: Record<string, string>): Bundle => ({
  files: new Map(Object.entries(texts).map(([name, text]) => [name, { bytes: new TextEncoder().encode(text), etag: name }])),
  parts: new Map(),
  clearKeys: {},
  cadence: { segmentSeconds: 2, partSeconds: null }, index: { stream: "bundle", renditions: [] }, protection: undefined, subtitles: undefined
})

const playlist = (id: number, count: number) =>
  ["#EXTM3U", ...Array.from({ length: count }, (_, n) => `#EXTINF:2,\nsegment-${id}-${n + 1}.m4s`), "#EXT-X-ENDLIST"].join("\n")

describe("segmentsOf", () => {
  const demuxed = bundleOf({
    "master.m3u8": [
      "#EXTM3U",
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",URI="playlist-3.m3u8"`,
      `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="s",URI="playlist-4.m3u8"`,
      `#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64001e,mp4a.40.2",AUDIO="a"`,
      "playlist-1.m3u8",
      `#EXT-X-STREAM-INF:BANDWIDTH=2,CODECS="avc1.64001f,mp4a.40.2",AUDIO="a"`,
      "playlist-2.m3u8"
    ].join("\n"),
    "playlist-1.m3u8": playlist(1, 3),
    "playlist-2.m3u8": playlist(2, 3),
    "playlist-3.m3u8": playlist(3, 4),
    "playlist-4.m3u8": playlist(4, 9)
  })

  it("groups segment n of every video rendition", () =>
    assert.deepStrictEqual(segmentsOf(demuxed, "video"), [
      ["segment-1-1.m4s", "segment-2-1.m4s"],
      ["segment-1-2.m4s", "segment-2-2.m4s"],
      ["segment-1-3.m4s", "segment-2-3.m4s"]
    ]))

  it("counts audio on its own, without subtitles", () =>
    assert.deepStrictEqual(segmentsOf(demuxed, "audio").flat(), ["segment-3-1.m4s", "segment-3-2.m4s", "segment-3-3.m4s", "segment-3-4.m4s"]))

  it("a muxed variant is both tracks; an audio-only one is no video", () => {
    const muxed = bundleOf({
      "master.m3u8": `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="hvc1.1.6.L63.90,mp4a.40.2"\nplaylist-1.m3u8`,
      "playlist-1.m3u8": playlist(1, 2)
    })
    assert.deepStrictEqual(segmentsOf(muxed, "audio"), segmentsOf(muxed, "video"))
    const audioOnly = bundleOf({
      "master.m3u8": `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="mp4a.40.2"\nplaylist-1.m3u8`,
      "playlist-1.m3u8": playlist(1, 2)
    })
    assert.deepStrictEqual(segmentsOf(audioOnly, "video"), [])
    assert.strictEqual(segmentsOf(audioOnly, "audio").length, 2)
  })
})
