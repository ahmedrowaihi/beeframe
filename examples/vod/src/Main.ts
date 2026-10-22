import { mkdtemp, open, rm, stat } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { encode, type Rendition } from "beeframe/encoder/Encode"
import { REPRODUCIBLE } from "beeframe/encoder/Coding"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { streamsOf } from "beeframe/packager/Stream"
import { FilePathSource, FilePathTarget, Quality } from "mediabunny"
import { rangedFor } from "beeframe/http/Range"

/** The origin cuts at key frames, so the encode's key-frame interval is the segment length it serves. */
const SEGMENT_SECONDS = 2

const LADDER = [
  { name: "360p", type: "video", codec: "avc", height: 360, quality: new Quality({ bitrate: 800_000 }) },
  { name: "240p", type: "video", codec: "avc", height: 240, quality: new Quality({ bitrate: 400_000 }) },
  { name: "144p", type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
  { name: "aac", type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }
] as const satisfies ReadonlyArray<Rendition & { readonly name: string }>

/** A `file:` URL read by `Range`, the way the host's storage would answer: a missing file is a 404. */
const fromDisk = async (request: Request): Promise<Response> => {
  const at = fileURLToPath(request.url)
  const stats = await stat(at).catch(() => undefined)
  if (stats === undefined) return new Response(null, { status: 404 })
  const etag = `"${stats.mtimeMs}-${stats.size}"`
  const ranged = rangedFor({ range: request.headers.get("range") ?? undefined, ifRange: request.headers.get("if-range") ?? undefined }, stats.size, { etag })
  if (ranged.status === 416) return new Response(null, { status: 416, headers: ranged.headers })
  const { end, start } = ranged.range ?? { start: 0, end: stats.size - 1 }
  const handle = await open(at)
  try {
    const bytes = new Uint8Array(end - start + 1)
    await handle.read(bytes, 0, bytes.length, start)
    return new Response(bytes, { status: ranged.status, headers: ranged.headers })
  } finally {
    await handle.close()
  }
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
  const [, , from] = process.argv
  if (from === undefined) throw new Error("usage: node examples/vod/src/Main.ts <video file>")
  const media = await mkdtemp(join(tmpdir(), "beeframe-vod-"))
  const fileOf = (rendition: (typeof LADDER)[number]) => join(media, `${rendition.name}.mp4`)
  await encode({
    source: new FilePathSource(from),
    renditions: LADDER,
    keyFrameInterval: SEGMENT_SECONDS,
    targetOf: (rendition) => new FilePathTarget(fileOf(rendition)),
    hardwareAcceleration: REPRODUCIBLE,
    wholeIntervals: false,
    signal: AbortSignal.timeout(10 * 60_000)
  }).catch(async (error: Error) => {
    await rm(media, { recursive: true, force: true })
    throw error
  })
  const origin = serve({
    ...SERVE_DEFAULTS,
    progressiveSegmentSeconds: SEGMENT_SECONDS,
    fetch: fromDisk,
    streamOf: streamsOf({ movie: { source: { files: LADDER.map((rendition) => pathToFileURL(fileOf(rendition)).href) } } })
  })
  const server = nodeServerOf(origin.fetch)
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
  /** SAFETY: a server listening on a TCP port states its address as an `AddressInfo`. */
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/movie`
  console.log(`encoded ${LADDER.map(({ name }) => name).join(", ")} into ${media}`)
  console.log(`HLS  ${base}/master.m3u8`)
  console.log(`DASH ${base}/manifest.mpd`)
  const stop = async () => {
    server.close()
    await origin.close()
    await rm(media, { recursive: true, force: true })
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
}
