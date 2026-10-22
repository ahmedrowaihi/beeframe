import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { getSegmentCompositionOffset } from "mediabunny"
import { inDecodeOrder } from "./Media.ts"

const fixtures = fileURLToPath(new URL("fixtures", import.meta.resolve("beeframe/ingest/Path")))
const bytesOf = (file: string) => new Uint8Array(readFileSync(join(fixtures, file)))

describe("inDecodeOrder", () => {
  const segment = bytesOf("v0-1.cmfv")

  it("zeroes every composition offset, so presentation order is decode order", () => {
    const init = bytesOf("v0-init.cmfv")
    assert.notStrictEqual(getSegmentCompositionOffset(segment, init), 0, "the fixture must carry reordering for this to be testing anything")
    assert.strictEqual(getSegmentCompositionOffset(inDecodeOrder(segment), init), 0)
  })

  it("leaves the segment the same length, so nothing downstream of the edit moves", () => {
    assert.strictEqual(inDecodeOrder(segment).length, segment.length)
  })

  /** The samples themselves must be untouched: the fault is a lie about when to show them, not different pictures. */
  it("leaves the media data byte for byte, so only the timing is wrong", () => {
    const after = inDecodeOrder(segment)
    const mdat = segment.findIndex((_, at) => String.fromCharCode(...segment.subarray(at, at + 4)) === "mdat")
    assert.isAbove(mdat, 0)
    assert.deepStrictEqual([...after.subarray(mdat)], [...segment.subarray(mdat)])
    assert.isFalse(after.subarray(0, mdat).every((byte, at) => byte === segment[at]), "and the header it rewrote did change")
  })

  it("leaves a segment that states no offsets alone", () => {
    const init = bytesOf("v0-init.cmfv")
    assert.deepStrictEqual([...inDecodeOrder(init)], [...init])
  })
})
