import { describe, expect, it } from "vitest"
import { forwardedHeaders } from "./Domain.ts"

describe("policies", () => {
  it("forwards only Range and conditional headers", () => {
    const player = { range: "bytes=0-1", cookie: "s=1", authorization: "Bearer p", origin: "http://x", "cmcd-request": "bl=1", "if-none-match": `"e"` }
    expect(forwardedHeaders(player, { ignoreRange: false, conditional: true })).toEqual({ range: "bytes=0-1", "if-none-match": `"e"` })
    expect(forwardedHeaders(player, { ignoreRange: true, conditional: true })).toEqual({ "if-none-match": `"e"` })
  })

  it("forwards no conditional for rewritten bytes, and no Range the player sent under If-Range", () => {
    const player = { range: "bytes=0-1", "if-none-match": `"e"`, "if-modified-since": "Mon, 01 Jan 2024 00:00:00 GMT" }
    expect(forwardedHeaders(player, { ignoreRange: false, conditional: false })).toEqual({ range: "bytes=0-1" })
    expect(forwardedHeaders({ ...player, "if-range": `"e"` }, { ignoreRange: false, conditional: false })).toEqual({})
    expect(forwardedHeaders(player, { ignoreRange: true, conditional: false })).toEqual({})
  })
})
