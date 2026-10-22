import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from "mediabunny"
import { SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { serve } from "../Serve.ts"
import { FILE_DEFAULTS, fixture, responseOf, within } from "../fixtures/Served.ts"
import type { LiveChannel, LiveSource } from "../LiveSource.ts"
import { LIVE_MANIFESTS, streamsOf } from "../Stream.ts"

const NOW = 1_800_000_000_000

const packetsIn = async (init: Uint8Array, segment: Uint8Array) => {
  using input = new Input({ source: new BufferSource(Buffer.concat([init, segment])), formats: ALL_FORMATS })
  let packets = 0
  for await (const _ of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) packets++
  return packets
}

/** The fixture's three segments, pushed live as segments 10, 11 and 12. */
const pushed = async () => {
  const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ vod: { source: { files: [fixture("cmaf-video-sidx.mp4")] } } }) })
  return within(origin, async (read) => {
    const media = new TextDecoder().decode((await responseOf(read, "vod", "v0/index.m3u8")).body)
    const durations = [...media.matchAll(/#EXTINF:([\d.]+),/g)].map(([, seconds]) => Number(seconds))
    const init = (await responseOf(read, "vod", "v0/init.mp4")).body
    const segments = await Promise.all([1, 2, 3].map(async (n) => (await responseOf(read, "vod", `v0/${n}.m4s`)).body))
    return { init, segments, durations }
  })
}

const liveOf = ({ durations, init, segments }: Awaited<ReturnType<typeof pushed>>): LiveSource => {
  const starts = durations.map((_, at) => durations.slice(0, at).reduce((a, b) => a + b, 0))
  const channel: LiveChannel = {
    index: {
      stream: "ch",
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
        segments: durations.map((duration, at) => ({
          n: 10 + at,
          start: starts[at]!,
          duration,
          decodeTime: Math.round(starts[at]! * 90_000),
          location: { _tag: "AtUrl" as const, url: `${10 + at}.m4s`, range: null }
        }))
      }]
    },
    edge: { availabilityStartTime: NOW - 6000, minimumUpdatePeriod: 2, timeShiftBufferDepth: 6 },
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
  const bytes = new Map([["init", init], ...segments.map((segment, at) => [`seg-${10 + at}`, segment] as const)])
  return { window: async () => window, latestWindow: async () => window, bytesOf: async (key) => bytes.get(key), objectOf: async () => undefined }
}

const originOf = (live: LiveSource, joinedSegments: number) =>
  serve({
    ...FILE_DEFAULTS,
    clock: { ...SYSTEM_CLOCK, now: () => NOW },
    streamOf: streamsOf({ ch: { source: { live, manifests: { ...LIVE_MANIFESTS, lowLatency: false, joinedSegments } } } })
  })

describe("joinedSegments", () => {
  it("serves each group of pushed segments as one, listing only whole groups, numbered by the push's divided", async () => {
    const source = await pushed()
    await within(originOf(liveOf(source), 2), async (origin) => {
      const media = new TextDecoder().decode((await responseOf(origin, "ch", "v0/index.m3u8")).body)
      assert.include(media, "#EXT-X-MEDIA-SEQUENCE:5", "pushed 10 and 11 are segment 5; 12 waits for 13")
      assert.deepStrictEqual(media.match(/^#EXTINF:.*$/gm), [`#EXTINF:${(source.durations[0]! + source.durations[1]!).toFixed(3)},`])
      const joined = (await responseOf(origin, "ch", "v0/5.m4s")).body
      assert.isTrue(Buffer.from(joined).equals(Buffer.concat([source.segments[0]!, source.segments[1]!])))
      assert.strictEqual(await packetsIn(source.init, joined), (await packetsIn(source.init, source.segments[0]!)) + (await packetsIn(source.init, source.segments[1]!)))
      const mpd = new TextDecoder().decode((await responseOf(origin, "ch", "manifest.mpd")).body)
      assert.match(mpd, /startNumber="5"/)
    })
  })

  it("serves pushed segments as they are at 1", async () => {
    const source = await pushed()
    await within(originOf(liveOf(source), 1), async (origin) => {
      const media = new TextDecoder().decode((await responseOf(origin, "ch", "v0/index.m3u8")).body)
      assert.include(media, "#EXT-X-MEDIA-SEQUENCE:10")
      assert.lengthOf(media.match(/^#EXTINF:.*$/gm)!, 3)
    })
  })
})
