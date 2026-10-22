import { assert, describe, it } from "vitest"
import { addPrivatePesPayload, BufferTarget, MpegTsOutputFormat, Output, readPrivatePesPayloads } from "mediabunny"
import { subtitlingDescriptorOf } from "beeframe/ts"
import { bitsOf, charactersOf, clutOf, dataOf, displayOf, endOf, objectOf, pageOf, pesPacketsOf, regionOf, solidFieldOf } from "./fixtures/DvbSubtitles.ts"
import { type DvbDisplaySet, dvbDisplaySetsOf, dvbSubtitlePesOf } from "./DvbSubtitles.ts"

const PAGES = { composition: 1, ancillary: 2 }

/** EN 300 743 10's default CLUTs, written out again here as the test reads them. */
const DEFAULTS = new Map([
  ["0,0,0,0", "."],
  ["255,255,255,255", "W"],
  ["0,0,0,255", "K"],
  ["127,127,127,255", "G"],
  ["255,0,0,255", "R"],
  ["127,0,0,255", "r"],
  ["0,255,0,255", "N"],
  ["0,0,255,255", "B"],
  ["255,0,255,63", "m"]
])

const rowsOf = ({ bitmap, height, width }: DvbDisplaySet, palette = DEFAULTS) =>
  Array.from({ length: height }, (_, row) =>
    Array.from({ length: width }, (_, column) => {
      const at = (row * width + column) * 4
      const key = [...bitmap.subarray(at, at + 4)].join(",")
      return palette.get(key) ?? `(${key})`
    }).join(""))

/** One display set: a page with one region at `x`, `y` holding object 1 at its origin. */
const setOf = (time: number, region: { readonly width: number; readonly height: number; readonly depth: number; readonly clut: number; readonly fill: number | null }, field: { readonly top: ReadonlyArray<number>; readonly bottom: ReadonlyArray<number>; readonly nonModifying: boolean }, extra: ReadonlyArray<ReadonlyArray<number>>) => ({
  time,
  data: dataOf([
    pageOf(1, { timeOut: 60, state: 2, regions: [{ id: 7, x: 100, y: 50 }] }),
    regionOf(1, { id: 7, width: region.width, height: region.height, depth: region.depth, clut: region.clut, fill: region.fill, objects: [{ id: 1, x: 0, y: 0 }] }),
    ...extra,
    objectOf(1, 1, { top: field.top, bottom: field.bottom, nonModifying: field.nonModifying }),
    endOf(1)
  ])
})

const PLAIN = { clut: 0, fill: null }

const END_2 = [[0, 2], [0, 1], [0, 1], [0, 2]] as const
const END_4 = [[0, 4], [0, 1], [0, 3]] as const
const END_8 = [[0, 8], [0, 1], [0, 7]] as const

describe("dvbDisplaySetsOf", () => {
  it("decodes a 2-bit/pixel string's single codes, runs of 3–10, 12–27 and 29–284, one and two pixels of colour 0, through the default 2-bit CLUT, at the region's address on a 720x576 display", () => {
    const line = [0x10, ...bitsOf([[1, 2], [2, 2], [3, 2], [0, 2], [1, 1], [1, 3], [1, 2], [0, 2], [0, 1], [1, 1], [0, 2], [0, 1], [0, 1], [1, 2], [0, 2], [0, 1], [0, 1], [2, 2], [3, 4], [2, 2], [0, 2], [0, 1], [0, 1], [3, 2], [1, 8], [3, 2], ...END_2]), 0xf0]
    const [set, ...rest] = dvbDisplaySetsOf([setOf(10, { ...PLAIN, width: 55, height: 2, depth: 1 }, { top: line, bottom: [], nonModifying: false }, [])], PAGES)
    assert.deepStrictEqual(rest, [])
    assert.deepStrictEqual([set!.start, set!.end, set!.x, set!.y, set!.width, set!.height, set!.displayWidth, set!.displayHeight], [10, 70, 100, 50, 55, 2, 720, 576])
    const row = `WKGWWWW...${"K".repeat(15)}${"G".repeat(30)}`
    assert.deepStrictEqual(rowsOf(set!), [row, row], "the bottom field repeats the top when it has no data")
  })

  it("decodes a 4-bit/pixel string's codes and runs through the default 4-bit CLUT", () => {
    const line = [0x11, ...bitsOf([[4, 4], [0, 4], [0, 1], [1, 3], [0, 4], [1, 1], [0, 1], [2, 2], [1, 4], [0, 4], [1, 1], [1, 1], [0, 2], [0, 4], [1, 1], [1, 1], [1, 2], [0, 4], [1, 1], [1, 1], [2, 2], [0, 4], [9, 4], [0, 4], [1, 1], [1, 1], [3, 2], [0, 8], [2, 4], ...END_4]), 0xf0]
    const [set] = dvbDisplaySetsOf([setOf(0, { ...PLAIN, width: 47, height: 1, depth: 2 }, { top: line, bottom: [], nonModifying: false }, [])], PAGES)
    assert.deepStrictEqual(rowsOf(set!), [`B...RRRRRR...${"r".repeat(9)}${"N".repeat(25)}`])
  })

  it("decodes an 8-bit/pixel string's codes and runs through the default 8-bit CLUT", () => {
    const line = [0x12, ...bitsOf([[5, 8], [0, 8], [0, 1], [3, 7], [0, 8], [1, 1], [4, 7], [0x80, 8], ...END_8]), 0xf0]
    const [set] = dvbDisplaySetsOf([setOf(0, { ...PLAIN, width: 8, height: 1, depth: 3 }, { top: line, bottom: [], nonModifying: false }, [])], PAGES)
    assert.deepStrictEqual(rowsOf(set!), ["m...GGGG"])
  })

  it("puts the top field's lines on even rows and the bottom field's on odd ones", () => {
    const lineOf = (code: number) => [0x10, ...bitsOf([[code, 2], [code, 2], [code, 2], ...END_2]), 0xf0]
    const [set] = dvbDisplaySetsOf([setOf(0, { ...PLAIN, width: 3, height: 4, depth: 1 }, { top: [...lineOf(1), ...lineOf(2)], bottom: [...lineOf(3), ...lineOf(3)], nonModifying: false }, [])], PAGES)
    assert.deepStrictEqual(rowsOf(set!), ["WWW", "GGG", "KKK", "GGG"])
  })

  it("fills a region with its fill code and leaves it under an object's non-modifying colour", () => {
    const line = [0x10, ...bitsOf([[1, 2], [1, 2], [3, 2], ...END_2]), 0xf0]
    const [set] = dvbDisplaySetsOf([setOf(0, { ...PLAIN, width: 4, height: 1, depth: 1, fill: 2 }, { top: line, bottom: [], nonModifying: true }, [])], PAGES)
    assert.deepStrictEqual(rowsOf(set!), ["KKGK"])
  })

  it("takes a CLUT definition's full-range and reduced entries as BT.601 YCrCb and transparency, a Y of 0 as transparent, each only in the CLUTs its flags name", () => {
    const clut = clutOf(2, 3, [
      { entry: 1, depths: 0x40, full: true, y: 81, cr: 240, cb: 90, t: 0 },
      { entry: 2, depths: 0x40, full: false, y: 180, cr: 128, cb: 128, t: 128 },
      { entry: 3, depths: 0x40, full: true, y: 0, cr: 128, cb: 128, t: 0 },
      { entry: 4, depths: 0x20, full: true, y: 235, cr: 128, cb: 128, t: 0 }
    ])
    const line = [0x11, ...bitsOf([[1, 4], [2, 4], [3, 4], [4, 4], ...END_4]), 0xf0]
    const [set] = dvbDisplaySetsOf([setOf(0, { ...PLAIN, width: 4, height: 1, depth: 2, clut: 3 }, { top: line, bottom: [], nonModifying: false }, [clut])], PAGES)
    assert.deepStrictEqual(rowsOf(set!, new Map([...DEFAULTS, ["254,0,0,255", "1"], ["191,191,191,127", "2"]])), ["12.B"], "the CLUT came on the ancillary page")
  })

  it("ends a set at its page time-out, or at the next set's PTS when that comes first", () => {
    const shown = (time: number, timeOut: number, code: number) => ({
      time,
      data: dataOf([
        pageOf(1, { timeOut, state: 1, regions: [{ id: 1, x: 0, y: 0 }] }),
        regionOf(1, { id: 1, width: 2, height: 1, depth: 1, clut: 0, fill: code, objects: [] }),
        endOf(1)
      ])
    })
    const sets = dvbDisplaySetsOf([shown(10, 3, 1), shown(20, 30, 2), shown(25, 30, 3)], PAGES)
    assert.deepStrictEqual(sets.map(({ end, start }) => [start, end]), [[10, 13], [20, 25], [25, 55]])
    assert.deepStrictEqual(sets.map((set) => rowsOf(set)[0]), ["WW", "KK", "GG"])
  })

  it("clears at an empty page and at a page whose regions show nothing", () => {
    const shown = { time: 10, data: dataOf([pageOf(1, { timeOut: 60, state: 2, regions: [{ id: 1, x: 0, y: 0 }] }), regionOf(1, { id: 1, width: 2, height: 1, depth: 1, clut: 0, fill: 1, objects: [] }), endOf(1)]) }
    const empty = { time: 12, data: dataOf([pageOf(1, { timeOut: 60, state: 0, regions: [] }), endOf(1)]) }
    const transparent = { time: 12, data: dataOf([pageOf(1, { timeOut: 60, state: 0, regions: [{ id: 1, x: 0, y: 0 }] }), regionOf(1, { id: 1, width: 2, height: 1, depth: 1, clut: 0, fill: 0, objects: [] }), endOf(1)]) }
    assert.deepStrictEqual(dvbDisplaySetsOf([shown, empty], PAGES).map(({ end, start }) => [start, end]), [[10, 12]])
    assert.deepStrictEqual(dvbDisplaySetsOf([shown, transparent], PAGES).map(({ end, start }) => [start, end]), [[10, 12]])
  })

  it("keeps a page's regions across a normal-case update and drops them at an acquisition point", () => {
    const first = { time: 1, data: dataOf([pageOf(1, { timeOut: 60, state: 2, regions: [{ id: 1, x: 0, y: 0 }] }), regionOf(1, { id: 1, width: 2, height: 1, depth: 1, clut: 0, fill: 1, objects: [] }), endOf(1)]) }
    const again = (time: number, state: number) => ({ time, data: dataOf([pageOf(1, { timeOut: 60, state, regions: [{ id: 1, x: 4, y: 0 }] }), endOf(1)]) })
    assert.deepStrictEqual(dvbDisplaySetsOf([first, again(2, 0)], PAGES).map(({ start, x }) => [start, x]), [[1, 0], [2, 4]])
    assert.deepStrictEqual(dvbDisplaySetsOf([first, again(2, 1)], PAGES).map(({ end, start }) => [start, end]), [[1, 2]])
  })

  it("states a display definition's size, and ignores the segments of another page", () => {
    const other = regionOf(9, { id: 1, width: 2, height: 1, depth: 1, clut: 0, fill: 3, objects: [] })
    const [set] = dvbDisplaySetsOf([{ time: 0, data: dataOf([displayOf(1, 1920, 1080), pageOf(1, { timeOut: 60, state: 2, regions: [{ id: 1, x: 0, y: 0 }] }), regionOf(1, { id: 1, width: 2, height: 1, depth: 1, clut: 0, fill: 1, objects: [] }), other, endOf(1)]) }], PAGES)
    assert.deepStrictEqual([set!.displayWidth, set!.displayHeight, ...rowsOf(set!)], [1920, 1080, "WW"])
  })

  /** Codes the 2-bit and 4-bit sets of most fonts lack in Latin-1, so a reader taking bytes for characters would lose them. */
  const TEXT = "Hi → ½ Ä"
  const textSetOf = (time: number, state: number, region: { readonly fill: number | null; readonly foreground: number }, segments: ReadonlyArray<ReadonlyArray<number>>) => ({
    time,
    data: dataOf([
      pageOf(1, { timeOut: 60, state, regions: [{ id: 7, x: 100, y: 50 }] }),
      regionOf(1, { id: 7, width: 200, height: 40, depth: 2, clut: 3, fill: region.fill, objects: [{ id: 4, x: 8, y: 6, codes: { foreground: region.foreground, background: 2 } }] }),
      ...segments,
      endOf(1)
    ])
  })
  const YELLOW_ON_BLUE = clutOf(1, 3, [{ entry: 2, depths: 0x40, full: true, y: 41, cr: 110, cb: 240, t: 0 }, { entry: 5, depths: 0x40, full: true, y: 210, cr: 146, cb: 16, t: 0 }])

  it("shows a character-coded object as its text at its place in the region, in its placement's foreground and background through the region's CLUT", () => {
    const [set, ...rest] = dvbDisplaySetsOf([textSetOf(3, 2, { fill: 0, foreground: 5 }, [YELLOW_ON_BLUE, charactersOf(1, 4, TEXT)])], PAGES)
    assert.deepStrictEqual(rest, [])
    assert.deepStrictEqual(set!.texts, [{ x: 108, y: 56, text: TEXT, colour: [255, 255, 0, 255], background: [0, 0, 255, 255] }])
    assert.deepStrictEqual([set!.start, set!.x, set!.y, set!.width, set!.height], [3, 100, 50, 200, 40], "shown, though its region's pixels are all transparent")
  })

  it("keeps an object's text across a normal-case update that places it again, and drops it once its region is filled", () => {
    const sets = dvbDisplaySetsOf([
      textSetOf(1, 2, { fill: null, foreground: 5 }, [YELLOW_ON_BLUE, charactersOf(1, 4, TEXT)]),
      textSetOf(2, 0, { fill: null, foreground: 5 }, []),
      textSetOf(3, 0, { fill: 0, foreground: 5 }, [])
    ], PAGES)
    assert.deepStrictEqual(sets.map(({ end, start, texts }) => [start, end, texts.map(({ text }) => text)]), [[1, 2, [TEXT]], [2, 3, [TEXT]]], "the filled region is empty, and clears")
  })

  it("shows nothing for a text in a transparent foreground, nor for one of spaces alone", () => {
    for (const [what, foreground, text] of [["transparent", 0, TEXT], ["spaces", 5, "   "]] as const) {
      assert.deepStrictEqual(dvbDisplaySetsOf([textSetOf(1, 2, { fill: 0, foreground }, [YELLOW_ON_BLUE, charactersOf(1, 4, text)])], PAGES), [], what)
    }
  })

  it("decodes a PES the fork reads back out of TS packets, on its PTS", () => {
    const data = setOf(0, { ...PLAIN, width: 20, height: 4, depth: 1 }, { top: solidFieldOf(20, 2, 1), bottom: [], nonModifying: false }, []).data
    const payloads = readPrivatePesPayloads(Buffer.concat(pesPacketsOf(0x151, 0, 7.5, data)), 0x151).map(({ data, time }) => ({ data, time: time! }))
    const [set] = dvbDisplaySetsOf(payloads, PAGES)
    assert.deepStrictEqual([set!.start, ...rowsOf(set!)], [7.5, ...Array.from({ length: 4 }, () => "W".repeat(20))])
  })

  it("gets no PES from the fork that the end of what has arrived cuts short, which a live window's last one always is", () => {
    const data = setOf(0, { ...PLAIN, width: 180, height: 96, depth: 1 }, { top: solidFieldOf(180, 48, 1), bottom: [], nonModifying: false }, []).data
    const packets = pesPacketsOf(0x151, 0, 1, data)
    assert.isAbove(packets.length, 1)
    assert.lengthOf(readPrivatePesPayloads(Buffer.concat(packets), 0x151), 1)
    assert.lengthOf(readPrivatePesPayloads(Buffer.concat(packets.slice(0, -1)), 0x151), 0)
  })
})

const COLOURS = [[0, 0, 0, 0], [255, 255, 255, 255], [200, 30, 40, 255], [20, 220, 60, 128], [10, 10, 10, 255]]

/** A `width` by `height` bitmap whose pixel at column `x`, row `y` is `colourAt(x, y)`. */
const bitmapOf = (width: number, height: number, colourAt: (x: number, y: number) => ReadonlyArray<number>) =>
  Uint8Array.from(Array.from({ length: width * height }, (_, at) => colourAt(at % width, Math.floor(at / width))).flat())

/** Runs of every length the 4-bit string codes differently: 1 to 3, 4 to 8, 9 to 24, 25 and more. */
const patterned = (x: number, y: number) => {
  if (y === 0) return COLOURS[x % COLOURS.length]!
  if (y < 4) return COLOURS[Math.floor(x / (y * 3)) % COLOURS.length]!
  return x < y ? COLOURS[0]! : COLOURS[y % 4 + 1]!
}

const near = (decoded: Uint8Array, expected: Uint8Array) => decoded.every((value, at) => Math.abs(value - expected[at]!) <= 2)

describe("dvbSubtitlePesOf", () => {
  const service = { compositionPage: 1, displayWidth: 720, displayHeight: 576 }

  it("writes bitmaps that dvbDisplaySetsOf reads back at their place, size and times, their colours exact to a CLUT's rounding", () => {
    const bitmaps = [
      { start: 1, end: 3.5, x: 100, y: 450, width: 300, height: 11, rgba: bitmapOf(300, 11, patterned) },
      { start: 3.5, end: 4, x: 8, y: 9, width: 3, height: 1, rgba: bitmapOf(3, 1, (x) => COLOURS[x + 1]!) },
      { start: 6, end: 7, x: 0, y: 0, width: 2, height: 2, rgba: bitmapOf(2, 2, () => COLOURS[1]!) }
    ]
    const sets = dvbDisplaySetsOf(dvbSubtitlePesOf(bitmaps, service), { composition: 1, ancillary: 1 })
    assert.deepStrictEqual(sets.map(({ end, height, start, width, x, y }) => ({ start, end, x, y, width, height })), bitmaps.map(({ end, height, start, width, x, y }) => ({ start, end, x, y, width, height })))
    sets.forEach((set, at) => assert.isTrue(near(set.bitmap, bitmaps[at]!.rgba)))
  })

  it("reads back through the fork's MPEG-TS muxer on a private stream its subtitling_descriptor lists", async () => {
    const bitmaps = [{ start: 1, end: 2, x: 10, y: 500, width: 40, height: 6, rgba: bitmapOf(40, 6, patterned) }]
    const target = new BufferTarget()
    const descriptors = [subtitlingDescriptorOf([{ language: "eng", type: 0x10, compositionPageId: 1, ancillaryPageId: 1 }])]
    const output = new Output({ format: new MpegTsOutputFormat({ privateStreams: [{ pid: 0x1f2, streamType: 0x06, descriptors }] }), target })
    await output.start()
    for (const pes of dvbSubtitlePesOf(bitmaps, service)) addPrivatePesPayload(output, { pid: 0x1f2, ...pes })
    await output.finalize()
    const payloads = readPrivatePesPayloads(new Uint8Array(target.buffer!), 0x1f2).map(({ data, time }) => ({ data, time: time! }))
    const [set] = dvbDisplaySetsOf(payloads, { composition: 1, ancillary: 1 })
    assert.deepInclude(set, { start: 1, end: 2, x: 10, y: 500, width: 40, height: 6 })
    assert.isTrue(near(set!.bitmap, bitmaps[0]!.rgba))
  })

  it("states a display other than 720 by 576", () => {
    const bitmaps = [{ start: 0, end: 1, x: 1500, y: 900, width: 4, height: 2, rgba: bitmapOf(4, 2, () => COLOURS[2]!) }]
    const [set] = dvbDisplaySetsOf(dvbSubtitlePesOf(bitmaps, { ...service, displayWidth: 1920, displayHeight: 1080 }), { composition: 1, ancillary: 1 })
    assert.deepInclude(set, { displayWidth: 1920, displayHeight: 1080, x: 1500, y: 900, width: 4, height: 2 })
  })

  it("gives a bitmap of more than fifteen colours the nearest of its fifteen most frequent", () => {
    const grey = (level: number) => [level * 10, level * 10, level * 10, 255]
    const rgba = bitmapOf(31, 1, (x) => (x === 30 ? [143, 143, 143, 255] : grey(x >> 1)))
    const [set] = dvbDisplaySetsOf(dvbSubtitlePesOf([{ start: 0, end: 1, x: 0, y: 0, width: 31, height: 1, rgba }], service), { composition: 1, ancillary: 1 })
    assert.isTrue(near(set!.bitmap.subarray(0, 120), rgba.subarray(0, 120)))
    assert.isTrue(near(set!.bitmap.subarray(120), Uint8Array.from(grey(14))))
  })
})
