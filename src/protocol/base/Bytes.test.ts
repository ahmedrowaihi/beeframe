import { describe, expect, it } from "vitest"
import { base64Of, base64UrlOf, bytesOfBase64, bytesOfBase64Url, bytesOfHex, concat, hexOf, sameBytes, utf8Of } from "./Bytes.ts"

const samples = Array.from({ length: 200 }, (_, n) => Uint8Array.from({ length: n % 67 }, (_, at) => (n * 31 + at * 17) & 0xff))

describe("the codecs", () => {
  it("match Node's Buffer encodings", () => {
    for (const bytes of samples) {
      expect(hexOf(bytes)).toBe(Buffer.from(bytes).toString("hex"))
      expect(base64Of(bytes)).toBe(Buffer.from(bytes).toString("base64"))
      expect(base64UrlOf(bytes)).toBe(Buffer.from(bytes).toString("base64url"))
    }
  })

  it("read back what they wrote, base64 with its padding or without", () => {
    for (const bytes of samples) {
      expect(bytesOfHex(hexOf(bytes))).toEqual(bytes)
      expect(bytesOfHex(hexOf(bytes).toUpperCase())).toEqual(bytes)
      expect(bytesOfBase64(base64Of(bytes))).toEqual(bytes)
      expect(bytesOfBase64(base64Of(bytes).replace(/=+$/, ""))).toEqual(bytes)
      expect(bytesOfBase64Url(base64UrlOf(bytes))).toEqual(bytes)
    }
  })

  it("refuse text that is not their encoding", () => {
    for (const text of ["abc", "zz", "0x1f", " 1f"]) expect(bytesOfHex(text), text).toBeUndefined()
    for (const text of ["a b c", "***", "A", "AAAAA", "AA-_"]) expect(bytesOfBase64(text), text).toBeUndefined()
    for (const text of ["AA+/", "A"]) expect(bytesOfBase64Url(text), text).toBeUndefined()
  })
})

describe("concat and sameBytes", () => {
  it("join in order and compare by content", () => {
    const joined = concat(Uint8Array.of(1), new Uint8Array(0), Uint8Array.of(2, 3))
    expect(joined).toEqual(Uint8Array.of(1, 2, 3))
    expect(sameBytes(joined, Uint8Array.of(1, 2, 3))).toBe(true)
    expect(sameBytes(joined, Uint8Array.of(1, 2, 4))).toBe(false)
    expect(sameBytes(joined, Uint8Array.of(1, 2))).toBe(false)
  })
})

describe("utf8Of", () => {
  it("reads what TextEncoder writes", () => {
    const text = "Ascii, é, 中文, 😀 and \u{10ffff}"
    expect(utf8Of(new TextEncoder().encode(text))).toBe(text)
  })

  it("reads each byte that begins no well-formed sequence as U+FFFD, overlong forms and surrogates among them", () => {
    expect(utf8Of(Uint8Array.of(0x41, 0xc0, 0x80, 0xed, 0xa0, 0x80, 0xff, 0x42))).toBe("A������B")
  })
})
