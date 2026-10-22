import { describe, expect, it } from "vitest"
import { getInitSegmentTracks, parseHlsPlaylist } from "mediabunny"
import { readFileSync } from "node:fs"
import { segmentsIn } from "beeframe/breaks/Hls"
import { clipCodecOf, clipFor, type ClipPlaylist, factsOf, unmatchedOf, withClipCodecs } from "./Clips.ts"

const fixtureUrl = (name: string) => new URL(`fixtures/${name}`, import.meta.resolve("beeframe/breaks/Hls"))
const fixture = (name: string) => readFileSync(fixtureUrl(name), "utf8")
const bytes = (name: string) => new Uint8Array(readFileSync(fixtureUrl(name)))
const extinfs = (text: string) => segmentsIn(text).map(({ extinf }) => extinf)
const clipVideo = extinfs(fixture("clip-video.m3u8"))
const clipAudio = extinfs(fixture("clip-audio.m3u8"))

describe("upstream facts", () => {
  it("reads profile, level, resolution and frame rate from CODECS and timescale and channels from the init", () => {
    expect(factsOf({ kind: "video", codecs: "mp4a.40.2,avc1.42C01F", resolution: { width: 1280, height: 720 }, frameRate: 25, init: bytes("usp-video-init.mp4") })).toEqual({
      profile: "avc Constrained Baseline", level: "3.1", resolution: "1280x720", frameRate: "25", channels: null, audioCodec: null, timescale: "600"
    })
    expect(factsOf({ kind: "audio", codecs: "mp4a.40.2,avc1.42C01F", resolution: null, frameRate: null, init: bytes("usp-audio-init.mp4") })).toMatchObject({ channels: "1", audioCodec: "mp4a.40.2", timescale: "48000" })
    expect(getInitSegmentTracks(bytes("shaka-audio-init.mp4"))).toEqual([{ trackId: 1, handler: "soun", timescale: 48000, channels: 2, editMediaTime: 0 }])
    expect(factsOf({ kind: "video", codecs: "hvc1.1.6.L93.b0", resolution: null, frameRate: "30000:1001", init: null })).toMatchObject({ profile: "hevc 1", level: "3.1", frameRate: "29.97" })
    expect(factsOf({ kind: "video", codecs: "av01.0.05M.08", resolution: null, frameRate: null, init: null })).toMatchObject({ profile: "av01 0", level: "3.1" })
  })
})

describe("a clip per codec family", () => {
  const master = fixture("shaka-master.m3u8")
  const playlist = (stream: number, codec: ClipPlaylist["codec"], id: string, height: number, codecs: string): ClipPlaylist =>
    ({ stream, codec, id, resolution: { width: Math.round((height * 16) / 9), height }, codecs, durations: clipVideo })
  const clips = {
    video: [
      playlist(0, "avc1", "1", 360, "avc1.64001e,mp4a.40.2"),
      playlist(0, "avc1", "2", 720, "avc1.64001f,mp4a.40.2"),
      playlist(1, "hvc1", "1", 360, "hvc1.1.6.L90.B0,mp4a.40.2"),
      playlist(1, "hvc1", "2", 720, "hvc1.1.6.L93.B0,mp4a.40.2"),
      playlist(2, "av01", "1", 360, "av01.0.04M.08,mp4a.40.2"),
      playlist(2, "av01", "2", 720, "av01.0.05M.08,mp4a.40.2")
    ],
    audio: { ...playlist(0, "avc1", "3", 0, "avc1.64001f,mp4a.40.2"), resolution: null, durations: clipAudio }
  }

  it("each Shaka rendition plays its own family's clip at the nearest height; VP9, Opus, AC-3 and FLAC renditions are left as upstream sent them", () => {
    const parsed = parseHlsPlaylist(master)
    if (parsed.kind !== "master") throw new Error("not a master")
    const chosen = new Map(parsed.variants.map(({ codecs, resolution, uri }) => {
      if (unmatchedOf("video", codecs) !== null) return [uri, "skipped"]
      const picked = clipFor(clips, "video", resolution?.height ?? null, clipCodecOf(codecs))!
      return [uri, `${picked.codec} ${picked.resolution!.height}`]
    }))
    expect(Object.fromEntries(chosen)).toEqual({
      "stream_1.m3u8": "avc1 720",
      "stream_3.m3u8": "avc1 360",
      "stream_11.m3u8": "skipped",
      "stream_10.m3u8": "skipped",
      "stream_5.m3u8": "hvc1 720",
      "stream_6.m3u8": "hvc1 360",
      "stream_9.m3u8": "av01 720",
      "stream_0.m3u8": "av01 360"
    })
    expect(clipFor(clips, "audio", null, "av01")).toBe(clips.audio)
    expect(Object.fromEntries(parsed.media.map(({ groupId }) => [groupId, unmatchedOf("audio", parsed.variants.find(({ audioGroup }) => audioGroup === groupId)!.codecs)]))).toEqual({ aac: null, opus: "opus is not AAC, the clip's audio", ac3: "ac-3 is not AAC, the clip's audio", flac: "flac is not AAC, the clip's audio" })
    expect(unmatchedOf("muxed", "avc1.64001f,ac-3")).toMatch(/not AAC/)
    expect(unmatchedOf("video", null)).toBeNull()
  })

  it("a clip that states no height ranks as UNKNOWN_HEIGHT, not as the shortest", () => {
    const unsized = { ...playlist(0, "avc1", "0", 0, "avc1.64001f,mp4a.40.2"), resolution: null }
    expect(clipFor({ video: [playlist(0, "avc1", "1", 360, "avc1.64001e,mp4a.40.2"), unsized], audio: null }, "video", 1080, "avc1")?.id).toBe("0")
    expect(clipFor({ video: [unsized, playlist(0, "avc1", "1", 360, "avc1.64001e,mp4a.40.2")], audio: null }, "video", 360, "avc1")?.id).toBe("1")
  })

  it("the master's CODECS gains each clip codec in a family the variant already lists, and never another family's", () => {
    const served = withClipCodecs(master, [clips])
    const codecsOf = (text: string) => text.split("\n").filter((line) => line.startsWith("#EXT-X-STREAM-INF:")).map((line) => /CODECS="([^"]*)"/.exec(line)![1])
    expect(Object.fromEntries(codecsOf(master).map((before, index) => [before, codecsOf(served)[index]]).filter(([before, after]) => before !== after))).toEqual(Object.fromEntries(["mp4a.40.2", "ac-3", "flac", "opus"].flatMap((audio) => [
      [`avc1.42c01f,${audio}`, `avc1.42c01f,${audio},avc1.64001f`],
      [`avc1.42c01e,${audio}`, `avc1.42c01e,${audio},avc1.64001e`]
    ])))
    expect(withClipCodecs(served, [clips])).toBe(served)
    expect(served.split("\n").filter((line) => !line.startsWith("#EXT-X-STREAM-INF:"))).toEqual(master.split("\n").filter((line) => !line.startsWith("#EXT-X-STREAM-INF:")))
  })
})
