import { describe, expect, it } from "vitest"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { Stitch } from "beeframe/spec/media/Spec"
import { type BreakDates, DATES_KEPT, emptyStitchTrack, noteStitches } from "beeframe/breaks/Domain"
import { HORIZON, segmentsIn } from "beeframe/breaks/Hls"
import { anchorOf, emptyStitchClock } from "./StitchClock.ts"

const stitchOf = (fields: Encoded<typeof Stitch>) => decodeOrThrow(Stitch, fields)
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)

/** What a deployment would supply; a test about one of these overrides it. */
const BOUNDS = { horizon: HORIZON, datesKept: DATES_KEPT, anchor: undefined, dates: new Map<string, BreakDates>(), ending: undefined }

describe("one timeline per run", () => {
  const stitches = [stitchOf({ at: 8, every: 40, duration: 10, signal: "daterange" })]
  const numbered = (first: number, extinf: (msn: number) => number) => {
    const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:5", `#EXT-X-MEDIA-SEQUENCE:${first}`, `#EXT-X-MAP:URI="init.mp4"`]
    for (let msn = first; msn < first + 10; msn++) lines.push(`#EXTINF:${extinf(msn)},`, `u-${msn}.m4s`)
    return `${lines.join("\n")}\n`
  }
  const play = (loads: ReadonlyArray<{ readonly track: "video" | "audio"; readonly first: number; readonly now: number; readonly extinf: (msn: number) => number }>) => {
    let clock = emptyStitchClock()
    const tracks = { video: emptyStitchTrack(1), audio: emptyStitchTrack(1) }
    for (const { extinf, first, now, track } of loads) {
      const state = tracks[track]
      const segments = segmentsIn(numbered(first, extinf))
      const other = track === "video" ? tracks.audio : tracks.video
      const anchored = state.starts.size === 0 ? anchorOf({ clock, others: [other], segments, endlist: false, now }) : undefined
      const noted = noteStitches({ ...BOUNDS, track: state, stitches, segments, endlist: false, anchor: anchored?.anchor, dates: clock.dates })
      tracks[track] = noted.track
      clock = { origin: anchored?.origin ?? clock.origin, dates: noted.dates }
    }
    return { ...tracks, clock }
  }
  type Load = Parameters<typeof play>[0][number]
  const aac = (msn: number) => (msn % 2 === 0 ? 4.011 : 3.989)

  it("audio first loaded a segment after video pins the same segments and shares its DATERANGE values", () => {
    const loads = range(1000, 1030).flatMap((first): ReadonlyArray<Load> => [
      { track: "video" as const, first, now: (first - 1000) * 4000, extinf: () => 4 },
      ...(first > 1000 ? [{ track: "audio" as const, first, now: (first - 1000) * 4000 + 10, extinf: aac }] : [])
    ])
    const { audio, clock, video } = play(loads)
    expect(video.breaks.length).toBeGreaterThan(0)
    expect(audio.breaks.map(({ first, id }) => [id, first])).toEqual(video.breaks.map(({ first, id }) => [id, first]))
    expect(audio.breaks.every(({ id }) => clock.dates.has(id))).toBe(true)
  })

  it("tracks that number their segments apart meet on the wall clock", () => {
    const loads = range(0, 30).flatMap((step): ReadonlyArray<Load> => [
      { track: "video" as const, first: 1000 + step, now: step * 4000, extinf: () => 4 },
      ...(step > 0 ? [{ track: "audio" as const, first: 5000 + step, now: step * 4000 + 10, extinf: () => 4 }] : [])
    ])
    const { audio, video } = play(loads)
    expect(video.breaks.length).toBeGreaterThan(0)
    expect(audio.breaks.map(({ first }) => first - 5000)).toEqual(video.breaks.map(({ first }) => first - 1000))
  })
})
