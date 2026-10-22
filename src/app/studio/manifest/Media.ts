import { iterateIsobmffBoxes } from "mediabunny"

/**
 * Faults inside a segment's own boxes, where a playlist fault cannot reach.
 *
 * A player takes composition order from the media, never from a manifest, so the only way to test what
 * it does with the wrong order is to write the wrong order into the samples.
 */

/** ISO/IEC 14496-12 8.8.8.1: `tr_flags` bit, set when each entry carries a `sample_composition_time_offset`. */
const COMPOSITION_OFFSETS_PRESENT = 0x000800
const DURATION_PRESENT = 0x000100
const SIZE_PRESENT = 0x000200
const FLAGS_PRESENT = 0x000400

const ENTRY_FIELDS = [DURATION_PRESENT, SIZE_PRESENT, FLAGS_PRESENT] as const

/**
 * The same segment with every sample's composition offset zeroed, so its presentation times are its
 * decode times and a player shows each group of pictures in the order it was coded rather than the
 * order it was shot — B and P frames swapped, which reads as motion going briefly backwards.
 *
 * This is what a packager does when it decides a stream's reorder depth once and a later segment
 * disagrees. Written in place: an offset is a fixed-width field, so no box length changes and nothing
 * downstream of the edit moves. Version 1 states the offset signed; zero is zero either way.
 */
export const inDecodeOrder = (segment: Uint8Array): Uint8Array => {
  const bytes = segment.slice()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (const trun of trunsIn(bytes)) {
    const version = view.getUint8(trun)
    const flags = (view.getUint8(trun + 1) << 16) | (view.getUint8(trun + 2) << 8) | view.getUint8(trun + 3)
    if ((flags & COMPOSITION_OFFSETS_PRESENT) === 0) continue
    const count = view.getUint32(trun + 4)
    let at = trun + 8
    if ((flags & 0x000001) !== 0) at += 4
    if ((flags & 0x000004) !== 0) at += 4
    const before = 4 * ENTRY_FIELDS.filter((field) => (flags & field) !== 0).length
    const entry = before + 4
    for (let n = 0; n < count; n++) {
      const offset = at + n * entry + before
      if (offset + 4 > bytes.byteLength) break
      if (version === 0) view.setUint32(offset, 0)
      else view.setInt32(offset, 0)
    }
  }
  return bytes
}

/** Where each `trun`'s version-and-flags word begins, which is the first byte of its payload. */
const trunsIn = (bytes: Uint8Array): ReadonlyArray<number> => {
  const found: Array<number> = []
  const walk = (from: number, to: number) => {
    for (const box of iterateIsobmffBoxes(bytes, from, to)) {
      if (box.type === "trun") found.push(box.start + box.headerSize)
      else if (box.type === "moof" || box.type === "traf") walk(box.start + box.headerSize, box.start + box.size)
    }
  }
  walk(0, bytes.byteLength)
  return found
}
