import { EPSILON } from "beeframe/base/Numbers"
import type { SegmentIndex } from "./Engine.ts"
/**
 * Trick play: the thumbnails a player draws while scrubbing, packed as a grid into one sheet.
 *
 * A host states what a sheet *is* and how to read one. How many there are is never stated, because the
 * origin already knows: a finished stream has as many as its duration holds, and a live one as many
 * as its clock has produced and its window still retains. A count a host could state is a count that
 * can disagree with the media, and nothing downstream could tell.
 *
 * Sheets are never encrypted, whatever the stream says about its media: a thumbnail a player must
 * decrypt to draw a scrub bar is a licence request for something nobody watches.
 */
export interface ThumbnailSpec {
  /** Its path segment, beside the renditions: `<stream>/<id>/<n>.jpg`. */
  readonly id: string
  /** One tile's pixels, which is what HLS `RESOLUTION` and a DASH Representation are derived from. */
  readonly tile: { readonly width: number; readonly height: number }
  /** Tiles across and down in one sheet; `5x2` is ten thumbnails per image. */
  readonly layout: { readonly columns: number; readonly rows: number }
  /** Seconds one tile covers, so a sheet covers `columns * rows * secondsPerTile`. */
  readonly secondsPerTile: number
  /** The media type the sheets are served as. */
  readonly contentType: string
  /**
   * `BANDWIDTH` / `@bandwidth`, which both formats require.
   *
   * Stated rather than measured: measuring means reading a sheet from storage before any player has
   * requested one, and on a channel there is no first sheet to measure — the one at the window's start
   * is whichever the clock has reached.
   */
  readonly bandwidth: number
  /**
   * Sheet `n`'s URL, read through the deployment's fetch. `n` is always inside the window the origin
   * derived, but a sheet may still be missing: a generator can run behind the clock, and its 404 is
   * a 404 a CDN may keep rather than a failure it must not.
   */
  readonly sheet: (n: number) => string
}

/**
 * Which sheets exist right now, numbered from 1 at `start`, so a sheet's number and the time it covers are
 * the same arithmetic on every instance. `null` is a stream with no sheets yet.
 *
 * A finished stream's sheets span its video, first frame to last, since a sheet is a picture of the video and
 * an audio track starting before it or running past it adds no tile; a channel's start at its own zero. `end`
 * is the second the last sheet's tiles run to: its grid's end, or the video's when that falls inside it, and `from`
 * the second the first one presents from: its own start, or the first frame of a trim that begins inside it.
 */
export interface SheetWindow {
  readonly first: number
  readonly last: number
  readonly start: number
  readonly end: number
  readonly from: number
}

/**
 * Where a stream's video starts and ends, which trick play spans; `null` for a stream with no video segment.
 *
 * @internal
 */
export const videoSpanOf = (index: SegmentIndex): { readonly start: number; readonly end: number } | null => {
  const video = index.renditions.flatMap(({ kind, segments }) => (kind === "video" && segments.length > 0 ? [segments] : []))
  if (video.length === 0) return null
  return {
    start: Math.min(...video.map((segments) => segments[0]!.start)),
    end: Math.max(...video.map((segments) => segments.at(-1)!.start + segments.at(-1)!.duration))
  }
}

export const sheetSecondsOf = ({ layout, secondsPerTile }: ThumbnailSpec): number =>
  layout.columns * layout.rows * secondsPerTile

/** Every sheet a finished stream's video holds from `start` to `end`; the last one is short unless it divides evenly. */
export const windowOfDuration = (spec: ThumbnailSpec, video: { readonly start: number; readonly end: number }): SheetWindow | null => {
  const tiles = Math.ceil((video.end - video.start) / spec.secondsPerTile - EPSILON)
  const sheets = Math.ceil(tiles / (spec.layout.columns * spec.layout.rows))
  return sheets < 1 ? null : { first: 1, last: sheets, ...video, from: video.start }
}

/**
 * The sheets of a finished stream's `window` a trim to `video` presents: those its first frame to its last fall in, numbered
 * as the whole stream numbers them, presenting from the trim's first frame. `null` when the trim holds none.
 */
export const windowWithin = (spec: ThumbnailSpec, window: SheetWindow, video: { readonly start: number; readonly end: number }): SheetWindow | null => {
  const seconds = sheetSecondsOf(spec)
  const first = Math.max(window.first, Math.floor((video.start - window.start) / seconds + EPSILON) + 1)
  const last = Math.min(window.last, Math.ceil((video.end - window.start) / seconds - EPSILON))
  return last < first ? null : { first, last, start: window.start, end: Math.min(window.end, video.end), from: Math.max(video.start, window.start) }
}

/**
 * The sheets a channel still publishes, given how far its media reaches and how much it retains.
 *
 * Driven by the published media rather than by the wall clock, which is the difference between listing
 * what exists and listing what ought to by now: a generator running behind its encoder, or an encoder
 * running behind real time, would otherwise have sheets announced that nobody has made. The edge is
 * what the manifest already lists, so the two can never disagree.
 *
 * Only whole sheets are listed — half a sheet is a grid with empty cells where a player expects
 * thumbnails — and the first is bounded by what the channel retains, so one that has aged out is
 * never listed and never fetched.
 */
export const windowOfEdge = (spec: ThumbnailSpec, edgeSeconds: number, retainSeconds: number): SheetWindow | null => {
  const seconds = sheetSecondsOf(spec)
  const last = Math.floor(edgeSeconds / seconds)
  if (last < 1) return null
  const retained = Math.max(1, Math.ceil(retainSeconds / seconds))
  const first = Math.max(1, last - retained + 1)
  return { first, last, start: 0, end: last * seconds, from: (first - 1) * seconds }
}

/** Whether `n` is a sheet this stream publishes, which is what decides 404 from a read. */
export const holds = (window: SheetWindow | null, n: number): boolean =>
  window !== null && n >= window.first && n <= window.last
