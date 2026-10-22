import { bytesOfBase64 } from "beeframe/base/Bytes"
import type { Json } from "beeframe/base/Json"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { gunzipSync } from "node:zlib"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, assert, beforeAll, describe, it } from "vitest"
import {
  ALL_FORMATS,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  FilePathSource,
  FilePathTarget,
  Input,
  Mp4OutputFormat,
  Output,
  Quality
} from "mediabunny"
import type { Rendition } from "beeframe/encoder/Encode"
import { moving, writeVideo, LOSSLESS } from "beeframe/encoder/fixtures/Media"
import { type Clock, run, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { testClock, until as held } from "beeframe/gen/Testing"
import { PLAYOUT_DEFAULTS, playoutOf, SPLICE_INSERT_SIGNAL } from "beeframe/packager/Playout"
import { type Origin, serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS, streamsOf } from "beeframe/packager/Stream"
import { RETRY_SECONDS, VAST_DEFAULTS, type VastBreaks, vastBreaks, type VastBreaksOptions } from "./Decision.ts"
import type { AdsEvent } from "./Events.ts"
import { AD_STREAM } from "./Splice.ts"
import { AVAIL_SCHEDULE_DEFAULTS, type AvailSchedule, PRE_ROLL_SEGMENTS, SCHEDULE_DEFAULTS } from "./Schedule.ts"
import { trackingOf } from "./Tracking.ts"
import { CREATIVE_SIGNALING_CLASS, OVERLAY_CLASS } from "beeframe/breaks/Domain"
import { decodeCue, encodeCue, ticks } from "beeframe/scte35"
import { scteVariablesOf, textUpidOf, UPID_TYPES } from "beeframe/scte35/Segmentation"

const fixture = (name: string) => join(import.meta.dirname, "../packager/fixtures", name)
const content = [pathToFileURL(fixture("cmaf-video-sidx.mp4")).href, pathToFileURL(fixture("cmaf-audio-sidx.mp4")).href]

/** The stream's own ladder: one 90p AVC rung and AAC, in the order its files are listed. */
const LADDER: ReadonlyArray<Rendition> = [
  { type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 150_000 }) },
  { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }
]

/** The fixtures' own packets as one muxed mp4: the creative an ad server's MediaFile names. */
const creativeOf = async () => {
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat(), target })
  const video = (await new Input({ source: new FilePathSource(fixture("cmaf-video-sidx.mp4")), formats: ALL_FORMATS }).getPrimaryVideoTrack())!
  const audio = (await new Input({ source: new FilePathSource(fixture("cmaf-audio-sidx.mp4")), formats: ALL_FORMATS }).getPrimaryAudioTrack())!
  const videoSource = new EncodedVideoPacketSource((await video.getCodec())!)
  const audioSource = new EncodedAudioPacketSource((await audio.getCodec())!)
  output.addVideoTrack(videoSource)
  output.addAudioTrack(audioSource)
  await output.start()
  let first = true
  for await (const packet of new EncodedPacketSink(video).packets()) {
    await videoSource.add(packet, first ? { decoderConfig: (await video.getDecoderConfig())! } : undefined)
    first = false
  }
  first = true
  for await (const packet of new EncodedPacketSink(audio).packets()) {
    await audioSource.add(packet, first ? { decoderConfig: (await audio.getDecoderConfig())! } : undefined)
    first = false
  }
  await output.finalize()
  return new Uint8Array(target.buffer!)
}

const inline = (at: string, file: string, duration: string) => `<VAST version="4.3" xmlns="http://www.iab.com/VAST">
  <Ad id="spot">
    <InLine>
      <AdSystem>loopback</AdSystem>
      <AdTitle>spot</AdTitle>
      <Impression><![CDATA[${at}/beacon/impression]]></Impression>
      <Error><![CDATA[${at}/beacon/error/[ERRORCODE]]]></Error>
      <Creatives>
        <Creative>
          <Linear>
            <Duration>${duration}</Duration>
            <TrackingEvents>
              <Tracking event="start"><![CDATA[${at}/beacon/start]]></Tracking>
              <Tracking event="firstQuartile"><![CDATA[${at}/beacon/firstQuartile]]></Tracking>
              <Tracking event="midpoint"><![CDATA[${at}/beacon/midpoint]]></Tracking>
              <Tracking event="thirdQuartile"><![CDATA[${at}/beacon/thirdQuartile]]></Tracking>
              <Tracking event="complete"><![CDATA[${at}/beacon/complete]]></Tracking>
            </TrackingEvents>
            <MediaFiles>
              <MediaFile delivery="progressive" type="video/mp4" width="160" height="90"><![CDATA[${at}/media/${file}.mp4]]></MediaFile>
            </MediaFiles>
          </Linear>
          <UniversalAdId idRegistry="unknown">spot</UniversalAdId>
        </Creative>
      </Creatives>
    </InLine>
  </Ad>
</VAST>`

const wrapperTo = (at: string, next: string) => `<VAST version="4.3">
  <Ad><Wrapper>
    <AdSystem>loopback</AdSystem>
    <Impression><![CDATA[${at}/beacon/wrapper-impression]]></Impression>
    <Error><![CDATA[${at}/beacon/wrapper-error/[ERRORCODE]]]></Error>
    <VASTAdTagURI><![CDATA[${next}]]></VASTAdTagURI>
  </Wrapper></Ad>
</VAST>`

const fanTo = (next: string) => `<VAST version="4.3">${
  Array.from({ length: 4 }, () => `<Ad><Wrapper allowMultipleAds="true"><AdSystem>loopback</AdSystem><VASTAdTagURI><![CDATA[${next}]]></VASTAdTagURI></Wrapper></Ad>`).join("")
}</VAST>`

const vmapTo = (tag: string) => `<vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0">
  <vmap:AdBreak timeOffset="00:00:02.000" breakType="linear" breakId="mid">
    <vmap:AdSource><vmap:AdTagURI templateType="vast4"><![CDATA[${tag}]]></vmap:AdTagURI></vmap:AdSource>
  </vmap:AdBreak>
</vmap:VMAP>`

/** What the loopback ad server was asked, in order: each request's path, the session the origin sent it for, and when. */
const asked: Array<{
  readonly path: string
  readonly agent: string | undefined
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly ms: number
  readonly method: string
  readonly body: Buffer
}> = []
const waiting: Array<() => void> = []
/** Resolves once what the ad server was asked satisfies `holds`, checked as each request arrives. */
const until = (holds: () => boolean) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the ad server was never asked what the test waits for")), 20_000)
    const check = () => {
      if (!holds()) return waiting.push(check)
      clearTimeout(timer)
      resolve()
    }
    check()
  })
let creative = new Uint8Array()
const RECORDED_HEADERS = ["user-agent", "x-forwarded-for", "x-device-user-agent", "x-device-ip", "content-type", "content-encoding", "accept-language"]
const adServer = createServer((request, response) => {
  const chunks: Array<Buffer> = []
  request.on("data", (chunk: Buffer) => chunks.push(chunk))
  request.on("end", () => answer(request, response, Buffer.concat(chunks)))
})
const answer = (request: IncomingMessage, response: ServerResponse, sent: Buffer) => {
  const path = request.url!
  const headers = Object.fromEntries(RECORDED_HEADERS.map((name) => [name, request.headers[name]?.toString()]))
  asked.push({ path, agent: request.headers["x-device-user-agent"]?.toString(), headers, ms: Date.now(), method: request.method!, body: sent })
  for (const check of waiting.splice(0)) check()
  const at = adsAt
  const wrapper = /^\/wrapper\/(\d+)$/.exec(path)
  let body: string | Uint8Array = ""
  if (path === "/vmap") body = vmapTo(`${at}/vast`)
  if (path === "/vmap-deep") body = vmapTo(`${at}/wrapper/6`)
  if (path === "/vast" || path === "/vast-deep") body = inline(at, "spot", "00:00:06.080")
  if (path === "/vast-short") body = inline(at, "short", "00:00:05.300")
  if (path === "/vast-ahead") body = inline(at, "ahead", "00:00:05.300").replace("/beacon/error/", "/beacon/ahead-error/")
  if (path === "/vast-fresh") body = inline(at, "fresh", "00:00:02.000").replace("/beacon/error/", "/beacon/fresh-error/")
  if (path === "/vast-lag") body = inline(at, "lag", "00:00:05.300").replace("/beacon/error/", "/beacon/lag-error/")
  if (path === "/vast-tiny") body = inline(at, "tiny", "00:00:02.000")
  if (path === "/vast-threshold" || path === "/vast-slated") body = inline(at, path.slice("/vast-".length), "00:00:02.000")
  if (path === "/vast-empty") body = `<VAST version="4.3"/>`
  if (path === "/vmap-vpaid") body = vmapTo(`${at}/vast-vpaid`)
  if (path === "/vast-vpaid") {
    body = inline(at, "unused", "00:00:02.000").replace(/<MediaFile [\s\S]*?<\/MediaFile>/, `<MediaFile delivery="progressive" type="application/javascript" apiFramework="VPAID" width="160" height="90"><![CDATA[${at}/media/unit.js]]></MediaFile>`)
  }
  if (path.startsWith("/vast-post") || path === "/vast-early") body = inline(at, "tiny", "00:00:02.000")
  if (path === "/vmap-buffet") body = vmapTo(`${at}/vast-buffet`)
  if (path === "/vmap-streaming") body = vmapTo(`${at}/vast-streaming`)
  if (path === "/vast-streaming" || path.startsWith("/vast-streaming-prefetch")) {
    body = inline(at, "unused", "00:00:06.000").replace(/<MediaFile [\s\S]*?<\/MediaFile>/, `<MediaFile delivery="streaming" type="application/x-mpegURL" width="160" height="90"><![CDATA[${CREATIVES}creative/master.m3u8]]></MediaFile>`)
  }
  if (path === "/vmap-streaming-dash") body = vmapTo(`${at}/vast-streaming-dash`)
  if (path === "/vast-streaming-dash") {
    body = inline(at, "unused", "00:00:06.000").replace(/<MediaFile [\s\S]*?<\/MediaFile>/, `<MediaFile delivery="streaming" type="application/dash+xml" width="160" height="90"><![CDATA[${CREATIVES}creative/manifest.mpd]]></MediaFile>`)
  }
  if (path === "/vast-buffet") {
    const spot = (id: string, sequence: string, file: string) => inline(at, file, "00:00:02.000").replace(`<Ad id="spot">`, `<Ad id="${id}"${sequence}>`).replace(/^<VAST[^>]*>|<\/VAST>$/g, "")
    body = `<VAST version="4.3">${spot("sequenced", ` sequence="1"`, "missing")}${spot("buffet", "", "tiny")}</VAST>`
  }
  if (path === "/vmap-claim") body = vmapTo(`${at}/vast-claim`)
  if (path === "/vast-claim") body = inline(at, "tiny", "00:00:10.000")
  if (path === "/vast-prefetch" || path === "/vast-own") body = inline(at, path.slice("/vast-".length), "00:00:05.300")
  if (path === "/vmap-both") body = vmapTo(`${at}/vast-both`).replace("00:00:02.000", "00:00:03.000").replace(`breakType="linear"`, `breakType="linear,nonlinear"`)
  if (path === "/vast-both") {
    body = inline(at, "tiny", "00:00:02.000").replace("</Creatives>", `<Creative><NonLinearAds><NonLinear id="lower-third" width="480" height="70"><StaticResource creativeType="image/png"><![CDATA[https://example.com/overlay/banner.png]]></StaticResource></NonLinear></NonLinearAds></Creative></Creatives>`)
  }
  if (path === "/vmap-late") body = vmapTo(`${at}/vast`).replace("00:00:02.000", "00:00:03.000")
  if (path.startsWith("/vmap-params")) body = vmapTo(`${at}/vast-tiny`)
  if (path === "/vmap-overlay") body = vmapTo(`${at}/vast-overlay`).replace(`breakType="linear"`, `breakType="nonlinear"`)
  if (path === "/vast-overlay") body = readFileSync(join(import.meta.dirname, "fixtures", "nonlinear.xml"))
  if (wrapper !== null) body = wrapperTo(at, Number(wrapper[1]) === 1 ? `${at}/vast-deep` : `${at}/wrapper/${Number(wrapper[1]) - 1}`)
  const named = /^\/(?:vast|vmap)-(once|same|retry|big|chunked|closing)$/.exec(path)
  if (named !== null) body = path.startsWith("/vmap-") ? vmapTo(`${at}/vast-${named[1]}`) : inline(at, named[1]!, "00:00:02.000").replace("/beacon/error/", `/beacon/${named[1]}-error/`)
  if (path === "/vmap-fan") body = vmapTo(`${at}/fan/0`)
  const firstAsked = asked.filter((each) => each.path === path).length === 1
  if (path === "/vmap-unreadable") body = firstAsked ? "<vmap:VMAP" : vmapTo(`${at}/vast-tiny`)
  if (path === "/vmap-unparsed") {
    body = `<vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0">${["inline", "tag"].map((name, place) => `
  <vmap:AdBreak timeOffset="00:00:0${place + 2}.000" breakType="linear" breakId="${name}">
    <vmap:AdSource>${name === "inline" ? "<vmap:VASTAdData><VMAP/></vmap:VASTAdData>" : `<vmap:AdTagURI templateType="vast4"><![CDATA[${at}/vast-unparsed]]></vmap:AdTagURI>`}</vmap:AdSource>
    <vmap:TrackingEvents><vmap:Tracking event="error"><![CDATA[${at}/beacon/vmap-${name}-error/[ERRORCODE]]]></vmap:Tracking></vmap:TrackingEvents>
  </vmap:AdBreak>`).join("")}
</vmap:VMAP>`
  }
  if (path.startsWith("/vmap-slow")) {
    body = `<vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0">${[2, 4, 6].map((second) => `
  <vmap:AdBreak timeOffset="00:00:0${second}.000" breakType="linear" breakId="b${second}">
    <vmap:AdSource><vmap:AdTagURI templateType="vast4"><![CDATA[${at}/vast-slow/${second}]]></vmap:AdTagURI></vmap:AdSource>
  </vmap:AdBreak>`).join("")}
</vmap:VMAP>`
  }
  if (path.startsWith("/vast-slow/")) {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/xml" })
      response.end(inline(at, "tiny", "00:00:02.000"))
    }, 400)
    return
  }
  if (path === "/vast-unparsed") body = "<VAST"
  if (path === "/vast-garbled") body = firstAsked ? "<VAST" : inline(at, "tiny", "00:00:02.000")
  if (path === "/vmap-unanswered") body = vmapTo(`${at}/vast-unanswered`)
  if (path === "/vast-unanswered" && firstAsked) {
    response.writeHead(500)
    response.end()
    return
  }
  if (path === "/vast-unanswered") body = inline(at, "tiny", "00:00:02.000")
  const fan = /^\/fan\/(\d+)$/.exec(path)
  if (fan !== null) body = fanTo(`${at}/fan/${Number(fan[1]) + 1}`)
  if (path === "/media/spot.mp4" || path === "/media/big.mp4") body = creative
  if (path === "/media/once.mp4" || path === "/media/same.mp4") body = readFileSync(join(media, "tiny.mp4"))
  if (path === "/media/retry.mp4") {
    if (asked.filter((each) => each.path === path).length === 1) {
      response.writeHead(500)
      response.end()
      return
    }
    body = readFileSync(join(media, "tiny.mp4"))
  }
  if (path === "/media/same.mp4") {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "video/mp4" })
      response.end(body)
    }, 300)
    return
  }
  if (path === "/vast-chunked") {
    response.writeHead(200, { "content-type": "application/xml" })
    const half = Math.floor(body.length / 2)
    response.write(body.slice(0, half))
    response.end(body.slice(half))
    return
  }
  if (["/media/short.mp4", "/media/ahead.mp4", "/media/lag.mp4", "/media/prefetch.mp4", "/media/own.mp4"].includes(path)) body = readFileSync(join(media, "short.mp4"))
  if (["/media/tiny.mp4", "/media/fresh.mp4", "/media/threshold.mp4", "/media/slated.mp4"].includes(path)) body = readFileSync(join(media, "tiny.mp4"))
  if (path === "/media/missing.mp4") {
    response.writeHead(404)
    response.end()
    return
  }
  response.writeHead(200, { "content-type": path.startsWith("/media/") ? "video/mp4" : "application/xml" })
  response.end(body)
}

const media = mkdtempSync(join(tmpdir(), "beeframe-ads-"))
/** An ad server's CDN of creatives packaged already, to the stream's own ladder: the content's own files, served as HLS. */
const CREATIVES = "http://creatives.test/"
const creatives = serve({ ...SERVE_DEFAULTS, fetch: async (request) => await fetchOf(request), progressiveSegmentSeconds: 2, streamOf: streamsOf({ creative: { source: { files: content } } }) })
/** The host's storage: a `file:` URL read by `Range`, a missing file a 404, and the network for the ad server. */
const fetchOf = async (request: Request): Promise<Response> => {
  if (request.url.startsWith(CREATIVES)) return await creatives.fetch(new Request(request.url.replace(CREATIVES, "http://origin.test/"), request))
  if (!request.url.startsWith("file:")) return await fetch(request)
  const at = fileURLToPath(request.url)
  const stats = await stat(at).catch(() => undefined)
  if (stats === undefined) return new Response(null, { status: 404 })
  const etag = `"${stats.mtimeMs}-${stats.size}"`
  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "")
  const whole = await readFile(at)
  if (range === null) return new Response(whole, { headers: { etag } })
  const end = Math.min(Number(range[2]), stats.size - 1)
  return new Response(whole.subarray(Number(range[1]), end + 1), { status: 206, headers: { etag, "content-range": `bytes ${range[1]}-${end}/${stats.size}` } })
}

let origin: Origin
let adsAt = ""

/** A channel half a minute old: a program, the slate of the avail cut after its 6.08 s, and the programs after it. */
const aired = new Date(Date.now() - 30_000)
const programOf = (tag: string) => ({ files: content.map((url) => `${url}?${tag}`) })
const playout = playoutOf({
  ...PLAYOUT_DEFAULTS,
  fetch: fetchOf,
  epoch: aired,
  progressiveSegmentSeconds: 2,
  scheduleOf: () => [
    { source: programOf("one"), start: aired, avails: [{ at: 6.08, slate: programOf("slate"), signal: SPLICE_INSERT_SIGNAL }] },
    ...Array.from({ length: 4 }, (_, at) => ({ source: programOf(`after-${at}`), start: null, avails: [] }))
  ]
})

beforeAll(async () => {
  creative = await creativeOf()
  for (const [name, seconds] of [["short", 5.3], ["tiny", 2]] as const) {
    await writeVideo(join(media, `${name}.mp4`), { ...LOSSLESS,
      width: 160,
      height: 90,
      frames: Math.ceil(seconds * 25),
      frameRate: 25,
      keyFrameInterval: 10,
      quality: new Quality("medium"),
      paint: moving(1),
      tone: { frequency: 440, sampleRate: 22_050, channels: 1, seconds, quality: new Quality("medium") }
    })
  }
  await new Promise<void>((listening) => adServer.listen(0, "127.0.0.1", listening))
  /** SAFETY: a server listening on a TCP port states its address as an `AddressInfo`. */
  adsAt = `http://127.0.0.1:${(adServer.address() as AddressInfo).port}`
  const ads = vastBreaks({
    ...VAST_DEFAULTS,
    fetch: fetchOf,
    scheduleOf: ({ name, session }) => {
      if (name !== "live") return { vmap: `${adsAt}/${name === "deep" ? "vmap-deep" : "vmap"}`, delivery: "spliced", ...SCHEDULE_DEFAULTS }
      return session === null ? null : { avails: playout.availsOf(name).map(({ at, duration }) => ({ at, duration, vast: `${adsAt}/vast-short`, variables: {} })), delivery: "spliced", ...AVAIL_SCHEDULE_DEFAULTS }
    },
    origin: "http://origin.test/",
    trackingOrigin: "http://origin.test/v1/tracking/",
    ladder: LADDER,
    segmentSeconds: 2,
    targetOf: (path) => {
      mkdirSync(dirname(join(media, path)), { recursive: true })
      return new FilePathTarget(join(media, path))
    },
    urlOf: (path) => pathToFileURL(join(media, path)).href
  })
  const breaks = ads.breaks
  origin = serve({
    ...SERVE_DEFAULTS,
    fetch: fetchOf,
    progressiveSegmentSeconds: 2,
    streamOf: ads.streamOf(streamsOf({
      movie: { source: { files: content }, breaks },
      deep: { source: { files: content }, breaks },
      live: { source: { live: playout.liveSourceOf("live"), manifests: { ...LIVE_MANIFESTS, lowLatency: false } }, breaks }
    }))
  })
})

afterAll(async () => {
  await origin.close()
  adServer.close()
  await creatives.close()
  rmSync(media, { recursive: true, force: true })
})

/** A player fetching as `agent`, which every beacon sent on its behalf names: tests run concurrently, so each plays as its own. */
const playerOf = (agent: string) => async (url: string) => {
  const response = await origin.fetch(new Request(url, { headers: { "user-agent": agent } }))
  return { status: response.status, type: response.headers.get("content-type"), text: await response.text() }
}

const get = playerOf("LoopbackPlayer/1")

const beaconsFor = (agent: string, since: number) =>
  asked.slice(since).filter((each) => each.path.startsWith("/beacon/") && each.agent === agent).map(({ path }) => path)

const uris = (playlist: string) => playlist.split("\n").filter((line) => line !== "" && !line.startsWith("#"))

const secondsOf = (duration: string) => {
  const [, hours = "0", minutes = "0", seconds = "0"] = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(duration)!
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

/** Each Period an MPD lists: its id and start, and per Representation its segment URLs and `@presentationTimeOffset`. */
const periodsIn = (mpd: string) =>
  [...mpd.matchAll(/<Period ([^>]*)>([\s\S]*?)<\/Period>/g)].map(([, attributes, body]) => {
    const representations = [...body!.matchAll(/<Representation id="([^"]*)"[\s\S]*?<\/Representation>/g)]
    return {
      id: /id="([^"]*)"/.exec(attributes!)![1]!,
      start: secondsOf(/start="([^"]*)"/.exec(attributes!)![1]!),
      media: Object.fromEntries(representations.map(([text, id]) => [id!, [...text.matchAll(/<SegmentURL media="([^"]*)"/g)].map(([, url]) => url!.replaceAll("&amp;", "&"))])),
      offset: Object.fromEntries(representations.map(([text, id]) => [id!, Number(/presentationTimeOffset="(\d+)"/.exec(text)?.[1] ?? 0)]))
    }
  })

/** A fragment's first `tfdt`: the sample time its media starts at. */
const decodeTimeOf = (segment: Uint8Array) => {
  const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength)
  const at = segment.findIndex((_, index) => String.fromCharCode(...segment.subarray(index, index + 4)) === "tfdt")
  return segment[at + 4] === 1 ? Number(view.getBigUint64(at + 8)) : view.getUint32(at + 8)
}

/** `probe(attempt)` every half second until it gives a value, or fails with `never` after a minute. */
const polled = async <A>(probe: (attempt: number) => Promise<A | undefined>, never: string): Promise<A> => {
  let attempt = 0
  let found: A | undefined
  assert.isTrue(await held(async () => (found = await probe(attempt++)) !== undefined, { timeoutMs: 60_000, everyMs: 500 }), never)
  return found!
}

const playingAd = (text: string) => (text.includes(AD_STREAM) ? text : undefined)

/** A first decision starts conforming the creative and plays none of it; this waits on later sessions until one plays it. */
const conformed = () =>
  polled(async (attempt) => playingAd((await get(`http://origin.test/movie/v0/index.m3u8?sessionId=warm-${attempt}`)).text), "the creative was never conformed")

describe("a VAST-decided stitched break through a loopback ad server", () => {
  it("plays the content while the creative conforms, then stitches the conformed ad and sends its beacons once per session, in order", { timeout: 120_000 }, async () => {
    const first = await get("http://origin.test/movie/v0/index.m3u8?sessionId=first")
    const plain = await get("http://origin.test/movie/v0/index.m3u8")
    assert.strictEqual(first.text, plain.text, "a creative not yet conformed plays the content beneath its break")
    await conformed()
    assert.isTrue(asked.some(({ path }) => path === "/beacon/error/407"), "a skipped creative reports VAST error 407")

    const master = await get("http://origin.test/movie/master.m3u8?sessionId=viewer")
    assert.include(master.text, "v0/index.m3u8?sessionId=viewer")
    assert.include(master.text, `URI="a0/index.m3u8?sessionId=viewer"`)
    const segmentsOf = async (rendition: string) => {
      const playlist = (await get(`http://origin.test/movie/${rendition}/index.m3u8?sessionId=viewer`)).text
      assert.include(playlist, "#EXT-X-DISCONTINUITY", playlist)
      assert.include(playlist, `${AD_STREAM}`, playlist)
      return uris(playlist).filter((uri) => uri.includes(AD_STREAM))
    }
    const video = await segmentsOf("v0")
    const audio = await segmentsOf("a0")
    assert.lengthOf(video, 3)
    assert.isTrue(video.every((uri) => uri.endsWith("?sessionId=viewer")), video.join("\n"))
    const before = asked.length
    for (const uri of [...video, ...audio, ...video]) {
      const segment = await get(uri)
      assert.strictEqual(segment.status, 200, `${uri}: ${segment.text}`)
      assert.strictEqual(segment.type, "video/iso.segment")
    }
    await until(() => beaconsFor("LoopbackPlayer/1", before).length >= 6)
    const beacons = beaconsFor("LoopbackPlayer/1", before)
    assert.deepStrictEqual(beacons, [
      "/beacon/impression",
      "/beacon/start",
      "/beacon/firstQuartile",
      "/beacon/midpoint",
      "/beacon/thirdQuartile",
      "/beacon/complete"
    ], "each sent once, in order, naming the viewer it is sent for")

    const unsessioned = await get(video[0]!.split("?")[0]!)
    assert.strictEqual(unsessioned.status, 200)
    const next = playerOf("LoopbackPlayer/2")
    const [nextSlot] = uris((await next("http://origin.test/movie/v0/index.m3u8?sessionId=viewer-2")).text).filter((uri) => uri.includes(AD_STREAM))
    await next(nextSlot!)
    await until(() => beaconsFor("LoopbackPlayer/2", before).includes("/beacon/impression"))
    assert.lengthOf(beaconsFor("LoopbackPlayer/1", before).filter((path) => !path.includes("error")), beacons.length, "a request naming no session sends nothing")
  })

  it("inserts the conformed ad as an ad Period of the MPD, its segments the ones HLS splices, and sends the session's beacons once", { timeout: 120_000 }, async () => {
    await conformed()
    const mpd = (await get("http://origin.test/movie/manifest.mpd?sessionId=dash-viewer")).text
    const periods = periodsIn(mpd)
    assert.deepStrictEqual(periods.map(({ id }) => id), ["0", "2000-ad0", "0-2080"], mpd)
    const ad = periods[1]!
    assert.strictEqual(ad.start, 2.08, "the VMAP's 2 s inserted at the segment starting at or after it")
    assert.strictEqual(periods[2]!.start, 8.08, "the content resumes after the ad's three whole segments")
    const spliced = uris((await get("http://origin.test/movie/v0/index.m3u8?sessionId=dash-viewer")).text).filter((uri) => uri.includes(AD_STREAM))
    assert.deepStrictEqual(ad.media.v0, spliced, "the MPD plays the ad segments the HLS playlist splices")
    const before = asked.length
    for (const rendition of ["v0", "a0"]) {
      for (const [at, uri] of ad.media[rendition]!.entries()) {
        const segment = await origin.fetch(new Request(uri, { headers: { "user-agent": "DashPlayer/1" } }))
        assert.strictEqual(segment.status, 200, uri)
        assert.strictEqual(segment.headers.get("content-type"), "video/iso.segment")
        const bytes = new Uint8Array(await segment.arrayBuffer())
        if (at === 0) assert.strictEqual(decodeTimeOf(bytes), ad.offset[rendition], `${rendition}: @presentationTimeOffset is the ad's own first sample time`)
      }
    }
    await until(() => beaconsFor("DashPlayer/1", before).length >= 6)
    assert.deepStrictEqual(beaconsFor("DashPlayer/1", before), [
      "/beacon/impression",
      "/beacon/start",
      "/beacon/firstQuartile",
      "/beacon/midpoint",
      "/beacon/thirdQuartile",
      "/beacon/complete"
    ])
  })

  it("plays the content when the Wrapper chain runs past WRAPPER_DEPTH, and reports error 302 to every wrapper", { timeout: 60_000 }, async () => {
    const refusedSince = (since: number) =>
      until(() => asked.slice(since).filter(({ path }) => path === "/beacon/wrapper-error/302").length >= VAST_DEFAULTS.wrapperDepth + 1)
    const start = asked.length
    const plain = await get("http://origin.test/deep/v0/index.m3u8")
    await refusedSince(start)
    const before = asked.length
    const deep = await get("http://origin.test/deep/v0/index.m3u8?sessionId=deep")
    assert.strictEqual(deep.text, plain.text)
    await refusedSince(before)
    assert.lengthOf(asked.slice(before).filter(({ path }) => path.startsWith("/wrapper/")), VAST_DEFAULTS.wrapperDepth + 1, "the sixth wrapper is read and refused")
    assert.isFalse(asked.some(({ path }) => path === "/vast-deep"), "the InLine past the bound is never requested")
    assert.lengthOf(asked.slice(before).filter(({ path }) => path === "/beacon/wrapper-error/302"), VAST_DEFAULTS.wrapperDepth + 1)
  })
})

interface Listed {
  readonly msn: number
  readonly extinf: number
  readonly uri: string
  readonly pdt: number | null
}

/** Each segment a media playlist lists: its media sequence number, EXTINF, URI and the program date time it starts at. */
const listedIn = (playlist: string) => {
  let msn = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)?.[1] ?? "0")
  let extinf = 0
  let pdt: number | null = null
  const listed: Array<Listed> = []
  for (const line of playlist.split("\n")) {
    if (line.startsWith("#EXTINF:")) extinf = Number.parseFloat(line.slice("#EXTINF:".length))
    if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) pdt = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length)) / 1000
    if (line === "" || line.startsWith("#")) continue
    listed.push({ msn: msn++, extinf, uri: line, pdt })
    pdt = pdt === null ? null : pdt + extinf
  }
  return listed
}

/** One AAC frame at the fixtures' 22.05 kHz: how far an audio cut may fall from the video one beside it. */
const AUDIO_FRAME = 1024 / 22_050

const livePlaylistOf = (rendition: string, session: string | null) =>
  get(`http://origin.test/live/${rendition}/index.m3u8${session === null ? "" : `?sessionId=${session}`}`)

describe("a VAST-decided break spliced into a live channel's avail", () => {
  it("replaces the avail's slate with a 5.3 s creative conformed to three whole segments, one per slate segment in every rendition, aligned at both ends, then plays the content", { timeout: 120_000 }, async () => {
    await polled(async (attempt) => playingAd((await livePlaylistOf("v0", `warm-live-${attempt}`)).text), "the creative was never conformed")
    const [avail] = playout.availsOf("live")
    const replaced = await Promise.all(["v0", "a0"].map(async (rendition) => {
      const spliced = await livePlaylistOf(rendition, "viewer-live")
      const plain = await livePlaylistOf(rendition, null)
      assert.strictEqual(spliced.status, 200, spliced.text)
      const ads = listedIn(spliced.text).filter(({ uri }) => uri.includes(AD_STREAM))
      const slate = listedIn(plain.text).filter(({ pdt }) => pdt !== null && pdt >= avail!.at - 0.05 && pdt < avail!.at + avail!.duration - 0.05)
      assert.lengthOf(ads, 3, spliced.text)
      assert.deepStrictEqual(ads.map(({ msn }) => msn), slate.map(({ msn }) => msn), `${rendition}: one ad segment per slate segment it replaces`)
      ads.forEach((ad, at) => assert.closeTo(ad.extinf, slate[at]!.extinf, AUDIO_FRAME, `${rendition} slot ${at}`))
      const after = listedIn(spliced.text).find(({ msn }) => msn === ads.at(-1)!.msn + 1)
      assert.isDefined(after, spliced.text)
      assert.notInclude(after!.uri, AD_STREAM)
      return { start: ads[0]!.pdt!, seconds: ads.reduce((total, { extinf }) => total + extinf, 0) }
    }))
    const [video, audio] = replaced
    assert.closeTo(video!.seconds, 6, 1e-3, "the ad is three whole segments of video")
    assert.closeTo(audio!.start, video!.start, AUDIO_FRAME, "audio starts the ad where video does")
    assert.closeTo(audio!.start + audio!.seconds, video!.start + video!.seconds, AUDIO_FRAME, "and ends it where video does")
  })

  it("replaces the avail with an ad Period of the dynamic MPD that a refresh never moves, the HLS splice's segments in it", { timeout: 120_000 }, async () => {
    await polled(async (attempt) => playingAd((await livePlaylistOf("v0", `warm-dash-${attempt}`)).text), "the creative was never conformed")
    const [avail] = playout.availsOf("live")
    const refreshed = async () => {
      const mpd = (await get("http://origin.test/live/manifest.mpd?sessionId=viewer-dash")).text
      assert.include(mpd, 'type="dynamic"')
      return { mpd, periods: periodsIn(mpd) }
    }
    const first = await refreshed()
    const ad = first.periods.find(({ media }) => Object.values(media).some((urls) => urls.some((url) => url.includes(AD_STREAM))))
    assert.isDefined(ad, first.mpd)
    const ast = Date.parse(/availabilityStartTime="([^"]*)"/.exec(first.mpd)![1]!) / 1000
    assert.closeTo(ad!.start, avail!.at - ast, 1e-3, "the ad Period starts where the avail does")
    assert.lengthOf(ad!.media.v0!, 3, "three whole segments of the creative")
    const spliced = uris((await livePlaylistOf("v0", "viewer-dash")).text).filter((uri) => uri.includes(AD_STREAM))
    assert.deepStrictEqual(ad!.media.v0, spliced, "the MPD plays the ad segments the HLS playlist splices")
    let later = first
    assert.isTrue(await held(async () => (later = await refreshed()).mpd !== first.mpd, { timeoutMs: 30_000, everyMs: 500 }), "the MPD never refreshed")
    const again = later.periods.find(({ id }) => id === ad!.id)
    assert.isDefined(again, "a listed ad Period stays listed")
    assert.deepStrictEqual(again, ad, "with the same @start and segments")
  })
})

describe("a VAST-decided live avail listed before it airs", () => {
  it("is decided and its creative conformed ahead, so a session that asked before the creative was ready plays the ad once the avail airs", { timeout: 120_000 }, async () => {
    const epoch = new Date(Date.now() - 10_000)
    const channel = playoutOf({
      ...PLAYOUT_DEFAULTS,
      fetch: fetchOf,
      epoch,
      progressiveSegmentSeconds: 2,
      scheduleOf: () => Array.from({ length: 12 }, (_, at) => ({
        source: programOf(`ahead-${at}`),
        start: at === 0 ? epoch : null,
        avails: at === 5 ? [{ at: 6.08, slate: programOf("ahead-slate"), signal: SPLICE_INSERT_SIGNAL }] : []
      }))
    })
    const ads = vastBreaks({
      ...VAST_DEFAULTS,
      fetch: fetchOf,
      scheduleOf: ({ name }) => ({ avails: channel.availsOf(name).map(({ at, duration }) => ({ at, duration, vast: `${adsAt}/vast-ahead`, variables: {} })), delivery: "spliced", ...AVAIL_SCHEDULE_DEFAULTS }),
      origin: "http://origin.test/",
      trackingOrigin: "http://origin.test/v1/tracking/",
      ladder: LADDER,
      segmentSeconds: 2,
      targetOf: (path) => {
        mkdirSync(dirname(join(media, path)), { recursive: true })
        return new FilePathTarget(join(media, path))
      },
      urlOf: (path) => pathToFileURL(join(media, path)).href
    })
    const ahead = serve({
      ...SERVE_DEFAULTS,
      fetch: fetchOf,
      progressiveSegmentSeconds: 2,
      streamOf: ads.streamOf(streamsOf({ ahead: { source: { live: channel.liveSourceOf("ahead"), manifests: { ...LIVE_MANIFESTS, lowLatency: false } }, breaks: ads.breaks } }))
    })
    const playlistOf = async (rendition: string) =>
      await (await ahead.fetch(new Request(`http://origin.test/ahead/${rendition}/index.m3u8?sessionId=early`))).text()
    const since = asked.length
    const first = await playlistOf("v0")
    assert.notInclude(first, AD_STREAM)
    const [avail] = channel.availsOf("ahead")
    assert.isAbove(avail!.at * 1000, Date.now() + 10_000, "the avail airs well after the session's first playlist")
    await polled(async () => playingAd(await playlistOf("v0")), "the session never played the ad")
    const fetched = asked.slice(since).find(({ path }) => path === "/media/ahead.mp4")
    assert.isDefined(fetched)
    assert.isBelow(fetched!.ms, avail!.at * 1000, "the creative was fetched before the avail aired")
    assert.include(await playlistOf("a0"), AD_STREAM, "and every rendition of the session plays it")
    assert.notInclude(asked.slice(since).map(({ path }) => path), "/beacon/ahead-error/407", "with no ad skipped while it conformed")
    await ahead.close()
  })
})

describe("a VAST-decided live avail on a channel behind the wall clock", () => {
  it("settles when the session's playlist reaches it, so an ad conformed after the clock passed the avail but before the window did still plays", { timeout: 120_000 }, async () => {
    const epoch = new Date(Date.now() - 10_000)
    const channel = playoutOf({
      ...PLAYOUT_DEFAULTS,
      fetch: fetchOf,
      epoch,
      progressiveSegmentSeconds: 2,
      clock: { ...SYSTEM_CLOCK, now: () => Date.now() - 20_000 },
      scheduleOf: () => Array.from({ length: 12 }, (_, at) => ({
        source: programOf(`lag-${at}`),
        start: at === 0 ? epoch : null,
        avails: at === 3 ? [{ at: 6.08, slate: programOf("lag-slate"), signal: SPLICE_INSERT_SIGNAL }] : []
      }))
    })
    const airsAt = () => channel.availsOf("lag")[0]!.at * 1000
    const ads = vastBreaks({
      ...VAST_DEFAULTS,
      fetch: async (request) => {
        if (request.url.endsWith("/media/lag.mp4")) await sleep(Math.max(0, airsAt() + 1_000 - Date.now()))
        return await fetchOf(request)
      },
      scheduleOf: ({ name }) => ({ avails: channel.availsOf(name).map(({ at, duration }) => ({ at, duration, vast: `${adsAt}/vast-lag`, variables: {} })), delivery: "spliced", ...AVAIL_SCHEDULE_DEFAULTS }),
      origin: "http://origin.test/",
      trackingOrigin: "http://origin.test/v1/tracking/",
      ladder: LADDER,
      segmentSeconds: 2,
      targetOf: (path) => {
        mkdirSync(dirname(join(media, path)), { recursive: true })
        return new FilePathTarget(join(media, path))
      },
      urlOf: (path) => pathToFileURL(join(media, path)).href
    })
    const lag = serve({
      ...SERVE_DEFAULTS,
      fetch: fetchOf,
      progressiveSegmentSeconds: 2,
      streamOf: ads.streamOf(streamsOf({ lag: { source: { live: channel.liveSourceOf("lag"), manifests: { ...LIVE_MANIFESTS, lowLatency: false } }, breaks: ads.breaks } }))
    })
    const since = asked.length
    const playlistOf = async () => {
      const response = await lag.fetch(new Request("http://origin.test/lag/v0/index.m3u8?sessionId=lagging"))
      return { status: response.status, text: await response.text(), ms: Date.now() }
    }
    const answered: Array<Awaited<ReturnType<typeof playlistOf>>> = []
    await polled(async () => {
      answered.push(await playlistOf())
      return playingAd(answered.at(-1)!.text)
    }, "the session never played the ad")
    const fetchedAt = asked.slice(since).find(({ path }) => path === "/media/lag.mp4")!.ms
    assert.isAbove(fetchedAt, airsAt(), "the creative was not ready until the clock had passed the avail")
    assert.isTrue(answered.some(({ ms, status, text }) => status === 200 && ms > airsAt() && !text.includes(AD_STREAM)), "the session asked between the clock passing the avail and the window reaching it")
    assert.notInclude(asked.slice(since).map(({ path }) => path), "/beacon/lag-error/407", "and the ad was not skipped as unconformed")
    await lag.close()
  })
})

const adsOf = (vmap: string, options: Partial<VastBreaksOptions>, clock: Clock) =>
  vastBreaks({
    ...VAST_DEFAULTS,
    fetch: fetchOf,
    scheduleOf: () => ({ vmap: `${adsAt}${vmap}`, delivery: "spliced", ...SCHEDULE_DEFAULTS }),
    origin: "http://origin.test/",
    trackingOrigin: "http://origin.test/v1/tracking/",
    ladder: LADDER,
    segmentSeconds: 2,
    targetOf: (path) => {
      mkdirSync(dirname(join(media, path)), { recursive: true })
      return new FilePathTarget(join(media, path))
    },
    urlOf: (path) => pathToFileURL(join(media, path)).href,
    clock,
    ...options
  })

const originOver = (ads: VastBreaks) =>
  serve({
    ...SERVE_DEFAULTS,
    fetch: fetchOf,
    progressiveSegmentSeconds: 2,
    decisionTimeoutSeconds: 30,
    streamOf: ads.streamOf(streamsOf({ movie: { source: { files: content }, breaks: ads.breaks } }))
  })

const withOrigin = (vmap: string, options: Partial<VastBreaksOptions>, clock: Clock = SYSTEM_CLOCK) => originOver(adsOf(vmap, options, clock))

const playlistOf = async (served: Origin, session: string) =>
  await (await served.fetch(new Request(`http://origin.test/movie/v0/index.m3u8?sessionId=${session}`))).text()

const untilAd = (served: Origin, session: string) =>
  polled(async (attempt) => playingAd(await playlistOf(served, `${session}-${attempt}`)), "the creative never played")

const hitsOn = (path: string) => asked.filter((each) => each.path === path).length

describe("ad ID decoration", () => {
  it("states each spliced ad's creative signaling over its seconds, as an EXT-X-DATERANGE in HLS and an Event of its ad Period in the MPD", { timeout: 120_000 }, async () => {
    await conformed()
    const ads = adsOf("/vmap", { scheduleOf: () => ({ vmap: `${adsAt}/vmap`, delivery: "spliced", ...SCHEDULE_DEFAULTS, adSignaling: true }) }, SYSTEM_CLOCK)
    const served = originOver(ads)
    const playlist = await playlistOf(served, "signaled")
    assert.isTrue(uris(playlist).some((uri) => uri.includes(AD_STREAM)), playlist)
    const range = playlist.split("\n").find((line) => line.includes(`CLASS="${CREATIVE_SIGNALING_CLASS}"`))
    assert.isDefined(range, playlist)
    assert.include(range, `START-DATE="1970-01-01T00:00:02.000Z",DURATION=6`, "over the ad, where the splice lands it")
    const signaling = JSON.parse(new TextDecoder().decode(bytesOfBase64(/X-AD-CREATIVE-SIGNALING="([^"]+)"/.exec(range!)![1]!)!))
    assert.deepInclude(signaling.payload[0], { type: "linear", start: 0, duration: 6 })
    const mpd = await (await served.fetch(new Request("http://origin.test/movie/manifest.mpd?sessionId=signaled"))).text()
    const ad = /<Period [^>]*id="2000-ad0"[^>]*>([\s\S]*?)<\/Period>/.exec(mpd)?.[1] ?? ""
    assert.include(ad, `schemeIdUri="${CREATIVE_SIGNALING_CLASS}"`, mpd)
    assert.notInclude(await playlistOf(originOver(adsOf("/vmap", {}, SYSTEM_CLOCK)), "unsignaled"), CREATIVE_SIGNALING_CLASS, "off by default")
    await Promise.all([ads.close(), served.close()])
  })
})

describe("server-guided ad insertion", () => {
  it("announces each break at an asset list URL the same for every viewer, decided for the session that fetches it", { timeout: 120_000 }, async () => {
    await conformed()
    const ads = adsOf("/vmap", {
      assetListOrigin: "http://ads.test/list/",
      scheduleOf: () => ({ vmap: `${adsAt}/vmap`, delivery: "interstitial-list", ...SCHEDULE_DEFAULTS })
    }, SYSTEM_CLOCK)
    const served = originOver(ads)
    const [first, second] = [await playlistOf(served, "sgai-a"), await playlistOf(served, "sgai-b")]
    assert.strictEqual(first, second, "the media playlist names no session")
    const list = /X-ASSET-LIST="([^"]+)"/.exec(first)?.[1]
    assert.match(list ?? "", /^http:\/\/ads\.test\/list\/[0-9a-f]{64}$/, first)
    const fetched = await ads.assetList(new Request(`${list}?_HLS_primary_id=sgai-a&_HLS_start_offset=0`, { headers: { "user-agent": "Guided/1" } }))
    assert.strictEqual(fetched.status, 200)
    assert.strictEqual(fetched.headers.get("cache-control"), "no-store")
    /** SAFETY: an asset list is `assetListOf`'s JSON. */
    const { ASSETS } = (await fetched.json()) as { readonly ASSETS: ReadonlyArray<{ readonly URI: string }> }
    assert.lengthOf(ASSETS, 1)
    assert.include(ASSETS[0]!.URI, "sessionId=sgai-a", "server reporting beacons for the session that fetched the list")
    assert.include(ASSETS[0]!.URI, AD_STREAM)
    assert.lengthOf((await trackingFor(ads, "sgai-a")).avails, 1)
    assert.lengthOf((await trackingFor(ads, "sgai-b")).avails, 0, "a session that only fetched the playlist was decided nothing")
    assert.strictEqual((await ads.assetList(new Request("http://ads.test/list/unknown"))).status, 404)
    await Promise.all([ads.close(), served.close()])
  })
})

describe("session initialization", () => {
  const MINTED = /^[0-9a-f]{32}$/

  it("mints a session on a POST, its player params and reporting mode the session's own, and answers its manifest and tracking URLs", { timeout: 120_000 }, async () => {
    await conformed()
    const ads = adsOf("/vmap", { sessionIds: "minted" }, SYSTEM_CLOCK)
    const served = originOver(ads)
    const answered = await ads.sessionInit(new Request("http://ads.test/v1/session/movie/master.m3u8", {
      method: "POST",
      body: JSON.stringify({ adsParams: { genre: "drama" }, reportingMode: "client", adSignaling: { enabled: "true" } })
    }))
    assert.strictEqual(answered.status, 200)
    /** SAFETY: `sessionInit` answers its URLs as JSON. */
    const { manifestUrl, trackingUrl } = (await answered.json()) as { readonly manifestUrl: string; readonly trackingUrl: string }
    const manifest = new URL(manifestUrl)
    const session = manifest.searchParams.get("sessionId")!
    assert.match(session, MINTED)
    assert.strictEqual(`${manifest.origin}${manifest.pathname}`, "http://origin.test/movie/master.m3u8")
    assert.strictEqual(manifest.searchParams.get("playerParams.genre"), "drama")
    assert.strictEqual(trackingUrl, `http://origin.test/v1/tracking/${session}`)
    const master = await (await served.fetch(new Request(manifestUrl))).text()
    const media = uris(master).find((uri) => uri.startsWith("v0/"))!
    assert.include(media, `sessionId=${session}`)
    const playlist = await (await served.fetch(new Request(`http://origin.test/movie/${media}`, { headers: { "user-agent": "ClientReported/1" } }))).text()
    const slots = uris(playlist).filter((uri) => uri.includes(AD_STREAM))
    assert.isNotEmpty(slots, playlist)
    assert.include(playlist, CREATIVE_SIGNALING_CLASS, "adSignaling decorates the session's ads")
    const tracked = await ads.tracking(new Request(trackingUrl))
    assert.strictEqual(tracked.status, 200)
    /** SAFETY: `tracking` answers with `trackingOf`'s document as JSON. */
    assert.lengthOf(((await tracked.json()) as ReturnType<typeof trackingOf>).avails, 1)
    const since = asked.length
    for (const uri of slots) await (await served.fetch(new Request(uri, { headers: { "user-agent": "ClientReported/1" } }))).arrayBuffer()
    const control = await ads.sessionInit(new Request("http://ads.test/v1/session/movie/master.m3u8", { method: "POST" }))
    /** SAFETY: `sessionInit` answers its URLs as JSON. */
    const controlUrl = new URL(((await control.json()) as { readonly manifestUrl: string }).manifestUrl)
    const controlPlaylist = await (await served.fetch(new Request(`http://origin.test/movie/v0/index.m3u8${controlUrl.search}`))).text()
    for (const uri of uris(controlPlaylist).filter((each) => each.includes(AD_STREAM))) await (await served.fetch(new Request(uri, { headers: { "user-agent": "ServerReported/1" } }))).arrayBuffer()
    await until(() => beaconsFor("ServerReported/1", since).includes("/beacon/complete"))
    assert.deepStrictEqual(beaconsFor("ClientReported/1", since), [], "reportingMode client leaves the beacons to the player")
    await ads.close()
    await served.close()
  })

  it("refuses what is not a session initialization, and gives a guessed session no tracking", async () => {
    const ads = adsOf("/vmap", { sessionIds: "minted" }, SYSTEM_CLOCK)
    assert.strictEqual((await ads.sessionInit(new Request("http://ads.test/v1/session/movie/master.m3u8"))).status, 405)
    assert.strictEqual((await ads.sessionInit(new Request("http://ads.test/v1/session/movie/v0.mp4", { method: "POST" }))).status, 404)
    assert.strictEqual((await ads.sessionInit(new Request("http://ads.test/v1/session/movie/master.m3u8", { method: "POST", body: `{"reportingMode":"both"}` }))).status, 400)
    assert.strictEqual((await ads.sessionInit(new Request("http://ads.test/v1/session/movie/manifest.mpd", { method: "POST" }))).status, 200)
    const served = originOver(ads)
    await playlistOf(served, "guessed")
    assert.strictEqual((await ads.tracking(new Request("http://origin.test/v1/tracking/guessed"))).status, 404)
    const open = adsOf("/vmap", {}, SYSTEM_CLOCK)
    assert.strictEqual((await open.tracking(new Request("http://origin.test/v1/tracking/guessed"))).status, 200, "a client-named session is one by default")
    await Promise.all([ads.close(), open.close(), served.close()])
  })

  it("mints a session for a master or MPD requested without one, answered uncacheable, and passes every other request through", async () => {
    const ads = adsOf("/vmap", { sessionIds: "minted" }, SYSTEM_CLOCK)
    const served = originOver(ads)
    const fetched = ads.implicitSessions(served.fetch)
    const sessionsIn = async (url: string) => {
      const response = await fetched(new Request(url))
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers.get("cache-control"), "private, no-store")
      return [...new Set([...(await response.text()).matchAll(/sessionId=([0-9a-f]+)/g)].map(([, id]) => id!))]
    }
    const [first] = await sessionsIn("http://origin.test/movie/master.m3u8")
    const [second] = await sessionsIn("http://origin.test/movie/master.m3u8")
    assert.match(first!, MINTED)
    assert.notStrictEqual(first, second, "each viewer its own session")
    await sessionsIn("http://origin.test/movie/manifest.mpd")
    assert.strictEqual((await ads.tracking(new Request(`http://origin.test/v1/tracking/${first}`))).status, 200)
    const media = await fetched(new Request("http://origin.test/movie/v0/index.m3u8"))
    assert.notInclude(await media.text(), "sessionId=")
    assert.notStrictEqual(media.headers.get("cache-control"), "private, no-store")
    await Promise.all([ads.close(), served.close()])
  })
})

describe("a VAST decision's limits and recovery", () => {
  it("answers a tracking request whose session is a malformed escape with an empty document", async () => {
    const ads = adsOf("/vmap-once", {}, SYSTEM_CLOCK)
    const response = await ads.tracking(new Request("http://origin.test/v1/tracking/%E0"))
    assert.strictEqual(response.status, 200)
    /** SAFETY: `tracking` answers with `trackingOf`'s document as JSON. */
    assert.deepStrictEqual(((await response.json()) as ReturnType<typeof trackingOf>).avails, [])
    await ads.close()
  })

  it("conforms a creative once when two sessions decide it at the same moment", { timeout: 120_000 }, async () => {
    const served = withOrigin("/vmap-same", {})
    await Promise.all([playlistOf(served, "same-a"), playlistOf(served, "same-b")])
    await untilAd(served, "same")
    assert.strictEqual(hitsOn("/media/same.mp4"), 1)
  })

  it("stops a conform still running when it is closed", { timeout: 60_000 }, async () => {
    const requested = Promise.withResolvers<void>()
    const ads = adsOf("/vmap-closing", {
      fetch: async (request) => {
        if (!request.url.endsWith("/media/closing.mp4")) return await fetchOf(request)
        requested.resolve()
        return await new Promise<Response>(() => {})
      }
    }, SYSTEM_CLOCK)
    await playlistOf(originOver(ads), "closing")
    await requested.promise
    await ads.close()
  })

  it("lets a decision a playlist stopped waiting for finish, and serves it to the session's next request", { timeout: 60_000 }, async () => {
    let fetched = 0
    const answered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const ads = adsOf("/vmap-once", {
      fetch: async (request) => {
        if (!request.url.endsWith("/vmap-once")) return await fetchOf(request)
        fetched++
        await released.promise
        const response = await fetchOf(request)
        answered.resolve()
        return response
      }
    }, SYSTEM_CLOCK)
    const served = serve({
      ...SERVE_DEFAULTS,
      fetch: fetchOf,
      progressiveSegmentSeconds: 2,
      decisionTimeoutSeconds: 0.1,
      streamOf: ads.streamOf(streamsOf({ movie: { source: { files: content }, breaks: ads.breaks } }))
    })
    await playlistOf(served, "slow")
    released.resolve()
    await answered.promise
    await playlistOf(served, "slow")
    assert.strictEqual(fetched, 1, "the timed-out decision was abandoned and asked for again")
    await ads.close()
  })

  it("retries a creative that failed to conform once retryAfterSeconds has passed, and not before", { timeout: 120_000 }, async () => {
    const clock = testClock(Date.now())
    const served = withOrigin("/vmap-retry", {}, clock)
    await playlistOf(served, "retry-first")
    await polled(async (attempt) => {
      await playlistOf(served, `retry-failed-${attempt}`)
      return hitsOn("/beacon/retry-error/405") > 0 || undefined
    }, "the failed conform was never reported unplayable")
    const since = asked.length
    const retried = () => asked.slice(since).map(({ path }) => path).filter((path) => path.startsWith("/beacon/retry-error/") || path === "/media/retry.mp4")
    await playlistOf(served, "retry-within")
    await until(() => retried().length > 0)
    assert.deepStrictEqual(retried(), ["/beacon/retry-error/405"], "a failure inside the window is not retried, and is reported unplayable")
    await run(clock.adjust(RETRY_SECONDS * 1000), AbortSignal.timeout(10_000))
    await playlistOf(served, "retry-after")
    await untilAd(served, "retry-played")
    assert.strictEqual(hitsOn("/media/retry.mp4"), 2)
  })

  it("treats a VAST response over vastBytes, however it is sent, as unreadable and requests none of its media", { timeout: 60_000 }, async () => {
    const served = withOrigin("/vmap-chunked", { vastBytes: 500 })
    await playlistOf(served, "chunked")
    assert.isAbove(hitsOn("/vast-chunked"), 0)
    const unbounded = withOrigin("/vmap-chunked", {})
    await playlistOf(unbounded, "chunked-control")
    await until(() => hitsOn("/media/chunked.mp4") >= 1)
    assert.strictEqual(hitsOn("/media/chunked.mp4"), 1, "the same response under the default bound is read, and only under it")
  })

  it("fails a creative whose media file is over mediaBytes, and reports it unplayable", { timeout: 60_000 }, async () => {
    const served = withOrigin("/vmap-big", { mediaBytes: 1000 })
    const since = asked.length
    await playlistOf(served, "big-first")
    await polled(async (attempt) => {
      await playlistOf(served, `big-${attempt}`)
      return asked.slice(since).some(({ path }) => path === "/beacon/big-error/405") || undefined
    }, "the creative was never reported unplayable")
    assert.notInclude(await playlistOf(served, "big-last"), AD_STREAM)
  })

  it("asks again for a VMAP that could not be read, and for a break's tag that could not be fetched, rather than keeping no breaks", { timeout: 60_000 }, async () => {
    for (const [vmap, tag] of [["/vmap-unreadable", "/vmap-unreadable"], ["/vmap-unanswered", "/vast-unanswered"]] as const) {
      const served = withOrigin(vmap, {})
      await playlistOf(served, `${vmap}-same`)
      await playlistOf(served, `${vmap}-same`)
      assert.strictEqual(hitsOn(tag), 2, tag)
      await served.close()
    }
  })

  it("reports a break whose VAST does not parse, inline or requested, to the break's own error tracking once", { timeout: 60_000 }, async () => {
    const served = withOrigin("/vmap-unparsed", {})
    await playlistOf(served, "unparsed")
    await playlistOf(served, "unparsed")
    assert.strictEqual(hitsOn("/vmap-unparsed"), 1, "the second playlist decided nothing again")
    await until(() => ["inline", "tag"].every((name) => hitsOn(`/beacon/vmap-${name}-error/100`) > 0))
    assert.deepStrictEqual(
      ["inline", "tag"].map((name) => hitsOn(`/beacon/vmap-${name}-error/100`)),
      [1, 1],
      asked.map(({ path }) => path).join("\n")
    )
    await served.close()
  })

  it("stops following Wrappers at wrappersFollowed when each answers with four more", { timeout: 60_000 }, async () => {
    const served = withOrigin("/vmap-fan", { wrappersFollowed: 6 })
    const since = asked.length
    await playlistOf(served, "fan")
    assert.lengthOf(asked.slice(since).filter(({ path }) => /^\/fan\/[1-9]/.test(path)), 6)
  })

  it("writes each rung of a ladder that lists one rendition twice to its own file", { timeout: 120_000 }, async () => {
    const written: Array<string> = []
    const served = withOrigin("/vmap-params-twice", {
      ladder: [LADDER[0]!, LADDER[1]!, LADDER[1]!],
      targetOf: (path) => {
        written.push(path.split("/")[1]!)
        mkdirSync(dirname(join(media, path)), { recursive: true })
        return new FilePathTarget(join(media, path))
      }
    })
    await polled(async (attempt) => {
      await playlistOf(served, `twice-${attempt}`)
      return written.length >= 3 || undefined
    }, "the creative was never conformed")
    assert.sameMembers(written, ["0.mp4", "1.mp4", "2.mp4"])
    await served.close()
  })
})

/** A movie and `channel` as `live`, both deciding their ads by `scheduleOf`. */
const originFor = async (scheduleOf: VastBreaksOptions["scheduleOf"], channel: Channel) => {
  const events: Array<AdsEvent> = []
  const ads = vastBreaks({
    ...VAST_DEFAULTS,
    fetch: fetchOf,
    onEvent: (event) => events.push(event),
    scheduleOf,
    origin: "http://origin.test/",
    trackingOrigin: "http://origin.test/v1/tracking/",
    ladder: LADDER,
    segmentSeconds: 2,
    targetOf: (path) => {
      mkdirSync(dirname(join(media, path)), { recursive: true })
      return new FilePathTarget(join(media, path))
    },
    urlOf: (path) => pathToFileURL(join(media, path)).href
  })
  const served = serve({
    ...SERVE_DEFAULTS,
    fetch: fetchOf,
    progressiveSegmentSeconds: 2,
    decisionTimeoutSeconds: 30,
    streamOf: ads.streamOf(streamsOf({
      movie: { source: { files: content }, breaks: ads.breaks },
      live: { source: { live: channel.liveSourceOf("live"), manifests: { ...LIVE_MANIFESTS, lowLatency: false } }, breaks: ads.breaks }
    }))
  })
  return { ads, served, events }
}

/** A channel of its own whose one avail is the slate cut 6.08 s into its program `availIn`, the first opening four seconds ago. */
const channelAiring = (tag: string, availIn: number) => {
  const epoch = new Date(Date.now() - 4_000)
  return playoutOf({
    ...PLAYOUT_DEFAULTS,
    fetch: fetchOf,
    epoch,
    progressiveSegmentSeconds: 2,
    scheduleOf: () => Array.from({ length: 12 }, (_, at) => ({
      source: programOf(`${tag}-${at}`),
      start: at === 0 ? epoch : null,
      avails: at === availIn ? [{ at: 6.08, slate: programOf(`${tag}-slate`), signal: SPLICE_INSERT_SIGNAL }] : []
    }))
  })
}

/** A channel whose one avail airs about ten seconds from now. */
const channelOf = (tag: string) => channelAiring(tag, 1)

type Channel = ReturnType<typeof channelOf>

const untilAired = async (channel: Channel) => {
  const [avail] = channel.availsOf("live")
  await sleep(Math.max(0, (avail!.at + avail!.duration + 1) * 1000 - Date.now()))
}

const sessionPlaylistOf = async (served: Origin, path: string, session: string) =>
  await (await served.fetch(new Request(`http://origin.test/${path}?sessionId=${session}`, { headers: { "user-agent": session } }))).text()

/** Whether each ad `text` lists starts on its own first segment, `1.m4s`: none is cut at its front. */
const adsWhole = (text: string) => {
  const ads = uris(text).filter((uri) => uri.includes(AD_STREAM)).map((uri) => new URL(uri).pathname)
  return ads.every((path, at) => {
    const ad = path.slice(0, path.lastIndexOf("/") + 1)
    return ads.findIndex((each) => each.startsWith(ad)) !== at || path === `${ad}1.m4s`
  })
}

/** The first of new sessions `prefix-0`, `prefix-1`… whose playlist at `path` lists `slots` ad segments, each ad whole, once every creative of its break is conformed. */
const playedBy = (served: Origin, path: string, prefix: string, slots: number) =>
  polled(async (attempt) => {
    const session = `${prefix}-${attempt}`
    const text = await sessionPlaylistOf(served, path, session)
    return uris(text).filter((uri) => uri.includes(AD_STREAM)).length === slots && adsWhole(text) ? { session, text } : undefined
  }, `no session of ${prefix} ever played ${slots} ad segments`)

const settles = ({ type }: AdsEvent) => type === "FILLED_AVAIL" || type === "WARNING_NO_ADVERTISEMENTS"

/**
 * The events of `vast`'s creatives conformed under `schedule` before the channel under test starts, so its avail cannot
 * air first however slow the conform: through a channel of their own whose avail airs a minute and a half on, which
 * settles filled only once every creative it names, the slate too, is conformed.
 */
const conformedAhead = async (vast: string, schedule: Partial<AvailSchedule>) => {
  const tag = `${vast.slice(1)}-ahead`
  const channel = channelAiring(tag, 11)
  const { events, served } = await originFor(liveScheduleOf(channel, vast, {}, schedule), channel)
  await polled(async (attempt) => {
    await sessionPlaylistOf(served, LIVE, `${tag}-${attempt}`)
    return events.some(settles) || undefined
  }, `${vast}'s creatives never conformed`)
  assert.strictEqual(events.find(settles)!.type, "FILLED_AVAIL", "the avail ahead settled with its creatives conformed")
  await served.close()
  return events
}

/**
 * New sessions `prefix-0`, `prefix-1`… until the live avail settles, filled or not, and then one more session's playlist;
 * an avail settled before its creative conformed (`conformed` the events before the decider) would leave it unfilled
 * whatever the rule under test says.
 */
const settledOf = async ({ events, served }: Awaited<ReturnType<typeof originFor>>, prefix: string, conformed: ReadonlyArray<AdsEvent>) => {
  await polled(async (attempt) => {
    await sessionPlaylistOf(served, LIVE, `${prefix}-${attempt}`)
    return events.some(settles) || undefined
  }, `no avail of ${prefix} ever settled`)
  const settled = events.findIndex(settles)
  assert.isTrue([...conformed, ...events.slice(0, settled)].some(({ type }) => type === "CREATIVE_CONFORMED"), "the avail settled before its creative conformed")
  return { type: events[settled]!.type, text: await sessionPlaylistOf(served, LIVE, `${prefix}-settled`) }
}

const unfilled = async (decider: Awaited<ReturnType<typeof originFor>>, prefix: string, conformed: ReadonlyArray<AdsEvent>) => {
  const { text, type } = await settledOf(decider, prefix, conformed)
  return type === "WARNING_NO_ADVERTISEMENTS" && !text.includes(AD_STREAM)
}

const liveAvailsOf = (channel: Channel, vast: string, variables: Readonly<Record<string, string>>) =>
  channel.availsOf("live").map(({ at, duration }) => ({ at, duration, vast: `${adsAt}${vast}`, variables }))

/** The channel's avails as it airs them, each asking `vast` and stating `variables`, decided under `schedule`. */
const liveScheduleOf = (channel: Channel, vast: string, variables: Readonly<Record<string, string>>, schedule: Partial<AvailSchedule>): VastBreaksOptions["scheduleOf"] =>
({ name, session }) =>
  name !== "live" || session === null ? null : { avails: liveAvailsOf(channel, vast, variables), delivery: "spliced", ...AVAIL_SCHEDULE_DEFAULTS, ...schedule }

const LIVE = "live/v0/index.m3u8"

const trackingFor = async (ads: VastBreaks, session: string) => {
  const response = await ads.tracking(new Request(`http://origin.test/v1/tracking/${session}`))
  assert.strictEqual(response.status, 200)
  /** SAFETY: `tracking` answers with `trackingOf`'s document as JSON. */
  return (await response.json()) as ReturnType<typeof trackingOf>
}

describe("a live avail's personalization threshold", () => {
  it("plays the content of an avail whose ads fall more than personalizationThreshold short of it, and the ads of one within it", { timeout: 120_000 }, async () => {
    const conformed = await conformedAhead("/vast-threshold", {})
    const channel = channelOf("threshold")
    const lenient = await originFor(liveScheduleOf(channel, "/vast-threshold", {}, { personalizationThreshold: 5 }), channel)
    const strict = await originFor(liveScheduleOf(channel, "/vast-threshold", {}, { personalizationThreshold: 3 }), channel)
    await sessionPlaylistOf(strict.served, LIVE, "strict-early")
    await playedBy(lenient.served, LIVE, "lenient", 1)
    assert.isTrue(await unfilled(strict, "strict", conformed), "the same ad, 4 s short of its avail, is not personalized under a 3 s threshold")
    await Promise.all([lenient.served.close(), strict.served.close()])
  })
})

describe("an avail's VAST that does not parse", () => {
  it("asks again for the same session rather than keeping no ads", { timeout: 60_000 }, async () => {
    const channel = channelOf("garbled")
    const { served } = await originFor(liveScheduleOf(channel, "/vast-garbled", {}, {}), channel)
    await sessionPlaylistOf(served, LIVE, "garbled")
    await until(() => hitsOn("/vast-garbled") >= 1)
    await polled(async () => {
      await sessionPlaylistOf(served, LIVE, "garbled")
      return hitsOn("/vast-garbled") >= 2 || undefined
    }, "the unparsed VAST was never asked for again")
    await sessionPlaylistOf(served, LIVE, "garbled")
    assert.strictEqual(hitsOn("/vast-garbled"), 2, "and not once more after it parsed")
    await served.close()
  })
})

describe("live avail suppression", () => {
  it("BEHIND_LIVE_EDGE leaves an avail before the session's join unfilled, and fills one within its value behind it", { timeout: 120_000 }, async () => {
    const channel = channelOf("suppressed")
    const within = await originFor(liveScheduleOf(channel, "/vast-short", {}, { suppression: { mode: "BEHIND_LIVE_EDGE", value: 120 } }), channel)
    await sessionPlaylistOf(within.served, LIVE, "behind-early")
    await untilAired(channel)
    await playedBy(within.served, LIVE, "behind-within", 3)
    const suppressed = await originFor(liveScheduleOf(channel, "/vast-short", {}, { suppression: { mode: "BEHIND_LIVE_EDGE", value: 0 } }), channel)
    assert.notInclude(await sessionPlaylistOf(suppressed.served, LIVE, "behind-edge"), AD_STREAM)
    assert.notInclude(suppressed.events.map(({ type }) => type), "MAKING_ADS_REQUEST", "the avail aired before the session joined, so it is never asked for")
    await Promise.all([within.served.close(), suppressed.served.close()])
  })
})

/** The segment a pre-roll replaces first: `PRE_ROLL_SEGMENTS` behind the edge, or the first a shorter window lists. */
const preRollMsnOf = (listed: ReadonlyArray<Listed>) => Math.max(listed[0]!.msn, listed.at(-1)!.msn - PRE_ROLL_SEGMENTS + 1)

describe("a live pre-roll", () => {
  it("replaces the content PRE_ROLL_SEGMENTS behind the edge a session joins at with the ads that fit maxDuration", { timeout: 120_000 }, async () => {
    const channel = channelOf("pre-roll")
    const { ads: decided, served } = await originFor(liveScheduleOf(channel, "/vast-short", {}, { avails: [], preRoll: { vast: `${adsAt}/vast-tiny`, maxDuration: 4 } }), channel)
    const { text } = await playedBy(served, LIVE, "pre-roll", 1)
    const listed = listedIn(text)
    const ads = listed.filter(({ uri }) => uri.includes(AD_STREAM))
    assert.lengthOf(ads, 1, text)
    assert.strictEqual(ads[0]!.msn, preRollMsnOf(listed), text)
    await Promise.all([decided.close(), served.close()])
  })

  it("starts on the segment PRE_ROLL_SEGMENTS behind the edge at every edge, however long the segments behind it", { timeout: 120_000 }, async () => {
    const channel = channelOf("pre-roll-edges")
    const { ads: decided, served } = await originFor(liveScheduleOf(channel, "/vast-short", {}, { avails: [], preRoll: { vast: `${adsAt}/vast-tiny`, maxDuration: 4 } }), channel)
    await playedBy(served, LIVE, "pre-roll-edges-warm", 1)
    const edges = new Map<number, string>()
    await polled(async (attempt) => {
      const text = await sessionPlaylistOf(served, LIVE, `pre-roll-edges-${attempt}`)
      edges.set(listedIn(text).at(-1)!.msn, text)
      return edges.size >= 3 || undefined
    }, "the channel never published three edges")
    for (const text of edges.values()) {
      const listed = listedIn(text)
      const ads = listed.filter(({ uri }) => uri.includes(AD_STREAM))
      assert.lengthOf(ads, 1, text)
      assert.strictEqual(ads[0]!.msn, preRollMsnOf(listed), text)
    }
    await Promise.all([decided.close(), served.close()])
  })

  it("never holds the first session's playlist on a creative still conforming: it plays the content, reports 407, and a later session plays the ad", { timeout: 120_000 }, async () => {
    const channel = channelOf("pre-roll-fresh")
    const { ads: decided, events, served } = await originFor(liveScheduleOf(channel, "/vast-short", {}, { avails: [], preRoll: { vast: `${adsAt}/vast-fresh`, maxDuration: 4 } }), channel)
    const first = await sessionPlaylistOf(served, LIVE, "pre-roll-fresh-first")
    assert.notInclude(events.map(({ type }) => type), "CREATIVE_CONFORMED", "the playlist waited for the creative to conform")
    assert.notInclude(first, AD_STREAM, first)
    await until(() => asked.some(({ path }) => path === "/beacon/fresh-error/407"))
    const { text } = await playedBy(served, LIVE, "pre-roll-fresh", 1)
    assert.include(text, AD_STREAM)
    await Promise.all([decided.close(), served.close()])
  })
})

describe("a live avail delivered as an interstitial list", () => {
  it("resumes the content the avail's seconds on, bounded by them, so the player stays at the live edge however long its ads", { timeout: 120_000 }, async () => {
    const channel = channelOf("listed")
    const { served } = await originFor(liveScheduleOf(channel, "/vast-tiny", {}, { delivery: "interstitial-list", personalizationThreshold: 5 }), channel)
    const tag = await polled(async (attempt) =>
      (await sessionPlaylistOf(served, LIVE, `listed-${attempt}`)).split("\n").find((line) => line.includes('CLASS="com.apple.hls.interstitial"')), "the avail was never announced")
    const [avail] = channel.availsOf("live")
    assert.include(tag, `X-RESUME-OFFSET=${avail!.duration}`, "the content the avail replaced is skipped, not paused under the ads")
    assert.include(tag, `X-PLAYOUT-LIMIT=${avail!.duration}`)
    await served.close()
  })
})

describe("a live avail's slate", () => {
  const slate = () => pathToFileURL(join(media, "short.mp4")).href
  const creativeKeyOf = (uri: string) => uri.slice(uri.indexOf(AD_STREAM)).split(".")[0]

  it("fills the seconds a 2 s ad leaves of a 6 s avail with the slate, slot for slot in HLS and as ad Periods of the MPD, tracking only the ad", { timeout: 120_000 }, async () => {
    const conformed = await conformedAhead("/vast-slated", { slate: slate() })
    const channel = channelOf("slated")
    const { ads, served } = await originFor(liveScheduleOf(channel, "/vast-slated", {}, { slate: slate() }), channel)
    const strict = await originFor(liveScheduleOf(channel, "/vast-slated", {}, { slate: slate(), personalizationThreshold: 3 }), channel)
    await sessionPlaylistOf(strict.served, LIVE, "slated-strict-early")
    const { session } = await playedBy(served, LIVE, "slated", 3)
    const [avail] = channel.availsOf("live")
    const listed = await polled(async () => {
      const each = listedIn(await sessionPlaylistOf(served, LIVE, session))
      const last = each.findLast(({ uri }) => uri.includes(AD_STREAM))
      return last !== undefined && each.some(({ msn }) => msn === last.msn + 1) ? each : undefined
    }, "the content after the avail was never listed")
    const plain = listedIn(await (await served.fetch(new Request(`http://origin.test/${LIVE}`))).text())
    const content = plain.filter(({ pdt }) => pdt !== null && pdt >= avail!.at - 0.05 && pdt < avail!.at + avail!.duration - 0.05)
    const slots = listed.filter(({ uri }) => uri.includes(AD_STREAM))
    assert.deepStrictEqual(slots.map(({ msn }) => msn), content.map(({ msn }) => msn), "the ad and the slate replace exactly the avail's segments")
    slots.forEach((slot, at) => assert.closeTo(slot.extinf, content[at]!.extinf, AUDIO_FRAME, `slot ${at}`))
    const keys = slots.map(({ uri }) => creativeKeyOf(uri))
    assert.deepStrictEqual(keys.map((key) => key === keys[0]), [true, false, false], "one ad segment, then two of the slate")
    assert.notInclude(listed.find(({ msn }) => msn === slots.at(-1)!.msn + 1)!.uri, AD_STREAM, "the content resumes where the avail ends")
    const mpd = await sessionPlaylistOf(served, "live/manifest.mpd", session)
    const adPeriods = periodsIn(mpd).filter(({ media }) => (media.v0 ?? []).some((url) => url.includes(AD_STREAM)))
    assert.deepStrictEqual(adPeriods.flatMap(({ media }) => media.v0!.map(creativeKeyOf)), keys, "the MPD plays the same ad and slate segments")
    assert.closeTo(adPeriods.at(-1)!.start - adPeriods[0]!.start, 2, 1e-3, "the slate Period starts where the ad ends")
    const { avails } = await trackingFor(ads, session)
    assert.lengthOf(avails, 1)
    assert.lengthOf(avails[0]!.ads, 1, "the slate is no ad of the avail")
    assert.isTrue(await unfilled(strict, "slated-strict", conformed), "an avail 4 s short of a 3 s threshold plays its content, not the slate")
    await Promise.all([served.close(), strict.served.close()])
  })

  it("fills the whole avail with the slate when the ad server answers no ad, and tracks nothing", { timeout: 120_000 }, async () => {
    const channel = channelOf("slated-empty")
    const { ads, served } = await originFor(liveScheduleOf(channel, "/vast-empty", {}, { slate: slate() }), channel)
    const { session, text } = await playedBy(served, LIVE, "slated-empty", 3)
    assert.strictEqual(new Set(uris(text).filter((uri) => uri.includes(AD_STREAM)).map(creativeKeyOf)).size, 1, "every slot is the slate")
    assert.deepStrictEqual((await trackingFor(ads, session)).avails, [])
    await served.close()
  })
})

describe("bumpers, client-side reporting and the tracking API", () => {
  it("plays the start and end bumper around a break's ads, leaves its beacons to the player and reports them at /v1/tracking/<session>", { timeout: 120_000 }, async () => {
    const bumper = pathToFileURL(join(media, "tiny.mp4")).href
    const { ads, served } = await originFor(({ session }) => ({
      vmap: `${adsAt}/vmap`,
      delivery: "spliced",
      ...SCHEDULE_DEFAULTS,
      reporting: session?.startsWith("server-bumped") === true ? "server" : "client",
      bumpers: { start: bumper, end: bumper }
    }), playout)
    const { session, text } = await playedBy(served, "movie/v0/index.m3u8", "bumped", 5)
    const slots = uris(text).filter((uri) => uri.includes(AD_STREAM))
    const creativeOf = (uri: string) => uri.slice(uri.indexOf(AD_STREAM)).split(".")[0]
    assert.lengthOf(slots, 5, text)
    assert.deepStrictEqual(slots.map(creativeOf).map((key) => key === creativeOf(slots[0]!)), [true, false, false, false, true], "one bumper segment, the spot's three, the bumper again")
    const before = asked.length
    for (const uri of slots) assert.strictEqual((await served.fetch(new Request(uri, { headers: { "user-agent": session } }))).status, 200)
    const control = await playedBy(served, "movie/v0/index.m3u8", "server-bumped", 5)
    for (const uri of uris(control.text).filter((each) => each.includes(AD_STREAM))) await served.fetch(new Request(uri, { headers: { "user-agent": control.session } }))
    await until(() => beaconsFor(control.session, before).includes("/beacon/complete"))
    assert.deepStrictEqual(beaconsFor(session, before), [], "a client-reporting session's beacons are the player's to send")
    const { avails } = await trackingFor(ads, session)
    assert.lengthOf(avails, 1)
    const [ad] = avails[0]!.ads
    assert.lengthOf(avails[0]!.ads, 1, "a bumper is no ad of the avail")
    assert.strictEqual(ad!.startTimeInSeconds, 4, "the VMAP's 2 s, on a segment boundary, after the 2 s bumper")
    assert.deepStrictEqual(ad!.trackingEvents.map(({ eventType }) => eventType), ["impression", "start", "firstQuartile", "midpoint", "thirdQuartile", "complete"])
    assert.deepStrictEqual(ad!.trackingEvents[0]!.beaconUrls, [`${adsAt}/beacon/impression`])
    assert.deepStrictEqual((await trackingFor(ads, "nobody")).avails, [])
    await served.close()
  })
})

describe("an overlay ad", () => {
  it("announces a VMAP nonlinear break's overlays as a date range the player renders, and lists them in the session's tracking", { timeout: 60_000 }, async () => {
    const { ads, served } = await originFor(() => ({ vmap: `${adsAt}/vmap-overlay`, delivery: "spliced", ...SCHEDULE_DEFAULTS }), playout)
    const text = await sessionPlaylistOf(served, "movie/v0/index.m3u8", "overlaid")
    const tag = text.split("\n").find((line) => line.includes(`CLASS="${OVERLAY_CLASS}"`))
    assert.isDefined(tag, text)
    assert.include(tag!, "DURATION=10")
    const document = JSON.parse(atob(/X-ASSET-LIST="data:application\/json;base64,([^"]*)"/.exec(tag!)![1]!))
    assert.deepStrictEqual(document.OVERLAYS[0].nonLinearAds.map(({ id }: { id: string }) => id), ["lower-third", "frame"])
    assert.strictEqual(document.OVERLAYS[0].nonLinearAds[0].staticResource, "https://example.com/overlay/banner.png")
    assert.notInclude(text, AD_STREAM, "an overlay splices nothing into the content")
    const { nonLinearAvails } = await trackingFor(ads, "overlaid")
    assert.strictEqual(nonLinearAvails[0]!.startTimeInSeconds, 2)
    assert.lengthOf(nonLinearAvails[0]!.nonLinearAdsList[0]!.nonLinearAds, 2)
    await served.close()
  })
})

describe("a finished stream's inserted break in the tracking", () => {
  it("starts where the splice lands, the first segment boundary at or after the VMAP's second, not the second itself", { timeout: 120_000 }, async () => {
    const { ads, served } = await originFor(() => ({ vmap: `${adsAt}/vmap-late`, delivery: "spliced", ...SCHEDULE_DEFAULTS }), playout)
    const { session, text } = await playedBy(served, "movie/v0/index.m3u8", "late", 3)
    const lines = text.split("\n")
    const before = lines.slice(0, lines.findIndex((line) => line.includes(AD_STREAM)))
    const landed = before.filter((line) => line.startsWith("#EXTINF:")).reduce((total, line) => total + Number(/^#EXTINF:([\d.]+)/.exec(line)![1]), 0)
    const { avails } = await trackingFor(ads, session)
    assert.strictEqual(landed, 4, text)
    assert.strictEqual(avails[0]!.startTimeInSeconds, landed, "the VMAP's 3 s lands on the segment starting at 4 s")
    await served.close()
  })
})

describe("an inserted break with an overlay", () => {
  it("names its overlay in the playlist as the tracking does, by the break's second and not the boundary it lands on", { timeout: 120_000 }, async () => {
    const { ads, served } = await originFor(() => ({ vmap: `${adsAt}/vmap-both`, delivery: "spliced", ...SCHEDULE_DEFAULTS }), playout)
    const { session, text } = await playedBy(served, "movie/v0/index.m3u8", "both", 1)
    const tag = text.split("\n").find((line) => line.includes(`CLASS="${OVERLAY_CLASS}"`))
    assert.isDefined(tag, text)
    const document = JSON.parse(atob(/X-ASSET-LIST="data:application\/json;base64,([^"]*)"/.exec(tag!)![1]!))
    const { avails, nonLinearAvails } = await trackingFor(ads, session)
    assert.strictEqual(avails[0]!.startTimeInSeconds, 4, "the VMAP's 3 s lands on the segment starting at 4 s")
    assert.strictEqual(nonLinearAvails[0]!.nonLinearAdsList[0]!.adId, document.OVERLAYS[0].adId)
    await served.close()
  })
})

describe("an ad whose VAST Duration is not its media's", () => {
  it("is tracked for the seconds its conformed segments play, not the seconds its VAST states", { timeout: 120_000 }, async () => {
    const { ads, served } = await originFor(() => ({ vmap: `${adsAt}/vmap-claim`, delivery: "spliced", ...SCHEDULE_DEFAULTS }), playout)
    const { session, text } = await playedBy(served, "movie/v0/index.m3u8", "claim", 1)
    const lines = text.split("\n")
    const slot = lines.findIndex((line) => line.includes(AD_STREAM))
    const spliced = Number(/^#EXTINF:([\d.]+)/.exec(lines.slice(0, slot).findLast((line) => line.startsWith("#EXTINF:"))!)![1])
    const { avails } = await trackingFor(ads, session)
    assert.deepStrictEqual([avails[0]!.durationInSeconds, avails[0]!.ads[0]!.durationInSeconds], [spliced, spliced], text)
    await served.close()
  })
})

describe("player params", () => {
  it("fill a tag's [player_params.<name>] and [session.id] from the master's query, carried into the media playlists", { timeout: 60_000 }, async () => {
    const { served } = await originFor(() => ({ vmap: `${adsAt}/vmap-params?genre=[player_params.genre]&sid=[session.id]`, delivery: "spliced", ...SCHEDULE_DEFAULTS }), playout)
    const master = await (await served.fetch(new Request("http://origin.test/movie/master.m3u8?sessionId=pp-1&playerParams.genre=drama%20%26%20news"))).text()
    const media = uris(master).find((uri) => uri.startsWith("v0/"))!
    assert.include(media, "playerParams.genre=drama%20%26%20news", master)
    await served.fetch(new Request(`http://origin.test/movie/${media}`))
    assert.include(asked.map(({ path }) => path), "/vmap-params?genre=drama%20%26%20news&sid=pp-1")
    await served.fetch(new Request("http://origin.test/movie/manifest.mpd?sessionId=pp-2&playerParams.genre=kids"))
    assert.include(asked.map(({ path }) => path), "/vmap-params?genre=kids&sid=pp-2")
    await served.close()
  })
})

describe("session variables", () => {
  it("fill a tag's [session.*] from the request that first named the session, and its ad request is made on the viewer's behalf", { timeout: 60_000 }, async () => {
    const tag = `${adsAt}/vmap-params?ip=[session.client_ip]&ua=[session.user_agent]&uuid=[session.uuid]&lang=[session.accept_language]&ref=[session.referer]`
    const { served } = await originFor(() => ({ vmap: tag, delivery: "spliced", ...SCHEDULE_DEFAULTS }), playout)
    const viewer = { "user-agent": "Viewer/1", "x-forwarded-for": "203.0.113.7, 10.0.0.1", "accept-language": "ar", referer: "https://site.test/" }
    await served.fetch(new Request("http://origin.test/movie/v0/index.m3u8?sessionId=sv-1", { headers: viewer }))
    await served.fetch(new Request("http://origin.test/movie/a0/index.m3u8?sessionId=sv-1", { headers: { ...viewer, "user-agent": "Viewer/2" } }))
    const path = "/vmap-params?ip=203.0.113.7&ua=Viewer%2F1&uuid=sv-1&lang=ar&ref=https%3A%2F%2Fsite.test%2F"
    const requested = asked.filter((each) => each.path === path)
    assert.lengthOf(requested, 1, asked.map((each) => each.path).join("\n"))
    assert.deepInclude(requested[0]!.headers, { "user-agent": "Viewer/1", "x-forwarded-for": "203.0.113.7", "x-device-user-agent": "Viewer/1", "x-device-ip": "203.0.113.7" })
    assert.isFalse(asked.some((each) => each.path.includes("Viewer%2F2")), "a later request of the session is the same viewer")
    await served.close()
  })
})

describe("a live avail delivered as an interstitial list under server reporting", () => {
  it("names the session in each asset, beacons as the player fetches its segments, and lists no tracking for the player", { timeout: 120_000 }, async () => {
    const channel = channelOf("sgai-server")
    const { served } = await originFor(liveScheduleOf(channel, "/vast-tiny", {}, { delivery: "interstitial-list" }), channel)
    const { session, tag } = await polled(async (attempt) => {
      const named = `sgai-server-${attempt}`
      const found = (await sessionPlaylistOf(served, LIVE, named)).split("\n").find((line) => line.includes("X-ASSET-LIST="))
      return found === undefined ? undefined : { session: named, tag: found }
    }, "the avail was never announced")
    const list = JSON.parse(new TextDecoder().decode(bytesOfBase64(/X-ASSET-LIST="data:application\/json;base64,([^"]+)"/.exec(tag)![1]!)!))
    const [asset] = list.ASSETS
    assert.include(asset.URI, `sessionId=${session}`)
    assert.deepStrictEqual(asset["X-AD-CREATIVE-SIGNALING"].payload[0].tracking, [], "the origin reports, so the player is given nothing to report")
    const since = asked.length
    const fetched = (url: string) => served.fetch(new Request(url, { headers: { "user-agent": session } }))
    const master = await (await fetched(asset.URI)).text()
    const base = asset.URI.slice(0, asset.URI.lastIndexOf("/") + 1)
    const media = await (await fetched(`${base}${uris(master).find((uri) => uri.startsWith("v0/"))!}`)).text()
    const segments = uris(media).filter((uri) => !uri.startsWith("#"))
    assert.isTrue(segments.every((uri) => uri.includes(`sessionId=${session}`)), media)
    for (const uri of segments) await (await fetched(`${base}v0/${uri}`)).arrayBuffer()
    await until(() => beaconsFor(session, since).includes("/beacon/complete"))
    assert.deepStrictEqual(beaconsFor(session, since), ["/beacon/impression", "/beacon/start", "/beacon/firstQuartile", "/beacon/midpoint", "/beacon/thirdQuartile", "/beacon/complete"])
    await served.close()
  })
})

describe("a schedule deciding delivery by the request's format", () => {
  it("announces a session's break as an interstitial in HLS and splices the same break into its MPD as an ad Period", { timeout: 120_000 }, async () => {
    await conformed()
    const deliveries = { hls: "interstitial-list", dash: "spliced" } as const
    const { served } = await originFor(({ format, name }) =>
      name === "movie" ? { vmap: `${adsAt}/vmap`, delivery: deliveries[format], ...SCHEDULE_DEFAULTS } : null, channelOf("format"))
    const hls = await sessionPlaylistOf(served, "movie/v0/index.m3u8", "format-viewer")
    assert.include(hls, "X-ASSET-LIST=", hls)
    assert.isFalse(uris(hls).some((uri) => uri.includes(AD_STREAM)), "HLS splices nothing")
    const mpd = await sessionPlaylistOf(served, "movie/manifest.mpd", "format-viewer")
    assert.deepStrictEqual(periodsIn(mpd).map(({ id }) => id), ["0", "2000-ad0", "0-2080"], mpd)
    await served.close()
  })
})

describe("SCTE-35 ad variables", () => {
  it("fill an avail's tag with the scte.* variables of the cue that marked it", { timeout: 60_000 }, async () => {
    const section = encodeCue({ command: "time_signal", id: 77, out: true, pts: null, duration: ticks(6), segmentation: { typeId: 0x34, upid: textUpidOf(UPID_TYPES.adId, "ABCD0001000H") } })
    const variables = scteVariablesOf(decodeCue(section)!)
    const channel = channelOf("scte-variables")
    const tag = "/vast-scte?upid=[scte.segmentation_upid]&type=[scte.segmentation_type_id]&event=[scte.event_id]&pod=[avail.index]"
    const { served } = await originFor(liveScheduleOf(channel, tag, variables, {}), channel)
    await sessionPlaylistOf(served, LIVE, "scte-variables")
    await until(() => asked.some(({ path }) => path === "/vast-scte?upid=ABCD0001000H&type=52&event=77&pod=1"))
    await served.close()
  })
})

describe("an overlay ad in an MPD", () => {
  it("carries a VMAP nonlinear break's overlay as an SCTE-35 Provider Overlay Placement Opportunity event, its id the tracking's availId", { timeout: 60_000 }, async () => {
    const { ads, served } = await originFor(() => ({ vmap: `${adsAt}/vmap-overlay`, delivery: "spliced", ...SCHEDULE_DEFAULTS }), playout)
    const mpd = await sessionPlaylistOf(served, "movie/manifest.mpd", "overlaid-dash")
    const stream = /<EventStream schemeIdUri="urn:scte:scte35:2013:bin"[^>]*>([\s\S]*?)<\/EventStream>/.exec(mpd)
    assert.isNotNull(stream, mpd)
    const event = /<Event ([^>]*)\/>/.exec(stream![1]!)!
    const attribute = (name: string) => Number(new RegExp(`${name}="(\\d+)"`).exec(event[1]!)?.[1])
    assert.strictEqual(attribute("presentationTime"), 2 * 90_000)
    assert.strictEqual(attribute("duration"), 10 * 90_000)
    const section = decodeCue(bytesOfBase64(/messageData="([^"]*)"/.exec(event[1]!)![1]!)!)!
    assert.deepStrictEqual([section.segmentations[0]?.typeId, section.out, section.duration, section.crcValid], [0x38, null, 10 * 90_000, true], "an overlay, which opens no linear avail")
    const { nonLinearAvails } = await trackingFor(ads, "overlaid-dash")
    assert.strictEqual(String(section.id), nonLinearAvails[0]!.availId)
    assert.notInclude(mpd, AD_STREAM, "an overlay splices nothing into the content")
    await served.close()
  })
})

describe("a live prefetch", () => {
  it("retrieves its ads within the retrieval window and plays them in the first matching avail of its consumption window, never asking that avail's own tag", { timeout: 120_000 }, async () => {
    const channel = channelOf("prefetch")
    const now = Date.now() / 1000
    const prefetchOf = (value: string) => ({
      retrieval: { start: now - 1, end: now + 600 },
      consumption: { start: 0, end: now + 600 },
      vast: `${adsAt}/vast-prefetch`,
      availMatching: [{ variable: "scte.event_id", value }]
    })
    const since = asked.length
    const matched = await originFor(liveScheduleOf(channel, "/vast-own", { "scte.event_id": "7" }, { prefetches: [prefetchOf("7")] }), channel)
    await playedBy(matched.served, LIVE, "prefetched", 3)
    const paths = asked.slice(since).map(({ path }) => path)
    assert.include(paths, "/vast-prefetch")
    assert.include(paths, "/media/prefetch.mp4")
    assert.notInclude(paths, "/vast-own", "a consumed avail asks no ad server of its own")
    const unmatched = await originFor(liveScheduleOf(channel, "/vast-own", { "scte.event_id": "8" }, { prefetches: [prefetchOf("7")] }), channel)
    await sessionPlaylistOf(unmatched.served, LIVE, "unmatched")
    assert.include(asked.slice(since).map(({ path }) => path), "/vast-own", "an avail matching no prefetch is decided from its own tag")
    await Promise.all([matched.served.close(), unmatched.served.close()])
  })
})

describe("a prefetch under the schedule's ads request and conditioning", () => {
  it("is requested as the schedule's templated POST, and plays its preconditioned creative as it is", { timeout: 120_000 }, async () => {
    const channel = channelOf("prefetch-post")
    const now = Date.now() / 1000
    const since = asked.length
    const prefetches = [{
      retrieval: { start: now - 1, end: now + 600 },
      consumption: { start: 0, end: now + 600 },
      vast: `${adsAt}/vast-streaming-prefetch`,
      availMatching: [{ variable: "scte.event_id", value: "7" }]
    }]
    const { served } = await originFor(liveScheduleOf(channel, "/vast-own", { "scte.event_id": "7" }, {
      prefetches,
      conditioning: "none",
      adsRequest: { method: "POST", headers: { "Content-Type": "text/plain" }, body: "prefetch[{{session.id}}]", compression: "none" }
    }), channel)
    const { text } = await playedBy(served, LIVE, "prefetch-post", 3)
    const [retrieval] = asked.slice(since).filter(({ path }) => path === "/vast-streaming-prefetch")
    assert.isDefined(retrieval)
    assert.strictEqual(retrieval!.method, "POST")
    assert.strictEqual(retrieval!.headers["content-type"], "text/plain")
    assert.strictEqual(retrieval!.body.toString(), "prefetch[]", "a retrieval is made for no viewer, its session variables empty")
    const ad = uris(text).find((uri) => uri.includes(AD_STREAM))!
    const original = await creatives.fetch(new Request(`http://origin.test/creative/${new URL(ad).pathname.split("/").slice(2).join("/")}`))
    assert.isTrue(Buffer.from(await (await served.fetch(new Request(ad))).arrayBuffer()).equals(Buffer.from(await original.arrayBuffer())), "the prefetched creative's own segment, unconformed")
    await served.close()
  })
})

describe("the ad decision request", () => {
  it("is a gzipped POST with the schedule's templated headers and JSON body, its [avail.random] drawn once for the avail", { timeout: 60_000 }, async () => {
    const channel = channelOf("posted")
    const { served } = await originFor(liveScheduleOf(channel, "/vast-post?r=[avail.random]", {}, {
      adsRequest: {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept-Language": "{{session.accept_language}}" },
        body: `{"id":"{{session.uuid}}","ua":"{{session.user_agent}}","random":"{{avail.random}}"}`,
        compression: "gzip"
      }
    }), channel)
    const playlist = async (session: string) =>
      await (await served.fetch(new Request(`http://origin.test/${LIVE}?sessionId=${session}`, { headers: { "user-agent": `Agent "${session}"`, "accept-language": "ar-SA" } }))).text()
    const posts = () => asked.filter(({ path }) => path.startsWith("/vast-post"))
    await playlist("posted-a")
    await until(() => posts().length >= 1)
    await playlist("posted-a")
    await playlist("posted-a")
    const [post] = posts()
    assert.lengthOf(posts(), 1, "the same avail of the same session is asked of the ad server once")
    assert.strictEqual(post!.method, "POST")
    assert.strictEqual(post!.headers["content-encoding"], "gzip")
    assert.strictEqual(post!.headers["accept-language"], "ar-SA")
    /** SAFETY: the body the schedule states is this JSON document. */
    const sent = JSON.parse(gunzipSync(post!.body).toString()) as { readonly id: string; readonly ua: string; readonly random: string }
    assert.deepStrictEqual([sent.id, sent.ua], ["posted-a", `Agent "posted-a"`], "the user agent JSON-escaped into the body")
    const random = new URL(post!.path, adsAt).searchParams.get("r")!
    assert.match(random, /^\d+$/)
    assert.isAtMost(Number(random), 10_000_000_000)
    assert.strictEqual(sent.random, random, "the tag and the body draw the same number")
    await playlist("posted-b")
    await until(() => posts().length >= 2)
    assert.notStrictEqual(new URL(posts()[1]!.path, adsAt).searchParams.get("r"), random, "another session's avail draws its own")
    await served.close()
  })
})

describe("a VMAP request", () => {
  it("draws [avail.random] once per session, and asks its breaks' ad tags at once", { timeout: 60_000 }, async () => {
    const since = asked.length
    const { served } = await originFor(({ name }) => (name === "movie" ? { vmap: `${adsAt}/vmap-slow?r=[avail.random]`, delivery: "spliced", ...SCHEDULE_DEFAULTS } : null), channelOf("vmap-slow"))
    await sessionPlaylistOf(served, "movie/v0/index.m3u8", "vmap-slow-a")
    await sessionPlaylistOf(served, "movie/v0/index.m3u8", "vmap-slow-b")
    const vmaps = asked.slice(since).filter(({ path }) => path.startsWith("/vmap-slow")).map(({ path }) => new URL(path, adsAt).searchParams.get("r")!)
    assert.lengthOf(vmaps, 2)
    for (const random of vmaps) assert.match(random, /^\d+$/)
    assert.notStrictEqual(vmaps[0], vmaps[1], "each session's VMAP draws its own")
    const tags = asked.slice(since).filter(({ path }) => path.startsWith("/vast-slow/")).slice(0, 3).map(({ ms }) => ms)
    assert.lengthOf(tags, 3)
    assert.isBelow(Math.max(...tags) - Math.min(...tags), 300, "the three tags are asked before the first, 400 ms slow, answers")
    await served.close()
  })
})

describe("an ad buffet", () => {
  it("plays a stand-alone ad in the place of a pod ad that fails to conform, as MediaTailor's FOLLOW_AD_SEQUENCE", { timeout: 120_000 }, async () => {
    const channel = channelOf("buffet")
    const { ads, served } = await originFor(({ name }) => (name === "movie" ? { vmap: `${adsAt}/vmap-buffet`, delivery: "spliced", ...SCHEDULE_DEFAULTS } : null), channel)
    const { session } = await playedBy(served, "movie/v0/index.m3u8", "buffet", 1)
    assert.include(asked.map(({ path }) => path), "/media/missing.mp4", "the pod's own ad was tried")
    const { avails } = await trackingFor(ads, session)
    assert.deepStrictEqual(avails.flatMap(({ ads }) => ads.map(({ vastAdId }) => vastAdId)), ["buffet"])
    await served.close()
  })
})

describe("a preconditioned creative", () => {
  it("plays its HLS streaming file as it is under conditioning none, on the first request, conforming nothing", { timeout: 60_000 }, async () => {
    const channel = channelOf("preconditioned")
    const since = asked.length
    const { served } = await originFor(({ name }) => (name === "movie" ? { vmap: `${adsAt}/vmap-streaming`, delivery: "spliced", ...SCHEDULE_DEFAULTS, conditioning: "none" } : null), channel)
    const playlist = await sessionPlaylistOf(served, "movie/v0/index.m3u8", "preconditioned")
    const ad = uris(playlist).filter((uri) => uri.includes(AD_STREAM))
    assert.isNotEmpty(ad, playlist)
    const segment = await served.fetch(new Request(ad[0]!))
    assert.strictEqual(segment.status, 200)
    const bytes = new Uint8Array(await segment.arrayBuffer())
    const original = await creatives.fetch(new Request(`http://origin.test/creative/${new URL(ad[0]!).pathname.split("/").slice(2).join("/")}`))
    assert.isTrue(Buffer.from(bytes).equals(Buffer.from(await original.arrayBuffer())), "the creative's own segment, byte for byte")
    assert.notInclude(asked.slice(since).map(({ path }) => path).join(" "), "/media/", "no media file is fetched to conform")
    await served.close()
  })

  it("plays a DASH-only streaming file as it is, spliced into HLS and as the MPD's ad Period", { timeout: 60_000 }, async () => {
    const channel = channelOf("preconditioned-dash")
    const since = asked.length
    const { served } = await originFor(({ name }) => (name === "movie" ? { vmap: `${adsAt}/vmap-streaming-dash`, delivery: "spliced", ...SCHEDULE_DEFAULTS, conditioning: "none" } : null), channel)
    const playlist = await sessionPlaylistOf(served, "movie/v0/index.m3u8", "preconditioned-dash")
    const ad = uris(playlist).filter((uri) => uri.includes(AD_STREAM))
    assert.isNotEmpty(ad, playlist)
    const bytes = new Uint8Array(await (await served.fetch(new Request(ad[0]!))).arrayBuffer())
    const original = await creatives.fetch(new Request(`http://origin.test/creative/${new URL(ad[0]!).pathname.split("/").slice(2).join("/")}`))
    assert.isTrue(Buffer.from(bytes).equals(Buffer.from(await original.arrayBuffer())), "the creative's own segment, byte for byte")
    const mpd = await sessionPlaylistOf(served, "movie/manifest.mpd", "preconditioned-dash")
    assert.match(mpd, /<Period id="[^"]*-ad0"/)
    assert.include(mpd, AD_STREAM)
    assert.notInclude(asked.slice(since).map(({ path }) => path).join(" "), "/media/", "no media file is fetched to conform")
    await served.close()
  })

  it("plays nothing in its place under conditioning none when the ad has no HLS streaming file, and reports 403", { timeout: 60_000 }, async () => {
    const channel = channelOf("unconditioned")
    const { served } = await originFor(({ name }) => (name === "movie" ? { vmap: `${adsAt}/vmap-claim`, delivery: "spliced", ...SCHEDULE_DEFAULTS, conditioning: "none" } : null), channel)
    assert.notInclude(await sessionPlaylistOf(served, "movie/v0/index.m3u8", "unconditioned"), AD_STREAM)
    await until(() => asked.some(({ path }) => path === "/beacon/error/403"))
    await served.close()
  })
})

describe("a live avail that returns early", () => {
  it("is cut where its cue-in now falls, for the session it settled for, without asking the ad server again", { timeout: 120_000 }, async () => {
    const channel = channelOf("early")
    let returned = false
    const { ads, served } = await originFor(({ name, session }) => {
      if (name !== "live" || session === null) return null
      const avails = channel.availsOf("live").map(({ at, duration }) => ({ at, duration: returned ? 1 : duration, vast: `${adsAt}/vast-early`, variables: {} }))
      return { avails, delivery: "spliced", ...AVAIL_SCHEDULE_DEFAULTS }
    }, channel)
    const { session } = await playedBy(served, LIVE, "early", 1)
    const before = hitsOn("/vast-early")
    returned = true
    const after = await sessionPlaylistOf(served, LIVE, session)
    assert.notInclude(after, AD_STREAM, "the 2 s ad no longer fits the 1 s the avail lasts")
    assert.strictEqual(hitsOn("/vast-early"), before, "the decision the session settled is the one cut short")
    assert.deepStrictEqual((await trackingFor(ads, session)).avails, [])
    await served.close()
  })
})

const sessionOf = async (ads: VastBreaks, stream: string, body: Json) => {
  const answered = await ads.sessionInit(new Request(`http://ads.test/v1/session/${stream}/master.m3u8`, { method: "POST", body: JSON.stringify(body) }))
  assert.strictEqual(answered.status, 200)
  /** SAFETY: `sessionInit` answers its URLs as JSON. */
  return new URL(((await answered.json()) as { readonly manifestUrl: string }).manifestUrl).searchParams.get("sessionId")!
}

describe("a session's own avail suppression", () => {
  it("overrides the schedule's from its initialization's body or its master's aws.availSuppression* query", { timeout: 120_000 }, async () => {
    const channel = channelOf("session-suppressed")
    const { ads, served } = await originFor(liveScheduleOf(channel, "/vast-short", {}, {}), channel)
    await sessionPlaylistOf(served, LIVE, "session-early")
    await untilAired(channel)
    await playedBy(served, LIVE, "session-unsuppressed", 3)
    const posted = await sessionOf(ads, "live", { availSuppression: { mode: "BEHIND_LIVE_EDGE", value: "00:00:00" } })
    assert.notInclude(await sessionPlaylistOf(served, LIVE, posted), AD_STREAM, "the avail aired before the posted session joined")
    const implicit = ads.implicitSessions(served.fetch)
    const master = await (await implicit(new Request("http://origin.test/live/master.m3u8?aws.availSuppressionMode=BEHIND_LIVE_EDGE&aws.availSuppressionValue=00%3A00%3A00"))).text()
    assert.notInclude(await sessionPlaylistOf(served, LIVE, /sessionId=([0-9a-f]+)/.exec(master)![1]!), AD_STREAM, "nor before the queried one did")
    assert.strictEqual((await implicit(new Request("http://origin.test/live/master.m3u8?aws.availSuppressionMode=SOMETIMES&aws.availSuppressionValue=00:00:00"))).status, 400)
    const refused = await ads.sessionInit(new Request("http://ads.test/v1/session/live/master.m3u8", { method: "POST", body: `{"availSuppression":{"mode":"AFTER_LIVE_EDGE","value":"30"}}` }))
    assert.strictEqual(refused.status, 400)
    await served.close()
  })
})

describe("a session's overlay avails", () => {
  it("admits no overlay when its initialization states overlayAvails.enabled false", { timeout: 60_000 }, async () => {
    const { ads, served } = await originFor(() => ({ vmap: `${adsAt}/vmap-overlay`, delivery: "spliced", ...SCHEDULE_DEFAULTS }), playout)
    const session = await sessionOf(ads, "movie", { overlayAvails: { enabled: "false" } })
    assert.notInclude(await sessionPlaylistOf(served, "movie/v0/index.m3u8", session), OVERLAY_CLASS)
    assert.deepStrictEqual((await trackingFor(ads, session)).nonLinearAvails, [])
    assert.include(await sessionPlaylistOf(served, "movie/v0/index.m3u8", "overlays-default"), OVERLAY_CLASS, "a session stating none keeps the schedule's")
    await served.close()
  })
})

describe("insertion mode PLAYER_SELECT", () => {
  it("lets a session's initialization choose guided or stitched insertion, which STITCHED_ONLY ignores", { timeout: 120_000 }, async () => {
    await conformed()
    const scheduled = (insertionMode: "STITCHED_ONLY" | "PLAYER_SELECT") =>
      adsOf("/vmap", { assetListOrigin: "http://ads.test/list/", scheduleOf: () => ({ vmap: `${adsAt}/vmap`, delivery: "spliced", ...SCHEDULE_DEFAULTS, insertionMode }) }, SYSTEM_CLOCK)
    const selecting = scheduled("PLAYER_SELECT")
    const served = originOver(selecting)
    const guided = await playlistOf(served, await sessionOf(selecting, "movie", { insertionMode: "GUIDED" }))
    assert.match(guided, /X-ASSET-LIST="http:\/\/ads\.test\/list\//, guided)
    assert.notInclude(guided, AD_STREAM)
    assert.include(await playlistOf(served, await sessionOf(selecting, "movie", { insertionMode: "STITCHED" })), AD_STREAM)
    assert.include(await playlistOf(served, await sessionOf(selecting, "movie", {})), AD_STREAM, "a session choosing neither plays the schedule's delivery")
    const implicit = await (await selecting.implicitSessions(served.fetch)(new Request("http://origin.test/movie/master.m3u8?aws.insertionMode=GUIDED"))).text()
    assert.match(await playlistOf(served, /sessionId=([0-9a-f]+)/.exec(implicit)![1]!), /X-ASSET-LIST="http:\/\/ads\.test\/list\//)
    const fixed = scheduled("STITCHED_ONLY")
    const stitched = originOver(fixed)
    assert.include(await playlistOf(stitched, await sessionOf(fixed, "movie", { insertionMode: "GUIDED" })), AD_STREAM)
    assert.strictEqual((await selecting.sessionInit(new Request("http://ads.test/v1/session/movie/master.m3u8", { method: "POST", body: `{"insertionMode":"BOTH"}` }))).status, 400)
    await Promise.all([selecting.close(), fixed.close(), served.close(), stitched.close()])
  })
})

describe("the ADS interaction events", () => {
  it("hear each VMAP and VAST request and response, and the break filled", { timeout: 120_000 }, async () => {
    await conformed()
    const events: Array<AdsEvent> = []
    const ads = adsOf("/vmap", { onEvent: (event) => events.push(event) }, SYSTEM_CLOCK)
    const served = originOver(ads)
    assert.include(await playlistOf(served, "events"), AD_STREAM)
    const types = events.map(({ type }) => type)
    assert.includeMembers(types, ["MAKING_ADS_REQUEST", "VMAP_RESPONSE", "VAST_RESPONSE", "FILLED_AVAIL"])
    assert.deepInclude(events, { type: "MAKING_ADS_REQUEST", url: `${adsAt}/vmap`, document: "VMAP" })
    assert.isBelow(types.indexOf("VMAP_RESPONSE"), types.indexOf("FILLED_AVAIL"))
    await Promise.all([ads.close(), served.close()])
  })

  it("hear each Wrapper followed, the VAST error its chain reports and each error URI fired", { timeout: 60_000 }, async () => {
    const events: Array<AdsEvent> = []
    const ads = adsOf("/vmap-deep", { onEvent: (event) => events.push(event) }, SYSTEM_CLOCK)
    const served = originOver(ads)
    assert.notInclude(await playlistOf(served, "events-deep"), AD_STREAM)
    await polled(async () => events.filter(({ type }) => type === "BEACON_FIRED").length > VAST_DEFAULTS.wrapperDepth || undefined, "the error URIs were never fired")
    assert.lengthOf(events.filter(({ type }) => type === "VAST_REDIRECT"), VAST_DEFAULTS.wrapperDepth, "the VMAP asks the first Wrapper itself")
    assert.deepInclude(events.find(({ type }) => type === "VAST_ERROR"), { code: 302 })
    assert.deepInclude(events, { type: "WARNING_NO_ADVERTISEMENTS", at: 2, duration: 0 })
    await Promise.all([ads.close(), served.close()])
  })
})

describe("a VPAID ad", () => {
  it("plays the avail's slate for its seconds in the stream and is handed to the player whole in the tracking", { timeout: 120_000 }, async () => {
    const channel = channelOf("vpaid")
    const { ads, served } = await originFor(liveScheduleOf(channel, "/vast-vpaid", {}, { slate: pathToFileURL(join(media, "short.mp4")).href }), channel)
    const { session } = await playedBy(served, LIVE, "vpaid", 3)
    const { avails } = await trackingFor(ads, session)
    assert.lengthOf(avails[0]!.ads, 1)
    assert.strictEqual(avails[0]!.ads[0]!.mediaFiles.mediaFilesList[0]!.apiFramework, "VPAID")
    assert.strictEqual(avails[0]!.ads[0]!.durationInSeconds, 2)
    await served.close()
  })

  it("is dropped where no slate can stand in for it", { timeout: 60_000 }, async () => {
    const events: Array<AdsEvent> = []
    const ads = adsOf("/vmap-vpaid", { onEvent: (event) => events.push(event) }, SYSTEM_CLOCK)
    const served = originOver(ads)
    assert.notInclude(await playlistOf(served, "vpaid-unslated"), AD_STREAM)
    assert.deepInclude(events, { type: "WARNING_VPAID_AD_DROPPED", vastAdId: "spot" })
    await Promise.all([ads.close(), served.close()])
  })
})
