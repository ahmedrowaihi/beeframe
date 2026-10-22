import { describe, expect, it } from "vitest"
import { bitReaderOf, bitWriterOf } from "./Bits.ts"

describe("bits", () => {
  it("read back what the writer put, wider than 32 bits too", () => {
    const reader = bitReaderOf(Uint8Array.from(bitWriterOf().put(1, 1).put(0x1_2345_6789, 33).put(5, 3).put(0xab, 8).bytes()), 0)
    expect([reader.bits(1), reader.bits(33), reader.bits(3), reader.bits(8)]).toEqual([1, 0x1_2345_6789, 5, 0xab])
    expect(reader.exhausted).toBe(false)
  })

  it("pads the last byte with zeros", () => {
    expect(bitWriterOf().put(0b101, 3).bytes()).toEqual([0b1010_0000])
  })

  it("reads exp-Golomb codes", () => {
    const reader = bitReaderOf(Uint8Array.of(0b1010_0110, 0b0100_0000), 0)
    expect([reader.ue(), reader.ue(), reader.ue(), reader.se()]).toEqual([0, 1, 2, 2])
  })

  it("reads zeros past the end and says so", () => {
    const reader = bitReaderOf(Uint8Array.of(0xff), 0)
    expect(reader.skip(4).bits(8)).toBe(0xf0)
    expect(reader.exhausted).toBe(true)
  })

  it("is exhausted by an exp-Golomb code longer than 32 bits", () => {
    const reader = bitReaderOf(Uint8Array.of(0, 0, 0, 0, 0, 0xff, 0xff, 0xff), 0)
    expect(reader.ue()).toBe(0)
    expect(reader.exhausted).toBe(true)
  })

  it("starts at a byte", () => {
    expect(bitReaderOf(Uint8Array.of(1, 2), 1).bits(8)).toBe(2)
  })
})
