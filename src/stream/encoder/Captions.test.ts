import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { BufferSource, FilePathSource } from "mediabunny"
import { type Caption, ebuTtDOf, extractTimedText, parseEbuStl, parseSami, parseScc, parseSrt, parseTtml, parseWebvtt, samiOf, SCC_FRAME_RATE, sccOf, smpteTtOf, srtOf, textOf, ttmlOf, webvttOf } from "./Captions.ts"

const WEBVTT = `WEBVTT

NOTE a comment the cues never see

1
00:00:01.000 --> 00:00:03.250
<v Narrator>Plain, then <b>bold</b> and <i>italic <u>under</u></i></v>

00:00:03.251 --> 00:00:07.009 line:10%,start position:20%,line-left size:60% align:left
<c.yellow>Yellow</c> at the top left

00:01:02.003 --> 01:00:00.999 line:50%,center position:50%,center size:80%
Two lines
in the middle

01:00:01.000 --> 01:00:02.000 vertical:rl line:90%,end position:100%,line-right size:40% align:right
縦書き
`

const timesOf = (captions: ReadonlyArray<Caption>) => captions.map(({ end, start }) => [start, end])

const look = (captions: ReadonlyArray<Caption>) => captions.map(({ align, placement, spans, vertical }) => ({ align, placement, spans, vertical }))

describe("parseWebvtt", () => {
  it("reads timing to the millisecond, inline styles, the voice and placement", () => {
    const captions = parseWebvtt(WEBVTT)
    assert.deepStrictEqual(timesOf(captions), [[1000, 3250], [3251, 7009], [62_003, 3_600_999], [3_601_000, 3_602_000]])
    assert.strictEqual(captions[0]!.voice, "Narrator")
    assert.deepStrictEqual(captions[0]!.spans.map(({ bold, italic, text, underline }) => [text, bold, italic, underline]), [
      ["Plain, then ", false, false, false],
      ["bold", true, false, false],
      [" and ", false, false, false],
      ["italic ", false, true, false],
      ["under", false, true, true]
    ])
    assert.strictEqual(captions[1]!.spans[0]!.color, "yellow")
    assert.deepStrictEqual(captions[1]!.placement, { line: 10, lineAlign: "start", position: 20, positionAlign: "line-left", size: 60 })
    assert.strictEqual(textOf(captions[2]!), "Two lines\nin the middle")
    assert.strictEqual(captions[3]!.vertical, "rl")
  })
})

describe("round trips", () => {
  const captions = parseWebvtt(WEBVTT)

  it("WebVTT to WebVTT keeps every cue as it was", () => {
    assert.deepStrictEqual(parseWebvtt(webvttOf(captions)), captions)
  })

  /** TTML carries everything a WebVTT cue does but the voice, so the cues come back the same box, style and time. */
  it("WebVTT through TTML keeps timing, placement and styles exactly", () => {
    const back = parseTtml(ttmlOf(captions, "en"))
    assert.deepStrictEqual(timesOf(back), timesOf(captions))
    assert.deepStrictEqual(look(back), look(captions))
    assert.deepStrictEqual(back.map(({ voice }) => voice), [null, null, null, null])
  })

  it("WebVTT through SRT keeps timing and styles, and placement as the nearest of nine positions", () => {
    const srt = srtOf(captions)
    assert.include(srt, "1\n00:00:01,000 --> 00:00:03,250\nPlain, then <b>bold</b> and <i>italic </i><i><u>under</u></i>")
    assert.include(srt, `{\\an7}<font color="yellow">Yellow</font> at the top left`)
    assert.include(srt, "{\\an5}Two lines\nin the middle")
    assert.include(srt, "{\\an3}縦書き")
    const back = parseSrt(srt)
    assert.deepStrictEqual(timesOf(back), timesOf(captions))
    assert.deepStrictEqual(back.map(({ spans }) => spans), captions.map(({ spans }) => spans))
    assert.deepStrictEqual(srtOf(back), srt, "SRT through the model comes back byte for byte")
  })

  it("SRT through TTML and WebVTT comes back byte for byte", () => {
    const srt = srtOf(captions)
    assert.strictEqual(srtOf(parseTtml(ttmlOf(parseSrt(srt), "en"))), srt)
    assert.strictEqual(srtOf(parseWebvtt(webvttOf(parseSrt(srt)))), srt)
  })

  it("writes an IMSC1 Text Profile document with its language and a region per placement", () => {
    const ttml = ttmlOf(captions, "ja")
    assert.include(ttml, `ttp:profile="http://www.w3.org/ns/ttml/profile/imsc1/text"`)
    assert.include(ttml, `ttp:contentProfiles="http://www.w3.org/ns/ttml/profile/imsc1/text"`)
    assert.include(ttml, `xml:lang="ja"`)
    assert.include(ttml, `<region xml:id="r0" tts:origin="10% 10%" tts:extent="80% 80%" tts:displayAlign="after" tts:overflow="visible"/>`)
    assert.include(ttml, `<region xml:id="r1" tts:origin="20% 10%" tts:extent="60% 90%" tts:displayAlign="before" tts:overflow="visible"/>`)
    assert.include(ttml, `<region xml:id="r3" tts:origin="60% 0%" tts:extent="40% 90%" tts:displayAlign="after" tts:writingMode="tbrl" tts:overflow="visible"/>`)
    assert.include(ttml, `<div region="r0">`)
    assert.include(ttml, `<p begin="00:00:01.000" end="00:00:03.250">Plain, then <span tts:fontWeight="bold">bold</span>`)
    assert.include(ttml, "Two lines<br/>in the middle")
  })
})

describe("extractTimedText", () => {
  it("reads photon's plugfest IMSC timed text track file as a caption a paragraph, at its frame, tick, offset, clock and SMPTE times", async () => {
    const captions = await extractTimedText(new BufferSource(readFileSync(join(process.env.REPOSITORY_ROOT!, "assets", "imsc-timed-text.mxf"))))
    const starts = captions.map(({ start }) => start)
    assert.lengthOf(captions, 36)
    assert.deepStrictEqual(starts, starts.toSorted((a, b) => a - b), "in time order, paragraphs shown together sharing a start")
    assert.deepStrictEqual(timesOf(captions.slice(0, 2)), [[9009, 11011], [12012, 14014]], "frames at 24000/1001")
    assert.strictEqual(textOf(captions[0]!), "10% in from each side")
    assert.strictEqual(textOf(captions[1]!), "Upper left quadrant\nDark gray region color")
    assert.deepStrictEqual(timesOf(captions.slice(-5)), [[243243, 245245], [246246, 248248], [249249, 251251], [252250, 254250], [255255, 257257]], "frames, seconds, clock time, SMPTE frames and ticks")
  })

  it("reads an IMF composition's subtitle sequence on the CPL's timeline, its cut's captions shifted and clipped to it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "imf-subtitles-"))
    try {
      copyFileSync(join(process.env.REPOSITORY_ROOT!, "assets", "imsc-timed-text.mxf"), join(dir, "timed-text.mxf"))
      const [file, cpl] = ["5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f01", "5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f02"]
      writeFileSync(join(dir, "CPL.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<CompositionPlaylist xmlns="http://www.smpte-ra.org/schemas/2067-3/2016" xmlns:cc="http://www.smpte-ra.org/schemas/2067-2/2016"><Id>urn:uuid:${cpl}</Id><ContentTitleText>cut</ContentTitleText><EditRate>24000 1001</EditRate>
<SegmentList><Segment><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f03</Id><SequenceList><cc:SubtitlesSequence><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f04</Id><TrackId>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f05</TrackId>
<ResourceList><Resource><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f06</Id><EditRate>24000 1001</EditRate><IntrinsicDuration>6240</IntrinsicDuration><EntryPoint>288</EntryPoint><SourceDuration>168</SourceDuration><TrackFileId>urn:uuid:${file}</TrackFileId></Resource></ResourceList></cc:SubtitlesSequence></SequenceList></Segment></SegmentList></CompositionPlaylist>`)
      const asset = (id: string, path: string) => `<Asset><Id>urn:uuid:${id}</Id><ChunkList><Chunk><Path>${path}</Path></Chunk></ChunkList></Asset>`
      writeFileSync(join(dir, "ASSETMAP.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<AssetMap xmlns="http://www.smpte-ra.org/schemas/429-9/2007/AM"><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f07</Id><AssetList>${asset(file, "timed-text.mxf")}${asset(cpl, "CPL.xml")}</AssetList></AssetMap>`)
      const captions = await extractTimedText(new FilePathSource(join(dir, "CPL.xml")))
      assert.deepStrictEqual(timesOf(captions), [[0, 2002], [3003, 5005], [6006, 7007]], "12.012 s to 19.019 s of the track file, the third cue cut at 19.019")
      assert.deepStrictEqual(captions.map(textOf), ["Upper left quadrant\nDark gray region color", "Region is 1 line, text is 3 lines\nThis line should not be visible\nThis line should also not be visible", "Text wrapping\nThis 2nd line should wrap around to a 3rd line"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads every cut and repeat of an IMF subtitle sequence, each shifted and clipped to its own", async () => {
    const dir = mkdtempSync(join(tmpdir(), "imf-subtitles-"))
    try {
      copyFileSync(join(process.env.REPOSITORY_ROOT!, "assets", "imsc-timed-text.mxf"), join(dir, "timed-text.mxf"))
      const [file, cpl] = ["5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f01", "5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f02"]
      writeFileSync(join(dir, "CPL.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<CompositionPlaylist xmlns="http://www.smpte-ra.org/schemas/2067-3/2016" xmlns:cc="http://www.smpte-ra.org/schemas/2067-2/2016"><Id>urn:uuid:${cpl}</Id><ContentTitleText>cut</ContentTitleText><EditRate>24000 1001</EditRate>
<SegmentList><Segment><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f03</Id><SequenceList><cc:SubtitlesSequence><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f04</Id><TrackId>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f05</TrackId>
<ResourceList><Resource><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f06</Id><EditRate>24000 1001</EditRate><IntrinsicDuration>6240</IntrinsicDuration><EntryPoint>288</EntryPoint><SourceDuration>168</SourceDuration><TrackFileId>urn:uuid:${file}</TrackFileId></Resource><Resource><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f08</Id><EditRate>24000 1001</EditRate><IntrinsicDuration>6240</IntrinsicDuration><EntryPoint>1080</EntryPoint><SourceDuration>72</SourceDuration><RepeatCount>2</RepeatCount><TrackFileId>urn:uuid:${file}</TrackFileId></Resource></ResourceList></cc:SubtitlesSequence></SequenceList></Segment></SegmentList></CompositionPlaylist>`)
      const asset = (id: string, path: string) => `<Asset><Id>urn:uuid:${id}</Id><ChunkList><Chunk><Path>${path}</Path></Chunk></ChunkList></Asset>`
      writeFileSync(join(dir, "ASSETMAP.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<AssetMap xmlns="http://www.smpte-ra.org/schemas/429-9/2007/AM"><Id>urn:uuid:5d2e7b10-3c4a-4f8e-9a61-2b7c0d9e4f07</Id><AssetList>${asset(file, "timed-text.mxf")}${asset(cpl, "CPL.xml")}</AssetList></AssetMap>`)
      const captions = await extractTimedText(new FilePathSource(join(dir, "CPL.xml")))
      const repeat = (from: number) => Array.from({ length: 4 }, () => [from, from + 2002])
      assert.deepStrictEqual(timesOf(captions), [[0, 2002], [3003, 5005], [6006, 7007], ...repeat(7007), ...repeat(10010)], "12.012 s to 19.019 s of the track file, then 45.045 s to 48.048 s twice, its four paragraphs shown together")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses a source with no TTML subtitle track", async () => {
    const failure = await extractTimedText(new BufferSource(readFileSync(join(process.env.REPOSITORY_ROOT!, "assets", "long.mp4")))).then(() => "", (error: Error) => error.message)
    assert.match(failure, /no TTML subtitle track/)
  })
})

describe("parseTtml", () => {
  it("reads every TTML time expression, and the offsets of the div a paragraph sits in", () => {
    const captions = parseTtml(`<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="25" ttp:tickRate="10000000">
      <body><div begin="10s">
        <p begin="00:00:01.5" end="00:00:02:12">clock with a fraction, then with frames</p>
        <p begin="2500ms" dur="0.5s">offset in ms, and a duration</p>
        <p begin="30000000t" end="100f">ticks and frames</p>
      </div></body>
    </tt>`)
    assert.deepStrictEqual(timesOf(captions), [[11_500, 12_480], [12_500, 13_000], [13_000, 14_000]])
  })

  it("reads styles referenced by id and inherited from the paragraph, and collapses the document's own whitespace", () => {
    const [caption] = parseTtml(`<tt xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling">
      <head><styling><style xml:id="loud" tts:fontWeight="bold" tts:color="#FF0000FF"/></styling></head>
      <body><div><p begin="1s" end="2s" style="loud">
        first   line
        <br/>
        <span tts:fontStyle="italic">second</span>
      </p></div></body>
    </tt>`)
    assert.deepStrictEqual(caption!.spans, [
      { text: "first line\n", bold: true, italic: false, underline: false, color: "#ff0000" },
      { text: "second", bold: true, italic: true, underline: false, color: "#ff0000" }
    ])
    assert.isNull(caption!.placement, "no region is the default bottom box")
  })
})

const SCC = `Scenarist_SCC V1.0

00:00:00;20	94ae 94ae 9420 9420 94d0 94d0 9137 9137 20c8 4980 9470 9470 d94f d580 91ae 91ae 43c1 4645 92a1 92a1 942f 942f

00:00:03:00	942c 942c

00:01:00;02	9425 9425 94ad 94ad 9470 9470 4fce 4580

00:01:02;00	94ad 94ad 9470 9470 5457 4f80

00:01:04;00	942c 942c

00:01:05;00	9429 9429 9470 9470 d0c1 49ce 5480

00:01:07;00	942c 942c
`

const msOfFrame = (frame: number) => Math.round((frame * 1000) / SCC_FRAME_RATE)

const cue = (from: number, to: number, text: string): Caption => ({
  start: msOfFrame(from),
  end: msOfFrame(to),
  spans: [{ text, bold: false, italic: false, underline: false, color: null }],
  align: "left",
  placement: null,
  vertical: null,
  voice: null
})

describe("parseScc", () => {
  /** Pop-on shows on its EOC, 20 pairs after frame 20; roll-up and paint-on show with their first characters. 00:01:00;02 is frame 1800, the first a drop-frame minute keeps. */
  it("reads pop-on, roll-up and paint-on CC1 at drop-frame and non-drop timecodes", () => {
    const captions = parseScc(SCC, SCC_FRAME_RATE)
    assert.deepStrictEqual(captions.map((caption) => [textOf(caption), caption.start, caption.end]), [
      ["♪ HI\nYOU CAFÉ", 1335, 3003],
      ["ONE", 60_260, 61_995],
      ["ONE\nTWO", 61_995, 63_997],
      ["PAINT", 65_132, 67_000]
    ])
    assert.deepStrictEqual(captions[0]!.spans.map(({ italic, text }) => [text, italic]), [["♪ HI", false], ["\n", false], ["YOU", false], [" CAFÉ", true]], "the mid-row code turns italics on, as a space")
    assert.strictEqual(captions[0]!.placement!.line, 79.333, "row 14")
  })
})

describe("sccOf", () => {
  const cues = [
    cue(30, 90, "HELLO\nWORLD ♪"),
    cue(90, 150, "Café {braces} ¡Sí!"),
    cue(1798, 1830, "Au-delà"),
    cue(17_982, 18_100, "TEN MINUTES IN")
  ]

  it("round-trips text and times to the frame, across contiguous captions and drop-frame minutes", () => {
    const back = parseScc(sccOf(cues, SCC_FRAME_RATE), SCC_FRAME_RATE)
    assert.deepStrictEqual(back.map((caption) => [textOf(caption), caption.start, caption.end]), cues.map((caption) => [textOf(caption), caption.start, caption.end]))
  })

  it("writes odd parity on every byte, control codes twice, and the end of caption on the start frame", () => {
    assert.strictEqual(sccOf([cue(30, 90, "HI")], SCC_FRAME_RATE), "Scenarist_SCC V1.0\n\n00:00:00;23\t94ae 94ae 9420 9420 9470 9470 c849 942f 942f\n\n00:00:03;00\t942c 942c\n")
    const bytes = sccOf(cues, SCC_FRAME_RATE).split(/\s+/).filter((word) => /^[0-9a-f]{4}$/.test(word)).flatMap((word) => [parseInt(word.slice(0, 2), 16), parseInt(word.slice(2), 16)])
    assert.isAbove(bytes.length, 50)
    assert.isTrue(bytes.every((byte) => byte.toString(2).split("1").length % 2 === 0), "odd parity")
  })

  it("refuses what 608 cannot carry, and a caption with no time to load", () => {
    assert.throws(() => sccOf([cue(30, 90, "5 €")], SCC_FRAME_RATE), /cannot carry "€"/)
    assert.throws(() => sccOf([cue(30, 90, "HELLO"), cue(40, 90, "WORLD")], SCC_FRAME_RATE), /needs 9 frames to load/)
  })
})

describe("SAMI", () => {
  it("writes a SYNC per caption and a clearing one where it ends, which its reader reads back with styles and lines", () => {
    const captions = parseSrt("1\n00:00:01,000 --> 00:00:02,500\n<b>Bold</b> & plain\nsecond <font color=\"#ff0000\">line</font>\n\n2\n00:00:02,500 --> 00:00:04,000\nback to back\n\n3\n00:00:05,000 --> 00:00:06,000\nlast\n")
    const sami = samiOf(captions, "en-US")
    assert.include(sami, "<SYNC Start=1000><P Class=CC><b>Bold</b> &amp; plain<br>second <font color=\"#ff0000\">line</font></P></SYNC>")
    assert.strictEqual(sami.match(/&nbsp;/g)?.length, 2, "a clearing SYNC after captions 2 and 3, none between back-to-back 1 and 2")
    const read = parseSami(sami)
    assert.deepStrictEqual(timesOf(read), [[1000, 2500], [2500, 4000], [5000, 6000]])
    assert.deepStrictEqual(read.map((caption) => caption.spans), captions.map((caption) => caption.spans))
  })

  it("reads a SAMI file as a broadcaster writes it, quoted and in lower case, its last SYNC stating no end", () => {
    const read = parseSami(`<sami><body>\n<sync start="0"><p class="ENUSCC">One\n<br/>two</p>\n<sync start="1500"><p class="ENUSCC">&nbsp;\n<sync start="2000"><p class="ENUSCC"><i>Hanging</i>\n</body></sami>`)
    assert.deepStrictEqual(read.map((caption) => [caption.start, caption.end, textOf(caption)]), [[0, 1500, "One\ntwo"]])
  })
})

describe("smpteTtOf", () => {
  it("writes the TTML ttmlOf does under SMPTE-TT's profile and namespace, which parseTtml reads back", () => {
    const captions = parseWebvtt(WEBVTT)
    const document = smpteTtOf(captions, "en")
    assert.include(document, `xmlns:smpte="http://www.smpte-ra.org/schemas/2052-1/2010/smpte-tt"`)
    assert.include(document, `ttp:profile="http://www.smpte-ra.org/schemas/2052-1/2010/profiles/smpte-tt-full"`)
    assert.strictEqual(document.replace(/ xmlns:smpte="[^"]*"/, "").replace(/ttp:profile="[^"]*"/, ""), ttmlOf(captions, "en").replace(/ ttp:profile="[^"]*"/, "").replace(/ttp:contentProfiles="[^"]*"/, ""))
    assert.deepStrictEqual(look(parseTtml(document)), look(captions))
    assert.deepStrictEqual(timesOf(parseTtml(document)), timesOf(captions))
  })
})

describe("ebuTtDOf", () => {
  it("writes an EBU-TT-D document whose cues parseTtml reads back at their times, with their styles and placement", () => {
    const captions = parseWebvtt(WEBVTT)
    const document = ebuTtDOf(captions, "en")
    assert.include(document, "<ebuttm:conformsToStandard>urn:ebu:tt:distribution:2018-04</ebuttm:conformsToStandard>")
    assert.include(document, `ttp:timeBase="media"`)
    assert.include(document, `xml:lang="en"`)
    assert.deepStrictEqual(timesOf(parseTtml(document)), timesOf(captions))
    assert.deepStrictEqual(parseTtml(document).map(textOf), captions.map(textOf))
    assert.deepStrictEqual(look(parseTtml(document)), look(captions))
  })
})

/** An EBU-STL file of 25 fps whose programme starts at 10:00:00:00, a TTI block per `[sn, ebn, tci, tco, jc, text]`. */
const stlOf = (blocks: ReadonlyArray<readonly [number, number, readonly number[], readonly number[], number, readonly number[]]>) => {
  const gsi = new Uint8Array(1024).fill(0x20)
  gsi.set(Array.from("850STL25.01", (char) => char.charCodeAt(0)), 0)
  gsi.set(Array.from("10000000", (char) => char.charCodeAt(0)), 256)
  const ttis = blocks.map(([sn, ebn, tci, tco, jc, text]) => {
    const block = new Uint8Array(128).fill(0x8f)
    block.set([0, sn & 0xff, sn >> 8, ebn, 0, ...tci, ...tco, 0x16, jc, 0], 0)
    block.set(text, 16)
    return block
  })
  return Uint8Array.from([...gsi, ...ttis.flatMap((block) => [...block])])
}

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0))

describe("parseEbuStl", () => {
  it("reads each subtitle's text across its extension blocks, timed from the programme start, with italics, colour, ISO 6937 accents and justification", () => {
    const stl = stlOf([
      [1, 0xff, [10, 0, 1, 0], [10, 0, 2, 12], 2, [0x0d, ...ascii(" Caf"), 0xc2, ...ascii("e"), 0x8a, 0x8a, 0x80, ...ascii("italic"), 0x81, ...ascii(" ")]],
      [2, 0x00, [10, 0, 3, 0], [10, 0, 4, 0], 1, [0x03, ...ascii("yellow and")]],
      [2, 0xff, [10, 0, 3, 0], [10, 0, 4, 0], 1, ascii(" continued")],
      [3, 0xfe, [10, 0, 5, 0], [10, 0, 6, 0], 2, ascii("user data")]
    ])
    const read = parseEbuStl(stl)
    assert.deepStrictEqual(timesOf(read), [[1000, 2480], [3000, 4000]])
    assert.deepStrictEqual(read[0]!.spans.map(({ italic, text }) => [text, italic]), [["Café\n", false], ["italic", true]])
    assert.deepStrictEqual(read.map(({ align }) => align), ["center", "left"])
    assert.deepStrictEqual(read[1]!.spans, [{ text: "yellow and continued", bold: false, italic: false, underline: false, color: "#ffff00" }])
  })

  it("refuses a file whose disk format code is not EBU-STL's", () => {
    assert.throws(() => parseEbuStl(new Uint8Array(1024)), /not an EBU-STL file/)
  })
})
