import { concat } from "beeframe/base/Bytes"
import { decodeCue, encodeCue, SCTE35_SCHEMES, ticks } from "beeframe/scte35"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { isMpegTs, pesReaderOf, readTables, tablesOf } from "beeframe/ts"
import { boxAt, emsgOf, type Id3Tag } from "beeframe/scte35/Emsg"
import { dateRangeSpliceOf, type PlacedSplices, segmentSplicesOf, spliceSecondsOf } from "beeframe/scte35/HlsTags"
import { DEFAULT_TRACK } from "./Path.ts"
import { type HlsMediaPlaylistAst, MalformedInputError, parseHlsPlaylist, readScte35Sections } from "mediabunny"

/**
 * What an HLS publisher pushes, by its extension: a playlist read and re-packaged, a segment held until a playlist lists
 * it, or an object only an Interface-2 publisher's own playlists list (a key, packed audio, WebVTT), served as pushed.
 * Every one of them is what a publisher whose playlists are served as pushed may push.
 */
type HlsObject = "playlist" | "segment" | "served"

const HLS_OBJECTS = new Map<string, HlsObject>([
  ["m3u8", "playlist"],
  ["ts", "segment"],
  ["m4s", "segment"],
  ["mp4", "segment"],
  ["m4v", "segment"],
  ["m4a", "segment"],
  ["aac", "served"],
  ["mp3", "served"],
  ["vtt", "served"],
  ["key", "served"]
])

/** @internal */
export const hlsObjectOf = (file: string): HlsObject | undefined => HLS_OBJECTS.get(file.slice(file.lastIndexOf(".") + 1).toLowerCase())

/** A media playlist, or `undefined` for a master; a text that is no playlist throws `MalformedInputError`. @internal */
export const mediaPlaylistOf = (bytes: Uint8Array): HlsMediaPlaylistAst | undefined => {
  const text = new TextDecoder().decode(bytes)
  if (!text.startsWith("#EXTM3U")) throw new MalformedInputError("an HLS playlist opens with #EXTM3U")
  const playlist = parseHlsPlaylist(text)
  return playlist.kind === "media" ? playlist : undefined
}

/** @internal */
export const listedPathOf = (playlistPath: string, uri: string): string | undefined => {
  const base = new URL(`http://receiver/${playlistPath}`)
  const resolved = new URL(uri, base)
  return resolved.origin === base.origin ? resolved.pathname.slice(1) : undefined
}

/** @internal */
export const renditionOf = (track: string, file: string): string => {
  const stem = file.replace(/\.m3u8$/i, "")
  return (track === DEFAULT_TRACK ? stem : `${track}_${stem}`).replaceAll("/", "_")
}

/** A splice signal a pushed HLS segment carried, in seconds on the timeline the segment's own samples state. */
interface HlsCue {
  readonly id: number
  readonly presentation: number
  readonly duration: number
  readonly section: Uint8Array
}

const cueOf = (section: Uint8Array, presentation: number, sequence: number, stated: number | null): HlsCue => {
  const decoded = decodeCue(section)
  return { id: decoded?.id ?? sequence, presentation, duration: spliceSecondsOf(stated, decoded) ?? 0, section }
}

const spliceOf = (sequence: number, start: number, out: boolean, seconds: number | null): HlsCue => ({
  id: sequence,
  presentation: start,
  duration: seconds ?? 0,
  section: encodeCue({ command: "splice_insert", id: sequence, out, pts: ticks(start), duration: seconds === null ? null : ticks(seconds) })
})

/**
 * Each listed segment's splices: its tags' and its playlist's date ranges', dated once over the playlist. @internal
 */
export const splicesOf = (playlist: HlsMediaPlaylistAst): ReadonlyArray<PlacedSplices> =>
  segmentSplicesOf(
    playlist.segments.map(({ duration, programDateTime, unknownTags }) => ({ tags: unknownTags, pdt: programDateTime, seconds: duration })),
    playlist.dateRanges.flatMap((range) => {
      const splice = dateRangeSpliceOf(range)
      return splice === undefined ? [] : [{ ...splice, startDate: Date.parse(range.startDate) }]
    })
  )

const taggedCues = ({ duration, out, sections }: PlacedSplices, start: number, sequence: number): ReadonlyArray<HlsCue> => {
  if (sections.length > 0) return sections.map((section) => cueOf(section, start, sequence, duration))
  return out === null ? [] : [spliceOf(sequence, start, out, duration)]
}

/**
 * Every splice a listed segment carries: the `splice_info_section`s of an MPEG-TS segment's SCTE-35 PID at their
 * own splice times (an immediate one at the segment's start), then those its `splices` place: `#EXT-OATCLS-SCTE35`
 * and `#EXT-X-SPLICEPOINT-SCTE35` carry the section verbatim, for the seconds of the `#EXT-X-CUE-OUT` beside it where
 * that states them, a bare `#EXT-X-CUE-OUT`/`#EXT-X-CUE-IN` is written as the `splice_insert` it stands for, and each
 * date range is placed at its offset. Each is numbered by the segment's media `sequence`, and `start` is the seconds
 * its first sample is decoded at, on the same 90 kHz-derived timeline. @internal
 */
export const cuesOf = (splices: PlacedSplices, sequence: number, bytes: Uint8Array, start: number): ReadonlyArray<HlsCue> => [
  ...(isMpegTs(bytes) ? readScte35Sections(bytes) : []).map(({ section, time }) => cueOf(section, time ?? start, sequence, null)),
  ...taggedCues(splices, start, sequence),
  ...splices.dated.map((range) => cueOf(range.section, start + range.offset, sequence, range.duration))
]

/** @internal */
export const withCues = (segment: Uint8Array, cues: ReadonlyArray<HlsCue>): Uint8Array => {
  if (cues.length === 0) return segment
  const boxes = cues.map((cue) => emsgOf({ scheme: SCTE35_SCHEMES.inband, id: cue.id, presentation: cue.presentation, duration: cue.duration, message: cue.section }, TICKS_PER_SECOND))
  const first = boxAt(segment, 0)
  const at = first?.type === "styp" ? first.size : 0
  return concat(segment.subarray(0, at), ...boxes, segment.subarray(at))
}

/** @internal */
export const id3TagsOf = (bytes: Uint8Array): ReadonlyArray<Id3Tag> => {
  const tables = tablesOf()
  readTables(tables, bytes)
  const pids = new Set([...tables.programs.values()].flatMap(({ streams }) => streams).filter(({ codec }) => codec === "id3").map(({ pid }) => pid))
  return pids.size === 0 ? [] : pesReaderOf()(bytes, (pid) => pids.has(pid)).map(({ data, time }) => ({ time, data }))
}
