import { round3, sum } from "beeframe/base/Numbers"
import { concat } from "beeframe/base/Bytes"
import { TTML_CODECS } from "beeframe/http/MediaType"
import { ALL_FORMATS, BufferSource, BufferTarget, Input, Mp4OutputFormat, Output, segmentsOf, setSegmentDecodeTime, SubtitleCueSink, SubtitleCueSource } from "mediabunny"
import type { Cue } from "./Cues.ts"

/**
 * A subtitle track a stream states beside its media: WebVTT segments, or TTML carried in fragmented
 * MP4 (`stpp`), cut on the media's segment length and listed in both manifests.
 */
export interface Subtitles {
  readonly format: "webvtt" | "ttml"
  readonly cues: ReadonlyArray<Cue>
  /** As `EXT-X-MEDIA:LANGUAGE` and `@lang` state it; a TTML init states it where it is ISO 639-2, three letters, and `und` otherwise. */
  readonly language: string
  readonly name: string
  /**
   * `captions` transcribe dialogue and sound for the deaf and hard of hearing: HLS `CHARACTERISTICS` states
   * `CAPTION_CHARACTERISTICS`, and DASH a `caption` `Role` with `Accessibility` purpose 2 (ETSI TS 103 285 7.1.2).
   */
  readonly kind: "subtitles" | "captions"
  /**
   * The TTML profile a `ttml` track is signalled under, as MediaPackage's `TtmlProfile`: `imsc1` (W3C IMSC1 Text,
   * `stpp.ttml.im1t`) or `ebu-tt-d` (EBU Tech 3380, `stpp.ttml.etd1`), per ISO/IEC 14496-30 and RFC 6381; absent is
   * plain `stpp`.
   */
  readonly profile?: "imsc1" | "ebu-tt-d"
}

/** A TTML track's `CODECS` and `@codecs`. */
export const ttmlCodecsOf = ({ profile }: Pick<Subtitles, "profile">) => (profile === undefined ? "stpp" : TTML_CODECS[profile])

/** What HLS states of a captions track (Apple's media characteristic tags). */
export const CAPTION_CHARACTERISTICS = "public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound"

/** Milliseconds, the timescale a subtitle timeline is stated in. */
export const SUBTITLE_TIMESCALE = 1000

/** The subtitle track as numbered segments over the media's span, so a cue is found by the segment it falls in. */
export interface SubtitleTrack extends Subtitles {
  readonly id: string
  readonly segments: ReadonlyArray<{ readonly n: number; readonly start: number; readonly duration: number }>
  readonly bandwidth: number
}

/**
 * Track `at` of a stream's, `t<at>` in every manifest and path, cut where `spans` are and numbered as they are: the
 * leading rendition's segments (`leadingSegmentsOf`), so subtitle segment `n` shows what media segment `n` does and a
 * break that replaces one replaces the other.
 */
export const subtitleTrackOf = (subtitles: Subtitles, spans: ReadonlyArray<{ readonly n: number; readonly start: number; readonly duration: number }>, at: number): SubtitleTrack => {
  const segments = spans.map(({ duration, n, start }) => ({ n, start: round3(start), duration: round3(duration) }))
  const peak = segments.reduce((most, { duration, start }) => Math.max(most, (sum(cuesIn(subtitles.cues, start, start + duration).map(({ text }) => text.length + 64)) * 8) / duration), 1)
  return { ...subtitles, id: `t${at}`, segments, bandwidth: Math.ceil(peak) }
}

/** Every cue showing during `[start, end)`; one that spans a boundary is in both segments, as RFC 8216bis 3.1.4 allows. */
const cuesIn = (cues: ReadonlyArray<Cue>, start: number, end: number) =>
  cues.filter(({ duration, timestamp }) => timestamp < end && timestamp + duration > start)

const clock = (seconds: number) => {
  const ms = Math.round(seconds * 1000)
  const pad = (value: number, width: number) => String(value).padStart(width, "0")
  return `${pad(Math.floor(ms / 3_600_000), 2)}:${pad(Math.floor(ms / 60_000) % 60, 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}.${pad(ms % 1000, 3)}`
}

/**
 * One WebVTT segment. RFC 8216bis 3.1.4: `X-TIMESTAMP-MAP` ties cue time zero to the media's own clock,
 * `mpegts` in 90 kHz: zero for CMAF, which states presentation time directly, and the offset a TS remux
 * writes every timestamp at.
 */
export const webvttOf = (cues: ReadonlyArray<Cue>, start: number, end: number, mpegts: number): string =>
  [
    `WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:${mpegts}\n`,
    ...cuesIn(cues, start, end).map((cue) =>
      [cue.identifier, `${clock(cue.timestamp)} --> ${clock(cue.timestamp + cue.duration)}${cue.settings === undefined ? "" : ` ${cue.settings}`}`, cue.text]
        .filter((line) => line !== undefined)
        .join("\n") + "\n"
    )
  ].join("\n")

const ttmlWritten = async (cues: ReadonlyArray<Cue>, language: string) => {
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: Infinity }), target })
  output.setMetadataTags({ creationTime: new Date(0) })
  const source = new SubtitleCueSource("ttml")
  output.addSubtitleTrack(source, { languageCode: /^[a-z]{3}$/.test(language) ? language : "und" })
  await output.start()
  for (const cue of cues) await source.add(cue)
  source.close()
  await output.finalize()
  if (target.buffer === null) throw new Error("the TTML writer wrote nothing")
  const bytes = new Uint8Array(target.buffer)
  const { init, segments } = segmentsOf(bytes)
  const [fragment] = segments
  if (init === null || fragment === undefined) throw new Error("the TTML writer wrote no fragment")
  return { init: bytes.slice(init.offset, init.offset + init.size), fragment: bytes.slice(fragment.offset, fragment.offset + fragment.size) }
}

/** The `stpp` init a TTML track is read with. */
export const ttmlInitOf = async (subtitles: Subtitles) => (await ttmlWritten(subtitles.cues.slice(0, 1), subtitles.language)).init

/** One TTML segment: a document of the cues showing in `[start, end)`, its `tfdt` at `start` in milliseconds. */
export const ttmlOf = async (subtitles: Subtitles, start: number, end: number) => {
  const shown = cuesIn(subtitles.cues, start, end)
  const cues = shown.length === 0 ? [{ timestamp: start, duration: end - start, text: "" }] : shown
  return setSegmentDecodeTime((await ttmlWritten(cues, subtitles.language)).fragment, start, () => SUBTITLE_TIMESCALE)
}

/**
 * The cues a pushed `wvtt` fragment carries, read with its init, on its track's own timeline. A cue of no text is one a
 * writer filled a span with, and shows nothing.
 *
 * @internal
 */
export const pushedCuesOf = async (init: Uint8Array, fragment: Uint8Array): Promise<ReadonlyArray<Cue>> => (await fragmentCuesOf(init, fragment)).cues

/**
 * The cues a `wvtt` or `stpp` fragment carries, read with its init, on its track's own timeline, and which of the two it is.
 *
 * @internal
 */
export const fragmentCuesOf = async (init: Uint8Array, fragment: Uint8Array): Promise<{ readonly format: Subtitles["format"]; readonly cues: ReadonlyArray<Cue> }> => {
  using input = new Input({ source: new BufferSource(concat(init, fragment)), formats: ALL_FORMATS })
  const [track] = await input.getSubtitleTracks()
  if (track === undefined) throw new Error("the init states no text track")
  const cues: Array<Cue> = []
  for await (const cue of new SubtitleCueSink(track).cues()) if (cue.text !== "") cues.push(cue)
  return { format: (await track.getCodec()) === "ttml" ? "ttml" : "webvtt", cues }
}

const secondsOf = (clock: string) => clock.split(":").map(Number).reduce((total, part) => total * 60 + part, 0)

const TIMING = /^(\S+)\s+-->\s+(\S+)(?:\s+(.*))?$/

/**
 * The cues of a WebVTT document on the media timeline its `X-TIMESTAMP-MAP` ties it to (RFC 8216bis 3.1.4: `MPEGTS`, in
 * 90 kHz, is the media time cue time `LOCAL` falls on); one stating none is on the timeline as it is.
 *
 * @internal
 */
export const webvttCuesOf = (text: string): ReadonlyArray<Cue> => {
  const [head = "", ...blocks] = text.replace(/\r\n?/g, "\n").split(/\n{2,}/)
  if (!head.startsWith("WEBVTT")) throw new Error("a WebVTT document opens with WEBVTT")
  const map = /X-TIMESTAMP-MAP=(.*)/.exec(head)?.[1]
  const local = secondsOf(/LOCAL:([\d:.]+)/.exec(map ?? "")?.[1] ?? "0")
  const shift = Number(/MPEGTS:(\d+)/.exec(map ?? "")?.[1] ?? 0) / 90_000 - local
  return blocks.flatMap((block): ReadonlyArray<Cue> => {
    const lines = block.split("\n")
    const at = lines.findIndex((line) => line.includes("-->"))
    const timing = at === -1 ? null : TIMING.exec(lines[at]!.trim())
    if (timing === null) return []
    const [, from = "", to = "", settings] = timing
    const timestamp = secondsOf(from) + shift
    const cue: Cue = { timestamp, duration: secondsOf(to) + shift - timestamp, text: lines.slice(at + 1).join("\n") }
    const identified = at === 1 ? { ...cue, identifier: lines[0]! } : cue
    return [settings === undefined ? identified : { ...identified, settings }]
  })
}
