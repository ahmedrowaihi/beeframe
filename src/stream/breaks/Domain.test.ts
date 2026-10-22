import { describe, expect, it } from "vitest"
import { codecFamilyOf, DATES_KEPT, deliveryRefusalsOf, discontinuitySequenceOf, emptyStitchTrack, landingOf, noteStitches, overlaps, pinDue, planBreak, planRefusalOf } from "./Domain.ts"
import { BOUNDS, clipAudio, clipVideo, extinfs, fixture, range } from "./fixtures/Playlists.testing.ts"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { Stitch } from "beeframe/spec/media/Spec"

const stitchOf = (fields: Encoded<typeof Stitch>) => decodeOrThrow(Stitch, fields)

const targetOf = (text: string) => Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)![1])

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

describe("pinDue and discontinuitySequenceOf", () => {
  const dueOf = (spec: Parameters<typeof stitchOf>[0], from: number, edge: number) => {
    const pinned: Array<{ readonly k: number; readonly at: number }> = []
    pinDue({ stitches: [stitchOf(spec)], next: [from], edge, pinned, landed: ({ at, k }) => ({ pinned: { k, at }, span: { out: at, back: at }, pastEnd: false }), spanOf: ({ at }) => ({ out: at, back: at }), pin: (each) => pinned.push(each) })
    return pinned
  }

  it("pins each break due up to the edge from the next one on, once without every", () => {
    expect(dueOf({ at: 5, duration: 10, every: 30 }, 0, 70)).toEqual([{ k: 0, at: 5 }, { k: 1, at: 35 }, { k: 2, at: 65 }])
    expect(dueOf({ at: 5, duration: 10, every: 30 }, 2, 70)).toEqual([{ k: 2, at: 65 }])
    expect(dueOf({ at: 5, duration: 10 }, 0, 1000)).toEqual([{ k: 0, at: 5 }])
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

describe("planRefusalOf", () => {
  const usp = extinfs(fixture("usp-video.m3u8"))
  it("refuses a break the clip cannot fill without repeating, or whose clip runs over a second past upstream at the return", () => {
    expect(planBreak(Array(40).fill(1.92), 60, clipVideo, 3).fits).toBe(false)
    expect(planRefusalOf({ extinfs: usp, target: 3, seconds: 10, clip: clipVideo, format: "hls" })).toBeNull()
    expect(planRefusalOf({ extinfs: usp, target: 3, seconds: 30, clip: clipVideo, format: "hls" })).toMatch(/overlap at the return/)
    expect(planRefusalOf({ extinfs: usp, target: 3, seconds: 60, clip: clipVideo, format: "hls" })).toMatch(/without repeating/)
    expect(planRefusalOf({ extinfs: extinfs(fixture("shaka-video.m3u8")), target: 5, seconds: 60, clip: clipVideo, format: "hls" })).toBeNull()
    expect(planRefusalOf({ extinfs: [1.984, 2.005, 0.413, 1.984, 2.005, 1.984], target: 2, seconds: 4, clip: clipAudio, format: "hls" })).toBeNull()
  })

  it("judges the clip's own segment length: longer than the upstream target is refused, and the return may shift by half a clip segment", () => {
    const sixes = Array<number>(10).fill(6)
    expect(planRefusalOf({ extinfs: Array(10).fill(2), target: 2, seconds: 12, clip: sixes, format: "hls" })).toBe("EXT-X-TARGETDURATION 2 is shorter than the clip's 6 s segments")
    expect(planRefusalOf({ extinfs: Array(10).fill(2), target: 2, seconds: 12, clip: Array<number>(10).fill(2.002), format: "hls" })).toBeNull()
    expect(planRefusalOf({ extinfs: Array(10).fill(2), target: 2, seconds: 12, clip: sixes, format: "dash" })).toMatch(/TARGETDURATION/)
    expect(planRefusalOf({ extinfs: Array(10).fill(4.75), target: 6, seconds: 9.5, clip: sixes, format: "hls" })).toBeNull()
    expect(planRefusalOf({ extinfs: Array(10).fill(4.25), target: 6, seconds: 8.5, clip: sixes, format: "hls" })).toMatch(/plays 3.5 s more clip/)
  })
})
