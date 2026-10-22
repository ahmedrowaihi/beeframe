import { assert, describe, expect, it } from "vitest"
import { ALL_FORMATS, BufferSource, BufferTarget, EncodedPacketSink, Input } from "mediabunny"
import { bytesOfHex } from "beeframe/base/Bytes"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { cuesFor } from "./Cues.ts"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture, responseOf } from "./fixtures/Served.ts"
import { packageStatic } from "./Static.ts"
import type { LiveChannel } from "./LiveSource.ts"
import { LIVE_MANIFESTS, type Stream } from "./Stream.ts"

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const cbcs = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })

const THUMBNAILS: NonNullable<Stream["thumbnails"]>[number] = {
  id: "thumbs",
  tile: { width: 160, height: 90 },
  layout: { columns: 5, rows: 2 },
  secondsPerTile: 2,
  contentType: "image/jpeg",
  bandwidth: 1000,
  sheet: () => fixture("tiles-5x2.jpg")
}

const FILES: Stream["source"] = { files: [fixture("cmaf-video-sidx.mp4"), fixture("cmaf-audio-sidx.mp4")] }

const RICH: Stream = {
  source: FILES,
  protection: (tracks) => ({ ...cbcs, keys: tracks.map((trackId) => ({ trackId, kid, key })) }),
  iFrames: true,
  subtitles: [{ format: "webvtt", cues: cuesFor(0, 6, 2), language: "eng", name: "English", kind: "subtitles" }],
  thumbnails: [THUMBNAILS]
}

const written = async (stream: Stream, manifests: ReadonlyArray<"hls" | "dash" | "mss">) => {
  const targets = new Map<string, BufferTarget>()
  const paths = await packageStatic({
    ...FILE_DEFAULTS,
    name: "vod",
    stream,
    manifests,
    targetOf: (path) => {
      const target = new BufferTarget()
      targets.set(path, target)
      return target
    }
  })
  assert.deepStrictEqual([...targets.keys()], paths)
  return new Map(paths.map((path) => [path, new Uint8Array(targets.get(path)!.buffer!)]))
}

/** Every written file against what a fresh origin over the same stream answers for its path. */
const assertServed = async (stream: Stream, files: ReadonlyMap<string, Uint8Array>) => {
  const origin = serve({ ...FILE_DEFAULTS, streamOf: ({ name }) => (name === "vod" ? stream : undefined) })
  try {
    for (const [path, bytes] of files) {
      const served = await responseOf(origin, "vod", path)
      assert.strictEqual(served.status, 200, path)
      assert.isTrue(Buffer.from(served.body).equals(bytes), `${path} differs from what serve answers`)
    }
  } finally {
    await origin.close()
  }
}

const SEGMENTS = (rendition: string, extension: string) => [1, 2, 3].map((n) => `${rendition}/${n}.${extension}`)

describe("packageStatic", () => {
  it("writes every file a protected stream's HLS and DASH name, each byte for byte what serve answers", async () => {
    const files = await written(RICH, ["hls", "dash"])
    assert.sameMembers([...files.keys()], [
      "master.m3u8",
      "manifest.mpd",
      "v0/index.m3u8",
      "v0/iframes.m3u8",
      "a0/index.m3u8",
      "t0/index.m3u8",
      "thumbs/index.m3u8",
      "thumbs/1.jpg",
      "v0/init.mp4",
      "a0/init.mp4",
      ...SEGMENTS("v0", "m4s"),
      ...SEGMENTS("a0", "m4s"),
      ...SEGMENTS("t0", "vtt")
    ])
    await assertServed(RICH, files)
  })

  it("writes MPEG-TS for HLS beside CMAF for DASH when the stream lists TS", async () => {
    const stream: Stream = { source: FILES, segments: "ts" }
    const files = await written(stream, ["hls", "dash"])
    assert.sameMembers([...files.keys()], [
      "master.m3u8",
      "manifest.mpd",
      "v0/index.m3u8",
      "a0/index.m3u8",
      "v0/init.mp4",
      "a0/init.mp4",
      ...SEGMENTS("v0", "ts"),
      ...SEGMENTS("a0", "ts"),
      ...SEGMENTS("v0", "m4s"),
      ...SEGMENTS("a0", "m4s")
    ])
    assert.deepStrictEqual([...files.get("v0/1.ts")!.subarray(0, 1)], [0x47])
    await assertServed(stream, files)
  })

  it("writes only the presentations asked for, and a DVB-DASH MPD's templated segments", async () => {
    const stream: Stream = { source: FILES, dashProfile: "dvb-dash", thumbnails: [THUMBNAILS] }
    const files = await written(stream, ["dash"])
    assert.sameMembers([...files.keys()], ["manifest.mpd", "v0/init.mp4", "a0/init.mp4", ...SEGMENTS("v0", "m4s"), ...SEGMENTS("a0", "m4s"), "thumbs/1.jpg"])
    await assertServed(stream, files)
  })

  it("writes an MSS presentation: its client manifest and every QualityLevel's fragment, each what serve answers", async () => {
    const files = await written({ source: FILES }, ["mss"])
    const paths = [...files.keys()]
    assert.strictEqual(paths[0], "index.ism/Manifest")
    const fragments = paths.slice(1)
    assert.lengthOf(fragments, 6, "three chunks each of the video and the audio QualityLevel")
    for (const path of fragments) assert.match(path, /^index\.ism\/QualityLevels\(\d+\)\/Fragments\((video|audio[A-Za-z0-9_-]*)=\d+\)$/)
    assert.sameMembers([...new Set(fragments.map((path) => /Fragments\(([a-z]+)/.exec(path)![1]))], ["video", "audio"])
    await assertServed({ source: FILES }, files)
  })

  it("writes segments that decode under the init beside them", async () => {
    const files = await written({ source: FILES }, ["hls"])
    using input = new Input({ source: new BufferSource(Buffer.concat([files.get("v0/init.mp4")!, files.get("v0/2.m4s")!])), formats: ALL_FORMATS })
    const track = (await input.getPrimaryVideoTrack())!
    const sink = new EncodedPacketSink(track)
    let packets = 0
    for await (const _ of sink.packets()) packets++
    assert.isAbove(packets, 0)
  })

  it("refuses a live stream, whose files are never final", async () => {
    const channel: LiveChannel = {
      index: {
        stream: "vod",
        renditions: [{
          id: "v0",
          kind: "video",
          trackId: 1,
          timescale: 90_000,
          init: { _tag: "AtUrl", url: "https://store.example/init.mp4", range: null },
          codecs: "avc1.64000b",
          bandwidth: 14_056,
          width: 160,
          height: 90,
          language: null,
          segments: [{ n: 1, start: 0, duration: 2, decodeTime: 0, location: { _tag: "AtUrl", url: "1.m4s", range: null } }]
        }]
      },
      edge: { availabilityStartTime: Date.now() - 2000, minimumUpdatePeriod: 2, timeShiftBufferDepth: 2 },
      target: 2,
      partTarget: 0,
      heardAt: null,
      keyOf: (_, n) => `seg-${n}`,
      initKeyOf: () => "init",
      pushedAtOf: () => 1,
      qualityOf: () => null,
      initPushedAtOf: () => 1,
      partialOf: () => undefined,
      partsOf: () => []
    }
    const window = { revision: 1, passedThrough: false, listed: () => channel }
    const live = { window: async () => window, latestWindow: async () => window, bytesOf: async () => undefined, objectOf: async () => undefined }
    await expect(written({ source: { live, manifests: { ...LIVE_MANIFESTS, lowLatency: false } } }, ["hls"])).rejects.toThrow(/v0\/index\.m3u8 is live/)
  })
})
