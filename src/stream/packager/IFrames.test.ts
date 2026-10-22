import { bytesOfHex } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { assert, describe, it } from "vitest"
import { type HlsMasterPlaylist, type HlsMediaPlaylistAst, type IsobmffChunkInfo, parseHlsPlaylist } from "mediabunny"
import { type Protection, staticProtection } from "beeframe/packager/drm/Domain"
import { iFrameBandwidthOf, keyFramesOf } from "./IFrames.ts"
import { FILE_DEFAULTS, fixture } from "./fixtures/Served.ts"
import type { LiveChannel, LiveSource, LiveWindow } from "./LiveSource.ts"
import { type Origin, serve } from "./Serve.ts"
import { LIVE_MANIFESTS, type Stream, streamsOf } from "./Stream.ts"

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const cenc = staticProtection({ scheme: "cenc", kid, key, systems: ["clearkey"] })
const keysOf = (scheme: Protection) => (tracks: ReadonlyArray<number>) =>
  ({ ...scheme, keys: tracks.map((trackId) => ({ trackId, kid, key })) })

const PROGRESSIVE = pathToFileURL(join(import.meta.dirname, "../../../assets/long.mp4")).href

const originOf = (streams: Readonly<Record<string, Stream>>) => serve({ ...FILE_DEFAULTS, streamOf: streamsOf(streams) })

const getter = (origin: Origin) => async (path: string) => {
  const response = await origin.fetch(new Request(`http://origin.test/${path}`))
  return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const masterOf = (bytes: Uint8Array): HlsMasterPlaylist => {
  const playlist = parseHlsPlaylist(text(bytes))
  if (playlist.kind !== "master") throw new Error(`not a master playlist: ${text(bytes)}`)
  return playlist
}

const mediaOf = (bytes: Uint8Array): HlsMediaPlaylistAst => {
  const playlist = parseHlsPlaylist(text(bytes))
  if (playlist.kind !== "media") throw new Error(`not a media playlist: ${text(bytes)}`)
  return playlist
}

/** What ffprobe decodes out of an init followed by one listed range: each frame's `key_frame` flag. */
const probedFrames = (init: Uint8Array, range: Uint8Array, decryptionKey: string | undefined) => {
  const directory = mkdtempSync(join(tmpdir(), "iframe-"))
  try {
    const file = join(directory, "frame.mp4")
    writeFileSync(file, Buffer.concat([init, range]))
    const keyed = decryptionKey === undefined ? [] : ["-decryption_key", decryptionKey]
    const out = execFileSync("ffprobe", ["-v", "error", ...keyed, "-select_streams", "v", "-show_entries", "frame=key_frame,pict_type", "-of", "csv=p=0", file]).toString()
    return out.trim().split("\n").filter((line) => line !== "").map((line) => line.replace(/,+$/, ""))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Every range an I-frame playlist lists, read from the segment it names, decodes as exactly one key frame. */
const assertEachRangeIsOneKeyFrame = async (get: (path: string) => Promise<{ status: number; body: Uint8Array }>, under: string, playlist: HlsMediaPlaylistAst, decryptionKey?: string) => {
  const init = (await get(`${under}${playlist.segments[0]!.map!.uri}`)).body
  for (const segment of playlist.segments) {
    const { length, offset } = segment.byteRange!
    const bytes = (await get(`${under}${segment.uri}`)).body
    const range = bytes.subarray(offset!, offset! + length)
    assert.strictEqual(text(range.subarray(4, 8)), "moof", `${segment.uri}@${offset}`)
    assert.deepStrictEqual(probedFrames(init, range, decryptionKey), ["1,I"], `${segment.uri}@${offset}`)
  }
}

describe("I-frame playlists", () => {
  it("lists an EXT-X-I-FRAME-STREAM-INF per video rendition, its BANDWIDTH the key frames' peak rate", async () => {
    const origin = originOf({ t: { source: { files: [fixture("cmaf-video-sidx.mp4"), fixture("cmaf-audio-sidx.mp4")] }, iFrames: true } })
    const get = getter(origin)
    try {
      const master = masterOf((await get("t/master.m3u8")).body)
      assert.strictEqual(master.iFrameStreams.length, 1)
      const [stream] = master.iFrameStreams
      assert.strictEqual(stream!.uri, "v0/iframes.m3u8")
      assert.strictEqual(stream!.codecs, "avc1.64000b")
      assert.deepStrictEqual(stream!.resolution, { width: 160, height: 90 })
      const iframes = mediaOf((await get("t/v0/iframes.m3u8")).body)
      assert.isTrue(iframes.iFramesOnly)
      assert.isTrue(iframes.endlist)
      const frames = iframes.segments.map(({ byteRange, duration }) => ({ n: 0, offset: 0, size: byteRange!.length, duration }))
      assert.strictEqual(stream!.bandwidth, iFrameBandwidthOf(frames, iframes.targetDuration!))
      assert.isAbove(stream!.bandwidth, 0)
    } finally {
      await origin.close()
    }
  })

  it("lists one byte range per key frame, each the moof and the one frame it decodes, EXTINF the time to the next", async () => {
    const origin = originOf({ t: { source: { files: [fixture("cmaf-video-sidx.mp4")] }, iFrames: true } })
    const get = getter(origin)
    try {
      const media = mediaOf((await get("t/v0/index.m3u8")).body)
      const iframes = mediaOf((await get("t/v0/iframes.m3u8")).body)
      assert.strictEqual(iframes.segments.length, media.segments.length)
      assert.closeTo(iframes.segments.reduce((sum, { duration }) => sum + duration, 0), media.segments.reduce((sum, { duration }) => sum + duration, 0), 0.01)
      assert.isTrue(iframes.segments.every(({ map }) => map?.uri === "init.mp4"))
      await assertEachRangeIsOneKeyFrame(get, "t/v0/", iframes)
    } finally {
      await origin.close()
    }
  })

  it("addresses an encrypted segment's ranges on its encrypted layout, each decrypting to one key frame", async () => {
    const origin = originOf({ t: { source: { files: [fixture("cmaf-video-sidx.mp4")] }, iFrames: true, protection: keysOf(cenc) } })
    const get = getter(origin)
    try {
      const iframes = mediaOf((await get("t/v0/iframes.m3u8")).body)
      assert.include(text((await get("t/v0/iframes.m3u8")).body), "#EXT-X-KEY")
      await assertEachRangeIsOneKeyFrame(get, "t/v0/", iframes, "202122232425262728292a2b2c2d2e2f")
    } finally {
      await origin.close()
    }
  })

  it("measures a progressive source's segments as they are written", async () => {
    const origin = originOf({ t: { source: { files: [PROGRESSIVE] }, iFrames: true } })
    const get = getter(origin)
    try {
      const iframes = mediaOf((await get("t/v0/iframes.m3u8")).body)
      assert.isAbove(iframes.segments.length, 1)
      await assertEachRangeIsOneKeyFrame(get, "t/v0/", { ...iframes, segments: iframes.segments.slice(0, 3) })
    } finally {
      await origin.close()
    }
  }, 120_000)

  it("lists none, and serves no I-frame playlist, for a stream that does not state them", async () => {
    const origin = originOf({ t: { source: { files: [fixture("cmaf-video-sidx.mp4")] } } })
    const get = getter(origin)
    try {
      assert.notInclude(text((await get("t/master.m3u8")).body), "I-FRAME")
      assert.strictEqual((await get("t/v0/iframes.m3u8")).status, 404)
    } finally {
      await origin.close()
    }
  })

  it("refuses I-frame playlists over MPEG-TS rather than address CMAF beside it", async () => {
    const origin = originOf({ t: { source: { files: [fixture("cmaf-video-sidx.mp4")] }, iFrames: true, segments: "ts" } })
    const get = getter(origin)
    try {
      assert.notStrictEqual((await get("t/master.m3u8")).status, 200)
      assert.notStrictEqual((await get("t/v0/iframes.m3u8")).status, 200)
    } finally {
      await origin.close()
    }
  })

  it("lists a live window's key frames, with no ENDLIST, its sequence the window's", async () => {
    const clear = originOf({ c: { source: { files: [fixture("cmaf-video-sidx.mp4")] } } })
    const fromClear = getter(clear)
    const init = (await fromClear("c/v0/init.mp4")).body
    const segments = new Map<string, Uint8Array>(await Promise.all([1, 2, 3].map(async (n) => [`seg-${n}`, (await fromClear(`c/v0/${n}.m4s`)).body] as const)))
    await clear.close()
    const channel: LiveChannel = {
      index: {
        stream: "live",
        renditions: [{
          id: "v0",
          kind: "video",
          trackId: 1,
          timescale: 90_000,
          init: { _tag: "AtUrl", url: "init.mp4", range: null },
          codecs: "avc1.64000b",
          bandwidth: 14_056,
          width: 160,
          height: 90,
          language: null,
          segments: [1, 2, 3].map((n) => ({ n, start: 2 * (n - 1), duration: 2, decodeTime: 0, location: { _tag: "AtUrl" as const, url: `${n}.m4s`, range: null } }))
        }]
      },
      edge: { availabilityStartTime: 0, minimumUpdatePeriod: 2, timeShiftBufferDepth: 30 },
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
    const window: LiveWindow = { revision: 1, passedThrough: false, listed: () => channel }
    const live: LiveSource = {
      window: async () => window,
      latestWindow: async () => window,
      bytesOf: async (named) => (named === "init" ? init : segments.get(named)),
      objectOf: async () => undefined
    }
    const origin = originOf({ live: { source: { live, manifests: LIVE_MANIFESTS }, iFrames: true } })
    const get = getter(origin)
    try {
      const master = masterOf((await get("live/master.m3u8")).body)
      assert.strictEqual(master.iFrameStreams[0]?.uri, "v0/iframes.m3u8")
      const iframes = mediaOf((await get("live/v0/iframes.m3u8")).body)
      assert.isTrue(iframes.iFramesOnly)
      assert.isFalse(iframes.endlist)
      assert.strictEqual(iframes.mediaSequence, 1)
      assert.strictEqual(iframes.segments.length, 3)
      await assertEachRangeIsOneKeyFrame(get, "live/v0/", iframes)
    } finally {
      await origin.close()
    }
  })
})

const chunk = (keyFrame: IsobmffChunkInfo["keyFrame"], duration: number | null): IsobmffChunkInfo =>
  ({ offset: 0, size: 100, decodeTime: 0, trackId: 1, duration, independent: keyFrame !== null, keyFrame })

describe("keyFramesOf", () => {
  it("lengthens a key frame by the chunks after it that open on none, across segments", () => {
    const frames = keyFramesOf([
      { segment: { n: 1, duration: 2 }, chunks: [chunk({ offset: 8, size: 50 }, 1000), chunk(null, 1000)] },
      { segment: { n: 2, duration: 2 }, chunks: [chunk(null, 1000), chunk({ offset: 300, size: 40 }, 1000)] }
    ], 1000)
    assert.deepStrictEqual(frames, [{ n: 1, offset: 8, size: 50, duration: 3 }, { n: 2, offset: 300, size: 40, duration: 1 }])
  })

  it("gives a segment whose chunks state no durations its own duration", () => {
    assert.deepStrictEqual(keyFramesOf([{ segment: { n: 4, duration: 6 }, chunks: [chunk({ offset: 0, size: 10 }, null)] }], 90_000), [{ n: 4, offset: 0, size: 10, duration: 6 }])
  })
})

describe("iFrameBandwidthOf", () => {
  it("is the peak over runs lasting half to one and a half target durations, not one short frame's rate", () => {
    const frames = [
      { n: 1, offset: 0, size: 1000, duration: 0.1 },
      { n: 1, offset: 0, size: 1000, duration: 1.9 },
      { n: 2, offset: 0, size: 3000, duration: 2 }
    ]
    assert.strictEqual(iFrameBandwidthOf(frames, 2), 12_000)
  })
})
