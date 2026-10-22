import { expect, it } from "vitest"
import { decodedUri, queryTextOf } from "./Uri.ts"

it("decodes a percent-encoding and is undefined for one that is not UTF-8", () => {
  expect(decodedUri("a%20b")).toBe("a b")
  expect(decodedUri("%E0")).toBeUndefined()
  expect(decodedUri("%zz")).toBeUndefined()
})

it("reads a path's query up to its fragment", () => {
  expect(queryTextOf("v0/index.m3u8?_HLS_msn=7#at")).toBe("_HLS_msn=7")
  expect(queryTextOf("v0/index.m3u8#a?b")).toBe("")
  expect(queryTextOf("v0/index.m3u8")).toBe("")
})
