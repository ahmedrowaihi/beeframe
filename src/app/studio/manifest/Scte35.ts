import { encodeCue, ptsAdjustmentTo, withPtsAdjustment } from "beeframe/scte35"
import type { Playlist } from "beeframe/breaks/Hls"
import { type PlaylistStitching, type Stitched, stitchFramed } from "beeframe/breaks/HlsStitch"
import type { BreakPlan } from "beeframe/breaks/Plan"
import { type BreakCue, type BreakSections, breakSectionsOf, type Frame } from "beeframe/breaks/Scte35"
import type { Fault } from "beeframe/spec/media/Spec"

/** The sections a scenario asks to be wrong on purpose: a broken `CRC_32`, or a `pts_time` that wraps once adjusted. */
export interface CueFlaws {
  readonly badCrc: boolean
  readonly ptsWrap: boolean
}

/** What the scenario's SCTE-35 faults do to every section a break writes. */
export const cueFlawsOf = (faults: ReadonlyArray<Fault>): CueFlaws => ({
  badCrc: faults.some(({ kind }) => kind === "scte35-bad-crc"),
  ptsWrap: faults.some(({ kind }) => kind === "scte35-pts-wrap")
})

/** @internal */
export const framedWith = ({ badCrc, ptsWrap }: CueFlaws): Frame => (cue) => {
  const section = withPtsAdjustment(encodeCue(cue), cue.pts !== null && ptsWrap ? ptsAdjustmentTo(cue.pts, 0) : 0)
  return badCrc ? section.map((byte, at) => (at < section.length - 4 ? byte : byte ^ 0xff)) : section
}

/** `breakSectionsOf` with each section shaped by `flaws`. */
export const flawedSectionsOf = (plan: BreakPlan, flaws: CueFlaws, cue: BreakCue): BreakSections => breakSectionsOf(plan, framedWith(flaws), cue)

/** `stitchMediaPlaylist` with each section shaped by `flaws`. */
export const flawedMediaPlaylist = (playlist: Playlist, stitching: PlaylistStitching, flaws: CueFlaws): Stitched =>
  stitchFramed(playlist, stitching, framedWith(flaws))
