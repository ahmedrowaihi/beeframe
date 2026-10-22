import { NEVER } from "beeframe/encoder/Detect"
import { PRIMARY_AUDIO } from "beeframe/encoder/Audio"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { NetworkSource, RistSource, RtmpSource, RtmpTarget, SrtTarget } from "@mediabunny/server"
import { M2TS_DEFAULTS, type Rendition } from "beeframe/encoder/Encode"
import { LIVE_DEFAULTS, NO_AUDIO_NORMALISATION, BLACK, encodeLive, noActions } from "beeframe/encoder/Live"
import { NO_DVB_SUBTITLES, NO_TELETEXT, NO_TEXT_TRACK } from "beeframe/encoder/LiveInputs"
import { NO_PASSTHROUGH, TS_SCTE35_PID, type LiveOutput, RTMP_AD_MARKERS } from "beeframe/encoder/LiveOutputs"
import { noInputErrors } from "beeframe/relay/Relay"
import { INGEST_DEFAULTS, receiverOf } from "beeframe/ingest/Ingest"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { memoryStore } from "beeframe/store/Store"
import { ALL_FORMATS, BufferTarget, Conversion, FilePathSource, Input, MpegTsOutputFormat, Output, Quality, ReadableStreamSource, UrlSource } from "mediabunny"

const SEGMENT_SECONDS = 2

const LADDER = [
  { type: "video", codec: "avc", height: 360, quality: new Quality({ bitrate: 800_000 }) },
  { type: "video", codec: "avc", height: 240, quality: new Quality({ bitrate: 400_000 }) },
  { type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
  { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }
] as const satisfies ReadonlyArray<Rendition>

/** Hardware keeps up here with the most room, and a live segment is encoded once, so its bytes need not repeat. */
const ACCELERATION = "prefer-hardware"

/** The file remuxed to MPEG-TS and released at its own bitrate: what an SRT or UDP feed delivers, as a live `Input`. */
const playedAsLive = async (file: string) => {
  const ts = new BufferTarget()
  using source = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  await (await Conversion.init({ input: source, output: new Output({ format: new MpegTsOutputFormat(), target: ts }) })).execute()
  const bytes = new Uint8Array(ts.buffer!)
  const perMs = bytes.length / (1000 * await source.computeDuration())
  const started = performance.now()
  let sent = 0
  const feed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent === bytes.length) return controller.close()
      while (Math.min(bytes.length, Math.ceil((performance.now() - started) * perMs)) <= sent) await new Promise((wait) => setTimeout(wait, 50))
      const until = Math.min(bytes.length, Math.ceil((performance.now() - started) * perMs))
      controller.enqueue(bytes.slice(sent, until))
      sent = until
    }
  })
  return new Input({ source: new ReadableStreamSource(feed), formats: ALL_FORMATS })
}

/**
 * A URL such as `srt://0.0.0.0:9000?mode=listener`, `rist://0.0.0.0:5000` or `rtmp://0.0.0.0:1935/live/key` is a feed an
 * encoder publishes to; anything else is a file played as one. `rtmp://` is read by `RtmpSource` as the server an encoder
 * publishes to, which it is only with `mode: "listener"`; `rist://` by `@mediabunny/server`'s `RistSource`, a RIST main profile
 * receiver whose buffer is the latency it adds; an `http(s)://…m3u8` URL by `UrlSource` as an HLS stream, live or VOD,
 * which `encodeLive` plays out on the clock; any other scheme by `NetworkSource`.
 * A feed's read times out a second past the loss bound: `encodeLive` disposes a feed once it is lost and when it stops,
 * and a disposed feed closes once its read in flight settles, which nothing interrupts, so the read timeout bounds when.
 * An RTMP read ends within about twice its timeout, and one that ends while a publisher is merely slow drops the bytes it
 * was reading, so its timeout is not shortened to make up for that: it fires only on a feed already lost.
 */
const feedOf = async (from: string) => {
  if (from.startsWith("rtmp://")) return new Input({ source: new RtmpSource(from, { mode: "listener", readTimeout: LIVE_DEFAULTS.lossSeconds + 1 }), formats: ALL_FORMATS })
  if (from.startsWith("rist://")) return new Input({ source: new RistSource(from, { profile: "main", bufferMs: 1000, readTimeout: LIVE_DEFAULTS.lossSeconds + 1 }), formats: ALL_FORMATS })
  if (/^https?:\/\/[^?#]+\.m3u8([?#]|$)/.test(from)) return new Input({ source: new UrlSource(from, { quietRetries: true }), formats: ALL_FORMATS })
  if (/^[a-z]+:\/\//.test(from)) return new Input({ source: new NetworkSource(from, { readTimeout: LIVE_DEFAULTS.lossSeconds + 1 }), formats: ALL_FORMATS })
  return await playedAsLive(from)
}

/**
 * Node's own server over the fetch contract. A request body streams in as it arrives. The request's `signal`
 * aborts when the viewer leaves before the response is done, so a held reload or a growing segment lets go with
 * them. A body that errors midway destroys the socket, so a player never takes a cut segment for a whole one. A
 * client reuses an idle connection until just before the `Keep-Alive: timeout` Node advertises, so Node keeps it
 * two minutes longer than that and never resets a request that arrived as its idle timer fired (RFC 9112 9.6).
 */
export const nodeServerOf = (fetch: (request: Request) => Promise<Response>) =>
  createServer({ keepAliveTimeoutBuffer: 120_000 }, async (incoming, outgoing) => {
    const left = new AbortController()
    outgoing.once("close", () => {
      if (!outgoing.writableFinished) left.abort()
    })
    const headers = new Headers()
    for (let at = 0; at < incoming.rawHeaders.length; at += 2) headers.append(incoming.rawHeaders[at]!, incoming.rawHeaders[at + 1]!)
    const bodied = incoming.method !== "GET" && incoming.method !== "HEAD"
    const response = await fetch(new Request(`http://${incoming.headers.host ?? "localhost"}${incoming.url}`, {
      method: incoming.method!,
      headers,
      body: bodied ? Readable.toWeb(incoming) : null,
      duplex: "half",
      signal: left.signal
    }))
    outgoing.writeHead(response.status, Object.fromEntries(response.headers))
    if (response.body === null) return void outgoing.end()
    await pipeline(Readable.fromWeb(response.body), outgoing).catch(() => outgoing.destroy())
  })

if (import.meta.main) {
  const froms = process.argv.slice(2)
  if (froms.length === 0) throw new Error("usage: node examples/live/src/Main.ts <video file | srt://0.0.0.0:9000?mode=listener | rtmp://0.0.0.0:1935/live/key | https://host/live.m3u8> [<backup> …]")
  const receiver = receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })
  const origin = serve({
    ...SERVE_DEFAULTS,
    fetch,
    streamOf: ({ name }) => ({ source: { live: receiver.liveSourceOf(name), manifests: LIVE_MANIFESTS } })
  })
  const server = nodeServerOf((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/ingest/")) return origin.fetch(request)
    url.pathname = url.pathname.slice("/ingest".length)
    return receiver.fetch(new Request(url, request))
  })
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
  /** SAFETY: a server listening on a TCP port states its address as an `AddressInfo`. */
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const encoding = new AbortController()
  const srtOutput = process.env.SRT_OUTPUT
  const rtmpOutput = process.env.RTMP_OUTPUT
  const teletextPage = process.env.TELETEXT_PAGE
  const textTrackPage = process.env.TEXT_TRACK_PAGE
  const dvbLanguage = process.env.DVB_SUBTITLES
  const dvbFont = process.env.DVB_FONT
  if (dvbLanguage !== undefined && dvbFont === undefined) throw new Error("DVB_SUBTITLES needs DVB_FONT: the font a service's character-coded objects are drawn in")
  const outputs: Array<LiveOutput> = []
  if (srtOutput !== undefined) outputs.push({ name: srtOutput, tracks: ["v0", "a0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH, m2ts: M2TS_DEFAULTS, targetOf: () => new SrtTarget(srtOutput) })
  if (rtmpOutput !== undefined) outputs.push({ name: rtmpOutput, tracks: ["v0", "a0"], container: "fmp4", adMarkers: RTMP_AD_MARKERS, targetOf: () => new RtmpTarget(rtmpOutput) })
  const ended = encodeLive({
    inputs: froms.map((from) => ({ name: from, open: () => feedOf(from), teletextPage: teletextPage === undefined ? NO_TELETEXT : Number(teletextPage), textTrackPage: textTrackPage === undefined ? NO_TEXT_TRACK : Number(textTrackPage), dvbSubtitles: dvbLanguage === undefined ? NO_DVB_SUBTITLES : { language: dvbLanguage }, audioTrack: PRIMARY_AUDIO })),
    ...LIVE_DEFAULTS,
    blackSeconds: NEVER,
    silenceSeconds: NEVER,
    audioNormalisation: NO_AUDIO_NORMALISATION,
    frameCaptures: [],
    onInputError: noInputErrors,
    outputs,
    onOutputError: (output, error) => console.error(`${output}: ${error.message}`),
    slate: BLACK,
    renditions: dvbLanguage === undefined || dvbFont === undefined ? LADDER : LADDER.map((rendition) => (rendition.type === "video" ? { ...rendition, burnInDvbSubtitles: { fontFile: dvbFont, fontSize: 24 } } : rendition)),
    segmentSeconds: SEGMENT_SECONDS,
    hardwareAcceleration: ACCELERATION,
    actionsOf: noActions,
    push: fetch,
    receiver: `${base}/ingest/`,
    channel: "ch1",
    signal: encoding.signal
  })
  console.log(`encoding v0 360p, v1 240p, v2 144p and a0 aac with ${ACCELERATION} from ${froms.length === 1 ? "one input" : `${froms.length} inputs, the first preferred`}, pushing to ${base}/ingest/ch1/`)
  console.log(`HLS  ${base}/ch1/master.m3u8`)
  console.log(`DASH ${base}/ch1/manifest.mpd`)
  if (srtOutput !== undefined) console.log(`TS   ${srtOutput} (v0 and a0)`)
  if (rtmpOutput !== undefined) console.log(`RTMP ${rtmpOutput} (v0 and a0)`)
  process.once("SIGINT", () => encoding.abort())
  process.once("SIGTERM", async () => {
    encoding.abort()
    await ended.catch(() => undefined)
    server.close()
    await origin.close()
  })
  await ended
  console.log("ended")
}
