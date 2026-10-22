import { readFileSync } from "node:fs"
import { type BreakDates, DATES_KEPT, HORIZON } from "../Domain.ts"
import { segmentsIn } from "../Hls.ts"
import type { Placed } from "../HlsStitch.ts"

export const fixture = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8")
export const extinfs = (text: string) => segmentsIn(text).map(({ extinf }) => extinf)
export const clipVideo = extinfs(fixture("clip-video.m3u8"))
export const clipAudio = extinfs(fixture("clip-audio.m3u8"))
export const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)
export const uris = (text: string) => text.split("\n").filter((line) => line !== "" && !line.startsWith("#"))

/** What a deployment would supply; a test about one of these overrides it. */
export const BOUNDS = { horizon: HORIZON, datesKept: DATES_KEPT, anchor: undefined, dates: new Map<string, BreakDates>(), ending: undefined }

export const EPOCH = Date.parse("2026-09-14T19:15:42.720Z")

/** A USP-shaped live window of `count` 1.92 s fMP4 segments from `first`, dated on every fifth, under `map`. */
export const liveWindow = (first: number, count: number, map: string, segmentOf: (msn: number) => string) => {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6", `#EXT-X-MEDIA-SEQUENCE:${first}`, "#EXT-X-TARGETDURATION:3", `#EXT-X-MAP:URI="${map}"`]
  for (let msn = first; msn < first + count; msn++) {
    if (msn % 5 === 0) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(EPOCH + msn * 1920).toISOString()}`)
    lines.push("#EXTINF:1.92, no desc", segmentOf(msn))
  }
  return `${lines.join("\n")}\n`
}

/** A placed ad file named by its clip stream, clip and slot, as a caller's `uriOf` might. */
export const adFileOf = ({ clip, msn, stream }: Placed) => (msn === null ? `init-${stream}-${clip}.m4s` : `segment-${stream}-${clip}-${msn}.m4s`)
