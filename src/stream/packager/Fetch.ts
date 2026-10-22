import { cappedBytesOf } from "beeframe/http/Body"
import { contentRangeOf } from "beeframe/http/Range"
import { BodyTooLarge, BytesAbsent } from "./Errors.ts"

/** How the origin reads every byte it does not write: the deployment's own fetch. */
export type Fetch = (request: Request) => Promise<Response>

/** What one read through the deployment's fetch returned: `size` is the whole resource's. */
export interface Fetched {
  readonly bytes: Uint8Array
  readonly size: number
  readonly validator: string
}

/**
 * How a message names a source: its path, never its origin or query, since a refusal body reaches the viewer and a
 * deployment's URLs carry its bucket and its signatures.
 *
 * @internal
 */
export const shownOf = (url: string) => {
  try {
    return new URL(url).pathname
  } catch {
    return url.split(/[?#]/)[0]!
  }
}

const sizeOf = (url: string, response: Response, length: number) => {
  if (response.status !== 206) return length
  const range = contentRangeOf(response.headers.get("content-range"))
  if (range === null || range.total === null) throw new Error(`${shownOf(url)} responded 206 with no complete length in its Content-Range`)
  return range.total
}

/** What a read takes of a file: `[begin, end]`, or all of it, failing past `atMost` bytes. */
export type ByteRead = { readonly begin: number; readonly end: number } | { readonly atMost: number }

/**
 * `read` of `url`. A 404 or 410 is absence; any other failure, the fetch's own among them, is a read error. A server
 * that ignores `Range` and responds 200 is read only as far as `end`, and the rest of its body is cancelled.
 */
export const fetchedOf = async (fetch: Fetch, url: string, read: ByteRead): Promise<Fetched> => {
  const range = "atMost" in read ? null : read
  const limit = "atMost" in read ? read.atMost : Number.POSITIVE_INFINITY
  const headers = new Headers()
  if (range !== null) headers.set("range", `bytes=${range.begin}-${range.end}`)
  const response = await fetch(new Request(url, { headers })).catch((cause: unknown) => {
    throw new Error(`${shownOf(url)} could not be fetched`, { cause })
  })
  if (!response.ok) await response.body?.cancel()
  if (response.status === 404 || response.status === 410) throw new BytesAbsent(shownOf(url))
  if (!response.ok) throw new Error(`${shownOf(url)} responded ${response.status}`)
  const ignored = range !== null && response.status === 200
  const skipped = ignored ? 0 : (range?.begin ?? 0)
  const { bytes: held, whole } = await cappedBytesOf(response.body, range === null ? limit : range.end + 1 - skipped)
  if (range === null && !whole) throw new BodyTooLarge(`${shownOf(url)} is larger than ${limit} bytes`)
  const validatorOf = (size: number) => response.headers.get("etag") ?? response.headers.get("last-modified") ?? `${size} bytes`
  if (ignored) {
    const stated = Number(response.headers.get("content-length"))
    if (!whole && !(stated > 0)) throw new Error(`${shownOf(url)} responded 200 to a range with no Content-Length`)
    const size = whole ? held.length : stated
    return { bytes: held.subarray(range.begin, range.end + 1), size, validator: validatorOf(size) }
  }
  const size = sizeOf(url, response, held.length)
  return { bytes: held, size, validator: validatorOf(size) }
}
