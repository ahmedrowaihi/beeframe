import { framesOf } from "beeframe/studio/findings/Timeline"
import { inDecodeOrder } from "beeframe/studio/manifest/Media"
import type { TimelineEntry } from "beeframe/spec/sessions/Domain"
import { uriLines } from "beeframe/packager/fixtures/Served"

/** Each `EXT-X-PART` with a BYTERANGE a low-latency playlist lists. */
export const partsIn = (playlist: string) =>
  [...playlist.matchAll(/#EXT-X-PART:DURATION=([\d.]+),URI="([^"]+)",BYTERANGE="(\d+)@(\d+)"/g)].map(([, duration, uri, size, offset]) => ({
    duration: Number(duration),
    uri: uri!,
    size: Number(size),
    offset: Number(offset)
  }))

/**
 * Whether this segment states a nonzero composition offset for any sample: zeroing them all is then a
 * change. A stream that stops stating them part-way through is a packager that decided the stream's
 * reorder depth once and then met a segment that disagreed.
 */
export const reordersFrames = (segment: Uint8Array): boolean => {
  const zeroed = inDecodeOrder(segment)
  return zeroed.some((byte, at) => byte !== segment[at])
}

/** Where a run of segments stops stating composition offsets, or starts: `null` where it never changes. */
export const reorderingLost = (segments: ReadonlyArray<Uint8Array>): { readonly at: number; readonly to: boolean } | null => {
  if (segments.length < 2) return null
  const was = reordersFrames(segments[0]!)
  for (let at = 1; at < segments.length; at++) {
    const now = reordersFrames(segments[at]!)
    if (now !== was) return { at, to: now }
  }
  return null
}

/**
 * The run ended with its last `count` frame reports identical and nonzero: the picture stopped. Weaker
 * than `frozen-picture`, which needs a stated `playing` and a duration; this needs no play state, so it
 * reads a player that never says it is playing.
 */
export const endedWithFlatFrames = (timeline: ReadonlyArray<TimelineEntry>, count: number): boolean => {
  const frames = timeline.flatMap((e) => {
    const n = e.kind === "player" ? framesOf(e.cmcd) : null
    return n === null ? [] : [n]
  })
  const tail = frames.slice(-count)
  return tail.length === count && tail[0]! > 0 && tail.every((n) => n === tail[0])
}

/**
 * RFC 8216bis 6.2.2: the `EXT-X-PART` URIs a playlist still carries for segments it lists as complete,
 * leaving out the part its preload hint names, which is still being written.
 */
export const completedSegmentParts = (playlist: string): ReadonlyArray<string> => {
  const listed = new Set(uriLines(playlist))
  const written = /#EXT-X-PRELOAD-HINT:[^\n]*URI="([^"]+)"/.exec(playlist)?.[1]
  const parts = [...playlist.matchAll(/#EXT-X-PART:[^\n]*URI="([^"]+)"/g)].map(([, uri]) => uri!)
  return [...new Set(parts)].filter((uri) => uri !== written && listed.has(uri))
}
