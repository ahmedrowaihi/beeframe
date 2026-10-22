import { type PesPayload, teletextPageOf } from "beeframe/ts"
import type { MpegTsPrivateStream } from "mediabunny"
import type { TextCue } from "./Captions.ts"

/** ETS 300 706 8.2: the Hamming 8/4 codeword of each nibble, bit 0 transmitted first. */
const HAMMING_8_4 = [0x15, 0x02, 0x49, 0x5e, 0x64, 0x73, 0x38, 0x2f, 0xd0, 0xc7, 0x8c, 0x9b, 0xa1, 0xb6, 0xfd, 0xea]

const onesOf = (byte: number) => {
  let ones = 0
  for (let bits = byte; bits !== 0; bits >>= 1) ones += bits & 1
  return ones
}

/** A nibble from its codeword, a single bit error corrected; -1 for a byte two or more bits from every codeword. */
const UNHAMMED = Array.from({ length: 256 }, (_, byte) => HAMMING_8_4.findIndex((code) => onesOf(code ^ byte) <= 1))

/** EN 300 472 4.4: a data unit's bytes go most significant bit first, teletext's least significant first. */
const REVERSED = Array.from({ length: 256 }, (_, byte) => Array.from({ length: 8 }, (_, bit) => ((byte >> bit) & 1) << (7 - bit)).reduce((a, b) => a | b))

const EBU_TELETEXT = 0x02
const EBU_SUBTITLE = 0x03
const UNIT_BYTES = 0x2c
/** The framing code 0x27, as EN 300 472 carries it reversed. */
const FRAMING = 0xe4
const START_BOX = 0x0b
const END_BOX = 0x0a

/** ETS 300 706 15.2: the 13 positions of the G0 Latin set that a national option sub-set replaces. */
const NATIONAL_POSITIONS = [0x23, 0x24, 0x40, 0x5b, 0x5c, 0x5d, 0x5e, 0x5f, 0x60, 0x7b, 0x7c, 0x7d, 0x7e]

/** ETS 300 706 15.2's Latin national option sub-sets, indexed by C12 + 2·C13 + 4·C14; the eighth, unassigned, keeps the plain set. */
const NATIONAL_SUBSETS = [
  "£$@←½→↑#—¼‖¾÷",
  "éïàëêùî#èâôûç",
  "#¤ÉÄÖÅÜ_éäöåü",
  "#ůčťžýířéáěúš",
  "#$§ÄÖÜ^_°äöüß",
  "ç$¡áéíóú¿üñèà",
  "£$é°ç→↑#ùàòèì",
  "#$@[\\]^_`{|}~"
].map((subset) => new Map(Array.from(subset, (char, at) => [NATIONAL_POSITIONS[at]!, char])))

interface Header {
  readonly magazine: number
  readonly page: number
  readonly erase: boolean
  readonly boxed: boolean
  readonly serial: boolean
  readonly national: number
}

type Packet = { readonly row: 0; readonly header: Header } | { readonly row: number; readonly magazine: number; readonly text: ReadonlyArray<number | null> }

const unhammed = (byte: number) => UNHAMMED[REVERSED[byte]!]!

/** A byte of text with its odd parity checked, `null` when it fails. */
const textByteOf = (byte: number) => {
  const reversed = REVERSED[byte]!
  return onesOf(reversed) % 2 === 1 ? reversed & 0x7f : null
}

const packetOf = (unit: Uint8Array): Packet | null => {
  const [address0, address1] = [unhammed(unit[2]!), unhammed(unit[3]!)]
  if (unit[1] !== FRAMING || address0 === -1 || address1 === -1) return null
  const magazine = address0 & 0x07
  const row = (address0 >> 3) | (address1 << 1)
  const block = unit.subarray(4)
  if (row !== 0) return { row, magazine, text: Array.from(block, textByteOf) }
  const nibble = (at: number) => unhammed(block[at]!)
  const [units, tens, s2, s4, c11] = [nibble(0), nibble(1), nibble(3), nibble(5), nibble(7)]
  if ([units, tens, s2, s4, c11].includes(-1)) return null
  return { row, header: { magazine, page: (tens << 4) | units, erase: (s2 & 0x08) !== 0, boxed: (s4 & 0x0c) !== 0, serial: (c11 & 0x01) !== 0, national: (c11 >> 1) & 0x07 } }
}

const packetsOf = (data: Uint8Array): Array<Packet> => {
  const packets: Array<Packet> = []
  const id = data[0]
  if (id === undefined || id < 0x10 || id > 0x1f) return packets
  for (let at = 1; at + 2 <= data.length; at += 2 + data[at + 1]!) {
    const unit = data.subarray(at + 2, at + 2 + UNIT_BYTES)
    const packet = (data[at] === EBU_TELETEXT || data[at] === EBU_SUBTITLE) && data[at + 1] === UNIT_BYTES && unit.length === UNIT_BYTES ? packetOf(unit) : null
    if (packet !== null) packets.push(packet)
  }
  return packets
}

const charOf = (code: number | null, national: number) => {
  if (code === null || code < 0x20 || code === 0x7f) return " "
  return NATIONAL_SUBSETS[national]!.get(code) ?? String.fromCharCode(code)
}

/** A row's visible text: inside its boxes on a subtitle or newsflash page (C5, C6), all of it otherwise. */
const lineOf = (text: ReadonlyArray<number | null>, header: Header) => {
  let boxed = false
  let line = ""
  for (const code of text) {
    if (code === START_BOX) boxed = true
    else if (code === END_BOX) boxed = false
    if (boxed || !header.boxed) line += charOf(code, header.national)
  }
  return line.trim().replace(/ {2,}/g, " ")
}

/**
 * The cues of teletext page `page` (888, say: magazine 8, sent as 0, and page byte 0x88) in `payloads`, each a teletext
 * PES packet's data from its `data_identifier` on (EN 300 472), as `beeframe/ts`'s `pesReaderOf` reads it, in transmission
 * order, after ETS 300 706 and EN 300 472: a page is shown from its X/0 header's PTS until the next header for that page,
 * which erases it first when it sets C4, its rows X/1 to X/23 those that arrive between the header and the next header
 * of its magazine (of any magazine in serial mode, C11), in the G0 Latin national option sub-set its C12 to C14 name.
 * A page with no visible text shows nothing, a page sent again unchanged extends the cue, and a page still shown at `end`
 * ends there. Packets whose Hamming 8/4 fails beyond a single bit are dropped, and a text byte failing odd parity is a space.
 */
export const teletextCuesOf = (payloads: ReadonlyArray<PesPayload>, page: number, end: number): ReadonlyArray<TextCue> => {
  const { magazine, pageByte } = teletextPageOf(page)
  const cues: Array<TextCue> = []
  const rows: Array<string> = []
  let shown: { readonly start: number; readonly header: Header } | null = null
  let collecting = false
  const close = (at: number) => {
    const lines = rows.filter((line) => line !== "")
    const last = cues.at(-1)
    if (shown === null || lines.length === 0 || at <= shown.start) return
    if (last !== undefined && last.end === shown.start && last.lines.join("\n") === lines.join("\n")) cues[cues.length - 1] = { ...last, end: at }
    else cues.push({ start: shown.start, end: at, lines })
  }
  for (const { data, time } of payloads) {
    for (const packet of packetsOf(data)) {
      if ("header" in packet) {
        const { header } = packet
        if (header.serial || header.magazine === magazine) collecting = false
        if (header.magazine !== magazine || header.page !== pageByte) continue
        close(time)
        if (header.erase) rows.length = 0
        shown = { start: time, header }
        collecting = true
      } else if (collecting && shown !== null && packet.magazine === magazine && packet.row <= 23) {
        while (rows.length < packet.row) rows.push("")
        rows[packet.row - 1] = lineOf(packet.text, shown.header)
      }
    }
  }
  close(end)
  return cues
}

const DOUBLE_HEIGHT = 0x0d
const ROW_COLUMNS = 40
const HEADER_COLUMNS = 32
/** Double height, two start boxes, two end boxes, as a subtitle row frames its text. */
const ROW_FRAMING = 5
const DATA_IDENTIFIER = 0x10
const STUFFING_UNIT = [0xff, UNIT_BYTES, ...Array.from({ length: UNIT_BYTES }, () => 0xff)]

/** ETS 300 706 15.2's Latin national option sub-set (its C12 to C14) each ISO 639-2 language is written in; English otherwise. */
const NATIONAL_OF_LANGUAGE = new Map(Object.entries({ fra: 1, fre: 1, swe: 2, fin: 2, hun: 2, ces: 3, cze: 3, slk: 3, slo: 3, deu: 4, ger: 4, spa: 5, por: 5, ita: 6 }))

const hammed = (nibble: number) => REVERSED[HAMMING_8_4[nibble]!]!

const withOddParity = (code: number) => REVERSED[onesOf(code) % 2 === 1 ? code : code | 0x80]!

const codesOf = (national: number) => {
  const replaced = NATIONAL_SUBSETS[national]!
  const codes = new Map([...replaced].map(([code, char]) => [char, code]))
  for (let code = 0x20; code < 0x7f; code++) if (!replaced.has(code) && !codes.has(String.fromCharCode(code))) codes.set(String.fromCharCode(code), code)
  return codes
}

/** EN 300 472 4.3: an EBU subtitle data unit, its field parity set and line offset `line`, with the packet's address and block. */
const unitOf = (magazine: number, row: number, line: number, block: ReadonlyArray<number>) =>
  [EBU_SUBTITLE, UNIT_BYTES, 0xe0 | line, FRAMING, hammed(magazine | ((row & 1) << 3)), hammed(row >> 1), ...block]

/** An X/0 header of a subtitle page (C6) with its header row suppressed (C7), erasing the page first when `erase` (C4). */
const headerUnitOf = (magazine: number, pageByte: number, national: number, erase: boolean) =>
  unitOf(magazine, 0, 7, [
    ...[pageByte & 0x0f, pageByte >> 4, 0, erase ? 0x08 : 0, 0, 0x08, 0x01, national << 1].map(hammed),
    ...Array.from({ length: HEADER_COLUMNS }, () => withOddParity(0x20))
  ])

const rowCodesOf = (line: string, codes: Map<string, number>, tall: boolean) => {
  const text = Array.from(line.slice(0, ROW_COLUMNS - ROW_FRAMING), (char) => codes.get(char) ?? 0x20)
  const framed = [tall ? DOUBLE_HEIGHT : 0x20, START_BOX, START_BOX, ...text, END_BOX, END_BOX]
  const indent = Math.floor((ROW_COLUMNS - framed.length) / 2)
  return [...Array.from({ length: indent }, () => 0x20), ...framed, ...Array.from({ length: ROW_COLUMNS - indent - framed.length }, () => 0x20)].map(withOddParity)
}

/** The PES data of `units`, stuffed to a whole number of TS packets under the 0x24 header length EN 300 472 4.2 states. */
const pesDataOf = (units: ReadonlyArray<ReadonlyArray<number>>) =>
  Uint8Array.from([DATA_IDENTIFIER, ...units.flat(), ...Array.from({ length: (3 - (units.length % 4) + 4) % 4 }, () => STUFFING_UNIT).flat()])

/**
 * Teletext subtitle page `page` (888, say) carrying `cues` as EN 300 472 PES payloads from their `data_identifier` on,
 * each at its PTS, after ETS 300 706: at each cue's start an X/0 header that erases the page (C4) and marks it a subtitle
 * page (C6), then its lines boxed and centred on rows 20 and 22 in double height, or on the rows ending at 23 in single
 * height when it has more than two, each cut to 35 characters; at its end, unless the next cue starts there, a header
 * that erases it. Text is written in the G0 Latin national option sub-set of `language` (ISO 639-2), a character it lacks
 * as a space. `teletextDescriptorOf` lists the page with `teletext_type` 2.
 */
export const teletextPesOf = (cues: ReadonlyArray<TextCue>, page: number, language: string): ReadonlyArray<PesPayload> => {
  const { magazine, pageByte } = teletextPageOf(page)
  const national = NATIONAL_OF_LANGUAGE.get(language) ?? 0
  const codes = codesOf(national)
  return cues.flatMap((cue, at) => {
    const lines = cue.lines.slice(-23)
    const tall = lines.length <= 2
    const rows = lines.map((line, n) => unitOf(magazine, tall ? 24 - 2 * (lines.length - n) : 24 - lines.length + n, 8 + n, rowCodesOf(line, codes, tall)))
    const shown = { time: cue.start, data: pesDataOf([headerUnitOf(magazine, pageByte, national, true), ...rows]) }
    const erased = { time: cue.end, data: pesDataOf([headerUnitOf(magazine, pageByte, national, true)]) }
    return cues[at + 1]?.start === cue.end ? [shown] : [shown, erased]
  })
}

/**
 * A teletext page's cues as an input's PES arrive, each batch adding what it carried to `held`; its PID and its ISO 639
 * language are those of the teletext_descriptor listing the page in the first PMT `listen` is handed that lists it.
 * @internal
 */
export const teletextReaderOf = (page: number) => {
  let listed: { readonly pid: number; readonly language: string } | undefined
  let payloads: Array<PesPayload> = []
  return {
    pid: () => listed?.pid,
    language: () => listed?.language,
    listen: (streams: ReadonlyArray<MpegTsPrivateStream>) => {
      if (listed !== undefined) return
      const stream = streams.find(({ teletext }) => teletext?.some((each) => each.page === page) === true)
      const found = stream?.teletext?.find((each) => each.page === page)
      if (stream !== undefined && found !== undefined) listed = { pid: stream.pid, language: found.language }
    },
    cuesOf: (fresh: ReadonlyArray<PesPayload>, held: ReadonlyArray<TextCue>): ReadonlyArray<TextCue> => {
      const last = fresh.at(-1)
      if (last === undefined) return held
      payloads.push(...fresh)
      const cues = teletextCuesOf(payloads, page, Infinity)
      const kept = [...held.filter(({ start }) => start < payloads[0]!.time), ...cues]
      const open = cues.at(-1)
      payloads = payloads.filter(({ time }) => time >= (open?.end === Infinity ? open.start : last.time))
      return kept
    }
  }
}
