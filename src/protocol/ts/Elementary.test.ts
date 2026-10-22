import { describe, expect, it } from "vitest"
import { bytesOfBase64 } from "beeframe/base/Bytes"
import { frameRateOf, isInterlacedRecord, recordFactsOf, recordVpsOf, streamFactsOf } from "./Elementary.ts"
import { AVC_AAC, HEVC_AC3 } from "./fixtures/Muxed.ts"
import { pesReaderOf, readTables, tablesOf } from "./Ts.ts"

/** Each stream's facts, read from its first PES that states them. */
const factsIn = (base64: string) => {
  const ts = bytesOfBase64(base64)!
  const tables = tablesOf()
  readTables(tables, ts)
  const streams = [...tables.programs.values()].flatMap((program) => program.streams)
  const facts = new Map<string, ReturnType<typeof streamFactsOf>>()
  for (const { data, pid } of pesReaderOf()(ts, () => true)) {
    const codec = streams.find((stream) => stream.pid === pid)?.codec
    if (codec !== undefined && !facts.has(codec)) {
      const found = streamFactsOf(codec, data)
      if (found !== undefined) facts.set(codec, found)
    }
  }
  return Object.fromEntries(facts)
}

const ue = (value: number) => {
  const code = (value + 1).toString(2)
  return "0".repeat(code.length - 1) + code
}

const INTERLACED_SPS_BITS = ["01000010", "00000000", "00101000", ue(0), ue(0), ue(0), ue(0), ue(1), "0", ue(119), ue(33), "0", "0", "1", "1", ue(0), ue(0), ue(0), ue(2), "0", "1"].join("").padEnd(72, "0")

/** A field-coded 1920x1080 AVC SPS NAL unit, its header kept, cut short in its VUI. */
const INTERLACED_SPS = Uint8Array.of(0x67, ...Array.from({ length: INTERLACED_SPS_BITS.length / 8 }, (_, at) => Number.parseInt(INTERLACED_SPS_BITS.slice(at * 8, at * 8 + 8), 2)))

describe("streamFactsOf", () => {
  it("reads an AVC picture's size and scan from its SPS, no frame rate from timing the fork's encoder marks variable, and AAC's channels and rate from ADTS", () => {
    expect(factsIn(AVC_AAC)).toEqual({
      avc: { kind: "video", width: 320, height: 180, frameRate: undefined, scan: "progressive" },
      aac: { kind: "audio", channels: 2, sampleRate: 48_000 }
    })
  })

  it("reads an HEVC picture's from its SPS past the short-term reference sets, and AC-3's from its syncframe", () => {
    expect(factsIn(HEVC_AC3)).toEqual({
      hevc: { kind: "video", width: 640, height: 360, frameRate: 30, scan: "progressive" },
      ac3: { kind: "audio", channels: 6, sampleRate: 48_000 }
    })
  })

  it("reads an interlaced AVC picture's frame height from a field-coded SPS, its cropping applied", () => {
    expect(streamFactsOf("avc", Uint8Array.of(0, 0, 1, ...INTERLACED_SPS))).toEqual({ kind: "video", width: 1920, height: 1080, frameRate: undefined, scan: "interlaced" })
  })

  it("reads the same SPS out of an avcC, and nothing from one cut short before its picture size", () => {
    const avcC = (nal: Uint8Array) => Uint8Array.of(1, 0x42, 0, 0x28, 0xff, 0xe1, 0, nal.length, ...nal, 0)
    expect(recordFactsOf("avc", avcC(INTERLACED_SPS))).toMatchObject({ width: 1920, height: 1080, scan: "interlaced" })
    expect(isInterlacedRecord("avc", avcC(INTERLACED_SPS))).toBe(true)
    expect(isInterlacedRecord("vp9", avcC(INTERLACED_SPS))).toBe(false)
    expect(recordFactsOf("avc", avcC(INTERLACED_SPS.subarray(0, 6)))).toBeUndefined()
  })

  it("finds an hvcC's VPS among its parameter set arrays", () => {
    const vps = Uint8Array.of(0x40, 0x01, 0x0c)
    const sps = Uint8Array.of(0x42, 0x01, 0x01)
    const hvcC = Uint8Array.of(...new Uint8Array(22), 2, 0x80 | 33, 0, 1, 0, sps.length, ...sps, 0x80 | 32, 0, 1, 0, vps.length, ...vps)
    expect(recordVpsOf(hvcC)).toEqual(vps)
    expect(recordVpsOf(Uint8Array.of(...new Uint8Array(22), 0))).toBeUndefined()
  })

  it("reads a frame rate from presentation times B-frames reorder", () => {
    expect(frameRateOf([0.08, 0.24, 0.16, 0.12, 0.2, 0.4, 0.32, 0.28])).toBe(25)
    expect(frameRateOf([0, 1001 / 30000, 2002 / 30000])).toBe(29.97)
    expect(frameRateOf([1])).toBeUndefined()
  })

  it("states nothing for a payload that carries no parameter set or header", () => {
    expect(streamFactsOf("avc", Uint8Array.of(0, 0, 1, 0x09, 0xf0))).toBeUndefined()
    expect(streamFactsOf("aac", new Uint8Array(16))).toBeUndefined()
    expect(streamFactsOf("opus", new Uint8Array(16))).toBeUndefined()
  })
})
