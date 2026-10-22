import { encodeCue } from "beeframe/scte35"
import { PTS_WRAP } from "beeframe/base/Numbers"
import type { Playlist } from "beeframe/breaks/Hls"
import { type PlaylistStitching, type Stitched, stitchFramed } from "beeframe/breaks/HlsStitch"
import type { BreakPlan } from "beeframe/breaks/Plan"
import { type BreakCue, type BreakSections, breakSectionsOf, type Frame } from "beeframe/breaks/Scte35"
import type { Fault } from "beeframe/spec/media/Spec"

type Scte35Fault = Extract<Fault, { readonly kind: "scte35-bad-crc" | "scte35-pts-wrap" }>

/** The sections a scenario asks to be wrong on purpose: a broken `CRC_32`, or a `pts_time` that wraps once adjusted. */
export interface CueFlaws {
  readonly badCrc: boolean
  readonly ptsWrap: boolean
}

export const isScte35Fault = (fault: Fault): fault is Scte35Fault => fault.kind === "scte35-bad-crc" || fault.kind === "scte35-pts-wrap"

/** What the scenario's SCTE-35 faults do to every section a break writes. */
export const cueFlawsOf = (faults: ReadonlyArray<Fault>): CueFlaws => ({
  badCrc: faults.some(({ kind }) => kind === "scte35-bad-crc"),
  ptsWrap: faults.some(({ kind }) => kind === "scte35-pts-wrap")
})

/** @internal */
export const framedWith = ({ badCrc, ptsWrap }: CueFlaws): Frame => (cue) =>
  encodeCue(cue, { badCrc, ptsAdjustment: cue.pts !== null && ptsWrap ? (PTS_WRAP - cue.pts) % PTS_WRAP : 0 })

/** `breakSectionsOf` with each section shaped by `flaws`. */
export const flawedSectionsOf = (plan: BreakPlan, flaws: CueFlaws, cue: BreakCue): BreakSections => breakSectionsOf(plan, framedWith(flaws), cue)

/** `stitchMediaPlaylist` with each section shaped by `flaws`. */
export const flawedMediaPlaylist = (playlist: Playlist, stitching: PlaylistStitching, flaws: CueFlaws): Stitched =>
  stitchFramed(playlist, stitching, framedWith(flaws))
