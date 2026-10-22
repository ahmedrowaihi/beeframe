import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, expect, it } from "vitest"
import { FRAMES_KEY } from "beeframe/studio/findings/Timeline"
import { inDecodeOrder } from "beeframe/studio/manifest/Media"
import { STATE, type TimelineEntry } from "beeframe/spec/sessions/Domain"
import { completedSegmentParts, endedWithFlatFrames, reorderingLost, reordersFrames } from "./Readings.ts"

const fixtures = join(import.meta.dirname, "..", "..", "src", "runtime", "ingest", "fixtures")
const bytesOf = (file: string) => new Uint8Array(readFileSync(join(fixtures, file)))

describe("reordersFrames", () => {
  const segment = bytesOf("v0-1.cmfv")

  it("reads a segment that states composition offsets, and one that does not", () => {
    assert.isTrue(reordersFrames(segment), "the fixture carries B-frames")
    assert.isFalse(reordersFrames(inDecodeOrder(segment)), "and states none once they are zeroed")
  })

  it("says nothing of an init segment, which carries no samples", () => {
    assert.isFalse(reordersFrames(bytesOf("v0-init.cmfv")))
  })
})

describe("reorderingLost", () => {
  const segments = ["v0-1.cmfv", "v0-2.cmfv", "v0-3.cmfv"].map(bytesOf)

  it("finds nothing in a stream that never changes", () => {
    assert.isNull(reorderingLost(segments))
    assert.isNull(reorderingLost(segments.map(inDecodeOrder)), "a stream with no B-frames at all is not a fault")
  })

  /** The shape a packager produces when it latches a reorder depth on one segment and keeps it. */
  it("names the segment a stream stopped stating them at, and the one it started again at", () => {
    const lost = [segments[0]!, inDecodeOrder(segments[1]!), inDecodeOrder(segments[2]!)]
    assert.deepStrictEqual(reorderingLost(lost), { at: 1, to: false })
    const back = [inDecodeOrder(segments[0]!), inDecodeOrder(segments[1]!), segments[2]!]
    assert.deepStrictEqual(reorderingLost(back), { at: 2, to: true }, "an encoder re-initialising is what cleared it in production")
  })

  it("has nothing to compare with fewer than two segments", () => {
    assert.isNull(reorderingLost([]))
    assert.isNull(reorderingLost([segments[0]!]))
  })
})

const frames = (at: number, count: number): TimelineEntry => ({ kind: "player", at, cmcd: { [FRAMES_KEY]: count } })
const state = (at: number, s: keyof typeof STATE): TimelineEntry => ({ kind: "player", at, cmcd: { sta: STATE[s] } })
const request = (at: number): TimelineEntry => ({ kind: "request", at, requestIndex: 0 })

describe("endedWithFlatFrames", () => {
  it("is true when the last `count` reports are equal and nonzero, with no play state", () => {
    expect(endedWithFlatFrames([frames(0, 50), frames(5, 97), frames(10, 97), frames(15, 97)], 3)).toBe(true)
  })

  it("is false while frames still advance, with too few reports, or at zero", () => {
    expect(endedWithFlatFrames([frames(0, 97), frames(5, 97), frames(10, 98)], 3)).toBe(false)
    expect(endedWithFlatFrames([frames(0, 97), frames(5, 97)], 3)).toBe(false)
    expect(endedWithFlatFrames([frames(0, 0), frames(5, 0), frames(10, 0)], 3)).toBe(false)
  })

  it("skips records that carry no frame count and requests", () => {
    expect(endedWithFlatFrames([frames(0, 97), state(1, "fatal"), request(2), frames(5, 97)], 2)).toBe(true)
  })
})

describe("completedSegmentParts", () => {
  const complete = ["#EXTM3U", '#EXT-X-PART:DURATION=1.0,URI="s0.m4s",BYTERANGE="10@0"', "#EXTINF:2.0,", "s0.m4s"]
  const written = ['#EXT-X-PART:DURATION=1.0,URI="s1.m4s",BYTERANGE="10@0"', '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="s1.m4s",BYTERANGE-START=10']

  it("names the parts a listed segment still carries", () => {
    assert.deepStrictEqual(completedSegmentParts([...complete, ...written].join("\n")), ["s0.m4s"])
  })

  it("is empty once the listed segment has dropped its parts", () => {
    assert.deepStrictEqual(completedSegmentParts(["#EXTM3U", "#EXTINF:2.0,", "s0.m4s", ...written].join("\n")), [])
  })

  it("ignores parts of a segment the playlist does not list, whatever the hint names", () => {
    const open = ['#EXT-X-PART:DURATION=1.0,URI="s1-p0.m4s"', '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="s1-p1.m4s"']
    assert.deepStrictEqual(completedSegmentParts([...complete, ...open].join("\n")), ["s0.m4s"])
  })

  it("leaves out the part the preload hint names, listed or not", () => {
    const hinted = [...complete, '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="s0.m4s"']
    assert.deepStrictEqual(completedSegmentParts(hinted.join("\n")), [])
  })
})
