const RANGE_HEADERS = ["range", "if-range"]
const CONDITIONAL_HEADERS = ["if-none-match", "if-modified-since"]
const RESPONSE_HEADERS = ["content-type", "content-range", "accept-ranges", "etag", "last-modified", "cache-control", "expires"]

const picked = (headers: Readonly<Record<string, string | undefined>>, names: ReadonlyArray<string>) =>
  Object.fromEntries(names.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])))

/** @internal Only conditional and Range headers go upstream: never the player's cookies, authorization, origin or CMCD. */
export const forwardedHeaders = (headers: Readonly<Record<string, string | undefined>>, ignoreRange: boolean): Record<string, string> =>
  picked(headers, ignoreRange ? CONDITIONAL_HEADERS : [...RANGE_HEADERS, ...CONDITIONAL_HEADERS])

/** @internal */
export const passedHeaders = (headers: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  picked(headers, RESPONSE_HEADERS)
