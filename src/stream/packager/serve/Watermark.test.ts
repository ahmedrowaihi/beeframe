import { assert, it } from "vitest"
import { neutralised, variantsRefusal } from "./Watermark.ts"

const PLAIN = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2", "#EXTINF:2.0,", "1.m4s", "#EXT-X-ENDLIST", ""]
  .join("\n")

/**
 * A pushed playlist carrying nothing to strip must come back as `undefined` rather than as a
 * reserialised copy: the pass-through serves the publisher's own bytes, and reserialising them would
 * change a document a player may already have cached under the same name.
 */
it("leaves a playlist that discloses nothing alone, byte for byte", () => {
  assert.isUndefined(neutralised(new TextEncoder().encode(PLAIN)))
})

it("refuses a variant list that cannot say which bit a sub-path carries", () => {
  assert.isUndefined(variantsRefusal([{ variant: 1, subPath: "b" }, { variant: 0, subPath: "a" }]))
  assert.include(variantsRefusal([{ variant: 0, subPath: "a" }, { variant: 0, subPath: "b" }]), "same bit")
  assert.include(variantsRefusal([{ variant: 0, subPath: "a" }, { variant: 1, subPath: "a" }]), "same sub-path")
  assert.include(variantsRefusal([{ variant: 0, subPath: "WMPaceInfo" }]), "WMPaceInfo")
  assert.include(variantsRefusal([{ variant: 0, subPath: "a/b" }]), "sub-path is")
})
