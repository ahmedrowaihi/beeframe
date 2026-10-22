import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import type { AddressInfo } from "node:net"

/** Where an HTTP/1.0 request, which needs no Host (RFC 9112 3.2 requires one of 1.1 only), is taken to have reached. */
const HOSTLESS = "localhost"

/** How long a socket may idle: past `DELAY_MS_MAX`, the longest a delay fault holds a response open. */
export const IDLE_TIMEOUT_MS = 120_000

export interface NodeOptions {
  readonly port: number
  /** `undefined` listens on every interface. */
  readonly host: string | undefined
  /** A request body larger than this is refused with 413. */
  readonly bodyBytes: number
  /** A socket idle this long is closed. */
  readonly idleTimeoutMs: number
}

export interface Listening {
  /** The port it holds, which `port: 0` leaves to the system. */
  readonly port: number
  readonly close: () => Promise<void>
}

/**
 * A client closes an idle connection a little before the `Keep-Alive: timeout` the server advertises, and a request it
 * sends just before then can sit unread while the event loop is busy; closing at the advertised time resets it
 * (RFC 9112 9.6). The server keeps an idle connection `idleTimeoutMs` past what it advertises, so a stall shorter than
 * that is answered.
 */
const nodeServerOf = (idleTimeoutMs: number) => createServer({ keepAliveTimeoutBuffer: idleTimeoutMs }).setTimeout(idleTimeoutMs)

class BodyTooLarge extends Error {}

/**
 * The body as it arrives, erroring with `BodyTooLarge` once it passes `bodyBytes`. What is left unread is drained
 * rather than destroyed, so the client is still on the connection to read the 413.
 */
const bodyOf = (incoming: IncomingMessage, bodyBytes: number, tooLarge: () => void) => {
  let size = 0
  let controller: ReadableStreamDefaultController<Uint8Array>
  const onData = (chunk: Buffer) => {
    size += chunk.length
    if (size > bodyBytes) {
      drain()
      tooLarge()
      controller.error(new BodyTooLarge())
      return
    }
    controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length))
    if ((controller.desiredSize ?? 0) <= 0) incoming.pause()
  }
  const onEnd = () => controller.close()
  const onError = (cause: Error) => controller.error(cause)
  const drain = () => {
    incoming.off("data", onData).off("end", onEnd).off("error", onError).resume()
  }
  return new ReadableStream<Uint8Array>({
    start: (opened) => {
      controller = opened
      incoming.pause().on("data", onData).once("end", onEnd).once("error", onError)
    },
    pull: () => void incoming.resume(),
    cancel: drain
  })
}

const headersOf = (request: IncomingMessage) => {
  const headers = new Headers()
  for (let i = 0; i < request.rawHeaders.length; i += 2) headers.append(request.rawHeaders[i]!, request.rawHeaders[i + 1]!)
  return headers
}

/** Node's `writeHead` takes a repeated header as an array; `Object.fromEntries` would keep only the last `set-cookie`. */
const nodeHeadersOf = (headers: Headers) => {
  const out: Record<string, string | Array<string>> = Object.fromEntries(headers)
  const cookies = headers.getSetCookie()
  if (cookies.length > 1) out["set-cookie"] = cookies
  return out
}

const respond = async (fetch: (request: Request) => Promise<Response>, bodyBytes: number, incoming: IncomingMessage, outgoing: ServerResponse) => {
  const aborted = new AbortController()
  outgoing.on("close", () => {
    if (!outgoing.writableFinished) aborted.abort()
  })
  if (Number(incoming.headers["content-length"] ?? 0) > bodyBytes) {
    outgoing.writeHead(413).end()
    return
  }
  let tooLarge = false
  const bodied = incoming.method !== "GET" && incoming.method !== "HEAD"
  const answered = fetch(new Request(new URL(incoming.url ?? "/", `http://${incoming.headers.host ?? HOSTLESS}`), {
    method: incoming.method ?? "GET",
    headers: headersOf(incoming),
    body: bodied ? bodyOf(incoming, bodyBytes, () => {
      tooLarge = true
    }) : null,
    signal: aborted.signal,
    duplex: "half"
  }))
  const response = await answered.catch((cause: unknown) => {
    if (tooLarge) return null
    throw cause
  })
  if (tooLarge) {
    await response?.body?.cancel()
    outgoing.writeHead(413).end()
    return
  }
  if (response === null) return
  outgoing.writeHead(response.status, nodeHeadersOf(response.headers))
  if (response.body === null) {
    outgoing.end()
    return
  }
  const reader = response.body.getReader()
  aborted.signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true })
  try {
    for (let read = await reader.read(); read.done !== true; read = await reader.read()) {
      if (!outgoing.write(read.value)) await once(outgoing, "drain", { signal: aborted.signal })
    }
    outgoing.end()
  } catch {
    outgoing.destroy()
  }
}

/**
 * Serves `fetch` on Node's own `http` server: the request body streamed as it arrives up to `bodyBytes` (413 past it),
 * the request's `signal` aborted when the client goes before the response is done, and a response body streamed with
 * backpressure. A `fetch` that throws is logged and answers 500.
 */
export const listen = (fetch: (request: Request) => Promise<Response>, { bodyBytes, host, idleTimeoutMs, port }: NodeOptions): Promise<Listening> => {
  const server = nodeServerOf(idleTimeoutMs).on("request", (incoming, outgoing) => {
    respond(fetch, bodyBytes, incoming, outgoing).catch((cause: unknown) => {
      console.error("Serving a request failed", cause)
      if (outgoing.headersSent) outgoing.destroy()
      else outgoing.writeHead(500).end()
    })
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(port, host, () => {
      resolve({
        // SAFETY: a server listening on a TCP port, which `port` is, reports an AddressInfo
        port: (server.address() as AddressInfo).port,
        close: () => {
          server.closeAllConnections()
          return new Promise((closed) => server.close(() => closed()))
        }
      })
    })
  })
}
