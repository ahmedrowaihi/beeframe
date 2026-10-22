import { concat } from "beeframe/base/Bytes"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, chunksOf, EncodedPacketSink, Input, iterateIsobmffBoxes } from "mediabunny"
import { continues } from "./Objects.ts"

const bytesOf = (file: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", file)))

const ONE = bytesOf("v0-1.cmfv")
const TWO = bytesOf("v0-2.cmfv")

/** A 2 s segment a packager wrote in 0.5 s parts, so its second chunk opens mid-GOP: real sub-GOP chunk bytes. */
const PARTS = bytesOf("v0-parts.cmfv")
const PARTS_INIT = bytesOf("v0-parts-init.cmfv")

/** What the media itself says, read by a decoder rather than by the box walker under test. */
const opensOnKeyFrame = async (bytes: Uint8Array, init: Uint8Array) => {
  using initInput = new Input({ source: new BufferSource(init), formats: ALL_FORMATS })
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS, initInput })
  return (await new EncodedPacketSink((await input.getPrimaryVideoTrack())!).getFirstPacket())?.type === "key"
}

/** What a part is addressed and judged by, whatever else a chunk reader states about it. */
const listed = (chunk: { offset: number; size: number; decodeTime: number | null; independent: boolean | null }) => ({
  offset: chunk.offset,
  size: chunk.size,
  decodeTime: chunk.decodeTime,
  independent: chunk.independent
})

/**
 * The same fragments with no `tfhd` default sample flags, their `trun`s left alone: what a packager that
 * states its defaults only in the init pushes, and the one shape whose flags can come from nowhere else.
 */
const withoutTfhdDefaults = (bytes: Uint8Array): Uint8Array => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (const moof of iterateIsobmffBoxes(bytes)) {
    if (moof.type !== "moof") continue
    for (const traf of iterateIsobmffBoxes(bytes, moof.start + moof.headerSize, moof.start + moof.size)) {
      if (traf.type !== "traf") continue
      const kids = [...iterateIsobmffBoxes(bytes, traf.start + traf.headerSize, traf.start + traf.size)]
      const tfhd = kids.find((box) => box.type === "tfhd")!
      const trun = kids.find((box) => box.type === "trun")!
      const flags = view.getUint32(tfhd.start + tfhd.headerSize) & 0xffffff
      if ((flags & 0x20) === 0) continue
      const at = tfhd.start + tfhd.headerSize + 8 + (flags & 0x1 ? 8 : 0) + (flags & 0x2 ? 4 : 0) + (flags & 0x8 ? 4 : 0) + (flags & 0x10 ? 4 : 0)
      const cut = new Uint8Array(bytes.length - 4)
      cut.set(bytes.subarray(0, at))
      cut.set(bytes.subarray(at + 4), at)
      const out = new DataView(cut.buffer)
      out.setUint32(tfhd.start + tfhd.headerSize, (view.getUint32(tfhd.start + tfhd.headerSize) & 0xff000000) | (flags & ~0x20))
      for (const box of [tfhd, traf, moof]) out.setUint32(box.start, box.size - 4)
      if (view.getUint32(trun.start + trun.headerSize) & 0x1) {
        out.setUint32(trun.start - 4 + trun.headerSize + 8, view.getUint32(trun.start + trun.headerSize + 8) - 4)
      }
      return withoutTfhdDefaults(cut)
    }
  }
  return bytes
}

/** The same init with every `trex` stating `flags` as its default sample flags. */
const withTrexFlags = (init: Uint8Array, flags: number): Uint8Array => {
  const out = init.slice()
  const view = new DataView(out.buffer)
  const descend = (from: number, to: number) => {
    for (const box of iterateIsobmffBoxes(out, from, to)) {
      if (box.type === "trex") view.setUint32(box.start + box.headerSize + 20, flags)
      else if (box.type === "moov" || box.type === "mvex") descend(box.start + box.headerSize, box.start + box.size)
    }
  }
  descend(0, out.length)
  return out
}

describe("chunksOf", () => {
  it("reads a segment pushed whole as the one chunk it is", () => {
    assert.deepStrictEqual(chunksOf(ONE).map(listed), [{ offset: 0, size: ONE.length, decodeTime: 0, independent: true }])
  })

  it("splits a segment a publisher is still writing at every moof, covering it with no gap and no overlap", () => {
    const chunks = chunksOf(concat(ONE, TWO))
    assert.strictEqual(chunks.length, 2)
    assert.deepStrictEqual(listed(chunks[0]!), { offset: 0, size: ONE.length, decodeTime: 0, independent: true })
    assert.deepStrictEqual(listed(chunks[1]!), { offset: ONE.length, size: TWO.length, decodeTime: 25_600, independent: true })
    assert.strictEqual(chunks.at(-1)!.offset + chunks.at(-1)!.size, ONE.length + TWO.length, "the chunks span the whole object")
  })

  it("calls a chunk independent exactly when the media says its first video sample is a key frame", async () => {
    const chunks = chunksOf(PARTS)
    assert.strictEqual(chunks.length, 2)
    for (const chunk of chunks) {
      const bytes = PARTS.subarray(chunk.offset, chunk.offset + chunk.size)
      assert.strictEqual(chunk.independent, await opensOnKeyFrame(bytes, PARTS_INIT), `chunk at ${chunk.offset}`)
    }
    assert.deepStrictEqual(chunks.map((chunk) => chunk.independent), [true, false], "a 0.5 s part of a 2 s GOP opens mid-GOP")
  })

  it("claims nothing of a chunk whose flags could only come from a `trex` that states zero", () => {
    const chunks = chunksOf(withoutTfhdDefaults(PARTS), PARTS_INIT)
    assert.strictEqual(chunks.length, 2)
    assert.deepStrictEqual(
      chunks.map((chunk) => chunk.independent),
      [true, null],
      "the first states its own first-sample flags; the second states none, and zero defaults are not a claim"
    )
  })

  it("follows a `trex` that does state its defaults", () => {
    const bytes = withoutTfhdDefaults(PARTS)
    const dependsOnNothing = chunksOf(bytes, withTrexFlags(PARTS_INIT, 0x2000000))
    const nonSync = chunksOf(bytes, withTrexFlags(PARTS_INIT, 0x1010000))
    assert.deepStrictEqual(dependsOnNothing.map((chunk) => chunk.independent), [true, true])
    assert.deepStrictEqual(nonSync.map((chunk) => chunk.independent), [true, false])
  })

  it("measures a chunk by where the chunk after it starts", () => {
    const chunks = chunksOf(PARTS)
    assert.strictEqual(chunks[0]!.duration, chunks[1]!.decodeTime! - chunks[0]!.decodeTime!)
    assert.isAbove(chunks[0]!.duration!, 0)
  })

  it("addresses each chunk by a byte range that is exactly the bytes pushed", () => {
    const object = concat(ONE, TWO)
    const [first, second] = chunksOf(object)
    assert.deepStrictEqual(object.subarray(first!.offset, first!.offset + first!.size), ONE)
    assert.deepStrictEqual(object.subarray(second!.offset, second!.offset + second!.size), TWO)
  })

  it("finds no chunk in an init, which carries no media", () => {
    assert.deepStrictEqual(chunksOf(bytesOf("v0-init.cmfv")), [])
  })
})

describe("continues", () => {
  it("accepts a first push and one that only appends to it", () => {
    assert.isTrue(continues(undefined, ONE))
    assert.isTrue(continues(ONE, concat(ONE, TWO)))
    assert.isTrue(continues(ONE, ONE), "a retried push of the same bytes is an append of nothing")
  })

  it("refuses bytes that change or shorten what was already published", () => {
    assert.isFalse(continues(concat(ONE, TWO), ONE), "an object may not shrink under the parts already listed")
    assert.isFalse(continues(ONE, concat(TWO, ONE)), "the prefix a player already fetched may not move")
  })
})
