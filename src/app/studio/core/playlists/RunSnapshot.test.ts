import { describe, expect, it } from "vitest"
import { emptyStitchClock } from "beeframe/studio/manifest/StitchClock"
import { NOTHING_HELD } from "beeframe/studio/manifest/Held"
import { emptyRunSegments } from "beeframe/studio/manifest/Segments"
import { type RunSnapshot, snapshotFrom, snapshotText } from "./RunSnapshot.ts"

const SNAPSHOT: RunSnapshot = {
  segments: emptyRunSegments(),
  tracks: new Map([["https://cdn.example/v.m3u8", ["video"]]]),
  variants: new Map([["https://cdn.example/v.m3u8", { height: 720, codecs: "avc1.64001f" }]]),
  mappings: new Map(),
  listed: new Map(),
  shifts: new Map([["https://cdn.example/v.m3u8", 3]]),
  stitched: {},
  clock: emptyStitchClock(),
  dash: null,
  ads: new Map(),
  held: NOTHING_HELD
}

describe("a run snapshot", () => {
  it("reads back every field it wrote, maps as maps", () => {
    expect(snapshotFrom(snapshotText(SNAPSHOT))).toEqual(SNAPSHOT)
  })

  it.each(Object.keys(SNAPSHOT))("refuses saved text that lacks %s", (field) => {
    const text = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(snapshotText(SNAPSHOT))).filter(([key]) => key !== field)))
    expect(() => snapshotFrom(text)).toThrow(field)
  })
})
