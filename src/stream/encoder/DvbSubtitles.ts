import { bitReaderOf, bitWriterOf } from "beeframe/base/Bits"
import type { PesPayload } from "beeframe/ts"
import type { MpegTsPrivateStream } from "mediabunny"

/**
 * A character-coded object as shown: its `text` with its top left at `x`, `y` of the display, in the RGBA its region's
 * CLUT gives its foreground and background pixel codes.
 */
export interface DvbText {
  readonly x: number
  readonly y: number
  readonly text: string
  readonly colour: ReadonlyArray<number>
  readonly background: ReadonlyArray<number>
}

/**
 * A DVB subtitle page as shown, in the display's coordinates: from `start` to `end` seconds, `bitmap` the RGBA of its
 * `width` by `height` pixels at `x`, `y` on a `displayWidth` by `displayHeight` display, and the `texts` drawn over it.
 */
export interface DvbDisplaySet {
  readonly start: number
  readonly end: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly bitmap: Uint8Array
  readonly displayWidth: number
  readonly displayHeight: number
  readonly texts: ReadonlyArray<DvbText>
}

/** The pages of one subtitle service, as its subtitling_descriptor lists them: segments of either belong to it. */
export interface DvbSubtitlePages {
  readonly composition: number
  readonly ancillary: number
}

const DATA_IDENTIFIER = 0x20
const SYNC = 0x0f
const PAGE_COMPOSITION = 0x10
const REGION_COMPOSITION = 0x11
const CLUT_DEFINITION = 0x12
const OBJECT_DATA = 0x13
const DISPLAY_DEFINITION = 0x14
const END_OF_DISPLAY_SET = 0x80
const NORMAL_CASE = 0
const PIXELS = 0
const CHARACTERS = 1
const END_OF_LINE = 0xf0

/** EN 300 743 5.3.1: a stream with no display definition segment is coded for a 720 by 576 display. */
const DEFAULT_DISPLAY = { width: 720, height: 576, x: 0, y: 0 }

const rgba = (r: number, g: number, b: number, a: number) => [r, g, b, a]

const on = (code: number, bit: number, level: number) => ((code & bit) === 0 ? 0 : level)

/** EN 300 743 10.1–10.3: the default 2-, 4- and 8-bit CLUTs, as RGBA. */
const DEFAULT_CLUT = {
  2: [rgba(0, 0, 0, 0), rgba(255, 255, 255, 255), rgba(0, 0, 0, 255), rgba(127, 127, 127, 255)].flat(),
  4: Array.from({ length: 16 }, (_, code) => {
    if (code === 0) return rgba(0, 0, 0, 0)
    const level = code < 8 ? 255 : 127
    return rgba(on(code, 1, level), on(code, 2, level), on(code, 4, level), 255)
  }).flat(),
  8: Array.from({ length: 256 }, (_, code) => {
    if (code === 0) return rgba(0, 0, 0, 0)
    if (code < 8) return rgba(on(code, 1, 255), on(code, 2, 255), on(code, 4, 255), 63)
    const high = (bit: number, low: number) => on(code, bit, low) + on(code, bit << 4, low * 2)
    if ((code & 0x88) === 0x80) return rgba(127 + high(1, 43), 127 + high(2, 43), 127 + high(4, 43), 255)
    if ((code & 0x88) === 0x88) return rgba(high(1, 43), high(2, 43), high(4, 43), 255)
    return rgba(high(1, 85), high(2, 85), high(4, 85), (code & 0x88) === 0x08 ? 127 : 255)
  }).flat()
}

/** 2-bit codes into a 4-bit region, 2- and 4-bit into an 8-bit one, until an object's map table restates them (10.4–10.6). */
const DEFAULT_MAPS = { 24: [0, 7, 8, 15], 28: [0x00, 0x77, 0x88, 0xff], 48: Array.from({ length: 16 }, (_, code) => code * 0x11) }

type Depth = 2 | 4 | 8

type Clut = Record<Depth, Array<number>>

interface Placement {
  readonly id: number
  readonly x: number
  readonly y: number
  readonly foreground: number
  readonly background: number
}

interface Region {
  readonly width: number
  readonly height: number
  readonly depth: Depth
  readonly clut: number
  readonly pixels: Uint8Array
  readonly objects: ReadonlyArray<Placement>
  readonly texts: Map<Placement, string>
}

interface Page {
  readonly timeOut: number
  readonly regions: ReadonlyArray<{ readonly id: number; readonly x: number; readonly y: number }>
}

const DEPTHS = [undefined, 2, 4, 8] as const

const u16 = (bytes: Uint8Array, at: number) => (bytes[at]! << 8) | bytes[at + 1]!

const clamped = (value: number) => Math.min(255, Math.max(0, Math.round(value)))

/** ITU-R BT.601 at limited range, as EN 300 743 states a CLUT entry; Y of 0 is wholly transparent, and T is transparency. */
const entryOf = (y: number, cr: number, cb: number, t: number) => {
  if (y === 0) return rgba(0, 0, 0, 0)
  const luma = 1.164 * (y - 16)
  return [clamped(luma + 1.596 * (cr - 128)), clamped(luma - 0.813 * (cr - 128) - 0.392 * (cb - 128)), clamped(luma + 2.017 * (cb - 128)), 255 - t]
}

type Put = (code: number, run: number) => void

/** 7.2.5.2: a 2-bit/pixel code string, from byte `at` to the byte after its end. */
const twoBitString = (bytes: Uint8Array, at: number, put: Put) => {
  const bits = bitReaderOf(bytes, at)
  for (;;) {
    const code = bits.bits(2)
    if (code !== 0) {
      put(code, 1)
      continue
    }
    if (bits.bits(1) === 1) {
      const run = 3 + bits.bits(3)
      put(bits.bits(2), run)
      continue
    }
    if (bits.bits(1) === 1) {
      put(0, 1)
      continue
    }
    const which = bits.bits(2)
    if (which === 0) return Math.ceil(bits.at / 8)
    if (which === 1) put(0, 2)
    else {
      const run = which === 2 ? 12 + bits.bits(4) : 29 + bits.bits(8)
      put(bits.bits(2), run)
    }
  }
}

/** 7.2.5.2: a 4-bit/pixel code string. */
const fourBitString = (bytes: Uint8Array, at: number, put: Put) => {
  const bits = bitReaderOf(bytes, at)
  for (;;) {
    const code = bits.bits(4)
    if (code !== 0) {
      put(code, 1)
      continue
    }
    if (bits.bits(1) === 0) {
      const run = bits.bits(3)
      if (run === 0) return Math.ceil(bits.at / 8)
      put(0, run + 2)
      continue
    }
    if (bits.bits(1) === 0) {
      const run = 4 + bits.bits(2)
      put(bits.bits(4), run)
      continue
    }
    const which = bits.bits(2)
    if (which < 2) put(0, which + 1)
    else {
      const run = which === 2 ? 9 + bits.bits(4) : 25 + bits.bits(8)
      put(bits.bits(4), run)
    }
  }
}

/** 7.2.5.2: an 8-bit/pixel code string. */
const eightBitString = (bytes: Uint8Array, at: number, put: Put) => {
  const bits = bitReaderOf(bytes, at)
  for (;;) {
    const code = bits.bits(8)
    if (code !== 0) put(code, 1)
    else if (bits.bits(1) === 0) {
      const run = bits.bits(7)
      if (run === 0) return Math.ceil(bits.at / 8)
      put(0, run)
    } else {
      const run = bits.bits(7)
      put(bits.bits(8), run)
    }
  }
}

/** One field of an object's pixels into `region`: its lines every other line of the region from `y`, each from `x` (7.2.5.1). */
const paint = (region: Region, x: number, y: number, block: Uint8Array, nonModifying: boolean) => {
  const maps = { 24: DEFAULT_MAPS[24], 28: DEFAULT_MAPS[28], 48: DEFAULT_MAPS[48] }
  let [column, line] = [x, y]
  const mapOf = (depth: Depth) => {
    if (depth >= region.depth) return undefined
    if (depth === 4) return maps[48]
    return region.depth === 4 ? maps[24] : maps[28]
  }
  const putOf = (depth: Depth): Put => {
    const map = mapOf(depth)
    return (code, run) => {
      if (!(nonModifying && code === 1) && line < region.height) {
        const value = map === undefined ? code : map[code]!
        const from = line * region.width
        region.pixels.fill(value, from + Math.min(column, region.width), from + Math.min(column + run, region.width))
      }
      column += run
    }
  }
  for (let at = 0; at < block.length;) {
    const type = block[at++]
    if (type === 0x10) at = twoBitString(block, at, putOf(2))
    else if (type === 0x11) at = fourBitString(block, at, putOf(4))
    else if (type === 0x12) at = eightBitString(block, at, putOf(8))
    else if (type === 0x20) {
      maps[24] = [block[at]! >> 4, block[at]! & 0x0f, block[at + 1]! >> 4, block[at + 1]! & 0x0f]
      at += 2
    } else if (type === 0x21) {
      maps[28] = [...block.subarray(at, at + 4)]
      at += 4
    } else if (type === 0x22) {
      maps[48] = [...block.subarray(at, at + 16)]
      at += 16
    } else if (type === END_OF_LINE) {
      column = x
      line += 2
    } else return
  }
}

/**
 * A decoder of one DVB subtitle service after ETSI EN 300 743, handed its PES payloads in transmission order: each
 * returns the display sets that payload completed, at its PTS, at an end of display set segment or the end of the payload,
 * each ending its page time-out later. It keeps the page's regions, CLUTs and display definition from set to set, as a
 * normal-case page composition updates them, and drops them at an acquisition point or a mode change. A set whose
 * regions show nothing has a width of 0: an empty page, which clears. `followedBy` ends each set where the next starts.
 * A character-coded object (`object_coding_method` 1) is a string of 16-bit character codes, read as the ISO/IEC 10646
 * BMP since the table they index is a private agreement, and is shown as `texts`, never in `bitmap`: at its place in each
 * region that holds it, in its placement's foreground and background pixel codes through the region's CLUT.
 */
export const dvbSubtitleDecoderOf = ({ ancillary, composition }: DvbSubtitlePages) => {
  const cluts = new Map<number, Clut>()
  const regions = new Map<number, Region>()
  let page: Page | undefined
  let display = DEFAULT_DISPLAY
  const clutOf = (id: number) => {
    const known = cluts.get(id)
    if (known !== undefined) return known
    const made = { 2: [...DEFAULT_CLUT[2]], 4: [...DEFAULT_CLUT[4]], 8: [...DEFAULT_CLUT[8]] }
    cluts.set(id, made)
    return made
  }
  const composePage = (body: Uint8Array) => {
    if (((body[1]! >> 2) & 0x03) !== NORMAL_CASE) {
      regions.clear()
      cluts.clear()
    }
    const listed: Array<Page["regions"][number]> = []
    for (let at = 2; at + 6 <= body.length; at += 6) listed.push({ id: body[at]!, x: u16(body, at + 2), y: u16(body, at + 4) })
    page = { timeOut: body[0]!, regions: listed }
  }
  const composeRegion = (body: Uint8Array) => {
    const id = body[0]!
    const [width, height, depth] = [u16(body, 2), u16(body, 4), DEPTHS[(body[6]! >> 2) & 0x07]]
    if (depth === undefined) return
    const objects: Array<Placement> = []
    for (let at = 10; at + 6 <= body.length;) {
      const coded = body[at + 2]! >> 6 === 1 || body[at + 2]! >> 6 === 2
      objects.push({ id: u16(body, at), x: u16(body, at + 2) & 0x0fff, y: u16(body, at + 4) & 0x0fff, foreground: coded ? body[at + 6]! : 0, background: coded ? body[at + 7]! : 0 })
      at += coded ? 8 : 6
    }
    const known = regions.get(id)
    const kept = known !== undefined && known.width === width && known.height === height && known.depth === depth
    const filled = (body[1]! & 0x08) !== 0
    const texts = new Map(kept && !filled ? [...known.texts].flatMap(([placed, text]) => {
      const same = objects.find((object) => object.id === placed.id && object.x === placed.x && object.y === placed.y)
      return same === undefined ? [] : [[same, text] as const]
    }) : [])
    const region = { width, height, depth, clut: body[7]!, pixels: kept ? known.pixels : new Uint8Array(width * height), objects, texts }
    if (filled) region.pixels.fill({ 2: (body[9]! >> 2) & 0x03, 4: body[9]! >> 4, 8: body[8]! }[depth])
    regions.set(id, region)
  }
  const defineClut = (body: Uint8Array) => {
    const clut = clutOf(body[0]!)
    for (let at = 2; at + 4 <= body.length;) {
      const [entry, flags] = [body[at]!, body[at + 1]!]
      const full = (flags & 0x01) !== 0
      if (full && at + 6 > body.length) break
      const colour = full
        ? entryOf(body[at + 2]!, body[at + 3]!, body[at + 4]!, body[at + 5]!)
        : entryOf(body[at + 2]! & 0xfc, (((body[at + 2]! & 0x03) << 2) | (body[at + 3]! >> 6)) << 4, (body[at + 3]! << 2) & 0xf0, (body[at + 3]! << 6) & 0xc0)
      for (const [depth, flag] of [[2, 0x80], [4, 0x40], [8, 0x20]] as const) if ((flags & flag) !== 0 && entry < 2 ** depth) clut[depth].splice(entry * 4, 4, ...colour)
      at += full ? 6 : 4
    }
  }
  const drawObject = (body: Uint8Array) => {
    const id = u16(body, 0)
    const method = (body[2]! >> 2) & 0x03
    if (method === CHARACTERS) {
      const text = String.fromCharCode(...Array.from({ length: Math.min(body[3]!, (body.length - 4) >> 1) }, (_, at) => u16(body, 4 + at * 2)))
      for (const region of regions.values()) for (const placed of region.objects.filter((object) => object.id === id)) region.texts.set(placed, text)
      return
    }
    if (method !== PIXELS) return
    const nonModifying = (body[2]! & 0x02) !== 0
    const [top, bottom] = [u16(body, 3), u16(body, 5)]
    const topField = body.subarray(7, 7 + top)
    const bottomField = bottom === 0 ? topField : body.subarray(7 + top, 7 + top + bottom)
    for (const region of regions.values()) {
      for (const placed of region.objects.filter((object) => object.id === id)) {
        paint(region, placed.x, placed.y, topField, nonModifying)
        paint(region, placed.x, placed.y + 1, bottomField, nonModifying)
      }
    }
  }
  const defineDisplay = (body: Uint8Array) => {
    if (body.length < 5) return
    const window = (body[0]! & 0x08) !== 0
    display = { width: u16(body, 1) + 1, height: u16(body, 3) + 1, x: window ? u16(body, 5) : 0, y: window ? u16(body, 9) : 0 }
  }
  const composed = (shown: Page, time: number): DvbDisplaySet => {
    const placed = shown.regions.flatMap(({ id, x, y }) => {
      const region = regions.get(id)
      return region === undefined ? [] : [{ region, x: x + display.x, y: y + display.y }]
    })
    const empty = { start: time, end: time + shown.timeOut, x: 0, y: 0, width: 0, height: 0, bitmap: new Uint8Array(0), displayWidth: display.width, displayHeight: display.height, texts: [] }
    if (placed.length === 0) return empty
    const left = Math.min(...placed.map(({ x }) => x))
    const top = Math.min(...placed.map(({ y }) => y))
    const width = Math.max(...placed.map(({ region, x }) => x + region.width)) - left
    const height = Math.max(...placed.map(({ region, y }) => y + region.height)) - top
    const bitmap = new Uint8Array(width * height * 4)
    for (const { region, x, y } of placed) {
      const colours = clutOf(region.clut)[region.depth]
      for (let row = 0; row < region.height; row++) {
        for (let column = 0; column < region.width; column++) {
          const code = region.pixels[row * region.width + column]!
          bitmap.set(colours.slice(code * 4, code * 4 + 4), ((y - top + row) * width + x - left + column) * 4)
        }
      }
    }
    const texts = placed.flatMap(({ region, x, y }) => {
      const colours = clutOf(region.clut)[region.depth]
      const colourOf = (code: number) => colours.slice(code * 4, code * 4 + 4)
      return [...region.texts].map(([object, text]) => ({ x: x + object.x, y: y + object.y, text, colour: colourOf(object.foreground), background: colourOf(object.background) }))
    }).filter(({ colour, text }) => text.trim() !== "" && colour[3]! > 0)
    if (texts.length === 0 && !bitmap.some((value, at) => at % 4 === 3 && value > 0)) return empty
    return { ...empty, x: left, y: top, width, height, bitmap, texts }
  }
  return ({ data, time }: PesPayload): ReadonlyArray<DvbDisplaySet> => {
    const sets: Array<DvbDisplaySet> = []
    let pending = false
    if (data[0] !== DATA_IDENTIFIER) return sets
    for (let at = 2; at + 6 <= data.length && data[at] === SYNC;) {
      const [type, pageId, length] = [data[at + 1]!, u16(data, at + 2), u16(data, at + 4)]
      const body = data.subarray(at + 6, at + 6 + length)
      at += 6 + length
      if (pageId !== composition && pageId !== ancillary) continue
      if (type === PAGE_COMPOSITION && pageId === composition && body.length >= 2) {
        composePage(body)
        pending = true
      } else if (type === REGION_COMPOSITION) composeRegion(body)
      else if (type === CLUT_DEFINITION) defineClut(body)
      else if (type === OBJECT_DATA) drawObject(body)
      else if (type === DISPLAY_DEFINITION) defineDisplay(body)
      else if (type === END_OF_DISPLAY_SET && pending && page !== undefined) {
        sets.push(composed(page, time))
        pending = false
      }
    }
    if (pending && page !== undefined) sets.push(composed(page, time))
    return sets
  }
}

/** `shown` followed by `more`, each set ending where the next starts if its time-out has not ended it first, and the empty ones dropped once they have. */
export const followedBy = (shown: ReadonlyArray<DvbDisplaySet>, more: ReadonlyArray<DvbDisplaySet>): ReadonlyArray<DvbDisplaySet> => {
  const sets = [...shown]
  for (const set of more) {
    const last = sets.at(-1)
    if (last !== undefined && last.end > set.start) sets[sets.length - 1] = { ...last, end: set.start }
    if (set.width > 0) sets.push(set)
  }
  return sets.filter(({ end, start }) => end > start)
}

/** The display sets of the service on `pages` in `payloads`, in transmission order: `dvbSubtitleDecoderOf` over each, then `followedBy`. */
export const dvbDisplaySetsOf = (payloads: ReadonlyArray<PesPayload>, pages: DvbSubtitlePages): ReadonlyArray<DvbDisplaySet> => {
  const decode = dvbSubtitleDecoderOf(pages)
  return payloads.reduce<ReadonlyArray<DvbDisplaySet>>((shown, payload) => followedBy(shown, decode(payload)), [])
}

/** A bitmap to show from `start` to `end` seconds, its `width` by `height` RGBA pixels with their top left at `x`, `y` of the display. */
export interface DvbSubtitleBitmap {
  readonly start: number
  readonly end: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly rgba: Uint8Array
}

export interface DvbSubtitleService {
  readonly compositionPage: number
  readonly displayWidth: number
  readonly displayHeight: number
}

const MODE_CHANGE = 2
const FOUR_BIT = 2
const FOUR_BIT_CLUT = 0x40
const FOUR_BIT_STRING = 0x11
const OPAQUE_ENTRIES = 15
const END_OF_PES = 0xff
const LONGEST_TIME_OUT = 255

/** 7.2.5.2: the shortest 4-bit code for up to `left` pixels of `code`, and how many it covers. */
const runCodeOf = (code: number, left: number) => {
  if (left >= 25) {
    const run = Math.min(left, 280)
    return { run, value: (0b00001111 << 12) | ((run - 25) << 4) | code, bits: 20 }
  }
  if (left >= 9) return { run: left, value: (0b00001110 << 8) | ((left - 9) << 4) | code, bits: 16 }
  if (code === 0 && left >= 3) return { run: left, value: left - 2, bits: 8 }
  if (code === 0) return { run: left, value: 0b00001100 | (left - 1), bits: 8 }
  if (left >= 4) {
    const run = Math.min(left, 7)
    return { run, value: (0b000010 << 6) | ((run - 4) << 4) | code, bits: 12 }
  }
  return { run: 1, value: code, bits: 4 }
}

const fieldOf = (codes: Uint8Array, width: number, height: number, first: number) => {
  const bytes: Array<number> = []
  for (let line = first; line < height; line += 2) {
    const bits = bitWriterOf()
    for (let column = 0; column < width;) {
      const code = codes[line * width + column]!
      let run = 1
      while (column + run < width && codes[line * width + column + run] === code) run++
      column += run
      for (let left = run; left > 0;) {
        const coded = runCodeOf(code, left)
        bits.put(coded.value, coded.bits)
        left -= coded.run
      }
    }
    bits.put(0, 8)
    bytes.push(FOUR_BIT_STRING, ...bits.bytes(), END_OF_LINE)
  }
  return bytes
}

const paletteOf = (rgba: Uint8Array) => {
  const counts = new Map<number, number>()
  const view = new DataView(rgba.buffer, rgba.byteOffset, rgba.byteLength)
  for (let at = 0; at < rgba.length; at += 4) if (rgba[at + 3]! > 0) counts.set(view.getUint32(at), (counts.get(view.getUint32(at)) ?? 0) + 1)
  const colours = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!).slice(0, OPAQUE_ENTRIES)
  const channelsOf = (colour: number) => [colour >>> 24, (colour >> 16) & 0xff, (colour >> 8) & 0xff, colour & 0xff]
  const nearest = (colour: number) => {
    const [r, g, b, a] = channelsOf(colour)
    const distances = colours.map((other) => channelsOf(other).reduce((sum, channel, n) => sum + (channel - [r, g, b, a][n]!) ** 2, 0))
    return distances.indexOf(Math.min(...distances)) + 1
  }
  const codeOf = new Map(colours.map((colour, n) => [colour, n + 1]))
  const codes = new Uint8Array(rgba.length / 4)
  for (let at = 0; at < rgba.length; at += 4) {
    if (rgba[at + 3]! === 0) continue
    const colour = view.getUint32(at)
    if (!codeOf.has(colour)) codeOf.set(colour, nearest(colour))
    codes[at / 4] = codeOf.get(colour)!
  }
  return { codes, colours: colours.map(channelsOf) }
}

/** ITU-R BT.601 at limited range, as a full-range CLUT entry states it; T is transparency. */
const yCrCbTOf = ([r, g, b, a]: ReadonlyArray<number>) => [
  clamped(16 + 0.257 * r! + 0.504 * g! + 0.098 * b!),
  clamped(128 + 0.439 * r! - 0.368 * g! - 0.071 * b!),
  clamped(128 - 0.148 * r! - 0.291 * g! + 0.439 * b!),
  255 - a!
]

const segmentOf = (type: number, page: number, body: ReadonlyArray<number>) => [SYNC, type, page >> 8, page & 0xff, body.length >> 8, body.length & 0xff, ...body]

const u16Of = (value: number) => [value >> 8, value & 0xff]

/**
 * One DVB subtitle service on `compositionPage` showing `bitmaps` as EN 300 743 PES payloads from their `data_identifier`
 * on, each at its PTS: at each bitmap's start a display set at a mode change — a display definition segment when the
 * display is not 720 by 576, a page composition timing out a second or more after its end (at most 255), one 4-bit region
 * at the bitmap's place, its CLUT and one object coded as 4-bit pixel strings — and at its end, unless the next starts
 * there, an empty page that clears it. Fifteen colours or fewer are kept exactly; past that, every pixel takes the nearest
 * of the fifteen most frequent. An ancillary page is never written, so the subtitling_descriptor states the composition
 * page for both.
 */
export const dvbSubtitlePesOf = (bitmaps: ReadonlyArray<DvbSubtitleBitmap>, { compositionPage, displayHeight, displayWidth }: DvbSubtitleService): ReadonlyArray<PesPayload> => {
  const display = displayWidth === DEFAULT_DISPLAY.width && displayHeight === DEFAULT_DISPLAY.height ? [] : segmentOf(DISPLAY_DEFINITION, compositionPage, [0x07, ...u16Of(displayWidth - 1), ...u16Of(displayHeight - 1)])
  const pesOf = (time: number, segments: ReadonlyArray<number>) => ({ time, data: Uint8Array.from([DATA_IDENTIFIER, 0x00, ...display, ...segments, ...segmentOf(END_OF_DISPLAY_SET, compositionPage, []), END_OF_PES]) })
  return bitmaps.flatMap((bitmap, at) => {
    const version = (at * 2) & 0x0f
    const { codes, colours } = paletteOf(bitmap.rgba)
    const top = fieldOf(codes, bitmap.width, bitmap.height, 0)
    const bottom = fieldOf(codes, bitmap.width, bitmap.height, 1)
    const timeOut = Math.min(LONGEST_TIME_OUT, Math.ceil(bitmap.end - bitmap.start) + 1)
    const shown = pesOf(bitmap.start, [
      ...segmentOf(PAGE_COMPOSITION, compositionPage, [timeOut, (version << 4) | (MODE_CHANGE << 2) | 0x03, 0, 0xff, ...u16Of(bitmap.x), ...u16Of(bitmap.y)]),
      ...segmentOf(REGION_COMPOSITION, compositionPage, [0, (version << 4) | 0x07, ...u16Of(bitmap.width), ...u16Of(bitmap.height), (FOUR_BIT << 5) | (FOUR_BIT << 2) | 0x03, 0, 0, 0x03, 0, 0, 0, 0, 0xf0, 0]),
      ...segmentOf(CLUT_DEFINITION, compositionPage, [0, (version << 4) | 0x0f, ...[[0, 0, 0, 0], ...colours].flatMap((colour, entry) => [entry, FOUR_BIT_CLUT | 0x1f, ...(entry === 0 ? [0, 0, 0, 0xff] : yCrCbTOf(colour))])]),
      ...segmentOf(OBJECT_DATA, compositionPage, [0, 0, (version << 4) | 0x01, ...u16Of(top.length), ...u16Of(bottom.length), ...top, ...bottom, ...((top.length + bottom.length) % 2 === 1 ? [0] : [])])
    ])
    const cleared = pesOf(bitmap.end, segmentOf(PAGE_COMPOSITION, compositionPage, [0, (((version + 1) & 0x0f) << 4) | (NORMAL_CASE << 2) | 0x03]))
    return bitmaps[at + 1]?.start === bitmap.end ? [shown] : [shown, cleared]
  })
}

/** One DVB subtitle service of an input, as its subtitling_descriptor lists it: by its ISO 639 language (`eng`), or by its composition page. */
export type DvbSubtitleSelection = { readonly language: string } | { readonly compositionPage: number }

/**
 * How a rung draws DVB subtitles' character-coded objects, which carry codes rather than pixels: through `drawtext` in
 * `fontFile`, a TrueType or OpenType font on the host's disk, at `fontSize` pixels of the subtitle display, scaled with it.
 */
export interface DvbBurnIn {
  readonly fontFile: string
  readonly fontSize: number
}

/** @internal */
export const selectedServiceOf = (streams: ReadonlyArray<MpegTsPrivateStream>, selection: DvbSubtitleSelection) => {
  for (const stream of streams) {
    const listed = stream.subtitles?.find((service) => ("language" in selection ? service.language === selection.language : service.compositionPageId === selection.compositionPage))
    if (listed !== undefined) return { stream, listed }
  }
  return undefined
}

/** @internal */
export const serviceDecoderOf = (streams: ReadonlyArray<MpegTsPrivateStream>, selection: DvbSubtitleSelection) => {
  const selected = selectedServiceOf(streams, selection)
  return selected === undefined ? undefined : { pid: selected.stream.pid, decode: dvbSubtitleDecoderOf({ composition: selected.listed.compositionPageId, ancillary: selected.listed.ancillaryPageId }) }
}
