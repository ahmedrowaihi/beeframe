import { describe, expect, it } from "vitest"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { readFileSync } from "node:fs"
import { Stitch } from "beeframe/spec/media/Spec"
import { type BreakDates, breakTimes, codecFamilyOf, DATES_KEPT, deliveryRefusalsOf, discontinuitySequenceOf, emptyStitchTrack, landingOf, noteStitches, overlaps, planBreak } from "./Domain.ts"
import { HORIZON, segmentsIn } from "./Hls.ts"

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
const extinfs = (text: string) => segmentsIn(text).map(({ extinf }) => extinf)
const stitchOf = (fields: Encoded<typeof Stitch>) => decodeOrThrow(Stitch, fields)
const clipVideo = extinfs(fixture("clip-video.m3u8"))
const clipAudio = extinfs(fixture("clip-audio.m3u8"))
const targetOf = (text: string) => Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)![1])
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)

/** What a deployment would supply; a test about one of these overrides it. */
const BOUNDS = { horizon: HORIZON, datesKept: DATES_KEPT, anchor: undefined, dates: new Map<string, BreakDates>(), ending: undefined }

describe("planBreak", () => {
  it("covers the break with the fewest upstream segments and the clip pieces nearest each slot's end", () => {
    const shaka = planBreak([4, 4, 4, 4], 10, [2, 2, 2], Infinity)
    expect(shaka).toMatchObject({ replaced: 3, returnShift: 0, complete: true })
    expect(shaka.slots.map(({ pieces }) => pieces.length)).toEqual([2, 2, 2])
    const usp = planBreak([1.92, 1.92, 1.92, 1.92, 1.92, 1.92], 10, [2], Infinity)
    expect(usp).toMatchObject({ replaced: 6, returnShift: 0.48 })
    expect(usp.slots.every(({ pieces }) => pieces.length === 1)).toBe(true)
    expect(planBreak([4, 4], 10, [2], Infinity).complete).toBe(false)
  })

  it.each([
    ["shaka video", "shaka-video.m3u8", 0, clipVideo, 3, 2, 0],
    ["shaka audio from 3.989", "shaka-audio.m3u8", 1, clipAudio, 3, 2, -0.069],
    ["shaka audio from 4.011", "shaka-audio.m3u8", 0, clipAudio, 3, 2, -0.091],
    ["usp video", "usp-video.m3u8", 0, clipVideo, 6, 1, 0.48],
    ["usp audio", "usp-audio.m3u8", 0, clipAudio, 6, 1, 0.4],
    ["mux video", "mux-video.m3u8", 0, clipVideo, 5, 1, 0]
  ] as const)("%s: a 10 s break on the real playlist, every clip EXTINF within TARGETDURATION", (_, file, from, clip, replaced, pieces, shift) => {
    const text = fixture(file)
    const plan = planBreak(extinfs(text).slice(from), 10, clip, targetOf(text))
    expect(plan.replaced).toBe(replaced)
    expect(plan.slots[0]!.pieces).toHaveLength(pieces)
    expect(plan.returnShift).toBeCloseTo(shift, 3)
    expect(Math.max(...plan.slots.map(({ extinf }) => Math.round(extinf)))).toBeLessThanOrEqual(targetOf(text))
  })

  it("never lets a slot round above TARGETDURATION", () => {
    expect(planBreak([4, 4, 4], 10, [2, 2, 2], Infinity).slots[0]!.pieces).toHaveLength(2)
    expect(planBreak([4, 4, 4], 10, [2, 2, 2], 3).slots.every(({ extinf }) => extinf <= 3)).toBe(true)
  })
})

describe("a live track that will end", () => {
  it("does not start a break whose return would not be listed by the end", () => {
    const segments = range(10, 15).map((msn) => ({ msn, extinf: 2 }))
    const pinned = (last: number) =>
      noteStitches({ ...BOUNDS, track: emptyStitchTrack(1), stitches: [stitchOf({ at: 0, duration: 4 })], segments, endlist: false, anchor: -6, ending: { last, extinfOf: () => 2 } }).track.breaks
    expect(pinned(15).map(({ first, id }) => [id, first])).toEqual([["0.0", 13]])
    expect(pinned(14)).toEqual([])
  })
})

describe("breakTimes and discontinuitySequenceOf", () => {
  it("lists break starts up to a time, once without every", () => {
    expect(breakTimes(stitchOf({ at: 5, duration: 10, every: 30 }), 0, 70)).toEqual([{ k: 0, at: 5 }, { k: 1, at: 35 }, { k: 2, at: 65 }])
    expect(breakTimes(stitchOf({ at: 5, duration: 10, every: 30 }), 2, 70)).toEqual([{ k: 2, at: 65 }])
    expect(breakTimes(stitchOf({ at: 5, duration: 10 }), 0, 1000)).toEqual([{ k: 0, at: 5 }])
    expect(() => stitchOf({ at: 0, duration: 10, every: 10 })).toThrow(/every must be more than duration/)
  })

  it("adds one when a break's first slot slides out and another when its return does", () => {
    const own = { start: true, back: true }
    expect([9, 10, 11, 13, 14].map((first) => discontinuitySequenceOf(7, [{ first: 10, replaced: 3, own }], first))).toEqual([7, 7, 8, 8, 9])
    expect(discontinuitySequenceOf(0, [{ first: 10, replaced: null, own }], 20)).toBe(1)
    expect(discontinuitySequenceOf(0, [{ first: 10, replaced: 3, own: { start: false, back: true } }], 20)).toBe(1)
  })
})

describe("the break core", () => {
  it("lands a break on the first segment starting at or just before its time", () => {
    expect(landingOf([0, 3.96, 7.92], 4)).toBe(1)
    expect(landingOf([0, 3.9, 7.8], 4)).toBe(2)
    expect(landingOf([0, 4], 9)).toBe(-1)
  })

  it("overlaps only breaks that each start before the other ends", () => {
    expect(overlaps({ out: 0, back: 10 }, { out: 5, back: 15 })).toBe(true)
    expect(overlaps({ out: 0, back: 10 }, { out: 0, back: 4 })).toBe(true)
    expect(overlaps({ out: 0, back: 10 }, { out: 10, back: 20 })).toBe(false)
    expect(overlaps({ out: 0, back: 10 }, { out: 5, back: 5 })).toBe(true)
    expect(overlaps({ out: 0, back: 10 }, { out: 0, back: 0 })).toBe(false)
    expect(overlaps({ out: 5, back: 5 }, { out: 5, back: 5 })).toBe(false)
  })

  it("refuses an announced break in an MPD and none in HLS", () => {
    const announced = [{ delivery: "interstitial" as const }, { delivery: "interstitial-list" as const }, { delivery: "overlay" as const }]
    expect(deliveryRefusalsOf(announced, "hls")).toEqual([])
    expect(deliveryRefusalsOf(announced, "dash")).toHaveLength(3)
    expect(deliveryRefusalsOf([{ delivery: "spliced" }], "dash")).toEqual([])
  })

  it("skips a break that starts before one pinned earlier and runs into it", () => {
    const segments = range(0, 15).map((msn) => ({ msn, extinf: 4 }))
    const stitches = [stitchOf({ at: 20, duration: 4 }), stitchOf({ at: 8, duration: 16 })]
    const pinned = noteStitches({ ...BOUNDS, track: emptyStitchTrack(2), stitches, segments, endlist: true }).track.breaks
    expect(pinned.map(({ id }) => id)).toEqual(["0.0"])
  })
})

describe("what the deployment picks", () => {

  it("how many breaks' dates are remembered is the deployment's", () => {
    const segments = range(0, 20).map((msn) => ({ msn, extinf: 2 }))
    const stitches = [stitchOf({ at: 0, every: 4, duration: 2 })]
    const kept = (datesKept: number) => noteStitches({ ...BOUNDS, track: emptyStitchTrack(1), stitches, segments, endlist: true, datesKept }).dates.size

    expect(kept(DATES_KEPT)).toBeGreaterThan(2)
    expect(kept(2)).toBe(2)
  })
})

describe("codecFamilyOf", () => {
  it("reads every AAC object type as one family and any other mp4a as its own", () => {
    expect(["mp4a.40.2", "MP4A.40.5", "mp4a.6B", "mp4a.69", "avc3.64001f", "hev1.1.6.L93.B0"].map(codecFamilyOf))
      .toEqual(["aac", "aac", "mp4a.6b", "mp4a.69", "avc1", "hvc1"])
  })
})
