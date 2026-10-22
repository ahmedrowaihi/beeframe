import { join } from "node:path"
import { FilePathSource, FilePathTarget, Quality } from "mediabunny"
import { assert, describe, it } from "vitest"
import { type Caption, textOf } from "./Captions.ts"
import type { TimedPair } from "./CcData.ts"
import { extractCea708 } from "./Cea708.ts"
import { encodedTo, LONG, LOSSLESS, moving, writeVideo, withDir } from "./fixtures/Media.ts"

const blockOf = (service: number, bytes: ReadonlyArray<number>) =>
  service < 7 ? [(service << 5) | bytes.length, ...bytes] : [(7 << 5) | bytes.length, service, ...bytes]

/** A DTVCC packet of service blocks as cc_data pairs: a packet start, then packet data. */
const packetOf = (sequence: number, blocks: ReadonlyArray<ReadonlyArray<number>>): Array<Omit<TimedPair, "time">> => {
  const data = blocks.flat()
  const padded = data.length % 2 === 0 ? [...data, 0] : data
  const bytes = [(sequence << 6) | ((padded.length + 1) / 2), ...padded]
  return Array.from({ length: bytes.length / 2 }, (_, at): Omit<TimedPair, "time"> => ({ type: at === 0 ? 3 : 2, byte0: bytes[2 * at]!, byte1: bytes[2 * at + 1]! }))
}

const at = (time: number, pairs: ReadonlyArray<Omit<TimedPair, "time">>): Array<TimedPair> => pairs.map((pair) => ({ ...pair, time }))

const text = (value: string) => Array.from(value, (char) => char.charCodeAt(0))
const DF0_HIDDEN = [0x98, 0x00, 0x80 | 90, 50, 0x71, 0x1f, 0x00]
const DF1_VISIBLE = [0x99, 0x20, 0x80 | 10, 50, 0x11, 0x1f, 0x00]
const DSW_0 = [0x89, 0x01]
const CLW_0 = [0x88, 0x01]
const HDW_1 = [0x8a, 0x02]
const SPA = [0x90, 0x05, 0x00]
const SPC = [0x91, 0x2a, 0x00, 0x00]
const SWA = [0x97, 0, 0, 0, 0]

const summaryOf = (captions: ReadonlyArray<Caption>) => captions.map((caption) => [textOf(caption), caption.start, caption.end])

/** `service`'s captions as `extractCea708` reads them from a video the fork writes `end` seconds long at 2 frames a second, each frame carrying the pairs timed at it. */
const captionsOfDtvcc = async (service: number, pairs: ReadonlyArray<TimedPair>, end: number) => {
  let read: ReadonlyArray<Caption> = []
  await withDir(async (dir) => {
    const captions = (frame: number) => {
      const carried = pairs.filter(({ time }) => Math.round(time * 2) === frame).map(({ byte0, byte1, type }) => ({ type, byte0, byte1 }))
      return carried.length === 0 ? [{ type: 0 as const, byte0: 0x80, byte1: 0x80 }] : carried
    }
    const file = await writeVideo(join(dir, "708.mp4"), { ...LOSSLESS, width: 160, height: 90, frames: end * 2, frameRate: 2, paint: moving(3), captions })
    read = await extractCea708(new FilePathSource(file), service)
  })
  return read
}

describe("captionsOfDtvcc", { timeout: 120_000 }, () => {
  const pairs = [
    ...at(0.5, packetOf(0, [blockOf(1, [...DF0_HIDDEN, ...SPA, ...SPC, ...SWA, ...text("HELLO"), 0x0d, ...text("THERE")]), blockOf(2, [...DF1_VISIBLE, ...text("HOLA")])])),
    ...at(1, packetOf(1, [blockOf(1, DSW_0)])),
    ...at(3, packetOf(2, [blockOf(1, CLW_0), blockOf(2, HDW_1)]))
  ]

  it("shows a hidden window's text from its DisplayWindows to its ClearWindows", async () => {
    assert.deepStrictEqual(summaryOf(await captionsOfDtvcc(1, pairs, 10)), [["HELLO\nTHERE", 1000, 3000]])
  })

  it("reads only the chosen service of a packet carrying two, a visible window shown as it is written", async () => {
    const captions = await captionsOfDtvcc(2, pairs, 10)
    assert.deepStrictEqual(summaryOf(captions), [["HOLA", 500, 3000]])
    assert.deepStrictEqual(captions[0]!.placement, { line: 18, lineAlign: "start", position: 50, positionAlign: "center", size: 60.952 }, "anchored top centre at 10% down")
  })

  it("decodes a packet at the frame whose pair completes it, and an extended service number", async () => {
    const [start, ...rest] = packetOf(3, [blockOf(10, [...DF0_HIDDEN, ...text("LATE"), ...DSW_0])])
    const split = [...at(2, [start!]), ...at(2.5, rest)]
    assert.deepStrictEqual(summaryOf(await captionsOfDtvcc(10, split, 4)), [["LATE", 2500, 4000]])
    assert.deepStrictEqual(await captionsOfDtvcc(1, split, 4), [], "service 10 is not service 1")
  })

  it("drops a packet a new start cuts short", async () => {
    const [start] = packetOf(0, [blockOf(1, [...DF0_HIDDEN, ...text("LOST"), ...DSW_0])])
    const pairs = [...at(0, [start!]), ...at(1, packetOf(1, [blockOf(1, [...DF0_HIDDEN, ...text("KEPT"), ...DSW_0])]))]
    assert.deepStrictEqual(summaryOf(await captionsOfDtvcc(1, pairs, 2)), [["KEPT", 1000, 2000]])
  })

  it("keeps a caption open while text only extends it, and backspaces, G2 and the music note", async () => {
    const pairs = [
      ...at(0, packetOf(0, [blockOf(1, [...DF1_VISIBLE, ...text("AB")])])),
      ...at(0.5, packetOf(1, [blockOf(1, [...text("CX"), 0x08, 0x10, 0x25, 0x7f])])),
      ...at(1, packetOf(2, [blockOf(1, [0x8c, 0x02])]))
    ]
    assert.deepStrictEqual(summaryOf(await captionsOfDtvcc(1, pairs, 2)), [["ABC…♪", 0, 1000]])
  })
})

describe("extractCea708", { timeout: 120_000 }, () => {
  it("reads no captions from a codec whose pictures carry no SEI, as extractCea608 reads none", () =>
    withDir(async (dir) => {
      const file = join(dir, "vp9.webm")
      await encodedTo({ source: [{ source: new FilePathSource(LONG), clips: [{ start: 0, end: 1 }] }], renditions: [{ type: "video", codec: "vp9", height: 90, quality: new Quality({ bitrate: 200_000 }), container: "webm" }], targetOf: () => new FilePathTarget(file) })
      assert.deepStrictEqual(await extractCea708(new FilePathSource(file), 1), [])
    }))

  it("reads one service's captions from the SEI of a video the fork wrote, timed by the frames that carried them", () =>
    withDir(async (dir) => {
      const captions = (frame: number): Array<Omit<TimedPair, "time">> => {
        if (frame === 5) return packetOf(0, [blockOf(1, [...DF0_HIDDEN, ...text("SERVICE ONE")]), blockOf(2, [...DF0_HIDDEN, ...text("DOS"), ...DSW_0])])
        if (frame === 10) return packetOf(1, [blockOf(1, DSW_0)])
        if (frame === 20) return packetOf(2, [blockOf(1, CLW_0), blockOf(2, CLW_0)])
        return [{ type: 0, byte0: 0x80, byte1: 0x80 }]
      }
      const file = await writeVideo(join(dir, "708.mp4"), { ...LOSSLESS, width: 160, height: 90, frames: 30, frameRate: 25, paint: moving(3), captions })
      assert.deepStrictEqual(summaryOf(await extractCea708(new FilePathSource(file), 1)), [["SERVICE ONE", 400, 800]])
      assert.deepStrictEqual(summaryOf(await extractCea708(new FilePathSource(file), 2)), [["DOS", 200, 800]])
    }))
})
