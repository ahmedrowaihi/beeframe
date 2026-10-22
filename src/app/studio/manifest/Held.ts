import type { PlaylistFault } from "beeframe/spec/media/Spec"
import type { TrackName } from "beeframe/breaks/Hls"

export interface Copy {
  readonly text: string
  readonly faults: ReadonlyArray<PlaylistFault>
}

/** @internal */
export type StaleFault = Extract<PlaylistFault, { kind: "stale-playlist" }>

interface Hold {
  readonly fault: PlaylistFault
  /** Segment n the playlist ends at, or the last one listed when it froze. */
  readonly at: number
  readonly until: number
  /** The copy each playlist URL is held at, with the faults that shaped it. */
  readonly copies: Readonly<Record<string, Copy>>
}

/** Per track, so a variant switch neither re-freezes nor reveals what the track's hold hides. */
export interface Held {
  readonly stale: Partial<Record<TrackName, Hold | "done">>
  readonly ended: Partial<Record<TrackName, Hold>>
}

export const NOTHING_HELD: Held = { stale: {}, ended: {} }

export interface FaultedPlaylist extends Copy {
  readonly held: Held
  /** EXT-X-MEDIA-SEQUENCE minus upstream's; absent when a held copy was served. */
  readonly shift?: number
}

/** @internal */
export type Holding = NonNullable<ReturnType<typeof holdOf>["hold"]>

/** @internal */
export const changing = <D extends { readonly changed: ReadonlySet<PlaylistFault> }>(draft: D, fault: PlaylistFault): D =>
  draft.changed.has(fault) ? draft : { ...draft, changed: new Set([...draft.changed, fault]) }

/**
 * Freezes past their window become done; an ended track outranks a frozen one.
 * @internal
 */
export const holdOf = (held: Held, tracks: ReadonlyArray<TrackName>, now: number) => {
  let next = held
  for (const track of tracks) {
    const stale = next.stale[track]
    if (stale !== undefined && stale !== "done" && now >= stale.until) next = { ...next, stale: { ...next.stale, [track]: "done" } }
  }
  const ended = tracks.find((track) => next.ended[track] !== undefined)
  if (ended !== undefined) return { held: next, hold: { kind: "ended" as const, track: ended, value: next.ended[ended]! } }
  for (const track of tracks) {
    const frozen = next.stale[track]
    if (frozen !== undefined && frozen !== "done") return { held: next, hold: { kind: "stale" as const, track, value: frozen } }
  }
  return { held: next, hold: null }
}

interface Outcome extends Copy {
  /** The playlist URL a held copy is kept under. */
  readonly key: string
  readonly now: number
  readonly hold: Holding | null
  /** Whether the served copy is where the hold cuts, and so the copy to keep. */
  readonly cut: boolean
  /** Segment n the playlist ends at. */
  readonly ending: { readonly fault: PlaylistFault; readonly at: number } | null
  /** Segment n the playlist froze at. */
  readonly freeze: { readonly fault: StaleFault; readonly at: number } | null
}

/** @internal */
export const settle = (held: Held, { cut, ending, faults, freeze, hold, key, now, text }: Outcome): Copy & { readonly held: Held } => {
  if (hold !== null) {
    if (!cut) return { text, faults, held }
    const copied = { text, faults: [hold.value.fault, ...faults] }
    const kept = { ...hold.value, copies: { ...hold.value.copies, [key]: copied } }
    return { ...copied, held: { ...held, [hold.kind]: { ...held[hold.kind], [hold.track]: kept } } }
  }
  if (ending !== null) {
    const copied = { text, faults: [...faults, ending.fault] }
    const ended = { fault: ending.fault, at: ending.at, until: Infinity, copies: { [key]: copied } }
    return { ...copied, held: { ...held, ended: { ...held.ended, [ending.fault.track]: ended } } }
  }
  if (freeze !== null) {
    const copies = { [key]: { text, faults: [freeze.fault, ...faults] } }
    const frozen = { fault: freeze.fault, at: freeze.at, until: now + freeze.fault.seconds * 1000, copies }
    return { text, faults, held: { ...held, stale: { ...held.stale, [freeze.fault.track]: frozen } } }
  }
  return { text, faults, held }
}
