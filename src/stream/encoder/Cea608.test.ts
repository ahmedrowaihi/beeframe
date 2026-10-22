import { concat } from "beeframe/base/Bytes"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { streamsOf } from "beeframe/packager/Stream"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, FilePathSource, Input } from "mediabunny"
import { textOf } from "./Captions.ts"
import { captionsOfPairs, ERASED_PAIRS, extractCea608, type FieldPair, popOnPairsOf } from "./Cea608.ts"
import { LOSSLESS, moving, writeVideo } from "./fixtures/Media.ts"

const LONG = join(process.env.REPOSITORY_ROOT!, "assets", "long.mp4")

const odd = (byte: number) => {
  let ones = 0
  for (let bits = byte; bits !== 0; bits >>= 1) ones += bits & 1
  return ones % 2 === 1 ? byte : byte | 0x80
}

const at = (time: number, ...bytes: ReadonlyArray<number>): Array<FieldPair> =>
  Array.from({ length: bytes.length / 2 }, (_, n) => ({ time, byte0: odd(bytes[2 * n]!), byte1: odd(bytes[2 * n + 1]!) }))

const chars = (text: string) => Array.from({ length: text.length + (text.length % 2) }, (_, at) => text.charCodeAt(at) || 0)

describe("captionsOfPairs", () => {
  /** Pop-on is loaded off screen and shown at once on EOC, so the caption's start is the EOC's frame, not the first character's. */
  it("shows a pop-on caption from its end-of-caption to the erase, at its PAC's row and indent", () => {
    const captions = captionsOfPairs(1, [
      ...at(1, 0x14, 0x20, 0x14, 0x20, 0x14, 0x2e, 0x14, 0x2e),
      ...at(1.033, 0x14, 0x74, 0x14, 0x74, ...chars("HI THERE")),
      ...at(1.066, 0x11, 0x2e, 0x11, 0x2e, ...chars("YOU")),
      ...at(2, 0x14, 0x2f, 0x14, 0x2f),
      ...at(4.5, 0x14, 0x2c, 0x14, 0x2c)
    ], 10)
    assert.strictEqual(captions.length, 1)
    const [caption] = captions
    assert.deepStrictEqual([caption!.start, caption!.end], [2000, 4500])
    assert.strictEqual(textOf(caption!), "HI THERE YOU")
    assert.deepStrictEqual(caption!.spans.map(({ italic }) => italic), [false, true], "the mid-row code turns italics on, as a space")
    assert.deepStrictEqual(caption!.placement, { line: 84.667, lineAlign: "start", position: 30, positionAlign: "line-left", size: 60 }, "row 15, indent 8")
  })

  it("reads the characters CEA-608 maps away from ASCII, its special set, and an extended one replacing what precedes it", () => {
    const [caption] = captionsOfPairs(1, [...at(0, 0x14, 0x29, 0x14, 0x29, 0x2a, 0x7e, 0x11, 0x37, 0x41, 0x00, 0x12, 0x30)], 1)
    assert.strictEqual(textOf(caption!), "áñ♪À")
  })

  it("skips the repeat of a doubled control code, but not the same code sent again later", () => {
    const captions = captionsOfPairs(1, [
      ...at(0, 0x14, 0x25, 0x14, 0x25, 0x14, 0x2d, 0x14, 0x2d, ...chars("ONE")),
      ...at(1, 0x14, 0x2d, 0x14, 0x2d, ...chars("TWO")),
      ...at(2, 0x14, 0x2d, 0x14, 0x2d, ...chars("THREE"))
    ], 3)
    assert.deepStrictEqual(captions.map(textOf), ["ONE", "ONE\nTWO", "TWO\nTHREE"], "two rows of roll-up: each carriage return moves the window up")
    assert.deepStrictEqual(captions.map(({ end, start }) => [start, end]), [[0, 1000], [1000, 2000], [2000, 3000]])
  })

  it("keeps one caption open while characters only extend its last row, as roll-up writes them", () => {
    const captions = captionsOfPairs(1, [
      ...at(0, 0x14, 0x25, 0x14, 0x25, 0x14, 0x2d, 0x14, 0x2d, ...chars("HE")),
      ...at(0.033, ...chars("LL")),
      ...at(0.066, ...chars("O")),
      ...at(1, 0x14, 0x2c, 0x14, 0x2c)
    ], 2)
    assert.deepStrictEqual(captions.map((caption) => [caption.start, caption.end, textOf(caption)]), [[0, 1000, "HELLO"]])
  })

  it("reads only the chosen data channel of a field, channel 2's control codes 0x08 above channel 1's", () => {
    const pairs = [
      ...at(0, 0x14, 0x29, 0x14, 0x29, ...chars("ONE")),
      ...at(0.5, 0x1c, 0x29, 0x1c, 0x29, ...chars("TWO")),
      ...at(1, 0x14, 0x2c, 0x14, 0x2c, 0x1c, 0x2c, 0x1c, 0x2c)
    ]
    const summary = (channel: 1 | 2) => captionsOfPairs(channel, pairs, 2).map((caption) => [textOf(caption), caption.start, caption.end])
    assert.deepStrictEqual(summary(1), [["ONE", 0, 1000]])
    assert.deepStrictEqual(summary(2), [["TWO", 500, 1000]])
  })

  it("leaves field 2's XDS packets out of CC3, resuming at the next caption control code", () => {
    const captions = captionsOfPairs(3, [
      ...at(0, 0x14, 0x29, 0x14, 0x29, ...chars("AB")),
      ...at(0.2, 0x01, 0x03, ...chars("XY"), 0x0f, 0x1d),
      ...at(0.4, 0x14, 0x29, 0x14, 0x29, ...chars("CD")),
      ...at(1, 0x14, 0x2c, 0x14, 0x2c)
    ], 2)
    assert.deepStrictEqual(captions.map((caption) => [textOf(caption), caption.start, caption.end]), [["ABCD", 0, 1000]])
  })
})

/** The host's fetch over one file it holds, serving the ranges the packager reads it by. */
const heldFile = (bytes: Uint8Array) => async (request: Request) => {
  const range = /bytes=(\d+)-(\d*)/.exec(request.headers.get("range") ?? "")
  if (range === null) return new Response(bytes, { headers: { etag: `"${bytes.length}"` } })
  const end = range[2] === "" ? bytes.length - 1 : Math.min(Number(range[2]), bytes.length - 1)
  return new Response(bytes.subarray(Number(range[1]), end + 1), {
    status: 206,
    headers: { etag: `"${bytes.length}"`, "content-range": `bytes ${range[1]}-${end}/${bytes.length}` }
  })
}

describe("extractCea608", { timeout: 120_000 }, () => {
  /**
   * The packager writes each cue as roll-up into the first frame at or after it, so that frame's
   * presentation time is the time the extracted caption must start at, to the millisecond. Two cues
   * share the second segment and the fourth carries none, which a segment must still be written without.
   */
  it("reads back, frame-exact, every caption beeframe/packager wrote into a stream", async () => {
    const cues = [
      { timestamp: 1, duration: 2, text: "the first caption" },
      { timestamp: 6.5, duration: 1, text: "the second" },
      { timestamp: 9.02, duration: 2, text: "Third, 3 ON THE SAME SEGMENT" },
      { timestamp: 13, duration: 2, text: "fourth" },
      { timestamp: 25, duration: 2, text: "after a segment with none" }
    ]
    const origin = serve({ ...SERVE_DEFAULTS, fetch: heldFile(readFileSync(LONG)), streamOf: streamsOf({ movie: { source: { files: ["https://storage.example/long.mp4"] }, captions: cues } }) })
    const body = async (path: string) => {
      const response = await origin.fetch(new Request(`https://cdn.example/movie/v0/${path}`))
      assert.strictEqual(response.status, 200, path)
      return new Uint8Array(await response.arrayBuffer())
    }
    try {
      const stream = concat(await body("init.mp4"), ...(await Promise.all(Array.from({ length: 6 }, (_, n) => body(`${n + 1}.m4s`)))))
      using input = new Input({ source: new BufferSource(stream), formats: ALL_FORMATS })
      const frames: Array<number> = []
      for await (const packet of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) frames.push(packet.timestamp)
      frames.sort((a, b) => a - b)
      const carriers = cues.map(({ timestamp }) => Math.round(frames.find((frame) => frame >= timestamp - 1e-6)! * 1000))
      const captions = await extractCea608(new BufferSource(stream), 1)
      assert.deepStrictEqual(captions.map(({ start }) => start), carriers)
      assert.deepStrictEqual(captions.map((caption) => textOf(caption).split("\n").at(-1)), cues.map(({ text }) => text.toUpperCase()))
      assert.deepStrictEqual(captions.slice(0, -1).map(({ end }) => end), carriers.slice(1), "a roll-up caption shows until the next carriage return")
      assert.strictEqual(textOf(captions[1]!), "THE FIRST CAPTION\nTHE SECOND", "two rows of roll-up")
    } finally {
      await origin.close()
    }
  })

  it("reads CC3 from field 2 and CC1 from field 1 of the same frames' SEI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-608-"))
    try {
      const pairsOf = (words: ReadonlyArray<readonly [number, number]>, type: 0 | 1) => words.map(([byte0, byte1]) => ({ type, byte0, byte1 }))
      const captions = (frame: number) => {
        if (frame === 5) return [...pairsOf(popOnPairsOf(["ONE"]), 0), ...pairsOf(popOnPairsOf(["THREE"]), 1)]
        if (frame === 15) return [...pairsOf(ERASED_PAIRS, 0), ...pairsOf(ERASED_PAIRS, 1)]
        return pairsOf([[0x80, 0x80]], 0)
      }
      const file = await writeVideo(join(dir, "fields.mp4"), { ...LOSSLESS, width: 160, height: 90, frames: 25, frameRate: 25, paint: moving(3), captions })
      const summary = async (channel: 1 | 3) => (await extractCea608(new FilePathSource(file), channel)).map((caption) => [textOf(caption), caption.start, caption.end])
      assert.deepStrictEqual(await summary(1), [["ONE", 200, 600]])
      assert.deepStrictEqual(await summary(3), [["THREE", 200, 600]])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("finds no captions in a video that carries none", async () => {
    assert.deepStrictEqual(await extractCea608(new BufferSource(readFileSync(LONG)), 1), [])
  })
})
