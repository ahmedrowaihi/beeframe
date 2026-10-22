import { open, stat } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { streamsOf } from "beeframe/packager/Stream"
import { rangedFor } from "beeframe/http/Range"

const storage = new URL("../media/", import.meta.url)

/**
 * How this host reads its own storage, over HTTP's contract: here `node:fs`, elsewhere an S3 `GetObject`
 * or an internal call. A range is a `Range` header, a key it does not hold is a 404, and the `ETag` is
 * what identifies the bytes.
 */
const fromStorage = async (request: Request): Promise<Response> => {
  const at = new URL(new URL(request.url).pathname.slice(1), storage)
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

export const origin = serve({
  ...SERVE_DEFAULTS,
  fetch: fromStorage,
  streamOf: streamsOf({ demo: { source: { files: ["https://storage.internal/v0.cmfv"] } } })
})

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
  const server = nodeServerOf(origin.fetch)
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
  /** SAFETY: a server listening on a TCP port states its address as an `AddressInfo`. */
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const master = await fetch(`${base}/demo/master.m3u8`)
  const segment = await fetch(`${base}/demo/v0/1.m4s`, { headers: { range: "bytes=0-1023" } })
  console.log(`${master.status} ${master.headers.get("content-type")}\n${await master.text()}`)
  console.log(`segment: ${segment.status} ${segment.headers.get("content-range")}`)
  server.close()
  await origin.close()
}
