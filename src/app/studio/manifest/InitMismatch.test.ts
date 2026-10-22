import { assert, describe, it } from "vitest"
import { initMismatch } from "./InitMismatch.ts"

const playlist = [
  "#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-MAP:URI=\"init-1.m4s\"", "",
  "#EXTINF:2,", "segment-1-1.m4s", "#EXTINF:2,", "segment-1-2.m4s", "#EXTINF:2,", "segment-1-3.m4s", "#EXT-X-ENDLIST", ""
].join("\n")

describe("initMismatch", () => {
  it("opens the named segment with a discontinuity and the second map, and nothing before it", () => {
    const lines = initMismatch(playlist, 3, "init-2.m4s").split("\n")
    const at = lines.indexOf("#EXT-X-DISCONTINUITY")
    assert.deepStrictEqual(lines.slice(at, at + 4), ["#EXT-X-DISCONTINUITY", "#EXT-X-MAP:URI=\"init-2.m4s\"", "#EXTINF:2,", "segment-1-3.m4s"])
    assert.isBelow(lines.indexOf("segment-1-2.m4s"), at)
    assert.strictEqual(lines.filter((line) => line.startsWith("#EXT-X-MAP")).length, 2)
  })

  it("leaves a playlist alone when the stream has no such segment", () => {
    assert.strictEqual(initMismatch(playlist, 4, "init-2.m4s"), playlist)
  })
})
