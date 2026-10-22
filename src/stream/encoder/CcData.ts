import { type ClosedCaptionBytePair, EncodedPacketSink, type InputVideoTrack, parsePacketClosedCaptions } from "mediabunny"
import type { Caption } from "./Captions.ts"
import { carriesSeiCaptions } from "./Coding.ts"

/** One `cc_data` pair at the presentation time of the frame that carried it. @internal */
export interface TimedPair extends ClosedCaptionBytePair {
  readonly time: number
}

/** ATSC A/53 `cc_count` is five bits: the most `cc_data` pairs one frame's SEI carries. @internal */
export const CC_COUNT_MAX = 31

/** The rows and columns CEA-608 shows, and the window a CEA-708 upconversion of it keeps. @internal */
export const ROWS = 15
/** @internal */
export const COLUMNS = 32

const WRAPPED = new RegExp(`\\S.{0,${COLUMNS - 1}}(?=\\s|$)|\\S{${COLUMNS}}`, "gu")

/** `lines` wrapped at `COLUMNS` on spaces, a longer word cut, the last `ROWS` kept. @internal */
export const wrappedLines = (lines: ReadonlyArray<string>) => lines.flatMap((line) => line.match(WRAPPED) ?? []).slice(-ROWS)

/** What a caption decoder displays from `start`, in the time unit its frames are given in. @internal */
export interface Displayed<S> {
  readonly start: number
  readonly shown: S
}

/**
 * Captions from what a decoder displays after each frame: one opens when the display changes, and closes when it changes
 * again or is erased, each closed one given to `closed`. A display that `extends` the open one (text written as it
 * arrives) keeps it open, so a caption starts where its first character showed. @internal
 */
export const displayedOf = <S>(extendsOpen: (shown: S, open: S) => boolean, closed: (displayed: Displayed<S>, end: number) => void) => {
  let open: { readonly start: number; shown: S } | null = null
  const close = (at: number) => {
    if (open !== null && at > open.start) closed(open, at)
    open = null
  }
  return {
    show: (time: number, shown: S | null) => {
      if (open !== null && shown !== null && extendsOpen(shown, open.shown)) {
        open.shown = shown
        return
      }
      close(time)
      if (shown !== null) open = { start: time, shown }
    },
    open: (): Displayed<S> | null => open,
    close
  }
}

/** A caption reader fed a frame's pairs at a time. @internal */
export interface FrameReader {
  readonly frame: (time: number, pairs: ReadonlyArray<ClosedCaptionBytePair>) => void
  readonly close: (at: number) => void
}

/**
 * Captions from timed pairs in presentation order, each frame's pairs read by the reader `readerOf` makes, the one open
 * at `end` (seconds) closed there; times in milliseconds. @internal
 */
export const captionsOf = <S>(readerOf: (closed: (displayed: Displayed<S>, end: number) => void) => FrameReader, captionOf: (shown: S) => Omit<Caption, "start" | "end">, pairs: ReadonlyArray<TimedPair>, end: number): ReadonlyArray<Caption> => {
  const captions: Array<Caption> = []
  const reader = readerOf(({ shown, start }, at) => captions.push({ start, end: at, ...captionOf(shown) }))
  const ms = (seconds: number) => Math.round(seconds * 1000)
  let frame: Array<TimedPair> = []
  for (const [at, pair] of pairs.entries()) {
    frame.push(pair)
    if (pairs[at + 1]?.time === pair.time) continue
    reader.frame(ms(pair.time), frame)
    frame = []
  }
  reader.close(ms(end))
  return captions
}

/** Every `cc_data` pair a video's SEI carries (ATSC A/53), at its frame's time; none from a codec whose pictures carry no SEI captions. @internal */
export const seiPairsOf = async (track: InputVideoTrack): Promise<ReadonlyArray<TimedPair>> => {
  const codec = await track.getCodec()
  if (codec === null || !carriesSeiCaptions(codec)) return []
  const config = await track.getDecoderConfig()
  if (config === null) throw new Error("no decoder configuration to read captions with")
  const pairs: Array<TimedPair> = []
  for await (const packet of new EncodedPacketSink(track).packets()) {
    for (const pair of parsePacketClosedCaptions(packet.data, config, codec) ?? []) pairs.push({ ...pair, time: packet.timestamp })
  }
  return pairs
}
