/** `parts` in one array, in order. */
export const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  let length = 0
  for (const part of parts) length += part.length
  const bytes = new Uint8Array(length)
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.length
  }
  return bytes
}

export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  for (let at = 0; at < a.length; at++) if (a[at] !== b[at]) return false
  return true
}

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"))

/**
 * One meaning per name: hex is lowercase with no prefix, base64 is RFC 4648 4 written padded and read with or without
 * its padding (RFC 8941 4.2.7), base64url is RFC 4648 5 written unpadded. A decoder takes no whitespace and returns
 * `undefined` for what is not its encoding. Written by hand, as neither `atob` nor `Buffer` is in the language.
 */
export const hexOf = (bytes: Uint8Array): string => {
  let text = ""
  for (const byte of bytes) text += HEX[byte]!
  return text
}

export const bytesOfHex = (text: string): Uint8Array | undefined => {
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) return undefined
  const bytes = new Uint8Array(text.length / 2)
  for (let at = 0; at < bytes.length; at++) bytes[at] = Number.parseInt(text.slice(at * 2, at * 2 + 2), 16)
  return bytes
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

const encoded = (bytes: Uint8Array, digits: string, padded: boolean) => {
  let text = ""
  for (let at = 0; at < bytes.length; at += 3) {
    const n = (bytes[at]! << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0)
    text += digits[n >> 18]! + digits[(n >> 12) & 63]!
    if (at + 1 < bytes.length) text += digits[(n >> 6) & 63]!
    else if (padded) text += "="
    if (at + 2 < bytes.length) text += digits[n & 63]!
    else if (padded) text += "="
  }
  return text
}

const decoded = (text: string, digits: string): Uint8Array | undefined => {
  const content = text.length % 4 === 0 ? text.replace(/={1,2}$/, "") : text
  if (content.length % 4 === 1) return undefined
  const bytes = new Uint8Array(Math.floor((content.length * 6) / 8))
  let at = 0
  let bits = 0
  let held = 0
  for (const character of content) {
    const digit = digits.indexOf(character)
    if (digit === -1) return undefined
    held = ((held << 6) | digit) & 0xffffff
    bits += 6
    if (bits < 8) continue
    bits -= 8
    bytes[at++] = (held >> bits) & 0xff
  }
  return bytes
}

export const base64Of = (bytes: Uint8Array): string => encoded(bytes, BASE64, true)

export const bytesOfBase64 = (text: string): Uint8Array | undefined => decoded(text, BASE64)

export const base64UrlOf = (bytes: Uint8Array): string => encoded(bytes, BASE64URL, false)

export const bytesOfBase64Url = (text: string): Uint8Array | undefined => decoded(text, BASE64URL)

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 24
  for (let bit = 0; bit < 8; bit++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1
  return crc >>> 0
})

/** CRC-32/MPEG-2 (ISO/IEC 13818-1 Annex A, SCTE 35 9.6): poly 0x04C11DB7, init 0xFFFFFFFF, no reflection, no xorout. */
export const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff
  for (const byte of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0
  return crc
}

const UTF8_SEQUENCES = [
  { lead: 0xe0, mask: 0x1f, following: 1, least: 0x80 },
  { lead: 0xf0, mask: 0x0f, following: 2, least: 0x800 },
  { lead: 0xf8, mask: 0x07, following: 3, least: 0x10000 }
] as const

const codePointAt = (bytes: Uint8Array, at: number) => {
  const lead = bytes[at]!
  if (lead < 0x80) return { code: lead, length: 1 }
  const sequence = UTF8_SEQUENCES.find((each) => lead >= 0xc0 && lead < each.lead)
  if (sequence === undefined) return undefined
  let code = lead & sequence.mask
  for (let each = 1; each <= sequence.following; each++) {
    const next = bytes[at + each]
    if (next === undefined || (next & 0xc0) !== 0x80) return undefined
    code = code * 64 + (next & 0x3f)
  }
  if (code < sequence.least || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return undefined
  return { code, length: sequence.following + 1 }
}

/** `bytes` decoded as UTF-8, each byte that does not begin a well-formed sequence read as U+FFFD, as a `TextDecoder` reads them. */
export const utf8Of = (bytes: Uint8Array): string => {
  const codes: Array<number> = []
  for (let at = 0; at < bytes.length;) {
    const read = codePointAt(bytes, at)
    codes.push(read === undefined ? 0xfffd : read.code)
    at += read === undefined ? 1 : read.length
  }
  let text = ""
  for (let at = 0; at < codes.length; at += 4096) text += String.fromCodePoint(...codes.slice(at, at + 4096))
  return text
}

/** ISO/IEC 13818-1 2.6: each descriptor of a descriptor loop, its tag and its body; a length past the loop's end clips the body to it. */
export function* descriptorsOf(loop: Uint8Array): Generator<{ readonly tag: number; readonly body: Uint8Array }> {
  for (let at = 0; at + 2 <= loop.length; at += 2 + loop[at + 1]!) yield { tag: loop[at]!, body: loop.subarray(at + 2, at + 2 + loop[at + 1]!) }
}
