import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { type Protection, type Scheme, staticProtection, uuidOf } from "beeframe/packager/drm/Domain"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture } from "./fixtures/Served.ts"
import { type Stream, streamsOf } from "./Stream.ts"

const VIDEO = fixture("cmaf-video-sidx.mp4")
const AUDIO = fixture("cmaf-audio-sidx.mp4")

const videoKid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const audioKid = bytesOfHex("a0a1a2a3a4a5a6a7a8a9aaabacadaeaf")!

/** SPEKE v2's PRESET-VIDEO-1 and PRESET-AUDIO-1: one key for the video, another for the audio. */
const separate = (scheme: Scheme, systems: ReadonlyArray<"clearkey" | "widevine" | "playready">): Protection => ({
  ...staticProtection({ scheme, kid: videoKid, key: bytesOfHex("202122232425262728292a2b2c2d2e2f")!, systems }),
  audio: staticProtection({ scheme, kid: audioKid, key: bytesOfHex("b0b1b2b3b4b5b6b7b8b9babbbcbdbebf")!, systems })
})

const carries = (bytes: Uint8Array, kid: Uint8Array) => Buffer.from(bytes).includes(Buffer.from(kid))

const servedUnder = async (protection: Protection, segments: "ts" | "cmaf", read: (get: (path: string) => Promise<{ readonly status: number; readonly body: Uint8Array }>) => Promise<void>) => {
  const stream: Stream = { source: { files: [VIDEO, AUDIO] }, protection: () => protection, keyUri: (kid) => `https://keys.example/${hexOf(kid)}` }
  const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ t: segments === "ts" ? { ...stream, segments } : stream }) })
  try {
    await read(async (path) => {
      const response = await origin.fetch(new Request(`http://origin.test/t/${path}`))
      return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) }
    })
  } finally {
    await origin.close()
  }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

describe("separate video and audio keys", () => {
  for (const scheme of ["cbcs", "cenc"] as const) {
    it(`encrypts and announces each kind under its own KID over ${scheme} CMAF, in its init and its HLS media playlist`, async () => {
      await servedUnder(separate(scheme, ["widevine"]), "cmaf", async (get) => {
        const [videoInit, audioInit] = [(await get("v0/init.mp4")).body, (await get("a0/init.mp4")).body]
        assert.isTrue(carries(videoInit, videoKid) && !carries(videoInit, audioKid), "the video init's tenc and pssh name the video KID")
        assert.isTrue(carries(audioInit, audioKid) && !carries(audioInit, videoKid), "the audio init's tenc and pssh name the audio KID")
        const [videoPlaylist, audioPlaylist] = [text((await get("v0/index.m3u8")).body), text((await get("a0/index.m3u8")).body)]
        assert.include(videoPlaylist, "#EXT-X-KEY")
        assert.include(audioPlaylist, "#EXT-X-KEY")
        assert.notStrictEqual(videoPlaylist.match(/#EXT-X-KEY:[^\n]*/)?.[0], audioPlaylist.match(/#EXT-X-KEY:[^\n]*/)?.[0])
      })
    })
  }

  it("states each kind's KID as its AdaptationSet's cenc:default_KID in the MPD", async () => {
    await servedUnder(separate("cenc", ["clearkey"]), "cmaf", async (get) => {
      const mpd = text((await get("manifest.mpd")).body)
      const sets = mpd.split("<AdaptationSet").slice(1)
      const video = sets.find((set) => set.includes(`contentType="video"`))!
      const audio = sets.find((set) => set.includes(`contentType="audio"`))!
      assert.include(video, `cenc:default_KID="${uuidOf(videoKid)}"`)
      assert.notInclude(video, uuidOf(audioKid))
      assert.include(audio, `cenc:default_KID="${uuidOf(audioKid)}"`)
      assert.notInclude(audio, uuidOf(videoKid))
    })
  })

  it("names each kind's key URI in its media playlist over MPEG-TS", async () => {
    await servedUnder(separate("cbcs", ["clearkey"]), "ts", async (get) => {
      assert.include(text((await get("v0/index.m3u8")).body), `https://keys.example/${hexOf(videoKid)}`)
      assert.include(text((await get("a0/index.m3u8")).body), `https://keys.example/${hexOf(audioKid)}`)
    })
  })

  it("refuses MSS, whose one ProtectionHeader names every track's key", async () => {
    await servedUnder(separate("cenc", ["playready"]), "cmaf", async (get) => {
      const refused = await get("index.ism/Manifest")
      assert.strictEqual(refused.status, 501)
      assert.include(text(refused.body), "audio cannot be under a key of its own")
    })
  })
})
