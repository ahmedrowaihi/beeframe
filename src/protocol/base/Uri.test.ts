import { expect, it } from "vitest"
import { decodedUri } from "./Uri.ts"

it("decodes a percent-encoding and is undefined for one that is not UTF-8", () => {
  expect(decodedUri("a%20b")).toBe("a b")
  expect(decodedUri("%E0")).toBeUndefined()
  expect(decodedUri("%zz")).toBeUndefined()
})
