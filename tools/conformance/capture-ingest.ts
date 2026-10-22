import { createReadStream, createWriteStream, mkdirSync, statSync, type WriteStream } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { spawn } from "node:child_process"
import { connect, createServer as createRawServer } from "node:net"
import { dirname, join } from "node:path"

/**
 * Records what a real encoder pushes, so the wire contract is a fixture rather than a reading of the
 * spec: headers, framing and arrival times of every chunk, bodies for the first few of each kind. Raw
 * `node:http` because the framing is the subject, and nothing here may take the server down — a capture
 * costs an encoder run that cannot be repeated cheaply.
 *
 *   pnpm capture-ingest
 *   CAPTURE_PORT=9000 CAPTURE_DIR=/tmp/x CAPTURE_BODIES_PER_ROUTE=5 CAPTURE_MAX_MB=2000 pnpm capture-ingest
 */

const PORT = Number(process.env.CAPTURE_PORT ?? process.env.PORT ?? 8000)
/**
 * When set, every request must open with this path part or it is refused and never written: exposed
 * to the internet, a recorder that takes any `PUT` is a disk anyone may fill. The encoder is given a
 * destination that starts with it, and what follows is the push as the encoder spelled it.
 */
const SECRET = process.env.CAPTURE_SECRET ?? ""
const DIR = process.env.CAPTURE_DIR ?? join(process.cwd(), "capture")
/** Bodies kept per path shape: enough to diff one against the next, not a recording of the whole run. */
const BODIES_PER_ROUTE = Number(process.env.CAPTURE_BODIES_PER_ROUTE ?? 4)
/** What the capture may write before it keeps metadata only, so a long run cannot fill the disk. */
const MAX_BYTES = Number(process.env.CAPTURE_MAX_MB ?? 4096) * 1_048_576
/**
 * What the raw copy of every connection may come to. Separate from the body budget and far smaller,
 * because it holds every byte of every push rather than a few of each kind: a run long enough to be
 * interesting will otherwise fill the disk and take the recorder down with it.
 */
const RAW_MAX_BYTES = Number(process.env.CAPTURE_RAW_MAX_MB ?? 512) * 1_048_576

interface Piece {
  readonly at: number
  readonly bytes: number
}

const started = Date.now()
let count = 0
let written = 0
let bodiesStopped = false
const totals = new Map<string, { requests: number; bytes: number; bodies: number }>()
const failures: Array<string> = []

/**
 * `/live/ch1/video_1/4.cmfv` -> `/live/ch1/video_1/<n>.cmfv`, and MediaLive's own
 * `Streams(v.cmfv)/Segment(1789983527)` -> `Streams(v.cmfv)/Segment(<n>)`, so a channel's routes read
 * at a glance and the body budget counts a rendition once rather than once per segment.
 */
const routeOf = (path: string) =>
  path.replace(/\?.*$/, "?…").replace(/\((\d+)\)/g, "(<n>)").replace(/\/\d+(?=\.|$)/g, "/<n>")

/** A pushed path is the encoder's to choose, so it is clamped under the capture root like any ingest. */
const safeUnder = (root: string, path: string) => {
  const cleaned = decodeURIComponent((path.split("?")[0] ?? "")).replace(/^\/+/, "")
  const full = join(root, cleaned)
  return full.startsWith(root + "/") ? full : null
}

/** Every Nth push returns `503`, to see what the encoder does with a failure. 0 leaves them all succeeding. */
const FAIL_EVERY = Number(process.env.CAPTURE_FAIL_EVERY ?? 0)

mkdirSync(DIR, { recursive: true })
/** Appended, never truncated: restarting the recorder must not throw away a capture that cannot be repeated. */
const log = createWriteStream(join(DIR, "requests.jsonl"), { flags: "a" })
log.on("error", (error) => failures.push(`log: ${error.message}`))

/** A number per TCP connection, so the log says which pushes were sent down the same one. */
const connections = new WeakMap<object, number>()
let connectionCount = 0
const connectionOf = (request: IncomingMessage) => {
  const socket: object | null = request.socket
  if (socket === null) return null
  const known = connections.get(socket)
  if (known !== undefined) return known
  connections.set(socket, ++connectionCount)
  return connectionCount
}

/** The push as the encoder spelled it, with the secret taken off the front, or `undefined` for one not for us. */
const behindSecret = (url: string) => {
  if (SECRET === "") return url
  const wanted = `/${SECRET}`
  if (url === wanted) return "/"
  return url.startsWith(`${wanted}/`) ? url.slice(wanted.length) : undefined
}

const record = (request: IncomingMessage, response: ServerResponse) => {
  const openedAt = Date.now()
  const url = request.url ?? "/"
  const path = behindSecret(url)
  if (path === undefined) {
    request.resume()
    response.writeHead(404, { "content-length": "0" })
    response.end()
    return
  }
  /** A tar of what has been captured, so a recorder that runs where its disk does not survive can be emptied. */
  if (request.method === "GET" && path === "/_capture.tar") {
    request.resume()
    response.writeHead(200, { "content-type": "application/x-tar" })
    spawn("tar", ["-cf", "-", "-C", DIR, "."]).stdout.pipe(response)
    return
  }

  /**
   * The log alone, from a byte offset: watching a run means reading the few thousand bytes that are
   * new, not the whole capture again. `?from=` is where the last read stopped, which the reader knows
   * because this says how long the log now is.
   */
  if (request.method === "GET" && path.startsWith("/_capture/log")) {
    request.resume()
    const from = Number(new URL(path, "http://x").searchParams.get("from") ?? 0)
    const at = join(DIR, "requests.jsonl")
    const size = statSync(at, { throwIfNoEntry: false })?.size ?? 0
    response.writeHead(200, {
      "content-type": "application/x-ndjson",
      /** So the next read can request exactly what it has not seen. */
      "x-log-bytes": String(size),
      "x-capture-requests": String(count),
      "x-capture-raw-bytes": String(rawWritten)
    })
    if (from >= size) return void response.end()
    createReadStream(at, { start: from }).pipe(response)
    return
  }
  const n = ++count
  const route = `${request.method} ${routeOf(path)}`
  const pieces: Array<Piece> = []
  let bytes = 0

  const seen = totals.get(route) ?? { requests: 0, bytes: 0, bodies: 0 }
  const keepBody = request.method !== "DELETE" && seen.bodies < BODIES_PER_ROUTE && !bodiesStopped
  totals.set(route, { ...seen, requests: seen.requests + 1, bodies: seen.bodies + (keepBody ? 1 : 0) })

  /**
   * Written before a byte of the body arrives: a push the encoder abandons half way is exactly the
   * event worth having, and a record made only on success would be the one thing missing from it.
   */
  const opened = {
    n,
    startedAt: new Date(openedAt).toISOString(),
    method: request.method ?? "?",
    path,
    httpVersion: request.httpVersion,
    /** Which pushes shared a connection, so keeping one open per track can be told from opening one per segment. */
    connection: connectionOf(request),
    headers: request.headers,
    /** Order and case as they arrived; the lowercased map above loses both, and a contract is written in both. */
    rawHeaders: request.rawHeaders,
    chunked: request.headers["transfer-encoding"]?.includes("chunked") === true,
    statedLength: request.headers["content-length"] === undefined ? null : Number(request.headers["content-length"])
  }

  let file: WriteStream | null = null
  const target = keepBody ? safeUnder(DIR, path) : null
  if (target !== null) {
    try {
      mkdirSync(dirname(target), { recursive: true })
      file = createWriteStream(target)
      file.on("error", (error) => {
        failures.push(`${path}: ${error.message}`)
        file = null
      })
    } catch (error) {
      failures.push(`${path}: ${String(error)}`)
    }
  }

  const status = FAIL_EVERY > 0 && n % FAIL_EVERY === 0 ? 503 : 200

  const finish = (how: "end" | "aborted") => {
    try {
      file?.end()
      if (written > MAX_BYTES && !bodiesStopped) {
        bodiesStopped = true
        process.stdout.write(`\n  ** ${(MAX_BYTES / 1_048_576).toFixed(0)} MB written: keeping metadata only from here **\n\n`)
      }
      const counted = totals.get(route)
      if (counted !== undefined) totals.set(route, { ...counted, bytes: counted.bytes + bytes })
      const entry = {
        ...opened,
        how,
        bytes,
        pieces,
        /** A chunked push may carry trailers after its last chunk; they are part of what was sent. */
        trailers: Object.keys(request.trailers).length === 0 ? undefined : request.trailers,
        status,
        openMs: Date.now() - openedAt,
        file: target === null ? null : target.slice(DIR.length + 1)
      }
      log.write(`${JSON.stringify(entry)}\n`)
      const framing = opened.chunked ? `chunked ${pieces.length} pieces / ${Date.now() - openedAt}ms` : `${bytes} bytes`
      const mark = how === "aborted" ? " ABORTED" : ""
      process.stdout.write(`${String(n).padStart(6)}  ${opened.method.padEnd(6)} ${path.slice(0, 58).padEnd(58)} ${framing}${mark}\n`)
    } catch (error) {
      failures.push(`finish ${path}: ${String(error)}`)
    }
  }

  request.on("data", (chunk: Buffer) => {
    pieces.push({ at: Date.now() - openedAt, bytes: chunk.length })
    bytes += chunk.length
    written += chunk.length
    file?.write(chunk)
  })

  request.on("aborted", () => finish("aborted"))

  request.on("error", (error) => {
    failures.push(`${path}: ${error.message}`)
  })

  request.on("end", () => {
    finish("end")
    try {
      /** Interface-1 wants a success it can carry on from; a refusal is worth sending only on purpose. */
      response.writeHead(status, { "content-length": "0" })
      response.end()
    } catch (error) {
      failures.push(`respond ${path}: ${String(error)}`)
    }
  })
}

const server = createServer((request, response) => {
  try {
    record(request, response)
  } catch (error) {
    failures.push(`record: ${String(error)}`)
    try {
      response.writeHead(200, { "content-length": "0" })
      response.end()
    } catch {
      /** The connection went away mid-response; the push is already recorded. */
    }
  }
})

/** A push held open for a whole segment must not be cut short by a timeout meant for ordinary requests. */
server.requestTimeout = 0
server.headersTimeout = 0
server.keepAliveTimeout = 120_000
server.maxRequestsPerSocket = 0
server.on("clientError", (error, socket) => {
  failures.push(`client: ${error.message}`)
  socket.destroy()
})

/** A capture that cannot be repeated is worth more than a clean exit: stay up, and say what broke. */
process.on("uncaughtException", (error) => failures.push(`uncaught: ${error.message}`))
process.on("unhandledRejection", (error) => failures.push(`unhandled: ${String(error)}`))

/**
 * Every byte of every connection, both ways, before anything parses it. What the HTTP layer below
 * writes is a reading of the push; this is the push itself — request line, header case and order,
 * chunk framing, trailers, pipelining — so a question nobody thought of during the run can still
 * be checked afterwards. The parsed log stays, because it is what makes the raw bytes searchable.
 */
const RAW = join(DIR, "raw")
mkdirSync(RAW, { recursive: true })

const INTERNAL = PORT + 1
let rawConnections = 0
let rawWritten = 0
let rawStopped = false

const tee = createRawServer((client) => {
  const id = ++rawConnections
  const openedAt = Date.now()
  const upstream = connect(INTERNAL, "127.0.0.1")
  const fromClient = createWriteStream(join(RAW, `${id}.client`))
  const fromServer = createWriteStream(join(RAW, `${id}.server`))
  const timing = createWriteStream(join(RAW, `${id}.timing.jsonl`))
  timing.write(`${JSON.stringify({ connection: id, openedAt: new Date(openedAt).toISOString(), from: client.remoteAddress })}\n`)

  const note = (direction: "client" | "server", chunk: Buffer) => {
    timing.write(`${JSON.stringify({ direction, at: Date.now() - openedAt, bytes: chunk.length })}\n`)
  }

  client.on("data", (chunk: Buffer) => {
    written += chunk.length
    rawWritten += chunk.length
    if (rawWritten > RAW_MAX_BYTES && !rawStopped) {
      rawStopped = true
      process.stdout.write(`\n  ** raw copy stopped at ${(RAW_MAX_BYTES / 1_048_576).toFixed(0)} MB; the log and bodies carry on **\n\n`)
    }
    if (!rawStopped) fromClient.write(chunk)
    note("client", chunk)
    upstream.write(chunk)
  })
  upstream.on("data", (chunk: Buffer) => {
    if (!rawStopped) fromServer.write(chunk)
    note("server", chunk)
    client.write(chunk)
  })

  const close = (why: string) => {
    timing.write(`${JSON.stringify({ closed: why, at: Date.now() - openedAt })}\n`)
    for (const stream of [fromClient, fromServer, timing]) stream.end()
    client.destroy()
    upstream.destroy()
  }
  client.on("end", () => upstream.end())
  upstream.on("end", () => client.end())
  client.on("close", () => close("client"))
  upstream.on("close", () => close("upstream"))
  client.on("error", (error) => failures.push(`raw client ${id}: ${error.message}`))
  upstream.on("error", (error) => failures.push(`raw upstream ${id}: ${error.message}`))
})

tee.on("error", (error) => failures.push(`tee: ${error.message}`))

server.listen(INTERNAL, "127.0.0.1", () => {
  tee.listen(PORT, () => {
    process.stdout.write(`capture-ingest on http://localhost:${PORT} -> ${DIR}\n`)
    process.stdout.write(`raw bytes of every connection under ${RAW}/ (.client, .server, .timing.jsonl)\n`)
    process.stdout.write(`parsed log in requests.jsonl; bodies: first ${BODIES_PER_ROUTE} per route, up to ${(MAX_BYTES / 1_048_576).toFixed(0)} MB\n`)
    process.stdout.write(SECRET === "" ? "open: every push is taken, so do not expose this\n\n" : `behind /${SECRET}/, and GET /${SECRET}/_capture.tar takes the capture away\n\n`)
  })
})

const summarise = () => {
  const ran = Math.max(1, Math.round((Date.now() - started) / 1000))
  process.stdout.write(`\n\n${count} requests over ${ran}s (${(count / ran).toFixed(1)}/s), ${(written / 1_048_576).toFixed(1)} MB received\n\n`)
  for (const [route, each] of [...totals.entries()].sort((a, b) => b[1].requests - a[1].requests)) {
    process.stdout.write(
      `  ${String(each.requests).padStart(6)} req  ${(each.bytes / 1_048_576).toFixed(1).padStart(8)} MB  ${String(each.bodies).padStart(3)} kept  ${route}\n`
    )
  }
  if (failures.length > 0) {
    process.stdout.write(`\n  ${failures.length} problems, first few:\n`)
    for (const each of failures.slice(0, 8)) process.stdout.write(`    ${each}\n`)
  } else {
    process.stdout.write(`\n  nothing failed to record\n`)
  }
  process.stdout.write(`\nwritten to ${DIR}\n`)
  log.end(() => process.exit(0))
}

process.on("SIGINT", summarise)
process.on("SIGTERM", summarise)
