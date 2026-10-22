import { describe, expect, it } from "vitest"
import { err, ok } from "beeframe/base/Result"
import { errorOf, settled, until } from "./Testing.ts"

describe("Testing", () => {
  it("unwraps a failure, and fails on a value", () => {
    expect(errorOf(err("no"))).toBe("no")
    expect(() => errorOf(ok(1))).toThrow("expected a failure, got 1")
  })

  it("asks until it holds, and says whether it did in time", async () => {
    let asked = 0
    expect(await until(() => ++asked === 3, { timeoutMs: 1000, everyMs: 1 })).toBe(true)
    expect(asked).toBe(3)
    expect(await until(() => false, { timeoutMs: 5, everyMs: 1 })).toBe(false)
  })

  it("rejects with the reason its signal aborts with", async () => {
    await expect(until(() => false, { timeoutMs: 1000, everyMs: 1000, signal: AbortSignal.abort("stopped") })).rejects.toBe("stopped")
  })

  it("lets a timer already due run", async () => {
    let ran = false
    setTimeout(() => (ran = true), 0)
    await settled()
    expect(ran).toBe(true)
  })
})
