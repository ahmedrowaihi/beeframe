import { key, kid } from "beeframe/packager/fixtures/Ts"
import { base64Of, bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { memoryStore, type Store } from "beeframe/store/Store"
import { buildCommonPssh, iterateIsobmffBoxes, parsePsshBoxContents, psshContentsOffset, rebaseSegmentDecodeTime } from "mediabunny"
import { type KeyPeriod, type Protection, type SegmentKeyPeriod, staticProtection, SYSTEM_ID } from "beeframe/packager/drm/Domain"
import { INGEST_DEFAULTS, servedAsPushed } from "beeframe/ingest/Ingest"
import { encodeCue } from "beeframe/scte35"
import { emsgOf } from "beeframe/scte35/Emsg"
import { ingestFixture, RECORDED, VIDEO_TIMESCALE } from "../publisher.ts"
import { type LiveOrigin, liveOriginOf, served } from "./Served.ts"
import { ENDPOINT_ERRORS, LIVE_MANIFESTS, type LiveManifests } from "beeframe/packager/Stream"

/** Every ingest fixture here is two seconds, so a window of N segments is 2N seconds. */
const SEGMENT_SECONDS = 2

/**
 * The push sequence recorded for `beeframe/ingest`, replayed here rather than recorded twice.
 *
 * Found through the dependency rather than by counting directories, so moving either package cannot break it.
 */



const VIDEO = RECORDED.filter((push) => push.path.endsWith(".cmfv") && !push.path.includes("init"))

/** The three video segments again, six seconds further on, as a publisher that keeps sending pushes them. */
const loop = (round: number) =>
  VIDEO.map((push, index) => ({
    path: `ch1/v0/${round * 3 + index + 1}.cmfv`,
    bytes: rebaseSegmentDecodeTime(ingestFixture(push.file), round * 6 * VIDEO_TIMESCALE)
  }))

const protection = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey", "widevine"] })


/** What these tests' manifests state unless one says otherwise: every segment retained, the first one dated, no delay. */
const PLAIN: LiveManifests = { ...LIVE_MANIFESTS, programDateTimeInterval: null }

type Protect = (tracks: ReadonlyArray<number>) => Protection

const protect: Protect = (tracks) => ({ ...protection, keys: tracks.map((trackId) => ({ trackId, kid, key })) })

/** Every id is the ingested channel of the same name, under `manifestsOf`, and protected where `protection` is given. */
const liveOrigin = (
  windowSegments: number,
  manifestsOf: (id: string) => LiveManifests,
  protection: Protect | undefined,
  store: Store = memoryStore()
) =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, publisherOf: servedAsPushed, windowSeconds: windowSegments * SEGMENT_SECONDS },
    store,
    streamOf: (name, { ingest }) => {
      const source = { live: ingest.liveSourceOf(name), manifests: manifestsOf(name) }
      return protection === undefined ? { source } : { source, protection }
    }
  })

const serve = (windowSegments: number, protectLive = false, manifests: Partial<LiveManifests> = {}) =>
  liveOrigin(windowSegments, () => ({ ...PLAIN, ...manifests }), protectLive ? protect : undefined)

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const push = async (live: LiveOrigin, pushes: ReadonlyArray<{ readonly path: string; readonly file: string }> = RECORDED) => {
  for (const each of pushes) await live.receiver.put(each.path, ingestFixture(each.file), null)
}

const pushLoop = async (live: LiveOrigin, round: number, skip = "") => {
  for (const each of loop(round)) {
    if (skip !== "" && each.path.endsWith(skip)) continue
    await live.receiver.put(each.path, each.bytes, null)
  }
}

const segmentsIn = (playlist: string) => playlist.match(/^\d+\.m4s$/gm) ?? []

/**
 * Two streams over one ingested channel, the way a deployment offers a plain and a low-latency ladder:
 * `ch1` lists four seconds, dates every two and advises a DASH delay; `ch1-ll` lists all of it with parts.
 */
const WINDOWED: LiveManifests = { ...LIVE_MANIFESTS, windowSeconds: 4, lowLatency: false, presentationDelay: 12 }

const twoStreamsOrigin = (windowSegments: number) =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, publisherOf: servedAsPushed, windowSeconds: windowSegments * SEGMENT_SECONDS },
    streamOf: (name, { ingest }) => {
      const lowLatency = name.endsWith("-ll")
      return { source: { live: ingest.liveSourceOf(lowLatency ? name.slice(0, -3) : name), manifests: lowLatency ? PLAIN : WINDOWED } }
    }
  })

const countedOrigin = (reads: Array<string>, inner = memoryStore()) =>
  liveOrigin(10, () => PLAIN, undefined, ({ ...inner, read: (key) => (reads.push(key), inner.read(key)) }))

describe("what a live request reads from the store", () => {
  it("reads the segment and nothing else, and never probes for a pushed object on a channel that has none", async () => {
    const reads: Array<string> = []
    {
    await using live = countedOrigin(reads)
    await push(live)
    reads.length = 0
    const segment = await served(live.origin, "ch1", "v0/1.m4s")
    assert.strictEqual(segment.status, 200)
    }
    /** The window is folded in this process, so a segment request reads the bytes it serves and no more. */
    assert.strictEqual(reads.length, 1, reads.join(", "))
    assert.notInclude(reads.join(), "ingest/ch1/v0/1.m4s,", "the probe read a key no Interface-2 publisher wrote")
  })

  it("serves a pushed playlist and a built segment from one channel, and a second instance over the same store does too", async () => {
    const shared = memoryStore()
    const playlist = "#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n0.m4s\n"
    {
    await using live = countedOrigin([], shared)
    await push(live)
    await live.receiver.put("ch1/v1/index.m3u8", new TextEncoder().encode(playlist), null)
    }
    await using restarted = countedOrigin([], shared)
    const listed = await served(restarted.origin, "ch1", "v1/index.m3u8")
    const segment = await served(restarted.origin, "ch1", "v0/1.m4s")
    assert.strictEqual(listed.status, 200)
    assert.strictEqual(text(listed.body), playlist)
    assert.strictEqual(segment.status, 200)
  })
})

describe("a live channel", () => {
  it("offers the pushed audio and video, and never the timed-metadata track, on HLS and on DASH alike", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const master = await served(origin, "ch1", "master.m3u8")
    assert.strictEqual(master.status, 200, text(master.body))
    assert.include(text(master.body), "v0/index.m3u8")
    assert.include(text(master.body), "a0/index.m3u8")
    assert.notInclude(text(master.body), "m0/index.m3u8")

    const mpd = await served(origin, "ch1", "manifest.mpd")
    assert.include(text(mpd.body), `id="v0"`)
    assert.include(text(mpd.body), `id="a0"`)
    assert.notInclude(text(mpd.body), `id="m0"`, "a manifest that maps every pushed track offers metadata where the video should be")
  })

  /**
   * A publisher whose audio encoder dies keeps sending video. Eviction runs on a push and only on the
   * track pushed, so the stopped track never ages out: it stays offered with the segments it had, while
   * the live one advances past it. That is deliberate as far as a player is concerned — an MSE
   * `SourceBuffer` is opened once from the master's `CODECS`, so withdrawing a rendition mid-stream is
   * worse than offering a stale one — but nothing bounds how stale it may get, and this pins which of
   * those two the origin does.
   */
  it("keeps offering a track the publisher stopped sending, since eviction only runs on a push", async () => {
    await using live = serve(3)
    const { origin } = live
    const sequenceOf = (playlist: string) => Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)?.[1])
    const listed = async (track: string) => sequenceOf(text((await served(origin, "ch1", `${track}/index.m3u8`)).body))

    await push(live)
    assert.include(text((await served(origin, "ch1", "master.m3u8")).body), "a0/index.m3u8")
    const audioWas = await listed("a0")

    /** Video keeps arriving; audio does not. Two rounds of three segments outruns a three-segment window. */
    for (const round of [1, 2]) {
      for (const each of loop(round)) await live.receiver.put(each.path, each.bytes, null)
    }
    const master = text((await served(origin, "ch1", "master.m3u8")).body)
    assert.include(master, "v0/index.m3u8")
    assert.include(master, "a0/index.m3u8", "a rendition a player may already have chosen is not withdrawn under it")

    /** The video window moved on and the audio one did not: eviction is a thing a push does to its own track. */
    assert.strictEqual(await listed("a0"), audioWas, "audio evicted nothing further, because nothing was pushed to it")
    assert.isAbove(await listed("v0"), audioWas, "video evicted, because it kept being pushed")
  })

  it("writes a live playlist: no ENDLIST, the media sequence the window has evicted, and the target it measured", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const media = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.notInclude(media, "#EXT-X-ENDLIST")
    assert.notInclude(media, "#EXT-X-PLAYLIST-TYPE")
    assert.notInclude(media, "#EXT-X-MEDIA-SEQUENCE", "nothing has been evicted yet, and an absent media sequence is zero")
    assert.include(media, "#EXT-X-TARGETDURATION:2")
    assert.deepStrictEqual(segmentsIn(media), ["0.m4s", "1.m4s", "2.m4s"])
    assert.include(media, "#EXTINF:2")
  })

  /**
   * `ProgramDateTimeIntervalSeconds` and `@suggestedPresentationDelay` on a MediaPackage endpoint: a player
   * needs the first to seek by time of day, and the second to know how far behind the edge to sit.
   */
  it("states the wall clock at the configured interval, and the delay a DASH player is advised", async () => {
    await using live = serve(10, false, { programDateTimeInterval: 4, presentationDelay: 12 })
    const { origin } = live
    await push(live)
    const media = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    const dates = media.split("\n").filter((line) => line.startsWith("#EXT-X-PROGRAM-DATE-TIME:"))
    /** Three two-second segments at a four-second interval: the first is dated, then the one four seconds on. */
    assert.lengthOf(dates, 2, media)
    assert.match(dates[0]!, /^#EXT-X-PROGRAM-DATE-TIME:\d{4}-\d{2}-\d{2}T/)
    const apart = Date.parse(dates[1]!.slice("#EXT-X-PROGRAM-DATE-TIME:".length)) - Date.parse(dates[0]!.slice("#EXT-X-PROGRAM-DATE-TIME:".length))
    assert.strictEqual(apart, 4000, "dated four seconds apart, as stated")

    const mpd = text((await served(origin, "ch1", "manifest.mpd")).body)
    assert.include(mpd, 'suggestedPresentationDelay="PT12S"')
  })

  it("states the wall clock on the first segment only, and advises no delay, when neither is configured", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const media = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.lengthOf(media.split("\n").filter((line) => line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")), 1)
    assert.notInclude(text((await served(origin, "ch1", "manifest.mpd")).body), "suggestedPresentationDelay")
  })

  /** One ingest, two streams: each states its own window, its own wall clock and its own view of parts. */
  it("serves a plain stream and a low-latency one over one channel, each listing what its manifests state", async () => {
    await using live = twoStreamsOrigin(10)
    const { origin } = live
    await push(live)
    const plain = await served(origin, "ch1", "master.m3u8")
    const low = await served(origin, "ch1-ll", "master.m3u8")
    assert.strictEqual(plain.status, 200, text(plain.body))
    assert.strictEqual(low.status, 200)
    assert.include(text(plain.body), "v0/index.m3u8")

    /** `ch1` lists four seconds and no parts. */
    const media = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.include(media, "#EXTINF:2")
    assert.deepStrictEqual(segmentsIn(media), ["1.m4s", "2.m4s"], media)
    /** Two wall-clock times at the two-second interval it states; the other states one. */
    assert.lengthOf(media.split("\n").filter((line) => line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")), 2, media)
    /** `ch1-ll` states no window, so it lists everything retained. */
    const lowMedia = text((await served(origin, "ch1-ll", "v0/index.m3u8")).body)
    assert.deepStrictEqual(segmentsIn(lowMedia), ["0.m4s", "1.m4s", "2.m4s"], lowMedia)
    assert.lengthOf(lowMedia.split("\n").filter((line) => line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")), 1, lowMedia)
    assert.include(text((await served(origin, "ch1", "manifest.mpd")).body), 'suggestedPresentationDelay="PT12S"')

    /** And a rendition the channel does not carry is a 404, not a guess. */
    assert.strictEqual((await served(origin, "ch1", "nosuch/index.m3u8")).status, 404)
  })

  it("holds a live manifest for half its target duration, not for the VOD manifest age", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    for (const path of ["master.m3u8", "manifest.mpd", "v0/index.m3u8"]) {
      const response = await served(origin, "ch1", path)
      assert.strictEqual(response.headers["cache-control"], "public, max-age=1, stale-while-revalidate=0", path)
      assert.match(response.headers.etag!, /^"[0-9a-f]{64}"$/, path)
    }
  })

  it("states the window it serves in the MPD: dynamic, its time-shift depth and how soon to come back", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const mpd = text((await served(origin, "ch1", "manifest.mpd")).body)
    assert.include(mpd, `type="dynamic"`)
    assert.match(mpd, /minimumUpdatePeriod="PT2(\.\d+)?S"/, "a segment, as the pushes themselves measured it")
    assert.match(mpd, /timeShiftBufferDepth="PT6(\.\d+)?S"/, "three segments of window, measured rather than configured")
    assert.include(mpd, "availabilityStartTime=")
    assert.notInclude(mpd, "mediaPresentationDuration")
    assert.include(mpd, `startNumber="0"`)
  })

  it("states the depth the shortest track reaches, since a player seeking past it finds nothing", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    await live.receiver.put(loop(1)[0]!.path, loop(1)[0]!.bytes, null)
    const mpd = text((await served(origin, "ch1", "manifest.mpd")).body)
    assert.match(mpd, /timeShiftBufferDepth="PT6(\.\d+)?S"/, "video reaches eight seconds back and audio six, and six is as far as a player may seek")
  })

  it("slides: the media sequence is what has been evicted, the numbers keep up, and the bytes follow", async () => {
    await using live = serve(2)
    const { origin } = live
    await push(live)
    const before = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.include(before, "#EXT-X-MEDIA-SEQUENCE:1", "a window of two, with three pushed")
    assert.deepStrictEqual(segmentsIn(before), ["1.m4s", "2.m4s"])

    await pushLoop(live, 1)
    const after = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.include(after, "#EXT-X-MEDIA-SEQUENCE:4")
    assert.deepStrictEqual(segmentsIn(after), ["4.m4s", "5.m4s"])

    const segment = await served(origin, "ch1", "v0/5.m4s")
    assert.strictEqual(segment.status, 200)
    assert.deepStrictEqual(segment.body, loop(1).at(-1)!.bytes)
    const gone = await served(origin, "ch1", "v0/1.m4s")
    assert.strictEqual(gone.status, 404, "a segment the window let go of is no longer served")
    assert.strictEqual(gone.headers["cache-control"], "no-store")
  })

  it("announces a discontinuity where a push never arrived", async () => {
    await using live = serve(20)
    const { origin } = live
    await push(live)
    await pushLoop(live, 1)
    const whole = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.notInclude(whole, "#EXT-X-DISCONTINUITY")

    await pushLoop(live, 2, "7.cmfv")
    const broken = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.include(broken, "#EXT-X-DISCONTINUITY")
    assert.strictEqual((broken.match(/#EXT-X-DISCONTINUITY\b/g) ?? []).length, 1)
  })

  it("serves the init and a segment as they were pushed, with a validator of their own", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const init = await served(origin, "ch1", "v0/init.mp4")
    assert.deepStrictEqual(init.body, ingestFixture("v0-init.cmfv"))
    assert.include(init.headers["cache-control"]!, "immutable")

    const segment = await served(origin, "ch1", "v0/1.m4s")
    assert.deepStrictEqual(segment.body, ingestFixture("v0-2.cmfv"))
    assert.strictEqual(segment.headers["accept-ranges"], "bytes")
    const again = await served(origin, "ch1", "v0/1.m4s", { ifNoneMatch: segment.headers.etag })
    assert.strictEqual(again.status, 304)
    assert.strictEqual(again.body.length, 0)

    const part = await served(origin, "ch1", "v0/1.m4s", { range: "bytes=0-99" })
    assert.strictEqual(part.status, 206)
    assert.deepStrictEqual(part.body, segment.body.subarray(0, 100))
  })

  /** Retention and advertisement are different numbers, and a segment behind the manifest is what a startover request reaches. */
  it("lists fewer segments than it keeps, and still serves one the manifest no longer names", async () => {
    await using live = serve(4, false, { windowSeconds: 4 })
    const { origin } = live
    await push(live)
    const playlist = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.deepStrictEqual(segmentsIn(playlist), ["1.m4s", "2.m4s"], "the newest two of the three kept")
    assert.include(playlist, "#EXT-X-MEDIA-SEQUENCE:1", "numbered from the first it lists, not the first it holds")

    const behind = await served(origin, "ch1", "v0/0.m4s")
    assert.strictEqual(behind.status, 200, "a segment the manifest stopped naming is still retained and fetchable")
  })

  /** `start` and `end` on a channel are epoch seconds: a client knows it only by the `availabilityStartTime` its MPD publishes. */
  it("selects a channel's segments by the wall clock, refuses a range it no longer holds, and responds 404 for a stream nobody is pushing", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    assert.deepStrictEqual(segmentsIn(text((await served(origin, "ch1", "v0/index.m3u8")).body)), ["0.m4s", "1.m4s", "2.m4s"])

    const ranged = await served(origin, "ch1", "v0/index.m3u8?start=2&end=6")
    assert.strictEqual(ranged.status, 200)
    assert.deepStrictEqual(segmentsIn(text(ranged.body)), ["1.m4s", "2.m4s"], "the segment spanning [0, 2) is before the range")

    const far = await served(origin, "ch1", "v0/index.m3u8?start=100&end=102")
    assert.strictEqual(far.status, 400)
    assert.include(text(far.body), "WindowOutsideStream")
    const nothing = await served(origin, "ch2", "master.m3u8")
    assert.strictEqual(nothing.status, 404)
    assert.strictEqual(nothing.headers["cache-control"], "no-store")
  })

  /** One bound is the common request, and a range with no width fails differently from one the window no longer holds. */
  it("takes start or end alone, and tells a malformed range from one it no longer holds", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const listed = async (query: string) => {
      const response = await served(origin, "ch1", `v0/index.m3u8${query}`)
      return { status: response.status, segments: segmentsIn(text(response.body)), body: text(response.body) }
    }

    const from = await listed("?start=2")
    assert.deepStrictEqual([from.status, from.segments], [200, ["1.m4s", "2.m4s"]], "start alone runs to the live edge")

    const upTo = await listed("?end=2")
    assert.deepStrictEqual([upTo.status, upTo.segments], [200, ["0.m4s"]], "end alone runs from as far back as the window holds")

    const empty = await listed("?start=4&end=4")
    assert.strictEqual(empty.status, 400)
    assert.include(empty.body, "BadQuery", "a range with no width never reaches the window")

    const ahead = await listed("?start=6")
    assert.strictEqual(ahead.status, 400)
    assert.include(ahead.body, "WindowOutsideStream", "a well-formed range past the live edge holds no segment")
  })

  /** MediaPackage: an `end` in the future is an event manifest that grows until the end time, then a VOD one. */
  it("serves a range whose end the media has reached as finished, and one it has not as still live", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const closed = text((await served(origin, "ch1", "v0/index.m3u8?start=0&end=4")).body)
    assert.deepStrictEqual(segmentsIn(closed), ["0.m4s", "1.m4s"])
    assert.include(closed, "#EXT-X-ENDLIST", "nothing more will be listed, so a player plays from the start and stops polling")
    const mpd = text((await served(origin, "ch1", "manifest.mpd?start=0&end=4")).body)
    assert.notInclude(mpd, "minimumUpdatePeriod")
    assert.include(mpd, "mediaPresentationDuration")

    const open = text((await served(origin, "ch1", "v0/index.m3u8?start=0&end=100")).body)
    assert.notInclude(open, "#EXT-X-ENDLIST", "the media has not reached the end yet")
    assert.include(text((await served(origin, "ch1", "manifest.mpd?start=0&end=100")).body), "minimumUpdatePeriod")
  })

  /** `timeShiftBufferDepth` is what the manifest's own timeline addresses, not what the window retains. */
  it("promises only the depth it lists, not the depth it retains", async () => {
    await using live = serve(4, false, { windowSeconds: 4 })
    const { origin } = live
    await push(live)
    const mpd = text((await served(origin, "ch1", "manifest.mpd")).body)
    assert.strictEqual((mpd.match(/<S [^>]*\/>/g) ?? []).length, 4, "two of the three kept, on each of two tracks")
    assert.match(mpd, /timeShiftBufferDepth="PT4(\.\d+)?S"/, "four seconds listed, not the six retained")
  })

  /** `manifest_window_seconds:N` lets one URL serve devices with different playlist budgets; widening would name what is gone. */
  it("lets a request narrow the manifest window, and never widen it", async () => {
    await using live = serve(4, false, { windowSeconds: 4 })
    const { origin } = live
    await push(live)
    const listed = async (query: string) => {
      const response = await served(origin, "ch1", `v0/index.m3u8${query}`)
      return { status: response.status, segments: segmentsIn(text(response.body)), body: text(response.body) }
    }

    const configured = await listed("")
    assert.deepStrictEqual(configured.segments, ["1.m4s", "2.m4s"], "four seconds of the six retained")

    const narrower = await listed("?aws.manifestsettings=manifest_window_seconds:2")
    assert.deepStrictEqual(narrower.segments, ["2.m4s"], "a device requesting two seconds gets one segment")

    const wider = await listed("?aws.manifestsettings=manifest_window_seconds:600")
    assert.deepStrictEqual(wider.segments, ["1.m4s", "2.m4s"], "requesting more than the stream lists changes nothing")

    const nonsense = await listed("?aws.manifestsettings=bogus:2")
    assert.strictEqual(nonsense.status, 400)
    assert.include(nonsense.body, "BadQuery")
  })

  /** MediaPackage's `clip_start_time` blocks what came before it, the window sliding on as ever; `start` would fix where it opens. */
  it("lists nothing before a request's clip start, and never more than the window", async () => {
    await using live = serve(4, false, { windowSeconds: 4 })
    const { origin } = live
    await push(live)
    const listed = async (query: string) => segmentsIn(text((await served(origin, "ch1", `v0/index.m3u8${query}`)).body))
    assert.deepStrictEqual(await listed("?aws.manifestsettings=clip_start_time:4"), ["2.m4s"])
    assert.deepStrictEqual(await listed("?aws.manifestsettings=clip_start_time:0"), ["1.m4s", "2.m4s"], "the window, not the clip, decides how far back")
    assert.deepStrictEqual(await listed("?aws.manifestsettings=clip_start_time:1970-01-01T00:00:04Z"), ["2.m4s"])
  })

  /** MediaPackage appends a request's time-shift parameters to each child manifest URL, so a player's media playlists shift as its master did. */
  it("carries a master's time shift onto every media playlist it lists", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const master = text((await served(origin, "ch1", "master.m3u8?aws.manifestsettings=start:0;end:4")).body)
    const uri = master.split("\n").find((line) => line.startsWith("v0/"))!
    assert.strictEqual(uri, "v0/index.m3u8?start=0&end=4")
    const media = text((await served(origin, "ch1", uri)).body)
    assert.include(media, "#EXT-X-ENDLIST")
    assert.include(master, 'URI="a0/index.m3u8?start=0&end=4"')
  })

  it("filters a live manifest the way it filters a finished stream's", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    const filtered = await served(origin, "ch1", "master.m3u8?aws.manifestfilter=video_height:91-2160")
    assert.strictEqual(filtered.status, 200, text(filtered.body))
    assert.notInclude(text(filtered.body), "v0/index.m3u8")
    assert.include(text(filtered.body), "a0/index.m3u8")
    const media = await served(origin, "ch1", "v0/index.m3u8")
    const ignored = await served(origin, "ch1", "v0/index.m3u8?aws.manifestfilter=video_height:0-90")
    assert.strictEqual(ignored.status, 200)
    assert.strictEqual(text(ignored.body), text(media.body), "a filter narrows the manifest, never a media playlist")
  })
})

/** The same length and the same boxes, one byte of media apart: what a publisher reusing an object name pushes. */
const altered = (bytes: Uint8Array) => {
  const copy = Uint8Array.from(bytes)
  copy[copy.length - 1]! ^= 0xff
  return copy
}

describe("a live segment's validator", () => {
  it("changes when an object of the same length is pushed again under the same name", async () => {
    await using live = serve(10)
    const { origin } = live
    await live.receiver.put("ch1/v0/init.cmfv", ingestFixture("v0-init.cmfv"), null)
    await live.receiver.put("ch1/v0/1.cmfv", ingestFixture("v0-1.cmfv"), null)
    await live.receiver.put("ch1/v0/2.cmfv", rebaseSegmentDecodeTime(ingestFixture("v0-1.cmfv"), 2 * VIDEO_TIMESCALE), null)
    const first = await served(origin, "ch1", "v0/1.m4s")
    assert.strictEqual(first.status, 200, text(first.body))

    await live.receiver.remove("ch1/v0/2.cmfv")
    const again = altered(rebaseSegmentDecodeTime(ingestFixture("v0-1.cmfv"), 2 * VIDEO_TIMESCALE))
    await live.receiver.put("ch1/v0/2.cmfv", again, null)
    const after = await served(origin, "ch1", "v0/2.m4s")
    assert.deepStrictEqual(after.body, again, "the re-pushed object is what is now served under that name")
    assert.strictEqual(after.body.length, first.body.length)
    assert.notStrictEqual(after.headers.etag, first.headers.etag, "a cache holding the old validator would get a 304 for different media")
  })
})

describe("a live segment's media quality confidence score", () => {
  it("is republished in CMSD-Static as the publisher stated it on the push, on GET and HEAD, and on nothing it was not stated for", async () => {
    await using live = serve(10)
    const { origin } = live
    await live.receiver.put("ch1/v0/init.cmfv", ingestFixture("v0-init.cmfv"), null)
    const pushedWith = (path: string, file: string, cmsd: string) =>
      live.receiver.receive(new Request(`http://receiver.test/${path}`, { method: "PUT", body: ingestFixture(file), headers: { "cmsd-static": cmsd } }))
    assert.isTrue((await pushedWith("ch1/v0/1.cmfv", "v0-1.cmfv", `com.amazonaws-mqcs="87"`)).ok)
    await live.receiver.put("ch1/v0/2.cmfv", ingestFixture("v0-2.cmfv"), null)
    await pushedWith("ch1/v0/3.cmfv", "v0-3.cmfv", "ot=v")
    assert.strictEqual((await served(origin, "ch1", "v0/0.m4s")).headers["cmsd-static"], `st=l,com.amazonaws-mqcs="87"`)
    const head = await origin.fetch(new Request("http://origin.test/ch1/v0/0.m4s", { method: "HEAD" }))
    assert.strictEqual(head.headers.get("cmsd-static"), `st=l,com.amazonaws-mqcs="87"`)
    assert.strictEqual((await served(origin, "ch1", "v0/1.m4s")).headers["cmsd-static"], "st=l")
    assert.strictEqual((await served(origin, "ch1", "v0/2.m4s")).headers["cmsd-static"], "st=l")
    assert.strictEqual((await served(origin, "ch1", "v0/init.mp4")).headers["cmsd-static"], "ot=i,st=l")
    assert.strictEqual((await served(origin, "ch1", "v0/index.m3u8")).headers["cmsd-static"], "ot=m,st=l")
  })

  it("refuses every manifest under endpointErrors.slate while a listed segment was pushed scored 0, and serves them again once it leaves the window", async () => {
    const statusesOf = async (live: LiveOrigin) =>
      Promise.all(["master.m3u8", "v0/index.m3u8", "manifest.mpd"].map(async (path) => (await live.origin.fetch(new Request(`http://origin.test/ch1/${path}`))).status))
    const scored = async (live: LiveOrigin, round: number, scoreOf: (index: number) => number) => {
      for (const [index, each] of loop(round).entries()) {
        const response = await live.receiver.receive(new Request(`http://receiver.test/${each.path}`, { method: "PUT", body: each.bytes, headers: { "cmsd-static": `com.amazonaws-mqcs=${scoreOf(index)}` } }))
        assert.isTrue(response.ok)
      }
    }
    for (const slate of [true, false]) {
      await using live = serve(3, false, { endpointErrors: { ...ENDPOINT_ERRORS, slate } })
      await live.receiver.put("ch1/v0/init.cmfv", ingestFixture("v0-init.cmfv"), null)
      await scored(live, 0, (index) => (index === 1 ? 0 : 100))
      assert.deepStrictEqual(await statusesOf(live), slate ? [404, 404, 404] : [200, 200, 200])
      await scored(live, 1, () => 100)
      assert.deepStrictEqual(await statusesOf(live), [200, 200, 200])
    }
  })
})

describe("a pass-through segment's validator", () => {
  it("changes when an object of the same length is pushed again under the same name", async () => {
    await using live = serve(10)
    const { origin } = live
    const segment = (fill: number) => new Uint8Array(376).map((_, i) => (i % 188 === 0 ? 0x47 : fill))
    await live.receiver.put("ch1/index_00001.ts", segment(1), null)
    const first = await served(origin, "ch1", "index_00001.ts")
    assert.strictEqual(first.status, 200, text(first.body))

    await live.receiver.put("ch1/index_00001.ts", segment(2), null)
    const after = await served(origin, "ch1", "index_00001.ts")
    assert.deepStrictEqual(after.body, segment(2))
    assert.strictEqual(after.body.length, first.body.length)
    assert.notStrictEqual(after.headers.etag, first.headers.etag, "a cache holding the old validator would get a 304 for different media")
  })
})

describe("a protected live channel", () => {
  it("responds to a conditional before it reads or encrypts the segment", async () => {
    const store = memoryStore()
    await using live = liveOrigin(10, () => PLAIN, protect, store)
    const { origin } = live
    await push(live)
    const first = await served(origin, "ch1", "v0/0.m4s")
    assert.strictEqual(first.status, 200, text(first.body))

    await store.remove("ingest/ch1/v0/1.cmfv")
    const again = await served(origin, "ch1", "v0/0.m4s", { ifNoneMatch: first.headers.etag })
    assert.strictEqual(again.status, 304, "the bytes were gone, so a 304 proves none were read or encrypted")
    assert.strictEqual(again.body.length, 0)
  })

  it("signals the key in the playlist and encrypts the pushed bytes on the way out", async () => {
    await using live = serve(10, true)
    const { origin } = live
    await push(live)
    const media = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.include(media, "#EXT-X-KEY:METHOD=SAMPLE-AES")
    assert.notInclude(media.toLowerCase(), hexOf(key))

    const mpd = text((await served(origin, "ch1", "manifest.mpd")).body)
    assert.include(mpd, "ContentProtection")

    const segment = await served(origin, "ch1", "v0/0.m4s")
    assert.strictEqual(segment.status, 200, text(segment.body))
    assert.notDeepEqual(segment.body, ingestFixture("v0-1.cmfv"), "the bytes served are not the bytes pushed")
    assert.isAbove(segment.body.length, 0)

    const init = (await served(origin, "ch1", "v0/init.mp4")).body
    assert.notDeepEqual(init, ingestFixture("v0-init.cmfv"), "the init states the encryption")
    const moov = [...iterateIsobmffBoxes(init)].find(({ type }) => type === "moov")!
    const boxes = [...iterateIsobmffBoxes(init, moov.start + moov.headerSize, moov.start + moov.size)]
      .filter(({ type }) => type === "pssh")
      .map(({ size, start }) => init.subarray(start, start + size))
    const contents = boxes.map((box) => parsePsshBoxContents(box.subarray(psshContentsOffset(box))))
    assert.deepStrictEqual(contents.map(({ systemId }) => systemId), [SYSTEM_ID.clearkey, SYSTEM_ID.widevine].map((id) => id.replaceAll("-", "")))
    assert.deepStrictEqual(contents[0]!.keyIds, [hexOf(kid)])
    assert.include(hexOf(contents[1]!.data), hexOf(kid))
    for (const box of boxes) assert.include(mpd, Buffer.from(box).toString("base64"), "the MPD signals another pssh than the init's")
    const clear = await served(origin, "ch1", "a0/0.m4s")
    assert.strictEqual(clear.status, 200)
  })

  it("encrypts a live segment to the same bytes under the same validator on every request", async () => {
    await using live = serve(10, true)
    const { origin } = live
    await push(live)
    const first = await served(origin, "ch1", "v0/0.m4s")
    const second = await served(origin, "ch1", "v0/0.m4s")
    assert.deepStrictEqual(second.body, first.body)
    assert.strictEqual(second.headers.etag, first.headers.etag)
  })
})

describe("a live channel rotating keys", () => {
  const kidTwo = bytesOfHex("aa1112131415161718191a1b1c1d1e1f")!
  const keyTwo = bytesOfHex("bb2122232425262728292a2b2c2d2e2f")!
  const kidThree = bytesOfHex("cc1112131415161718191a1b1c1d1e1f")!
  const bothKeys = [{ uuid: SYSTEM_ID.clearkey, pssh: buildCommonPssh([kid, kidTwo]) }]
  const rotatingOrigin = (periods: ReadonlyArray<KeyPeriod> | ReadonlyArray<SegmentKeyPeriod>, windowSegments: number) =>
    liveOrigin(windowSegments, () => PLAIN, (tracks) =>
      ({ ...protection, systems: bothKeys, keys: tracks.map((trackId) => ({ trackId, kid, key, periods })) }))
  const kidsIn = async (live: LiveOrigin, n: number) => {
    const response = await served(live.origin, "ch1", `v0/${n}.m4s`)
    assert.strictEqual(response.status, 200, text(response.body))
    const bytes = Buffer.from(response.body)
    return [kidTwo, kidThree].map((each) => bytes.includes(Buffer.from(each)))
  }

  it("switches at the stated segment while it is held, and keeps its key once the segment that opened it is evicted", async () => {
    await using live = rotatingOrigin([
    { kid, key, segment: 0 },
    { kid: kidTwo, key: keyTwo, segment: 2 },
    { kid: kidThree, key: bytesOfHex("dd2122232425262728292a2b2c2d2e2f")!, segment: 5 },
    { kid, key, segment: 9 }
    ], 2)
    await push(live)
    assert.deepStrictEqual(await kidsIn(live, 1), [false, false])
    assert.deepStrictEqual(await kidsIn(live, 2), [true, false])
    await pushLoop(live, 1)
    assert.deepStrictEqual(await kidsIn(live, 4), [true, false], "segment 2 has left the window and its period is still in force")
    assert.deepStrictEqual(await kidsIn(live, 5), [false, true])
  })

  /** Segment 2 is two fragments, so the switch is seen at the first of them rather than at a lone one. */
  const twoFragments = new Uint8Array(Buffer.concat([ingestFixture("v0-3.cmfv"), rebaseSegmentDecodeTime(ingestFixture("v0-3.cmfv"), 2 * VIDEO_TIMESCALE)]))
  const pushTwoFragments = async (live: LiveOrigin) => {
      await live.receiver.put("ch1/v0/init.cmfv", ingestFixture("v0-init.cmfv"), null)
    await live.receiver.put("ch1/v0/1.cmfv", ingestFixture("v0-1.cmfv"), null)
    await live.receiver.put("ch1/v0/2.cmfv", ingestFixture("v0-2.cmfv"), null)
    await live.receiver.put("ch1/v0/3.cmfv", twoFragments, null)
    await live.receiver.put("ch1/v0/4.cmfv", rebaseSegmentDecodeTime(ingestFixture("v0-1.cmfv"), 8 * VIDEO_TIMESCALE), null)
  }
  const atSegmentTwo: ReadonlyArray<SegmentKeyPeriod> = [{ kid, key, segment: 0 }, { kid: kidTwo, key: keyTwo, segment: 2 }]
  const servedOver = async (periods: ReadonlyArray<KeyPeriod> | ReadonlyArray<SegmentKeyPeriod>) => {
    await using live = rotatingOrigin(periods, 10)
    await pushTwoFragments(live)
    const bytesAt = async (path: string) => {
      const response = await served(live.origin, "ch1", path)
      assert.strictEqual(response.status, 200, text(response.body))
      return response.body
    }
    return {
      init: await bytesAt("v0/init.mp4"),
      segments: [await bytesAt("v0/1.m4s"), await bytesAt("v0/2.m4s")],
      playlist: text(await bytesAt("v0/index.m3u8")),
      mpd: text(await bytesAt("manifest.mpd"))
    }
  }

  const fragmentsOf = (bytes: Uint8Array) =>
    [...iterateIsobmffBoxes(bytes)].filter(({ type }) => type === "moof").map(({ size, start }) => Buffer.from(bytes.subarray(start, start + size)))
  const mdatsOf = (bytes: Uint8Array) =>
    Buffer.concat([...iterateIsobmffBoxes(bytes)].filter(({ type }) => type === "mdat").map(({ headerSize, size, start }) => bytes.subarray(start + headerSize, start + size)))

  it("opens the period at the first fragment of the segment it names, as the channel numbers it", async () => {
    const served = await servedOver(atSegmentTwo)
    assert.deepStrictEqual(segmentsIn(served.playlist).slice(0, 3), ["0.m4s", "1.m4s", "2.m4s"], "a channel's first segment is 0")
    const [before, after] = served.segments.map(fragmentsOf)
    assert.isTrue(before!.every((moof) => !moof.includes("seig")), "segment 1 is still under the first key")
    assert.strictEqual(after!.length, 2)
    assert.isTrue(after!.every((moof) => moof.includes("seig") && moof.includes(Buffer.from(kidTwo))), "the switch lands on segment 2's first fragment")
  })

  it("signals both keys in the init and in either manifest", async () => {
    const served = await servedOver(atSegmentTwo)
    const moov = [...iterateIsobmffBoxes(served.init)].find(({ type }) => type === "moov")!
    const boxes = [...iterateIsobmffBoxes(served.init, moov.start + moov.headerSize, moov.start + moov.size)]
      .filter(({ type }) => type === "pssh")
      .map(({ size, start }) => served.init.subarray(start, start + size))
    assert.deepStrictEqual(boxes.map((box) => parsePsshBoxContents(box.subarray(psshContentsOffset(box))).keyIds), [[hexOf(kid), hexOf(kidTwo)]])
    const signalled = Buffer.from(boxes[0]!).toString("base64")
    assert.include(served.mpd, signalled)
    assert.include(served.playlist, signalled)
  })

  it("places a period stated in decode time at the same bytes as one stated at the segment opening there", async () => {
    const bySegment = await servedOver(atSegmentTwo)
    const byTime = await servedOver([{ kid, key, start: 0, duration: 4 }, { kid: kidTwo, key: keyTwo, start: 4, duration: 1000 }])
    assert.deepStrictEqual(byTime.segments, bySegment.segments)
    assert.deepStrictEqual(byTime.init, bySegment.init)
  })

  it("decrypts segment 1 under the first key alone and segment 2 under the second", async () => {
    const served = await servedOver(atSegmentTwo)
    const scratch = mkdtempSync(join(tmpdir(), "live-rotate-"))
    /** mp4decrypt looks a key up by the kid `tenc` announces and ignores `seig`, so a key is given for the track instead. */
    const decrypted = (segment: Uint8Array, under: Uint8Array, name: string) => {
    const file = join(scratch, `${name}.mp4`)
    writeFileSync(file, Buffer.concat([served.init, segment]))
    const out = join(scratch, `${name}-clear.mp4`)
    execFileSync("mp4decrypt", ["--key", `1:${hexOf(under)}`, file, out], { stdio: ["ignore", "ignore", "ignore"] })
    return mdatsOf(new Uint8Array(readFileSync(out)))
    }
    try {
    const [before, after] = served.segments
    assert.deepStrictEqual(decrypted(before!, key, "one"), mdatsOf(ingestFixture("v0-2.cmfv")))
    assert.notDeepEqual(decrypted(before!, keyTwo, "one-second"), mdatsOf(ingestFixture("v0-2.cmfv")), "segment 1 is not under the second key")
    assert.deepStrictEqual(decrypted(after!, keyTwo, "two"), mdatsOf(twoFragments))
    assert.notDeepEqual(decrypted(after!, key, "two-first"), mdatsOf(twoFragments), "segment 2 is not under the first key")
    } finally {
    rmSync(scratch, { recursive: true, force: true })
    }
  })
})

const SCTE35 = "urn:scte:scte35:2013:bin"
const SPLICE = encodeCue({ command: "time_signal", id: 42, out: true, pts: 6 * 90_000, duration: 30 * 90_000 }, {})

/** A pushed segment as SCTE 214-1 7.7.3 carries a splice: the publisher's own `emsg` in front of the `moof`. */
const signalled = (file: string, presentation: number, duration: number, scheme = SCTE35) => {
  const box = emsgOf({ scheme, id: 42, presentation, duration, message: SPLICE }, 90_000)
  const bytes = ingestFixture(file)
  const joined = new Uint8Array(box.length + bytes.length)
  joined.set(box)
  joined.set(bytes, box.length)
  return joined
}

const pushSignalled = async (live: LiveOrigin, presentation: number, duration = 30) => {
  await live.receiver.put("ch1/v0/init.cmfv", ingestFixture("v0-init.cmfv"), null)
  await live.receiver.put("ch1/v0/1.cmfv", signalled("v0-1.cmfv", presentation, duration), null)
  for (const file of ["v0-2.cmfv", "v0-3.cmfv"]) await live.receiver.put(`ch1/v0/${file[3]}.cmfv`, ingestFixture(file), null)
}

describe("the SCTE-35 a publisher pushed", () => {
  it("reaches the HLS playlist as a DATERANGE and the MPD as an EventStream", async () => {
    await using live = serve(10)
    const { origin } = live
    await pushSignalled(live, 6)
    const media = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    const range = media.split("\n").find((line) => line.startsWith("#EXT-X-DATERANGE:"))
    assert.isDefined(range, media)
    assert.include(range!, `ID="42"`)
    assert.include(range!, "CUE=OUT")
    assert.include(range!, "PLANNED-DURATION=30")
    assert.include(range!, `SCTE35-OUT=0x${hexOf(SPLICE).toUpperCase()}`)
    assert.deepStrictEqual(segmentsIn(media), ["0.m4s", "1.m4s", "2.m4s"], "and the segments address as they did before it")

    const mpd = text((await served(origin, "ch1", "manifest.mpd")).body)
    assert.include(mpd, `<EventStream schemeIdUri="${SCTE35}" timescale="90000">`)
    assert.include(mpd, `id="42"`)
    assert.include(mpd, `presentationTime="${6 * 90_000}"`)
    assert.include(mpd, `duration="${30 * 90_000}"`)
    assert.include(mpd, `messageData="${base64Of(SPLICE)}"`)
  })

  it("announces no date range for an emsg under another scheme, which the MPD still carries", async () => {
    await using live = serve(10)
    const { origin } = live
    const ID3 = "https://aomedia.org/emsg/ID3"
    await live.receiver.put("ch1/v0/init.cmfv", ingestFixture("v0-init.cmfv"), null)
    await live.receiver.put("ch1/v0/1.cmfv", signalled("v0-1.cmfv", 6, 30), null)
    await live.receiver.put("ch1/v0/2.cmfv", signalled("v0-2.cmfv", 12, 30, ID3), null)
    await live.receiver.put("ch1/v0/3.cmfv", ingestFixture("v0-3.cmfv"), null)
    const media = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.strictEqual(media.match(/#EXT-X-DATERANGE/g)?.length, 1, media)
    assert.include(media, `SCTE35-OUT=0x${hexOf(SPLICE).toUpperCase()}`)
    const mpd = text((await served(origin, "ch1", "manifest.mpd")).body)
    assert.include(mpd, `<EventStream schemeIdUri="${SCTE35}"`)
    assert.include(mpd, `<EventStream schemeIdUri="${ID3}"`)
  })

  it("states nothing where the publisher signalled nothing", async () => {
    await using live = serve(10)
    const { origin } = live
    await push(live)
    assert.notInclude(text((await served(origin, "ch1", "v0/index.m3u8")).body), "#EXT-X-DATERANGE")
    assert.notInclude(text((await served(origin, "ch1", "manifest.mpd")).body), "<EventStream")
  })

  it("stops stating a signal once the segment that carried it has left the window", async () => {
    await using live = serve(3)
    const { origin } = live
    await pushSignalled(live, 6)
    assert.include(text((await served(origin, "ch1", "v0/index.m3u8")).body), "#EXT-X-DATERANGE")
    await pushLoop(live, 1)
    assert.notInclude(text((await served(origin, "ch1", "v0/index.m3u8")).body), "#EXT-X-DATERANGE")
    assert.notInclude(text((await served(origin, "ch1", "manifest.mpd")).body), "<EventStream")
  })

  it("states a signal only on the manifest whose window reaches where it falls", async () => {
    await using live = twoStreamsOrigin(10)
    const { origin } = live
    await pushSignalled(live, 0, 1)
    assert.include(text((await served(origin, "ch1-ll", "v0/index.m3u8")).body), "#EXT-X-DATERANGE", "the whole window holds it")
    const narrowed = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.deepStrictEqual(segmentsIn(narrowed), ["1.m4s", "2.m4s"], "four seconds back from a six-second edge")
    assert.notInclude(narrowed, "#EXT-X-DATERANGE", "and a signal in the second it no longer lists is not its to state")
  })

  it("passes the event boxes on in the segment it serves, as MediaPackage does", async () => {
    await using live = serve(10)
    const { origin } = live
    await pushSignalled(live, 6)
    const response = await served(origin, "ch1", "v0/0.m4s")
    assert.strictEqual(response.status, 200)
    assert.deepStrictEqual(response.body, signalled("v0-1.cmfv", 6, 30), "the publisher's bytes, emsg and all")
  })
})
