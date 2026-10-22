import { describe, expect, it } from "vitest"
import { parseCmcd } from "./Cmcd.ts"
import { serializeCmsdStatic } from "./Cmsd.ts"

describe("CMSD", () => {
  it("writes the static dictionary the way CTA-5006 does", () => {
    expect(serializeCmsdStatic({ objectType: "m", streamType: "v", mqcs: undefined })).toBe("ot=m,st=v")
    expect(parseCmcd(serializeCmsdStatic({ objectType: undefined, streamType: "l", mqcs: undefined }))).toEqual({ st: "l" })
  })

  it("writes a media quality confidence score as MediaPackage does, a string under its AWS key", () => {
    expect(serializeCmsdStatic({ objectType: undefined, streamType: "l", mqcs: 90 })).toBe('st=l,com.amazonaws-mqcs="90"')
  })
})
