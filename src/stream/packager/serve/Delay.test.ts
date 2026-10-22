import { assert, describe, it } from "vitest"
import { testClock } from "beeframe/gen/Testing"
import { responseOf, within } from "../fixtures/Served.ts"
import { liveChannelOf } from "../fixtures/Live.ts"
import type { LiveChannel, LiveSource, LiveWindow } from "../LiveSource.ts"
import { SERVE_DEFAULTS, serve } from "../Serve.ts"
import { LIVE_MANIFESTS, streamsOf } from "../Stream.ts"

/** Ten two-second segments pushed by a wall clock twenty seconds in, with the eleventh being written in parts. */
const channelAt = (availabilityStartTime: number): LiveChannel => liveChannelOf({
  index: {
    stream: "live",
    renditions: [{
      id: "v0",
      kind: "video",
      trackId: 1,
      timescale: 90_000,
      init: { _tag: "AtUrl", url: "https://store.example/init.mp4", range: null },
      codecs: "avc1.64001f",
      bandwidth: 1_000_000,
      width: 1280,
      height: 720,
      language: null,
      segments: Array.from({ length: 10 }, (_, at) => ({ n: at + 1, start: at * 2, duration: 2, decodeTime: at * 180_000, location: { _tag: "AtUrl" as const, url: `${at + 1}.m4s`, range: null } }))
    }],
    events: [{ scheme: "urn:scte:scte35:2013:bin", id: 9, start: 18, duration: 0, message: "/DAg" }]
  },
  edge: { availabilityStartTime, minimumUpdatePeriod: 2, timeShiftBufferDepth: 60 },
  target: 2,
  partTarget: 0.5,
  partialOf: () => ({ n: 11, parts: [{ offset: 0, size: 100, duration: 0.5, independent: true }], hint: 100, partTarget: 0.5, duration: 2, retained: new Map() })
})

const sourceOf = (channel: LiveChannel): LiveSource => {
  const window: LiveWindow = { revision: 1, passedThrough: false, listed: () => channel }
  return { window: async () => window, latestWindow: async () => window, bytesOf: async () => undefined, objectOf: async () => undefined }
}

const NOW = Date.UTC(2026, 0, 1, 12)

const servedWith = async (timeDelaySeconds: number, read: (get: (path: string) => Promise<string>, availabilityStartTime: number) => Promise<void>) => {
  const availabilityStartTime = NOW - 20_000
  const origin = serve({
    ...SERVE_DEFAULTS,
    clock: testClock(NOW),
    fetch: () => Promise.reject(new Error("no source bytes are read")),
    streamOf: streamsOf({ live: { source: { live: sourceOf(channelAt(availabilityStartTime)), manifests: { ...LIVE_MANIFESTS, timeDelaySeconds } } } })
  })
  await within(origin, (served) =>
    read(async (path) => {
      const { body, status } = await responseOf(served, "live", path)
      const text = new TextDecoder().decode(body)
      assert.strictEqual(status, 200, text)
      return text
    }, availabilityStartTime))
}

describe("a stream served behind its live edge", () => {
  it("lists in HLS only the segments that ended the delay ago, dated as they were, with no parts", async () => {
    await servedWith(8, async (get, availabilityStartTime) => {
      const media = await get("v0/index.m3u8")
      assert.include(media, `#EXT-X-PROGRAM-DATE-TIME:${new Date(availabilityStartTime).toISOString()}\n#EXTINF:2`)
      assert.deepStrictEqual(media.match(/^\d+\.m4s$/gm), ["1.m4s", "2.m4s", "3.m4s", "4.m4s", "5.m4s", "6.m4s"])
      assert.notInclude(media, "#EXT-X-PART")
      assert.notInclude(media, "#EXT-X-PRELOAD-HINT")
      assert.notInclude(media, "#EXT-X-DATERANGE", "a signal past the delayed edge is not yet announced")
    })
  })

  it("lists in DASH the same segments on the same availabilityStartTime", async () => {
    await servedWith(8, async (get, availabilityStartTime) => {
      const mpd = await get("manifest.mpd")
      assert.include(mpd, `availabilityStartTime="${new Date(availabilityStartTime).toISOString().replace(/\.\d+Z$/, "")}`)
      assert.strictEqual(mpd.match(/<S /g)?.length, 6)
      assert.notInclude(mpd, "availabilityTimeOffset")
      assert.notInclude(mpd, "<EventStream")
    })
  })

  it("lists everything, parts included, with no delay", async () => {
    await servedWith(0, async (get) => {
      const media = await get("v0/index.m3u8")
      assert.strictEqual(media.match(/^\d+\.m4s$/gm)?.length, 10)
      assert.include(media, "#EXT-X-PART")
      assert.strictEqual((await get("manifest.mpd")).match(/<S /g)?.length, 11)
    })
  })
})

describe("a request's time_delay", () => {
  const segments = (media: string) => media.match(/^\d+\.m4s$/gm)?.length

  it("lists the stream behind its live edge as the stream's own delay does", async () => {
    await servedWith(0, async (get) => {
      const media = await get("v0/index.m3u8?aws.manifestsettings=time_delay:8")
      assert.strictEqual(segments(media), 6)
      assert.notInclude(media, "#EXT-X-PART")
      assert.strictEqual((await get("manifest.mpd?aws.manifestsettings=time_delay:8")).match(/<S /g)?.length, 6)
    })
  })

  it("may only lengthen the delay the stream states", async () => {
    await servedWith(8, async (get) => assert.strictEqual(segments(await get("v0/index.m3u8?aws.manifestsettings=time_delay:2")), 6))
    await servedWith(4, async (get) => assert.strictEqual(segments(await get("v0/index.m3u8?aws.manifestsettings=time_delay:8")), 6))
  })
})
