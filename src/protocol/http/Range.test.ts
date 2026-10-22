import { assert, describe, it } from "vitest"
import { IMMUTABLE, NO_STORE } from "./Cache.ts"
import { rangedFor, rangeOf } from "./Range.ts"

describe("rangeOf", () => {
  it.each([
    [undefined, null],
    ["bytes=0-99", { start: 0, end: 99 }],
    ["bytes=900-", { start: 900, end: 999 }],
    ["bytes=990-2000", { start: 990, end: 999 }],
    ["bytes=-100", { start: 900, end: 999 }],
    ["bytes=-5000", { start: 0, end: 999 }],
    ["bytes=1000-", "unsatisfiable"],
    ["bytes=-0", "unsatisfiable"],
    ["bytes=5-1", null],
    ["bytes=0-1,5-9", null],
    ["items=0-1", null]
  ] as const)("%s over 1000 bytes is %o", (header, expected) => assert.deepStrictEqual(rangeOf(header, 1000), expected))
})

describe("rangedFor", () => {
  const headers = { "content-type": "video/mp4", "cache-control": IMMUTABLE }

  it("serves the whole body when no range is requested", () => {
    const ranged = rangedFor({ range: undefined, ifRange: undefined }, 1000, headers)
    assert.strictEqual(ranged.status, 200)
    assert.isNull(ranged.range)
    assert.deepStrictEqual(ranged.headers, headers, "and says nothing further about it")
  })

  it("sends the window requested, and states it against the whole length", () => {
    const ranged = rangedFor({ range: "bytes=100-199", ifRange: undefined }, 1000, headers)
    assert.strictEqual(ranged.status, 206)
    assert.deepStrictEqual(ranged.range, { start: 100, end: 199 })
    assert.strictEqual(ranged.headers["content-range"], "bytes 100-199/1000")
    assert.strictEqual(ranged.headers["cache-control"], IMMUTABLE, "a satisfied range keeps the response's own policy")
  })

  it("refuses a range outside the body, states the length, and is never cached", () => {
    const ranged = rangedFor({ range: "bytes=2000-", ifRange: undefined }, 1000, headers)
    assert.strictEqual(ranged.status, 416)
    assert.isNull(ranged.range)
    assert.strictEqual(ranged.headers["content-range"], "bytes */1000")
    assert.strictEqual(ranged.headers["cache-control"], NO_STORE)
  })

  it("serves the whole body for a range RFC 9110 permits ignoring", () => {
    for (const header of ["bytes=0-1,5-9", "items=0-1", "bytes=5-1"]) {
      assert.strictEqual(rangedFor({ range: header, ifRange: undefined }, 1000, headers).status, 200, header)
    }
  })

  it("serves the whole body when If-Range names another representation", () => {
    const tagged = { ...headers, etag: `"a"` }
    assert.strictEqual(rangedFor({ range: "bytes=0-9", ifRange: `"a"` }, 1000, tagged).status, 206)
    assert.strictEqual(rangedFor({ range: "bytes=0-9", ifRange: `"b"` }, 1000, tagged).status, 200)
    assert.strictEqual(rangedFor({ range: "bytes=0-9", ifRange: `"a"` }, 1000, headers).status, 200)
  })
})

/** mulberry32 over a fixed seed: generated cases, and the same ones on every run. */
const randomOf = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const CASES = 200

const intOf = (random: () => number, min: number, max: number) => min + Math.floor(random() * (max - min + 1))

const textOf = (random: () => number, alphabet: string, max: number) =>
  Array.from({ length: Math.floor(random() * (max + 1)) }, () => alphabet[Math.floor(random() * alphabet.length)]!).join("")

describe("properties", () => {
  it("rangeOf returns null, unsatisfiable, or a range inside the body", () => {
    const random = randomOf(1)
    const sizeOrNull = () => (random() < 0.2 ? null : intOf(random, 0, 1_000_000))
    for (let each = 0; each < CASES; each++) {
      const [from, to, total] = [sizeOrNull(), sizeOrNull(), intOf(random, 0, 1_000_000)]
      for (const header of [`bytes=${from ?? ""}-${to ?? ""}`, textOf(random, "bytes=-,0123456789 ;x", 24)]) {
        const range = rangeOf(header, total)
        if (range === null || range === "unsatisfiable") continue
        assert.isTrue(0 <= range.start && range.start <= range.end && range.end < total, `${header} of ${total}: ${JSON.stringify(range)}`)
      }
    }
  })
})
