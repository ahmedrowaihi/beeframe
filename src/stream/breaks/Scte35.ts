import { type Cue, encodeCue, ticks } from "beeframe/scte35"
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import type { BreakPlan } from "./Plan.ts"

/**
 * How a cue becomes a splice_info_section's bytes: `framedCorrectly`, or the testing tool's own framing over it.
 * @internal
 */
export type Frame = (cue: Cue) => Uint8Array

/** @internal */
export const framedCorrectly: Frame = (cue) => encodeCue(cue, {})

/** One ad break's sections, in seconds: `start` is the upstream sample time at the splice (`null`: splice_immediate), `back` how long after it upstream resumes, once known. */
export interface BreakCue {
  readonly id: number
  readonly start: number | null
  readonly planned: number
  readonly back: number | null
}

export interface BreakSections {
  readonly out: Uint8Array
  readonly in: Uint8Array | null
}

/**
 * OUT at ticks(start) with the planned duration and auto-return, IN at ticks(start + back) without one; both immediate without `start`.
 * @internal
 */
export const breakSectionsOf = ({ scte35: { command } }: BreakPlan, frame: Frame, { back, id, planned, start }: BreakCue): BreakSections => {
  const inPts = start === null || back === null ? null : ticks(start + back)
  return {
    out: frame({ command, id, out: true, pts: start === null ? null : ticks(start), duration: Math.round(planned * TICKS_PER_SECOND) }),
    in: back === null ? null : frame({ command, id, out: false, pts: inPts, duration: null })
  }
}
