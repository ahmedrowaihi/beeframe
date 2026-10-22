import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { chunksOf, iterateIsobmffBoxes, MalformedInputError, parsePsshBoxContents, psshContentsOffset, segmentsOf } from "mediabunny"
import { type Protection, staticProtection, SYSTEM_ID } from "./Domain.ts"
import { encryptedLayout, encryptInit, encryptSegment } from "./Encrypt.ts"
import { KeyError } from "./Errors.ts"

const whole = new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", "cmaf-video.mp4")))
const { init: initRange, segments } = segmentsOf(whole)
const init = whole.subarray(initRange!.offset, initRange!.offset + initRange!.size)
const segment = (at: number) => whole.subarray(segments[at]!.offset, segments[at]!.offset + segments[at]!.size)

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const cbcs = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })
const cenc = staticProtection({ scheme: "cenc", kid, key, systems: ["clearkey"] })

const keyErrorOf = (run: () => void): KeyError => {
  try {
    run()
  } catch (error) {
    if (error instanceof KeyError) return error
    throw error
  }
  throw new Error("the encryptor returned a key for a track the protection holds no key for")
}

const sencOf = (bytes: Uint8Array) => {
  for (const moof of iterateIsobmffBoxes(bytes)) {
    if (moof.type !== "moof") continue
    for (const traf of iterateIsobmffBoxes(bytes, moof.start + moof.headerSize, moof.start + moof.size)) {
      if (traf.type !== "traf") continue
      for (const box of iterateIsobmffBoxes(bytes, traf.start + traf.headerSize, traf.start + traf.size)) {
        if (box.type === "senc") return box
      }
    }
  }
  return undefined
}

/**
 * Every per-sample IV a segment carries, as the counter it starts at. A constant-IV track (cbcs) writes
 * no IV, so reading one would not land on the box's end and the result is that it holds none.
 */
const counters = (bytes: Uint8Array, ivBytes: number) => {
  const senc = sencOf(bytes)
  if (senc === undefined) return []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = senc.start + senc.size
  const flags = view.getUint32(senc.start + 8) & 0xffffff
  let cursor = senc.start + senc.headerSize + 4
  const count = view.getUint32(cursor)
  cursor += 4
  const out: Array<bigint> = []
  for (let sample = 0; sample < count && cursor + ivBytes <= end; sample++) {
    out.push(BigInt(`0x${hexOf(bytes.subarray(cursor, cursor + ivBytes))}`))
    cursor += ivBytes
    if ((flags & 0x2) !== 0 && cursor + 2 <= end) cursor += 2 + view.getUint16(cursor) * 6
  }
  return cursor === end ? out : []
}

describe("encryptSegment", () => {
  it("leaves a Node Buffer it is handed as it was, and encrypts it as it does the same bytes in a Uint8Array", () => {
    const held = Buffer.from(segment(1))
    const heldInit = Buffer.from(init)
    const encrypted = encryptSegment(heldInit, held, cbcs, 2, 0)
    assert.deepStrictEqual(new Uint8Array(held), segment(1))
    assert.deepStrictEqual(new Uint8Array(heldInit), init)
    assert.deepStrictEqual(encrypted, encryptSegment(init, segment(1), cbcs, 2, 0))
  })

  it("refuses bytes with no moof rather than returning them unencrypted", () => {
    const mdatOnly = new Uint8Array([0, 0, 0, 16, 0x6d, 0x64, 0x61, 0x74, 1, 2, 3, 4, 5, 6, 7, 8])
    assert.throws(() => encryptSegment(init, mdatOnly, cbcs, 1, 0), MalformedInputError)
    assert.throws(() => encryptSegment(init, new Uint8Array(16), cenc, 1, 0), MalformedInputError)
  })

  it("gives a cenc segment its own counter window, wherever in the stream it is requested", () => {
    const span = cenc.iv.length === 16 ? 2n ** 64n : 2n ** 32n
    for (const n of [1, 2, 7]) {
      const ivs = counters(encryptSegment(init, segment(0), cenc, n, 0), cenc.iv.length)
      assert.isAbove(ivs.length, 1, `segment ${n} carries an IV per sample`)
      assert.isTrue(
        ivs.every((counter) => counter >= BigInt(n) * span && counter < BigInt(n + 1) * span),
        `segment ${n} sits in [${BigInt(n) * span}, ${BigInt(n + 1) * span}), not at ${ivs[0]}`
      )
    }
  })

  it("leaves cbcs to the constant IV of its tenc: the same segment at any index is the same bytes", () => {
    const bytes = [1, 2, 7].map((n) => encryptSegment(init, segment(0), cbcs, n, 0))
    for (const encrypted of bytes) assert.deepStrictEqual(encrypted, bytes[0]!)
    assert.notDeepEqual(encryptSegment(init, segment(0), cenc, 1, 0), encryptSegment(init, segment(0), cenc, 2, 0))
  })

  it("holds two cenc segments apart: no IV of segment 1 reaches segment 2", () => {
    const one = counters(encryptSegment(init, segment(0), cenc, 1, 0), cenc.iv.length)
    const two = counters(encryptSegment(init, segment(1), cenc, 2, 0), cenc.iv.length)
    assert.isTrue(one[one.length - 1]! < two[0]!, `segment 1 runs to ${one[one.length - 1]}, segment 2 starts at ${two[0]}`)
    assert.isTrue(one.every((counter, at) => at === 0 || counter > one[at - 1]!), "IVs count up within a segment")
  })

  it("states periods contiguous in seconds contiguously in the track's own timescale, leaving no tick unkeyed", () => {
    const tick = 1 / 12800
    const rotating: Protection = {
      ...cenc,
      keys: [{
        trackId: 1,
        kid,
        key,
        periods: [
          { kid, key, start: 0, duration: 1.4 * tick },
          { kid, key, start: 1.4 * tick, duration: 1.4 * tick },
          { kid, key, start: 2.8 * tick, duration: 100 }
        ]
      }]
    }
    assert.isAbove(encryptSegment(init, segment(0), rotating, 1, 0).length, 0)
  })

  it("refuses periods stated by segment, which it has no descriptor to place", () => {
    const bySegment: Protection = { ...cenc, keys: [{ trackId: 1, kid, key, periods: [{ kid, key, segment: 1 }] }] }
    for (const run of [() => encryptSegment(init, segment(0), bySegment, 1, 0), () => encryptInit(init, bySegment)]) {
      assert.include(keyErrorOf(run).error, "by segment")
    }
  })

  it("refuses a protection that holds no key for the track the init declares", () => {
    const other: Protection = { ...cenc, keys: [{ trackId: 9, kid, key }, { trackId: 8, kid, key }] }
    for (const run of [() => encryptSegment(init, segment(0), other, 1, 0), () => encryptInit(init, other)]) {
      assert.include(keyErrorOf(run).error, "track 1")
    }
  })
})

describe("encryptedLayout", () => {
  it("measures every chunk where encryptSegment puts it, under cenc and cbcs", () => {
    for (const protection of [cenc, cbcs]) {
      for (const n of [1, 7]) {
        const layout = encryptedLayout(init, segment(0), protection, n, 0)
        assert.isAbove(layout.length, 0)
        assert.deepStrictEqual(layout, chunksOf(encryptSegment(init, segment(0), protection, n, 0), init), `${protection.scheme} segment ${n}`)
      }
    }
  })
})

/** PlayReady names a kid as a GUID, whose first three fields are little-endian. */
const guidOf = (id: Uint8Array) => Uint8Array.from([id[3]!, id[2]!, id[1]!, id[0]!, id[5]!, id[4]!, id[7]!, id[6]!, ...id.subarray(8)])

const psshIn = (bytes: Uint8Array) => {
  const moov = [...iterateIsobmffBoxes(bytes)].find(({ type }) => type === "moov")!
  return [...iterateIsobmffBoxes(bytes, moov.start + moov.headerSize, moov.start + moov.size)]
    .filter(({ type }) => type === "pssh")
    .map(({ size, start }) => bytes.subarray(start, start + size))
}

describe("encryptInit", () => {
  it("writes one pssh per signalled system into the moov, naming the system and the kid, and none for fairplay", () => {
    for (const scheme of ["cenc", "cbcs"] as const) {
      const protection = staticProtection({ scheme, kid, key, systems: ["clearkey", "widevine", "playready", "fairplay"] })
      const boxes = psshIn(encryptInit(init, protection))
      assert.deepStrictEqual(boxes.map((box) => parsePsshBoxContents(box.subarray(psshContentsOffset(box))).systemId), [
        SYSTEM_ID.clearkey.replaceAll("-", ""),
        SYSTEM_ID.widevine.replaceAll("-", ""),
        SYSTEM_ID.playready.replaceAll("-", "")
      ])
      const [clearkey, widevine, playready] = boxes
      assert.deepStrictEqual(parsePsshBoxContents(clearkey!.subarray(psshContentsOffset(clearkey!))).keyIds, [hexOf(kid)])
      assert.include(hexOf(widevine!), hexOf(kid))
      assert.include(new TextDecoder("utf-16le").decode(playready!), Buffer.from(guidOf(kid)).toString("base64"))
      assert.deepStrictEqual(boxes, protection.systems.flatMap((system) => system.pssh ?? []), "the init carries the pssh the manifest is written from")
    }
  })

  it("writes no pssh when the protection signals no system", () => {
    assert.lengthOf(psshIn(encryptInit(init, staticProtection({ scheme: "cbcs", kid, key, systems: [] }))), 0)
  })
})
