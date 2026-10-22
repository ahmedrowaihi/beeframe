import { assert, describe, it } from "vitest"
import { holds, sheetSecondsOf, type ThumbnailSpec, windowOfEdge, windowOfDuration, windowWithin } from "./Thumbnails.ts"

/** Five across, two down, two seconds a tile: one sheet covers twenty seconds. */
const SPEC: ThumbnailSpec = {
  id: "thumbs",
  tile: { width: 160, height: 90 },
  layout: { columns: 5, rows: 2 },
  secondsPerTile: 2,
  contentType: "image/jpeg",
  bandwidth: 12_000,
  sheet: (n) => `https://sheets.example/${n}.jpg`
}

it("a sheet covers the whole grid, one tile at a time", () => {
  assert.strictEqual(sheetSecondsOf(SPEC), 20)
})

describe("windowOfDuration", () => {
  it("holds every sheet the duration covers, the last one short", () => {
    assert.deepStrictEqual(windowOfDuration(SPEC, { start: 0, end: 60 }), { first: 1, last: 3, start: 0, end: 60, from: 0 })
    assert.deepStrictEqual(windowOfDuration(SPEC, { start: 0, end: 61 }), { first: 1, last: 4, start: 0, end: 61, from: 0 }, "a second past three sheets needs a fourth")
    assert.deepStrictEqual(windowOfDuration(SPEC, { start: 0, end: 20 }), { first: 1, last: 1, start: 0, end: 20, from: 0 })
  })

  it("counts the sheets writeThumbnails writes when a float's width runs past a sheet's end", () => {
    assert.strictEqual(windowOfDuration(SPEC, { start: 0, end: 60 + 1e-9 })?.last, 3)
  })

  it("counts sheets over the video, from its first frame", () => {
    assert.deepStrictEqual(windowOfDuration(SPEC, { start: 0.08, end: 40.08 }), { first: 1, last: 2, start: 0.08, end: 40.08, from: 0.08 })
  })

  it("publishes nothing for a stream with no duration", () => {
    assert.isNull(windowOfDuration(SPEC, { start: 0, end: 0 }))
  })
})

// Sixty seconds of retention over twenty-second sheets: three sheets, and the fourth evicts the first.
describe("windowWithin", () => {
  const whole = windowOfDuration(SPEC, { start: 0, end: 100 })!

  it("holds the sheets a trim's video falls in, numbered as the whole stream numbers them", () => {
    assert.deepStrictEqual(windowWithin(SPEC, whole, { start: 30, end: 70 }), { first: 2, last: 4, start: 0, end: 70, from: 30 })
    assert.deepStrictEqual(windowWithin(SPEC, whole, { start: 40, end: 100 }), { first: 3, last: 5, start: 0, end: 100, from: 40 }, "a trim on a sheet's edge starts at that sheet")
    assert.deepStrictEqual(windowWithin(SPEC, whole, { start: 0, end: 100 }), whole)
  })
})

describe("windowOfEdge", () => {
  const at = (seconds: number) => windowOfEdge(SPEC, seconds, 60)

  /** Half a sheet is a grid with empty cells where a player expects thumbnails, so only whole ones list. */
  it("lists only whole sheets", () => {
    assert.isNull(at(19), "nineteen seconds of media in, no sheet is complete")
    assert.deepStrictEqual(at(20), { first: 1, last: 1, start: 0, end: 20, from: 0 })
    assert.deepStrictEqual(at(39), { first: 1, last: 1, start: 0, end: 20, from: 0 }, "the second sheet is still being covered")
    assert.deepStrictEqual(at(40), { first: 1, last: 2, start: 0, end: 40, from: 0 })
  })

  it("moves the window as the channel publishes past what it retains", () => {
    assert.deepStrictEqual(at(60), { first: 1, last: 3, start: 0, end: 60, from: 0 })
    assert.deepStrictEqual(at(80), { first: 2, last: 4, start: 0, end: 80, from: 20 })
    assert.deepStrictEqual(at(200), { first: 8, last: 10, start: 0, end: 200, from: 140 })
  })

  /**
   * Why this is driven by published media and not by the wall clock. An encoder or a sheet generator
   * running behind real time would otherwise have sheets announced that nobody has made, and a player
   * would fetch 404s where it expected thumbnails.
   */
  it("announces only what the media reaches, however long the channel has been up", () => {
    assert.deepStrictEqual(at(40), { first: 1, last: 2, start: 0, end: 40, from: 0 }, "forty seconds of media is two sheets, whatever the clock says")
    assert.isNull(at(0), "a channel that has published nothing announces nothing")
  })
})

describe("holds", () => {
  it("is what decides a 404 from a read", () => {
    const window = { first: 2, last: 4, start: 0, end: 80, from: 20 }
    assert.isFalse(holds(window, 1), "aged out")
    assert.isTrue(holds(window, 2))
    assert.isTrue(holds(window, 4))
    assert.isFalse(holds(window, 5), "not produced yet")
    assert.isFalse(holds(null, 1), "a stream publishing nothing holds nothing")
  })
})
