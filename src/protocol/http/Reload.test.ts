import { assert, describe, expect, it } from "vitest"
import { type Gen, NEVER, run } from "beeframe/gen/Gen"
import { testClock } from "beeframe/gen/Testing"
import { HOLD_POLL, directiveOf, holdReload, holdLimitMs, inWindow, listedWindowOf, partHoldBack, queryOf, reloadStateOf, retainsParts, retainsSegments, type PlaylistEdge } from "./Reload.ts"

/** Four segments, the last of which has two parts written so far; a part target of 0.5 s. */
const edge: PlaylistEdge = { mediaSequence: 2, segments: 4, trailingParts: 2, partTarget: 0.5 }

describe("directiveOf", () => {
  it("reads a directive, and refuses _HLS_part without _HLS_msn", () => {
    assert.deepStrictEqual(directiveOf({ _HLS_msn: "7" }), { msn: 7, part: null })
    assert.deepStrictEqual(directiveOf({ _HLS_msn: "7", _HLS_part: "0" }), { msn: 7, part: 0 })
    assert.strictEqual(directiveOf({}), null)
    assert.strictEqual(directiveOf({ _HLS_part: "1" }), "invalid")
    assert.strictEqual(directiveOf({ _HLS_msn: "7.5" }), "invalid")
    assert.strictEqual(directiveOf({ _HLS_msn: ["7", "8"] }), "invalid", "a repeated parameter names no single segment")
  })
})

describe("queryOf", () => {
  it("reads the directive off a path, keeping a repeated parameter as a list", () => {
    assert.deepStrictEqual(queryOf("live.m3u8?_HLS_msn=9&_HLS_part=2"), { _HLS_msn: "9", _HLS_part: "2" })
    assert.deepStrictEqual(queryOf("live.m3u8"), { _HLS_msn: undefined, _HLS_part: undefined })
    assert.deepStrictEqual(queryOf("live.m3u8?_HLS_msn=9#part"), { _HLS_msn: "9", _HLS_part: undefined })
    assert.deepStrictEqual(queryOf("live.m3u8?_HLS_msn=9&_HLS_msn=10"), { _HLS_msn: ["9", "10"], _HLS_part: undefined })
  })
})

describe("reloadStateOf", () => {
  it("is ready for what the playlist already holds", () => {
    assert.strictEqual(reloadStateOf(edge, { msn: 2, part: null }, 4), "ready", "its first segment")
    assert.strictEqual(reloadStateOf(edge, { msn: 5, part: null }, 4), "ready", "its last segment")
    assert.strictEqual(reloadStateOf(edge, { msn: 6, part: 1 }, 4), "ready", "a part already written")
  })

  it("waits for the next segment, and for a part not yet written", () => {
    assert.strictEqual(reloadStateOf(edge, { msn: 6, part: null }, 4), "wait")
    assert.strictEqual(reloadStateOf(edge, { msn: 6, part: 2 }, 4), "wait")
  })

  // RFC 8216bis 6.2.5.2: a part index past the segment's own count addresses part 0 of the one after it.
  it("rolls a part past the segment's last into part 0 of the next", () => {
    const written = { ...edge, trailingParts: 0 }
    assert.strictEqual(reloadStateOf(written, { msn: 5, part: 4 }, 4), "wait", "part 4 of segment 5 is part 0 of segment 6")
    assert.strictEqual(reloadStateOf(written, { msn: 5, part: 3 }, 4), "ready", "part 3 is still within segment 5")
    assert.strictEqual(reloadStateOf(edge, { msn: 5, part: 4 }, 4), "ready", "and is ready once that part is written")
  })

  it("refuses a directive beyond the Advance Part Limit", () => {
    assert.strictEqual(reloadStateOf(edge, { msn: 8, part: null }, 4), "too-far", "more than two segments ahead")
    assert.strictEqual(reloadStateOf(edge, { msn: 6, part: 8 }, 4), "too-far", "past the last part by more than the limit")
  })

  it("scales the part limit by the part target", () => {
    const short = { ...edge, partTarget: 0.25 }
    assert.strictEqual(reloadStateOf(short, { msn: 6, part: 12 }, 4), "wait", "twelve parts of 0.25 s is within three seconds")
    assert.strictEqual(reloadStateOf(short, { msn: 6, part: 14 }, 4), "too-far")
  })
})

describe("retainsParts", () => {
  // RFC 8216bis 6.2.2: a part is removed once it is more than three target durations from the playlist end.
  it("keeps the parts within three target durations of the end", () => {
    const holds = retainsParts([2, 2, 2])
    assert.strictEqual(holds(10, 16), true, "six seconds back")
    assert.strictEqual(holds(10, 17), false, "seven is past three targets")
  })

  it("takes the target from the longest segment rounded to the nearest integer, as EXT-X-TARGETDURATION states it", () => {
    const holds = retainsParts([1.2, 3.4])
    assert.strictEqual(holds(0, 9), true, "three targets of three seconds")
    assert.strictEqual(holds(0, 10), false)
    assert.strictEqual(retainsParts([3.6])(0, 12), true, "and 3.6 s is a target of four")
  })
})

describe("retainsSegments", () => {
  it("keeps a segment that left a 12 s playlist for its own duration plus the playlist's", () => {
    const holds = retainsSegments(12)
    assert.strictEqual(holds(100, 2, 114), true, "it left the playlist at 114")
    assert.strictEqual(holds(100, 2, 127.9), true)
    assert.strictEqual(holds(100, 2, 128), false, "2 s plus 12 s after it left")
  })
})

describe("holdLimitMs", () => {
  it("holds three target durations, as RFC 8216bis 6.2.5.2 states", () => {
    expect(holdLimitMs(4)).toBe(12_000)
    expect(holdLimitMs(2)).toBe(6000)
    expect(holdLimitMs(0.5), "a sub-second target still holds whole seconds").toBe(3000)
  })
})

it("states PART-HOLD-BACK to the three places a playlist carries", () => {
  assert.strictEqual(partHoldBack(0.5), 1.5)
  assert.strictEqual(partHoldBack(1 / 3), 1)
  assert.strictEqual(partHoldBack(0.333_333), 1)
})

describe("holdReload", () => {

  it("responds from the first poll when its playlist is ready, and reads nothing more", async () => {
    let reads = 0
    function* read(): Gen<string> {
      reads += 1
      return "first"
    }
    const held = await run(holdReload(read, () => ({ state: "ready", targetSeconds: 4 }), HOLD_POLL, testClock(0)), NEVER)
    assert.deepStrictEqual(held, { ok: true, value: { window: "first", verdict: "ready" } })
    assert.strictEqual(reads, 1)
  })

  it("still holds at the hold limit itself, and gives up just past it", async () => {
    const clock = testClock(0)
    let reads = 0
    function* read(): Gen<number> {
      reads += 1
      return reads
    }
    const holding = run(holdReload(read, () => ({ state: "wait", targetSeconds: 1 }), HOLD_POLL, clock), NEVER)
    await run(clock.adjust(holdLimitMs(1)), NEVER)
    assert.strictEqual(reads, holdLimitMs(1) / HOLD_POLL + 1, "a poll at the limit itself still waits")
    await run(clock.adjust(HOLD_POLL), NEVER)
    assert.deepStrictEqual(await holding, { ok: true, value: { verdict: "not-in-time" } })
  })
})

describe("listedWindowOf", () => {
  it("lists a named range, else seconds back from the edge, else everything", () => {
    assert.deepStrictEqual(listedWindowOf({ seconds: 10, within: { start: 1, end: 2 } }, 100), { start: 1, end: 2 })
    assert.deepStrictEqual(listedWindowOf({ seconds: 10, within: null }, 100), { start: 90, end: Number.POSITIVE_INFINITY })
    assert.isNull(listedWindowOf({ seconds: null, within: null }, 100))
  })

  it("keeps media that overlaps the window, never media that only touches it", () => {
    const within = { start: 10, end: 20 }
    assert.isTrue(inWindow(8, 4, within))
    assert.isTrue(inWindow(18, 4, within))
    assert.isFalse(inWindow(6, 4, within))
    assert.isFalse(inWindow(20, 4, within))
  })
})
