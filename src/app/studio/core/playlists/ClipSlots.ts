import { concat } from "beeframe/base/Bytes"
import { removeIsobmffBoxes, renumberFragments, setSegmentDecodeTime } from "mediabunny"

/** Clip pieces without `styp`/`sidx`, each re-timed to its seconds and given its `mfhd` sequence number (ISO/IEC 14496-12 8.8.5). */
export const clipSlotBytes = (
  pieces: ReadonlyArray<{ readonly bytes: Uint8Array; readonly seconds: number; readonly sequence: number }>,
  timescaleOf: (trackId: number) => number | undefined
): Uint8Array =>
  concat(...pieces.map(({ bytes, seconds, sequence }) =>
    renumberFragments(setSegmentDecodeTime(removeIsobmffBoxes(bytes, ["styp", "sidx"]), seconds, timescaleOf), () => sequence)
  ))
