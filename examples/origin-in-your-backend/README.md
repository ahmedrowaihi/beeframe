# The origin inside a backend you already have

[`beeframe/packager`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/packager#readme)
is just-in-time request handling over the WHATWG fetch contract, so a service with its own server mounts it
rather than deploying another one. This example is that mounting: `serve` built once at startup, and its
`fetch` served by Node's own `http` server.

```sh
node examples/origin-in-your-backend/src/Main.ts
```

## What it assembles

A stream's bytes are read by **the host**, not by the origin. The origin reads every byte through the `fetch`
the host passes, over HTTP's contract — a range is a `Range` header, a key the storage does not hold is a
`404`, and the `ETag` identifies the bytes — so the host's fetch is whatever storage it already has: here
`node:fs`, elsewhere an S3 `GetObject` or an internal HTTP call. A `404` is the difference between a 404 a CDN
may keep and a 502 it must not.

```ts
import { open, stat } from "node:fs/promises"
import { rangedFor } from "beeframe/http/Range"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { streamsOf } from "beeframe/packager/Stream"

const storage = new URL("media/", import.meta.url)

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
```

A stream names its files by URL, and its identity is each URL with the validator the host's fetch returned:
the stream name routes a request, and every `ETag`, every manifest and the stream's key are derived from what
the files are, so a republish under the same name with new bytes is new content under new validators.

`serve` takes that one function, `streamOf({ name, variant, request })`; `streamsOf` turns a fixed list into
one. Its `fetch` is `(Request) => Promise<Response>` over `/<stream name>/<file>`, here `/demo/master.m3u8`: it
reads what the path addresses and the conditional and range headers, and failures become responses, never
rejections. A host serving streams under a prefix strips it in its own router — Hono's `app.mount`, Express's
`app.use(prefix, …)`. Every runtime but Node serves that as it is:

```ts
Bun.serve({ fetch: origin.fetch })
Deno.serve(origin.fetch)
export default { fetch: origin.fetch } // a Worker
```

Node's `http` server speaks its own request and response, so the host bridges them — the whole bridge:

```ts
const nodeServerOf = (fetch: (request: Request) => Promise<Response>) =>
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
```

A request body streams in as it arrives. The request's `signal` aborts when the viewer leaves, so a held reload
or a growing segment lets go with them. A body that errors midway — a live segment that stopped being held —
destroys the socket, so a player never takes a cut segment for a whole one. Node keeps an idle connection two
minutes past the `Keep-Alive: timeout` it advertises, so a request a client sends as that runs out is still read
(RFC 9112 9.6). On AWS Lambda, AWS's own
[Lambda Web Adapter](https://github.com/awslabs/aws-lambda-web-adapter) runs this server with response streaming.

## What it prints

The master playlist the origin built from the file its fetch read, and a ranged read of a segment cut out
of the same file:

```
200 application/vnd.apple.mpegurl
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=14056,AVERAGE-BANDWIDTH=12753,CODECS="avc1.64000b",RESOLUTION=160x90,FRAME-RATE=25.000,VIDEO-RANGE=SDR
v0/index.m3u8

segment: 206 bytes 0-1023/3514
```

Nothing was packaged in advance: `media/v0.cmfv` is one CMAF rendition, and the playlists and segment
boundaries are cut from it per request.

`src/Main.test.ts` runs this entry point, which serves over a real socket, and drives `origin.fetch` with real
`Request`s: the master playlist's tags, a `206` with exactly the bytes requested, and a `404` for both an
unknown stream and an unroutable path. It also holds a request open over the bridge, as a blocking reload is
held, and checks that the viewer leaving lets it go.

MIT.
