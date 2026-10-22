import { BufferTarget, type ClosedCaptionBytePair, CmafOutputFormat, getInitSegmentTimescales, Output, setSegmentDecodeTime, type SubtitleCodec, SubtitleCueSource, type SubtitleCueSourceOptions } from "mediabunny"
import { type Caption, type TextCue, textOf } from "./Captions.ts"
import type { Displayed } from "./CcData.ts"
import { type Cea608Channel, cea608ReaderOf } from "./Cea608.ts"
import { cea708ReaderOf } from "./Cea708.ts"
import { bytesOf, CREATION_TIME } from "./Conversions.ts"
import { NEAR } from "./LiveTiming.ts"

/** The text track a channel pushes an input's teletext page or embedded captions as, beside its video and audio. */
export const TEXT_TRACK = "t0"

/** The pushed text track's samples: `wvtt` WebVTT, or `stpp` TTML (ISO/IEC 14496-30) as IMSC1 or EBU-TT-D. */
export type LiveTextFormat = "webvtt" | "ttml" | "ebu-tt-d"

/** The text track pushed as WebVTT, `wvtt` samples. */
export const WEBVTT_TEXT = "webvtt"

/** The text track pushed as TTML, `stpp` samples, as MediaLive's TTML in a CMAF ingest output. */
export const TTML_TEXT = "ttml"

/** The text track pushed as EBU-TT-D (EBU Tech 3380), `stpp` samples, the distribution profile European broadcasters ask for. */
export const EBU_TT_D_TEXT = "ebu-tt-d"

/**
 * Each text format's writer: the fork's `stpp` entry states the TTML profile its documents are written in, and a TTML
 * document's cues are timed on the track's media timeline (`onMediaTimeline`), as 14496-30 times a TTML sample, where a
 * `wvtt` sample's are its own.
 */
const TEXT_WRITERS = {
  webvtt: { codec: "webvtt", description: "WEBVTT", options: {}, onMediaTimeline: false },
  ttml: { codec: "ttml", description: "", options: { ttmlProfile: "imsc1" }, onMediaTimeline: true },
  "ebu-tt-d": { codec: "ttml", description: "", options: { ttmlProfile: "ebu-tt-d" }, onMediaTimeline: true }
} as const satisfies Record<LiveTextFormat, {
  readonly codec: SubtitleCodec
  readonly description: string
  readonly options: SubtitleCueSourceOptions
  readonly onMediaTimeline: boolean
}>

/** An input whose own CEA-608 CC1, in its AVC or HEVC SEI, the channel pushes as its text track, as MediaLive's embedded-to-WebVTT. */
export const EMBEDDED_CC1 = "CC1"

/** A CEA-608 channel of an input's SEI its text track is read from, as MediaLive's embedded caption selector: CC1 and CC2 in field 1, CC3 and CC4 in field 2. */
export type EmbeddedChannel = typeof EMBEDDED_CC1 | "CC2" | "CC3" | "CC4"

const EMBEDDED_CHANNELS = { CC1: 1, CC2: 2, CC3: 3, CC4: 4 } as const satisfies Record<EmbeddedChannel, Cea608Channel>

/** A CEA-708 service (1 to 63) of an input's AVC or HEVC SEI its text track is read from, as MediaLive's embedded 708 to WebVTT. */
export interface Cea708Service {
  readonly cea708Service: number
}

/** @internal */
export type Embedded = EmbeddedChannel | Cea708Service

/** @internal */
export const isEmbedded = (page: number | Embedded): page is Embedded => !Number.isInteger(page)

const isChannel = (page: Embedded): page is EmbeddedChannel => page === "CC1" || page === "CC2" || page === "CC3" || page === "CC4"

interface EmbeddedReader {
  readonly frame: (time: number, pairs: ReadonlyArray<ClosedCaptionBytePair>) => void
  readonly open: () => { readonly start: number; readonly lines: ReadonlyArray<string> } | null
}

const linesReaderOf = <S>(readerOf: (closed: (displayed: Displayed<S>, end: number) => void) => { readonly frame: EmbeddedReader["frame"]; readonly open: () => Displayed<S> | null }, linesOf: (shown: S) => ReadonlyArray<string>, closed: (cue: TextCue) => void): EmbeddedReader => {
  const read = readerOf(({ shown, start }, end) => closed({ start, end, lines: linesOf(shown) }))
  return {
    frame: read.frame,
    open: () => {
      const open = read.open()
      return open === null ? null : { start: open.start, lines: linesOf(open.shown) }
    }
  }
}

const embeddedReaderOf = (page: Embedded, closed: (cue: TextCue) => void) =>
  isChannel(page)
    ? linesReaderOf((onClosed) => cea608ReaderOf(EMBEDDED_CHANNELS[page], onClosed), (shown: Pick<Caption, "spans">) => textOf(shown).split("\n"), closed)
    : linesReaderOf((onClosed) => cea708ReaderOf(page.cea708Service, onClosed), ({ text }: { readonly text: string }) => text.split("\n"), closed)

const cueTextOf = ({ lines }: TextCue) => lines.join("\n")

/** A cue as the text track carries it, on the channel's timeline: shown from `start` to `end`. */
interface AiredText {
  readonly start: number
  readonly end: number
  readonly text: string
}

/** @internal */
export interface SpanCue {
  readonly timestamp: number
  readonly duration: number
  readonly text: string
}

const cueSpanOf = (shown: ReadonlyArray<AiredText>, start: number, seconds: number): ReadonlyArray<SpanCue> => {
  const end = start + seconds
  return shown
    .filter((cue) => cue.start < end && cue.end > start)
    .map((cue) => ({ timestamp: Math.max(cue.start, start) - start, duration: Math.min(cue.end, end) - Math.max(cue.start, start), text: cue.text }))
    .filter(({ duration }) => duration >= NEAR)
}

/**
 * The text track's segment from `start` for `seconds` as one fragment of `format` (ISO/IEC 14496-30) whose `tfdt` is
 * `start` in the timescale its init states, whatever its cues leave of the span after them an empty cue, so its samples
 * last the segment the video's does: `wvtt` samples, or one `stpp` sample, the fork's one TTML document of the
 * fragment's cues.
 */
const textFragmentOf = async (format: LiveTextFormat, cues: ReadonlyArray<SpanCue>, start: number, seconds: number, language: string) => {
  const filledFrom = cues.reduce((last, { duration, timestamp }) => Math.max(last, timestamp + duration), 0)
  const [initTarget, target] = [new BufferTarget(), new BufferTarget()]
  const output = new Output({ format: new CmafOutputFormat(), target, initTarget })
  output.setMetadataTags({ creationTime: CREATION_TIME })
  const { codec, description, onMediaTimeline, options } = TEXT_WRITERS[format]
  const source = new SubtitleCueSource(codec, options)
  output.addSubtitleTrack(source, { languageCode: language })
  await output.start()
  const trailed = seconds - filledFrom >= NEAR ? [...cues, { timestamp: filledFrom, duration: seconds - filledFrom, text: "" }] : cues
  const filled = onMediaTimeline ? trailed.map((cue) => ({ ...cue, timestamp: cue.timestamp + start })) : trailed
  for (const [at, cue] of filled.entries()) await source.add(cue, at === 0 ? { config: { description } } : undefined)
  source.close()
  await output.finalize()
  const init = bytesOf(initTarget)
  const timescales = getInitSegmentTimescales(init)
  return { init, fragment: setSegmentDecodeTime(bytesOf(target), start, (trackId) => timescales.get(trackId)) }
}

/** What the text track is cued from: an input's text track cues, on its own timeline. */
interface TextFeed {
  texts: ReadonlyArray<TextCue>
}

interface LiveTextOptions {
  readonly format: LiveTextFormat
  /** Whether an input pushes the text track. */
  readonly texting: boolean
  /** Whether a rung burns its captions in. */
  readonly burning: boolean
  readonly segmentSeconds: number
  readonly put: (file: string, bytes: Uint8Array) => Promise<void>
  /** Hands each cue a fragment carries, on the channel's timeline, to the outputs. */
  readonly carry: (cue: SpanCue) => void
}

/**
 * The channel's text track `t0`: the cue the input on air shows, those shown since the last fragment, the captions a
 * rung burns in from it (`burned`, which the rung reads as it draws), the language the first input to state one states,
 * and each input's embedded-caption reader. @internal
 */
export const liveTextOf = <F extends TextFeed>(options: LiveTextOptions) => {
  const { burning, format, put, segmentSeconds, texting } = options
  const aired: Array<AiredText> = []
  const burned: Array<Caption> = []
  const embedded = new WeakMap<F, { readonly read: EmbeddedReader; readonly closed: Array<TextCue> }>()
  let airing: { readonly feed: F; readonly cue: TextCue; readonly at: number } | undefined
  let language: string | undefined
  let initialised = false
  const languageOf = () => (language === undefined ? "und" : language)
  return {
    burned,
    languageOf,
    heard: (stated: string) => {
      language ??= stated
    },
    /** The cue `feed` shows at the middle of the picture at `at` that lasts `duration`, `shift` its timeline's on the channel's. */
    record: (at: number, duration: number, feed: F | undefined, shift: number | undefined) => {
      if (!texting) return
      const half = duration / 2
      const due = feed === undefined || shift === undefined ? undefined : feed.texts.findLast(({ end, start }) => start + shift <= at + half && end + shift > at + half)
      if (due !== undefined && airing !== undefined && airing.feed === feed && airing.cue.start === due.start) {
        airing = { ...airing, cue: due }
        return
      }
      if (airing !== undefined) aired.push({ start: airing.at, end: at, text: cueTextOf(airing.cue) })
      airing = due === undefined || feed === undefined ? undefined : { feed, cue: due, at }
    },
    /** `burned` brought to `seconds` of the channel's timeline: the airing cue shown from there, those a segment behind dropped. */
    burn: (seconds: number) => {
      if (!burning) return
      const ms = seconds * 1000
      const text = airing === undefined ? undefined : cueTextOf(airing.cue)
      const open = burned.at(-1)
      if (open?.end === Infinity && textOf(open) !== text) burned[burned.length - 1] = { ...open, end: ms }
      if (text !== undefined && burned.at(-1)?.end !== Infinity) burned.push({ start: ms, end: Infinity, spans: [{ text, bold: false, italic: false, underline: false, color: null }], align: "center", placement: null, vertical: null, voice: null })
      while (burned.length > 0 && burned[0]!.end < ms - segmentSeconds * 1000) burned.shift()
    },
    /** The fragment `name` beside the video segment from `start` for `seconds`, its cues aired `base` behind it, its init before the first. */
    push: async (name: string, start: number, seconds: number, base: number) => {
      if (!texting) return
      const shown = [...aired, ...(airing === undefined ? [] : [{ start: airing.at, end: Infinity, text: cueTextOf(airing.cue) }])]
        .map((cue) => ({ ...cue, start: cue.start + base, end: cue.end + base }))
      aired.splice(0, aired.findLastIndex(({ end }) => end + base <= start + seconds) + 1)
      const cues = cueSpanOf(shown, start, seconds)
      for (const cue of cues) options.carry({ ...cue, timestamp: cue.timestamp + start })
      const { fragment, init } = await textFragmentOf(format, cues, start, seconds, languageOf())
      if (!initialised) await put("init.cmft", init)
      initialised = true
      await put(`${name}.cmft`, fragment)
    },
    /** `feed`'s text track cues once `page` of the captions a picture at `time` carries is read: those closed, and the one still open. */
    embeddedTextsOf: (feed: F, time: number, captions: ReadonlyArray<ClosedCaptionBytePair>, page: Embedded) => {
      let reader = embedded.get(feed)
      if (reader === undefined) {
        const closed: Array<TextCue> = []
        reader = { read: embeddedReaderOf(page, (cue) => closed.push(cue)), closed }
        embedded.set(feed, reader)
      }
      reader.read.frame(time, captions)
      const open = reader.read.open()
      const texts = [...feed.texts.filter(({ end }) => end !== Infinity), ...reader.closed.splice(0)]
      return open === null ? texts : [...texts, { ...open, end: Infinity }]
    }
  }
}
