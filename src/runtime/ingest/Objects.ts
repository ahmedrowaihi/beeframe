import { concat, sameBytes } from "beeframe/base/Bytes"
import { getSegmentTrackIds, iterateIsobmffBoxes } from "mediabunny"
import { boxWalk, LAST_SEGMENT_BRAND } from "beeframe/scte35/Emsg"
import { MalformedPush, ObjectTooLarge } from "./Errors.ts"

/** The boxes that end an object: a header with its `moov`, a segment with the `mdat` holding its samples. */
const ENDS = new Set(["moov", "mdat"])

/**
 * A publisher may send one object per request or a whole track down one, and the ingest protocol says nothing about
 * which, so where an object ends is read from its boxes, not given.
 *
 * Reads whole CMAF objects out of chunks as they arrive, whatever the chunk boundaries were. `push` returns
 * the objects these bytes completed, in the order sent: a box still arriving is waited for, its chunks
 * joined once its header's size has arrived. A box stating a size smaller than its own header (zero
 * included, which would run to the end of a body that has none) throws `MalformedPush`, and one stating
 * more than `limit`, or a run of whole boxes holding more, throws `ObjectTooLarge`. What arrived and completed
 * nothing, a truncated object, is never published.
 */
export const splitter = (limit: number) => {
  const walk = boxWalk(() => true, limit, ({ reason, size }) => {
    if (reason === "undersize") throw new MalformedPush({ error: "A box states a size smaller than its own header." })
    throw new ObjectTooLarge({ error: `A box states ${size} bytes, past the ${limit} an object may hold.` })
  })
  let boxes: Array<Uint8Array> = []
  let length = 0

  return {
    push: (chunk: Uint8Array): ReadonlyArray<Uint8Array> => {
      const objects: Array<Uint8Array> = []
      for (const { bytes, type } of walk.push(chunk)) {
        boxes.push(bytes)
        length += bytes.length
        if (length > limit) throw new ObjectTooLarge({ error: `More than ${limit} bytes arrived without completing an object.` })
        if (!ENDS.has(type)) continue
        objects.push(concat(...boxes))
        boxes = []
        length = 0
      }
      return objects
    }
  }
}

/** Whether `bytes` continues what was already pushed at this key, so byte ranges already published still hold. */
export const continues = (held: Uint8Array | undefined, bytes: Uint8Array): boolean =>
  held === undefined || (held.length <= bytes.length && sameBytes(held, bytes.subarray(0, held.length)))

/**
 * The track a segment states in its `tfhd`, which the ingest protocol makes the authority over the path's
 * name; `undefined` for an init, which states none. Bytes that do not parse throw mediabunny's `MalformedInputError`.
 */
export const trackIdOf = (bytes: Uint8Array): number | undefined => getSegmentTrackIds(bytes)[0]

/**
 * Whether a segment's `styp` lists the `lmsg` brand, which DASH-IF Live Media Ingest gives the last segment
 * of a track: nothing follows it until the track is restarted with an init. Bytes that do not parse throw mediabunny's `MalformedInputError`.
 */
export const endsTrack = (bytes: Uint8Array): boolean => {
  for (const box of iterateIsobmffBoxes(bytes)) {
    if (box.type === "moof") return false
    if (box.type !== "styp") continue
    const brands = new TextDecoder().decode(bytes.subarray(box.start + box.headerSize, box.start + box.size))
    return [brands.slice(0, 4), ...brands.slice(8).match(/.{4}/g) ?? []].includes(LAST_SEGMENT_BRAND)
  }
  return false
}
