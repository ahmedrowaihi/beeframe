import { PTS_WRAP, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { packetsOfPes, PAYLOAD_BYTES } from "beeframe/ts/fixtures/Packets"
import { ptsOf } from "./Teletext.ts"

const u16 = (value: number) => [value >> 8, value & 0xff]

/** `fields`, each a value in its width of bits, most significant first, padded with zero bits to a whole byte. */
export const bitsOf = (fields: ReadonlyArray<readonly [value: number, width: number]>) => {
  const bits = fields.flatMap(([value, width]) => Array.from({ length: width }, (_, n) => (value >> (width - 1 - n)) & 1))
  return Array.from({ length: Math.ceil(bits.length / 8) }, (_, n) => bits.slice(n * 8, n * 8 + 8).reduce((byte, bit, at) => byte | (bit << (7 - at)), 0))
}

/** EN 300 743 7.2: sync byte, segment type, page id, segment length, then the segment's data. */
const segmentOf = (type: number, page: number, body: ReadonlyArray<number>) => [0x0f, type, ...u16(page), ...u16(body.length), ...body]

export interface Placed {
  readonly id: number
  readonly x: number
  readonly y: number
  /** A composite string of characters' pixel codes; a basic bitmap without. */
  readonly codes?: { readonly foreground: number; readonly background: number }
}

/** A page composition segment: `state` 0 for a normal case, 1 an acquisition point, 2 a mode change. */
export const pageOf = (page: number, { regions, state, timeOut }: { readonly timeOut: number; readonly state: number; readonly regions: ReadonlyArray<Placed> }) =>
  segmentOf(0x10, page, [timeOut, state << 2, ...regions.flatMap(({ id, x, y }) => [id, 0, ...u16(x), ...u16(y)])])

/** A region composition segment of `depth` 1 (2-bit), 2 (4-bit) or 3 (8-bit), filled with `fill` when it is a number, its objects basic bitmaps or, with `codes`, composite strings of characters. */
export const regionOf = (page: number, region: { readonly id: number; readonly width: number; readonly height: number; readonly depth: number; readonly clut: number; readonly fill: number | null; readonly objects: ReadonlyArray<Placed> }) => {
  const fill = region.fill === null ? 0 : region.fill
  return segmentOf(0x11, page, [
    region.id,
    region.fill === null ? 0 : 0x08,
    ...u16(region.width),
    ...u16(region.height),
    region.depth << 2,
    region.clut,
    fill & 0xff,
    ((fill & 0x0f) << 4) | ((fill & 0x03) << 2),
    ...region.objects.flatMap(({ codes, id, x, y }) => (codes === undefined ? [...u16(id), ...u16(x), ...u16(y)] : [...u16(id), ...u16(0x8000 | x), ...u16(y), codes.foreground, codes.background]))
  ])
}

export interface ClutEntry {
  readonly entry: number
  /** Which of the 2-, 4- and 8-bit CLUTs the entry is in: bits 0x80, 0x40 and 0x20. */
  readonly depths: number
  readonly full: boolean
  readonly y: number
  readonly cr: number
  readonly cb: number
  readonly t: number
}

/** A CLUT definition segment; a reduced entry's Y, Cr, Cb and T are the top 6, 4, 4 and 2 bits of each. */
export const clutOf = (page: number, id: number, entries: ReadonlyArray<ClutEntry>) =>
  segmentOf(0x12, page, [id, 0, ...entries.flatMap(({ cb, cr, depths, entry, full, t, y }) => {
    if (full) return [entry, depths | 0x01, y, cr, cb, t]
    return [entry, depths, ...bitsOf([[y >> 2, 6], [cr >> 4, 4], [cb >> 4, 4], [t >> 6, 2]])]
  })])

/** An object data segment coded as pixels, its bottom field `[]` to repeat the top one. */
export const objectOf = (page: number, id: number, { bottom, nonModifying, top }: { readonly top: ReadonlyArray<number>; readonly bottom: ReadonlyArray<number>; readonly nonModifying: boolean }) =>
  segmentOf(0x13, page, [...u16(id), nonModifying ? 0x02 : 0, ...u16(top.length), ...u16(bottom.length), ...top, ...bottom])

/** An object data segment coded as a string of characters, each a 16-bit code. */
export const charactersOf = (page: number, id: number, text: string) =>
  segmentOf(0x13, page, [...u16(id), 0x01 << 2, text.length, ...Array.from(text, (char) => u16(char.charCodeAt(0))).flat()])

/** A display definition segment of a `width` by `height` display, with no window. */
export const displayOf = (page: number, width: number, height: number) => segmentOf(0x14, page, [0, ...u16(width - 1), ...u16(height - 1)])

export const endOf = (page: number) => segmentOf(0x80, page, [])

/** A PES's data, from its `data_identifier`, as the fork's `readPrivatePesPayloads` gives it: subtitle stream 0, the segments, the end marker. */
export const dataOf = (segments: ReadonlyArray<ReadonlyArray<number>>) => Uint8Array.from([0x20, 0x00, ...segments.flat(), 0xff])

/** Lines of one field, each `width` pixels of 2-bit `code` as runs of 29 to 284, then the string's end and an end of object line. */
export const solidFieldOf = (width: number, lines: number, code: number) => {
  const runs = Array.from({ length: Math.ceil(width / 284) }, (_, n) => Math.min(284, width - n * 284))
  const line = [0x10, ...bitsOf([...runs.flatMap((run): Array<readonly [number, number]> => [[0, 2], [0, 1], [0, 1], [3, 2], [run - 29, 8], [code, 2]]), [0, 2], [0, 1], [0, 1], [0, 2]]), 0xf0]
  return Array.from({ length: lines }, () => line).flat()
}

/** A DVB subtitle PES on `pid` at `seconds`, padded after its end marker to whole packets, cut into TS packets numbered on from `continuity`. */
export const pesPacketsOf = (pid: number, continuity: number, seconds: number, data: Uint8Array) => {
  const head = [0x84, 0x80, 0x05, ...ptsOf(Math.round(seconds * TICKS_PER_SECOND) % PTS_WRAP)]
  const body = [...head, ...data, ...Array.from({ length: (PAYLOAD_BYTES - ((6 + head.length + data.length) % PAYLOAD_BYTES)) % PAYLOAD_BYTES }, () => 0xff)]
  return packetsOfPes(pid, continuity, Uint8Array.from([0, 0, 1, 0xbd, body.length >> 8, body.length & 0xff, ...body]))
}
