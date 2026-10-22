import { describe, expect, it } from "vitest"
import { forwardedHeaders } from "./Domain.ts"

describe("policies", () => {
  it("forwards only Range and conditional headers", () => {
    const player = { range: "bytes=0-1", cookie: "s=1", authorization: "Bearer p", origin: "http://x", "cmcd-request": "bl=1", "if-none-match": `"e"` }
    expect(forwardedHeaders(player, false)).toEqual({ range: "bytes=0-1", "if-none-match": `"e"` })
    expect(forwardedHeaders(player, true)).toEqual({ "if-none-match": `"e"` })
  })
})
