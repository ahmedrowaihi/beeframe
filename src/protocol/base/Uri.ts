/** `text` percent-decoded, or `undefined` for text that is not a UTF-8 percent-encoding. */
export const decodedUri = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text)
  } catch (cause) {
    if (cause instanceof URIError) return undefined
    throw cause
  }
}

/** The query of a path or URL: what follows its first `?`, up to a `#`; empty where it has none. */
export const queryTextOf = (path: string): string => {
  const hash = path.indexOf("#")
  const target = hash === -1 ? path : path.slice(0, hash)
  const at = target.indexOf("?")
  return at === -1 ? "" : target.slice(at + 1)
}
