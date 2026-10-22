import { round3 } from "beeframe/base/Numbers"
import { ALL_FORMATS, ancillaryCaptionsOf, type ClosedCaptionBytePair, Input, type Source } from "mediabunny"
import { type Caption, type Span, textOf } from "./Captions.ts"
import { captionsOf, COLUMNS, type Displayed, displayedOf, type FrameReader, ROWS, seiPairsOf, type TimedPair, wrappedLines } from "./CcData.ts"

const PAC_ROWS = new Map<number, readonly [number, number]>([
  [0x11, [1, 2]],
  [0x12, [3, 4]],
  [0x15, [5, 6]],
  [0x16, [7, 8]],
  [0x17, [9, 10]],
  [0x10, [11, 11]],
  [0x13, [12, 13]],
  [0x14, [14, 15]]
])

const COLORS = ["white", "lime", "blue", "cyan", "red", "yellow", "magenta"] as const

/** The characters where CEA-608's basic set departs from ASCII. */
const BASIC = new Map([[0x2a, "á"], [0x5c, "é"], [0x5e, "í"], [0x5f, "ó"], [0x60, "ú"], [0x7b, "ç"], [0x7c, "÷"], [0x7d, "Ñ"], [0x7e, "ñ"], [0x7f, "█"]])

const SPECIAL = "®°½¿™¢£♪à\u00a0èâêîôû"

const EXTENDED_12 = "ÁÉÓÚÜü‘¡*'—©℠•“”ÀÂÇÈÊËëÎÏïÔÙùÛ«»"
const EXTENDED_13 = "ÃãÍÌìÒòÕõ{}\\^_|~ÄäÖöß¥¤│ÅåØø┌┐└┘"

const CHARACTER_CODES: ReadonlyMap<string, readonly [number, number]> = new Map<string, readonly [number, number]>([
  ...Array.from(EXTENDED_13, (char, at): [string, readonly [number, number]] => [char, [0x13, 0x20 + at]]),
  ...Array.from(EXTENDED_12, (char, at): [string, readonly [number, number]] => [char, [0x12, 0x20 + at]]),
  ...Array.from(SPECIAL, (char, at): [string, readonly [number, number]] => [char, [0x11, 0x30 + at]]),
  ...Array.from({ length: 0x60 }, (_, at): [string, readonly [number, number]] => [BASIC.get(0x20 + at) ?? String.fromCharCode(0x20 + at), [0x20 + at, 0]])
])

/** @internal */
export type Word = readonly [number, number]

/** The first byte of CC1's miscellaneous control codes, each named by its second. */
const MISC = 0x14
const RCL_CODE = 0x20
const EDM_CODE = 0x2c
const ENM_CODE = 0x2e
const EOC_CODE = 0x2f

const RCL: Word = [MISC, RCL_CODE]
/** @internal */
export const EDM: Word = [MISC, EDM_CODE]
const ENM: Word = [MISC, ENM_CODE]
/** @internal */
export const EOC: Word = [MISC, EOC_CODE]

interface Cell {
  readonly char: string
  readonly italic: boolean
  readonly underline: boolean
  readonly color: string
}

type Memory = Array<Array<Cell | null>>

const blank = (): Memory => Array.from({ length: ROWS }, () => Array.from({ length: COLUMNS }, () => null))

const strip = (byte: number) => byte & 0x7f

/** CC1 and CC2 are field 1's two data channels, CC3 and CC4 field 2's. */
export type Cea608Channel = 1 | 2 | 3 | 4

/** The ATSC A/53 `cc_type` of the field a channel is carried on. */
const fieldOf = (channel: Cea608Channel): 0 | 1 => (channel <= 2 ? 0 : 1)

class Decoder {
  displayed: Memory = blank()
  loading: Memory = blank()
  mode: "pop-on" | "roll-up" | "paint-on" = "pop-on"
  rollRows = 2
  row = ROWS - 1
  column = 0
  style: Omit<Cell, "char"> = { italic: false, underline: false, color: "white" }
  lastControl: number | null = null
  channel = 1

  readonly dataChannel: 1 | 2

  constructor(dataChannel: 1 | 2) {
    this.dataChannel = dataChannel
  }

  private target() {
    return this.mode === "pop-on" ? this.loading : this.displayed
  }

  private put(char: string) {
    const target = this.target()
    if (this.column >= COLUMNS) this.column = COLUMNS - 1
    target[this.row]![this.column] = { char, ...this.style }
    this.column += 1
  }

  private rollUp() {
    const rolled = blank()
    for (let row = Math.max(0, this.row - this.rollRows + 1); row < this.row; row++) rolled[row] = this.displayed[row + 1]!
    this.displayed = rolled
  }

  private misc(code: number) {
    if (code === RCL_CODE) this.mode = "pop-on"
    else if (code === 0x21) {
      this.column = Math.max(0, this.column - 1)
      this.target()[this.row]![this.column] = null
    } else if (code === 0x24) {
      for (let column = this.column; column < COLUMNS; column++) this.target()[this.row]![column] = null
    } else if (code >= 0x25 && code <= 0x27) {
      if (this.mode !== "roll-up") {
        this.displayed = blank()
        this.row = ROWS - 1
      }
      this.mode = "roll-up"
      this.rollRows = code - 0x23
      this.column = 0
    } else if (code === 0x29) this.mode = "paint-on"
    else if (code === EDM_CODE) this.displayed = blank()
    else if (code === 0x2d) {
      if (this.mode === "roll-up") this.rollUp()
      this.column = 0
    } else if (code === ENM_CODE) this.loading = blank()
    else if (code === EOC_CODE) {
      const shown = this.displayed
      this.displayed = this.loading
      this.loading = shown
      this.mode = "pop-on"
    }
  }

  private pac(byte0: number, byte1: number) {
    const rows = PAC_ROWS.get(byte0 & 0x17)
    if (rows === undefined) return
    const row = (byte1 & 0x20) === 0 ? rows[0] : rows[1]
    const attribute = byte1 & 0x1e
    const underline = (byte1 & 0x01) === 1
    if (this.mode === "roll-up" && row - 1 !== this.row) {
      const moved = blank()
      for (let offset = 0; offset < this.rollRows; offset++) {
        const from = this.row - offset
        const to = row - 1 - offset
        if (from >= 0 && to >= 0) moved[to] = this.displayed[from]!
      }
      this.displayed = moved
    }
    this.row = row - 1
    if (attribute >= 0x10) {
      this.column = ((attribute - 0x10) / 2) * 4
      this.style = { italic: false, underline, color: "white" }
    } else {
      this.column = 0
      this.style = attribute === 0x0e ? { italic: true, underline, color: "white" } : { italic: false, underline, color: COLORS[attribute / 2]! }
    }
  }

  /** One pair. Senders send every control code twice, and a decoder takes the repeat once. */
  feed(raw0: number, raw1: number) {
    const byte0 = strip(raw0)
    const byte1 = strip(raw1)
    if (byte0 === 0 && byte1 === 0) return
    if (byte0 >= 0x01 && byte0 <= 0x0f) {
      this.channel = 0
      this.lastControl = null
      return
    }
    if (byte0 >= 0x10 && byte0 <= 0x1f) {
      const control = (byte0 << 8) | byte1
      if (this.lastControl === control) {
        this.lastControl = null
        return
      }
      this.lastControl = control
      this.channel = (byte0 & 0x08) === 0 ? 1 : 2
      if (this.channel !== this.dataChannel) return
      const base = byte0 & 0x17
      if ((base === MISC || base === 0x15) && byte1 >= 0x20 && byte1 <= 0x2f) this.misc(byte1)
      else if (base === 0x17 && byte1 >= 0x21 && byte1 <= 0x23) this.column = Math.min(COLUMNS - 1, this.column + byte1 - 0x20)
      else if (base === 0x11 && byte1 >= 0x20 && byte1 <= 0x2f) {
        this.style = byte1 >= 0x2e ? { ...this.style, italic: true, underline: (byte1 & 1) === 1 } : { italic: false, underline: (byte1 & 1) === 1, color: COLORS[(byte1 - 0x20) >> 1]! }
        this.put(" ")
      } else if (base === 0x11 && byte1 >= 0x30 && byte1 <= 0x3f) this.put(SPECIAL[byte1 - 0x30]!)
      else if ((base === 0x12 || base === 0x13) && byte1 >= 0x20 && byte1 <= 0x3f) {
        this.column = Math.max(0, this.column - 1)
        this.put((base === 0x12 ? EXTENDED_12 : EXTENDED_13)[byte1 - 0x20]!)
      } else if (byte1 >= 0x40) this.pac(byte0, byte1)
      return
    }
    this.lastControl = null
    if (this.channel !== this.dataChannel) return
    for (const byte of [byte0, byte1]) if (byte >= 0x20) this.put(BASIC.get(byte) ?? String.fromCharCode(byte))
  }
}

/** @internal */
export interface Shown {
  readonly row: number
  readonly column: number
  readonly spans: ReadonlyArray<Span>
}

const shownOf = (memory: Memory): Shown | null => {
  const rows = memory.flatMap((cells, row) => (cells.some((cell) => cell !== null) ? [{ row, cells }] : []))
  const [top] = rows
  if (top === undefined) return null
  const column = Math.min(...rows.map(({ cells }) => cells.findIndex((cell) => cell !== null)))
  const spans: Array<Span> = []
  for (const [at, { cells }] of rows.entries()) {
    if (at > 0) spans.push({ text: "\n", bold: false, italic: false, underline: false, color: null })
    const last = cells.findLastIndex((cell) => cell !== null)
    for (const cell of cells.slice(column, last + 1)) {
      const style = cell === null ? { italic: false, underline: false, color: "white" } : cell
      const span: Span = { text: cell === null ? " " : cell.char, bold: false, italic: style.italic, underline: style.underline, color: style.color === "white" ? null : style.color }
      const previous = spans.at(-1)
      if (previous !== undefined && previous.text !== "\n" && previous.italic === span.italic && previous.underline === span.underline && previous.color === span.color) {
        spans[spans.length - 1] = { ...previous, text: previous.text + span.text }
      } else spans.push(span)
    }
  }
  return { row: top.row, column, spans }
}

/** The 608 safe caption area is the middle 80% of the picture, cut into 15 rows of 32 columns (CEA-608 / SMPTE RP 2052-11). */
const placementOf = (shown: Shown): Caption["placement"] => ({
  line: round3(10 + (shown.row * 80) / ROWS),
  lineAlign: "start",
  position: round3(10 + (shown.column * 80) / COLUMNS),
  positionAlign: "line-left",
  size: round3(80 - (shown.column * 80) / COLUMNS)
})

/**
 * A channel read frame by frame, as `frame(time, pairs)` hands it each frame's `cc_data` pairs in presentation order, those
 * of other fields passed over, its captions as `displayedOf` opens and closes them, a row only written further extending the
 * open one.
 * @internal
 */
export const cea608ReaderOf = (channel: Cea608Channel, closed: (displayed: Displayed<Shown>, end: number) => void) => {
  const decoder = new Decoder(channel % 2 === 1 ? 1 : 2)
  const field = fieldOf(channel)
  const display = displayedOf<Shown>((shown, open) => shown.row === open.row && textOf(shown).startsWith(textOf(open)), closed)
  return {
    frame: (time: number, pairs: ReadonlyArray<ClosedCaptionBytePair>) => {
      for (const { byte0, byte1, type } of pairs) if (type === field) decoder.feed(byte0, byte1)
      display.show(time, shownOf(decoder.displayed))
    },
    open: display.open,
    close: display.close
  } satisfies FrameReader & { readonly open: () => Displayed<Shown> | null }
}

/** Captions from one channel's `cc_data` pairs in presentation order, as `cea608ReaderOf` reads them, the one open at `end` closed there. */
export const captionsOfPairs = (channel: Cea608Channel, pairs: ReadonlyArray<TimedPair>, end: number): ReadonlyArray<Caption> =>
  captionsOf((closed) => cea608ReaderOf(channel, closed), (shown: Shown) => ({ spans: shown.spans, align: "left", placement: placementOf(shown), vertical: null, voice: null }), pairs, end)

/**
 * The captions a video carries on one CEA-608 channel, as captions timed by the presentation time of the frame that
 * carried them: in its SEI (ATSC A/53 `cc_data`), AVC and HEVC, length-prefixed or Annex B (MPEG-TS); or, where that
 * carries none, in an MXF source's SMPTE ST 436M ancillary data track, each timed by its edit unit. A video with no
 * captions gives none.
 */
export const extractCea608 = async (source: Source, channel: Cea608Channel): Promise<ReadonlyArray<Caption>> => {
  using input = new Input({ source, formats: ALL_FORMATS })
  const track = await input.getPrimaryVideoTrack()
  if (track === null) throw new Error("no video track to read captions from")
  const field = fieldOf(channel)
  const sei = (await seiPairsOf(track)).filter(({ type }) => type === field)
  const pairs = sei.length > 0 ? sei : (await input.getAncillaryFrames()).flatMap(({ data, timestamp }) => ancillaryCaptionsOf(data).map((pair) => ({ ...pair, time: timestamp })))
  return captionsOfPairs(channel, pairs.toSorted((a, b) => a.time - b.time), await track.computeDuration())
}

/** @internal */
export const oddParity = (byte: number) => {
  let ones = 0
  for (let bits = byte; bits !== 0; bits >>= 1) ones += bits & 1
  return ones % 2 === 1 ? byte : byte | 0x80
}

const pacOf = (row: number): Word => {
  const [byte0, [first]] = [...PAC_ROWS].find(([, rows]) => rows.includes(row))!
  return [byte0, first === row ? 0x50 : 0x70]
}

/** A special character is a control code, sent twice; an extended one follows the basic character it overwrites, which a decoder without it shows. */
const rowWordsOf = (line: string): Array<Word> => {
  if (Array.from(line).length > COLUMNS) throw new Error(`a CEA-608 row is ${COLUMNS} columns: ${JSON.stringify(line)}`)
  const words: Array<Word> = []
  const basic: Array<number> = []
  const flush = () => {
    for (let at = 0; at < basic.length; at += 2) words.push([basic[at]!, basic[at + 1] ?? 0])
    basic.length = 0
  }
  for (const char of line) {
    const code = CHARACTER_CODES.get(char)
    if (code === undefined) throw new Error(`CEA-608 cannot carry ${JSON.stringify(char)} in ${JSON.stringify(line)}`)
    if (code[0] >= 0x20) basic.push(code[0])
    else {
      const [fallback] = CHARACTER_CODES.get(char.normalize("NFD").charAt(0)) ?? [0x20]
      if (code[0] !== 0x11) basic.push(fallback >= 0x20 ? fallback : 0x20)
      flush()
      words.push(code, code)
    }
  }
  flush()
  return words
}

/** @internal */
export const popOnWordsOf = (lines: ReadonlyArray<string>): Array<Word> => {
  if (lines.length > ROWS) throw new Error(`CEA-608 shows ${ROWS} rows, not ${lines.length}`)
  return [ENM, ENM, RCL, RCL, ...lines.flatMap((line, at) => {
    const pac = pacOf(ROWS + 1 - lines.length + at)
    return [pac, pac, ...rowWordsOf(line)]
  })]
}

const withParity = ([byte0, byte1]: Word): Word => [oddParity(byte0), oddParity(byte1)]

/**
 * @internal
 * Lines as one pop-on CC1 caption shown at once — loaded, then an end of caption — every byte with odd parity: what CEA-608
 * cannot carry dropped, each line wrapped at 32 columns, the last 15 rows kept.
 */
export const popOnPairsOf = (lines: ReadonlyArray<string>): Array<Word> =>
  [...popOnWordsOf(wrappedLines(lines.map((line) => Array.from(line).filter((char) => CHARACTER_CODES.has(char)).join("")))), EOC, EOC].map(withParity)

/** @internal */
export const ERASED_PAIRS: ReadonlyArray<Word> = [EDM, EDM].map(withParity)
