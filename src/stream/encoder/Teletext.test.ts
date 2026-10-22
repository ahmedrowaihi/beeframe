import { assert, describe, it } from "vitest"
import { addPrivatePesPayload, BufferTarget, MpegTsOutputFormat, Output, readPrivatePesPayloads } from "mediabunny"
import { teletextDescriptorOf } from "beeframe/ts"
import { dataOf, headerOf, pesPacketsOf, rowOf } from "./fixtures/Teletext.ts"
import { teletextCuesOf, teletextPesOf } from "./Teletext.ts"

const SUBTITLE = { erase: true, subtitle: true, national: 0 }
const GERMAN = 4

/** Page 888 as sent: magazine 0, page byte 0x88. */
const subtitleAt = (time: number, rows: ReadonlyArray<string>) => ({ time, data: dataOf([headerOf(0, 0x88, SUBTITLE), ...rows.map((text, at) => rowOf(0, 22 + at - rows.length + 1, text))]) })

const erasedAt = (time: number) => ({ time, data: dataOf([headerOf(0, 0x88, SUBTITLE)]) })

describe("teletextCuesOf", () => {
  it("shows a two-row boxed subtitle from its header's PTS to the erase, with only the text inside its boxes", () => {
    const cues = teletextCuesOf([subtitleAt(10, ["hidden \x0b\x0bHello there\x0a\x0a hidden", "  \x0b\x0bGeneral Kenobi\x0a\x0a"]), erasedAt(12.5)], 888, 100)
    assert.deepStrictEqual(cues, [{ start: 10, end: 12.5, lines: ["Hello there", "General Kenobi"] }])
  })

  it("reads page 888 from magazine 0 with page byte 0x88, and not page 188 from magazine 1", () => {
    const other = { time: 10, data: dataOf([headerOf(1, 0x88, SUBTITLE), rowOf(1, 22, "\x0bWrong page\x0a")]) }
    assert.deepStrictEqual(teletextCuesOf([subtitleAt(10, ["\x0bRight page\x0a"]), erasedAt(11)], 888, 100), [{ start: 10, end: 11, lines: ["Right page"] }])
    assert.deepStrictEqual(teletextCuesOf([other, erasedAt(11)], 888, 100), [])
    assert.deepStrictEqual(teletextCuesOf([other, erasedAt(11)], 188, 100), [{ start: 10, end: 100, lines: ["Wrong page"] }])
  })

  it("ends a page at the next header that erases it, and runs one still shown to the end", () => {
    const cues = teletextCuesOf([subtitleAt(1, ["\x0bOne\x0a"]), subtitleAt(2, ["\x0bTwo\x0a"]), erasedAt(3), subtitleAt(4, ["\x0bThree\x0a"])], 888, 9)
    assert.deepStrictEqual(cues, [{ start: 1, end: 2, lines: ["One"] }, { start: 2, end: 3, lines: ["Two"] }, { start: 4, end: 9, lines: ["Three"] }])
  })

  it("extends a page sent again unchanged rather than starting another", () => {
    assert.deepStrictEqual(teletextCuesOf([subtitleAt(1, ["\x0bSame\x0a"]), subtitleAt(2, ["\x0bSame\x0a"]), erasedAt(3)], 888, 9), [{ start: 1, end: 3, lines: ["Same"] }])
  })

  it("maps the G0 national option sub-set the header's C12 to C14 name", () => {
    const english = teletextCuesOf([subtitleAt(1, ["\x0b#5 @ noon\x0a"]), erasedAt(2)], 888, 9)
    assert.deepStrictEqual(english[0]!.lines, ["£5 @ noon"])
    const german = { time: 1, data: dataOf([headerOf(0, 0x88, { ...SUBTITLE, national: GERMAN }), rowOf(0, 22, "\x0bGr}~e aus K|ln\x0a")]) }
    assert.deepStrictEqual(teletextCuesOf([german, erasedAt(2)], 888, 9)[0]!.lines, ["Grüße aus Köln"])
  })

  it("corrects a single bit error in a Hamming 8/4 byte and drops a packet with two", () => {
    const flipped = (bits: number) => {
      const header = headerOf(0, 0x88, SUBTITLE)
      header[6] = header[6]! ^ bits
      return { time: 1, data: dataOf([header, rowOf(0, 22, "\x0bText\x0a")]) }
    }
    assert.deepStrictEqual(teletextCuesOf([flipped(0x10), erasedAt(2)], 888, 9), [{ start: 1, end: 2, lines: ["Text"] }])
    assert.deepStrictEqual(teletextCuesOf([flipped(0x11), erasedAt(2)], 888, 9), [])
  })

  it("shows a text byte that fails odd parity as a space", () => {
    const row = rowOf(0, 22, "\x0bAXB\x0a")
    row[6 + 2] = row[6 + 2]! ^ 0x01
    assert.deepStrictEqual(teletextCuesOf([{ time: 1, data: dataOf([headerOf(0, 0x88, SUBTITLE), row]) }, erasedAt(2)], 888, 9)[0]!.lines, ["A B"])
  })

  it("decodes a PES the fork reads back out of TS packets, on its PTS", () => {
    const ts = Buffer.concat(pesPacketsOf(0x150, 0, 7.5, [headerOf(0, 0x88, SUBTITLE), rowOf(0, 22, "\x0bOn air\x0a")]))
    const payloads = readPrivatePesPayloads(ts, 0x150).map(({ data, time }) => ({ data, time: time! }))
    assert.deepStrictEqual(teletextCuesOf(payloads, 888, 9), [{ start: 7.5, end: 9, lines: ["On air"] }])
  })
})

describe("teletextPesOf", () => {
  it("writes cues that teletextCuesOf reads back with the same lines and times", () => {
    const cues = [{ start: 1, end: 2.5, lines: ["Hello there", "General Kenobi"] }, { start: 2.5, end: 4, lines: ["Back to back"] }, { start: 6, end: 7, lines: ["One", "Two", "Three"] }]
    assert.deepStrictEqual(teletextCuesOf(teletextPesOf(cues, 888, "eng"), 888, 100), cues)
  })

  it("writes on the page it is given and no other", () => {
    const payloads = teletextPesOf([{ start: 1, end: 2, lines: ["Page 801"] }], 801, "eng")
    assert.deepStrictEqual(teletextCuesOf(payloads, 888, 100), [])
    assert.deepStrictEqual(teletextCuesOf(payloads, 801, 100), [{ start: 1, end: 2, lines: ["Page 801"] }])
  })

  it("writes a language's national characters in its sub-set", () => {
    const cues = [{ start: 1, end: 2, lines: ["Grüße aus Köln"] }]
    assert.deepStrictEqual(teletextCuesOf(teletextPesOf(cues, 888, "deu"), 888, 100), cues)
    assert.deepStrictEqual(teletextCuesOf(teletextPesOf([{ start: 1, end: 2, lines: ["£5"] }], 888, "eng"), 888, 100)[0]!.lines, ["£5"])
  })

  it("reads back through the fork's MPEG-TS muxer on a private stream its teletext_descriptor lists", async () => {
    const cues = [{ start: 1, end: 2, lines: ["Muxed"] }]
    const target = new BufferTarget()
    const descriptors = [teletextDescriptorOf([{ language: "eng", type: 2, page: 888 }])]
    const output = new Output({ format: new MpegTsOutputFormat({ privateStreams: [{ pid: 0x1f1, streamType: 0x06, descriptors }] }), target })
    await output.start()
    for (const pes of teletextPesOf(cues, 888, "eng")) addPrivatePesPayload(output, { pid: 0x1f1, ...pes })
    await output.finalize()
    const payloads = readPrivatePesPayloads(new Uint8Array(target.buffer!), 0x1f1).map(({ data, time }) => ({ data, time: time! }))
    assert.deepStrictEqual(teletextCuesOf(payloads, 888, 100), cues)
  })

  it("stuffs each PES to whole TS packets under a 0x24 header", () => {
    for (const { data } of teletextPesOf([{ start: 1, end: 2, lines: ["Stuffed"] }], 888, "eng")) assert.strictEqual((9 + 0x24 + data.length) % 184, 0)
  })
})
