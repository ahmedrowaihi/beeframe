import { bytesOfHex, concat, hexOf } from "beeframe/base/Bytes"
import { execFileSync, spawn } from "node:child_process"
import { createRequire } from "node:module"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createDecipheriv } from "node:crypto"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { memoryStore } from "beeframe/store/Store"
import { isMpegTs } from "beeframe/ts"
import { ALL_FORMATS, BufferTarget, Conversion, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource, FilePathSource, FilePathTarget, Input, Mp4OutputFormat, MpegTsOutputFormat, Output, parseManifest, pipeManifest, Quality, ReadableStreamSource, rebaseManifest, serializeManifest } from "mediabunny"
import { AD_STREAM, VAST_DEFAULTS, vastBreaks } from "beeframe/ads/Decision"
import { AVAIL_SCHEDULE_DEFAULTS, SCHEDULE_DEFAULTS } from "beeframe/ads/Schedule"
import { PLAYOUT_DEFAULTS, playoutOf, type Program, SPLICE_INSERT_SIGNAL } from "beeframe/packager/Playout"
import { parseSrt } from "beeframe/encoder/Captions"
import { BURN_IN_STYLE, encode, PRIMARY_AUDIO, type Rendition } from "beeframe/encoder/Encode"
import { LIVE_DEFAULTS, NEVER, NO_AUDIO_NORMALISATION, BLACK, encodeLive, NO_DVB_SUBTITLES, NO_TELETEXT, NO_TEXT_TRACK, noActions, scheduled } from "beeframe/encoder/Live"
import { noInputErrors, noOutputErrors } from "beeframe/relay/Relay"
import { imageOf, pngOf, solid, writeVideo, LOSSLESS } from "beeframe/encoder/fixtures/Media"
import { pacedFeed } from "beeframe/encoder/fixtures/Paced"
import { writeSource } from "beeframe/encoder/Sources"
import { writeThumbnails } from "beeframe/encoder/Thumbnails"
import type { Page } from "playwright"
import { awake, stalledLine } from "./awake.ts"
import { check, HLS_BUNDLE, partsIn, SHAKA_BUNDLE, PLAYED, pooled, segmentsIn, summary, type Task, watched } from "./harness.ts"
import { exit, playerBrowser, tempDir, watchdog } from "./teardown.ts"
import { until } from "beeframe/gen/Testing"
import { fileFetch, fileUrl } from "./files.ts"
import { type Fetch, originAt, receiverAt, type Route, routed } from "./mounted.ts"
import { launched } from "./launched.ts"
import { publisherAt, SEGMENT_SECONDS, segmentBytes, VIDEO_INIT, VIDEO_TIMESCALE } from "./publisher.ts"
import { parsedOf } from "beeframe/breaks/Hls"
import { insertedMediaPlaylist } from "beeframe/breaks/HlsSplice"
import { clearKeysOf, staticProtection, uuidOf } from "beeframe/packager/drm/Domain"
import { type Ingest, INGEST_DEFAULTS, ownChannel, type PublisherRule } from "beeframe/ingest/Ingest"
import { receiverOf } from "beeframe/ingest/Receiver"
import { FAILOVER_SEGMENTS } from "beeframe/ingest/Window"
import { harvest, HARVEST_MAX_SECONDS } from "beeframe/packager/Harvest"
import { serve as originOf, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { SETTINGS_PARAM } from "beeframe/packager/serve/Request"
import { DECISION_SECONDS, type PlannedBreak } from "beeframe/packager/Breaks"
import type { Steering } from "beeframe/packager/Steering"
import { LIVE_MANIFESTS, type Stream, type StreamRule } from "beeframe/packager/Stream"

/** Three segments of window, so the fourth push is the first eviction. */
const WINDOW_SEGMENTS = 3
/** An hls.js low-latency segment is this many chunks of `SEGMENT_SECONDS`, the longest these cases push. */
const HLS_CHUNKS_PER_SEGMENT = 4
/**
 * The ingest window is seconds, while these cases deliberately push three segment lengths: two
 * seconds plain, four chunked for LL-DASH, eight chunked for LL-HLS. A count of segments would have
 * meant the same window for all three; seconds cannot, so this is sized to two of the longest plus a
 * second of slack — wide enough that LL-HLS holds more than one segment, and narrow enough that every
 * cadence here still evicts while a player is watching, which is what the live cases assert.
 */
const WINDOW_SECONDS = 2 * HLS_CHUNKS_PER_SEGMENT * SEGMENT_SECONDS + 1

/** Every stream is served under this one prefix, finished and live alike. */
const MOUNT = "/v/"


/** shaka's production bundle is enough here: this proves decoding, not CMCD reporting. */

/** The HLS player that does request parts: shaka never fetches an `EXT-X-PART` range against this origin. */

/** dash.js's UMD build, the one its package exports under `require`. */
const DASHJS_BUNDLE = createRequire(import.meta.url).resolve("dashjs")

const fixture = (name: string) => join(import.meta.dirname, "../../src/stream/packager/fixtures", name)

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!

/** cbcs, which one encrypted copy serves every system; ClearKey is the one a headless browser can decrypt. */
const forDash = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })

/**
 * shaka's HLS parser maps only `identity`, FairPlay, Widevine and PlayReady key formats, so a playlist
 * that signals nothing but the W3C common system fails to parse (4026). A real deployment signals the
 * systems its players use, and `drm.clearKeys` then decrypts with the key we hold.
 */
const forHls = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey", "widevine"] })

/**
 * What a Widevine deployment signals, with ClearKey standing in for the CDM: cenc, a Widevine pssh in
 * the MPD and a licence URL in the PlayReady header. A real CDM needs a headed browser, so this proves
 * the signalling and the per-segment cenc IV, not a Widevine licence exchange.
 */
const forWidevine = staticProtection({
  scheme: "cenc",
  kid,
  key,
  systems: ["clearkey", "widevine", "playready"],
  laUrl: "https://licence.invalid/playready"
})

/** SAMPLE-AES with no FairPlay: the key is fetched from the `keyUri` the playlist names, as hls.js does itself. */
const forSampleAes = { ...forDash, sampleAes: true }

const audioKid = bytesOfHex("a0a1a2a3a4a5a6a7a8a9aaabacadaeaf")!
const audioKey = bytesOfHex("b0b1b2b3b4b5b6b7b8b9babbbcbdbebf")!

/** SPEKE v2's separate video and audio presets: the audio under a key of its own, signalled for both players. */
const forSplit = {
  ...forHls,
  audio: staticProtection({ scheme: "cbcs", kid: audioKid, key: audioKey, systems: ["clearkey", "widevine"] })
}

const clearKeys = { ...clearKeysOf(forDash), ...clearKeysOf(forSplit.audio) }

const renditions = [fileUrl(fixture("cmaf-video-sidx.mp4")), fileUrl(fixture("cmaf-audio-sidx.mp4"))]

/** 160x90 and 320x180 of the same content: a ladder a height filter can drop a rung of. */
const ladder = [fileUrl(fixture("cmaf-video-sidx.mp4")), fileUrl(fixture("cmaf-video-180-sidx.mp4")), fileUrl(fixture("cmaf-audio-sidx.mp4"))]

/** The fixtures' own packets rewritten by the fork as one non-fragmented MP4: an `mdat`, then a `moov`, and no `moof`. */
const progressiveDir = tempDir("beeframe-progressive-")
const PROGRESSIVE = join(progressiveDir, "stream.mp4")
{
  using video = new Input({ source: new FilePathSource(fixture("cmaf-video-sidx.mp4")), formats: ALL_FORMATS })
  using audio = new Input({ source: new FilePathSource(fixture("cmaf-audio-sidx.mp4")), formats: ALL_FORMATS })
  const output = new Output({ format: new Mp4OutputFormat(), target: new FilePathTarget(PROGRESSIVE) })
  const [videoTrack, audioTrack] = [(await video.getPrimaryVideoTrack())!, (await audio.getPrimaryAudioTrack())!]
  const videoSource = new EncodedVideoPacketSource((await videoTrack.getCodec())!)
  const audioSource = new EncodedAudioPacketSource((await audioTrack.getCodec())!)
  output.addVideoTrack(videoSource)
  output.addAudioTrack(audioSource)
  await output.start()
  let first = true
  for await (const packet of new EncodedPacketSink(videoTrack).packets()) {
    await videoSource.add(packet, first ? { decoderConfig: (await videoTrack.getDecoderConfig())! } : undefined)
    first = false
  }
  first = true
  for await (const packet of new EncodedPacketSink(audioTrack).packets()) {
    await audioSource.add(packet, first ? { decoderConfig: (await audioTrack.getDecoderConfig())! } : undefined)
    first = false
  }
  await output.finalize()
}
/** One file holding both tracks, which the origin reads as `v0` and `a0`. */
const progressive = [fileUrl(PROGRESSIVE)]

/**
 * A file mastered by `encode` as a broadcaster masters one: a red bug and open captions over a blue picture, and AAC
 * stereo beside AC-3 and E-AC-3 at 5.1, served as `v0`, `a0` (AAC), `a1` (AC-3) and `a2` (E-AC-3).
 */
const masteredDir = tempDir("beeframe-mastered-")
const MASTERED_SOURCE = join(masteredDir, "source.mp4")
await writeVideo(MASTERED_SOURCE, { ...LOSSLESS,
  width: 320,
  height: 180,
  frames: 150,
  frameRate: 25,
  paint: solid([0, 0, 255]),
  tone: { frequency: 440, sampleRate: 48_000, channels: 6, seconds: 6, quality: new Quality({ bitrate: 384_000 }) }
})
const MASTERED_LADDER = [
  {
    name: "v",
    type: "video",
    codec: "avc",
    height: 180,
    quality: new Quality({ bitrate: 400_000 }),
    overlays: [{
      png: await pngOf(40, 20, [255, 0, 0]),
      x: 20,
      y: 20,
      scale: 1,
      opacity: 1,
      start: 0,
      end: 6
    }],
    burnIn: { captions: parseSrt("1\n00:00:00,000 --> 00:00:06,000\nOPEN CAPTIONS\n"), fontFile: execFileSync("fc-match", ["--format=%{file}", "sans"]).toString(), fontSize: 20, style: BURN_IN_STYLE }
  },
  { name: "aac", type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), numberOfChannels: 2 },
  { name: "ac3", type: "audio", codec: "ac3", quality: new Quality({ bitrate: 384_000 }) },
  { name: "eac3", type: "audio", codec: "eac3", quality: new Quality({ bitrate: 256_000 }) }
] as const
await encode({
  source: new FilePathSource(MASTERED_SOURCE),
  renditions: MASTERED_LADDER,
  keyFrameInterval: 2,
  targetOf: (rendition) => new FilePathTarget(join(masteredDir, `${rendition.name}.mp4`)),
  hardwareAcceleration: "prefer-software",
  wholeIntervals: false,
  signal: AbortSignal.timeout(120_000)
})
const mastered = MASTERED_LADDER.map(({ name }) => fileUrl(join(masteredDir, `${name}.mp4`)))

/**
 * The deployment's VAST ad server, on loopback: a VMAP placing one mid-roll at 2 s, the VAST filling it, and the
 * creative, the fixtures muxed into one progressive file as an advertiser uploads one. Each tag carries the viewer's
 * session, so every beacon it is sent is recorded against the session the origin sent it for.
 */
const beaconed = new Map<string, ReadonlyArray<string>>()
const beaconsOf = (session: string) => beaconed.get(session) ?? []
const { base: adsListening, stop: stopAds } = launched(async (request) => {
  const url = new URL(request.url)
  const session = url.searchParams.get("session") ?? ""
  const tracked = (event: string) => `<![CDATA[${adsAt}/beacon/${event}?session=${session}]]>`
  const at = url.pathname
  if (at.startsWith("/beacon/")) beaconed.set(session, [...beaconsOf(session), at.slice("/beacon/".length)])
  const slate = /^\/slate\/v0\/(\d+)\.m4s$/.exec(at)
  if (at === "/slate/v0/init.mp4" || slate !== null) {
    return new Response(slate === null ? VIDEO_INIT : segmentBytes(Number(slate[1])), { headers: { "content-type": "video/mp4", "access-control-allow-origin": "*" } })
  }
  const body = at === "/media/spot.mp4" ? readFileSync(PROGRESSIVE) : ({
    "/vmap": `<vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0"><vmap:AdBreak timeOffset="00:00:02.000" breakType="linear" breakId="mid"><vmap:AdSource><vmap:AdTagURI templateType="vast4"><![CDATA[${adsAt}/vast?session=${session}]]></vmap:AdTagURI></vmap:AdSource></vmap:AdBreak></vmap:VMAP>`,
    "/vast": `<VAST version="4.3"><Ad id="spot"><InLine><AdSystem>verify</AdSystem><AdTitle>spot</AdTitle><Impression>${tracked("impression")}</Impression><Creatives><Creative><UniversalAdId idRegistry="unknown">spot</UniversalAdId><Linear><Duration>00:00:06.080</Duration><TrackingEvents>${["start", "firstQuartile", "midpoint", "thirdQuartile", "complete"].map((event) => `<Tracking event="${event}">${tracked(event)}</Tracking>`).join("")}</TrackingEvents><MediaFiles><MediaFile delivery="progressive" type="video/mp4" width="160" height="90"><![CDATA[${adsAt}/media/spot.mp4]]></MediaFile></MediaFiles></Linear></Creative></Creatives></InLine></Ad></VAST>`
  }[at] ?? "")
  return new Response(body, { headers: { "content-type": at.startsWith("/media/") ? "video/mp4" : "application/xml" } })
})
const adsAt = await adsListening

/** The publisher's own loop, ten segments of it on a timeline from zero, which a hole in its channels plays over and over. */
const SLATE: NonNullable<Stream["slate"]> = {
  v0: {
    map: `${adsAt}/slate/v0/init.mp4`,
    segments: Array.from({ length: 10 }, (_, n) => ({ uri: `${adsAt}/slate/v0/${n}.m4s`, seconds: SEGMENT_SECONDS })),
    codecs: "avc1.64000b",
    timeline: { timescale: VIDEO_TIMESCALE, start: 0 }
  }
}

/** The `clear` stream's own ladder, which a VAST creative is conformed to, into a directory standing in for the host's bucket. */
const AD_LADDER: ReadonlyArray<Rendition> = [
  { type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 150_000 }) },
  { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }
]
const adsDir = tempDir("beeframe-ads-")

/**
 * Trick play made by `writeThumbnails` from the stream's own video rather than drawn by hand: half a
 * second a tile over its video, 6.0 s from its first frame at 0.08 s, is 12 tiles, so two 5x2 sheets, the
 * second holding two.
 */
const GENERATED_SHEETS = new Map<number, Uint8Array>()
const GENERATED = {
  ...(await writeThumbnails({
    source: new FilePathSource(fixture("cmaf-video-sidx.mp4")),
    tile: { width: 160, height: 90 },
    layout: { columns: 5, rows: 2 },
    secondsPerTile: 0.5,
    format: "jpeg",
    quality: 80,
    write: (n, bytes) => {
      GENERATED_SHEETS.set(n, bytes)
      return Promise.resolve(writeFileSync(join(progressiveDir, `sheet-${n}.jpg`), bytes))
    },
    signal: AbortSignal.timeout(60_000)
  })),
  id: "thumbs",
  sheet: (n: number) => fileUrl(join(progressiveDir, `sheet-${n}.jpg`))
}

/** The same tiles one to an image, `writeThumbnails` over a 1x1 grid: what each cell of a sheet must show. */
const GENERATED_TILES: Array<Uint8Array> = []
await writeThumbnails({
  source: new FilePathSource(fixture("cmaf-video-sidx.mp4")),
  tile: { width: 160, height: 90 },
  layout: { columns: 1, rows: 1 },
  secondsPerTile: 0.5,
  format: "jpeg",
  quality: 80,
  write: (_, bytes) => Promise.resolve(void GENERATED_TILES.push(bytes)),
  signal: AbortSignal.timeout(60_000)
})

/** A tile's RGB pixels: the 160x90 crop of `image` at `x`, `y`, decoded by node-av. */
const pixelsOf = async (image: Uint8Array, x: number, y: number) => (await imageOf(image, `crop=160:90:${x}:${y}`)).data

const meanDifference = (a: Uint8Array, b: Uint8Array) => a.reduce((sum, value, at) => sum + Math.abs(value - b[at]!), 0) / a.length

/** No `sidx`, so the origin reads the whole file once and takes its segmentation from the boxes. */
const scanned = [fileUrl(fixture("cmaf-video-nosidx.mp4"))]

/**
 * The host's own storage, which is the point of these two streams: a `store:` URL only the deployment's
 * fetch resolves, the closest stand-in for the S3 `GetObject` a deployment writes there. A key it does
 * not hold is a 404, a 404 a CDN may keep rather than a 502 it must not.
 */
const STORE = "store://fixtures/"
const handed = [`${STORE}cmaf-video-sidx.mp4`, `${STORE}cmaf-audio-sidx.mp4`]
const gone = [`${STORE}never-published.mp4`]

/** The deployment's fetch: its store, the fixtures on disk, and the platform's fetch for an upstream over http. */
const deploymentFetch = (request: Request) => {
  if (request.url.startsWith(STORE)) return fileFetch(new Request(fileUrl(fixture(request.url.slice(STORE.length))), { headers: request.headers }))
  return request.url.startsWith("file:") ? fileFetch(request) : fetch(request)
}

/**
 * A real 800x180 sheet: five 160x90 tiles across, two down. The grid is stated rather than read out of
 * the JPEG, which is the whole point — so the check that matters is that what the manifests announce
 * matches what the bytes actually are, and `ffprobe` is what says so.
 */
const TRICK_PLAY = {
  id: "thumbs",
  tile: { width: 160, height: 90 },
  layout: { columns: 5, rows: 2 },
  secondsPerTile: 2,
  contentType: "image/jpeg",
  bandwidth: 12_000,
  /**
   * The same sheet whatever is requested. What bounds a request is the window the origin derived, not
   * this URL — so a 404 here proves `holds` refused it rather than a fixture happening to run out.
   */
  sheet: () => fileUrl(fixture("tiles-5x2.jpg"))
}

/** The same grid on a two-second sheet, so a channel publishes several while a run watches it. */
const LIVE_TRICK_PLAY = { ...TRICK_PLAY, secondsPerTile: 0.2 }

/** Seconds into the stream where the mid-roll goes: the start of its second segment. */
const AD_AT = 2.08

/**
 * One ad break, carried by the `interstitial` stream alone so every other row's playlists stay what
 * they were. This is where a deployment calls its own ad server.
 */
const breakTo = (asset: string): ReadonlyArray<PlannedBreak> => [{
  asset,
  plan: {
    at: AD_AT,
    every: null,
    duration: 6,
    clip: null,
    delivery: "interstitial",
    assetList: { duration: "number" },
    timestamps: "continuous",
    signal: "none",
    scte35: { command: "time_signal", hls: [] }
  }
}]

/** Each protected stream's key, as a real provider responds per stream. */
const PER_STREAM = new Map([["hls", forHls], ["iframesdrm", forHls], ["widevine", forWidevine], ["saes", forSampleAes], ["split", forSplit]])

/** The finished streams: their renditions, and whether they are encrypted. */
const FILES = new Map<string, readonly [ReadonlyArray<string>, boolean]>([
  ["dash", [renditions, true]],
  ["hls", [renditions, true]],
  ["widevine", [renditions, true]],
  ["clear", [renditions, false]],
  ["ladder", [ladder, false]],
  ["nosidx", [scanned, false]],
  ["handed", [handed, false]],
  ["gone", [gone, false]],
  ["interstitial", [renditions, false]],
  ["unanswered", [renditions, false]],
  ["trick", [renditions, false]],
  ["iframes", [ladder, false]],
  ["iframesdrm", [renditions, true]],
  ["aes", [renditions, true]],
  ["saes", [renditions, true]],
  ["progressive", [progressive, false]],
  ["generated", [renditions, false]],
  ["mastered", [mastered, false]],
  ["split", [renditions, true]],
  ["dvb", [ladder, false]]
])

/** The deployment's key server, which the origin only names: it responds this run's one key by its id. */
const keyUri = (kid: Uint8Array) => `${base}/keys/${hexOf(kid)}`

/** Where the harvest of `charvest` writes, as a host's bucket would hold it, and the VOD served from it. */
const harvestDir = tempDir("beeframe-harvest-")

const finishedOf = (name: string): Stream | undefined => {
  if (name === "harvested") return { source: { upstream: fileUrl(join(harvestDir, "manifest.mpd")), readsFrom: [] } }
  /**
   * A stream read from an upstream, mixed into the same catalogue: the `ladder` stream's finished HLS,
   * read over http with the platform's fetch as any already-packaged library would be, and served
   * encrypted as this origin's own. Its address is this origin's, known once it listens.
   */
  if (name === "relayed") {
    return { source: { upstream: `${base}${MOUNT}ladder/master.m3u8`, readsFrom: [] }, protection: () => forDash, keyUri }
  }
  const files = FILES.get(name)
  if (files === undefined) return undefined
  const [stated, encrypted] = files
  const stream: Stream = { source: { files: stated } }
  const protection = PER_STREAM.get(name) ?? forDash
  const keyed: Stream = encrypted ? { ...stream, protection: () => protection, keyUri } : stream
  if (name === "interstitial") return { ...keyed, breaks: () => breakTo(`${base}${MOUNT}clear/master.m3u8`) }
  if (name === "unanswered") {
    return { ...keyed, breaks: (_, signal) => new Promise((answered) => signal.addEventListener("abort", () => answered(breakTo(`${base}${MOUNT}clear/master.m3u8`)))) }
  }
  if (name === "generated") return { ...keyed, thumbnails: [GENERATED] }
  if (name === "dvb") return { ...keyed, dashProfile: "dvb-dash" }
  if (name === "iframes" || name === "iframesdrm") return { ...keyed, iFrames: true }
  return name === "trick" ? { ...keyed, thumbnails: [TRICK_PLAY] } : keyed
}

/** `playout-*` channels: the fixtures as programs, each its own source, with an avail after the first that a VAST-decided ad fills for a viewer's session, and its slate for none. */
const programOf = (tag: string) => ({ files: renditions.map((url) => `${url}?${tag}`) })

/** A channel starts three seconds before it is first requested, so a player joins its first program and watches it change. */
const channelStarts = new Map<string, Date>()
const scheduleOf = (channel: string, now: Date): ReadonlyArray<Program> => {
  const start = channelStarts.get(channel) ?? new Date(now.getTime() - 3000)
  channelStarts.set(channel, start)
  return [
    { source: programOf(`${channel}-1`), start, avails: [{ at: 6.08, slate: programOf("slate"), signal: SPLICE_INSERT_SIGNAL }] },
    ...Array.from({ length: 8 }, (_, at): Program => ({ source: programOf(`${channel}-${at + 2}`), start: null, avails: [] }))
  ]
}

const playout = playoutOf({
  ...PLAYOUT_DEFAULTS,
  fetch: deploymentFetch,
  epoch: new Date(Date.now() - 3_600_000),
  progressiveSegmentSeconds: 2,
  scheduleOf: (channel, now) => scheduleOf(channel, now)
})

/** The pushed channels whose viewers' ads are decided: the epoch second of each one's avail, which its case sets once the channel is dated. */
const liveAvails = new Map<string, number>()

/** Three of the publisher's segments: room for the 6.08 s creative, conformed to three whole ones. */
const LIVE_AVAIL_SECONDS = 6

/** `vast` and `vastdrm`, the same stream clear and encrypted as `hls` is, each with a VMAP-decided mid-roll. */
const vastOf = (name: string, breaks: NonNullable<Stream["breaks"]>): Stream | undefined => {
  const vast: Stream = { source: { files: renditions }, breaks }
  if (name === "vast") return vast
  return name === "vastdrm" ? { ...vast, protection: () => forHls, keyUri } : undefined
}

/**
 * Every stream name that is not a finished stream is a live one over the channel of that name a publisher
 * pushes to; `cthumbs` also publishes trick play. `-ts` after either serves the same stream with HLS listing
 * MPEG-TS segments, and parts on a live one.
 */
const streamOver = (
  ingest: Ingest,
  steering: Steering | undefined,
  breaks: NonNullable<Stream["breaks"]>
): StreamRule => ({ name, variant }) => {
  if (variant !== "") return undefined
  const ts = name.endsWith("-ts")
  const channel = ts ? name.slice(0, -"-ts".length) : name
  const pushed: Stream = { source: { live: ingest.liveSourceOf(channel), manifests: LIVE_MANIFESTS } }
  const live: Stream = liveAvails.has(channel) ? { ...pushed, breaks } : pushed
  const played: Stream = { source: { live: playout.liveSourceOf(channel), manifests: { ...LIVE_MANIFESTS, lowLatency: false } }, breaks }
  const decided = vastOf(channel, breaks) ?? finishedOf(channel)
  if (channel.startsWith("playout-")) return ts ? { ...played, segments: "ts" } : played
  const found = decided ?? (channel === "cthumbs" ? { ...live, thumbnails: [LIVE_TRICK_PLAY] } : live)
  const filled: Stream = channel.startsWith("chole") ? { ...found, slate: SLATE } : found
  const muxed: Stream = ts ? { ...filled, segments: "ts" } : filled
  return steering === undefined ? muxed : { ...muxed, steering }
}

const page = (title: string) => `<!doctype html>
<meta charset="utf-8">
<title>${title}</title>
<video controls muted autoplay playsinline style="width:640px;background:#000"></video>
<script src="/shaka.js"></script>
<script>
(async () => {
  const params = new URLSearchParams(location.search)
  const manifest = params.get("manifest")
  const withKeys = params.get("keys") === "1"
  window.playback = { error: null, ready: false, rebuffers: 0 }
  const video = document.querySelector("video")
  /** Every stall after playback has begun: what a viewer experiences when the player sits too near the live edge. */
  video.addEventListener("waiting", () => { if (video.currentTime > 0) window.playback.rebuffers += 1 })
  try {
    shaka.polyfill.installAll()
    const player = new shaka.Player()
    window.player = player
    await player.attach(video)
    if (withKeys) player.configure({ drm: { clearKeys: ${JSON.stringify(clearKeys)} } })
    player.addEventListener("error", (event) => { window.playback.error = String(event.detail.code) })
    await player.load(manifest)
    window.playback.ready = true
    await video.play().catch(() => undefined)
  } catch (error) {
    window.playback.error = String(error && error.code ? error.code : error)
  }
})()
</script>`

const hlsPage = `<!doctype html>
<meta charset="utf-8">
<title>origin verify, hls.js</title>
<video controls muted autoplay playsinline style="width:640px;background:#000"></video>
<script src="/hls.js"></script>
<script>
(() => {
  const video = document.querySelector("video")
  window.playback = { error: null, partTarget: 0, partHoldBack: 0, canBlockReload: false }
  if (!window.Hls || !Hls.isSupported()) { window.playback.error = "hls.js is not supported here"; return }
  const hls = new Hls({ lowLatencyMode: true })
  hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) window.playback.error = data.type + "/" + data.details })
  hls.on(Hls.Events.LEVEL_UPDATED, (_, data) => {
    window.playback.partTarget = data.details.partTarget
    window.playback.partHoldBack = data.details.partHoldBack
    window.playback.canBlockReload = data.details.canBlockReload
  })
  hls.on(Hls.Events.MANIFEST_PARSED, () => { video.play().catch(() => undefined) })
  hls.loadSource(new URLSearchParams(location.search).get("manifest"))
  hls.attachMedia(video)
})()
</script>`

/** dash.js names a ClearKey key and its id in base64url, where shaka takes hex. */
const dashjsClearKeys = Object.fromEntries(
  Object.entries(clearKeys).map(([kid, key]) => [Buffer.from(kid, "hex").toString("base64url"), Buffer.from(key, "hex").toString("base64url")])
)

const dashjsPage = `<!doctype html>
<meta charset="utf-8">
<title>origin verify, dash.js</title>
<video controls muted autoplay playsinline style="width:640px;background:#000"></video>
<script>
const segmentOffsets = new WeakMap()
const initOffsets = new WeakMap()
const preloaded = (what) => {
  const video = document.querySelector("video")
  if (window.playback.preloaded === null) window.playback.preloaded = { what: what + ", at currentTime " + video.currentTime.toFixed(3), at: video.currentTime }
}
const appendSegment = SourceBuffer.prototype.appendBuffer
SourceBuffer.prototype.appendBuffer = function (data) {
  const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)
  const video = document.querySelector("video")
  const offset = segmentOffsets.get(bytes.buffer)
  if (String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") {
    if (initOffsets.get(this) < this.timestampOffset && video.currentTime < this.timestampOffset && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      preloaded("the next Period's init was appended at timestampOffset " + this.timestampOffset + " while the Period at " + initOffsets.get(this) + " waited for data")
    }
    initOffsets.set(this, this.timestampOffset)
  } else if (offset !== undefined && offset !== this.timestampOffset) {
    preloaded("a segment of the Period at timestampOffset " + offset + " was appended at " + this.timestampOffset + ", the next Period's")
  }
  return appendSegment.call(this, data)
}
</script>
<script src="/dash.js"></script>
<script>
(() => {
  const params = new URLSearchParams(location.search)
  const video = document.querySelector("video")
  window.playback = { error: null, ready: false, rebuffers: 0, errors: [], preloaded: null }
  video.addEventListener("waiting", () => { if (video.currentTime > 0) window.playback.rebuffers += 1 })
  const player = dashjs.MediaPlayer().create()
  window.player = player
  player.on(dashjs.MediaPlayer.events.ERROR, (event) => {
    window.playback.errors.push(String(event.error && event.error.code) + " " + String(event.error && event.error.message))
    window.playback.error = String(event.error && event.error.code ? event.error.code : event.error)
  })
  player.on(dashjs.MediaPlayer.events.PLAYBACK_ERROR, (event) => { window.playback.error = "playback " + String(event.error && event.error.message) })
  player.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => { window.playback.ready = true })
  player.on(dashjs.MediaPlayer.events.FRAGMENT_LOADING_COMPLETED, (event) => {
    if (event.response && event.request.type === "MediaSegment") segmentOffsets.set(event.response, event.request.representation.mseTimeOffset)
  })
  if (params.get("keys") === "1") player.setProtectionData({ "org.w3.clearkey": { clearkeys: ${JSON.stringify(dashjsClearKeys)} } })
  player.initialize(video, params.get("manifest"), true)
})()
</script>`

const M3U8 = { "content-type": "application/vnd.apple.mpegurl" }

const playlistOf = (text: string) => new Response(text, { headers: M3U8 })

const JAVASCRIPT = { "content-type": "text/javascript; charset=utf-8" }
const HTML = { "content-type": "text/html; charset=utf-8" }

const got = (path: `/${string}`, fetch: Fetch): Route => ({ path, methods: ["GET"], fetch })
const fileAt = (path: `/${string}`, file: string): Route => got(path, async () => new Response(readFileSync(file), { headers: JAVASCRIPT }))
const htmlAt = (path: `/${string}`, html: string): Route => got(path, async () => new Response(html, { headers: HTML }))

const STITCHED_MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-INDEPENDENT-SEGMENTS",
  `#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="avc1.64000b",RESOLUTION=160x90`,
  "v0.m3u8",
  ""
].join("\n")

/**
 * One mid-roll, placed by `beeframe/breaks`: the origin's own media playlist is the stream and,
 * rebased to absolute URLs, also the ad, so codecs and timescale match by construction.
 */
const stitchedPlaylist = async () => {
  const response = await fetch(`${base}${MOUNT}clear/v0/index.m3u8`)
  const absolute = pipeManifest(parseManifest(await response.text()), [rebaseManifest(`${base}${MOUNT}clear/v0/`)])
  if (absolute.format !== "hls" || absolute.playlist.kind !== "media") throw new Error("the origin's v0 playlist is not an HLS media playlist")
  const { segments } = absolute.playlist
  const ad = { map: segments[0]!.map!.uri, segments: segments.map(({ duration, uri }) => ({ uri, seconds: duration })), codecs: null, timeline: null }
  const { refusals, text } = insertedMediaPlaylist(parsedOf(serializeManifest(absolute)), [{ at: AD_AT, ad }], 0)
  if (refusals.length > 0) throw new Error(refusals.join("; "))
  return text
}

const PAGE_ROUTES: ReadonlyArray<Route> = [
  fileAt("/shaka.js", SHAKA_BUNDLE),
  fileAt("/hls.js", HLS_BUNDLE),
  htmlAt("/play", page("origin verify")),
  htmlAt("/play-hls", hlsPage),
  fileAt("/dash.js", DASHJS_BUNDLE),
  htmlAt("/play-dashjs", dashjsPage),
  got(`/keys/${hexOf(kid)}`, async () => new Response(key, { headers: { "content-type": "application/octet-stream" } })),
  got("/stitched/master.m3u8", async () => playlistOf(STITCHED_MASTER)),
  got("/stitched/v0.m3u8", async () => playlistOf(await stitchedPlaylist()))
]

/** `<channel>~<n>` is pipeline `n` of `<channel>`, as a MediaLive `STANDARD` channel's two destinations would be named. */
const publisherOf: PublisherRule = (pushed) => {
  const [channel, pipeline] = pushed.split("~")
  return pipeline === undefined ? ownChannel(pushed) : { channel: channel!, pipeline, servesPlaylists: false }
}

/** The unsteered origin's receiver, which a harvest reads a channel from as a host's own code would. */
let receiving: Ingest | undefined

/** The origin over a live source per channel, with `steering` on every stream it serves when one is stated. */
const originOver = (ingest: Ingest, at: string, steered: Steering | undefined) => {
  if (steered === undefined) receiving = ingest
  const ads = vastBreaks({
    ...VAST_DEFAULTS,
    fetch: deploymentFetch,
    scheduleOf: ({ name, session }) => {
      if (name === "vast" || name === "vastdrm") return { vmap: `${adsAt}/vmap?session=${session ?? ""}`, delivery: "spliced", ...SCHEDULE_DEFAULTS }
      if (session === null) return null
      const vast = `${adsAt}/vast?session=${session}`
      if (name.startsWith("playout-")) return { avails: playout.availsOf(name).map((avail) => ({ ...avail, vast, variables: {} })), delivery: "spliced", ...AVAIL_SCHEDULE_DEFAULTS }
      const at = liveAvails.get(name)
      return at === undefined ? null : { avails: [{ at, duration: LIVE_AVAIL_SECONDS, vast, variables: {} }], delivery: "spliced", ...AVAIL_SCHEDULE_DEFAULTS }
    },
    origin: `${at}${MOUNT}`,
    trackingOrigin: `${at}/v1/tracking/`,
    ladder: AD_LADDER,
    segmentSeconds: 2,
    targetOf: (path) => {
      mkdirSync(dirname(join(adsDir, path)), { recursive: true })
      return new FilePathTarget(join(adsDir, path))
    },
    urlOf: (path) => fileUrl(join(adsDir, path))
  })
  return originOf({ ...SERVE_DEFAULTS, fetch: deploymentFetch, progressiveSegmentSeconds: 2, streamOf: ads.streamOf(streamOver(ingest, steered, ads.breaks)) })
}

/**
 * Each origin binds whatever port is free, so what it states about itself is read once it listens; until then the
 * routes are unset and nothing has the address to request them.
 */
const launchedWith = async (routesAt: (at: string) => ReadonlyArray<Route>, steeringAt: (at: string) => Steering | undefined) => {
  let routes: ReadonlyArray<Route> = []
  const server = launched((request) => routed(routes)(request))
  const at = await server.base
  const ingest = receiverOf({ ...INGEST_DEFAULTS, windowSeconds: WINDOW_SECONDS, publisherOf, store: memoryStore() })
  const origin = originOver(ingest, at, steeringAt(at))
  routes = [receiverAt("/ingest/", ingest), originAt(MOUNT, origin), ...routesAt(at)]
  return {
    base: at,
    stop: async () => {
      await server.stop()
      await origin.close()
    }
  }
}

const served = launchedWith(() => PAGE_ROUTES, () => undefined)

/**
 * Steering gets its own instance, whose every stream states it, rather than changing every other row's
 * master playlist: what is checked is that a player reads the steering manifest and keeps playing
 * whichever pathway it lands on.
 */
const steeringManifestOf = (at: string) => JSON.stringify({
  VERSION: 1,
  TTL: 300,
  "RELOAD-URI": `${at}/steering.json`,
  "PATHWAY-PRIORITY": ["cdn-b", "cdn-a"]
})

const steeringRoutesAt = (at: string): ReadonlyArray<Route> => [
  got("/steering.json", async () => new Response(steeringManifestOf(at), { headers: { "content-type": "application/json", "cache-control": "no-store" } })),
  fileAt("/shaka.js", SHAKA_BUNDLE),
  htmlAt("/play", page("steering verify"))
]

/**
 * Both pathways point at this same origin: what is checked is that a player follows the steering, not that
 * two CDNs exist. Each base carries the `/v/` this server's router strips before the origin.
 */
const steeringServed = launchedWith(steeringRoutesAt, (at) => ({
  serverUri: `${at}/steering.json`,
  pathways: [{ id: "cdn-a", baseUrl: `${at}${MOUNT}` }, { id: "cdn-b", baseUrl: `${at}${MOUNT}` }]
}))

const [{ stop, base }, { stop: stopSteering, base: steeringBase }] = await Promise.all([served, steeringServed])

interface State {
  readonly error: string | null
  readonly rebuffers: number
  readonly frames: number
  readonly dropped: number
  readonly time: number
  readonly duration: number
  /** dash.js's page only: how it preloaded the next Period into the SourceBuffers of the one playing, and the `currentTime` it did so at. */
  readonly preloaded: { readonly what: string; readonly at: number } | null
}

/** The players besides shaka, and the page each is served from. */
const PAGES = { "hls.js": "play-hls", "dash.js": "play-dashjs" } as const
type OtherPlayer = keyof typeof PAGES
type PlayerPage = "play" | (typeof PAGES)[OtherPlayer]

const pageOf = (player: OtherPlayer | undefined): PlayerPage => player === undefined ? "play" : PAGES[player]

/** A shaka row as dash.js plays it: the same stream and checks, under dash.js's name. */
const underDashjs = <A extends { readonly name: string }>(each: A) => ({ ...each, name: each.name.replace(/^shaka/, "dash.js"), player: "dash.js" as const })

interface Case {
  readonly name: string
  readonly manifest: string
  readonly keys: boolean
  /** A CDM-less run must decode nothing; every other run must decode and advance. */
  readonly decodes: boolean
  /** What the origin must have responded with, before any player is involved; a reason when it did not. */
  readonly responded?: () => Promise<string | null>
  /** What the player must then show; a reason when it does not. */
  readonly showed?: (state: State) => string | null
  /** How far playback must get before the run is read, when starting is not enough. */
  readonly until?: string
  /**
   * Which origin serves the player page. Defaults to the one every other row uses; a row checking a
   * deployment-wide setting runs against its own instance, and the page has to come from there or the
   * player would read a manifest from one origin and its steering manifest from another.
   */
  readonly page?: string
  /** shaka unless stated: hls.js is the player that transmuxes MPEG-TS and decrypts HLS AES-128 itself. */
  readonly player?: OtherPlayer
  /** What the player must have fetched, given every URL it got a response for; a reason when it did not. */
  readonly fetched?: (urls: ReadonlyArray<string>) => string | null
  /** Timed by the wall clock, so it runs alone, after the concurrent checks. */
  readonly serial?: true
}

/**
 * The sheet's real pixel size, read out of the JPEG itself rather than taken from what announced it.
 * A manifest claiming `5x2` over a sheet that is not that grid passes every string check and draws
 * garbage in a scrub bar, and nothing but the bytes can tell the difference.
 */
const probeImage = async (bytes: Uint8Array): Promise<string> => {
  const { height, width } = await imageOf(bytes)
  return `${width}x${height}`
}

const bodyOf = async (url: string) => {
  const response = await fetch(url)
  return response.ok ? await response.text() : `responded HTTP ${response.status}`
}

const HEIGHT_FILTER = "aws.manifestfilter=video_height:0-90"
/** Aligned to the 90p rung's own grid: a window cutting mid-segment keeps the segment it overlaps. */
const WINDOW = "start=2.08&end=6.08"

/** The first segment a window's manifest links, resolved as a player resolves it, against the stream's own segment 2's bytes. */
const windowLinked = async (manifest: string, firstOf: (text: string) => string | undefined) => {
  const first = firstOf(await bodyOf(manifest))
  if (first === undefined) return `${manifest} links no segment`
  const linked = new Uint8Array(await (await fetch(new URL(first, manifest))).arrayBuffer())
  const own = new Uint8Array(await (await fetch(`${base}${MOUNT}ladder/v0/2.m4s`)).arrayBuffer())
  return Buffer.from(linked).equals(Buffer.from(own)) ? null : `${manifest} links ${first}, whose ${linked.length} bytes are not the stream's segment 2`
}

const about = (seconds: number, wanted: number, what: string) =>
  Math.abs(seconds - wanted) < 1 ? null : `${what} is ${seconds.toFixed(2)} s, not about ${wanted} s`

/**
 * The master lists an `EXT-X-I-FRAME-STREAM-INF` per video rung, and every range a rung's I-frame playlist lists is the
 * `moof` of the segment it names and, after the init, one key frame `ffprobe` decodes; an encrypted one is checked for
 * its `moof` only, since ffprobe decrypts no cbcs.
 */
const iFramesRespond = async (stream: string, rungs: number, probed: boolean) => {
  const master = await bodyOf(`${base}${MOUNT}${stream}/master.m3u8`)
  const listed = master.split("\n").filter((line) => line.startsWith("#EXT-X-I-FRAME-STREAM-INF:"))
  if (listed.length !== rungs) return `the master lists ${listed.length} I-frame streams, not ${rungs}: ${master}`
  if (!listed.every((line) => /BANDWIDTH=\d+/.test(line) && /CODECS="avc1/.test(line) && /RESOLUTION=\d+x\d+/.test(line))) return `an I-frame stream lacks BANDWIDTH, CODECS or RESOLUTION: ${listed.join(" ")}`
  const playlist = await bodyOf(`${base}${MOUNT}${stream}/v0/iframes.m3u8`)
  if (!playlist.includes("#EXT-X-I-FRAMES-ONLY") || !playlist.includes('#EXT-X-MAP:URI="init.mp4"')) return `the I-frame playlist is not one: ${playlist}`
  const init = Buffer.from(await (await fetch(`${base}${MOUNT}${stream}/v0/init.mp4`)).arrayBuffer())
  const ranges = [...playlist.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)\n#EXTINF:[^\n]*\n(\S+)/g)]
  if (ranges.length === 0) return `the I-frame playlist lists no byte range: ${playlist}`
  const directory = tempDir("beeframe-iframe-")
  for (const [, length, offset, uri] of ranges) {
    const segment = Buffer.from(await (await fetch(`${base}${MOUNT}${stream}/v0/${uri}`)).arrayBuffer())
    const range = segment.subarray(Number(offset), Number(offset) + Number(length))
    if (range.subarray(4, 8).toString() !== "moof") return `${uri}@${offset} opens on ${range.subarray(4, 8).toString()}, not moof`
    if (!probed) continue
    const file = join(directory, `${uri}.mp4`)
    writeFileSync(file, Buffer.concat([init, range]))
    const frames = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "frame=key_frame,pict_type", "-of", "csv=p=0", file]).toString().trim().split("\n").map((line) => line.replace(/,+$/, ""))
    if (frames.length !== 1 || frames[0] !== "1,I") return `${uri}@${offset}+${length} decodes as ${frames.join(" ")}, not one key frame`
  }
  return null
}

const I_FRAMES_PLAY = "plays a ladder whose master lists an I-frame playlist per rung, each range one key frame ffprobe decodes"

const UNANSWERED_PLAYS = "plays through a break whose ad decision outlasts DECISION_SECONDS, served the content beneath it"

/** The content beneath a break whose decision has not answered, as each player plays it. */
const UNANSWERED: Omit<Case, "name"> = {
  manifest: `${base}${MOUNT}unanswered/master.m3u8`,
  keys: false,
  decodes: true,
  serial: true,
  responded: async () => {
    const started = performance.now()
    const playlist = await bodyOf(`${base}${MOUNT}unanswered/v0/index.m3u8`)
    const seconds = (performance.now() - started) / 1000
    if (seconds < DECISION_SECONDS || seconds > DECISION_SECONDS + 1) return `the playlist took ${seconds.toFixed(2)} s, not the ${DECISION_SECONDS} s bound`
    const content = await bodyOf(`${base}${MOUNT}clear/v0/index.m3u8`)
    return playlist === content ? null : `the playlist is not the content's: ${playlist}`
  },
  until: "(() => { const v = document.querySelector('video'); return v && v.currentTime > 3 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()",
  showed: (state) =>
    about(state.duration, 6.08, "the unanswered stream") ??
      (state.time > AD_AT ? null : `playback stopped at ${state.time.toFixed(2)} s, before the break at ${AD_AT} s`)
}

const VAST_PLAYS = "plays through a VAST-decided break stitched into the stream, its creative conformed to the stream's ladder, and the ad server is sent the impression and complete once for its session"

/** A first decision starts conforming the creative and plays the content; later sessions of the caller's own are asked until one plays the ad. */
const conformedAd = async (session: string) => {
  for (let attempt = 0; attempt < 120; attempt++) {
    if ((await bodyOf(`${base}${MOUNT}vast/v0/index.m3u8?sessionId=warm-${session}-${attempt}`)).includes(AD_STREAM)) return null
    await sleep(500)
  }
  return "the creative was never conformed, so no session was served the ad"
}

/** Why a player did not return from the conformed ad to the stream's own segments, or `null`. */
const resumedAfterAd = (urls: ReadonlyArray<string>, stream: string) => {
  const lastAd = urls.findLastIndex((url) => url.includes(AD_STREAM) && url.includes(".m4s"))
  return urls.findLastIndex((url) => url.includes(`${MOUNT}${stream}/`) && /\/\d+\.m4s/.test(url)) > lastAd ? null : "the player fetched none of the stream's segments after the ad"
}

/** The mid-roll inserted at 2 s of the 6.08 s stream, as each player plays it under its own session; `vastdrm` under ClearKey. */
const vastCaseOf = (stream: string, session: string): Omit<Case, "name"> => ({
  manifest: `${base}${MOUNT}${stream}/master.m3u8?sessionId=${session}`,
  keys: stream === "vastdrm",
  decodes: true,
  responded: async () => {
    const warm = await conformedAd(session)
    if (warm !== null) return warm
    const master = await bodyOf(`${base}${MOUNT}${stream}/master.m3u8?sessionId=${session}`)
    if (!master.includes(`v0/index.m3u8?sessionId=${session}`)) return `the master does not carry the session into its playlists: ${master}`
    const playlist = await bodyOf(`${base}${MOUNT}${stream}/v0/index.m3u8?sessionId=${session}`)
    const ad = segmentsIn(playlist).filter((uri) => uri.includes(AD_STREAM))
    if (ad.length === 0 || !ad.every((uri) => uri.endsWith(`?sessionId=${session}`))) return `the playlist splices no ad segment for the session: ${playlist}`
    if (stream === "vastdrm" && !/#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI="[^"]*~ad-/.test(playlist)) return `the encrypted playlist does not clear its keys for the ad: ${playlist}`
    return beaconsOf(session).length > 0 ? `beacons were sent for ${session} before it played anything` : null
  },
  until: "(() => { const v = document.querySelector('video'); return v && v.currentTime > 9 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()",
  showed: (state) => about(state.duration, 12.16, "the stream with its inserted ad"),
  fetched: (urls) => adPlayedFor(urls, session) ?? resumedAfterAd(urls, stream)
})

const VAST_DASH_PLAYS = "plays through a VAST-decided mid-roll inserted as an ad Period of the DASH MPD, the content split around it on its own sample times, and the ad server is sent the impression and complete once for its session"

/** Why an encrypted MPD's ad Periods are not clear, or its content Periods not each protected; `null` when they are. */
const clearAdsIn = (mpd: string) => {
  const periods = [...mpd.matchAll(/<Period [^>]*id="([^"]*)"[\s\S]*?<\/Period>/g)]
  const wrong = periods.filter(([text, id]) => /-ad\d+$/.test(id!) === text.includes("<ContentProtection"))
  return wrong.length === 0 ? null : `the MPD signals protection wrongly in Periods ${wrong.map(([, id]) => id).join(", ")}: ${mpd}`
}

/** The same mid-roll as an ad Period of the stream's static MPD, the session carried in the MPD's URL and every ad segment's. */
const vastDashCaseOf = (stream: string, session: string): Omit<Case, "name"> => ({
  manifest: `${base}${MOUNT}${stream}/manifest.mpd?sessionId=${session}`,
  keys: stream === "vastdrm",
  decodes: true,
  responded: async () => {
    const warm = await conformedAd(session)
    if (warm !== null) return warm
    const mpd = await bodyOf(`${base}${MOUNT}${stream}/manifest.mpd?sessionId=${session}`)
    const periods = mpd.match(/<Period /g)?.length ?? 0
    if (periods !== 3) return `the MPD lists ${periods} Periods, not the content, the ad and the content after it: ${mpd}`
    const ad = [...mpd.matchAll(/<SegmentURL media="([^"]*)"/g)].map(([, url]) => url!.replaceAll("&amp;", "&")).filter((url) => url.includes(AD_STREAM))
    if (ad.length === 0 || !ad.every((url) => url.endsWith(`?sessionId=${session}`))) return `the MPD's ad Period lists no ad segment for the session: ${mpd}`
    const signalled = stream === "vastdrm" ? clearAdsIn(mpd) : null
    if (signalled !== null) return signalled
    return beaconsOf(session).length > 0 ? `beacons were sent for ${session} before it played anything` : null
  },
  until: "(() => { const v = document.querySelector('video'); return v && v.currentTime > 9 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()",
  showed: (state) => about(state.duration, 12.16, "the stream with its inserted ad"),
  fetched: (urls) => adPlayedFor(urls, session) ?? resumedAfterAd(urls, stream)
})

/** Why a session's player did not play the conformed ad and have its impression and complete sent once each, or `null`. */
const adPlayedFor = (urls: ReadonlyArray<string>, session: string) => {
  if (!urls.some((url) => url.includes(AD_STREAM) && url.endsWith(`?sessionId=${session}`))) return "the player fetched no segment of the conformed ad"
  const sent = beaconsOf(session)
  const once = ["impression", "complete"].filter((event) => sent.filter((each) => each === event).length !== 1)
  return once.length === 0 ? null : `the ad server was sent ${sent.join(", ") || "nothing"} for ${session}, not ${once.join(" and ")} exactly once`
}

/** The distinct Periods' inits a player fetched of a played-out channel: one per program or slate it crossed into. */
const periodsFetched = (urls: ReadonlyArray<string>, channel: string) =>
  new Set(urls.filter((url) => url.includes(`/${channel}/v0/init.`) && /init\.\d+\.mp4$/.test(url))).size

/** A channel played out from the fixtures: its first program, the slate of the avail after it and the second program. */
const playoutCaseOf = (channel: string, manifest: string): Omit<Case, "name"> => ({
  manifest: `${base}${MOUNT}${channel}/${manifest}`,
  keys: false,
  decodes: true,
  until: "(() => { const v = document.querySelector('video'); if (!v || v.currentTime === 0) return false; window.__first ??= v.currentTime; return v.currentTime - window.__first > 13 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()",
  fetched: (urls) => {
    const inits = periodsFetched(urls, channel)
    return inits >= 3 ? null : `the player fetched the inits of ${inits} of the channel's Periods, not each program and slate it crossed`
  }
})

const PLAYOUT_AD_PLAYS = "plays a channel played out from VOD programs as HLS, its avail filled by a VAST-decided ad spliced into every rendition, then the next program, and the ad server is sent the impression and complete once"

const PLAYOUT_DASH_AD_PLAYS = "plays a channel played out from VOD programs as DASH, its avail replaced by a VAST-decided ad Period of the dynamic MPD, then the next program, and the ad server is sent the impression and complete once"

/**
 * The same channel as HLS under a viewer's session, so `vastBreaks` fills its avail: the creative, conformed to three
 * whole segments, replaces the slate's three in every rendition, and the second program follows it.
 */
const playoutAdCaseOf = (channel: string, manifest: string): Omit<Case, "name"> => ({
  ...playoutCaseOf(channel, `${manifest}?sessionId=${channel}`),
  responded: async () => {
    const warm = await conformedAd(channel)
    if (warm !== null) return warm
    return beaconsOf(channel).length > 0 ? `beacons were sent for ${channel} before it played anything` : null
  },
  fetched: (urls) => {
    const inits = periodsFetched(urls, channel)
    if (inits < 2) return `the player fetched the inits of ${inits} of the channel's programs, so it never returned to the content after the ad`
    return adPlayedFor(urls, channel)
  }
})

/**
 * Why the mastered stream's manifests or inits are not what its Dolby renditions need, or `null`: each codec its own HLS
 * group and DASH AdaptationSet, the Dolby channel scheme, and the `dac3` and `dec3` boxes (ETSI TS 102 366 Annex F).
 */
const masteredServed = async () => {
  const master = await bodyOf(`${base}${MOUNT}mastered/master.m3u8`)
  for (const variant of ['mp4a.40.2",RESOLUTION=320x180,VIDEO-RANGE=SDR,AUDIO="audio"', 'ac-3",RESOLUTION=320x180,VIDEO-RANGE=SDR,AUDIO="audio-ac-3"', 'ec-3",RESOLUTION=320x180,VIDEO-RANGE=SDR,AUDIO="audio-ec-3"']) {
    if (!master.includes(variant)) return `the master offers no variant ending ${variant}: ${master}`
  }
  const mpd = await bodyOf(`${base}${MOUNT}mastered/manifest.mpd`)
  const sets = [...mpd.matchAll(/<AdaptationSet id="(audio[^"]*)"/g)].map(([, id]) => id).join(",")
  if (sets !== "audio,audio-ac-3,audio-ec-3") return `the MPD's audio AdaptationSets are ${sets}, not one per codec: ${mpd}`
  if ((mpd.match(/tag:dolby\.com,2014:dash:audio_channel_configuration:2011" value="F801"/g) ?? []).length !== 2) return `the MPD states 5.1 in Dolby's scheme for fewer than both Dolby renditions: ${mpd}`
  for (const [rendition, box] of [["a1", "dac3"], ["a2", "dec3"]] as const) {
    const init = Buffer.from(await (await fetch(`${base}${MOUNT}mastered/${rendition}/init.mp4`)).arrayBuffer())
    if (!init.includes(box)) return `${rendition}'s init carries no ${box}`
  }
  return null
}

/** The red bug at 40, 30 and white caption text in the bottom band, read from the picture the player shows once it is a second in. */
const MASTERED_SHOWN = `(() => {
  const v = document.querySelector('video')
  if (!v || v.currentTime < 1 || v.getVideoPlaybackQuality().totalVideoFrames === 0) return false
  const canvas = document.createElement('canvas')
  canvas.width = v.videoWidth
  canvas.height = v.videoHeight
  const context = canvas.getContext('2d')
  context.drawImage(v, 0, 0)
  const [r, g, b] = context.getImageData(40, 30, 1, 1).data
  const band = context.getImageData(0, canvas.height - 50, canvas.width, 50).data
  let white = 0
  for (let at = 0; at < band.length; at += 4) if (band[at] > 220 && band[at + 1] > 220 && band[at + 2] > 220) white += 1
  return r > 200 && g < 60 && b < 60 && white > 20
})()`

const CASES: ReadonlyArray<Case> = [
  { name: "shaka plays the origin's DASH with ClearKey", manifest: `${base}${MOUNT}dash/manifest.mpd`, keys: true, decodes: true },
  { name: "shaka plays the origin's HLS with ClearKey", manifest: `${base}${MOUNT}hls/master.m3u8`, keys: true, decodes: true },
  { name: "shaka plays the origin's clear HLS", manifest: `${base}${MOUNT}clear/master.m3u8`, keys: false, decodes: true },
  { name: "shaka plays a stream whose source carries no sidx, segmented by scanning its boxes", manifest: `${base}${MOUNT}nosidx/manifest.mpd`, keys: false, decodes: true },
  { name: "shaka plays the same scanned stream as HLS, whose segments are byte ranges of the one file", manifest: `${base}${MOUNT}nosidx/master.m3u8`, keys: false, decodes: true },
  {
    name: "shaka plays a stream whose bytes arrive only through the host's own fetch, and a key its store lacks responds 404",
    manifest: `${base}${MOUNT}handed/master.m3u8`,
    keys: false,
    decodes: true,
    responded: async () => {
      const master = await bodyOf(`${base}${MOUNT}handed/master.m3u8`)
      if (!master.includes("v0/index.m3u8") || !master.includes("a0/index.m3u8")) return `the store's master lists neither rendition: ${master}`
      const refused = await fetch(`${base}${MOUNT}gone/master.m3u8`)
      const said = await refused.text()
      if (refused.status !== 404) return `a key the store returns 404 for responded HTTP ${refused.status}, not 404: ${said}`
      return said.includes("SourceMissing") ? null : `the 404 does not name the missing source: ${said}`
    }
  },
  {
    name: "shaka plays the origin's Widevine-signalled cenc DASH, with ClearKey standing in for the CDM",
    manifest: `${base}${MOUNT}widevine/manifest.mpd`,
    keys: true,
    decodes: true
  },
  { name: "shaka decodes 0 frames from the origin's DASH with no CDM keys", manifest: `${base}${MOUNT}dash/manifest.mpd`, keys: false, decodes: false },
  {
    name: "shaka plays DASH whose audio is under a key of its own, each AdaptationSet naming its own KID",
    manifest: `${base}${MOUNT}split/manifest.mpd`,
    keys: true,
    decodes: true,
    responded: async () => {
      const mpd = await bodyOf(`${base}${MOUNT}split/manifest.mpd`)
      const audio = mpd.split("<AdaptationSet").find((set) => set.includes(`contentType="audio"`)) ?? ""
      return audio.includes(uuidOf(audioKid)) && !audio.includes(uuidOf(kid)) ? null : `the audio AdaptationSet does not name the audio KID alone: ${audio}`
    }
  },
  {
    name: "shaka plays DVB-DASH, its ladder templated and its AdaptationSets aligned with a Role",
    manifest: `${base}${MOUNT}dvb/manifest.mpd`,
    keys: false,
    decodes: true,
    responded: async () => {
      const mpd = await bodyOf(`${base}${MOUNT}dvb/manifest.mpd`)
      if (!mpd.includes("urn:dvb:dash:profile:dvb-dash:2014")) return `the MPD states no DVB-DASH profile: ${mpd}`
      return mpd.includes("<SegmentTemplate") && mpd.includes(`value="main"`) ? null : `the MPD is not templated with a main Role: ${mpd}`
    }
  },
  { name: "shaka plays HLS whose audio playlist states the audio's own key", manifest: `${base}${MOUNT}split/master.m3u8`, keys: true, decodes: true },
  {
    name: "shaka plays a filtered stream, whose master lists the 90p rung the filter kept and not the 180p one it dropped",
    manifest: `${base}${MOUNT}ladder/master.m3u8?${HEIGHT_FILTER}`,
    keys: false,
    decodes: true,
    responded: async () => {
      const master = await bodyOf(`${base}${MOUNT}ladder/master.m3u8?${HEIGHT_FILTER}`)
      const whole = await bodyOf(`${base}${MOUNT}ladder/master.m3u8`)
      if (!whole.includes("v1/index.m3u8")) return "the unfiltered master does not list the 180p rung, so the filter proves nothing"
      if (master.includes("v1/index.m3u8")) return "the filtered master still lists the 180p rung"
      return master.includes("v0/index.m3u8") ? null : "the filtered master dropped the 90p rung it was told to keep"
    }
  },
  {
    name: "hls.js plays an upstream's finished CMAF HLS, filtered, remuxed into MPEG-TS and sealed under AES-128 by this origin, and never leaves it",
    manifest: `${base}${MOUNT}relayed-ts/master.m3u8?${HEIGHT_FILTER}`,
    player: "hls.js",
    keys: false,
    decodes: true,
    responded: async () => {
      const whole = await bodyOf(`${base}${MOUNT}relayed-ts/master.m3u8`)
      if (!whole.includes("v1/index.m3u8")) return `the upstream's master does not list its 180p rung: ${whole}`
      const master = await bodyOf(`${base}${MOUNT}relayed-ts/master.m3u8?${HEIGHT_FILTER}`)
      if (master.includes("v1/index.m3u8")) return "the filter never reached the upstream's master"
      if (master.includes(`${MOUNT}ladder/`)) return "the master names its upstream to the player"
      const media = await bodyOf(`${base}${MOUNT}relayed-ts/v0/index.m3u8`)
      const keyLine = `#EXT-X-KEY:METHOD=AES-128,URI="${base}/keys/${hexOf(kid)}"`
      if (!media.includes(keyLine)) return `the playlist states no ${keyLine}: ${media}`
      const first = segmentsIn(media)[0]
      if (first === undefined || !first.endsWith(".ts") || media.includes("#EXT-X-MAP")) return `the playlist lists no MPEG-TS segment: ${media}`
      const sealed = Buffer.from(await (await fetch(`${base}${MOUNT}relayed-ts/v0/${first}`)).arrayBuffer())
      const iv = Buffer.alloc(16)
      iv.writeBigUInt64BE(BigInt(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(media)?.[1] ?? 0), 8)
      const decipher = createDecipheriv("aes-128-cbc", key, iv)
      const opened = Buffer.concat([decipher.update(sealed), decipher.final()])
      if (!isMpegTs(opened)) return `${first} decrypted under the key is not MPEG-TS`
      const missing = await fetch(`${base}${MOUNT}relayed-ts/v9/index.m3u8`)
      return missing.status === 404 ? null : `a rendition the upstream does not hold responded ${missing.status}, not 404`
    },
    fetched: (urls) => {
      if (urls.some((url) => url.includes(`${MOUNT}ladder/`))) return "the player fetched from the upstream directly"
      if (!urls.includes(`${base}/keys/${hexOf(kid)}`)) return "hls.js never fetched the key the playlist names"
      return urls.some((url) => url.startsWith(`${base}${MOUNT}relayed-ts/v0/`) && url.endsWith(".ts")) ? null : "hls.js fetched no .ts segment of the upstream's stream"
    },
    showed: (state) => about(state.duration, 6.08, "the upstream's stream")
  },
  {
    name: "shaka plays a trimmed window of a stream's DASH, whose first linked segment is the stream's own segment 2",
    manifest: `${base}${MOUNT}ladder/manifest.mpd?${WINDOW}`,
    keys: false,
    decodes: true,
    responded: () => windowLinked(`${base}${MOUNT}ladder/manifest.mpd?${WINDOW}`, (mpd) => /<SegmentURL media="(v0\/[^"]+)"/.exec(mpd)?.[1]),
    showed: (state) => about(state.duration, 4, "the trimmed stream")
  },
  {
    name: "shaka plays a trimmed window of a stream's HLS, its master linking the window's playlists and their first segment the stream's own segment 2",
    manifest: `${base}${MOUNT}ladder/master.m3u8?${WINDOW}`,
    keys: false,
    decodes: true,
    responded: async () => {
      const master = await bodyOf(`${base}${MOUNT}ladder/master.m3u8?${WINDOW}`)
      if (!segmentsIn(master).includes(`v0/index.m3u8?${WINDOW}`)) return `the master links no window playlist: ${master}`
      return windowLinked(`${base}${MOUNT}ladder/v0/index.m3u8?${WINDOW}`, (media) => segmentsIn(media)[0])
    },
    showed: (state) => about(state.duration, 4, "the trimmed stream")
  },
  {
    /**
     * Content steering. The claim a player depends on is not that two CDNs exist — both pathways here
     * are this same origin — but that a manifest naming a steering server still plays. A malformed
     * `EXT-X-CONTENT-STEERING`, or variants a client cannot tell apart, takes playback down rather than
     * degrading, and nothing short of a player will say so.
     */
    name: "shaka plays a master that names a steering server and publishes a variant per pathway",
    manifest: `${steeringBase}${MOUNT}clear/master.m3u8`,
    keys: false,
    decodes: true,
    responded: async () => {
      const master = await bodyOf(`${steeringBase}${MOUNT}clear/master.m3u8`)
      if (!master.includes(`#EXT-X-CONTENT-STEERING:SERVER-URI="${steeringBase}/steering.json"`)) {
        return "the master names no steering server"
      }
      const variants = master.split("\n").filter((line) => line.startsWith("#EXT-X-STREAM-INF"))
      if (variants.length !== 2) return `${variants.length} variants, not one per pathway`
      for (const pathway of ["cdn-a", "cdn-b"]) {
        if (!variants.some((line) => line.includes(`PATHWAY-ID="${pathway}"`))) return `no variant for pathway ${pathway}`
      }
      if (!variants.every((line) => line.includes('STABLE-VARIANT-ID="v0"'))) {
        return "the copies carry no shared STABLE-VARIANT-ID, so a switch restarts ABR instead of continuing"
      }
      const steeringManifest = await fetch(`${steeringBase}/steering.json`)
      if (!steeringManifest.ok) return `the steering server responded ${steeringManifest.status}`

      const mpd = await bodyOf(`${steeringBase}${MOUNT}clear/manifest.mpd`)
      if (!mpd.includes("<ContentSteering")) return "the MPD carries no ContentSteering"
      for (const pathway of ["cdn-a", "cdn-b"]) {
        if (!mpd.includes(`<BaseURL serviceLocation="${pathway}">`)) return `the MPD has no BaseURL for ${pathway}`
      }
      /** Rewriting the references per pathway would leave a client with nothing to be steered between. */
      return mpd.includes("<SegmentList") && !mpd.includes(`${steeringBase}/v0/0.m4s`)
        ? null
        : "the MPD's segment references are not relative, so no BaseURL can steer them"
    },
    page: steeringBase,
    showed: (state) => about(state.duration, 6.08, "the steered stream")
  },
  {
    /**
     * Trick play. A player that cannot draw thumbnails must still play the video beside them, so the
     * claim is both: the track is announced correctly in each format, and announcing it changes nothing
     * about playback. What the sheet actually is gets checked by `ffprobe` in the run below, because a
     * manifest saying `5x2` over a sheet that is not 5x2 would pass every string assertion here.
     */
    name: "shaka plays a stream that publishes a trick-play track, and the sheet is the grid announced",
    manifest: `${base}${MOUNT}trick/master.m3u8`,
    keys: false,
    decodes: true,
    responded: async () => {
      const master = await bodyOf(`${base}${MOUNT}trick/master.m3u8`)
      if (!master.includes("#EXT-X-IMAGE-STREAM-INF:")) return "the master announces no image stream"
      if (!master.includes("RESOLUTION=160x90")) return "RESOLUTION on an image stream is one tile, not the sheet"
      const playlist = await bodyOf(`${base}${MOUNT}trick/thumbs/index.m3u8`)
      for (const needed of ["#EXT-X-IMAGES-ONLY", "#EXT-X-TILES:RESOLUTION=160x90,LAYOUT=5x2,DURATION=2"]) {
        if (!playlist.includes(needed)) return `the image playlist is missing ${needed}`
      }
      const mpd = await bodyOf(`${base}${MOUNT}trick/manifest.mpd`)
      if (!mpd.includes('schemeIdUri="http://dashif.org/guidelines/thumbnail_tile"')) return "the MPD marks no tile grid"
      if (!mpd.includes('value="5x2"')) return "the MPD states a different grid than HLS does"
      if (!mpd.includes('width="800" height="180"')) return "the DASH Representation must state the whole sheet"

      const sheet = await fetch(`${base}${MOUNT}trick/thumbs/1.jpg`)
      if (sheet.headers.get("content-type") !== "image/jpeg") return `a sheet responded ${sheet.headers.get("content-type")}`
      const bytes = new Uint8Array(await sheet.arrayBuffer())
      const probed = await probeImage(bytes)
      if (probed !== "800x180") return `the sheet is ${probed}, not the 800x180 the 5x2 grid of 160x90 tiles claims`
      const past = await fetch(`${base}${MOUNT}trick/thumbs/2.jpg`)
      return past.status === 404 ? null : `a sheet past the last one responded ${past.status}, not 404`
    },
    showed: (state) => about(state.duration, 6.08, "the trick-play stream")
  },
  {
    /**
     * The other ad mode. A spliced break replaces the primary segments; an interstitial leaves them
     * alone and announces the ad beside them, so the player fetches it itself. What a player must not
     * do is choke on the announcement — a malformed `EXT-X-DATERANGE` takes the whole playlist down —
     * so the claim is that the primary content still plays through a break the origin announced.
     */
    name: "shaka plays a stream whose playlist announces an HLS Interstitial, and the announcement is well formed",
    manifest: `${base}${MOUNT}interstitial/master.m3u8`,
    keys: false,
    decodes: true,
    responded: async () => {
      const playlist = await bodyOf(`${base}${MOUNT}interstitial/v0/index.m3u8`)
      const range = playlist.split("\n").find((line) => line.startsWith("#EXT-X-DATERANGE"))
      if (range === undefined) return "the playlist announces no break at all"
      for (const needed of ['CLASS="com.apple.hls.interstitial"', "X-ASSET-URI=", "START-DATE=", "ID="]) {
        if (!range.includes(needed)) return `the interstitial is missing ${needed}: ${range}`
      }
      if (range.includes("X-ASSET-LIST")) return "X-ASSET-URI and X-ASSET-LIST are mutually exclusive, and both were written"
      const plain = await bodyOf(`${base}${MOUNT}clear/v0/index.m3u8`)
      if (plain.includes("EXT-X-DATERANGE")) return "a stream with no ad decision was announced anyway"
      const segments = segmentsIn(playlist).length
      return segments === segmentsIn(plain).length
        ? null
        : `announcing a break changed the primary timeline: ${segments} segments against ${segmentsIn(plain).length}`
    },
    showed: (state) => about(state.duration, 6.08, "the announced stream")
  },
  { name: `shaka ${I_FRAMES_PLAY}`, manifest: `${base}${MOUNT}iframes/master.m3u8`, keys: false, decodes: true, responded: () => iFramesRespond("iframes", 2, true) },
  { name: `hls.js ${I_FRAMES_PLAY}`, manifest: `${base}${MOUNT}iframes/master.m3u8`, keys: false, decodes: true, player: "hls.js", responded: () => iFramesRespond("iframes", 2, true) },
  {
    name: "shaka plays, with ClearKey, an encrypted stream whose I-frame playlist addresses each key frame on the encrypted layout",
    manifest: `${base}${MOUNT}iframesdrm/master.m3u8`,
    keys: true,
    decodes: true,
    responded: () => iFramesRespond("iframesdrm", 1, false)
  },
  { ...UNANSWERED, name: `shaka ${UNANSWERED_PLAYS}` },
  { ...UNANSWERED, name: `hls.js ${UNANSWERED_PLAYS}`, player: "hls.js" },
  { ...vastCaseOf("vast", "shaka"), name: `shaka ${VAST_PLAYS}` },
  { ...vastCaseOf("vast", "hlsjs"), name: `hls.js ${VAST_PLAYS}`, player: "hls.js" },
  { ...vastCaseOf("vastdrm", "shaka-drm"), name: `shaka, with ClearKey, ${VAST_PLAYS}: encrypted, its keys cleared for the ad with METHOD=NONE and restated after it` },
  { ...playoutCaseOf("playout-dash", "manifest.mpd"), name: "shaka plays a channel played out from VOD programs as DASH, across two program boundaries and the slate of an avail" },
  { ...playoutAdCaseOf("playout-shaka", "master.m3u8"), name: `shaka ${PLAYOUT_AD_PLAYS}` },
  { ...playoutAdCaseOf("playout-hlsjs", "master.m3u8"), name: `hls.js ${PLAYOUT_AD_PLAYS}`, player: "hls.js" },
  { ...vastDashCaseOf("vast", "shaka-dash"), name: `shaka ${VAST_DASH_PLAYS}` },
  { ...vastDashCaseOf("vastdrm", "shaka-dash-drm"), name: `shaka, with ClearKey, ${VAST_DASH_PLAYS}: a clear ad Period between protected content Periods` },
  { ...playoutAdCaseOf("playout-shaka-dash", "manifest.mpd"), name: `shaka ${PLAYOUT_DASH_AD_PLAYS}` },
  {
    name: "shaka plays a stream with one mid-roll ad, across the discontinuities it was placed behind",
    manifest: `${base}/stitched/master.m3u8`,
    keys: false,
    decodes: true,
    responded: async () => {
      const playlist = await bodyOf(`${base}/stitched/v0.m3u8`)
      const breaks = playlist.match(/#EXT-X-DISCONTINUITY\b/g) ?? []
      if (breaks.length !== 2) return `the stitched playlist carries ${breaks.length} discontinuities, not the one into the ad and the one back`
      const listed = segmentsIn(playlist).length
      return listed === 6 ? null : `the stitched playlist lists ${listed} segments, not the 3 of the stream plus the 3 of the ad`
    },
    until: "(() => { const v = document.querySelector('video'); return v && v.currentTime > 3 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()",
    showed: (state) =>
      about(state.duration, 12, "the stitched stream") ??
        (state.time > AD_AT ? null : `playback stopped at ${state.time.toFixed(2)} s, before the ad at ${AD_AT} s`)
  },
  {
    name: "hls.js plays a protected stream over MPEG-TS, fetching the AES-128 key its playlist names and decrypting each segment",
    manifest: `${base}${MOUNT}aes-ts/master.m3u8`,
    player: "hls.js",
    keys: false,
    decodes: true,
    responded: async () => {
      const media = await bodyOf(`${base}${MOUNT}aes-ts/v0/index.m3u8`)
      if (media.includes("#EXT-X-MAP")) return "a TS playlist names an init segment"
      const keyLine = `#EXT-X-KEY:METHOD=AES-128,URI="${base}/keys/${hexOf(kid)}"`
      if (!media.includes(keyLine)) return `the playlist states no ${keyLine}: ${media}`
      const first = segmentsIn(media)[0]
      if (first === undefined || !first.endsWith(".ts")) return `the playlist lists no .ts segment: ${media}`
      const sealed = Buffer.from(await (await fetch(`${base}${MOUNT}aes-ts/v0/${first}`)).arrayBuffer())
      const clear = Buffer.from(await (await fetch(`${base}${MOUNT}clear-ts/v0/${first}`)).arrayBuffer())
      if (!isMpegTs(clear)) return `the clear stream's ${first} is not MPEG-TS`
      if (sealed.equals(clear)) return `the protected stream's ${first} was served clear`
      /** RFC 8216bis 5.2: with no IV attribute, the segment's media sequence number as a 128-bit big-endian IV. */
      const iv = Buffer.alloc(16)
      iv.writeBigUInt64BE(BigInt(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(media)?.[1] ?? 0), 8)
      const decipher = createDecipheriv("aes-128-cbc", key, iv)
      const opened = Buffer.concat([decipher.update(sealed), decipher.final()])
      return opened.equals(clear) ? null : `${first} decrypted under the key and its sequence-number IV is not the clear stream's ${first}`
    },
    fetched: (urls) => {
      if (!urls.includes(`${base}/keys/${hexOf(kid)}`)) return "hls.js never fetched the key the playlist names"
      return urls.some((url) => url.startsWith(`${base}${MOUNT}aes-ts/v0/`) && url.endsWith(".ts")) ? null : "hls.js fetched no .ts segment"
    },
    showed: (state) => about(state.duration, 6, "the AES-128 TS stream")
  },
  {
    name: "hls.js plays a SAMPLE-AES stream over MPEG-TS, fetching the key its playlist names and decrypting each NAL unit and AAC frame",
    manifest: `${base}${MOUNT}saes-ts/master.m3u8`,
    player: "hls.js",
    keys: false,
    decodes: true,
    responded: async () => {
      const media = await bodyOf(`${base}${MOUNT}saes-ts/v0/index.m3u8`)
      const keyLine = `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="${base}/keys/${hexOf(kid)}",IV=0x${hexOf(forSampleAes.iv)}`
      if (!media.split("\n").includes(keyLine)) return `the playlist states no ${keyLine}: ${media}`
      const first = segmentsIn(media)[0]
      if (first === undefined || !first.endsWith(".ts")) return `the playlist lists no .ts segment: ${media}`
      const sealed = Buffer.from(await (await fetch(`${base}${MOUNT}saes-ts/v0/${first}`)).arrayBuffer())
      const clear = Buffer.from(await (await fetch(`${base}${MOUNT}clear-ts/v0/${first}`)).arrayBuffer())
      if (!isMpegTs(sealed)) return `the SAMPLE-AES stream's ${first} is not a readable transport stream`
      return sealed.equals(clear) ? `the SAMPLE-AES stream's ${first} was served clear` : null
    },
    fetched: (urls) => {
      if (!urls.includes(`${base}/keys/${hexOf(kid)}`)) return "hls.js never fetched the key the playlist names"
      return urls.some((url) => url.startsWith(`${base}${MOUNT}saes-ts/v0/`) && url.endsWith(".ts")) ? null : "hls.js fetched no .ts segment"
    },
    until: "(() => { const v = document.querySelector('video'); return v && v.currentTime > 3 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()",
    showed: (state) => about(state.duration, 6, "the SAMPLE-AES TS stream") ?? (state.time > 3 ? null : `playback stopped at ${state.time.toFixed(2)} s, inside the first segment`)
  },
  {
    name: "shaka plays a stream whose source is a progressive MP4, cut into fragments as it is requested",
    manifest: `${base}${MOUNT}progressive/manifest.mpd`,
    keys: false,
    decodes: true,
    responded: async () => {
      const source = readFileSync(PROGRESSIVE)
      if (source.includes("moof") || !source.includes("mdat")) return "the source is not a progressive MP4, so this proves nothing"
      const media = await bodyOf(`${base}${MOUNT}progressive/v0/index.m3u8`)
      const listed = segmentsIn(media)
      if (listed.length !== 3) return `the progressive stream lists ${listed.length} segments, not three two-second cuts: ${media}`
      const segment = Buffer.from(await (await fetch(`${base}${MOUNT}progressive/v0/${listed[1]}`)).arrayBuffer())
      return segment.includes("moof") && segment.includes("mdat") ? null : `segment ${listed[1]} is not a fragment`
    },
    until: "(() => { const v = document.querySelector('video'); return v && v.currentTime > 3 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()",
    showed: (state) => about(state.duration, 6, "the progressive stream") ?? (state.time > 3 ? null : `playback stopped at ${state.time.toFixed(2)} s, inside the first cut`)
  },
  ...(["master.m3u8", "manifest.mpd"] as const).map((manifest): Case => ({
    name: `shaka plays the ${manifest.endsWith(".mpd") ? "DASH" : "HLS"} of a file encoded with a bug and open captions burned in and AC-3 and E-AC-3 beside AAC, showing both and taking the AAC Chrome decodes`,
    manifest: `${base}${MOUNT}mastered/${manifest}`,
    keys: false,
    decodes: true,
    responded: masteredServed,
    until: MASTERED_SHOWN,
    fetched: (urls) => {
      if (!urls.some((url) => /\/mastered\/a0\/\d+\.m4s/.test(url))) return "the player fetched none of the AAC rendition's segments"
      const dolby = urls.filter((url) => /\/mastered\/a[12]\/\d+\.m4s/.test(url))
      return dolby.length === 0 ? null : `the player fetched Dolby segments it cannot decode: ${dolby.join(", ")}`
    }
  }))
]

/**
 * dash.js 5.2.1 preloads a live MPD's next Period into the SourceBuffers of the one playing as soon as it counts that
 * one buffered, which it does a segment early. Its last segment then lands on the next Period's timeline, or the next
 * Period's init goes in while the element waits at the edge, and Chrome does not resume it. docs/findings.md has the runs.
 */
const DASHJS_PRELOAD = "https://github.com/Dash-Industry-Forum/dash.js/blob/v5.2.1/src/streaming/controllers/StreamController.js#L825-L833"

/** That defect, when a run stopped where dash.js's page recorded it; `null` when it did not. */
const preloadStallOf = ({ preloaded, time }: State) =>
  preloaded === null || Math.abs(time - preloaded.at) > 0.05 ? null : `dash.js stalled where ${preloaded.what} (${DASHJS_PRELOAD})`

/**
 * Every shaka DASH row dash.js plays as it stands, and the ad rows under sessions of dash.js's own, since the ad server is
 * sent each session's impression and complete once.
 */
const DASHJS_CASES: ReadonlyArray<Case> = [
  ...CASES.filter((each) => each.player === undefined && each.manifest.includes(".mpd") && !each.manifest.includes("sessionId=")).map(underDashjs),
  { ...vastDashCaseOf("vast", "dashjs-dash"), name: `dash.js ${VAST_DASH_PLAYS}`, player: "dash.js" },
  { ...playoutAdCaseOf("playout-dashjs-dash", "manifest.mpd"), name: `dash.js ${PLAYOUT_DASH_AD_PLAYS}`, player: "dash.js" }
]

const stateOf = (tab: Page) =>
  // SAFETY: the expression below builds exactly this record, and the page is this script's own.
  tab.evaluate(`(() => {
    const v = document.querySelector('video')
    return { error: window.playback?.error ?? null, rebuffers: window.playback?.rebuffers ?? 0, frames: v.getVideoPlaybackQuality().totalVideoFrames, dropped: v.getVideoPlaybackQuality().droppedVideoFrames, time: v.currentTime, duration: v.duration, preloaded: window.playback?.preloaded ?? null }
  })()`) as Promise<State>

/** Long enough for several pushes, so the window slides past more than one eviction while the player runs. */
const LIVE_SECONDS = 14

const publisher = publisherAt(`${base}/ingest`)
const pushObject = publisher.push
const pushSegment = publisher.segment

/** Pushes a case makes while a player runs: the first that fails is the case's failure, ahead of what the player then reports. */
const backgroundPushes = () => {
  let failure: string | null = null
  return {
    pushed: (pushing: Promise<void>) =>
      pushing.catch((error: Error) => {
        failure ??= `a background push failed: ${error.message}`
      }),
    failure: () => failure
  }
}

/** Where the window starts: the HLS media sequence, and the MPD's start number, are the same count. */
const mediaSequenceOf = async (channel: string) =>
  Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(await bodyOf(`${base}${MOUNT}${channel}/v0/index.m3u8`))?.[1] ?? 0)

/**
 * Epoch seconds the channel's presentation time 0 falls on, read from the manifest rather than the
 * wall clock: it is the same instant the MPD publishes to players, so a `start` derived from it requests
 * exactly what the manifest says is there.
 */
const epochZeroOf = async (channel: string) => {
  const stated = /availabilityStartTime="([^"]+)"/.exec(await bodyOf(`${base}${MOUNT}${channel}/manifest.mpd`))?.[1]
  return stated === undefined ? Number.NaN : Date.parse(stated) / 1000
}

/** Absent means 1: `startNumber` is a schema default, so a serializer that omits it still means one. */
const startNumberOf = async (channel: string, query = "") =>
  Number(/startNumber="(\d+)"/.exec(await bodyOf(`${base}${MOUNT}${channel}/manifest.mpd${query}`))?.[1] ?? 1)

interface LiveCase {
  readonly name: string
  readonly channel: string
  /** Resolved after the window is filled, so a case may derive its query from the manifest itself. */
  readonly manifest: (channel: string) => Promise<string>
  readonly edgeOf: (channel: string) => Promise<number>
  readonly player?: "dash.js"
}

const hlsSequenceOf = async (channel: string) =>
  Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(await bodyOf(`${base}${MOUNT}${channel}/stream_0/index.m3u8`))?.[1] ?? 0)

/** A channel pushed as HLS, read back by the receiver into the window a CMAF push builds and re-packaged by the origin. */
const HLS_PUSHED: ReadonlyArray<LiveCase> = [
  {
    name: "shaka plays a channel ffmpeg pushes as HLS over PUT, re-packaged as HLS, and keeps playing across evictions",
    channel: "chlsin",
    manifest: async (channel) => `${base}${MOUNT}${channel}/master.m3u8`,
    edgeOf: hlsSequenceOf
  },
  {
    name: "shaka plays a channel ffmpeg pushes as HLS over PUT, re-packaged as DASH, and keeps playing across evictions",
    channel: "chlsindash",
    manifest: async (channel) => `${base}${MOUNT}${channel}/manifest.mpd`,
    edgeOf: hlsSequenceOf
  }
]

const LIVE: ReadonlyArray<LiveCase> = [
  {
    name: "shaka plays a live HLS channel a publisher is pushing, and keeps playing across evictions",
    channel: "chls",
    manifest: async (channel) => `${base}${MOUNT}${channel}/master.m3u8`,
    edgeOf: mediaSequenceOf
  },
  {
    name: "shaka plays a live DASH channel a publisher is pushing, and keeps playing across evictions",
    channel: "cdash",
    manifest: async (channel) => `${base}${MOUNT}${channel}/manifest.mpd`,
    edgeOf: startNumberOf
  },
  {
    /**
     * The manifest lists less than the channel retains, which is what leaves room behind it for a
     * `start` request. A player is the check that matters here: shaka validates an MPD's
     * `timeShiftBufferDepth` against the timeline it was given, so a manifest promising depth it does
     * not list fails here rather than in a unit test.
     */
    name: "shaka plays a channel whose manifest lists four seconds of a six-second window",
    channel: "cdvr",
    manifest: async (channel) => `${base}${MOUNT}${channel}/manifest.mpd?${SETTINGS_PARAM}=manifest_window_seconds:4`,
    edgeOf: (channel) => startNumberOf(channel, `?${SETTINGS_PARAM}=manifest_window_seconds:4`)
  },
  {
    /**
     * A startover request: `start` is an epoch second, so requesting from the channel's own presentation
     * time 0 reaches as far back as the window retained rather than as far as a manifest lists.
     */
    name: "shaka plays a startover range requested by the wall clock the manifest publishes",
    channel: "cover",
    manifest: async (channel) => `${base}${MOUNT}${channel}/manifest.mpd?start=${Math.floor(await epochZeroOf(channel))}`,
    edgeOf: startNumberOf
  }
]

/** The window filled with CMAF pushes, then a segment pushed every segment length until the returned stop. */
const pushingCmaf = async (each: LiveCase) => {
  await pushObject(each.channel, "v0/init.cmfv", VIDEO_INIT)
  for (let n = 0; n < WINDOW_SEGMENTS; n++) {
    if (each.player === "dash.js") await sleep(SEGMENT_SECONDS * 1000)
    await pushSegment(each.channel, n)
  }
  let next = WINDOW_SEGMENTS
  const pushes = backgroundPushes()
  const publisher = setInterval(() => void pushes.pushed(pushSegment(each.channel, next++)), SEGMENT_SECONDS * 1000)
  return () => {
    clearInterval(publisher)
    return pushes.failure()
  }
}

/** How long ffmpeg pushes for: past the window filling and the player watching, so it never ends while watched. */
const HLS_PUSH_SECONDS = 60

/**
 * ffmpeg pushing two variants of muxed H.264 and AAC in real time as `-f hls -method PUT`, MPEG-TS segments its
 * playlists list and then `DELETE`, at the receiver: HLS ingest as an encoder sends it, not as a fixture replays it.
 */
const pushingHls = async (each: LiveCase) => {
  const ffmpeg = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", "testsrc=size=320x180:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", String(HLS_PUSH_SECONDS),
    "-map", "0:v", "-map", "1:a", "-map", "0:v", "-map", "1:a", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast",
    "-g", "50", "-keyint_min", "50", "-sc_threshold", "0", "-b:v:0", "400k", "-s:v:1", "160x90", "-b:v:1", "150k", "-c:a", "aac", "-b:a", "64k", "-ac", "2",
    "-f", "hls", "-hls_time", String(SEGMENT_SECONDS), "-hls_list_size", "4", "-hls_flags", "delete_segments+program_date_time+independent_segments",
    "-method", "PUT", "-http_persistent", "1", "-master_pl_name", "master.m3u8", "-var_stream_map", "v:0,a:0 v:1,a:1",
    "-hls_segment_filename", `${base}/ingest/${each.channel}/stream_%v_%05d.ts`, `${base}/ingest/${each.channel}/stream_%v.m3u8`
  ], { stdio: "ignore" })
  const listed = await until(async () => (await fetch(`${base}${MOUNT}${each.channel}/stream_0/index.m3u8`)).ok && (await each.edgeOf(each.channel)) >= WINDOW_SEGMENTS, { timeoutMs: 30_000, everyMs: 500 })
  if (!listed) {
    ffmpeg.kill()
    throw new Error(`${each.channel} listed nothing re-packaged within 30 s of ffmpeg pushing`)
  }
  return () => {
    ffmpeg.kill()
    return null
  }
}

/**
 * Fills the channel's window, plays it, and keeps pushing while the player runs. A window pushed at once runs ahead
 * of the wall clock the channel's `availabilityStartTime` starts at, so the segments a four-second manifest lists are
 * not yet available by its own timing; shaka plays them, and dash.js, which holds to that timing, waits for a window
 * that never reaches them. dash.js's channel is filled as an encoder fills one, a segment once its media has elapsed.
 */
const runLive = async (each: LiveCase, publishing: (each: LiveCase) => Promise<() => string | null>) => {
  const stop = await publishing(each)
  const first = await each.edgeOf(each.channel)
  let reason: string | null = null
  let before: State | undefined
  let after: State | undefined
  let last = first
  try {
    const manifest = await each.manifest(each.channel)
    await watched(browser, `${base}/${pageOf(each.player)}?manifest=${encodeURIComponent(manifest)}&keys=0`, async (tab, started) => {
      before = await stateOf(tab)
      await sleep(LIVE_SECONDS * 1000)
      after = await stateOf(tab)
      last = await each.edgeOf(each.channel)
      const decoded = (state: State) => state.frames - state.dropped
      if (!started || after.error !== null) reason = `the player reported ${after.error ?? "nothing playing"}`
      else if (last <= first) reason = `the window never advanced: its media sequence is still ${last}`
      else if (decoded(after) <= decoded(before)) reason = `playback stopped: ${decoded(before)} frames decoded, then ${decoded(after)}`
      else if (after.time <= before.time) reason = `the player did not advance past ${before.time.toFixed(2)} s`
    })
  } catch (error) {
    reason = String(error)
  } finally {
    reason = stop() ?? reason
  }
  return check(each.name, async () => [
    reason === null,
    `window ${first} -> ${last} (${last - first} evicted while playing), frames ${before?.frames ?? 0} -> ${after?.frames ?? 0}, currentTime ${
      (before?.time ?? 0).toFixed(2)
    }s -> ${(after?.time ?? 0).toFixed(2)}s, rebuffers ${after?.rebuffers ?? 0}${reason === null ? "" : ` | ${reason}`}`
  ])
}

/** Segments the publisher pushes past the window it starts with before the avail opens, so a player joins ahead of it. */
const AVAIL_AFTER = 2

/** A live channel an ad is spliced into, and how its publisher pushes: whole segments, or a low-latency one's chunks. */
interface LiveAd {
  readonly name: string
  readonly channel: string
  readonly page: "play" | "play-hls"
  readonly manifest: string
  readonly chunked: boolean
}

const LIVE_AD_PLAYS = "a VAST-decided ad spliced into a live channel a publisher is pushing, then the channel again, and the ad server is sent the impression and complete once"

const LIVE_ADS: ReadonlyArray<LiveAd> = [
  { name: `shaka plays ${LIVE_AD_PLAYS}`, channel: "cadshaka", page: "play", manifest: "master.m3u8", chunked: false },
  { name: `hls.js plays ${LIVE_AD_PLAYS}`, channel: "cadhlsjs", page: "play-hls", manifest: "master.m3u8", chunked: false },
  {
    name: `shaka plays a low-latency DASH channel's avail as ${LIVE_AD_PLAYS.slice(2)}, its picture never frozen a second across either Period boundary`,
    channel: "cadll",
    page: "play",
    manifest: "manifest.mpd",
    chunked: true
  }
]

/**
 * Pushes a low-latency segment as its publisher grows it: its first chunk, then the rest, each when its media has
 * elapsed, so the channel keeps to the wall clock a low-latency player measures its latency against.
 */
const chunkedPublisher = (channel: string, from: number, pushes: ReturnType<typeof backgroundPushes>) => {
  let publishing = true
  const running = (async () => {
    for (let n = from; publishing; n++) {
      for (let chunks = 1; chunks <= CHUNKS_PER_SEGMENT && publishing; chunks++) {
        await pushes.pushed(pushChunked(channel, n, chunks))
        await sleep(SEGMENT_SECONDS * 1000)
      }
    }
  })()
  return async () => {
    publishing = false
    await running
  }
}

/** A freeze a viewer sees: longer than shaka's own pause while it switches Period, which is a frame or two. */
const STALL_SECONDS = 1

/** The longest the picture stood still over `ms`, sampled every 250 ms: what a viewer sees, where `waiting` also counts the player's own sub-second switches. */
const longestStall = async (tab: Page, ms: number) => {
  let longest = 0
  let since = performance.now()
  let last = (await stateOf(tab)).time
  for (const until = performance.now() + ms; performance.now() < until;) {
    await sleep(250)
    const { time } = await stateOf(tab)
    if (time > last + 0.05) since = performance.now()
    longest = Math.max(longest, (performance.now() - since) / 1000)
    last = time
  }
  return longest
}

/**
 * A pushed channel with an avail `AVAIL_AFTER` segments past its first window, which `vastBreaks` fills for the
 * viewer's session: the player plays into the conformed ad and back to the channel's own segments, and the ad
 * server is sent the impression and complete once. A low-latency channel's player must not freeze across it; its
 * avail opens on a segment boundary, as a splice-conditioned encoder cuts one at the splice point, since a player
 * reads a growing segment to its end before it requests the next (DASH-IF Low-latency Modes 9.X.5 6).
 */
const runLiveAd = async ({ channel, chunked, manifest, name, page }: LiveAd) => {
  const segmentSeconds = chunked ? SEGMENT_SECONDS * CHUNKS_PER_SEGMENT : SEGMENT_SECONDS
  const warm = await conformedAd(channel)
  await pushObject(channel, "v0/init.cmfv", VIDEO_INIT)
  for (let n = 0; n < WINDOW_SEGMENTS; n++) await (chunked ? pushChunked(channel, n, CHUNKS_PER_SEGMENT) : pushSegment(channel, n))
  liveAvails.set(channel, (await epochZeroOf(channel)) + (WINDOW_SEGMENTS + AVAIL_AFTER) * segmentSeconds)
  const urls: Array<string> = []
  let next = WINDOW_SEGMENTS
  const pushes = backgroundPushes()
  const interval = chunked ? undefined : setInterval(() => void pushes.pushed(pushSegment(channel, next++)), SEGMENT_SECONDS * 1000)
  const stopChunks = chunked ? chunkedPublisher(channel, WINDOW_SEGMENTS, pushes) : undefined
  let reason = warm
  let before: State | undefined
  let after: State | undefined
  let stalled = 0
  try {
    if (reason === null) {
      const url = `${base}/${page}?manifest=${encodeURIComponent(`${base}${MOUNT}${channel}/${manifest}?sessionId=${channel}`)}&keys=0`
      await watched(browser, url, async (tab, started) => {
        before = await stateOf(tab)
        stalled = await longestStall(tab, (AVAIL_AFTER * segmentSeconds + LIVE_AVAIL_SECONDS + 4 * segmentSeconds) * 1000)
        after = await stateOf(tab)
        if (!started || after.error !== null) reason = `the player reported ${after.error ?? "nothing playing"}`
        else if (after.time <= before.time + LIVE_AVAIL_SECONDS) reason = `the player advanced from ${before.time.toFixed(2)} s only to ${after.time.toFixed(2)} s`
        else if (chunked && stalled >= STALL_SECONDS) reason = `the picture froze for ${stalled.toFixed(2)} s while the player crossed the ad`
        else reason = resumedAfterAd(urls, channel) ?? adPlayedFor(urls, channel)
      }, { opened: (tab) => void tab.on("response", (response) => void urls.push(response.url())) })
    }
  } catch (error) {
    reason = String(error)
  } finally {
    clearInterval(interval)
    await stopChunks?.()
    liveAvails.delete(channel)
    reason = pushes.failure() ?? reason
  }
  return check(name, async () => [
    reason === null,
    `currentTime ${(before?.time ?? 0).toFixed(2)}s -> ${(after?.time ?? 0).toFixed(2)}s, frames ${after?.frames ?? 0}, rebuffers ${after?.rebuffers ?? 0}, longest freeze ${stalled.toFixed(2)}s, ad segments fetched ${
      urls.filter((url) => url.includes(AD_STREAM) && url.includes(".m4s")).length
    }${reason === null ? "" : ` | ${reason}`}`
  ])
}

/** What a viewer of a reconnecting channel is checked against: a player that never stops at the new timeline. */
interface ReconnectCase {
  readonly name: string
  readonly channel: string
  readonly page: PlayerPage
  readonly manifest: string
}

const RECONNECTS: ReadonlyArray<ReconnectCase> = [
  { name: "shaka plays a live DASH channel across a publisher reconnecting with its timeline back at zero", channel: "crdash", page: "play", manifest: "manifest.mpd" },
  { name: "shaka plays a live HLS channel across a publisher reconnecting with its timeline back at zero", channel: "crhls", page: "play", manifest: "master.m3u8" },
  { name: "hls.js plays a live HLS channel across a publisher reconnecting with its timeline back at zero", channel: "crhlsjs", page: "play-hls", manifest: "master.m3u8" },
  { name: "dash.js plays a live DASH channel across a publisher reconnecting with its timeline back at zero", channel: "crdashjs", page: "play-dashjs", manifest: "manifest.mpd" }
]

/** Seconds of the old session played before the publisher reconnects, and of the new one after. */
const BEFORE_RECONNECT = 6
const AFTER_RECONNECT = 20
/** The last seconds of that, over which the player must still be advancing. */
const STILL_PLAYING = 6

/**
 * The publisher pushes the init again and a timeline from zero under new names, as `beeframe/encoder/Live` does
 * when it is called again on a channel. The player must reach the new Period or discontinuity and keep presenting:
 * past everything it had buffered of the old session, and still advancing at the end.
 */
const runReconnect = async (each: ReconnectCase) => {
  await pushObject(each.channel, "v0/init.cmfv", VIDEO_INIT)
  for (let n = 0; n < WINDOW_SEGMENTS; n++) await pushSegment(each.channel, n)
  let next = WINDOW_SEGMENTS
  let restarted = false
  const pushes = backgroundPushes()
  const timer = setInterval(() => {
    const n = next++
    void pushes.pushed(restarted ? publisher.session(each.channel, "2", n) : pushSegment(each.channel, n))
  }, SEGMENT_SECONDS * 1000)
  let reason: string | null = null
  const states: Array<State> = []
  try {
    await watched(browser, `${base}/${each.page}?manifest=${encodeURIComponent(`${base}${MOUNT}${each.channel}/${each.manifest}`)}&keys=0`, async (tab, started) => {
      await sleep(BEFORE_RECONNECT * 1000)
      const reconnected = await stateOf(tab)
      await pushObject(each.channel, "v0/init.cmfv", VIDEO_INIT)
      restarted = true
      next = 0
      await sleep((AFTER_RECONNECT - STILL_PLAYING) * 1000)
      const later = await stateOf(tab)
      await sleep(STILL_PLAYING * 1000)
      const last = await stateOf(tab)
      states.push(reconnected, later, last)
      const decoded = (state: State) => state.frames - state.dropped
      if (!started || last.error !== null) reason = `the player reported ${last.error ?? "nothing playing"}`
      else if (last.time < reconnected.time + 2 * WINDOW_SEGMENTS * SEGMENT_SECONDS) reason = `the player stopped at ${last.time.toFixed(2)} s, short of the new timeline`
      else if (last.time <= later.time || decoded(last) <= decoded(later)) reason = `playback stopped after the reconnect: ${later.time.toFixed(2)} s then ${last.time.toFixed(2)} s`
    })
  } catch (error) {
    reason = String(error)
  } finally {
    clearInterval(timer)
    reason = pushes.failure() ?? reason
  }
  return check(each.name, async () => [
    reason === null,
    `currentTime ${states.map((state) => `${state.time.toFixed(2)}s`).join(" -> ")}, frames ${states.map((state) => state.frames).join(" -> ")}, errors ${states.at(-1)?.error ?? "none"}${reason === null ? "" : ` | ${reason}`}`
  ])
}

/** A viewer of a channel whose publishing fails partway, checked against a player that is still presenting at the end. */
interface InterruptedCase {
  readonly name: string
  readonly channel: string
  readonly page: PlayerPage
  readonly manifest: string
}

const playersOf =(what: string, channel: string): ReadonlyArray<InterruptedCase> => [
  { name: `shaka plays a live DASH channel across ${what}`, channel: `${channel}dash`, page: "play", manifest: "manifest.mpd" },
  { name: `shaka plays a live HLS channel across ${what}`, channel: `${channel}hls`, page: "play", manifest: "master.m3u8" },
  { name: `hls.js plays a live HLS channel across ${what}`, channel: `${channel}hlsjs`, page: "play-hls", manifest: "master.m3u8" },
  { name: `dash.js plays a live DASH channel across ${what}`, channel: `${channel}dashjs`, page: "play-dashjs", manifest: "manifest.mpd" }
]

/** Seconds a player watches once media is pushed again: past the failover bound and the segments it brings, and then some. */
const AFTER_FAILURE = 24

/**
 * Plays `each` while `pushed(n)` publishes segment `n` every segment's length, failing `BEFORE_RECONNECT` seconds
 * into playback, and watches `watching` seconds more; the player must report no error, have played past what the
 * publisher missed, `watching` less `AFTER_FAILURE` seconds of it, and still be presenting over the last
 * `STILL_PLAYING` of them.
 */
const runInterrupted = async (
  each: InterruptedCase,
  watching: number,
  prepare: () => Promise<void>,
  pushed: (n: number, failed: boolean) => Promise<void>
) => {
  await prepare()
  for (let n = 0; n < WINDOW_SEGMENTS; n++) await pushed(n, false)
  let next = WINDOW_SEGMENTS
  let failed = false
  const pushes = backgroundPushes()
  const timer = setInterval(() => void pushes.pushed(pushed(next++, failed)), SEGMENT_SECONDS * 1000)
  let reason: string | null = null
  const states: Array<State> = []
  try {
    await watched(browser, `${base}/${each.page}?manifest=${encodeURIComponent(`${base}${MOUNT}${each.channel}/${each.manifest}`)}&keys=0`, async (tab, started) => {
      await sleep(BEFORE_RECONNECT * 1000)
      const failing = await stateOf(tab)
      states.push(failing)
      failed = true
      await sleep((watching - STILL_PLAYING) * 1000)
      const later = await stateOf(tab)
      await sleep(STILL_PLAYING * 1000)
      const last = await stateOf(tab)
      states.push(later, last)
      const decoded = (state: State) => state.frames - state.dropped
      if (!started || last.error !== null) reason = `the player reported ${last.error ?? "nothing playing"}`
      else if (last.time < failing.time + watching - AFTER_FAILURE) reason = `the player stopped at ${last.time.toFixed(2)} s, short of where the media resumed`
      else if (last.time <= later.time || decoded(last) <= decoded(later)) reason = `playback stopped after the failure: ${later.time.toFixed(2)} s then ${last.time.toFixed(2)} s`
    })
  } catch (error) {
    reason = String(error)
  } finally {
    clearInterval(timer)
    reason = pushes.failure() ?? reason
  }
  return check(each.name, async () => [
    reason === null,
    `currentTime ${states.map((state) => `${state.time.toFixed(2)}s`).join(" -> ")}, frames ${states.map((state) => state.frames).join(" -> ")}, rebuffers ${states.at(-1)?.rebuffers ?? 0}, errors ${states.at(-1)?.error ?? "none"}${reason === null ? "" : ` | ${reason}`}`
  ])
}

/**
 * Two pipelines push the channel, the backup a segment behind, and pipeline 0 dies. Once it has been silent for
 * `FAILOVER_SEGMENTS` segments the channel serves pipeline 1 from the segment after pipeline 0's last, on the same
 * timeline: no Period and no discontinuity.
 */
const runFailover = (each: InterruptedCase) =>
  runInterrupted(
    each,
    AFTER_FAILURE,
    async () => {
      await pushObject(`${each.channel}~0`, "v0/init.cmfv", VIDEO_INIT)
      await pushObject(`${each.channel}~1`, "v0/init.cmfv", VIDEO_INIT)
    },
    async (n, failed) => {
      if (!failed) await pushSegment(`${each.channel}~0`, n)
      if (n > 0) await pushSegment(`${each.channel}~1`, n - 1)
    }
  )

/** Seconds a publisher cannot reach the origin: longer than the window, and than `JUMP_SECONDS`. */
const OUTAGE_SECONDS = 24

/**
 * The publisher cannot reach the origin for `OUTAGE_SECONDS`, then resumes at the live edge on the same timeline,
 * skipping what it could not deliver, as MediaLive does: a hole in the timeline, which DASH fills with the channel's
 * `SLATE` by the wall clock, a Period a pass, and follows with a Period opening where the media resumes, on the same
 * sample timeline.
 */
const runHole = (each: InterruptedCase) => {
  let resumesAt: number | null = null
  return runInterrupted(
    each,
    OUTAGE_SECONDS + AFTER_FAILURE,
    () => pushObject(each.channel, "v0/init.cmfv", VIDEO_INIT),
    async (n, failed) => {
      if (!failed) return pushSegment(each.channel, n)
      resumesAt ??= n + OUTAGE_SECONDS / SEGMENT_SECONDS
      if (n >= resumesAt) await pushSegment(each.channel, n)
    }
  )
}

/**
 * A publisher that writes each segment in two chunks: the same object name, re-PUT as it grows, which
 * is what makes a channel low-latency. Chunk `i` carries the two seconds starting at `i * 2`.
 */
const CHUNKS_PER_SEGMENT = 2

const pushChunked = (channel: string, n: number, chunks: number, per = CHUNKS_PER_SEGMENT) => publisher.chunked(channel, n, chunks, per)

const hintIn = (playlist: string) => {
  const found = /#EXT-X-PRELOAD-HINT:TYPE=PART,URI="([^"]+)",BYTERANGE-START=(\d+)/.exec(playlist)
  return found === null ? null : { uri: found[1]!, start: Number(found[2]) }
}

const rangeBytes = async (url: string, from: number, to: number | null) => {
  const response = await fetch(url, { headers: { range: `bytes=${from}-${to === null ? "" : to}` } })
  return new Uint8Array(await response.arrayBuffer())
}

interface Thumbnail {
  readonly uri: string
  readonly positionX: number
  readonly positionY: number
  readonly width: number
  readonly height: number
}

type TrickPlayer = keyof typeof THUMBNAIL_LOOKUP

/** Per player: its page, the end of what it seeks over, and a function from a time to the thumbnail it finds there. */
const THUMBNAIL_LOOKUP = {
  shaka: {
    page: "play",
    end: "window.player.seekRange().end",
    at: `async (time) => {
      const [track] = window.player.getImageTracks()
      const thumbnail = track === undefined ? null : await window.player.getThumbnails(track.id, time)
      return thumbnail && { uri: thumbnail.uris[0], positionX: thumbnail.positionX, positionY: thumbnail.positionY, width: thumbnail.width, height: thumbnail.height }
    }`
  },
  "dash.js": {
    page: "play-dashjs",
    end: "window.player.duration()",
    at: `(time) => new Promise((found) => window.player.provideThumbnail(time, (thumbnail) =>
      found(thumbnail && { uri: thumbnail.url, positionX: thumbnail.x, positionY: thumbnail.y, width: thumbnail.width, height: thumbnail.height })))`
  }
} satisfies Record<string, { readonly page: PlayerPage; readonly end: string; readonly at: string }>

/**
 * Trick play from `writeThumbnails`, end to end: the image playlist and the image adaptation set list
 * the sheets it wrote with its grid, the origin serves those bytes, and shaka, playing the stream, maps
 * the middle of every tile's time, each cell of the partial last sheet among them, to the sheet and cell the
 * generator drew that time's frame in. A cell is checked by position and by its pixels, which must be nearer
 * the frame `writeThumbnails` drew alone for that time than any other tile's. Tiles span the video, first frame to
 * last, so every one is inside what shaka seeks over: the video ends where the seek range does, at the MPD's 6.08 s
 * on the media timeline, and at 6.0 s in HLS, whose presentation starts at the video's first segment.
 */
const runGeneratedTrickPlay = async (manifest: string, player: TrickPlayer) => {
  const name = `${player} plays the ${manifest.endsWith(".mpd") ? "DASH" : "HLS"} of a VOD whose trick-play sheets writeThumbnails made, and finds every tile where it was drawn`
  const { at, end, page } = THUMBNAIL_LOOKUP[player]
  const failed = (why: string) => check(name, async () => [false, why])
  const stream = `${base}${MOUNT}generated`
  if (GENERATED.sheets !== 2) return failed(`writeThumbnails wrote ${GENERATED.sheets} sheets over the 6.0 s video, not 2`)
  if (GENERATED_TILES.length !== 12) return failed(`writeThumbnails wrote ${GENERATED_TILES.length} tiles over the 6.0 s video, not 12`)
  const master = await bodyOf(`${stream}/master.m3u8`)
  const image = master.split("\n").find((line) => line.startsWith("#EXT-X-IMAGE-STREAM-INF:")) ?? ""
  if (!image.includes("RESOLUTION=160x90") || !image.includes(`BANDWIDTH=${GENERATED.bandwidth}`)) return failed(`the master's image stream is ${image}`)
  const playlist = await bodyOf(`${stream}/thumbs/index.m3u8`)
  const listed = playlist.split("\n").filter((line) => line.endsWith(".jpg"))
  if (listed.join(",") !== "1.jpg,2.jpg") return failed(`the image playlist lists ${listed.join(",")}`)
  if (playlist.split("#EXT-X-TILES:RESOLUTION=160x90,LAYOUT=5x2,DURATION=0.5").length !== 3) return failed(`the image playlist's tiles are not the grid written:\n${playlist}`)
  const extinfs = playlist.split("\n").filter((line) => line.startsWith("#EXTINF:")).map((line) => Number(line.slice(8, -1)))
  if (extinfs.join(",") !== "5,1") return failed(`the image playlist's sheets last ${extinfs.join(", ")} s, not 5 and the 1 the last covers of the video`)
  const mpd = await bodyOf(`${stream}/manifest.mpd`)
  if (!mpd.includes('media="thumbs/$Number$.jpg"') || !mpd.includes('<S t="80" d="5000" r="1"/>')) return failed("the image adaptation set addresses its sheets otherwise than as two whole 5 s $Number$ tiles from the video's 0.08 s")
  if (!mpd.includes('width="800" height="180"') || !mpd.includes('value="5x2"')) return failed("the image adaptation set states another grid")
  for (const n of [1, 2]) {
    const bytes = new Uint8Array(await (await fetch(`${stream}/thumbs/${n}.jpg`)).arrayBuffer())
    if (Buffer.compare(bytes, GENERATED_SHEETS.get(n)!) !== 0) return failed(`sheet ${n} is not the bytes writeThumbnails wrote`)
    if (await probeImage(bytes) !== "800x180") return failed(`sheet ${n} is not 800x180`)
  }
  if ((await fetch(`${stream}/thumbs/3.jpg`)).status !== 404) return failed("a sheet past the last one is served")

  return watched(browser, `${base}/${page}?manifest=${encodeURIComponent(`${stream}/${manifest}`)}&keys=0`, async (tab, played) => {
    const state = await stateOf(tab)
    if (!played || state.error !== null) return failed(`${player} did not play: ${state.error ?? "no progress"}`)
    const seekable = await tab.evaluate<number>(end)
    const videoAt = seekable - 6
    if (videoAt < -0.001) return failed(`${player} seeks only to ${seekable} s, short of the 6.0 s video the tiles span`)
    const times = GENERATED_TILES.map((_, tile) => videoAt + tile * 0.5 + 0.25)
    const found = await tab.evaluate<ReadonlyArray<Thumbnail | null>>(`Promise.all(${JSON.stringify(times)}.map(${at}))`)
    const tiles = await Promise.all(GENERATED_TILES.map((bytes) => pixelsOf(bytes, 0, 0)))
    const differences: Array<number> = []
    for (const [tile, time] of times.entries()) {
      const cell = tile % 10
      const sheet = Math.floor(tile / 10) + 1
      const expected = { sheet: `thumbs/${sheet}.jpg`, positionX: (cell % 5) * 160, positionY: Math.floor(cell / 5) * 90 }
      const thumbnail = found[tile]
      if (thumbnail == null) return failed(`${player} has no thumbnail at ${time} s`)
      const right = thumbnail.uri.endsWith(expected.sheet) && thumbnail.positionX === expected.positionX && thumbnail.positionY === expected.positionY &&
        thumbnail.width === 160 && thumbnail.height === 90
      if (!right) return failed(`at ${time} s ${player} draws ${JSON.stringify(thumbnail)}, not tile ${tile}: ${JSON.stringify(expected)}`)
      const crop = await pixelsOf(GENERATED_SHEETS.get(sheet)!, thumbnail.positionX, thumbnail.positionY)
      const nearness = tiles.map((pixels) => meanDifference(crop, pixels))
      const nearest = nearness.indexOf(Math.min(...nearness))
      if (nearest !== tile) return failed(`at ${time} s ${player}'s cell shows tile ${nearest}'s frame, not tile ${tile}'s: ${nearness.map((each) => each.toFixed(1)).join(", ")}`)
      differences.push(nearness[tile]!)
    }
    return check(name, async () => [
      true,
      times.map((time, at) => `${time.toFixed(2)}s -> ${found[at]!.uri.split("/").slice(-2).join("/")} @${found[at]!.positionX},${found[at]!.positionY} Δ${differences[at]!.toFixed(1)}`).join(", ")
    ])
  })
}

/**
 * Trick play on a channel, which a stream cannot prove: the sheets a channel publishes are the whole
 * ones its media reaches and its window still retains, so the listing has to move while nothing writes
 * any state. What is checked is that arithmetic against a real ingest window — that it advances, that
 * it stays bounded by what the channel retains, and that the playlist never ends.
 */
const runLiveTrickPlay = async () => {
  const channel = "cthumbs"
  const name = "a channel's trick-play window advances with its media and stays inside what it retains"
  await pushObject(channel, "v0/init.cmfv", VIDEO_INIT)
  for (let n = 0; n < WINDOW_SEGMENTS; n++) await pushSegment(channel, n)
  const at = `${base}${MOUNT}${channel}/thumbs/index.m3u8`
  const sheetsIn = (text: string) => text.split("\n").filter((line) => line.endsWith(".jpg"))
  const sequenceIn = (text: string) => Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0)
  /** The newest sheet the channel publishes: the last one listed. */
  const edgeIn = (text: string) => Number(sheetsIn(text).at(-1)?.replace(".jpg", "") ?? 0)

  const pushes = backgroundPushes()
  const failed = (why: string) => check(name, async () => [false, pushes.failure() ?? why])
  /** The window follows published media, so it only moves while a publisher is still pushing. */
  let next = WINDOW_SEGMENTS
  const publisher = setInterval(() => void pushes.pushed(pushSegment(channel, next++)), SEGMENT_SECONDS * 1000)
  try {
    return await observed()
  } finally {
    clearInterval(publisher)
  }

  async function observed() {
  const first = await bodyOf(at)
  if (first.includes("#EXT-X-ENDLIST")) return failed("a channel's trick-play playlist must never end")
  if (!first.includes("#EXT-X-IMAGES-ONLY")) return failed("the playlist does not say its segments are images")
  if (sheetsIn(first).length === 0) return failed("the channel publishes no complete sheet yet")

  /**
   * Waited for rather than slept through: eviction needs the channel to publish more media than it
   * retains, and how long that takes is a function of the window size, not a number to guess. A fixed
   * sleep proved the edge moving and read as if it had proved eviction too.
   */
  let later = first
  await until(async () => {
    later = await bodyOf(at)
    return sequenceIn(later) > sequenceIn(first)
  }, { timeoutMs: 30_000, everyMs: 500 })
  /**
   * The edge, not the media sequence. The first sheet only moves once one has aged out, so a channel
   * that has published less than it retains advances at the far end while `EXT-X-MEDIA-SEQUENCE` stays
   * where it was, which is exactly what a media playlist does.
   */
  const moved = edgeIn(later) - edgeIn(first)
  if (moved < 1) {
    const media = await bodyOf(`${base}${MOUNT}${channel}/v0/index.m3u8`)
    return failed(`window stuck at ${sequenceIn(first)}
FIRST:
${first}
LATER:
${later}
MEDIA:
${media}`)
  }

  const listed = sheetsIn(later)
  /** `windowSeconds` of retention over two-second sheets is what bounds the listing. */
  const retained = Math.ceil(WINDOW_SECONDS / 2) + 1
  if (listed.length > retained) return failed(`${listed.length} sheets listed, more than the ${retained} the window retains`)
  if (sequenceIn(later) <= sequenceIn(first)) {
    return failed(`nothing was evicted: the first sheet stayed at ${sequenceIn(first)} while the edge reached ${edgeIn(later)}`)
  }
  const evicted = await fetch(`${base}${MOUNT}${channel}/thumbs/${sequenceIn(later) - 1}.jpg`)
  if (evicted.status !== 404) return failed(`an evicted sheet responded ${evicted.status}, not 404`)

  const sheet = await fetch(`${base}${MOUNT}${channel}/thumbs/${edgeIn(later)}.jpg`)
  if (!sheet.ok) return failed(`a sheet inside the window responded ${sheet.status}`)
  if (sheet.headers.get("content-type") !== "image/jpeg") return failed(`a sheet responded ${sheet.headers.get("content-type")}`)
  const aged = await fetch(`${base}${MOUNT}${channel}/thumbs/0.jpg`)
  if (aged.status !== 404) return failed(`a sheet before the window responded ${aged.status}, not 404`)

  const failure = pushes.failure()
  if (failure !== null) return failed(failure)
  return check(name, async () => [
    true,
    `edge ${edgeIn(first)} -> ${edgeIn(later)}, first ${sequenceIn(first)} -> ${sequenceIn(later)} (${listed.length} listed, at most ${retained} retained)`
  ])
  }
}

/** shaka is not requested parts — it does not fetch them by byte range here — so it proves the LL-DASH side. */
const runLowLatency = async () => {
  const channel = "cll"
  const reasons: Array<string> = []
  const url = `${base}${MOUNT}${channel}/v0/index.m3u8`
  await pushObject(channel, "v0/init.cmfv", VIDEO_INIT)
  for (let n = 0; n < 3; n++) await pushChunked(channel, n, CHUNKS_PER_SEGMENT)
  await pushChunked(channel, 3, 1)

  const playlist = await bodyOf(url)
  const target = Number(/PART-TARGET=([\d.]+)/.exec(playlist)?.[1] ?? 0)
  const holdBack = Number(/PART-HOLD-BACK=([\d.]+)/.exec(playlist)?.[1] ?? 0)
  if (!playlist.includes("CAN-BLOCK-RELOAD=YES")) reasons.push("the playlist does not offer blocking reload")
  if (!(target > 0)) reasons.push("the playlist states no PART-TARGET")
  if (!(holdBack >= 3 * target)) reasons.push(`PART-HOLD-BACK ${holdBack} is under three part targets`)
  /**
   * Whether a part is hinted is a property of the playlist; whether a player fetches parts by byte range is a
   * property of the player. Reported rather than failed, so the ranged-fetch measurement below still runs against
   * a playlist that hints nothing — the only arrangement that can tell us whether the hint is load-bearing.
   */
  const hints = hintIn(playlist) !== null

  const started = Date.now()
  const held = fetch(`${url}?_HLS_msn=3&_HLS_part=0`)
  await sleep(700)
  const pushedAt = Date.now() - started
  await pushChunked(channel, 3, CHUNKS_PER_SEGMENT)
  const response = await held
  const elapsed = Date.now() - started
  const body = await response.text()
  if (!response.ok) reasons.push(`the blocking reload responded HTTP ${response.status}`)
  if (elapsed < pushedAt) reasons.push(`the reload responded after ${elapsed}ms, before its part was pushed at ${pushedAt}ms`)
  if (partsIn(body).length === 0) reasons.push("the reload was responded without the part it waited for")

  /** The playlist also lists the parts of segments already complete, so the edge's own are the last run of them. */
  const listed = partsIn(body)
  const edge = listed.filter((part) => part.uri === listed.at(-1)?.uri)
  for (const part of listed) {
    if (part.duration > target + 1e-6) reasons.push(`a listed part of ${part.duration}s exceeds the ${target}s target`)
  }
  const segment = `${base}${MOUNT}${channel}/v0/${edge.at(-1)?.uri ?? ""}`
  const pieces: Array<Uint8Array> = []
  for (const part of edge) pieces.push(await rangeBytes(segment, part.offset, part.offset + part.size - 1))
  const hinted = hintIn(body)
  if (hinted !== null) pieces.push(await rangeBytes(segment, hinted.start, null))
  /** Requested whole, the segment being written is a growing body, so this reads it once it completes. */
  const whole = await rangeBytes(segment, 0, null)
  const rebuilt = concat(...pieces)
  if (rebuilt.length !== whole.length || !rebuilt.every((byte, at) => byte === whole[at])) {
    reasons.push(`the ${pieces.length} parts rebuilt ${rebuilt.length} bytes, not the segment's ${whole.length}`)
  }

  /**
   * The delivery half of LL-DASH: a segment requested whole while it is being written is sent chunked, piece by
   * piece as the receiver stores them, rather than responding whatever had arrived at that instant.
   */
  await pushChunked(channel, 4, 1)
  const growing = await fetch(`${base}${MOUNT}${channel}/v0/4.m4s`)
  const chunked = growing.headers.get("content-length") === null
  const delivered: Array<Uint8Array> = []
  const reader = growing.body!.getReader()
  const opening = await reader.read()
  if (opening.done !== true) delivered.push(opening.value)
  await pushChunked(channel, 4, CHUNKS_PER_SEGMENT)
  const second = await reader.read()
  if (second.done !== true) delivered.push(second.value)
  await pushChunked(channel, 5, CHUNKS_PER_SEGMENT)
  for (let piece = await reader.read(); piece.done !== true; piece = await reader.read()) delivered.push(piece.value)
  const streamed = concat(...delivered)
  const finished = await rangeBytes(`${base}${MOUNT}${channel}/v0/4.m4s`, 0, null)
  if (!chunked) reasons.push("the segment being written was responded with a Content-Length instead of chunked")
  if (delivered.length < 2) reasons.push(`the segment being written arrived in ${delivered.length} piece(s), not as its chunks landed`)
  if (streamed.length !== finished.length || !streamed.every((byte, at) => byte === finished[at])) {
    reasons.push(`the streamed segment came to ${streamed.length} bytes, not the finished ${finished.length}`)
  }

  const mpd = await bodyOf(`${base}${MOUNT}${channel}/manifest.mpd`)
  if (!mpd.includes(`availabilityTimeComplete="false"`)) reasons.push("the MPD does not offer chunked delivery")
  if (!/availabilityTimeOffset="[\d.]+"/.test(mpd)) reasons.push("the MPD states no availabilityTimeOffset")

  let publishing = true
  const pushes = backgroundPushes()
  const publisher = (async () => {
    for (let n = 6; publishing; n++) {
      await pushes.pushed(pushChunked(channel, n, 1))
      await sleep(SEGMENT_SECONDS * 500)
      if (!publishing) break
      await pushes.pushed(pushChunked(channel, n, CHUNKS_PER_SEGMENT))
      await sleep(SEGMENT_SECONDS * 500)
    }
  })()

  let before: State | undefined
  let after: State | undefined
  try {
    await watched(browser, `${base}/play?manifest=${encodeURIComponent(`${base}${MOUNT}${channel}/manifest.mpd`)}&keys=0`, async (tab, playing) => {
      before = await stateOf(tab)
      await sleep(LIVE_SECONDS * 1000)
      after = await stateOf(tab)
      const decoded = (state: State) => state.frames - state.dropped
      if (!playing || after.error !== null) reasons.push(`shaka reported ${after.error ?? "nothing playing"} on the low-latency MPD`)
      else if (decoded(after) <= decoded(before)) reasons.push(`playback stopped: ${decoded(before)} frames decoded, then ${decoded(after)}`)
      else if (after.time <= before.time) reasons.push(`the player did not advance past ${before.time.toFixed(2)} s`)
    })
  } catch (error) {
    reasons.push(String(error))
  } finally {
    publishing = false
    await publisher
    const failure = pushes.failure()
    if (failure !== null) reasons.unshift(failure)
  }

  return check("a low-latency channel offers parts, holds a blocking reload until its part lands, and shaka plays its LL-DASH", async () => [
    reasons.length === 0,
    `PART-TARGET ${target}s, PART-HOLD-BACK ${holdBack}s, ${
      hints ? "a part hinted" : "no part hinted"
    }, ${edge.length} parts listed after the reload, reload held ${elapsed}ms (part pushed at ${pushedAt}ms), ${pieces.length} parts rebuilt ${rebuilt.length} of ${whole.length} bytes, ${delivered.length} pieces streamed for ${streamed.length} of ${finished.length} bytes${
      chunked ? " chunked" : " with a length"
    }, frames ${
      before?.frames ?? 0
    } -> ${after?.frames ?? 0}, currentTime ${(before?.time ?? 0).toFixed(2)}s -> ${(after?.time ?? 0).toFixed(2)}s${
      reasons.length === 0 ? "" : ` | ${reasons.join("; ")}`
    }`
  ])
}

/** Segments published before the player joins, so it starts inside a window rather than at its first segment. */
const LOW_LATENCY_WINDOW = 3

/**
 * dash.js in the low-latency mode the MPD turns on, holding the target delay it chose (docs/findings.md, "dash.js 5.2.1
 * holds its default live delay on LL-DASH"). Each chunk is pushed in real time: a latency is measured against the wall
 * clock, which a channel pushed faster runs ahead of.
 */
const runLowLatencyDashjs = async () => {
  const channel = "clldashjs"
  const name = "dash.js plays a low-latency channel's LL-DASH in its low-latency mode, chunk by chunk, holding its target live delay"
  await pushObject(channel, "v0/init.cmfv", VIDEO_INIT)
  let publishing = true
  const pushes = backgroundPushes()
  const publisher = (async () => {
    for (let n = 0; publishing; n++) {
      for (let chunk = 1; chunk <= CHUNKS_PER_SEGMENT && publishing; chunk++) {
        await pushes.pushed(pushChunked(channel, n, chunk))
        await sleep(SEGMENT_SECONDS * 1000)
      }
    }
  })()
  await sleep(LOW_LATENCY_WINDOW * CHUNKS_PER_SEGMENT * SEGMENT_SECONDS * 1000)
  let reason: string | null = null
  let before: State | undefined
  let after: State | undefined
  let latency = Number.NaN
  let target = Number.NaN
  let lowLatency = false
  try {
    await watched(browser, `${base}/play-dashjs?manifest=${encodeURIComponent(`${base}${MOUNT}${channel}/manifest.mpd`)}&keys=0`, async (tab, playing) => {
      before = await stateOf(tab)
      await sleep(LIVE_SECONDS * 1000)
      after = await stateOf(tab)
      latency = await tab.evaluate<number>("window.player.getCurrentLiveLatency()")
      target = await tab.evaluate<number>("window.player.getTargetLiveDelay()")
      lowLatency = await tab.evaluate<boolean>("window.player.getLowLatencyModeEnabled()")
      const decoded = (state: State) => state.frames - state.dropped
      if (!playing || after.error !== null) reason = `dash.js reported ${after.error ?? "nothing playing"}`
      else if (!lowLatency) reason = "dash.js did not enter its low-latency mode"
      else if (decoded(after) <= decoded(before)) reason = `playback stopped: ${decoded(before)} frames decoded, then ${decoded(after)}`
      else if (!(Math.abs(latency - target) < SEGMENT_SECONDS)) reason = `dash.js sits ${latency} s behind the live edge, not at its ${target} s target`
    })
  } catch (error) {
    reason = String(error)
  } finally {
    publishing = false
    await publisher
    reason = pushes.failure() ?? reason
  }
  return check(name, async () => [
    reason === null,
    `low-latency mode ${lowLatency}, live latency ${latency.toFixed(2)}s against a ${target}s target, frames ${before?.frames ?? 0} -> ${after?.frames ?? 0}, currentTime ${
      (before?.time ?? 0).toFixed(2)
    }s -> ${(after?.time ?? 0).toFixed(2)}s, rebuffers ${after?.rebuffers ?? 0}${reason === null ? "" : ` | ${reason}`}`
  ])
}

/** Four chunks a segment, so the segment being built always lists parts a player could fetch by range. */

interface HlsState extends State {
  readonly partTarget: number
  readonly partHoldBack: number
  readonly canBlockReload: boolean
}

const hlsStateOf = (tab: Page) =>
  // SAFETY: the expression below builds exactly this record, and the page is this script's own.
  tab.evaluate(`(() => {
    const v = document.querySelector('video')
    const p = window.playback ?? {}
    return { error: p.error ?? null, frames: v.getVideoPlaybackQuality().totalVideoFrames, dropped: v.getVideoPlaybackQuality().droppedVideoFrames, time: v.currentTime, duration: v.duration, partTarget: p.partTarget ?? 0, partHoldBack: p.partHoldBack ?? 0, canBlockReload: p.canBlockReload ?? false }
  })()`) as Promise<HlsState>

interface LowLatencyHls {
  readonly channel: string
  /** What the stream name adds to the channel's: `""` for CMAF, `-ts` for MPEG-TS. */
  readonly muxed: string
  readonly name: string
  /** How a part fetch looks on the wire: a byte range of a CMAF segment, or a TS part of its own. */
  readonly isPart: (url: string, range: string | undefined) => boolean
  readonly fetching: string
}

/**
 * hls.js reads the low-latency playlist, blocking-reloads on `_HLS_msn`/`_HLS_part`, and fetches parts by byte
 * range — which it does only because the playlist keeps each completed segment's parts (docs/findings.md).
 */
const LOW_LATENCY_HLS: ReadonlyArray<LowLatencyHls> = [
  {
    channel: "cllhls",
    muxed: "",
    name: "hls.js in lowLatencyMode fetches parts by byte range, blocking-reloading across evictions",
    isPart: (url, range) => range !== undefined && url.endsWith(".m4s"),
    fetching: "parts fetched by byte range"
  },
  {
    channel: "clltshls",
    muxed: "-ts",
    name: "hls.js in lowLatencyMode plays a channel's MPEG-TS parts, each its own resource, blocking-reloading across evictions",
    isPart: (url) => /\/v0\/\d+\.\d+\.ts$/.test(url),
    fetching: "TS parts fetched"
  }
]

const runLowLatencyHls = async ({ channel, fetching, isPart, muxed, name }: LowLatencyHls) => {
  const reasons: Array<string> = []
  const media = `${base}${MOUNT}${channel}${muxed}/v0/index.m3u8`
  await pushObject(channel, "v0/init.cmfv", VIDEO_INIT)
  for (let n = 0; n < WINDOW_SEGMENTS; n++) await pushChunked(channel, n, HLS_CHUNKS_PER_SEGMENT, HLS_CHUNKS_PER_SEGMENT)
  const first = await mediaSequenceOf(channel)

  let publishing = true
  const pushes = backgroundPushes()
  const publisher = (async () => {
    for (let n = WINDOW_SEGMENTS; publishing; n++) {
      for (let k = 1; k <= HLS_CHUNKS_PER_SEGMENT && publishing; k++) {
        await pushes.pushed(pushChunked(channel, n, k, HLS_CHUNKS_PER_SEGMENT))
        await sleep(SEGMENT_SECONDS * 500)
      }
    }
  })()

  const reloads: Array<number> = []
  const ranged: Array<string> = []
  let before: HlsState | undefined
  let after: HlsState | undefined
  let last = first
  let listed = 0
  try {
    await watched(browser, `${base}/play-hls?manifest=${encodeURIComponent(`${base}${MOUNT}${channel}${muxed}/master.m3u8`)}`, async (tab, playing) => {
      before = await hlsStateOf(tab)
      for (let sample = 0; sample < LIVE_SECONDS; sample++) {
        listed = Math.max(listed, (await bodyOf(media)).match(/#EXT-X-PART:/g)?.length ?? 0)
        await sleep(1000)
      }
      after = await hlsStateOf(tab)
      last = await mediaSequenceOf(channel)
      const decoded = (state: HlsState) => state.frames - state.dropped
      if (!playing || after.error !== null) reasons.push(`hls.js reported ${after.error ?? "nothing playing"}`)
      else if (decoded(after) <= decoded(before)) reasons.push(`playback stopped: ${decoded(before)} frames decoded, then ${decoded(after)}`)
      else if (after.time <= before.time) reasons.push(`the player did not advance past ${before.time.toFixed(2)} s`)
      if (last <= first) reasons.push(`the window never advanced: its media sequence is still ${last}`)
      if (listed === 0) reasons.push("the channel listed no part for a player to fetch")
      if (ranged.length === 0) reasons.push(`hls.js fetched no part (${fetching}): it took every segment whole`)
      const refused = reloads.find((status) => status !== 200)
      if (reloads.length === 0) reasons.push("hls.js requested no blocking reload")
      else if (refused !== undefined) reasons.push(`a blocking reload responded HTTP ${refused}`)
      if (!after.canBlockReload || !(after.partTarget > 0) || !(after.partHoldBack >= 3 * after.partTarget)) {
        reasons.push(`hls.js read PART-TARGET ${after.partTarget}, PART-HOLD-BACK ${after.partHoldBack}, blocking reload ${after.canBlockReload}`)
      }
    }, {
      opened: (tab) => void tab.on("response", (response) => {
        const at = response.request().url()
        if (at.includes("_HLS_msn")) reloads.push(response.status())
        else if (isPart(at, response.request().headers()["range"])) ranged.push(at.slice(base.length))
      })
    })
  } catch (error) {
    reasons.push(String(error))
  } finally {
    publishing = false
    await publisher
    const failure = pushes.failure()
    if (failure !== null) reasons.unshift(failure)
  }

  return check(name, async () => [
    reasons.length === 0,
    `PART-TARGET ${after?.partTarget ?? 0}s, PART-HOLD-BACK ${after?.partHoldBack ?? 0}s, up to ${listed} parts listed, ${reloads.length} blocking reloads responded, ${ranged.length} ${fetching}, window ${first} -> ${last} (${
      last - first
    } evicted while playing), frames ${before?.frames ?? 0} -> ${after?.frames ?? 0}, currentTime ${(before?.time ?? 0).toFixed(2)}s -> ${
      (after?.time ?? 0).toFixed(2)
    }s${reasons.length === 0 ? "" : ` | ${reasons.join("; ")}`}`
  ])
}

/** Seconds each input stays up or down while the players watch, past the loss bound and a segment, and then some. */
const PHASE_SECONDS = 10

/** A file played as a live MPEG-TS feed that `kill` stalls until its read times out, as a network source's does, and `revive` opens again from its start. */
const switchableFeed = (bytes: Uint8Array, seconds: number) => {
  let life = 0
  let revived = Promise.withResolvers<void>()
  let dead = false
  return {
    open: async () => {
      while (dead) await revived.promise
      const at = life
      return new Input({ source: new ReadableStreamSource(pacedFeed(bytes, seconds, 1, () => at === life, true, 3)), formats: ALL_FORMATS })
    },
    kill: () => {
      dead = true
      life++
    },
    revive: () => {
      dead = false
      revived.resolve()
      revived = Promise.withResolvers<void>()
    }
  }
}

/** The long synthetic source as MPEG-TS, and the seconds it plays for, to pace it as a live feed at its own rate. */
const liveFeedSource = async () => {
  const file = join(progressiveDir, "long.mp4")
  await writeSource("long.mp4", file, AbortSignal.timeout(5 * 60_000))
  const ts = new BufferTarget()
  using played = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  await (await Conversion.init({ input: played, output: new Output({ format: new MpegTsOutputFormat(), target: ts }) })).execute()
  return { bytes: new Uint8Array(ts.buffer!), seconds: await played.computeDuration() }
}

/**
 * `beeframe/encoder/Live` encodes a channel from a primary and a backup, both a file played live, while three players
 * watch it: the primary is lost, then the backup, so the channel runs on the slate, and then the primary returns. Each
 * player must still be advancing at the end of every phase, with no error: the encoder kept one timeline throughout.
 */
const runEncoderFailover = async () => {
  const channel = "cenc"
  const { bytes, seconds } = await liveFeedSource()
  const [primary, backup] = [switchableFeed(bytes, seconds), switchableFeed(bytes, seconds)]
  const stopping = new AbortController()
  const encoding = encodeLive({
    inputs: [{ name: "primary", open: primary.open, teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }, { name: "backup", open: backup.open, teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }],
    ...LIVE_DEFAULTS,
    blackSeconds: NEVER,
    silenceSeconds: NEVER,
    audioNormalisation: NO_AUDIO_NORMALISATION,
    frameCaptures: [],
    onInputError: noInputErrors,
    outputs: [],
    onOutputError: noOutputErrors,
    slate: BLACK,
    renditions: [
      { type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
      { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }
    ],
    segmentSeconds: SEGMENT_SECONDS,
    hardwareAcceleration: "prefer-software",
    actionsOf: noActions,
    push: fetch,
    receiver: `${base}/ingest/`,
    channel,
    signal: stopping.signal
  })
  const players = playersOf("its encoder losing the primary, then the backup, and the primary returning", channel)
  const tabs = await Promise.all(players.map(() => browser.newPage()))
  const states: Array<ReadonlyArray<State>> = []
  const phases = ["primary", "backup", "slate", "primary again"]
  let failed = false
  try {
    const media = `${base}${MOUNT}${channel}/v0/index.m3u8`
    if (!(await until(async () => segmentsIn(await bodyOf(media).catch(() => "")).length >= WINDOW_SEGMENTS, { timeoutMs: 60_000, everyMs: 500 }))) {
      throw new Error("the encoder filled no window within 60 s")
    }
    await Promise.all(players.map((each, at) => tabs[at]!.goto(`${base}/${each.page}?manifest=${encodeURIComponent(`${base}${MOUNT}${channel}/${each.manifest}`)}&keys=0`)))
    await Promise.all(tabs.map((tab) => tab.waitForFunction(`window.playback?.error || ${PLAYED}`, undefined, { timeout: 30_000, polling: 200 })))
    for (const act of [() => undefined, primary.kill, backup.kill, primary.revive]) {
      act()
      await sleep(PHASE_SECONDS * 1000)
      states.push(await Promise.all(tabs.map(stateOf)))
    }
  } catch (error) {
    failed = true
    console.log(`      ${String(error)}`)
  } finally {
    stopping.abort()
    await encoding.catch((error: Error) => console.log(`      the encoder failed: ${error.message}`))
    await Promise.all(tabs.map((tab) => tab.close()))
  }
  for (const [at, each] of players.entries()) {
    const seen = states.map((phase) => phase[at]!)
    const stopped = seen.findIndex((state, phase) => state.error !== null || (phase > 0 && state.time <= seen[phase - 1]!.time))
    const ok: boolean = !failed && seen.length === phases.length && stopped === -1
    failed ||= !ok
    await check(each.name, async () => [
      ok,
      `currentTime ${seen.map((state, phase) => `${phases[phase]} ${state.time.toFixed(2)}s`).join(" -> ")}, rebuffers ${seen.at(-1)?.rebuffers ?? 0}, errors ${seen.at(-1)?.error ?? "none"}`
    ])
  }
  return !failed
}

/** Where the scheduled break opens on the channel's output timeline, and how long it lasts: the slate fills it. */
const BREAK_AT = 10
const BREAK_SECONDS = 6

interface Region {
  readonly kind: "added" | "entered" | "exited"
  readonly scheme: string
  readonly start: number
  readonly end: number
}

/**
 * `beeframe/encoder/Live` encodes a channel from a live feed, scheduled a `splice_insert` out for `BREAK_SECONDS` with the
 * slate over it and the splice back in, while shaka plays its MPD: shaka must be told of the break as a SCTE-35 timeline
 * region from the channel's EventStream, play into it and out of it, and still be advancing with no error.
 */
const runEncoderSplice = async () => {
  const channel = "cspliced"
  const name = "shaka plays a live channel through a splice its encoder was scheduled, the break a SCTE-35 timeline region it enters and leaves"
  const { bytes, seconds } = await liveFeedSource()
  const feed = switchableFeed(bytes, seconds)
  const stopping = new AbortController()
  const encoding = encodeLive({
    inputs: [{ name: "feed", open: feed.open, teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }],
    ...LIVE_DEFAULTS,
    blackSeconds: NEVER,
    silenceSeconds: NEVER,
    audioNormalisation: NO_AUDIO_NORMALISATION,
    frameCaptures: [],
    onInputError: noInputErrors,
    outputs: [],
    onOutputError: noOutputErrors,
    slate: BLACK,
    renditions: [
      { type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
      { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }
    ],
    segmentSeconds: SEGMENT_SECONDS,
    hardwareAcceleration: "prefer-software",
    actionsOf: scheduled([
      { at: BREAK_AT, action: { type: "splice", command: "splice_insert", id: 1, out: true, duration: BREAK_SECONDS } },
      { at: BREAK_AT, action: { type: "slate", until: BREAK_AT + BREAK_SECONDS } },
      { at: BREAK_AT + BREAK_SECONDS, action: { type: "splice", command: "splice_insert", id: 1, out: false, duration: null } }
    ]),
    push: fetch,
    receiver: `${base}/ingest/`,
    channel,
    signal: stopping.signal
  })
  let reason: string | null = null
  let state: State | undefined
  let regions: ReadonlyArray<Region> = []
  try {
    const media = `${base}${MOUNT}${channel}/v0/index.m3u8`
    if (!(await until(async () => segmentsIn(await bodyOf(media).catch(() => "")).length >= WINDOW_SEGMENTS, { timeoutMs: 60_000, everyMs: 500 }))) {
      throw new Error("the encoder filled no window within 60 s")
    }
    await watched(browser, `${base}/play?manifest=${encodeURIComponent(`${base}${MOUNT}${channel}/manifest.mpd`)}&keys=0`, async (tab, started) => {
      if (!started) throw new Error("the player neither played nor failed within 30 s")
      await tab.evaluate(`(() => {
        window.regions = []
        for (const [type, kind] of [["timelineregionadded", "added"], ["timelineregionenter", "entered"], ["timelineregionexit", "exited"]]) {
          window.player.addEventListener(type, (event) => window.regions.push({ kind, scheme: event.detail.schemeIdUri, start: event.detail.startTime, end: event.detail.endTime }))
        }
      })()`)
      const exited = `(window.regions ?? []).some((region) => region.kind === "exited" && region.end - region.start > ${BREAK_SECONDS - 1})`
      await tab.waitForFunction(`window.playback?.error || ${exited}`, undefined, { timeout: 60_000, polling: 250 }).catch(() => undefined)
      const before = await stateOf(tab)
      await sleep(4000)
      state = await stateOf(tab)
      // SAFETY: the page's own script builds exactly these records.
      regions = (await tab.evaluate("window.regions")) as ReadonlyArray<Region>
      const spliced = regions.filter(({ end, scheme, start }) => scheme === "urn:scte:scte35:2013:bin" && end - start > BREAK_SECONDS - 1)
      if (state.error !== null) reason = `the player reported ${state.error}`
      else if (!(["added", "entered", "exited"] as const).every((kind) => spliced.some((region) => region.kind === kind))) reason = "shaka was not told of the break, or did not play into it and out of it"
      else if (state.time <= before.time + 2) reason = `the player stopped after the break, at ${state.time.toFixed(2)} s`
    })
  } catch (error) {
    reason = String(error)
  } finally {
    stopping.abort()
    await encoding.catch((error: Error) => console.log(`      the encoder failed: ${error.message}`))
  }
  return check(name, async () => [
    reason === null,
    `currentTime ${(state?.time ?? 0).toFixed(2)}s, rebuffers ${state?.rebuffers ?? 0}, regions ${JSON.stringify(regions)}${reason === null ? "" : ` | ${reason}`}`
  ])
}

/** A player at the end of what it was given, rather than one that stopped short of it. */
const FINISHED = "(() => { const v = document.querySelector('video'); return v && v.duration > 0 && (v.ended || v.currentTime >= v.duration - 0.5) })()"

/**
 * `charvest` as two pipelines push it: pipeline 0 dies after three segments, the channel fails over to pipeline 1 once it
 * has been silent for `FAILOVER_SEGMENTS`, and pipeline 1's encoder then restarts on a timeline back at zero. The whole
 * window is harvested into `harvestDir` and served as the `harvested` stream, an upstream of files; each player must
 * play it to its end, across the failover and the Period the restart opened, with no error.
 */
const runHarvest = async () => {
  const [primary, backup] = ["charvest~0", "charvest~1"]
  await pushObject(primary, "v0/init.cmfv", VIDEO_INIT)
  await pushObject(backup, "v0/init.cmfv", VIDEO_INIT)
  for (let n = 0; n < 3; n++) {
    await pushSegment(primary, n)
    await pushSegment(backup, n)
  }
  await sleep((FAILOVER_SEGMENTS + 0.5) * SEGMENT_SECONDS * 1000)
  for (let n = 3; n < 5; n++) await pushSegment(backup, n)
  await pushObject(backup, "v0/init.cmfv", VIDEO_INIT)
  for (let n = 0; n < 3; n++) await publisher.session(backup, "2", n)
  const live = receiving!.liveSourceOf("charvest")
  const channel = (await live.latestWindow()).listed({ seconds: null, within: null })!
  const [segments, zero] = [channel.index.renditions[0]!.segments, channel.edge.availabilityStartTime]
  const harvested = await harvest({
    live,
    from: new Date(zero + segments[0]!.start * 1000),
    to: new Date(zero + (segments.at(-1)!.start + segments.at(-1)!.duration) * 1000),
    maxSeconds: HARVEST_MAX_SECONDS,
    signal: AbortSignal.timeout(30_000),
    write: async (path, bytes) => {
      mkdirSync(dirname(join(harvestDir, path)), { recursive: true })
      writeFileSync(join(harvestDir, path), bytes)
    }
  })
  const periods = (await bodyOf(`${base}${MOUNT}harvested/manifest.mpd`)).match(/<Period\b/g)?.length ?? 0
  console.log(`      harvested ${segments.length} segments, ${harvested.duration.toFixed(2)} s from ${harvested.startsAt.toISOString()}, served as ${periods} Periods`)
  const players = [
    { name: "shaka plays a harvested VOD's DASH to its end, across the failover and the restart it was harvested over", page: "play", manifest: "manifest.mpd" },
    { name: "shaka plays a harvested VOD's HLS to its end, across the failover and the restart it was harvested over", page: "play", manifest: "master.m3u8" },
    { name: "hls.js plays a harvested VOD's HLS to its end, across the failover and the restart it was harvested over", page: "play-hls", manifest: "master.m3u8" },
    { name: "dash.js plays a harvested VOD's DASH to its end, across the failover and the restart it was harvested over", page: "play-dashjs", manifest: "manifest.mpd" }
  ]
  const results = await Promise.all(players.map((each) =>
    watched(browser, `${base}/${each.page}?manifest=${encodeURIComponent(`${base}${MOUNT}harvested/${each.manifest}`)}&keys=0`, async (tab, ended) => {
      const state = await stateOf(tab)
      let reason: string | null = null
      if (periods !== 2) reason = `the MPD states ${periods} Periods, not the restart's two`
      else if (!ended || state.error !== null) reason = `the player reported ${state.error ?? "nothing finished"}`
      else if (Math.abs(state.duration - harvested.duration) > 0.5) reason = `the player saw ${state.duration.toFixed(2)} s of the ${harvested.duration.toFixed(2)} s harvested`
      else if (state.frames - state.dropped <= 0) reason = "nothing was decoded"
      return { name: each.name, state, reason }
    }, { until: FINISHED, ms: (harvested.duration + 30) * 1000 })))
  let passed = true
  for (const { name, reason, state } of results) {
    passed = await check(name, async () => [
      reason === null,
      `frames=${state.frames} dropped=${state.dropped} currentTime=${state.time.toFixed(2)}s duration=${state.duration.toFixed(2)}s rebuffers=${state.rebuffers} error=${state.error ?? "none"}${reason === null ? "" : ` | ${reason}`}`
    ]) && passed
  }
  return passed
}

const runCase = async (each: Case) => {
  const wrong = each.responded === undefined ? null : await each.responded()
  if (wrong !== null) return check(each.name, async () => [false, wrong])
  const urls: Array<string> = []
  const [played, state] = await watched(
    browser,
    `${each.page ?? base}/${pageOf(each.player)}?manifest=${encodeURIComponent(each.manifest)}&keys=${each.keys ? "1" : "0"}`,
    async (tab, reached) => [reached, await stateOf(tab)] as const,
    { until: each.until, opened: (tab) => void tab.on("response", (response) => void urls.push(response.url())) }
  )
  const decoded = state.frames - state.dropped
  const shown = (each.showed === undefined || !each.decodes ? null : each.showed(state)) ?? (each.fetched === undefined ? null : each.fetched(urls))
  const known = played ? null : preloadStallOf(state)
  const why = shown ?? (known === null ? whyNot(each, played, state, decoded) : null)
  return check(each.name, async () => [
    why === null,
    `${why === null && known !== null ? `KNOWN ${known}\n      ` : ""}frames=${state.frames} dropped=${state.dropped} currentTime=${state.time.toFixed(2)}s duration=${state.duration.toFixed(2)}s error=${state.error ?? "none"}${
      why === null ? "" : ` | ${why}`
    }`
  ])
}

/** Why a case's playback is not what it states, or `null`, so a failure always names the condition that failed. */
const whyNot = (each: Case, played: boolean, state: Awaited<ReturnType<typeof stateOf>>, decoded: number) => {
  if (!each.decodes) return decoded === 0 && state.error !== null ? null : `it was to fail, but decoded ${decoded} frames with error ${state.error ?? "none"}`
  if (!played) return `it did not reach ${each.until ?? "PLAYED"} within 30 s`
  if (state.error !== null) return `the player failed: ${state.error}`
  if (decoded === 0) return "it decoded no frames"
  return state.time > 0.5 ? null : `currentTime stayed at ${state.time.toFixed(2)} s`
}

/**
 * One independent check: each plays its own stream or channel and reads only what it caused. `serial` ones measure a
 * latency, a freeze or a real-time encode, which CPU contention from other players would move rather than the origin,
 * so they run alone, after the rest: the ad decision's `DECISION_SECONDS` bound, the live encoder's `LOSS_SECONDS`
 * and splice, a low-latency channel's freeze across its avail, a blocking reload held until its part lands, and parts
 * pushed at a cadence a low-latency player follows. A channel's hole, failover or spliced ad needs only its own channel.
 */
interface Check extends Task {
  readonly serial: boolean
}

/** Longest first, so the concurrent batch does not end on one long check running alone; `VERIFY_ONLY` keeps those whose name has it. */
const CHECKS: ReadonlyArray<Check> = [
  ...playersOf(`a ${OUTAGE_SECONDS} s outage the publisher skipped`, "chole").map((each) => ({ name: each.name, run: () => runHole(each), serial: false })),
  ...playersOf(`a pipeline dying, failed over after ${FAILOVER_SEGMENTS} segments`, "cfo").map((each) => ({ name: each.name, run: () => runFailover(each), serial: false })),
  ...RECONNECTS.map((each) => ({ name: each.name, run: () => runReconnect(each), serial: false })),
  ...LIVE.map((each) => ({ name: each.name, run: () => runLive(each, pushingCmaf), serial: false })),
  ...HLS_PUSHED.map((each) => ({ name: each.name, run: () => runLive(each, pushingHls), serial: false })),
  ...CASES.map((each) => ({ name: each.name, run: () => runCase(each), serial: each.serial === true })),
  ...DASHJS_CASES.map((each) => ({ name: each.name, run: () => runCase(each), serial: each.serial === true })),
  ...LIVE.filter(({ name }) => !name.includes(" HLS ")).map((each) => underDashjs(each)).map((each) => ({ name: each.name, run: () => runLive({ ...each, channel: `${each.channel}js` }, pushingCmaf), serial: false })),
  { name: "encoder failover", run: runEncoderFailover, serial: true },
  { name: "encoder splice", run: runEncoderSplice, serial: true },
  ...LIVE_ADS.map((each) => ({ name: each.name, run: () => runLiveAd(each), serial: each.chunked })),
  { name: "harvest", run: runHarvest, serial: false },
  { name: "live trick play", run: runLiveTrickPlay, serial: false },
  ...["manifest.mpd", "master.m3u8"].map((manifest) => ({ name: `generated trick play ${manifest} shaka`, run: () => runGeneratedTrickPlay(manifest, "shaka"), serial: false })),
  { name: "generated trick play manifest.mpd dash.js", run: () => runGeneratedTrickPlay("manifest.mpd", "dash.js"), serial: false },
  { name: "low latency", run: runLowLatency, serial: true },
  { name: "low latency dash.js", run: runLowLatencyDashjs, serial: true },
  ...LOW_LATENCY_HLS.map((each) => ({ name: each.name, run: () => runLowLatencyHls(each), serial: true }))
].filter(({ name }) => name.includes(process.env.VERIFY_ONLY ?? ""))

/** Checks running at once; more moves the live players' timings on a laptop's cores. */
const CONCURRENCY = 6

const stalled = awake()
watchdog("verify-origin", 20, () => (stalled() === 0 ? "" : `; ${stalledLine(stalled())}`))
const browser = await playerBrowser()
try {
  await pooled(CHECKS.filter((each) => !each.serial), CONCURRENCY)
  await pooled(CHECKS.filter((each) => each.serial), 1)
} finally {
  await stop()
  await stopSteering()
  await stopAds()
}
if (stalled() > 0) await check("the run was never held", async () => [false, stalledLine(stalled())])
await exit(summary("verify-origin") ? 0 : 1)
