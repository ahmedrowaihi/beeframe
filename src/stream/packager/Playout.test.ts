import { NEVER } from "beeframe/gen/Gen"
import { bytesOfHex } from "beeframe/base/Bytes"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { assert, describe, it, vi } from "vitest"
import { testClock } from "beeframe/gen/Testing"
import { staticProtection } from "beeframe/packager/drm/Domain"
import type { BreakRequest, PlannedBreak } from "./Breaks.ts"
import { base64Of } from "beeframe/base/Bytes"
import { overlayIdOf } from "beeframe/breaks/Domain"
import { decodeCue, ticks } from "beeframe/scte35"
import { ID3_SCHEME } from "beeframe/scte35/Emsg"
import { scteVariablesOf, textUpidOf, UPID_TYPES } from "beeframe/scte35/Segmentation"
import type { Listing, LiveSource } from "./LiveSource.ts"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fileFetch, fixture, type Origin, responseOf } from "./fixtures/Served.ts"
import { ran } from "beeframe/gen/Testing"
import { harvest, HARVEST_MAX_SECONDS } from "./Harvest.ts"
import { loopedSchedule, PLAYOUT_DEFAULTS, playoutOf, type Program, SPLICE_INSERT_SIGNAL } from "./Playout.ts"
import { AD_MARKERS } from "./Markers.ts"
import { LIVE_MANIFESTS, type Stream, type StreamRule } from "./Stream.ts"

const programOf = (tag: string) => ({ files: [`${fixture("cmaf-video-sidx.mp4")}?${tag}`, `${fixture("cmaf-audio-sidx.mp4")}?${tag}`] })

const SCHEDULE: ReadonlyArray<Program> = [
  { source: programOf("one"), start: new Date(0), avails: [{ at: 60, slate: programOf("slate"), signal: SPLICE_INSERT_SIGNAL }] },
  { source: programOf("two"), start: null, avails: [] },
  { source: programOf("three"), start: null, avails: [] }
]

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const cbcs = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })

/** The clock the playouts air by and the origin reads: one for the file, so its tests run in turn. */
const clock = testClock(0)
const setTime = (ms: number) => ran(clock.setTime(ms))

const servedOver = (scheduled: () => ReadonlyArray<Program>, windowSeconds: number) => {
  const playout = playoutOf({
    ...PLAYOUT_DEFAULTS,
    windowSeconds,
    fetch: fileFetch,
    epoch: new Date(0),
    progressiveSegmentSeconds: 2,
    clock,
    scheduleOf: () => scheduled()
  })
  const channel: Stream = { source: { live: playout.liveSourceOf("ch"), manifests: { ...LIVE_MANIFESTS, lowLatency: false } } }
  const streams = new Map<string, Stream>([
    ["ch", channel],
    ["ch-ts", { ...channel, segments: "ts" }],
    ["ch-enhanced", { ...channel, adMarkers: { ...AD_MARKERS, hls: "scte35-enhanced" } }],
    ["ch-drm", { ...channel, protection: (tracks) => ({ ...cbcs, keys: tracks.map((trackId) => ({ trackId, kid, key })) }) }],
    ["slate", { source: programOf("slate") }],
    ["ch-subtitled", { ...channel, subtitles: [{ format: "webvtt", cues: [], language: "eng", name: "English", kind: "subtitles" }] }],
    ["ch-ads", { ...channel, breaks: ({ session }) => decidedFor(session) }]
  ])
  const streamOf: StreamRule = ({ name }) => streams.get(name)
  return {
    playout,
    origin: () => serve({ ...FILE_DEFAULTS, clock, streamOf }),
    watermarked: () => serve({ ...FILE_DEFAULTS, clock, variants: [{ variant: 0, subPath: "a" }, { variant: 1, subPath: "b" }], streamOf })
  }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** An ad at its own absolute URLs replacing the avail's six seconds, cut into `pieces` segments. */
const adOf = (pieces: number): ReadonlyArray<PlannedBreak> => [{
  asset: "https://ads.test/master.m3u8",
  plan: {
    at: 6.08,
    every: null,
    duration: 6,
    clip: null,
    delivery: "spliced",
    assetList: { duration: "number" },
    timestamps: "continuous",
    signal: "none",
    scte35: { command: "time_signal", hls: [] }
  },
  spliced: {
    map: `https://ads.test/${pieces}/init.mp4`,
    segments: Array.from({ length: pieces }, (_, n) => ({ uri: `https://ads.test/${pieces}/${n}.m4s`, seconds: 6 / pieces })),
    codecs: null,
    timeline: null
  }
}]

/** What `ch-ads`'s breaks decide per session, which a test changes between refreshes. */
const decided = new Map<string, ReadonlyArray<PlannedBreak>>()
const decidedFor = (session: string | null) => {
  const chosen = session === null ? undefined : decided.get(session)
  return chosen === undefined ? [] : chosen
}

const playlistAt = async (origin: Origin, seconds: number, path = "v0/index.m3u8", name = "ch") => {
  await setTime(seconds * 1000)
  const response = await responseOf(origin, name, path)
  assert.strictEqual(response.status, 200, text(response.body))
  return text(response.body)
}

const uris = (playlist: string) => playlist.split("\n").filter((line) => line.endsWith(".m4s") || line.endsWith(".ts"))

/** The tags between one segment's URI and the one before it: what a player reads before fetching it. */
const tagsBefore = (playlist: string, uri: string) => {
  const lines = playlist.split("\n")
  const at = lines.indexOf(uri)
  const previous = lines.slice(0, at).findLastIndex((line) => !line.startsWith("#") && line !== "")
  return lines.slice(previous + 1, at)
}

const broken = (playlist: string) => uris(playlist).filter((uri) => tagsBefore(playlist, uri).includes("#EXT-X-DISCONTINUITY"))

const { origin: Served, playout, watermarked } = servedOver(() => SCHEDULE, 60)
const { origin: Narrow } = servedOver(() => SCHEDULE, 8)

describe("playoutOf", { concurrent: false }, () => {
  it("lists only the segments the wall clock has passed, the window sliding as it advances", async () => {
    const origin = Narrow()
    assert.deepStrictEqual(uris(await playlistAt(origin, 7)), ["0.m4s", "1.m4s", "2.m4s"])
    const early = await playlistAt(origin, 14)
    assert.deepStrictEqual(uris(early), ["2.m4s", "3.m4s", "4.m4s", "5.m4s"])
    assert.include(early, "#EXT-X-MEDIA-SEQUENCE:2")
    assert.include(early, "#EXT-X-DISCONTINUITY-SEQUENCE:1")
    const late = await playlistAt(origin, 25)
    assert.deepStrictEqual(uris(late), ["8.m4s", "9.m4s", "10.m4s", "11.m4s"])
    assert.include(late, "#EXT-X-MEDIA-SEQUENCE:8")
    assert.include(late, "#EXT-X-DISCONTINUITY-SEQUENCE:3")
  })

  it("breaks the timeline exactly at each program and slate, each dated where it starts on the wall clock", async () => {
    const origin = Served()
    const playlist = await playlistAt(origin, 30)
    assert.deepStrictEqual(broken(playlist), ["0.m4s", "3.m4s", "6.m4s", "9.m4s"])
    assert.deepStrictEqual(
      broken(playlist).map((uri) => tagsBefore(playlist, uri).find((tag) => tag.startsWith("#EXT-X-PROGRAM-DATE-TIME"))),
      ["00:00:00.080", "00:00:06.160", "00:00:12.240", "00:00:18.319"].map((at) => `#EXT-X-PROGRAM-DATE-TIME:1970-01-01T${at}Z`)
    )
    assert.include(tagsBefore(playlist, "6.m4s"), `#EXT-X-MAP:URI="init.6.mp4"`)
    const [avail] = playout.availsOf("ch")
    assert.closeTo(avail!.at, 6.08, 1e-9)
    assert.closeTo(avail!.duration, 6.08, 1e-9)
  })

  it("airs only a program's clip, cut at the segment boundaries nearest it, its avails measured from the clip's start", async () => {
    const { origin, playout: clipped } = servedOver(() => [
      { source: programOf("one"), start: new Date(0), clip: { start: 2, end: 4 }, avails: [] },
      { source: programOf("two"), start: null, clip: { start: 2, end: null }, avails: [{ at: 2, slate: programOf("slate"), signal: SPLICE_INSERT_SIGNAL }] }
    ], 60)
    const served = origin()
    const playlist = await playlistAt(served, 30)
    assert.deepStrictEqual(uris(playlist), ["0.m4s", "1.m4s", "2.m4s", "3.m4s", "4.m4s", "5.m4s"])
    assert.deepStrictEqual(broken(playlist), ["0.m4s", "1.m4s", "2.m4s", "5.m4s"])
    assert.deepStrictEqual((await responseOf(served, "ch", "v0/0.m4s")).body, (await responseOf(served, "slate", "v0/2.m4s")).body)
    const [avail] = clipped.availsOf("ch")
    const slateDate = tagsBefore(playlist, "2.m4s").find((tag) => tag.startsWith("#EXT-X-PROGRAM-DATE-TIME:"))!
    assert.closeTo(avail!.at, Date.parse(slateDate.slice("#EXT-X-PROGRAM-DATE-TIME:".length)) / 1000 - 0.08, 0.002, "as the unclipped schedule's avail sits 0.08 s before its slate's first sample")
    assert.isAbove(avail!.at, 4)
  })

  it("presents each program and slate as a Period starting where the one before it ends", async () => {
    const origin = Served()
    const mpd = await playlistAt(origin, 30, "manifest.mpd")
    assert.deepStrictEqual([...mpd.matchAll(/<Period id="\d+" start="([^"]+)"/g)].map(([, start]) => start), ["PT0S", "PT6.08S", "PT12.16S", "PT18.24S"])
    assert.include(mpd, `<Initialization sourceURL="v0/init.6.mp4"/>`)
    assert.include(mpd, `startNumber="9"`)
  })

  it("serves a program's own segment and init as its own stream serves them", async () => {
    const origin = Served()
    await setTime(30_000)
    const aired = await responseOf(origin, "ch", "v0/4.m4s")
    assert.strictEqual(aired.status, 200)
    assert.deepStrictEqual(aired.body, (await responseOf(origin, "slate", "v0/2.m4s")).body)
    assert.deepStrictEqual((await responseOf(origin, "ch", "v0/init.3.mp4")).body, (await responseOf(origin, "slate", "v0/init.mp4")).body)
    assert.strictEqual((await responseOf(origin, "ch", "v0/init.mp4")).status, 404)
    assert.strictEqual((await responseOf(origin, "ch", "v0/40.m4s")).status, 404)
  })

  it("refuses a variant sub-path and a pace info on a growing stream, which only a finished one's index can align", async () => {
    const origin = watermarked()
    await setTime(30_000)
    assert.strictEqual((await responseOf(origin, "ch", "v0/4.m4s")).status, 200)
    const refused = [await responseOf(origin, "ch", "a/v0/4.m4s"), await responseOf(origin, "ch", "WMPaceInfo/v0/4.m4s")]
    assert.deepStrictEqual(refused.map(({ status }) => status), [404, 404], refused.map(({ body }) => text(body)).join("; "))
  })

  it("refuses subtitles stated on a live stream rather than listing none", async () => {
    const origin = Served()
    await setTime(30_000)
    const refused = await responseOf(origin, "ch-subtitled", "master.m3u8")
    assert.strictEqual(refused.status, 501)
    assert.include(text(refused.body), "push a WebVTT text track")
  })

  it("states each program's own init in a live MSS manifest", async () => {
    const origin = Served()
    await setTime(30_000)
    const manifest = await responseOf(origin, "ch", "index.ism/Manifest")
    assert.strictEqual(manifest.status, 200, text(manifest.body))
    assert.include(text(manifest.body), `CodecPrivateData="00000001`)
  })

  it("harvests a range across programs that share an init as one init, and serves it back", async () => {
    const epoch = new Date(Date.now() - 30_000)
    const live = playoutOf({
      ...PLAYOUT_DEFAULTS,
      fetch: fileFetch,
      epoch,
      progressiveSegmentSeconds: 2,
      scheduleOf: () => SCHEDULE.map((program, at) => (at === 0 ? { ...program, start: epoch } : program))
    }).liveSourceOf("ch")
    const written = new Map<string, Uint8Array>()
    const origin = serve({
      ...FILE_DEFAULTS,
      fetch: (request) => {
        const bytes = written.get(request.url)
        return Promise.resolve(bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes.slice()))
      },
      streamOf: () => ({ source: { upstream: "https://harvest.test/manifest.mpd", readsFrom: [] } })
    })
    await harvest({
      live,
      from: new Date(epoch.getTime() + 1000),
      to: new Date(epoch.getTime() + 17_000),
      maxSeconds: HARVEST_MAX_SECONDS,
      signal: NEVER,
      write: async (path, bytes) => void written.set(`https://harvest.test/${path}`, bytes)
    })
    assert.deepStrictEqual([...written.keys()].filter((url) => url.includes("init")), ["v0/init.mp4", "a0/init.mp4"].map((path) => `https://harvest.test/${path}`))
    const mpd = await responseOf(origin, "vod", "manifest.mpd")
    assert.strictEqual(mpd.status, 200, text(mpd.body))
    assert.lengthOf(text(mpd.body).match(/<Period /g)!, 3)
    assert.strictEqual((await responseOf(origin, "vod", "v0/7.m4s")).status, 200)
  })

  it("harvests a range across programs encoded apart, each Period under its own init, and serves it back", async () => {
    const epoch = new Date(Date.now() - 30_000)
    const apart = join(mkdtempSync(join(tmpdir(), "playout-")), "apart.mp4")
    const bytes = readFileSync(new URL(fixture("cmaf-video-sidx.mp4")))
    const mvhd = bytes.indexOf("mvhd")
    bytes.writeUInt32BE(bytes.readUInt32BE(mvhd + 8) + 1, mvhd + 8)
    writeFileSync(apart, bytes)
    const two = { files: [pathToFileURL(apart).href, `${fixture("cmaf-audio-sidx.mp4")}?two`] }
    const live = playoutOf({
      ...PLAYOUT_DEFAULTS,
      fetch: fileFetch,
      epoch,
      progressiveSegmentSeconds: 2,
      scheduleOf: () => [{ ...SCHEDULE[0]!, start: epoch, avails: [] }, { ...SCHEDULE[1]!, source: two }]
    }).liveSourceOf("ch")
    const written = new Map<string, Uint8Array>()
    const origin = serve({
      ...FILE_DEFAULTS,
      fetch: (request) => {
        const held = written.get(request.url)
        return Promise.resolve(held === undefined ? new Response(null, { status: 404 }) : new Response(held.slice()))
      },
      streamOf: () => ({ source: { upstream: "https://harvest.test/manifest.mpd", readsFrom: [] } })
    })
    await harvest({
      live,
      from: new Date(epoch.getTime() + 1000),
      to: new Date(epoch.getTime() + 9_000),
      maxSeconds: HARVEST_MAX_SECONDS,
      signal: NEVER,
      write: async (path, held) => void written.set(`https://harvest.test/${path}`, held)
    })
    const harvested = [...written].filter(([url]) => url.includes("v0/init")).map(([, bytes]) => text(bytes))
    assert.lengthOf(harvested, 2)
    const mpd = await responseOf(origin, "vod", "manifest.mpd")
    assert.strictEqual(mpd.status, 200, text(mpd.body))
    const named = [...text(mpd.body).matchAll(/sourceURL="(v0\/init[^"]*)"/g)].map(([, path]) => path!)
    const served: Array<string> = []
    for (const path of named) served.push(text((await responseOf(origin, "vod", path)).body))
    assert.sameMembers(served, harvested)
  })

  it("remuxes a program's segments into MPEG-TS and encrypts them as any live stream's", async () => {
    const origin = Served()
    const ts = await playlistAt(origin, 30, "v0/index.m3u8", "ch-ts")
    assert.include(uris(ts), "6.ts")
    assert.notInclude(ts, "#EXT-X-MAP")
    const segment = await responseOf(origin, "ch-ts", "v0/7.ts")
    assert.strictEqual(segment.status, 200)
    assert.strictEqual(segment.body[0], 0x47)
    const init = await responseOf(origin, "ch-drm", "v0/init.6.mp4")
    assert.strictEqual(init.status, 200)
    assert.include(text(init.body), "encv")
    assert.notDeepEqual((await responseOf(origin, "ch-drm", "v0/7.m4s")).body, (await responseOf(origin, "ch", "v0/7.m4s")).body)
  })

  it("applies a schedule change only after what the channel has begun to air", async () => {
    let schedule = SCHEDULE
    const { origin: layer } = servedOver(() => schedule, 60)
    const origin = layer()
    const before = await playlistAt(origin, 13)
    assert.deepStrictEqual(uris(before), ["0.m4s", "1.m4s", "2.m4s", "3.m4s", "4.m4s", "5.m4s"])
    schedule = [
      SCHEDULE[0]!,
      { source: programOf("replaced"), start: null, avails: [] },
      { source: programOf("inserted"), start: null, avails: [{ at: 2, slate: programOf("slate"), signal: SPLICE_INSERT_SIGNAL }] },
      SCHEDULE[2]!
    ]
    const after = await playlistAt(origin, 40)
    assert.include(after, before.slice(before.indexOf("#EXT-X-DISCONTINUITY")))
    assert.deepStrictEqual(broken(after), ["0.m4s", "3.m4s", "6.m4s", "9.m4s", "10.m4s", "13.m4s", "15.m4s"])
  })

  it("cuts to a live program and back, airing the live segments that fall wholly within it where they fall on the wall clock", async () => {
    const event = playoutOf({
      ...PLAYOUT_DEFAULTS,
      fetch: fileFetch,
      epoch: new Date(0),
      progressiveSegmentSeconds: 2,
      clock,
      scheduleOf: () => SCHEDULE.map((program) => ({ ...program, avails: [] }))
    })
    const live = { live: event.liveSourceOf("event"), name: "event", seconds: 8 }
    const { origin: layer } = servedOver(() => [
      { source: programOf("one"), start: new Date(0), avails: [] },
      { source: live, start: null, avails: [] },
      { source: programOf("two"), start: null, avails: [] }
    ], 60)
    const origin = layer()
    const early = await playlistAt(origin, 10)
    assert.deepStrictEqual(uris(early), ["0.m4s", "1.m4s", "2.m4s", "3.m4s"])
    const playlist = await playlistAt(origin, 30)
    assert.deepStrictEqual(broken(playlist), ["0.m4s", "3.m4s", "6.m4s"])
    assert.deepStrictEqual(
      broken(playlist).map((uri) => tagsBefore(playlist, uri).find((tag) => tag.startsWith("#EXT-X-PROGRAM-DATE-TIME"))),
      ["00:00:00.080", "00:00:06.160", "00:00:14.160"].map((at) => `#EXT-X-PROGRAM-DATE-TIME:1970-01-01T${at}Z`)
    )
    const eventMpd = text((await responseOf(origin, "ch", "manifest.mpd")).body)
    assert.deepStrictEqual([...eventMpd.matchAll(/<Period id="\d+" start="([^"]+)"/g)].map(([, start]) => start), ["PT0S", "PT6.08S", "PT14.08S"])
    const eventOrigin = serve({ ...FILE_DEFAULTS, clock, streamOf: () => ({ source: { live: event.liveSourceOf("event"), manifests: { ...LIVE_MANIFESTS, lowLatency: false } } }) })
    const eventPlaylist = text((await responseOf(eventOrigin, "event", "v0/index.m3u8")).body)
    const eventDated = (uri: string) => tagsBefore(eventPlaylist, uri).find((tag) => tag.startsWith("#EXT-X-PROGRAM-DATE-TIME"))
    assert.strictEqual(eventDated("3.m4s"), "#EXT-X-PROGRAM-DATE-TIME:1970-01-01T00:00:06.160Z")
    for (const [aired, own] of [["3", "3"], ["5", "5"]] as const) {
      assert.deepStrictEqual((await responseOf(origin, "ch", `v0/${aired}.m4s`)).body, (await responseOf(eventOrigin, "event", `v0/${own}.m4s`)).body)
    }
    assert.deepStrictEqual((await responseOf(origin, "ch", "v0/init.3.mp4")).body, (await responseOf(eventOrigin, "event", "v0/init.3.mp4")).body)
  })

  it("marks each avail with a splice_insert where its slate starts, lasting the avail, in HLS and DASH", async () => {
    const origin = Served()
    const playlist = await playlistAt(origin, 30)
    const range = playlist.split("\n").find((line) => line.startsWith("#EXT-X-DATERANGE"))
    assert.include(range, `START-DATE="1970-01-01T00:00:06.080Z"`, playlist)
    const cue = decodeCue(bytesOfHex(/SCTE35-OUT=0x([0-9A-F]+)/i.exec(range!)![1]!.toLowerCase())!)!
    assert.deepInclude(cue, { command: 0x05, out: true, duration: ticks(6.08) })
    const mpd = text((await responseOf(origin, "ch", "manifest.mpd")).body)
    assert.match(mpd, /<EventStream schemeIdUri="urn:scte:scte35:[^"]+"/)
  })

  it("marks an avail stated as a time_signal with its segmentation descriptor's type and UPID", async () => {
    const upid = textUpidOf(UPID_TYPES.adId, "ABCD0001000H")
    const { origin: layer } = servedOver(() => [
      { source: programOf("one"), start: new Date(0), avails: [{ at: 60, slate: programOf("slate"), signal: { command: "time_signal", segmentation: { typeId: 0x30, upid } } }] },
      { source: programOf("two"), start: null, avails: [] }
    ], 60)
    const range = (await playlistAt(layer(), 20)).split("\n").find((line) => line.startsWith("#EXT-X-DATERANGE"))!
    const cue = decodeCue(bytesOfHex(/SCTE35-OUT=0x([0-9A-F]+)/i.exec(range)![1]!.toLowerCase())!)!
    assert.strictEqual(cue.command, 0x06)
    assert.deepInclude(cue.segmentations[0], { typeId: 0x30, duration: ticks(6.08) })
    assert.strictEqual(scteVariablesOf(cue)["scte.segmentation_upid"], "ABCD0001000H")
  })

  it("hands a stream's breaks its own avails as cues, with their scte.* variables, and the viewer the request came from", async () => {
    const asked: Array<BreakRequest> = []
    const origin = serve({
      ...FILE_DEFAULTS,
      clock,
      streamOf: () => ({ source: { live: playout.liveSourceOf("ch"), manifests: { ...LIVE_MANIFESTS, lowLatency: false } }, breaks: (request) => (asked.push(request), []) })
    })
    await setTime(30_000)
    await responseOf(origin, "ch", "v0/index.m3u8", { "user-agent": "Player/1", "x-forwarded-for": "203.0.113.7, 10.0.0.1", referer: "https://site.test/watch", "accept-language": "ar" })
    const [request] = asked
    assert.deepStrictEqual(request!.avails.map(({ at, duration, variables }) => ({ at, duration, type: variables["scte.segmentation_type_id"] ?? null })), [{ at: 6.08, duration: 6.08, type: null }])
    assert.strictEqual(request!.avails[0]!.variables["scte.event_id"], String(overlayIdOf(6.08)))
    assert.deepStrictEqual(request!.viewer, { clientIp: "203.0.113.7", userAgent: "Player/1", referer: "https://site.test/watch", acceptLanguage: "ar" })
  })

  it("carries a live program's own SCTE-35 and ID3 onto the channel where they air", async () => {
    const event = playoutOf({ ...PLAYOUT_DEFAULTS, fetch: fileFetch, epoch: new Date(0), progressiveSegmentSeconds: 2, clock, scheduleOf: () => SCHEDULE })
    const inner = event.liveSourceOf("event")
    const tag = { scheme: ID3_SCHEME, id: 9, start: 7, duration: 0, message: base64Of(Uint8Array.from("ID3 tag", (char) => char.charCodeAt(0))) }
    const tagged = async () => {
      const window = await inner.window()
      return { ...window, listed: (listing: Listing) => {
        const listed = window.listed(listing)
        return listed === undefined ? undefined : { ...listed, index: { ...listed.index, id3: [tag] } }
      } }
    }
    const live: LiveSource = { window: tagged, latestWindow: tagged, bytesOf: (key) => inner.bytesOf(key), objectOf: (key) => inner.objectOf(key) }
    const { origin: layer } = servedOver(() => [
      { source: programOf("one"), start: new Date(0), avails: [] },
      { source: { live, name: "event", seconds: 8 }, start: null, avails: [] },
      { source: programOf("two"), start: null, avails: [] }
    ], 60)
    const origin = layer()
    const playlist = await playlistAt(origin, 30)
    const range = playlist.split("\n").find((line) => line.startsWith("#EXT-X-DATERANGE"))
    assert.include(range, `START-DATE="1970-01-01T00:00:06.080Z"`, "the live program's own avail marker airs on the channel")
    const covering = uris(playlist).find((uri) => tagsBefore(playlist, uri).some((each) => each.startsWith("#EXT-X-PROGRAM-DATE-TIME:1970-01-01T00:00:06.160Z")))!
    const segment = text((await responseOf(origin, "ch", `v0/${covering}`)).body)
    assert.include(segment, ID3_SCHEME, "the live program's ID3 tag is an emsg in the channel segment covering it")
  })

  it("refuses avails on a live program, which signals its own", async () => {
    const event = playoutOf({ ...PLAYOUT_DEFAULTS, fetch: fileFetch, epoch: new Date(0), progressiveSegmentSeconds: 2, clock, scheduleOf: () => SCHEDULE })
    const { origin: layer } = servedOver(() => [
      { source: { live: event.liveSourceOf("event"), name: "event", seconds: 8 }, start: new Date(0), avails: [{ at: 2, slate: programOf("slate"), signal: SPLICE_INSERT_SIGNAL }] }
    ], 60)
    await setTime(7000)
    const refused = await responseOf(layer(), "ch", "v0/index.m3u8")
    assert.strictEqual(refused.status, 501)
    assert.include(text(refused.body), "signals its own")
  })

  it("refuses a program whose renditions are not the channel's ladder", async () => {
    const { origin: layer } = servedOver(() => [
      { source: programOf("one"), start: new Date(0), avails: [] },
      { source: { files: [fixture("cmaf-video-180-sidx.mp4"), fixture("cmaf-audio-sidx.mp4")] }, start: null, avails: [] }
    ], 60)
    const origin = layer()
    await setTime(7000)
    const refused = await responseOf(origin, "ch", "v0/index.m3u8")
    assert.strictEqual(refused.status, 501)
    assert.include(text(refused.body), "width, height")
  })

  it("refuses a program whose picture is not the channel's: the same HEVC with its Dolby Vision record dropped", async () => {
    const dolbyVision = fixture("dolby-vision-8.1.mp4")
    const hdr10 = join(mkdtempSync(join(tmpdir(), "playout-")), "hdr10.mp4")
    writeFileSync(hdr10, Buffer.from(readFileSync(new URL(dolbyVision))).toString("latin1").replace("dvvC", "free"), "latin1")
    const { origin: layer } = servedOver(() => [
      { source: { files: [dolbyVision] }, start: new Date(0), avails: [] },
      { source: { files: [pathToFileURL(hdr10).href] }, start: null, avails: [] }
    ], 60)
    const origin = layer()
    await setTime(3000)
    const refused = await responseOf(origin, "ch", "v0/index.m3u8")
    assert.strictEqual(refused.status, 501)
    assert.include(text(refused.body), "differs from the channel's in dolbyVision")
  })

  it("serves the content where a live break's ad cannot be spliced, logs why, and keeps to it on the next refresh", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    const origin = Served()
    decided.set("late", adOf(6))
    const refused = await playlistAt(origin, 16, "v0/index.m3u8?sessionId=late", "ch-ads")
    assert.strictEqual(refused, await playlistAt(origin, 16, "v0/index.m3u8?sessionId=late", "ch"))
    const logged = warned.mock.calls.map((call) => call.map(String).join(" "))
    warned.mockRestore()
    assert.isTrue(logged.some((line) => line.includes("takes 2 of the ad's segments")), logged.join("\n"))
    const refreshed = await playlistAt(origin, 18, "v0/index.m3u8?sessionId=late", "ch-ads")
    assert.notInclude(refreshed, "ads.test")
    assert.include(refreshed, "6.m4s")
  })

  it("keeps the break a refresh spliced when a later decision's ad cannot be (RFC 8216bis 6.2.1)", async () => {
    const origin = Served()
    const adsIn = (playlist: string) => uris(playlist).filter((uri) => uri.startsWith("https://ads.test/"))
    decided.set("early", adOf(3))
    const spliced = await playlistAt(origin, 16, "v0/index.m3u8?sessionId=early", "ch-ads")
    assert.deepStrictEqual(adsIn(spliced), ["https://ads.test/3/0.m4s", "https://ads.test/3/1.m4s", "https://ads.test/3/2.m4s"])
    decided.set("early", adOf(6))
    assert.deepStrictEqual(adsIn(await playlistAt(origin, 18, "v0/index.m3u8?sessionId=early", "ch-ads")), adsIn(spliced))
  })

  it("fills the gap before a program's stated start with its filler slate, in whole segments, each repeat a Period", async () => {
    const { origin: layer } = servedOver(() => [
      { source: programOf("one"), start: new Date(0), avails: [] },
      { source: programOf("two"), start: new Date(12_000), fillerSlate: programOf("filler"), avails: [] }
    ], 60)
    const origin = layer()
    const playlist = await playlistAt(origin, 30)
    assert.deepStrictEqual(broken(playlist), ["0.m4s", "3.m4s", "5.m4s"])
    assert.deepStrictEqual((await responseOf(origin, "ch", "v0/3.m4s")).body, (await responseOf(origin, "slate", "v0/1.m4s")).body)
    assert.include(tagsBefore(playlist, "5.m4s"), "#EXT-X-PROGRAM-DATE-TIME:1970-01-01T00:00:12.080Z")
  })

  it("loops its programs end to end from the epoch, each stated where its place in the loop starts", async () => {
    const looped = loopedSchedule(new Date(0), [
      { program: { source: programOf("one"), avails: [] }, seconds: 6.08 },
      { program: { source: programOf("two"), avails: [] }, seconds: 6.08 }
    ])
    assert.deepStrictEqual(looped("ch", new Date(13_000)).map(({ start }) => start!.getTime()), [12_160, 18_240, 24_320, 30_400])
    assert.deepStrictEqual(looped("ch", new Date(-5_000)).map(({ start }) => start!.getTime()), [0, 6_080, 12_160, 18_240])
    const { origin: layer } = servedOver(() => looped("ch", new Date(clock.now())), 60)
    const origin = layer()
    for (const seconds of [3, 7, 13, 19, 25]) await playlistAt(origin, seconds)
    const playlist = await playlistAt(origin, 30)
    assert.deepStrictEqual(broken(playlist), ["0.m4s", "3.m4s", "6.m4s", "9.m4s", "12.m4s"])
    assert.deepStrictEqual((await responseOf(origin, "ch", "v0/6.m4s")).body, (await responseOf(origin, "ch", "v0/0.m4s")).body)
  })

  it("writes an avail's stated event id and numbering into its section, and its metadata on its HLS markers", async () => {
    const upid = textUpidOf(UPID_TYPES.adId, "ABCD0001000H")
    const numbering = { segmentNum: 1, segmentsExpected: 2, subSegmentNum: 0, subSegmentsExpected: 0 }
    const { origin: layer } = servedOver(() => [
      {
        source: programOf("one"),
        start: new Date(0),
        avails: [
          { at: 2, slate: programOf("slate"), signal: { command: "splice_insert", eventId: 41, insert: { uniqueProgramId: 7, availNum: 1, availsExpected: 2 } }, metadata: { genre: "news, live" } },
          { at: 60, slate: programOf("slate"), signal: { command: "time_signal", eventId: 42, segmentation: { typeId: 0x30, upid, numbering } } }
        ]
      }
    ], 60)
    const origin = layer()
    const playlist = await playlistAt(origin, 20)
    const ranges = playlist.split("\n").filter((line) => line.startsWith("#EXT-X-DATERANGE"))
    const cues = ranges.map((range) => decodeCue(bytesOfHex(/SCTE35-OUT=0x([0-9A-F]+)/i.exec(range)![1]!.toLowerCase())!)!)
    assert.deepInclude(cues[0], { id: 41, insert: { uniqueProgramId: 7, availNum: 1, availsExpected: 2 } })
    assert.deepInclude(cues[1]!.segmentations[0], { eventId: 42, typeId: 0x30, segmentNum: 1, segmentsExpected: 2 })
    assert.include(ranges[0], `X-GENRE="news%2C%20live"`)
    assert.notInclude(ranges[1], "X-GENRE")
    const enhanced = text((await responseOf(origin, "ch-enhanced", "v0/index.m3u8")).body)
    assert.include(enhanced, `#EXT-X-ASSET:genre="news%2C%20live"`)
  })
})
