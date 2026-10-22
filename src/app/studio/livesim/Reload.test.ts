import { assert, describe, it } from "vitest"
import { directiveOf, queryOf, reloadStateOf } from "beeframe/http/Reload"
import { reloadState } from "./Bundle.ts"

const complete = `#EXTM3U\n#EXT-X-PART-INF:PART-TARGET=0.5\n#EXT-X-MEDIA-SEQUENCE:3\n#EXTINF:2,\nsegment-1-3.m4s\n#EXTINF:2,\nsegment-1-4.m4s\n`
const playlist = `${complete}#EXT-X-PART:DURATION=0.5,URI="segment-1-5.m4s",BYTERANGE="10@0"\n`

describe("blocking reload", () => {
  it("directiveOf reads _HLS_msn and _HLS_part, and refuses _HLS_part alone", () => {
    assert.isNull(directiveOf({}))
    assert.deepStrictEqual(directiveOf({ _HLS_msn: "4" }), { msn: 4, part: null })
    assert.deepStrictEqual(directiveOf({ _HLS_msn: "4", _HLS_part: "2" }), { msn: 4, part: 2 })
    for (const query of [{ _HLS_part: "0" }, { _HLS_msn: "x" }, { _HLS_msn: "4", _HLS_part: "-1" }, { _HLS_msn: ["4", "5"] }]) {
      assert.strictEqual(directiveOf(query), "invalid")
    }
  })

  it("queryOf reads the directive off a path, and a repeated parameter stays a list", () => {
    assert.deepStrictEqual(directiveOf(queryOf("v0/index.m3u8?_HLS_msn=7&_HLS_part=1")), { msn: 7, part: 1 })
    assert.isNull(directiveOf(queryOf("v0/index.m3u8")))
    assert.strictEqual(directiveOf(queryOf("v0/index.m3u8?_HLS_msn=7&_HLS_msn=8")), "invalid")
  })

  it("reloadState waits for what is coming and refuses what is too far ahead", () => {
    const state = (text: string, msn: number, part: number | null) => reloadState(text, { msn, part }, 4)
    assert.strictEqual(state(playlist, 4, null), "ready")
    assert.strictEqual(state(playlist, 4, 3), "ready")
    assert.strictEqual(state(playlist, 5, 0), "ready")
    assert.strictEqual(state(playlist, 5, 1), "wait")
    assert.strictEqual(state(playlist, 5, null), "wait")
    assert.strictEqual(state(playlist, 5, 6), "wait")
    assert.strictEqual(state(playlist, 6, null), "wait")
    assert.strictEqual(state(playlist, 5, 7), "too-far")
    assert.strictEqual(state(playlist, 7, null), "too-far")
  })

  it("RFC 8216bis 6.2.5.2: a part past a segment's last is part 0 of the next segment", () => {
    assert.strictEqual(reloadState(complete, { msn: 4, part: 4 }, 4), "wait")
    assert.strictEqual(reloadState(playlist, { msn: 4, part: 4 }, 4), "ready")
  })

  it("a reload for a segment the window has already evicted is servable at once", () => {
    assert.strictEqual(reloadState(playlist, { msn: 1, part: null }, 4), "ready")
    assert.strictEqual(reloadState(playlist, { msn: 0, part: 2 }, 4), "ready")
  })

  /**
   * A server holding a reload responds from the numbers it is about to write; a client reads the playlist it wrote.
   * The two must agree on every directive, or a held reload releases at a moment the playlist does not justify.
   */
  it("responds the same from the numbers as from the playlist they produce", () => {
    for (const [text, trailingParts] of [[complete, 0], [playlist, 1]] as const) {
      const edge = { mediaSequence: 3, segments: 2, trailingParts, partTarget: 0.5 }
      for (const msn of [0, 1, 3, 4, 5, 6, 7]) {
        for (const part of [null, 0, 1, 3, 4, 6, 7]) {
          assert.strictEqual(
            reloadStateOf(edge, { msn, part }, 4),
            reloadState(text, { msn, part }, 4),
            `msn ${msn} part ${part} of ${text === complete ? "a complete playlist" : "one with a trailing part"}`
          )
        }
      }
    }
  })
})
