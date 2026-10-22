const SCHEME = /^[a-zA-Z][\w+.-]*:/

/** `path` without its query. */
export const fileOf = (path: string): string => path.split("?")[0]!

export const withoutQuery = (url: URL): string => url.href.split(/[?#]/)[0]!

/** A reference such as `chunk-1:2.ts` is a relative path, not a scheme: only http and https name another resource. */
export const resolved = (uri: string, from: URL) => URL.parse(SCHEME.test(uri) && !/^https?:/i.test(uri) ? `./${uri}` : uri, from)
