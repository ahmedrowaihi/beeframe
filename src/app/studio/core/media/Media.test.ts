import { afterAll, assert, describe, it } from "vitest"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { ran } from "beeframe/gen/Testing"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input, iterateIsobmffBoxes } from "mediabunny"
import { coreOptionsAt } from "../platform/Options.ts"
import { mediaBuildsOf } from "./Builds.ts"
import { type Bundle, segmentsOf, textOf } from "beeframe/studio/livesim/Bundle"
import { AVAILABILITY_START } from "beeframe/studio/livesim/Clock"
import { liveAt } from "beeframe/studio/livesim/Live"
import { StreamSpec } from "beeframe/spec/media/Spec"
import { playlistsIn } from "beeframe/breaks/Hls"

const media = mediaBuildsOf(coreOptionsAt({ dataDir: "./data", assetsDir: "./assets", cacheDir: "./cache" }).media)

const build = (input: Encoded<typeof StreamSpec>) => ran(media.builds.build(decodeOrThrow(StreamSpec, { renditions: ["360p"], ...input })))

const hls = (bundle: Bundle) => textOf(bundle, "master.m3u8")
const mpd = (bundle: Bundle) => textOf(bundle, "master.mpd")
const names = (bundle: Bundle) => [...bundle.files.keys()]
const latin = (bundle: Bundle, name: string) => Buffer.from(bundle.files.get(name)!.bytes).toString("latin1")
const lastVideoSegment = (bundle: Bundle) => segmentsOf(bundle, "video").at(-1)![0]!
const frameSeconds = async (bundle: Bundle) => {
  const seconds: Array<number> = []
  for (const [segment] of segmentsOf(bundle, "video")) {
    using initInput = new Input({ source: new BufferSource(bundle.files.get(segment!.replace(/^segment-(\d+)-\d+/, "init-$1"))!.bytes), formats: ALL_FORMATS })
    using input = new Input({ source: new BufferSource(bundle.files.get(segment!)!.bytes), formats: ALL_FORMATS, initInput })
    for await (const packet of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) seconds.push(Number(packet.duration.toFixed(5)))
  }
  return seconds
}

describe("media builds", () => {
  afterAll(() => media.close())
  const test = (name: string, self: () => Promise<void>) => it(name, self, 600_000)

  test("codec is declared in both manifests", async () => {
    assert.match(hls(await build({ codec: "hvc1" })), /CODECS="hvc1\./)
    assert.match(mpd(await build({ codec: "av01", renditions: ["720p"] })), /codecs="av01\./)
    assert.match(hls(await build({})), /CODECS="avc1\./)
  })

  test("two renditions are two variants cut at the same boundaries", async () => {
    const bundle = await build({ renditions: ["360p", "720p"] })
    assert.match(hls(bundle), /RESOLUTION=640x360/)
    assert.match(hls(bundle), /RESOLUTION=1280x720/)
    assert.isTrue(segmentsOf(bundle, "video").every((segment) => segment.length === 2))
  })

  test("audio layouts", async () => {
    const demuxed = await build({ audio: "demuxed" })
    assert.match(hls(demuxed), /TYPE=AUDIO/)
    assert.notDeepEqual(segmentsOf(demuxed, "audio"), segmentsOf(demuxed, "video"))

    const muxed = await build({ audio: "muxed" })
    assert.notMatch(hls(muxed), /TYPE=AUDIO/)
    assert.deepStrictEqual(segmentsOf(muxed, "audio"), segmentsOf(muxed, "video"))

    const videoOnly = await build({ audio: "video-only" })
    assert.deepStrictEqual(segmentsOf(videoOnly, "audio"), [])
    assert.notMatch(hls(videoOnly), /mp4a/)

    const audioOnly = await build({ audio: "audio-only" })
    assert.deepStrictEqual(segmentsOf(audioOnly, "video"), [])
    assert.isAbove(segmentsOf(audioOnly, "audio").length, 10)
  })

  test("frame rate reaches the manifest, and vfr comes from its asset", async () => {
    assert.deepStrictEqual(new Set(await frameSeconds(await build({ frameRate: "50", renditions: ["720p"] }))), new Set([0.02]))
    assert.isTrue((await frameSeconds(await build({ frameRate: "24000:1001", renditions: ["720p"] }))).every((s) => Math.abs(s - 1001 / 24000) < 1e-4))
    assert.isAbove(new Set(await frameSeconds(await build({ frameRate: "vfr" }))).size, 1)
  })

  test("at 23.976 fps, 4 s segments are about 4 s: the encode puts a key frame every segment, not every 2 s", async () => {
    const bundle = await build({ frameRate: "24000:1001", segmentSeconds: 4, renditions: ["144p"], audio: "video-only" })
    const playlist = textOf(bundle, playlistsIn(hls(bundle), "video")[0]!)
    const extinfs = [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map(([, seconds]) => Number(seconds))
    assert.isAbove(extinfs.length, 10)
    assert.isTrue(extinfs.slice(0, -1).every((seconds) => Math.abs(seconds - 4) < 0.05), extinfs.join())
    assert.include(playlist, "#EXT-X-TARGETDURATION:4\n")
    assert.isTrue(extinfs.every((seconds) => Math.round(seconds) <= 4), extinfs.join())
  })

  test("dynamic range is signalled", async () => {
    const hdr10 = await build({ dynamicRange: "hdr10", renditions: ["720p"] })
    assert.match(hls(hdr10), /VIDEO-RANGE=PQ/)
    assert.match(mpd(hdr10), /TransferCharacteristics" value="16"/)
    assert.match(hls(await build({ dynamicRange: "hlg", renditions: ["720p"] })), /VIDEO-RANGE=HLG/)
    assert.notMatch(hls(await build({})), /VIDEO-RANGE=PQ|VIDEO-RANGE=HLG/)
  })

  test("addressing layouts", async () => {
    const indexed = await build({ addressing: "byterange-indexed" })
    assert.match(mpd(indexed), /indexRange=/)
    assert.isTrue(names(indexed).some((name) => name.startsWith("segments-")))
    const listed = await build({ addressing: "byterange-listed" })
    assert.match(hls(listed) + textOf(listed, segmentsOf(listed, "video")[0]![0]!.replace(/^segments-(\d+).*/, "playlist-$1.m3u8")), /BYTERANGE/)
    assert.strictEqual(segmentsOf(listed, "video").length, 1)
  })

  test("each drm system signals its own id; clearkey exposes its key", async () => {
    const clearkey = await build({ drm: { system: "clearkey" } })
    assert.match(mpd(clearkey), /1077efec-c0b2-4d02-ace3-3c1e52e2fb4b/)
    assert.deepStrictEqual(clearkey.clearKeys, { "101112131415161718191a1b1c1d1e1f": "202122232425262728292a2b2c2d2e2f" })
    assert.include(latin(clearkey, "init-1.m4s"), "tenc")
    assert.include(textOf(clearkey, "playlist-1.m3u8"), "#EXT-X-KEY")

    const widevine = await build({ drm: { system: "widevine" } })
    assert.match(mpd(widevine), /edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/)
    assert.deepStrictEqual(widevine.clearKeys, {})
    assert.match(mpd(await build({ drm: { system: "playready" } })), /9a04f079-9840-4286-ab92-e65be0885f95/)

    const fairplay = await build({ drm: { system: "fairplay", scheme: "cbcs" } })
    assert.include(textOf(fairplay, "playlist-1.m3u8"), `KEYFORMAT="com.apple.streamingkeydelivery"`)
    assert.notMatch(mpd(fairplay), /urn:uuid:/)
  })

  // An init's `tenc` only declares a key: a cenc segment states its own `senc`, and the same segment built in the clear is the control.
  test("the segments of an encrypted bundle are encrypted, not only signalled", async () => {
    const clear = await build({})
    const cenc = await build({ drm: { system: "clearkey", scheme: "cenc" } })
    const cbcs = await build({ drm: { system: "clearkey", scheme: "cbcs" } })
    const first = (bundle: Bundle) => bundle.files.get(segmentsOf(bundle, "video")[0]![0]!)!.bytes

    assert.include(latin(cenc, segmentsOf(cenc, "video")[0]![0]!), "senc", "a cenc segment states no senc")
    for (const [scheme, bundle] of [["cenc", cenc], ["cbcs", cbcs]] as const) {
      assert.notDeepEqual(first(bundle), first(clear), `${scheme} served the clear bytes`)
    }
  })

  test("scheme and keys modes", async () => {
    assert.match(mpd(await build({ drm: { system: "clearkey", scheme: "cbcs" } })), /value="cbcs"/)
    assert.match(mpd(await build({ drm: { system: "clearkey", scheme: "cenc" } })), /value="cenc"/)

    const perTrack = await build({ audio: "muxed", drm: { system: "clearkey", keys: "per-track" } })
    const init = perTrack.files.get("init-1.m4s")!.bytes
    for (const kid of ["101112131415161718191a1b1c1d1e1f", "202122232425262728292a2b2c2d2e2f"]) {
      assert.isAbove(Buffer.from(init).indexOf(Buffer.from(kid, "hex")), -1)
    }

    const rotating = await build({ audio: "muxed", drm: { system: "clearkey", keys: "rotating" } })
    assert.notInclude(latin(rotating, "segment-1-2.m4s"), "seig")
    assert.include(latin(rotating, lastVideoSegment(rotating)), "seig")
    assert.strictEqual(Object.keys(rotating.clearKeys).length, 3)
  })

  test("subtitle carriages", async () => {
    const webvtt = await build({ subtitles: "webvtt" })
    assert.match(hls(webvtt), /TYPE=SUBTITLES/)
    assert.include(textOf(webvtt, names(webvtt).find((name) => name.endsWith(".vtt"))!), "X-TIMESTAMP-MAP=")

    const ttml = await build({ subtitles: "ttml" })
    assert.match(mpd(ttml), /codecs="stpp"/)
    assert.isFalse(names(ttml).some((name) => name.endsWith(".vtt")))

    const cea608 = await build({ subtitles: "cea608", audio: "video-only" })
    assert.notMatch(hls(cea608), /CLOSED-CAPTIONS|TYPE=SUBTITLES/)
    assert.include(latin(cea608, segmentsOf(cea608, "video")[0]![0]!), "GA94")
  })

  test("live lists a moving window over the bundle", async () => {
    const bundle = await build({ live: {} })
    const at = liveAt(bundle, AVAILABILITY_START + 3600, { lowLatency: false, window: 6, endsAt: null })
    const playlist = at.manifests.get("playlist-1.m3u8")!
    assert.notInclude(playlist, "#EXT-X-ENDLIST")
    assert.match(playlist, /#EXT-X-MEDIA-SEQUENCE:\d+/)
    assert.match(at.manifests.get("master.mpd")!, /type="dynamic"/)
    assert.isTrue(bundle.files.has(at.segments.get(playlist.trim().split("\n").at(-1)!)!.file))
    assert.notStrictEqual(liveAt(bundle, AVAILABILITY_START + 3610, { lowLatency: false, window: 6, endsAt: null }).manifests.get("playlist-1.m3u8"), playlist)

    const oldest = /^segment-\S+$/m.exec(playlist)![0]
    const slid = liveAt(bundle, AVAILABILITY_START + 3603, { lowLatency: false, window: 6, endsAt: null })
    assert.notInclude(slid.manifests.get("playlist-1.m3u8")!, oldest)
    assert.isTrue(slid.segments.has(oldest), "RFC 8216bis 6.2.2: a segment stays available after it leaves the playlist")
    assert.isFalse(liveAt(bundle, AVAILABILITY_START + 3630, { lowLatency: false, window: 6, endsAt: null }).segments.has(oldest))

    const lowLatency = liveAt(await build({ live: { lowLatency: true } }), AVAILABILITY_START + 3601, { lowLatency: true, window: 6, endsAt: null })
    assert.include(lowLatency.manifests.get("playlist-1.m3u8")!, "#EXT-X-PART:")
    assert.isAbove(lowLatency.parts.size, 0)

    const encrypted = await build({ live: { lowLatency: true }, drm: { system: "clearkey" } })
    assert.isAbove(encrypted.parts.size, 0)
    for (const [name, parts] of encrypted.parts) {
      const bytes = encrypted.files.get(name)!.bytes
      const moofs = [...iterateIsobmffBoxes(bytes)].filter((box) => box.type === "moof").map((box) => box.start)
      assert.deepStrictEqual(parts.slice(1).map((part) => part.offset), moofs.slice(1))
      assert.strictEqual(parts.at(-1)!.offset + parts.at(-1)!.size, bytes.length)
    }
  })
})
