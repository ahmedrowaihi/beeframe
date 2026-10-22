import { round3 } from "beeframe/base/Numbers"
import { ALL_FORMATS, type ClosedCaptionBytePair, EncodedPacketSink, Input, parsePacketClosedCaptions, type Source } from "mediabunny"
import type { Caption } from "./Captions.ts"

/** One `cc_data` pair at the presentation time of the frame that carried it. @internal */
export interface TimedPair extends ClosedCaptionBytePair {
  readonly time: number
}

interface Window {
  visible: boolean
  rows: number
  columns: number
  relative: boolean
  anchorVertical: number
  anchorHorizontal: number
  anchorPoint: number
  row: number
  column: number
  cells: Array<Array<string | null>>
}

const PACKET_START = 3
const PACKET_DATA = 2
const EXTENDED_SERVICE = 7
const ETX = 0x03
const BS = 0x08
const FF = 0x0c
const CR = 0x0d
const HCR = 0x0e
const EXT1 = 0x10

const G2 = new Map([[0x20, " "], [0x21, " "], [0x25, "…"], [0x2a, "Š"], [0x2c, "Œ"], [0x30, "█"], [0x31, "‘"], [0x32, "’"], [0x33, "“"], [0x34, "”"], [0x35, "•"], [0x39, "™"], [0x3a, "š"], [0x3c, "œ"], [0x3d, "℠"], [0x3f, "Ÿ"], [0x76, "⅛"], [0x77, "⅜"], [0x78, "⅝"], [0x79, "⅞"], [0x7a, "│"], [0x7b, "┐"], [0x7c, "└"], [0x7d, "─"], [0x7e, "┘"], [0x7f, "┌"]])

/** The parameter bytes after each C1 code, 0x80 to 0x9f (CTA-708-E 7.1.5). */
const C1_PARAMETERS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 2, 3, 2, 0, 0, 0, 0, 4, 6, 6, 6, 6, 6, 6, 6, 6]

/** The parameter bytes after an EXT1 code below G2, by its range (CTA-708-E 7.1.7, 7.1.11). */
const extendedParametersOf = (code: number, next: number | undefined) => {
  if (code < 0x08) return 0
  if (code < 0x10) return 1
  if (code < 0x18) return 2
  if (code < 0x20) return 3
  if (code < 0x88) return 4
  if (code < 0x90) return 5
  return 1 + ((next ?? 0) & 0x3f)
}

const gridOf = (rows: number, columns: number, from: Window["cells"] = []) =>
  Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, column) => from[row]?.[column] ?? null))

/** One DTVCC service's windows, fed its service blocks' bytes. */
class Service {
  windows: Array<Window | undefined> = []
  current = 0

  private window() {
    return this.windows[this.current]
  }

  private put(char: string) {
    const window = this.window()
    if (window === undefined || window.row >= window.rows || window.column >= window.columns) return
    window.cells[window.row]![window.column] = char
    window.column += 1
  }

  private carriageReturn(window: Window) {
    window.column = 0
    if (window.row + 1 < window.rows) window.row += 1
    else window.cells = [...window.cells.slice(1), Array.from({ length: window.columns }, () => null)]
  }

  private selected(bitmap: number) {
    return this.windows.flatMap((window, id) => (window !== undefined && (bitmap & (1 << id)) !== 0 ? [{ id, window }] : []))
  }

  private define(id: number, p: ReadonlyArray<number>) {
    const rows = (p[3]! & 0x0f) + 1
    const columns = (p[4]! & 0x3f) + 1
    const known = this.windows[id]
    const window: Window = {
      visible: (p[0]! & 0x20) !== 0,
      rows,
      columns,
      relative: (p[1]! & 0x80) !== 0,
      anchorVertical: p[1]! & 0x7f,
      anchorHorizontal: p[2]!,
      anchorPoint: p[3]! >> 4,
      row: Math.min(known?.row ?? 0, rows - 1),
      column: Math.min(known?.column ?? 0, columns - 1),
      cells: gridOf(rows, columns, known?.cells)
    }
    this.windows[id] = window
    this.current = id
  }

  private command(code: number, p: ReadonlyArray<number>) {
    if (code <= 0x87) this.current = code - 0x80
    else if (code <= 0x8c) {
      for (const { id, window } of this.selected(p[0]!)) {
        if (code === 0x88) window.cells = gridOf(window.rows, window.columns)
        else if (code === 0x89) window.visible = true
        else if (code === 0x8a) window.visible = false
        else if (code === 0x8b) window.visible = !window.visible
        else this.windows[id] = undefined
      }
    } else if (code === 0x8f) this.windows = []
    else if (code === 0x92) {
      const window = this.window()
      if (window === undefined) return
      window.row = Math.min(p[0]! & 0x0f, window.rows - 1)
      window.column = Math.min(p[1]! & 0x3f, window.columns - 1)
    } else if (code >= 0x98) this.define(code - 0x98, p)
  }

  private control(code: number) {
    const window = this.window()
    if (window === undefined) return
    if (code === BS && window.column > 0) {
      window.column -= 1
      window.cells[window.row]![window.column] = null
    } else if (code === FF) {
      window.cells = gridOf(window.rows, window.columns)
      window.row = 0
      window.column = 0
    } else if (code === CR) this.carriageReturn(window)
    else if (code === HCR) {
      window.cells[window.row] = Array.from({ length: window.columns }, () => null)
      window.column = 0
    }
  }

  /** Commands cut short by the end of their block are dropped, as a block carries whole commands. */
  feed(bytes: ReadonlyArray<number>) {
    let at = 0
    while (at < bytes.length) {
      const code = bytes[at++]!
      if (code === EXT1) {
        const extended = bytes[at++]
        if (extended === undefined) return
        if (extended >= 0x20 && extended <= 0x7f) {
          const char = G2.get(extended)
          if (char !== undefined) this.put(char)
        } else if (extended < 0xa0) at += extendedParametersOf(extended, bytes[at])
      } else if (code < 0x10) {
        if (code !== ETX) this.control(code)
      } else if (code < 0x18) at += 1
      else if (code < 0x20) at += 2
      else if (code < 0x7f) this.put(String.fromCharCode(code))
      else if (code === 0x7f) this.put("♪")
      else if (code < 0xa0) {
        const parameters = bytes.slice(at, at + C1_PARAMETERS[code - 0x80]!)
        at += C1_PARAMETERS[code - 0x80]!
        if (at > bytes.length) return
        this.command(code, parameters)
      } else this.put(String.fromCharCode(code))
    }
  }
}

const LINE_ALIGNS = ["start", "center", "end"] as const
const POSITION_ALIGNS = ["line-left", "center", "line-right"] as const

/** The anchor grid spans the safe title area, the middle 80% of the picture: 75 rows by 210 columns absolute, or percent (CTA-708-E 8.4.4). */
const placementOf = (window: Window): Caption["placement"] => {
  const vertical = window.relative ? window.anchorVertical : (window.anchorVertical * 100) / 75
  const horizontal = window.relative ? window.anchorHorizontal : (window.anchorHorizontal * 100) / 210
  return {
    line: round3(10 + vertical * 0.8),
    lineAlign: LINE_ALIGNS[Math.floor(window.anchorPoint / 3) % 3]!,
    position: round3(10 + horizontal * 0.8),
    positionAlign: POSITION_ALIGNS[window.anchorPoint % 3]!,
    size: round3(Math.min(80, (window.columns * 80) / 42))
  }
}

/** What a service's visible windows show. @internal */
export interface Shown {
  readonly text: string
  readonly placement: Caption["placement"]
}

/** What a service displays from `start`, in the time unit its frames are given in. @internal */
export interface Displayed {
  readonly start: number
  readonly shown: Shown
}

const shownOf = (service: Service): Shown | null => {
  const visible = service.windows.filter((window): window is Window => window?.visible === true)
  const lines = visible.flatMap((window) => window.cells.flatMap((cells) => {
    const line = cells.map((cell) => cell ?? " ").join("").trimEnd()
    return line.trim() === "" ? [] : [line]
  }))
  const shown = visible.find((window) => window.cells.some((cells) => cells.some((cell) => cell !== null && cell.trim() !== "")))
  return shown === undefined ? null : { text: lines.join("\n"), placement: placementOf(shown) }
}

const packetBytesOf = (header: number) => ((header & 0x3f) === 0 ? 128 : (header & 0x3f) * 2)

/**
 * One CEA-708 service (1 to 63) read frame by frame, as `frame(time, pairs)` hands it each frame's `cc_data` pairs in
 * presentation order: DTVCC packets assembled from their start and data pairs, the service's blocks decoded at the
 * frame that completes their packet. A caption is the visible windows' text from the frame they show it until it
 * changes or is hidden, cleared or deleted, each closed one given to `closed`; text that only extends it keeps it
 * open. A packet a new start cuts short is dropped.
 * @internal
 */
export const cea708ReaderOf = (service: number, closed: (displayed: Displayed, end: number) => void) => {
  if (!Number.isInteger(service) || service < 1 || service > 63) throw new Error(`a CEA-708 service is 1 to 63, not ${service}`)
  const decoder = new Service()
  let open: { readonly start: number; shown: Shown } | null = null
  let packet: Array<number> | null = null
  const close = (at: number) => {
    if (open !== null && at > open.start) closed(open, at)
    open = null
  }
  const blocks = (data: ReadonlyArray<number>) => {
    let at = 0
    while (at < data.length) {
      const header = data[at++]!
      if (header === 0) return
      const size = header & 0x1f
      const number = header >> 5 === EXTENDED_SERVICE ? data[at++]! & 0x3f : header >> 5
      if (number === service) decoder.feed(data.slice(at, at + size))
      at += size
    }
  }
  return {
    frame: (time: number, pairs: ReadonlyArray<ClosedCaptionBytePair>) => {
      for (const { type, byte0, byte1 } of pairs) {
        if (type === PACKET_START) packet = [byte0, byte1]
        else if (type === PACKET_DATA && packet !== null) packet.push(byte0, byte1)
        if (packet !== null && packet.length >= packetBytesOf(packet[0]!)) {
          blocks(packet.slice(1, packetBytesOf(packet[0]!)))
          packet = null
        }
      }
      const shown = shownOf(decoder)
      if (open !== null && shown !== null && shown.text.startsWith(open.shown.text) && shown.placement?.line === open.shown.placement?.line) {
        open.shown = shown
        return
      }
      close(time)
      if (shown !== null) open = { start: time, shown }
    },
    open: (): Displayed | null => open,
    close
  }
}

/** Captions of one CEA-708 service from timed `cc_data` pairs in presentation order, as `cea708ReaderOf` reads them, the one open at `end` closed there. */
const captionsOfDtvcc = (service: number, pairs: ReadonlyArray<TimedPair>, end: number): ReadonlyArray<Caption> => {
  const captions: Array<Caption> = []
  const reader = cea708ReaderOf(service, ({ start, shown }, at) => captions.push({ start, end: at, spans: [{ text: shown.text, bold: false, italic: false, underline: false, color: null }], align: "left", placement: shown.placement, vertical: null, voice: null }))
  const ms = (seconds: number) => Math.round(seconds * 1000)
  let frame: Array<TimedPair> = []
  for (const [index, pair] of pairs.entries()) {
    frame.push(pair)
    if (pairs[index + 1]?.time === pair.time) continue
    reader.frame(ms(pair.time), frame)
    frame = []
  }
  reader.close(ms(end))
  return captions
}

/**
 * The captions a video carries on one CEA-708 service (1 to 63) in its SEI (ATSC A/53 `cc_data`), timed by the
 * presentation time of the frame that completed each packet. Reads AVC and HEVC; a video with no captions gives none.
 */
export const extractCea708 = async (source: Source, service: number): Promise<ReadonlyArray<Caption>> => {
  using input = new Input({ source, formats: ALL_FORMATS })
  const track = await input.getPrimaryVideoTrack()
  if (track === null) throw new Error("no video track to read captions from")
  const codec = await track.getCodec()
  if (codec !== "avc" && codec !== "hevc") throw new Error(`CEA-708 is read from AVC or HEVC, not ${codec}`)
  const config = await track.getDecoderConfig()
  if (config === null) throw new Error("no decoder configuration to read captions with")
  const pairs: Array<TimedPair> = []
  for await (const packet of new EncodedPacketSink(track).packets()) {
    for (const pair of parsePacketClosedCaptions(packet.data, config, codec) ?? []) if (pair.type >= PACKET_DATA) pairs.push({ ...pair, time: packet.timestamp })
  }
  return captionsOfDtvcc(service, pairs.sort((a, b) => a.time - b.time), await track.computeDuration())
}

/** The columns an upconverted caption's window spans and its lines wrap at, CEA-608's 32, so it keeps its rows. */
const WINDOW_COLUMNS = 32

const SERVICE_BLOCK_BYTES = 31

/**
 * Lines as one CEA-708 service 1 caption, as MediaConvert upconverts CEA-608 into 708: every window deleted, window 0
 * defined visible at the bottom centre of the safe title area (relative anchor 90% down, 50% across) with a row per line,
 * then its text, printable ASCII alone, each line wrapped at `WINDOW_COLUMNS`. No lines erases what shows. @internal
 */
export const cea708CommandsOf = (lines: ReadonlyArray<string>): Array<number> => {
  const wrapped = lines.flatMap((line) => line.replace(/[^\x20-\x7e]/g, "").match(/\S.{0,31}(?=\s|$)|\S{32}/g) ?? []).slice(-15)
  if (wrapped.length === 0) return [0x8c, 0xff]
  const text = wrapped.flatMap((line, at) => [...(at === 0 ? [] : [CR]), ...Array.from(line, (char) => char.charCodeAt(0))])
  return [0x8c, 0xff, 0x98, 0x38, 0x80 | 90, 50, (7 << 4) | (wrapped.length - 1), WINDOW_COLUMNS - 1, (1 << 3) | 1, ...text]
}

/**
 * Service 1 commands as DTVCC packets in `cc_data` pairs: one service block of at most 31 bytes per packet, each packet
 * padded to whole pairs and numbered on from `sequence`, its first pair a packet start. @internal
 */
export const dtvccPairsOf = (commands: ReadonlyArray<number>, sequence: number): Array<ClosedCaptionBytePair> => {
  const pairs: Array<ClosedCaptionBytePair> = []
  for (let at = 0, n = sequence; at < commands.length; at += SERVICE_BLOCK_BYTES, n++) {
    const block = commands.slice(at, at + SERVICE_BLOCK_BYTES)
    const packet = [0, (1 << 5) | block.length, ...block]
    if (packet.length % 2 === 1) packet.push(0)
    packet[0] = ((n % 4) << 6) | ((packet.length / 2) % 64)
    for (let pair = 0; pair < packet.length; pair += 2) pairs.push({ type: pair === 0 ? PACKET_START : PACKET_DATA, byte0: packet[pair]!, byte1: packet[pair + 1]! })
  }
  return pairs
}
