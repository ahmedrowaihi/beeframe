const RANGE_HEADERS = ["range", "if-range"]
const CONDITIONAL_HEADERS = ["if-none-match", "if-modified-since"]
const RESPONSE_HEADERS = ["content-type", "content-range", "accept-ranges", "etag", "last-modified", "cache-control", "expires"]

const picked = (headers: Readonly<Record<string, string | undefined>>, names: ReadonlyArray<string>) =>
  Object.fromEntries(names.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])))

/** Whether the player's Range goes upstream, and whether its conditionals do. */
export interface Forwarding {
  readonly ignoreRange: boolean
  /**
   * `false` when the bytes served are rewritten: upstream's validators name its own bytes, not the ones served, so no
   * conditional goes, and a Range under If-Range is then answered whole (RFC 9110 13.1.5).
   */
  readonly conditional: boolean
}

/** @internal Only conditional and Range headers go upstream: never the player's cookies, authorization, origin or CMCD. */
export const forwardedHeaders = (headers: Readonly<Record<string, string | undefined>>, { conditional, ignoreRange }: Forwarding): Record<string, string> => {
  if (conditional) return picked(headers, ignoreRange ? CONDITIONAL_HEADERS : [...RANGE_HEADERS, ...CONDITIONAL_HEADERS])
  return ignoreRange || headers["if-range"] !== undefined ? {} : picked(headers, ["range"])
}

/** @internal */
export const passedHeaders = (headers: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  picked(headers, RESPONSE_HEADERS)
