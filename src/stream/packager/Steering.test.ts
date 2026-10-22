import { assert, describe, it } from "vitest"
import { refusalsOf, underPathway } from "./Steering.ts"

const steering = (...pathways: ReadonlyArray<readonly [string, string]>) => ({
  serverUri: "https://steer.example/s",
  pathways: pathways.map(([id, baseUrl]) => ({ id, baseUrl }))
})

describe("refusalsOf", () => {
  it("accepts two pathways that differ, one of them this origin's own URLs", () => {
    assert.deepStrictEqual(refusalsOf(steering(["cdn-a", "https://a.example/"], ["cdn-b", "https://b.example/"])), [])
    assert.deepStrictEqual(refusalsOf(steering(["origin", ""], ["cdn-b", "https://b.example/"])), [])
  })

  it("refuses a single pathway, which is a base URL and not a choice", () => {
    assert.deepStrictEqual(refusalsOf(steering(["cdn-a", "https://a.example/"])), ["one pathway is a base URL, not a choice; state two or more"])
  })

  it("refuses two pathways sharing an id, which one steering response would select both of", () => {
    assert.include(refusalsOf(steering(["cdn", "https://a.example/"], ["cdn", "https://b.example/"])).join("; "), "two pathways state the same id")
  })

  /** A base without a trailing slash joins onto the first path segment: `https://a.examplev0/1.m4s`. */
  it("refuses a base URL that is not a prefix", () => {
    assert.include(refusalsOf(steering(["cdn-a", "https://a.example"], ["cdn-b", "https://b.example/"])).join("; "), "cdn-a must end in a slash")
  })
})

describe("underPathway", () => {
  /**
   * A reference inside a manifest is relative to the manifest, while a pathway's base is another CDN's
   * root, so the directory between them has to be put back. Without it the URL still parses and still
   * looks right, and 404s.
   */
  it("puts the manifest's own directory back between the pathway root and the reference", () => {
    assert.strictEqual(
      underPathway({ id: "a", baseUrl: "https://a.example/" }, "movie-7/", "v0/index.m3u8"),
      "https://a.example/movie-7/v0/index.m3u8"
    )
  })

  it("leaves a reference alone for the pathway that is this origin", () => {
    assert.strictEqual(underPathway({ id: "origin", baseUrl: "" }, "movie-7/", "v0/index.m3u8"), "v0/index.m3u8")
  })
})
