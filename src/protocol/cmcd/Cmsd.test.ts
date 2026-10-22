import { describe, expect, it } from "vitest"
import { parseCmcd } from "./Cmcd.ts"
import { mqcsEntryOf, mqcsOf, serializeCmsdStatic } from "./Cmsd.ts"

describe("CMSD", () => {
  it("writes the static dictionary the way CTA-5006 does", () => {
    expect(serializeCmsdStatic({ objectType: "m", streamType: "v", mqcs: undefined })).toBe("ot=m,st=v")
    expect(parseCmcd(serializeCmsdStatic({ objectType: undefined, streamType: "l", mqcs: undefined }))).toEqual({ st: "l" })
  })

  it("writes a media quality confidence score as MediaPackage does, a string under its AWS key", () => {
    expect(serializeCmsdStatic({ objectType: undefined, streamType: "l", mqcs: 90 })).toBe('st=l,com.amazonaws-mqcs="90"')
  })

  it("reads back the score it writes, and a bare integer, and nothing outside 0 to 100", () => {
    expect(mqcsOf(mqcsEntryOf(87))).toBe(87)
    expect(mqcsOf("ot=v,com.amazonaws-mqcs=100")).toBe(100)
    expect(mqcsOf("com.amazonaws-mqcs=101")).toBeNull()
    expect(mqcsOf(null)).toBeNull()
  })
})
