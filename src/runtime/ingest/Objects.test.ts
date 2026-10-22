import { concat } from "beeframe/base/Bytes"
import { bytesOf } from "./fixtures/Ingest.ts"
import { assert, describe, it } from "vitest"
import { errorOf, valueOf } from "beeframe/gen/Testing"
import { MalformedPush, ObjectTooLarge } from "./Errors.ts"
import { endsTrack, splitter } from "./Objects.ts"

const LIMIT = 10_000_000

const INIT = bytesOf("v0-init.cmfv")
const ONE = bytesOf("v0-1.cmfv")
const TWO = bytesOf("v0-2.cmfv")

/** Feeds a whole track through the splitter in pieces of a fixed size, as a socket would deliver it. */
const through = (bytes: Uint8Array, per: number) => {
  const split = splitter(LIMIT)
  const out: Array<Uint8Array> = []
  for (let at = 0; at < bytes.length; at += per) out.push(...valueOf(split.push(bytes.subarray(at, at + per))))
  return out
}

describe("a track sent down one request", () => {
  it("finds the header and each segment, wherever the chunks happen to break", () => {
    const track = concat(INIT, ONE, TWO)
    for (const per of [1, 7, 64, 1000, track.length]) {
      const objects = through(track, per)
      assert.deepStrictEqual(objects.map((each) => each.length), [INIT.length, ONE.length, TWO.length], `in pieces of ${per}`)
      assert.deepStrictEqual(objects[0], INIT, `the header, in pieces of ${per}`)
      assert.deepStrictEqual(objects[1], ONE, `the first segment, in pieces of ${per}`)
    }
  })

  it("publishes nothing from an object that is still arriving", () => {
    const split = splitter(LIMIT)
    const track = concat(INIT, ONE)
    assert.deepStrictEqual(valueOf(split.push(track.subarray(0, INIT.length + 20))), [INIT], "the header is whole, the segment is not")
    assert.deepStrictEqual(valueOf(split.push(track.subarray(INIT.length + 20))), [ONE], "and completed when the rest lands")
  })

  it("keeps each object's own bytes, so what is published is what was sent", () => {
    const objects = through(concat(INIT, ONE, TWO), 13)
    assert.deepStrictEqual(concat(...objects), concat(INIT, ONE, TWO))
  })

  it("completes a segment whose mdat arrives in thousands of small chunks", () => {
    const mdat = new Uint8Array(4_000_000).fill(7)
    new DataView(mdat.buffer).setUint32(0, mdat.length)
    mdat.set([0x6d, 0x64, 0x61, 0x74], 4)
    const track = concat(INIT, ONE, mdat, TWO)
    const objects = through(track, 997)
    assert.deepStrictEqual(objects.map((each) => each.length), [INIT.length, ONE.length, mdat.length, TWO.length])
    assert.deepStrictEqual(concat(...objects), track)
  })

  it("refuses a box that states no length, which would run to the end of a body that has none", () => {
    assert.instanceOf(errorOf(splitter(LIMIT).push(new Uint8Array([0, 0, 0, 0, 0x6d, 0x64, 0x61, 0x74]))), MalformedPush)
  })

  it("refuses a 64-bit size of zero at once instead of looping on it", () => {
    const box = new Uint8Array(32)
    box.set([0, 0, 0, 1, 0x6d, 0x64, 0x61, 0x74], 0)
    assert.instanceOf(errorOf(splitter(LIMIT).push(box)), MalformedPush)
  })

  it("refuses a size between 2 and 7, smaller than the header it sits in", () => {
    assert.instanceOf(errorOf(splitter(LIMIT).push(new Uint8Array([0, 0, 0, 3, 0x6d, 0x64, 0x61, 0x74, 0, 0]))), MalformedPush)
  })

  it("refuses a box that states more than the limit before any of it arrives", () => {
    const header = new Uint8Array(8)
    new DataView(header.buffer).setUint32(0, LIMIT + 1)
    header.set([0x6d, 0x64, 0x61, 0x74], 4)
    assert.instanceOf(errorOf(splitter(LIMIT).push(header)), ObjectTooLarge)
  })

  it("holds no more than the limit while waiting on an object", () => {
    const free = new Uint8Array(1000)
    new DataView(free.buffer).setUint32(0, free.length)
    free.set([0x66, 0x72, 0x65, 0x65], 4)
    const split = splitter(2500)
    split.push(free)
    split.push(free)
    assert.instanceOf(errorOf(split.push(free)), ObjectTooLarge)
  })
})

/** A `styp` of major brand `msdh`, minor version 0, and the compatible brands given. */
const stypOf = (...brands: ReadonlyArray<string>) => {
  const box = new Uint8Array(16 + 4 * brands.length)
  new DataView(box.buffer).setUint32(0, box.length)
  box.set(new TextEncoder().encode(`stypmsdh\0\0\0\0${brands.join("")}`), 4)
  return box
}

describe("the last segment of a track", () => {
  it("is the one whose styp lists lmsg", () => {
    assert.isTrue(endsTrack(concat(stypOf("msdh", "lmsg"), ONE)))
    assert.isFalse(endsTrack(concat(stypOf("msdh", "msix"), ONE)))
  })

  it("is not one with no styp, whatever its media says, nor bytes that hold no box", () => {
    assert.isFalse(endsTrack(ONE))
    assert.isFalse(endsTrack(new Uint8Array([0, 0, 0])))
  })
})
