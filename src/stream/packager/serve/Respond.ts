import { NO_STORE } from "beeframe/http/Cache"
import { notModified } from "beeframe/http/Conditional"
import { rangedFor } from "beeframe/http/Range"
import type { Hashing } from "beeframe/packager/drm/Hash"
import type { Gen } from "beeframe/gen/Gen"
import { etagOf } from "./Address.ts"
import type { RequestHeaders } from "./Request.ts"

/**
 * What request handling decides, before it is spelled as a web `Response`: `null` is no body at all, which
 * a 304 carries and a zero-length 416 does not, and a stream is a segment still being written.
 *
 * @internal
 */
export interface Responded {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array | ReadableStream<Uint8Array> | null
}

/** @internal */
export const NOT_GET: Responded = { status: 405, headers: { allow: "GET, HEAD", "cache-control": NO_STORE }, body: null }

/**
 * A URL that names no stream: `no-store`, since it says nothing about any stream a CDN could hold on to.
 *
 * @internal
 */
export const NOT_FOUND: Responded = { status: 404, headers: { "cache-control": NO_STORE }, body: null }

const UTF8 = new TextEncoder()

/** @internal */
export const encode = (text: string) => UTF8.encode(text)

/**
 * A response as the origin decides it before the request's conditional and range are read: what it is, how long a
 * cache may hold it, the parts its `ETag` is a digest of — `null` for one no cache may hold under an address — and its
 * body, built only when the request does not hold it already. A body still being written is a stream, sent whole.
 *
 * @internal
 */
export interface Cacheable<E> {
  readonly type: string
  readonly cacheControl: string
  /** Media answers a `Range`; a document is sent whole. */
  readonly ranges: boolean
  readonly parts: ReadonlyArray<string> | null
  readonly body: () => Gen<Uint8Array | ReadableStream<Uint8Array>, E>
  /** A live segment's media quality confidence score, as its publisher stated it, republished in its `CMSD-Static`. */
  readonly mqcs?: number | undefined
}

const ranged = (bytes: Uint8Array, headers: Record<string, string>, request: RequestHeaders): Responded => {
  const answer = rangedFor({ range: request.range, ifRange: request.ifRange }, bytes.length, headers)
  const sent = () => {
    if (answer.status === 206) return bytes.subarray(answer.range.start, answer.range.end + 1)
    return answer.status === 200 ? bytes : new Uint8Array()
  }
  return { status: answer.status, headers: answer.headers, body: sent() }
}

/**
 * Every response the origin addresses is answered here: its `ETag`, a 304 when `If-None-Match` names it, else its
 * body, ranged when it takes ranges. `cmsd` is its `CMSD-Static`, which describes the object, so a 304 states it too.
 *
 * @internal
 */
export function* respond<E>(hashing: Hashing, cacheable: Cacheable<E>, request: RequestHeaders, cmsd: string | undefined): Gen<Responded, E> {
  const etag = cacheable.parts === null ? undefined : yield* etagOf(hashing, cacheable.parts)
  const headers = {
    "content-type": cacheable.type,
    "cache-control": cacheable.cacheControl,
    ...(cacheable.ranges ? { "accept-ranges": "bytes" } : undefined),
    ...(cmsd === undefined ? undefined : { "cmsd-static": cmsd }),
    ...(etag === undefined ? undefined : { etag })
  }
  if (etag !== undefined && notModified(request.ifNoneMatch, etag)) return { status: 304, headers, body: null }
  const body = yield* cacheable.body()
  return cacheable.ranges && body instanceof Uint8Array ? ranged(body, headers, request) : { status: 200, headers, body }
}

/**
 * A web `Response` states no length of its own, and a transport sends a body of unstated length chunked.
 *
 * @internal
 */
export const webOf = (head: boolean, { body, headers, status }: Responded): Response => {
  if (body === null) return new Response(null, { status, headers })
  if (body instanceof Uint8Array) {
    return new Response(head ? null : body, { status, headers: { ...headers, "content-length": String(body.length) } })
  }
  if (head) void body.cancel()
  return new Response(head ? null : body, { status, headers })
}
