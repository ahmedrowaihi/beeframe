import { bytesOfHex } from "beeframe/base/Bytes"
import { iterateIsobmffBoxes } from "mediabunny"
import type { Protection } from "../Domain.ts"
import { KeyError } from "../Errors.ts"

/** The `KeyError` a key rule rejects with; resolving, or rejecting with anything else, throws. */
export const keyErrorOf = async (got: Promise<Protection> | Protection): Promise<KeyError> => {
  try {
    await got
  } catch (error) {
    if (error instanceof KeyError) return error
    throw error
  }
  throw new Error("the key rule resolved")
}

export const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
export const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!

/** PlayReady names a kid as a GUID, whose first three fields are little-endian. */
export const guidOf = (id: Uint8Array) => Uint8Array.from([id[3]!, id[2]!, id[1]!, id[0]!, id[5]!, id[4]!, id[7]!, id[6]!, ...id.subarray(8)])

/** Every `pssh` box in an init's `moov`. */
export const psshIn = (init: Uint8Array) => {
  const moov = [...iterateIsobmffBoxes(init)].find(({ type }) => type === "moov")!
  return [...iterateIsobmffBoxes(init, moov.start + moov.headerSize, moov.start + moov.size)]
    .filter(({ type }) => type === "pssh")
    .map(({ size, start }) => init.subarray(start, start + size))
}

/** The `senc` of a segment's first track fragment, found by walking the boxes rather than the bytes. */
export const sencOf = (segment: Uint8Array) => {
  for (const moof of iterateIsobmffBoxes(segment)) {
    if (moof.type !== "moof") continue
    for (const traf of iterateIsobmffBoxes(segment, moof.start + moof.headerSize, moof.start + moof.size)) {
      if (traf.type !== "traf") continue
      for (const box of iterateIsobmffBoxes(segment, traf.start + traf.headerSize, traf.start + traf.size)) {
        if (box.type === "senc") return box
      }
    }
  }
  return undefined
}
