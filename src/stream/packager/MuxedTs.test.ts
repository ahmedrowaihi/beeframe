import { concat, hexOf } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from "mediabunny"
import { sequenceIvOf } from "beeframe/packager/drm/Domain"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture, responseOf, within } from "./fixtures/Served.ts"
import { type Stream, streamsOf } from "./Stream.ts"
import { decrypted, key, KEY_SERVER, kid, protection, text, transportOf } from "./fixtures/Ts.ts"

const files = [fixture("cmaf-video-sidx.mp4"), fixture("cmaf-audio-sidx.mp4")]

const muxed: Stream = { source: { files }, segments: "ts", tsAudio: "muxed" }

const originOf = () => serve({
  ...FILE_DEFAULTS,
  streamOf: streamsOf({
    muxed,
    grouped: { source: { files }, segments: "ts" },
    locked: { ...muxed, protection: (tracks) => ({ ...protection, keys: tracks.map((trackId) => ({ ...protection.keys[0]!, trackId })) }), keyUri: (named) => `${KEY_SERVER}${hexOf(named)}` },
    cmaf: { source: { files }, tsAudio: "muxed" }
  })
})

const tracksOf = async (ts: Uint8Array) => {
  const input = new Input({ source: new BufferSource(ts), formats: ALL_FORMATS })
  try {
    const video = await input.getPrimaryVideoTrack()
    const audio = await input.getPrimaryAudioTrack()
    const timesOf = async (track: NonNullable<typeof video | typeof audio>) => {
      const times: Array<number> = []
      for await (const packet of new EncodedPacketSink(track).packets()) times.push(packet.timestamp)
      return times
    }
    return {
      video: video === null ? null : { codec: await video.getCodec(), times: await timesOf(video) },
      audio: audio === null ? null : { codec: await audio.getCodec(), times: await timesOf(audio) }
    }
  } finally {
    input.dispose()
  }
}

const audioTimesOf = async (init: Uint8Array, segments: ReadonlyArray<Uint8Array>) => (await tracksOf(concat(init, ...segments))).audio!.times

describe("a stream muxing its audio into each MPEG-TS video segment (MediaPackage's TsUseAudioRenditionGroup off)", () => {
  it("lists each video rendition with the audio's codec and bandwidth added, and no audio group", () =>
    within(originOf(), async (origin) => {
      const master = text((await responseOf(origin, "muxed", "master.m3u8")).body)
      const grouped = text((await responseOf(origin, "grouped", "master.m3u8")).body)
      assert.include(grouped, "TYPE=AUDIO")
      assert.notInclude(master, "TYPE=AUDIO")
      assert.notInclude(master, "AUDIO=")
      assert.notInclude(master, "a0/index.m3u8")
      const inf = (playlist: string) => playlist.split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:"))!
      assert.strictEqual(/CODECS="([^"]*)"/.exec(inf(master))![1], /CODECS="([^"]*)"/.exec(inf(grouped))![1])
      assert.strictEqual(/[:,]BANDWIDTH=(\d+)/.exec(inf(master))![1], /[:,]BANDWIDTH=(\d+)/.exec(inf(grouped))![1])
      assert.strictEqual((await responseOf(origin, "muxed", "a0/index.m3u8")).status, 404)
      assert.notStrictEqual((await responseOf(origin, "muxed", "master.m3u8")).headers.etag, (await responseOf(origin, "grouped", "master.m3u8")).headers.etag)
    }))

  it("serves each video .ts with the audio frames of its span, every frame once across the segments", () =>
    within(originOf(), async (origin) => {
      const listed = text((await responseOf(origin, "muxed", "v0/index.m3u8")).body).match(/^\d+\.ts$/gm)!
      const muxedTimes: Array<number> = []
      for (const path of listed) {
        const response = await responseOf(origin, "muxed", `v0/${path}`)
        assert.strictEqual(response.status, 200, text(response.body))
        assert.isTrue(transportOf(response.body).whole)
        const { audio, video } = await tracksOf(response.body)
        assert.strictEqual(video?.codec, "avc")
        assert.strictEqual(audio?.codec, "aac")
        muxedTimes.push(...audio!.times)
        const plain = await tracksOf((await responseOf(origin, "grouped", `v0/${path}`)).body)
        assert.deepStrictEqual(video!.times, plain.video!.times, "the video is the grouped stream's")
      }
      const audioSegments = text((await responseOf(origin, "grouped", "a0/index.m3u8")).body).match(/^\d+\.ts$/gm)!
      const own = await audioTimesOf((await responseOf(origin, "cmaf", "a0/init.mp4")).body, await Promise.all(
        audioSegments.map(async (path) => (await responseOf(origin, "cmaf", `a0/${path.replace(".ts", ".m4s")}`)).body)
      ))
      assert.isAbove(own.length, 0)
      assert.strictEqual(muxedTimes.length, own.length, "no frame dropped or repeated")
      muxedTimes.forEach((time, at) => assert.closeTo(time - muxedTimes[0]!, own[at]! - own[0]!, 1 / 90_000 + 1e-9))
    }))

  it("seals a muxed .ts under AES-128 to the clear muxed remux of the same segment", () =>
    within(originOf(), async (origin) => {
      const sealed = (await responseOf(origin, "locked", "v0/2.ts")).body
      assert.isFalse(transportOf(sealed).whole)
      assert.deepStrictEqual(decrypted(sealed, key, sequenceIvOf(2)), (await responseOf(origin, "muxed", "v0/2.ts")).body)
      assert.include(text((await responseOf(origin, "locked", "v0/index.m3u8")).body), hexOf(kid))
    }))

  it("changes nothing where HLS lists CMAF", () =>
    within(originOf(), async (origin) => {
      assert.include(text((await responseOf(origin, "cmaf", "master.m3u8")).body), "TYPE=AUDIO")
    }))
})
