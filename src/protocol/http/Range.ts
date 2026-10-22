import { NO_STORE } from "./Cache.ts"
import { rangeHonoured } from "./Conditional.ts"

export type ByteRange = { readonly start: number; readonly end: number }

/** `null` serves the whole body: no header, a multi-range or a malformed one (RFC 9110 permits ignoring those). */
export const rangeOf = (header: string | undefined, total: number): ByteRange | "unsatisfiable" | null => {
  if (header === undefined) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null) return null
  const [, from = "", to = ""] = match
  if (from === "") {
    if (to === "") return null
    if (Number(to) === 0 || total === 0) return "unsatisfiable"
    return { start: Math.max(0, total - Number(to)), end: total - 1 }
  }
  const start = Number(from)
  if (to !== "" && Number(to) < start) return null
  if (start >= total) return "unsatisfiable"
  return { start, end: to === "" ? total - 1 : Math.min(Number(to), total - 1) }
}

/** What a `Content-Range` header states of a 206: the range sent, and the complete length, `null` when it is `*`. */
export interface ContentRange extends ByteRange {
  readonly total: number | null
}

/** RFC 9110 14.4: a 206's `Content-Range`, or `null` for a header that states no satisfied range. */
export const contentRangeOf = (header: string | null | undefined): ContentRange | null => {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(header?.trim() ?? "")
  if (match === null) return null
  const [, start, end, total] = match
  return { start: Number(start), end: Number(end), total: total === "*" ? null : Number(total) }
}

/**
 * The status and headers a range response carries, and the bytes it sends. The status says what `range` is,
 * so a caller cannot read a window out of a response that sends none.
 */
export type Ranged =
  | { readonly status: 200; readonly headers: Readonly<Record<string, string>>; readonly range: null }
  | { readonly status: 206; readonly headers: Readonly<Record<string, string>>; readonly range: ByteRange }
  | { readonly status: 416; readonly headers: Readonly<Record<string, string>>; readonly range: null }

/** The request headers a range response answers. */
export interface RangeRequest {
  readonly range: string | undefined
  readonly ifRange: string | undefined
}

/**
 * RFC 9110 9.3.1, 13.1.5 and 14.4 over a body of `total` bytes: the whole of it, the window requested, or a refusal
 * that states the length a range could have addressed. An `If-Range` that does not name `headers.etag` strongly
 * gets the whole body. A refusal is never cached — the next request for the same name may well be satisfiable —
 * so it carries `no-store` whatever the response it refuses would have said.
 */
export const rangedFor = ({ ifRange, range }: RangeRequest, total: number, headers: Readonly<Record<string, string>>): Ranged => {
  const wanted = rangeHonoured(ifRange, headers.etag) ? rangeOf(range, total) : null
  if (wanted === null) return { status: 200, headers, range: null }
  if (wanted === "unsatisfiable") {
    return { status: 416, headers: { ...headers, "cache-control": NO_STORE, "content-range": `bytes */${total}` }, range: null }
  }
  return { status: 206, headers: { ...headers, "content-range": `bytes ${wanted.start}-${wanted.end}/${total}` }, range: wanted }
}
