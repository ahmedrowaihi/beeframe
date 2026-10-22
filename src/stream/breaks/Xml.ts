import { type Result } from "beeframe/base/Result"
import { DOMParser, Element } from "@xmldom/xmldom"

/** An XML document's root element, or the first error that makes it no well-formed document. */
export const xmlRootOf = (text: string): Result<Element, string> => {
  const errors: Array<string> = []
  const parser = new DOMParser({ onError: (level, message) => void (level !== "warning" && errors.push(message)) })
  let parsed: ReturnType<DOMParser["parseFromString"]>
  try {
    parsed = parser.parseFromString(text, "application/xml")
  } catch (error) {
    return { ok: false, error: errors[0] ?? String(error) }
  }
  if (errors.length > 0) return { ok: false, error: errors[0]! }
  return parsed.documentElement == null ? { ok: false, error: "no root element" } : { ok: true, value: parsed.documentElement }
}

/** Children by local name, in any namespace. */
export const childrenNamed = (element: Element, name: string): Array<Element> => {
  const found: Array<Element> = []
  for (let node = element.firstChild; node !== null; node = node.nextSibling) {
    if (node instanceof Element && node.localName === name) found.push(node)
  }
  return found
}

/** An element's text, trimmed. */
export const textOf = (element: Element) => (element.textContent ?? "").trim()
