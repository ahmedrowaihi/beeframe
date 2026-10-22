import { describe, expect, it } from "vitest"
import { Bounded } from "./Bounded.ts"

describe("Bounded", () => {
  it("drops the least recently used past its capacity", () => {
    const kept = new Bounded<string, number>({ capacity: 2 })
    kept.set("a", 1).set("b", 2)
    expect(kept.get("a")).toBe(1)
    kept.set("c", 3)
    expect([...kept.keys()]).toEqual(["a", "c"])
  })

  it("keeps what stays under its weight, and nothing heavier than the whole of it", () => {
    const evicted: Array<string> = []
    const kept = new Bounded<string, number>({ capacity: Infinity, weight: { of: (value) => value, limit: 10 }, evicted: (key) => evicted.push(key) })
    kept.set("a", 4).set("b", 4).set("c", 4)
    expect([...kept.keys()]).toEqual(["b", "c"])
    kept.set("b", 2)
    kept.set("d", 4)
    expect([...kept.keys()]).toEqual(["c", "b", "d"])
    kept.set("huge", 11)
    expect([...kept.keys()]).toEqual(["c", "b", "d"])
    kept.delete("c")
    expect(evicted).toEqual(["a", "huge"])
  })

  it("weighs an entry by its key when the weight asks for it", () => {
    const kept = new Bounded<string, true>({ capacity: Infinity, weight: { of: (_, key) => key.length, limit: 6 } })
    kept.set("aaa", true).set("bb", true).set("cccc", true)
    expect([...kept.keys()]).toEqual(["bb", "cccc"])
  })
})
