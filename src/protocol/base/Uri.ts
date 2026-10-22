/** `text` percent-decoded, or `undefined` for text that is not a UTF-8 percent-encoding. */
export const decodedUri = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text)
  } catch (cause) {
    if (cause instanceof URIError) return undefined
    throw cause
  }
}
