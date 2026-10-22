import { describe, expect, it } from "vitest"
import { err, map, messageOf, ok } from "./Result.ts"

describe("Result", () => {
  it("maps a value and passes a failure through", () => {
    expect(map(ok(2), (value) => value + 1)).toEqual({ ok: true, value: 3 })
    expect(map(err("no"), (value: number) => value + 1)).toEqual({ ok: false, error: "no" })
  })

  it("reads an Error's message, and anything else as text", () => {
    expect(messageOf(new TypeError("bad"))).toBe("bad")
    expect(messageOf(42)).toBe("42")
  })
})
