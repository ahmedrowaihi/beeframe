import { key, kid } from "beeframe/packager/fixtures/Ts"
import { NEVER } from "beeframe/gen/Gen"
import { base64Of, concat } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input, rebaseSegmentDecodeTime } from "mediabunny"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { encodeCue } from "beeframe/scte35"
import { emsgOf } from "beeframe/scte35/Emsg"
import { ingestFixture } from "../publisher.ts"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { trackIn } from "beeframe/ingest/Window"
import { harvest, HARVEST_MAX_SECONDS, HarvestOutsideWindow, InvalidHarvestRange } from "beeframe/packager/Harvest"
import { SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { adjust, type LiveOrigin, liveOriginOf, served } from "./Served.ts"

const MEDIA = { v0: { init: ingestFixture("v0-init.cmfv"), segment: ingestFixture("v0-1.cmfv"), extension: "cmfv" }, a0: { init: ingestFixture("a0-init.cmfa"), segment: ingestFixture("a0-1.cmfa"), extension: "cmfa" } }
const TRACKS = ["v0", "a0"] as const
const SECONDS = 2
const HARVESTED = "https://harvest.example/vod/"
const SCTE35 = "urn:scte:scte35:2013:bin"
const SPLICE = encodeCue({ command: "time_signal", id: 7, out: true, pts: 9 * 90_000, duration: 30 * 90_000 }, {})

const cenc = staticProtection({ scheme: "cenc", kid, key, systems: ["clearkey"] })

/** What the host's `write` kept, by URL: each test's own, since a file's tests run concurrently. */
type Written = Map<string, Uint8Array>

/**
 * `ch1` is the channel two pipelines push; `vod` its harvest, read back through the deployment's fetch as any object
 * store would be, and `vod-ts` and `vod-cenc` the same served as MPEG-TS and encrypted.
 */
const originOf = (written: Written) => liveOriginOf({
  ingest: { ...INGEST_DEFAULTS, windowSeconds: 60, publisherOf: (pushed) => ({ channel: "ch1", pipeline: pushed, servesPlaylists: false }) },
  serve: {
    ...SERVE_DEFAULTS,
    fetch: (request) => {
      const bytes = written.get(request.url)
      return Promise.resolve(bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes.slice()))
    }
  },
  streamOf: (name, { ingest }): Stream => {
    const vod: Stream = { source: { upstream: `${HARVESTED}manifest.mpd`, readsFrom: [] } }
    if (name === "vod") return vod
    if (name === "vod-ts") return { ...vod, segments: "ts" }
    if (name === "vod-cenc") return { ...vod, protection: () => cenc }
    return { source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } } }
  }
})

const initsOf = async ({ receiver }: LiveOrigin, pipeline: string) => {
  for (const track of TRACKS) await receiver.put(`${pipeline}/${track}/init.${MEDIA[track].extension}`, MEDIA[track].init, null)
}

const timescaleOf = async ({ receiver }: LiveOrigin, track: typeof TRACKS[number]) => trackIn(await receiver.ingest.windowOf("ch1"), track)!.timescale

const segmentOf = async (live: LiveOrigin, pipeline: string, name: string, seconds: number) => {
  for (const track of TRACKS) {
    const timescale = await timescaleOf(live, track)
    await live.receiver.put(`${pipeline}/${track}/${name}.${MEDIA[track].extension}`, rebaseSegmentDecodeTime(MEDIA[track].segment, Math.round(seconds * timescale)), null)
  }
}

/**
 * Two pipelines push, the backup a segment behind; p0 dies and the channel fails over to p1 at segment 6; then p1's
 * encoder restarts on a timeline back at zero, which opens a second Period.
 */
const published = async (live: LiveOrigin) => {
  await initsOf(live, "p0")
  await initsOf(live, "p1")
  for (let n = 0; n < 6; n++) {
    await segmentOf(live, "p0", `Segment(${n})`, n * SECONDS)
    if (n > 0) await segmentOf(live, "p1", `Segment(${n - 1})`, (n - 1) * SECONDS)
    await adjust(live.receiver, SECONDS * 1000)
  }
  for (let n = 5; n < 10; n++) {
    await segmentOf(live, "p1", `Segment(${n})`, n * SECONDS)
    await adjust(live.receiver, SECONDS * 1000)
  }
  await initsOf(live, "p1")
  for (let n = 0; n < 4; n++) {
    await segmentOf(live, "p1", `Restart(${n})`, n * SECONDS)
    await adjust(live.receiver, SECONDS * 1000)
  }
}

/** The whole window as the channel lists it, and the epoch second its presentation time 0 falls on. */
const listedWindow = async ({ receiver }: LiveOrigin) => {
  const live = receiver.ingest.liveSourceOf("ch1")
  const channel = (await live.latestWindow()).listed({ seconds: null, within: null })!
  return { live, channel, zero: channel.edge.availabilityStartTime / 1000 }
}

const harvested = (written: Written, options: Omit<Parameters<typeof harvest>[0], "write" | "signal" | "maxSeconds">) =>
  harvest({ ...options, maxSeconds: HARVEST_MAX_SECONDS, signal: NEVER, write: async (path, bytes) => void written.set(`${HARVESTED}${path}`, bytes) })

/** The refusal a harvest rejects with; anything else fails the test. */
const refusalOf = async (harvesting: Promise<unknown>) => {
  try {
    await harvesting
  } catch (error) {
    if (error instanceof InvalidHarvestRange || error instanceof HarvestOutsideWindow) return error
    throw error
  }
  return assert.fail("the harvest was not refused")
}

/** Half a second into p0's segment 3, before the failover, to half a second into the restarted timeline's segment 1. */
const acrossBoth = async (origin: LiveOrigin, written: Written) => {
  await published(origin)
  const { channel, live, zero } = await listedWindow(origin)
  const video = channel.index.renditions.find(({ id }) => id === "v0")!.segments
  const restarted = video.findIndex(({ period }) => period !== undefined && period.start > 0)
  assert.isAbove(restarted, 9, "the channel opened a Period at the restart")
  const range = { from: new Date((zero + video[3]!.start + 0.5) * 1000), to: new Date((zero + video[restarted + 1]!.start + 0.5) * 1000) }
  return { channel, zero, range, restarted, result: await harvested(written, { live, ...range }) }
}

/** A test over its own origin and its own harvest. */
const harvesting = (test: (live: LiveOrigin, written: Written) => Promise<void>) => async () => {
  const written: Written = new Map()
  await using live = originOf(written)
  await test(live, written)
}

const textOf = async ({ origin }: LiveOrigin, name: string, path: string) => {
  const response = await served(origin, name, path)
  assert.strictEqual(response.status, 200, `${name}/${path}: ${new TextDecoder().decode(response.body)}`)
  return new TextDecoder().decode(response.body)
}

const bodyOf = async ({ origin }: LiveOrigin, name: string, path: string) => {
  const response = await served(origin, name, path)
  assert.strictEqual(response.status, 200, `${name}/${path}`)
  return response.body
}

const numbersIn = (playlist: string, extension: string) => [...playlist.matchAll(new RegExp(`^(\\d+)\\.${extension}$`, "gm"))].map((match) => Number(match[1]))

const secondsOf = (duration: string) => {
  const [, hours = "0", minutes = "0", seconds = "0"] = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(duration)!
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

const opensOnKeyFrame = async (bytes: Uint8Array, init: Uint8Array) => {
  using initInput = new Input({ source: new BufferSource(init), formats: ALL_FORMATS })
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS, initInput })
  return (await new EncodedPacketSink((await input.getPrimaryVideoTrack())!).getFirstPacket())?.type === "key"
}

describe("a harvest of a channel's window", () => {
  it("serves the whole segments covering the range byte for byte as the channel did, across a failover and a restart", harvesting(async (live, written) => {
      const { restarted } = await acrossBoth(live, written)
      for (const track of TRACKS) {
        const playlist = await textOf(live, "vod", `${track}/index.m3u8`)
        const numbers = numbersIn(playlist, "m4s")
        assert.strictEqual(numbers[0], 3, "the first segment is the one the range starts in")
        assert.strictEqual(numbers.at(-1), restarted + 1, "the last is the one it ends in")
        assert.deepStrictEqual(await bodyOf(live, "vod", `${track}/init.mp4`), await bodyOf(live, "ch1", `${track}/init.mp4`))
        for (const n of numbers) assert.deepStrictEqual(await bodyOf(live, "vod", `${track}/${n}.m4s`), await bodyOf(live, "ch1", `${track}/${n}.m4s`), `${track} ${n}`)
      }
      const init = await bodyOf(live, "vod", "v0/init.mp4")
      for (const n of numbersIn(await textOf(live, "vod", "v0/index.m3u8"), "m4s")) {
        assert.isTrue(await opensOnKeyFrame(await bodyOf(live, "vod", `v0/${n}.m4s`), init), `segment ${n} opens on a key frame`)
      }
  }))

  it("is a VOD in HLS, broken only where the encoder restarted, and a static MPD whose second Period opens where the first ends", harvesting(async (live, written) => {
      const { channel, range, result, zero } = await acrossBoth(live, written)
      for (const track of TRACKS) {
        const playlist = await textOf(live, "vod", `${track}/index.m3u8`)
        assert.include(playlist, "#EXT-X-PLAYLIST-TYPE:VOD")
        assert.include(playlist, "#EXT-X-ENDLIST")
        assert.lengthOf(playlist.match(/^#EXT-X-DISCONTINUITY$/gm) ?? [], 1, "the restart, and not the failover")
      }
      const mpd = await textOf(live, "vod", "manifest.mpd")
      assert.include(mpd, 'type="static"')
      const starts = [...mpd.matchAll(/<Period\b[^>]*\bstart="([^"]+)"/g)].map((match) => secondsOf(match[1]!))
      assert.lengthOf(starts, 2, mpd)
      const kept = channel.index.renditions.map(({ segments }) =>
        segments.filter(({ duration, start }) => zero + start + duration > range.from.getTime() / 1000 && zero + start < range.to.getTime() / 1000)
      )
      const restartsAt = kept[0]!.find(({ discontinuity }) => discontinuity === true)!.period!.start
      const first = Math.min(...kept.map((segments) => segments[0]!.start))
      const endOf = (segments: typeof kept[number]) => Math.max(...segments.map(({ duration, start }) => start + duration))
      const inRestart = ({ period }: typeof kept[number][number]) => period?.start === restartsAt
      const before = Math.max(...kept.map((segments) => endOf(segments.filter((segment) => !inRestart(segment))))) - first
      const after = Math.max(...kept.map((segments) => endOf(segments.filter(inRestart)))) - restartsAt
      assert.isAbove(restartsAt - first, before + 1, "the channel was off the air between the Periods")
      assert.deepStrictEqual(starts[0], 0)
      assert.closeTo(starts[1]!, before, 1e-3, "the VOD drops the seconds the encoder was down")
      const stated = secondsOf(/mediaPresentationDuration="([^"]+)"/.exec(mpd)![1]!)
      assert.closeTo(stated, before + after, 1e-3)
      assert.closeTo(result.duration, before + after, 1e-6)
      const listed = [...(await textOf(live, "vod", "v0/index.m3u8")).matchAll(/#EXTINF:([\d.]+)/g)].reduce((total, match) => total + Number(match[1]), 0)
      assert.closeTo(stated, listed, 0.1, "HLS and DASH list the same media")
      assert.strictEqual(result.startsAt.getTime(), Math.round((zero + first) * 1000))
      assert.isAtMost(result.startsAt.getTime(), range.from.getTime(), "whole segments cover the range")
  }))

  it("keeps every packager feature: encryption, MPEG-TS, a filter and a trim window across the Period", harvesting(async (live, written) => {
      await acrossBoth(live, written)
      const segment = numbersIn(await textOf(live, "vod", "v0/index.m3u8"), "m4s")[0]!
      assert.include(new TextDecoder().decode(await bodyOf(live, "vod-cenc", "v0/init.mp4")), "encv")
      assert.include(new TextDecoder().decode(await bodyOf(live, "vod-cenc", `v0/${segment}.m4s`)), "senc")
      const ts = await textOf(live, "vod-ts", "v0/index.m3u8")
      assert.strictEqual((await bodyOf(live, "vod-ts", `v0/${numbersIn(ts, "ts")[0]!}.ts`))[0], 0x47)
      assert.notInclude(await textOf(live, "vod", "master.m3u8?aws.manifestfilter=video_height:2000-4000"), "v0/index.m3u8")
      const timing = (mpd: string) => ({
        starts: [...mpd.matchAll(/<Period\b[^>]*\bstart="([^"]+)"/g)].map((match) => secondsOf(match[1]!)),
        duration: secondsOf(/mediaPresentationDuration="([^"]+)"/.exec(mpd)![1]!)
      })
      const whole = timing(await textOf(live, "vod", "manifest.mpd"))
      const trimmed = timing(await textOf(live, "vod", "manifest.mpd?start=4&end=20"))
      assert.lengthOf(trimmed.starts, 2)
      assert.strictEqual(trimmed.starts[0], 0)
      assert.isBelow(trimmed.duration, whole.duration, "the window starts later than the VOD")
      assert.closeTo(trimmed.duration - trimmed.starts[1]!, whole.duration - whole.starts[1]!, 1e-3, "the restart's Period moves with the window, and keeps its length")
  }))

  it("refuses a range the window does not hold, and one longer than the bound", harvesting(async (live, written) => {
      await published(live)
      const { live: source, zero } = await listedWindow(live)
      const before = await refusalOf(harvested(written, { live: source, from: new Date((zero - 10) * 1000), to: new Date((zero + 4) * 1000) }))
      assert.strictEqual(before._tag, "HarvestOutsideWindow")
      const after = await refusalOf(harvested(written, { live: source, from: new Date((zero + 4) * 1000), to: new Date((zero + 3600) * 1000) }))
      assert.strictEqual(after._tag, "HarvestOutsideWindow")
      const long = await refusalOf(harvested(written, { live: source, from: new Date(zero * 1000), to: new Date((zero + HARVEST_MAX_SECONDS + 1) * 1000) }))
      assert.strictEqual(long._tag, "InvalidHarvestRange")
      assert.strictEqual(written.size, 0, "nothing is written for a refused range")
  }))

  it("hands back a splice the range carried at its place on the VOD's timeline, in the segment's bytes and in no manifest", harvesting(async (live, written) => {
      await published(live)
      const splice = emsgOf({ scheme: SCTE35, id: 7, presentation: 9, duration: 30, message: SPLICE }, 90_000)
      for (const track of TRACKS) {
        const timescale = await timescaleOf(live, track)
        const segment = rebaseSegmentDecodeTime(MEDIA[track].segment, 8 * timescale)
        await live.receiver.put(`p1/${track}/Restart(4).${MEDIA[track].extension}`, track === "v0" ? concat(splice, segment) : segment, null)
      }
      const { channel, live: source, zero } = await listedWindow(live)
      const [video] = channel.index.renditions.map(({ segments }) => segments)
      const signalled = channel.index.events!.find(({ id }) => id === 7)!
      const result = await harvested(written, { live: source, from: new Date((zero + video![3]!.start) * 1000), to: new Date((zero + signalled.start + 0.1) * 1000) })
      const restart = video!.find(({ discontinuity }) => discontinuity === true)!.period!.start
      const opens = secondsOf([...(await textOf(live, "vod", "manifest.mpd")).matchAll(/<Period\b[^>]*\bstart="([^"]+)"/g)][1]![1]!)
      assert.deepStrictEqual(result.events.map(({ id }) => id), [7])
      assert.closeTo(result.events[0]!.start, opens + signalled.start - restart, 1e-6, "as far into the restart's Period as it was live")
      assert.strictEqual(result.events[0]!.message, base64Of(SPLICE))
      const last = numbersIn(await textOf(live, "vod", "v0/index.m3u8"), "m4s").at(-1)!
      assert.deepStrictEqual((await bodyOf(live, "vod", `v0/${last}.m4s`)).subarray(0, splice.length), splice)
      assert.notInclude(await textOf(live, "vod", "manifest.mpd"), "EventStream")
  }))
})
