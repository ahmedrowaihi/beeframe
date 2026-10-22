import { concat, sameBytes } from "beeframe/base/Bytes"
import { err, ok, type Result } from "beeframe/base/Result"
import { type BoxRefusal, boxWalk, brandsOf, childrenOf, LAST_SEGMENT_BRAND } from "beeframe/scte35/Emsg"
import { MalformedPush, ObjectTooLarge } from "./Errors.ts"

/** The boxes that end an object: a header with its `moov`, a segment with the `mdat` holding its samples. */
const ENDS = new Set(["moov", "mdat"])

const refusalOf = ({ reason, size }: BoxRefusal, limit: number) =>
  reason === "undersize"
    ? new MalformedPush({ error: "A box states a size smaller than its own header." })
    : new ObjectTooLarge({ error: `A box states ${size} bytes, past the ${limit} an object may hold.` })

/**
 * A publisher may send one object per request or a whole track down one, and the ingest protocol says nothing about
 * which, so where an object ends is read from its boxes, not given.
 *
 * Reads whole CMAF objects out of chunks as they arrive, whatever the chunk boundaries were. `push` returns
 * the objects these bytes completed, in the order sent: a box still arriving is waited for, its chunks
 * joined once its header's size has arrived. A box stating a size smaller than its own header (zero
 * included, which would run to the end of a body that has none) is `MalformedPush`, and one stating
 * more than `limit`, or a run of whole boxes holding more, is `ObjectTooLarge`. What arrived and completed
 * nothing, a truncated object, is never published.
 */
export const splitter = (limit: number) => {
  const walk = boxWalk(() => true, limit)
  let boxes: Array<Uint8Array> = []
  let length = 0

  return {
    push: (chunk: Uint8Array): Result<ReadonlyArray<Uint8Array>, MalformedPush | ObjectTooLarge> => {
      const walked = walk.push(chunk)
      if ("refused" in walked) return err(refusalOf(walked.refused, limit))
      const objects: Array<Uint8Array> = []
      for (const { bytes, type } of walked.boxes) {
        boxes.push(bytes)
        length += bytes.length
        if (length > limit) return err(new ObjectTooLarge({ error: `More than ${limit} bytes arrived without completing an object.` }))
        if (!ENDS.has(type)) continue
        objects.push(concat(...boxes))
        boxes = []
        length = 0
      }
      return ok(objects)
    }
  }
}

/** Whether `bytes` continues what was already pushed at this key, so byte ranges already published still hold. */
export const continues = (held: Uint8Array | undefined, bytes: Uint8Array): boolean =>
  held === undefined || (held.length <= bytes.length && sameBytes(held, bytes.subarray(0, held.length)))

/**
 * Whether a segment's `styp` lists the `lmsg` brand, which DASH-IF Live Media Ingest gives the last segment
 * of a track: nothing follows it until the track is restarted with an init.
 */
export const endsTrack = (bytes: Uint8Array): boolean => childrenOf(bytes, "styp").some((styp) => brandsOf(styp).includes(LAST_SEGMENT_BRAND))
