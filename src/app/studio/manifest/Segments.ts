import type { parseHlsPlaylist } from "mediabunny"
import { SNAP_SECONDS } from "beeframe/breaks/Domain"
import { skippedOf, type TrackName } from "beeframe/breaks/Hls"
import { type Template } from "./MpdWalk.ts"
import { type Listings, msOf } from "./MpdWalk.ts"
import type { DashBreak } from "./MpdStitch.ts"
import { resolved } from "beeframe/breaks/Url"

const TRACKS = ["video", "audio"] as const

/** What a run knows of its segments: each file a load listed, by track and segment number n. */
export interface RunSegments {
  readonly msn0: Readonly<Partial<Record<TrackName, number>>>
  /** By n, trimmed to the current window plus a horizon. */
  readonly segments: Readonly<Record<TrackName, ReadonlyMap<number, ReadonlyArray<string>>>>
  /** DASH: segment n of a track's main AdaptationSet by its start in presentation milliseconds, oldest first. */
  readonly times: Readonly<Record<TrackName, ReadonlyMap<number, number>>>
  readonly templates: ReadonlyArray<Template>
}

export interface Noted {
  readonly track: TrackName
  readonly n: number
  readonly file: string
}

export interface SegmentsEdit {
  readonly msn0?: Partial<Record<TrackName, number>>
  readonly times?: ReadonlyArray<{ readonly track: TrackName; readonly key: number; readonly n: number }>
  /** Per track, the oldest n the current window lists: segments more than a horizon older are forgotten. */
  readonly oldest?: Partial<Record<TrackName, number>>
  readonly noted?: ReadonlyArray<Noted>
  readonly templates?: ReadonlyArray<Template>
}

export const withSegments = (run: RunSegments, edit: SegmentsEdit, horizon: number): RunSegments => {
  const segments = { video: new Map(run.segments.video), audio: new Map(run.segments.audio) }
  const times = { video: new Map(run.times.video), audio: new Map(run.times.audio) }
  for (const { key, n, track } of edit.times ?? []) times[track].set(key, n)
  for (const track of TRACKS) {
    const oldest = edit.oldest?.[track]
    if (oldest === undefined) continue
    for (const n of segments[track].keys()) if (n < oldest - horizon) segments[track].delete(n)
    for (const [key, n] of times[track]) {
      if (n >= oldest - horizon) break
      times[track].delete(key)
    }
  }
  for (const { file, n, track } of edit.noted ?? []) {
    const names = segments[track].get(n) ?? []
    if (n >= 1 && !names.includes(file)) segments[track].set(n, [...names, file])
  }
  return { msn0: { ...run.msn0, ...edit.msn0 }, segments, times, templates: edit.templates ?? run.templates }
}

export const emptyRunSegments = (): RunSegments => ({
  msn0: {},
  segments: { video: new Map(), audio: new Map() },
  times: { video: new Map(), audio: new Map() },
  templates: []
})

/** A segment's identity is its local path, plus its byte range when EXT-X-BYTERANGE addresses part of a file. */
export const segmentIdOf = (path: string, range: string | undefined): string => (range === undefined ? path : `${path}#${range.trim()}`)

export interface Segmenting {
  readonly tracks: ReadonlyArray<TrackName>
  readonly text: string
  readonly from: URL
  readonly pathOf: (url: URL) => string
  /** Segments per track kept behind the oldest the window lists; `HORIZON` is the default a deployment moves. */
  readonly horizon: number
  /** `text`, parsed. */
  readonly playlist: ReturnType<typeof parseHlsPlaylist>
}

/**
 * Segment n of a track is media sequence number `msn0 + n - 1`, where `msn0` is the oldest segment the run's first load of
 * the track listed. A part or preload hint belongs to the segment it is part of (RFC 8216bis 4.4.4.9).
 */
export const noteSegments = (run: RunSegments, { from, horizon, pathOf, playlist, text, tracks }: Segmenting): RunSegments => {
  if (playlist.kind !== "media") return run
  const first = playlist.mediaSequence + skippedOf(text)
  const idOf = (ends: Map<string, number>) => (uri: string, offset: number | null, length: number | null) => {
    const url = resolved(uri, from)
    if (url === null) return []
    const path = pathOf(url)
    if (offset === null && length === null) return [path]
    const start = offset ?? ends.get(path)
    if (start === undefined) return []
    if (length === null) return [segmentIdOf(path, `bytes=${start}-`)]
    ends.set(path, start + length)
    return [segmentIdOf(path, `bytes=${start}-${start + length - 1}`)]
  }
  const [segmentId, partId] = [idOf(new Map()), idOf(new Map())]
  const partIds = (parts: typeof playlist.trailingParts) => parts.flatMap(({ byteRange, uri }) => partId(uri, byteRange?.offset ?? null, byteRange?.length ?? null))
  const ids = [
    ...playlist.segments.map(({ byteRange, parts, uri }) => [...partIds(parts), ...segmentId(uri, byteRange?.offset ?? null, byteRange?.length ?? null)]),
    [
      ...partIds(playlist.trailingParts),
      ...playlist.preloadHints.flatMap((hint) => (hint.type === "PART" ? partId(hint.uri, hint.byteRangeStart, hint.byteRangeLength) : []))
    ]
  ]
  const msn0 = Object.fromEntries(tracks.map((track) => [track, run.msn0[track] ?? first]))
  const noted = tracks.flatMap((track) => ids.flatMap((files, index) => files.map((file) => ({ track, n: first + index - msn0[track]! + 1, file }))))
  const oldest = Object.fromEntries(tracks.map((track) => [track, first - msn0[track]! + 1]))
  return withSegments(run, { msn0, noted, oldest }, horizon)
}

/** Numbers each DASH track's segments by start, from the oldest the run's first load listed; a new start takes the next n. */
export const note = (run: RunSegments, { listed, templates }: Listings, { horizon, templatesKept }: { readonly horizon: number; readonly templatesKept: number }): RunSegments => {
  const times: Array<{ readonly track: TrackName; readonly key: number; readonly n: number }> = []
  const oldest: Partial<Record<TrackName, number>> = {}
  const noted: Array<Noted> = []
  for (const track of TRACKS) {
    const own = listed.filter((each) => each.track === track)
    const keys = [...new Set(own.map((each) => each.key))].sort((a, b) => a - b)
    const [first] = keys
    if (first === undefined) continue
    let [known, n] = [-Infinity, 0]
    for (const [key, number] of run.times[track]) [known, n] = [key, number]
    const numbers = new Map(run.times[track])
    for (const key of keys) {
      if (key <= known) continue
      numbers.set(key, ++n)
      times.push({ track, key, n })
    }
    oldest[track] = numbers.get(first) ?? n
    for (const { files, key } of own) {
      const at = numbers.get(key)
      if (at !== undefined) for (const file of files) noted.push({ track, n: at, file })
    }
  }
  const kept = run.templates.filter((each) => !templates.some((template) => each.pattern.source === template.pattern.source && each.periodStart === template.periodStart))
  return withSegments(run, { times, oldest, noted, templates: [...kept, ...templates].slice(-templatesKept) }, horizon)
}

/** A segment's track and start on the MPD timeline in seconds, as the run numbered its main AdaptationSets; `null` when not numbered. */
export const segmentTimeOf = (run: RunSegments, file: string): { readonly track: TrackName; readonly start: number } | null => {
  for (const track of TRACKS) {
    const n = [...run.segments[track]].find(([, files]) => files.includes(file))?.[0]
    if (n === undefined) continue
    const key = [...run.times[track]].find(([, number]) => number === n)?.[0]
    return key === undefined ? null : { track, start: key / 1000 }
  }
  return null
}

/** Places a `$Number$` segment the player computed from the clock ahead of the last MPD: in the newest Period it fits. */
export const noteFile = (run: RunSegments, file: string): Noted | null => {
  for (const { duration, pattern, periodStart, startNumber, track } of [...run.templates].sort((a, b) => b.periodStart - a.periodStart)) {
    const found = pattern.exec(file)
    if (found === null || Number(found[1]) < startNumber) continue
    const key = msOf(periodStart + (Number(found[1]) - startNumber) * duration)
    const times = run.times[track]
    let n = times.get(key)
    if (n === undefined) {
      let [known, last] = [Infinity, 0]
      for (const [each, number] of times) [known, last] = [each, number]
      if (key <= known) continue
      n = last + Math.round((key - known) / (duration * 1000))
    }
    return { track, n, file }
  }
  return null
}

/** Each break's first ad segment and return as the run numbers them, kept once found: the window slides past them. */
export const markBreaks = (run: RunSegments, breaks: ReadonlyArray<DashBreak>): ReadonlyArray<DashBreak> =>
  breaks.map((each) => {
    const markers = { ...each.markers }
    for (const track of TRACKS) {
      const known = markers[track]
      if (known?.from != null && known.to != null) continue
      let from: number | null = null
      let to: number | null = null
      for (const [key, n] of run.times[track]) {
        if (key >= msOf(each.back - SNAP_SECONDS)) {
          to = n
          break
        }
        if (from === null && key >= msOf(each.out - SNAP_SECONDS)) from = n
      }
      if (from !== null || to !== null || known !== undefined) markers[track] = { from: known?.from ?? from, to: known?.to ?? to }
    }
    return { ...each, markers }
  })