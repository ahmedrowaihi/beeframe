import { hexOf } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { staticProtection } from "./Domain.ts"
import { KeyError } from "./Errors.ts"
import { errorOf, valueOf } from "beeframe/gen/Testing"
import { ivStateFor, laneOf } from "./Iv.ts"

const kid = new Uint8Array(16).fill(1)
const key = new Uint8Array(16).fill(2)
const counterOf = (iv: Uint8Array) => BigInt(`0x${hexOf(iv)}`)
const counterSpanOf = (iv: Uint8Array) => (iv.length === 16 ? 2n ** 64n : 2n ** 32n)
const stateOf = (...args: Parameters<typeof ivStateFor>) => valueOf(ivStateFor(...args))
const laneIn = (...args: Parameters<typeof laneOf>) => valueOf(laneOf(...args))
const protectionFor = (scheme: "cbcs" | "cenc", iv?: Uint8Array) => staticProtection({ scheme, kid, key, systems: [], iv })

describe("ivStateFor", () => {
  it("leaves cbcs to its constant IV: no track is seeded", () => {
    assert.deepStrictEqual(stateOf(protectionFor("cbcs"), [1, 2], 7, 0), new Map())
  })

  it("seeds every track of a cenc segment, and segments n and n+1 hold disjoint counter ranges", () => {
    const protection = protectionFor("cenc")
    const [first, second] = [stateOf(protection, [1], 3, 0), stateOf(protection, [1], 4, 0)]
    const [from, next] = [counterOf(first.get(1)!), counterOf(second.get(1)!)]
    const span = counterSpanOf(first.get(1)!)
    assert.strictEqual(span, 2n ** 32n)
    assert.strictEqual(from, 3n * span)
    assert.strictEqual(next, 4n * span)
    assert.isTrue(from + span <= next, `segment 3 may run to ${from + span}, segment 4 starts at ${next}`)
  })

  it("seeds a 16-byte cenc IV above its wider counter", () => {
    const protection = protectionFor("cenc", new Uint8Array(16))
    const iv = stateOf(protection, [1], 5, 0).get(1)!
    assert.strictEqual(iv.length, 16)
    assert.strictEqual(counterSpanOf(iv), 2n ** 64n)
    assert.strictEqual(counterOf(iv), 5n * 2n ** 64n)
  })

  it("counts up from an explicit IV a key exchange bound, rather than discarding it", () => {
    const explicit = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9])
    const protection = protectionFor("cenc", explicit)
    const [first, second] = [stateOf(protection, [1], 1, 0).get(1)!, stateOf(protection, [1], 2, 0).get(1)!]
    const span = counterSpanOf(first)
    assert.strictEqual(counterOf(first), counterOf(explicit) + span, "segment 1 starts one counter span above the IV the server stated")
    assert.strictEqual(counterOf(second) - counterOf(first), span, "and segments stay exactly one span apart, so their counter ranges are disjoint")
  })

  it("gives each track of one segment the same counter, since each trak is seeded independently", () => {
    const state = stateOf(protectionFor("cenc"), [1, 2], 9, 0)
    assert.deepStrictEqual(state.get(1), state.get(2))
    assert.strictEqual(counterOf(state.get(2)!), 9n * 2n ** 32n)
  })

  it("never lets two renditions at one segment number share a counter range", () => {
    const protection = protectionFor("cenc")
    const [first, second] = [stateOf(protection, [1], 7, 0).get(1)!, stateOf(protection, [1], 7, 1).get(1)!]
    const [a, b] = [counterOf(first), counterOf(second)]
    assert.isTrue((b > a ? b - a : a - b) >= counterSpanOf(protection.iv), "two renditions overlapped at the same segment")
  })

  it("keeps one rendition's lane advancing one span per segment", () => {
    const protection = protectionFor("cenc")
    const [first, second] = [stateOf(protection, [1], 3, 2).get(1)!, stateOf(protection, [1], 4, 2).get(1)!]
    assert.strictEqual(counterOf(second) - counterOf(first), counterSpanOf(protection.iv))
  })

  it("keeps renditions disjoint at segment 2^24 and at 0, where lanes used to overlap", () => {
    const protection = protectionFor("cenc")
    const span = counterSpanOf(protection.iv)
    const at = (n: number, lane: number) => counterOf(stateOf(protection, [1], n, lane).get(1)!)
    const [late0, early1] = [at(2 ** 24, 0), at(0, 1)]
    assert.isTrue(late0 + span <= early1 || early1 + span <= late0)
    assert.strictEqual(new Set(Array.from({ length: 32 }, (_, lane) => at(5, lane))).size, 32)
  })

  it("fails past a lane's segments or the lanes, and 16-byte IVs hold more", () => {
    const [narrow, wide] = [protectionFor("cenc"), protectionFor("cenc", new Uint8Array(16))]
    assert.isTrue(ivStateFor(narrow, [1], 2 ** 27 - 1, 31).ok)
    assert.instanceOf(errorOf(ivStateFor(narrow, [1], 2 ** 27, 0)), KeyError)
    assert.instanceOf(errorOf(ivStateFor(narrow, [1], 0, 32)), KeyError)
    assert.isTrue(ivStateFor(wide, [1], 2 ** 27, 0).ok)
  })

  it("takes a lane from the sorted ids, whatever order they are listed in", () => {
    assert.deepStrictEqual(["v0", "v1", "a0"].map((id) => laneIn(["v0", "v1", "a0"], id)), [1, 2, 0])
    assert.deepStrictEqual(["v0", "v1", "a0"].map((id) => laneIn(["a0", "v1", "v0"], id)), [1, 2, 0])
    assert.deepStrictEqual(["main", "video_1080p"].map((id) => laneIn(["video_1080p", "main"], id)), [0, 1])
    assert.deepStrictEqual(["1", "2"].map((id) => laneIn(["2", "1"], id)), [0, 1])
  })

  it("fails for 33 renditions or an id outside the set", () => {
    const ids = Array.from({ length: 33 }, (_, at) => `r${at}`)
    assert.deepStrictEqual(ids.slice(0, 32).map((id) => laneIn(ids.slice(0, 32), id)).sort((a, b) => a - b), Array.from({ length: 32 }, (_, at) => at))
    assert.instanceOf(errorOf(laneOf(ids, "r0")), KeyError)
    assert.instanceOf(errorOf(laneOf(["a"], "b")), KeyError)
  })
})
