import { expect, it } from "vitest"
import { isNumber, isRecord, isText, parseJson } from "./Json.ts"

it("parses JSON into a result and guards its kinds", () => {
  expect(parseJson(`{"a":[1,"b"]}`)).toEqual({ ok: true, value: { a: [1, "b"] } })
  expect(parseJson("{").ok).toBe(false)
  expect([isText("a"), isText(1), isNumber(1), isNumber(Infinity), isRecord({}), isRecord([]), isRecord(null)]).toEqual([true, false, true, false, true, false, false])
})
