import { describe, expect, it } from "vitest"
import { cuesFor } from "./Cues.ts"

/** The spanning cues catch a player that drops a cue crossing a segment edge, so they must cross one. */
describe("cuesFor", () => {
  const segment = 4
  const cues = cuesFor(0, 24, segment)

  it("covers the duration requested, one cue per segment plus the spanning ones", () => {
    expect(cues.length).toBeGreaterThanOrEqual(24 / segment)
    expect(cues.at(-1)!.timestamp).toBeLessThan(24)
  })

  it("starts every cue inside the stream and ends it inside too", () => {
    for (const cue of cues) {
      expect(cue.timestamp, cue.text).toBeGreaterThanOrEqual(0)
      expect(cue.timestamp + cue.duration, cue.text).toBeLessThanOrEqual(24 + segment)
      expect(cue.duration, cue.text).toBeGreaterThan(0)
    }
  })

  it("gives every cue a distinct identifier, since a player keyed on them would drop a duplicate", () => {
    const ids = cues.map((cue) => cue.identifier)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.every((id) => id !== undefined)).toBe(true)
  })

  it("makes the spanning cues actually span a segment boundary, which is the whole point of them", () => {
    const spanning = cues.filter((cue) => cue.text.startsWith("spanning"))
    expect(spanning.length).toBeGreaterThan(0)
    for (const cue of spanning) {
      const crossed = Math.ceil(cue.timestamp / segment) * segment
      expect(cue.timestamp, cue.text).toBeLessThan(crossed)
      expect(cue.timestamp + cue.duration, cue.text).toBeGreaterThan(crossed)
    }
  })

  it("never leaves a cue sitting exactly on a boundary, where a player may place it either side", () => {
    for (const cue of cues) expect(cue.timestamp % segment, cue.text).not.toBe(0)
  })

  it("yields at least one cue however short the stream, so a text track is never empty", () => {
    expect(cuesFor(0, 1, segment).length).toBeGreaterThanOrEqual(1)
    expect(cuesFor(0, 0, segment).length).toBeGreaterThanOrEqual(1)
  })

  it("offsets from the start it was given, so a clip's cues land in the clip", () => {
    for (const cue of cuesFor(100, 8, segment)) expect(cue.timestamp, cue.text).toBeGreaterThanOrEqual(100)
  })
})
