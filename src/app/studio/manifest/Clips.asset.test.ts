import { describe, expect, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { type AdAsset, clipFactsOf, clipFor, clipPlaylistsOf, type UpstreamRendition } from "./Clips.ts"
import { StreamSpec } from "beeframe/spec/media/Spec"

/**
 * An ad asset that is not this packager's output.
 *
 * It is the second adapter, and that is the point: with only `bundleAsset` behind `AdAsset` the seam is
 * hypothetical, and nothing proves the readers do not depend on packager's naming. This one names its
 * master `index.m3u8`, its renditions by directory rather than by a number in a filename, and its init
 * segments `videoinit.cmfv`.
 */
const MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara",DEFAULT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=640x360,AUDIO="audio"
v360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1280x720,AUDIO="audio"
v720/index.m3u8
`

const rung = (seconds: number, count: number) =>
  `#EXTM3U\n#EXT-X-TARGETDURATION:${Math.ceil(seconds)}\n#EXT-X-MAP:URI="videoinit.cmfv"\n` +
  Array.from({ length: count }, (_, n) => `#EXTINF:${seconds.toFixed(3)},\nv${n + 1}.cmfv\n`).join("") +
  "#EXT-X-ENDLIST\n"

const INITS = new Map([["v360", new Uint8Array([1, 2, 3])], ["v720", new Uint8Array([4, 5, 6])]])

const theirs: AdAsset = {
  manifest: (format) => (format === "hls" ? MASTER : ""),
  textAt: (name) => (name.endsWith(".m3u8") ? rung(2, 8) : ""),
  /** A directory, not a number in a filename — which the packager's regex could not have read. */
  idOf: (uri) => uri.split("/")[0]!,
  initOf: (id) => INITS.get(id) ?? null
}

/** Decoded rather than asserted: the spec's own defaults are what a stitch would actually carry. */
const stream = decodeOrThrow(StreamSpec, {})

describe("an ad asset this packager did not write", () => {
  it("names its renditions the way the asset does, not the way our filenames do", () => {
    const clips = clipPlaylistsOf([stream], [theirs])
    expect(clips.video.map((each) => each.id)).toEqual(["v360", "v720"])
    expect(clips.audio?.id).toBe("audio")
  })

  it("reads each rendition's resolution, codecs and cadence from the asset's own documents", () => {
    const clips = clipPlaylistsOf([stream], [theirs])
    expect(clips.video.map((each) => each.resolution?.height)).toEqual([360, 720])
    expect(clips.video[0]?.codecs).toBe("avc1.4d401f,mp4a.40.2")
    expect(clips.video[0]?.durations).toHaveLength(8)
    expect(clips.video[0]?.durations[0]).toBe(2)
  })

  it("picks the rendition nearest an upstream height, as it does for our own output", () => {
    const clips = clipPlaylistsOf([stream], [theirs])
    expect(clipFor(clips, "video", 700, "avc1")?.id).toBe("v720")
    expect(clipFor(clips, "video", 300, "avc1")?.id).toBe("v360")
    expect(clipFor(clips, "audio", null, "avc1")?.id).toBe("audio")
  })

  it("requests an init from the asset by the asset's own id, not by a name we construct", () => {
    const requested: Array<string> = []
    const watched: AdAsset = { ...theirs, initOf: (id) => (requested.push(id), null) }
    const upstream: UpstreamRendition = {
      name: "v720",
      kind: "video",
      container: "cmaf",
      height: 720,
      codecs: "avc1.640028",
      facts: { profile: null, level: null, resolution: null, frameRate: null, channels: null, audioCodec: null, timescale: null },
      extinfs: [2, 2, 2],
      target: 2
    }
    clipFactsOf([stream], [watched], clipPlaylistsOf([stream], [watched]), upstream)
    expect(requested, "the init was looked up by something other than the asset's id").toEqual(["v720"])
  })

  it("is read without the packager naming anything: no master.m3u8, no playlist-N, no init-N.m4s", () => {
    const requested: Array<string> = []
    const watched: AdAsset = { ...theirs, textAt: (name) => (requested.push(name), theirs.textAt(name)) }
    clipPlaylistsOf([stream], [watched])
    expect(requested).not.toContain("master.m3u8")
    expect(requested.every((name) => !/^playlist-\d+\.m3u8$/.test(name))).toBe(true)
    expect([...requested].sort()).toEqual(["audio/index.m3u8", "v360/index.m3u8", "v720/index.m3u8"])
  })
})
