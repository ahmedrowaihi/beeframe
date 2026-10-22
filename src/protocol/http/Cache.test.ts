import { assert, describe, it } from "vitest"
import { liveManifestCache, manifestCache } from "./Cache.ts"

describe("cache policy", () => {
  it("holds a manifest for its age", () => {
    assert.strictEqual(manifestCache(3600), "public, max-age=3600")
  })

  it("holds a live manifest for half its target duration, a low-latency one for a second, and never less", () => {
    assert.strictEqual(liveManifestCache(6, false), "public, max-age=3, stale-while-revalidate=0")
    assert.strictEqual(liveManifestCache(5, false), "public, max-age=2, stale-while-revalidate=0", "never longer than half")
    assert.strictEqual(liveManifestCache(2, false), "public, max-age=1, stale-while-revalidate=0")
    assert.strictEqual(liveManifestCache(0.4, false), "public, max-age=1, stale-while-revalidate=0", "never zero: a manifest held for no time at all is no cache")
    assert.strictEqual(liveManifestCache(6, true), "public, max-age=1, stale-while-revalidate=0")
  })
})
