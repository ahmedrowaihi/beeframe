import { concat } from "beeframe/base/Bytes"
import { decodeCue, encodeCue, SCTE35_SCHEMES, ticks } from "beeframe/scte35"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { isMpegTs, pesReaderOf, readTables, tablesOf } from "beeframe/ts"
import { boxAt, emsgOf, ID3_SCHEME } from "beeframe/scte35/Emsg"
import { dateRangeOffsetOf, dateRangeSpliceOf, segmentDatesOf, segmentSpliceOf, spliceSecondsOf } from "beeframe/scte35/HlsTags"
import { DEFAULT_TRACK } from "./Path.ts"
import { type HlsDateRange, type HlsMediaPlaylistAst, type HlsSegment, MalformedInputError, parseHlsPlaylist, readScte35Sections } from "mediabunny"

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

/** The pushed path a playlist's URI names, resolved against the playlist's own path, as a receiver's `/<path>` still percent-encoded. @internal */
export const listedPathOf = (playlistPath: string, uri: string): string | undefined => {
  const base = new URL(`http://receiver/${playlistPath}`)
  const resolved = new URL(uri, base)
  return resolved.origin === base.origin ? resolved.pathname.slice(1) : undefined
}

/** The rendition a media playlist's segments become: its path under the channel, without `.m3u8` and with no separator. @internal */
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

/** A section's own event id where it states one, else the segment's sequence; its seconds as `spliceSecondsOf` reads them. */
const cueOf = (section: Uint8Array, presentation: number, sequence: number, stated: number | null): HlsCue => {
  const decoded = decodeCue(section)
  return { id: decoded?.id ?? sequence, presentation, duration: spliceSecondsOf(stated, decoded) ?? 0, section }
}

const spliceOf = (sequence: number, start: number, out: boolean, seconds: number | null): HlsCue => ({
  id: sequence,
  presentation: start,
  duration: seconds ?? 0,
  section: encodeCue({ command: "splice_insert", id: sequence, out, pts: ticks(start), duration: seconds === null ? null : ticks(seconds) }, {})
})

/**
 * The splices one listed segment's tags place at its start: `#EXT-OATCLS-SCTE35` carries the section verbatim, for the
 * seconds of the `#EXT-X-CUE-OUT` beside it where that states them,
 * and a bare `#EXT-X-CUE-OUT`/`#EXT-X-CUE-IN` is written as the `splice_insert` it stands for, numbered by the
 * segment's media sequence.
 */
const taggedCues = (segment: HlsSegment, start: number, sequence: number): ReadonlyArray<HlsCue> => {
  const { duration, out, sections } = segmentSpliceOf(segment.unknownTags)
  if (sections.length > 0) return sections.map((section) => cueOf(section, start, sequence, duration))
  return out === null ? [] : [spliceOf(sequence, start, out, duration)]
}

const datedCues = (ranges: ReadonlyArray<HlsDateRange>, segment: HlsSegment, dated: number | null, start: number, sequence: number): ReadonlyArray<HlsCue> =>
  ranges.flatMap((range) => {
    const splice = dateRangeSpliceOf(range)
    const offset = dateRangeOffsetOf(Date.parse(range.startDate), dated, segment.duration)
    return splice === undefined || offset === undefined ? [] : [cueOf(splice.section, start + offset, sequence, splice.duration)]
  })

/**
 * Every splice a listed segment carries: the `splice_info_section`s of an MPEG-TS segment's SCTE-35 PID at their
 * own splice times (an immediate one at the segment's start), then those its playlist tags and date ranges place.
 * `start` is the seconds its first sample is decoded at, on the same 90 kHz-derived timeline. @internal
 */
export const cuesOf = (
  playlist: HlsMediaPlaylistAst,
  index: number,
  bytes: Uint8Array,
  start: number
): ReadonlyArray<HlsCue> => {
  const segment = playlist.segments[index]!
  const sequence = playlist.mediaSequence + index
  return [
    ...(isMpegTs(bytes) ? readScte35Sections(bytes) : []).map(({ section, time }) => cueOf(section, time ?? start, sequence, null)),
    ...taggedCues(segment, start, sequence),
    ...datedCues(playlist.dateRanges, segment, segmentDatesOf(playlist.segments.map(({ duration, programDateTime }) => ({ pdt: programDateTime, seconds: duration })))[index] ?? null, start, sequence)
  ]
}

/** `emsg` version 1 boxes, which the window reads as Interface-1's, placed after a CMAF segment's `styp`. @internal */
export const withCues = (segment: Uint8Array, cues: ReadonlyArray<HlsCue>): Uint8Array => {
  if (cues.length === 0) return segment
  const boxes = cues.map((cue) => emsgOf({ scheme: SCTE35_SCHEMES.inband, id: cue.id, presentation: cue.presentation, duration: cue.duration, message: cue.section }, TICKS_PER_SECOND))
  const first = boxAt(segment, 0)
  const at = first?.type === "styp" ? first.size : 0
  return concat(segment.subarray(0, at), ...boxes, segment.subarray(at))
}

/** A timed ID3 tag of an MPEG-TS segment: its PES's PTS in seconds, and the tag. */
interface Id3Tag {
  readonly time: number
  readonly data: Uint8Array
}

/** The timed ID3 PES of every elementary stream a PMT names `ID3 ` (stream type 0x15 and its metadata_descriptor). @internal */
export const id3TagsOf = (bytes: Uint8Array): ReadonlyArray<Id3Tag> => {
  const tables = tablesOf()
  readTables(tables, bytes)
  const pids = new Set([...tables.programs.values()].flatMap(({ streams }) => streams).filter(({ codec }) => codec === "id3").map(({ pid }) => pid))
  return pids.size === 0 ? [] : pesReaderOf()(bytes, (pid) => pids.has(pid)).map(({ data, time }) => ({ time, data }))
}

const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0))

const u32 = (...values: ReadonlyArray<number>) => {
  const bytes = new Uint8Array(4 * values.length)
  values.forEach((value, at) => new DataView(bytes.buffer).setUint32(4 * at, value))
  return bytes
}

const u64 = (value: number) => {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value))
  return bytes
}

const box = (type: string, ...body: ReadonlyArray<Uint8Array>) => {
  const content = concat(...body)
  return concat(u32(8 + content.length), ascii(type), content)
}

const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000)

/**
 * The init of an ISO/IEC 23001-18 event message track of AOM's ID3 scheme on a 90 kHz timescale, as MediaLive's CMAF
 * ingest pushes its `id3` track: a `meta` handler and a `urim` sample entry.
 */
const ID3_TRACK_INIT = concat(
  box("ftyp", ascii("cmaf"), u32(0), ascii("isomcmafcmfc")),
  box(
    "moov",
    box("mvhd", u32(0, 0, 0, TICKS_PER_SECOND, 0, 0x10000), Uint8Array.of(1, 0), new Uint8Array(10), MATRIX, new Uint8Array(24), u32(2)),
    box(
      "trak",
      box("tkhd", u32(3, 0, 0, 1, 0, 0, 0, 0, 0, 0), MATRIX, u32(0, 0)),
      box(
        "mdia",
        box("mdhd", u32(0, 0, 0, TICKS_PER_SECOND, 0), Uint8Array.of(0x55, 0xc4, 0, 0)),
        box("hdlr", u32(0, 0), ascii("meta"), new Uint8Array(13)),
        box(
          "minf",
          box("nmhd", u32(0)),
          box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
          box(
            "stbl",
            box("stsd", u32(0, 1), box("urim", new Uint8Array(6), Uint8Array.of(0, 1), box("uri ", u32(0), ascii(`${ID3_SCHEME}\0`)))),
            box("stts", u32(0, 0)),
            box("stsc", u32(0, 0)),
            box("stsz", u32(0, 0, 0)),
            box("stco", u32(0, 0))
          )
        )
      )
    ),
    box("mvex", box("trex", u32(0, 1, 1, 0, 0, 0)))
  )
)

/** ISO/IEC 23001-18 6.1: an event at its enclosing sample's own time. */
const emibOf = (tag: Id3Tag) => box("emib", u32(0, 0), u64(0), u32(0, 0), ascii(`${ID3_SCHEME}\0\0`), tag.data)

/**
 * An HLS segment's timed ID3 as one segment of an event message track — `emeb` until the first tag, then each tag an
 * `emib` sample lasting until the next — spanning `seconds` from `start`, and past the last tag, on the push's 90 kHz
 * timeline, so the window reads each at its PES's PTS as it reads MediaLive's CMAF `id3` track. @internal
 */
export const id3TrackOf = (tags: ReadonlyArray<Id3Tag>, start: number, seconds: number, sequence: number) => {
  const ticksOf = (time: number) => Math.round(time * TICKS_PER_SECOND)
  const sorted = [...tags].sort((a, b) => a.time - b.time)
  const opens = Math.min(ticksOf(start), ...sorted.map(({ time }) => ticksOf(time)))
  const end = Math.max(ticksOf(start + seconds), ...sorted.map(({ time }) => ticksOf(time) + 1))
  const samples: Array<{ at: number; bytes: Uint8Array }> = []
  if (sorted.length === 0 || ticksOf(sorted[0]!.time) > opens) samples.push({ at: opens, bytes: box("emeb") })
  for (const tag of sorted) {
    const at = ticksOf(tag.time)
    const last = samples.at(-1)
    if (last?.at === at) last.bytes = concat(last.bytes, emibOf(tag))
    else samples.push({ at, bytes: emibOf(tag) })
  }
  const moofOf = (offset: number) =>
    box(
      "moof",
      box("mfhd", u32(0, sequence)),
      box(
        "traf",
        box("tfhd", u32(0x20000, 1)),
        box("tfdt", u32(0x1000000), u64(opens)),
        box("trun", u32(0x301, samples.length, offset), ...samples.map(({ at, bytes }, index) => u32((samples[index + 1]?.at ?? end) - at, bytes.length)))
      )
    )
  return { init: ID3_TRACK_INIT, segment: concat(moofOf(moofOf(0).length + 8), box("mdat", ...samples.map(({ bytes }) => bytes))) }
}
