import { describe, expect, it } from "vitest"
import { rollUpLine } from "./Captions.ts"

/** A CEA-608 decoder silently drops a pair whose parity is not odd, so one bad byte hides a caption. */
const hasOddParity = (byte: number) => {
  let ones = 0
  for (let bits = byte; bits !== 0; bits >>= 1) ones += bits & 1
  return ones % 2 === 1
}

describe("rollUpLine", () => {
  it("gives every byte odd parity, which is what a decoder checks before it renders anything", () => {
    for (const text of ["HELLO", "a quick brown fox", "", "0123456789", "~!@#$%^&*()"]) {
      for (const { byte0, byte1 } of rollUpLine(text)) {
        expect(hasOddParity(byte0), `byte0 ${byte0} of ${JSON.stringify(text)}`).toBe(true)
        expect(hasOddParity(byte1), `byte1 ${byte1} of ${JSON.stringify(text)}`).toBe(true)
      }
    }
  })

  it("opens with roll-up and a carriage return before any text, or a decoder has no row to write into", () => {
    const pairs = rollUpLine("HI")
    expect(pairs.length).toBeGreaterThanOrEqual(3)
    expect(pairs[0]?.byte0 && pairs[0].byte0 & 0x7f).toBe(0x14)
    expect(pairs[1]?.byte0 && pairs[1].byte0 & 0x7f).toBe(0x14)
  })

  it("carries printable ASCII only, upper-cased, since CEA-608 has no lower case", () => {
    const text = (pairs: ReadonlyArray<{ byte0: number; byte1: number }>) =>
      pairs.slice(2).flatMap(({ byte0, byte1 }) => [byte0 & 0x7f, byte1 & 0x7f])
        .filter((byte) => byte >= 0x20 && byte <= 0x7e)
        .map((byte) => String.fromCharCode(byte))
        .join("")
    expect(text(rollUpLine("hello"))).toContain("HELLO")
    expect(text(rollUpLine("café"))).toContain("CAF")
  })

  it("replaces what it cannot carry rather than emitting a byte outside the printable range", () => {
    for (const { byte0, byte1 } of rollUpLine("tab\there\nnewline\u0000nul")) {
      for (const byte of [byte0 & 0x7f, byte1 & 0x7f]) {
        expect(byte === 0x14 || byte === 0x25 || byte === 0x2d || byte === 0 || (byte >= 0x20 && byte <= 0x7e), `byte ${byte}`).toBe(true)
      }
    }
  })
})
