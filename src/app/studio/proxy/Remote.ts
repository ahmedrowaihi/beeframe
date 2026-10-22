import { type Clock, type Gen, attempt, fail, memo, TimedOut, timeout, tryWait } from "beeframe/gen/Gen"
import { getInitSegmentTimescales, readSegmentHead } from "mediabunny"
import { lookup } from "node:dns"
import { lookup as lookupAll } from "node:dns/promises"
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { BlockList, isIP, isIPv6, type LookupFunction, Socket } from "node:net"
import { Readable } from "node:stream"
import type { ProxySource } from "beeframe/spec/media/Spec"
import { passedHeaders } from "./Domain.ts"
import { ProxyNotAllowed, type UpstreamError, UpstreamTooLarge, UpstreamUnreachable } from "beeframe/spec/proxy/Errors"
import { kindOf, MASTER_TTL_MS, ttlMsOf } from "beeframe/breaks/Hls"
import { LISTED_MAX, mpdTtlMs } from "beeframe/studio/manifest/MpdWalk"
import { isDirective } from "beeframe/studio/manifest/Links"
import { withoutQuery } from "beeframe/breaks/Url"
import { messageOf } from "beeframe/base/Result"

/** What a proxy may reach, how long it waits, how much it reads and keeps; `PROXY_DEFAULTS` holds a value for each. */
export interface ProxyOptions {
  /** Hosts a proxy scenario may reach even when they resolve to a loopback, private, link-local or metadata address. */
  readonly allowHosts: ReadonlyArray<string>
  readonly maxRedirects: number
  readonly playlistBytes: number
  /** A blocking reload may hold for three target durations (RFC 8216bis 6.2.5.2). */
  readonly headersTimeoutMs: number
  /** A whole playlist body. */
  readonly playlistTimeoutMs: number
  /** A socket that sends nothing this long is destroyed, so a stalled body fails where it is read. */
  readonly idleTimeoutMs: number
  /** Create's first look at an upstream. */
  readonly classifyTimeoutMs: number
  readonly playlistsCached: number
  /** Init segments whose timescales are kept. */
  readonly initsCached: number
  /** Segment start times kept. */
  readonly startsCached: number
  /** Bytes of a segment's head read to find its `tfdt`. */
  readonly headBytes: number
  readonly initBytes: number
  /** A truncated upstream body with no declared length is read whole to find its half. */
  readonly wholeBytes: number
  /** How long a cached master playlist or static MPD is reused; a live window's own timing decides the rest. */
  readonly masterTtlMs: number
  /** Segment indices one `$Number$` range or `r="-1"` MPD timeline expands to, and media playlists a master may list; a longer time-shift buffer needs a larger one. */
  readonly listedMax: number
}

export const PROXY_DEFAULTS: ProxyOptions = {
  allowHosts: [],
  maxRedirects: 5,
  playlistBytes: 4 * 1024 * 1024,
  headersTimeoutMs: 15_000,
  playlistTimeoutMs: 15_000,
  idleTimeoutMs: 30_000,
  classifyTimeoutMs: 10_000,
  playlistsCached: 1024,
  initsCached: 256,
  startsCached: 1024,
  headBytes: 8192,
  initBytes: 1024 * 1024,
  wholeBytes: 64 * 1024 * 1024,
  masterTtlMs: MASTER_TTL_MS,
  listedMax: LISTED_MAX
}

/** One upstream request, its body unread; the default sends it over `node:http` with every check `remoteOf` documents. */
export type Send = (url: URL, init: { readonly method: string; readonly headers: Record<string, string>; readonly signal: AbortSignal }) => Promise<Response>

const PRIVATE_SUBNETS: ReadonlyArray<readonly [string, number, "ipv4" | "ipv6"]> = [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["168.63.129.16", 32, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"],
  ["255.255.255.255", 32, "ipv4"],
  ["::", 96, "ipv6"],
  ["64:ff9b:1::", 48, "ipv6"],
  ["100::", 64, "ipv6"],
  ["2001::", 32, "ipv6"],
  ["2001:db8::", 32, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["fec0::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"]
]

export interface Fetched {
  readonly status: number
  readonly text: string
  readonly upstreamMs: number
  /** Where the playlist was retrieved from, after redirects. */
  readonly url: URL
  readonly fetchedAt: number
}

export interface Media {
  readonly status: number
  readonly headers: Record<string, string>
  readonly length: number | null
  /** Errors with `UpstreamUnreachable` when upstream fails, or its socket sends nothing for `idleTimeoutMs`. */
  readonly body: ReadableStream<Uint8Array>
  /** `body` read whole, at most `wholeBytes`. */
  whole(): Gen<Uint8Array, UpstreamUnreachable | UpstreamTooLarge>
  /** Frees the upstream connection; a response that will not send `body` must run it. */
  discard(): void
  readonly upstreamMs: number
}


const unreachable = (url: URL) => (cause: unknown) =>
  cause instanceof UpstreamUnreachable ? cause : new UpstreamUnreachable({ error: `Upstream ${withoutQuery(url)} failed: ${messageOf(cause)}` })

export const unreachableWith = (url: URL, status: number) => new UpstreamUnreachable({ error: `Upstream ${withoutQuery(url)} responded ${status}.` })

/** `body`, or `UpstreamUnreachable` naming what was `late` once `ms` pass. */
export function* timedOut<A, E>(body: Gen<A, E>, ms: number, clock: Clock, late: string): Gen<A, E | UpstreamUnreachable> {
  const result = yield* attempt(timeout(body, ms, clock))
  if (result.ok) return result.value
  if (result.error instanceof TimedOut) return yield* fail(new UpstreamUnreachable({ error: `${late} within ${ms / 1000} seconds.` }))
  return yield* fail(result.error)
}

const hextetsOf = (address: string): ReadonlyArray<number> => {
  const [head = "", tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::")
  const words = (part: string) => (part === "" ? [] : part.split(":").map((word) => parseInt(word, 16)))
  const [left, right] = [words(head), tail === undefined ? [] : words(tail)]
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]
}

const orNull = <A>(read: () => A): A | null => {
  try {
    return read()
  } catch {
    return null
  }
}

/** The IPv4 address an IPv4-mapped, NAT64 (RFC 6052) or 6to4 (RFC 3056) address reaches. */
const embeddedIpv4 = (address: string): string | null => {
  const words = orNull(() => hextetsOf(address))
  if (words === null) return null
  const dotted = (high: number, low: number) => [high >> 8, high & 255, low >> 8, low & 255].join(".")
  if (words[0] === 0x2002) return dotted(words[1]!, words[2]!)
  const prefix = words.slice(0, 6).join(":")
  return prefix === "0:0:0:0:0:65535" || prefix === "100:65435:0:0:0:0" ? dotted(words[6]!, words[7]!) : null
}

const refusedBy = (allowHosts: ReadonlyArray<string>) => {
  const allowed = new Set(allowHosts)
  const blocked = new BlockList()
  for (const [address, prefix, type] of PRIVATE_SUBNETS) blocked.addSubnet(address, prefix, type)
  return (host: string, address: string) => {
    if (allowed.has(host)) return false
    if (!isIPv6(address)) return blocked.check(address, "ipv4")
    const ipv4 = embeddedIpv4(address)
    return blocked.check(address, "ipv6") || (ipv4 !== null && blocked.check(ipv4, "ipv4"))
  }
}

/** @internal Checks the addresses a connection actually uses, so a name cannot rebind to a private address after `guard` passed it. */
export const pinnedLookup = (allowHosts: ReadonlyArray<string>, resolve: LookupFunction): LookupFunction => {
  const refused = refusedBy(allowHosts)
  return (hostname, options, callback) =>
    resolve(hostname, options, (error, address, family) => {
      const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address]
      const private_ = error === null ? addresses.find((candidate) => refused(hostname, candidate)) : undefined
      if (private_ === undefined) return callback(error, address, family)
      callback(Object.assign(new Error(`${hostname} resolved to ${private_}, a private address`), { code: "ECONNREFUSED" }), address, family)
    })
}

/** Sockets are destroyed after `idleMs` without data, so a stalled body fails where it is read. */
const idle = <A extends HttpAgent>(agent: A, idleMs: number) => {
  const connect = agent.createConnection.bind(agent)
  agent.createConnection = (connection, callback) => {
    const socket = connect(connection, callback)
    if (socket instanceof Socket) socket.setTimeout(idleMs, () => socket.destroy(new Error(`sent nothing for ${idleMs / 1000} seconds`)))
    return socket
  }
  return agent
}

const NO_BODY = new Set([101, 204, 205, 304])

const responseOf = (message: IncomingMessage) => {
  const headers = new Headers()
  for (const [name, value] of Object.entries(message.headers)) {
    for (const each of Array.isArray(value) ? value : [value]) if (each !== undefined) headers.append(name, each)
  }
  const status = message.statusCode ?? 502
  if (NO_BODY.has(status)) message.resume()
  return new Response(NO_BODY.has(status) ? null : Readable.toWeb(message),{ status, headers })
}

/** Every request over keep-alive agents whose lookup refuses a private address and whose sockets time out when idle. */
export const nodeSend = ({ allowHosts, idleTimeoutMs }: Pick<ProxyOptions, "allowHosts" | "idleTimeoutMs">): Send => {
  const agentOptions = { keepAlive: true, lookup: pinnedLookup(allowHosts, lookup) }
  const agents = { http: idle(new HttpAgent(agentOptions), idleTimeoutMs), https: idle(new HttpsAgent(agentOptions), idleTimeoutMs) }
  return (url, { headers, method, signal }) =>
    new Promise((resolve, reject) => {
      const send = url.protocol === "https:" ? httpsRequest : httpRequest
      const request = send(url, { method, headers, signal, agent: url.protocol === "https:" ? agents.https : agents.http }, (message) => resolve(responseOf(message)))
      request.on("error", reject)
      request.end()
    })
}

/** The body as it arrives, every failure an `UpstreamUnreachable` naming `url`; cancelling it frees the connection. */
const mappedBody = (body: ReadableStream<Uint8Array> | null, url: URL): ReadableStream<Uint8Array> => {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      reader ??= body?.getReader()
      if (reader === undefined) return controller.close()
      try {
        const next = await reader.read()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      } catch (cause) {
        controller.error(unreachable(url)(cause))
      }
    },
    cancel: (reason) => (reader ?? body)?.cancel(reason)
  })
}

const discarded = (response: Response) => void response.body?.cancel().catch(() => {})

function* collected(body: ReadableStream<Uint8Array> | null, url: URL, cap: number, stop: "over" | "at"): Gen<Buffer, UpstreamUnreachable | UpstreamTooLarge> {
  const reader = body?.getReader()
  const chunks: Array<Uint8Array> = []
  let size = 0
  try {
    while (reader !== undefined) {
      const next = yield* tryWait(() => reader.read(), unreachable(url))
      if (next.done) break
      size += next.value.length
      chunks.push(next.value)
      if (stop === "at" && size >= cap) break
      if (stop === "over" && size > cap) return yield* fail(new UpstreamTooLarge({ error: `Upstream ${withoutQuery(url)} is larger than ${cap} bytes.` }))
    }
    return Buffer.concat(chunks)
  } finally {
    reader?.cancel().catch(() => {})
  }
}

const ttlMsOfPlaylist = (text: string, { listedMax, masterTtlMs }: ProxyOptions) => {
  const kind = kindOf(text)
  if (kind === "dash") return mpdTtlMs(text, listedMax)
  if (kind !== "hls") return 0
  return orNull(() => ttlMsOf(text, masterTtlMs)) ?? 0
}

/** Policy-checked upstream fetches: private addresses refused, redirects re-checked, reads capped, playlists and segment facts cached. */
export interface Remote {
  /** A playlist or MPD, cached on live refresh rules unless a delivery directive requests a fresh one; failures are not cached. */
  playlist(source: ProxySource, url: URL): Gen<Fetched, UpstreamError>
  media(source: ProxySource, url: URL, method: string, headers: Record<string, string>): Gen<Media, UpstreamError>
  /** A 200 or 206 body of at most `initBytes`. */
  init(source: ProxySource, url: URL, range: string | null): Gen<Uint8Array, UpstreamError>
  /** An init segment's media timescales by track id, fetched once. */
  timescales(source: ProxySource, init: URL, range: string | null): Gen<ReadonlyMap<number, number>, UpstreamError>
  /** Media seconds a segment's first tfdt starts at, by its head and its init segment's timescales, each fetched once. */
  segmentStart(source: ProxySource, segment: URL, init: URL, range: string | null): Gen<number, UpstreamError>
}

interface Kept {
  readonly fetched: Fetched
  readonly expiresAt: number
}

/** Every request goes through `send`; `nodeSend(config)` is the one that refuses a private address at connect time too. */
export const remoteOf = (config: ProxyOptions, clock: Clock, send: Send): Remote => {
  const allowed = new Set(config.allowHosts)
  const refused = refusedBy(config.allowHosts)

  function* guard(url: URL): Gen<void, UpstreamError> {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return yield* fail(new ProxyNotAllowed({ error: `Only http and https upstreams are proxied, not ${url.protocol}` }))
    }
    const host = url.hostname.replace(/^\[|\]$/g, "")
    if (allowed.has(host)) return
    const addresses = isIP(host) !== 0 ? [host] : yield* tryWait(
      () => lookupAll(host, { all: true }).then((found) => found.map(({ address }) => address)),
      () => new UpstreamUnreachable({ error: `Upstream host ${host} does not resolve.` })
    )
    const address = addresses.find((candidate) => refused(host, candidate))
    if (address !== undefined) {
      return yield* fail(new ProxyNotAllowed({
        error: `${host} is ${address}, a loopback, private, link-local, multicast or metadata address; add it to the allowed hosts to proxy it.`
      }))
    }
  }

  function* follow(source: ProxySource, url: URL, method: string, headers: Record<string, string>) {
    const started = clock.now()
    const origin = new URL(source.url).origin
    let current = url
    for (let hop = 0; ; hop++) {
      yield* guard(current)
      const sent = current.origin === origin ? { ...headers, ...source.headers } : headers
      const at = current
      const response = yield* timedOut(
        tryWait((signal) => send(at, { method: method === "HEAD" ? "HEAD" : "GET", headers: { ...sent, "accept-encoding": "identity" }, signal }), unreachable(at)),
        config.headersTimeoutMs,
        clock,
        `Upstream ${withoutQuery(at)} sent no headers`
      )
      const location = response.headers.get("location")
      if (response.status < 300 || response.status > 399 || location === null) {
        return { response, url: current, upstreamMs: clock.now() - started }
      }
      discarded(response)
      if (hop === config.maxRedirects) {
        return yield* fail(new UpstreamUnreachable({ error: `Upstream ${withoutQuery(url)} redirected more than ${config.maxRedirects} times.` }))
      }
      current = new URL(location, current)
      current.username = ""
      current.password = ""
    }
  }

  function* fetchPlaylist(source: ProxySource, url: URL): Gen<Fetched, UpstreamError> {
    return yield* timedOut((function*() {
      const fetchedAt = clock.now()
      const { response, upstreamMs, url: final } = yield* follow(source, url, "GET", {})
      const { playlistBytes } = config
      const length = response.headers.get("content-length")
      if (length !== null && Number(length) > playlistBytes) {
        discarded(response)
        return yield* fail(new UpstreamTooLarge({ error: `Upstream ${withoutQuery(url)} is larger than ${playlistBytes} bytes.` }))
      }
      const bytes = yield* collected(response.body, final, playlistBytes, "over")
      return { status: response.status, text: bytes.toString("utf8").replace(/^﻿/, ""), upstreamMs, url: final, fetchedAt }
    })(), config.playlistTimeoutMs, clock, `Upstream ${withoutQuery(url)} did not finish sending`)
  }

  function* initOf(source: ProxySource, url: URL, range: string | null): Gen<Uint8Array, UpstreamError> {
    const { response, url: final } = yield* follow(source, url, "GET", range === null ? {} : { range })
    if (response.status !== 200 && response.status !== 206) {
      discarded(response)
      return yield* fail(unreachableWith(final, response.status))
    }
    return new Uint8Array(yield* collected(response.body, final, config.initBytes, "over"))
  }

  const playlists = memo<Kept, UpstreamError>({ capacity: config.playlistsCached })
  const scales = memo<ReadonlyMap<number, number>, UpstreamError>({ capacity: config.initsCached })
  const starts = memo<number, UpstreamError>({ capacity: config.startsCached })

  function* kept(source: ProxySource, url: URL): Gen<Kept, UpstreamError> {
    const fetched = yield* fetchPlaylist(source, url)
    const ttlMs = fetched.status === 200 ? ttlMsOfPlaylist(fetched.text, config) : 0
    return { fetched, expiresAt: clock.now() + ttlMs }
  }

  /** A load this call started is its answer however soon it expires; one it found expired is loaded again. */
  function* playlist(source: ProxySource, url: URL): Gen<Fetched, UpstreamError> {
    if (isDirective(url)) return yield* fetchPlaylist(source, url)
    const key = JSON.stringify([url.href, source])
    let mine = false
    const held = yield* playlists.get(key, () => {
      mine = true
      return kept(source, url)
    })
    if (clock.now() < held.expiresAt) return held.fetched
    playlists.delete(key)
    if (mine) return held.fetched
    return (yield* playlists.get(key, () => kept(source, url))).fetched
  }

  const timescales = (source: ProxySource, init: URL, range: string | null) =>
    scales.get(JSON.stringify([source, init.href, range]), function*() {
      return getInitSegmentTimescales(yield* initOf(source, init, range))
    })

  function* startOf(source: ProxySource, segment: URL, init: URL, range: string | null): Gen<number, UpstreamError> {
    const { response, url: final } = yield* follow(source, segment, "GET", { range: `bytes=0-${config.headBytes - 1}` })
    if (response.status !== 200 && response.status !== 206) {
      discarded(response)
      return yield* fail(unreachableWith(final, response.status))
    }
    const head = yield* collected(response.body, final, config.headBytes, "at")
    const byTrack = yield* timescales(source, init, range)
    const time = readSegmentHead(head)
    const scale = time?.trackId == null ? undefined : byTrack.get(time.trackId)
    if (time?.ticks == null || scale === undefined) {
      return yield* fail(new UpstreamUnreachable({ error: `Upstream ${withoutQuery(final)} has no tfdt an ad can continue from.` }))
    }
    return time.ticks / scale
  }

  function* media(source: ProxySource, url: URL, method: string, headers: Record<string, string>): Gen<Media, UpstreamError> {
    const { response, upstreamMs, url: final } = yield* follow(source, url, method, headers)
    const declared = response.headers.get("content-length")
    return {
      status: response.status,
      headers: passedHeaders(Object.fromEntries(response.headers)),
      length: declared === null ? null : Number(declared),
      body: mappedBody(response.body, final),
      whole: () => collected(response.body, final, config.wholeBytes, "over"),
      discard: () => discarded(response),
      upstreamMs
    }
  }

  return {
    playlist,
    media,
    init: initOf,
    timescales,
    segmentStart: (source, segment, init, range) => starts.get(JSON.stringify([source, segment.href, init.href, range]), () => startOf(source, segment, init, range))
  }
}
