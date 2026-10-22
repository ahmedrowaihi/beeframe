import { EPSILON } from "beeframe/base/Numbers"
import { queryTextOf } from "beeframe/base/Uri"
import type { Clock, Gen } from "beeframe/gen/Gen"

type Query = { readonly [key: string]: string | ReadonlyArray<string> | undefined }

export interface Directive {
  readonly msn: number
  readonly part: number | null
}

const integerOf = (value: string | ReadonlyArray<string> | undefined) =>
  value === String(value) && /^\d+$/.test(value) ? Number(value) : null

/** The request's RFC 8216bis 6.2.5.2 delivery directive: `null` without one, `invalid` for `_HLS_part` alone or a non-integer. */
export const directiveOf = (query: Query): Directive | "invalid" | null => {
  const { _HLS_msn: msn, _HLS_part: part } = query
  if (msn === undefined && part === undefined) return null
  const number = integerOf(msn)
  const index = part === undefined ? null : integerOf(part)
  return number === null || (part !== undefined && index === null) ? "invalid" : { msn: number, part: index }
}

/** What 6.2.5.2 weighs a directive against: a server holding one already knows these without writing the playlist. */
export interface PlaylistEdge {
  readonly mediaSequence: number
  readonly segments: number
  readonly trailingParts: number
  readonly partTarget: number | null
}

/** RFC 8216bis 6.2.5.2: the Advance Part Limit is three parts, or three divided by a `PART-TARGET` under one second. */
const ADVANCE_PART_LIMIT = 3

/**
 * RFC 8216bis 6.2.5.2, against what a server holds before it writes the playlist: `ready` once it would
 * hold `msn` or later, `too-far` past its last segment plus two or past the Advance Part Limit.
 */
export const reloadStateOf = (edge: PlaylistEdge, { msn, part }: Directive, partCount: number): "ready" | "wait" | "too-far" => {
  const { mediaSequence, partTarget, segments, trailingParts } = edge
  const last = mediaSequence + segments - 1
  const limit = partTarget !== null && partTarget < 1 ? ADVANCE_PART_LIMIT / partTarget : ADVANCE_PART_LIMIT
  if (msn > last + 2 || (msn === last + 1 && part !== null && part - (trailingParts - 1) > limit)) return "too-far"
  const [segment, index] = part !== null && part >= partCount ? [msn + 1, 0] : [msn, part]
  if (segment <= last || (segment === last + 1 && index !== null && index < trailingParts)) return "ready"
  return "wait"
}

/** RFC 8216bis 6.2.2: an `EXT-X-PART` is removed once it is more than three target durations from the end of the playlist. */
export const retainsParts = (durations: ReadonlyArray<number>): (startsAt: number, end: number) => boolean => {
  let longest = 1
  for (const each of durations) if (each > longest) longest = each
  const keep = 3 * Math.round(longest)
  return (startsAt, end) => end - startsAt <= keep
}

/**
 * RFC 8216bis 6.2.2: a segment that leaves a playlist listing `listedSeconds` back from its edge stays available for its
 * own duration plus the playlist's. Whether the segment at `start` for `duration` seconds is still held at `edge`.
 */
export const retainsSegments = (listedSeconds: number): (start: number, duration: number, edge: number) => boolean =>
  (start, duration, edge) => start + duration + listedSeconds + duration + listedSeconds > edge + EPSILON

/** Epoch seconds `[start, end)` a live manifest lists. */
export interface ListedWindow {
  readonly start: number
  readonly end: number
}

/** The epoch seconds a listing covers: those it names, else `seconds` back from `edge`, else `null` for all of them. */
export const listedWindowOf = (
  listing: { readonly seconds: number | null; readonly within: ListedWindow | null },
  edge: number
): ListedWindow | null => listing.within ?? (listing.seconds === null ? null : { start: edge - listing.seconds, end: Number.POSITIVE_INFINITY })

/** Whether media at epoch `start` for `duration` seconds overlaps `within` by more than `EPSILON`. */
export const inWindow = (start: number, duration: number, within: ListedWindow): boolean =>
  start + duration > within.start + EPSILON && start < within.end - EPSILON

/** The query a delivery directive is read from, as a path's own query string states it. */
export const queryOf = (path: string) => {
  const params = new URLSearchParams(queryTextOf(path))
  const valueOf = (name: string) => {
    const all = params.getAll(name)
    if (all.length === 0) return undefined
    return all.length === 1 ? all[0] : all
  }
  return { _HLS_msn: valueOf("_HLS_msn"), _HLS_part: valueOf("_HLS_part") }
}

/** Milliseconds between the polls of a held reload; RFC 8216bis 6.2.5.2 leaves it to the server. */
export const HOLD_POLL = 100

/** RFC 8216bis 6.2.5.2: a reload the server cannot answer within three target durations is a 503. */
export const HOLD_TARGETS = 3

export const holdLimitMs = (targetSeconds: number): number => HOLD_TARGETS * Math.ceil(Math.max(1, targetSeconds)) * 1000

/** Parts of hold-back a playlist announces: RFC 8216bis 4.4.3.8 requires at least three. */
export const HOLD_BACK_PARTS = 3

/** `PART-HOLD-BACK`, rounded to the three decimal places a playlist carries. */
export const partHoldBack = (partTarget: number): number => Math.round(partTarget * HOLD_BACK_PARTS * 1000) / 1000

/** What one poll of a hold found: what the hold ends on, or the target duration it is still waiting against. */
export type Held<A> = { readonly ended: A } | { readonly targetSeconds: number }

/**
 * RFC 8216bis 6.2.5.2's hold: `read` every `pollMs` on `clock` until it ends, for at most `HOLD_TARGETS` target
 * durations from `started`. What it ended on, or `undefined` once the hold ran out.
 */
export function* heldUntil<A, E>(read: () => Gen<Held<A>, E>, started: number, pollMs: number, clock: Clock): Gen<{ readonly ended: A } | undefined, E> {
  for (;;) {
    const held = yield* read()
    if ("ended" in held) return held
    if (clock.now() - started > holdLimitMs(held.targetSeconds)) return undefined
    yield* clock.sleep(pollMs)
  }
}

/** What one poll's playlist holds against the directive, and the target duration its hold is measured in. */
export interface HeldPlaylist {
  readonly state: "ready" | "wait" | "too-far"
  readonly targetSeconds: number
}

/** A blocking reload's end: the window it is ready in, or why it is refused (`beyond-reach` a 400, `not-in-time` a 503). */
export type ReloadHeld<W> = { readonly verdict: "ready"; readonly window: W } | { readonly verdict: "beyond-reach" } | { readonly verdict: "not-in-time" }

/**
 * A blocking reload held by `heldUntil` until the playlist `playlistOf` finds in a window holds what was named. A
 * window with no playlist (`undefined`) holds nothing a reload can wait for, and is `ready`.
 */
export function* holdReload<W, E>(
  read: () => Gen<W, E>,
  playlistOf: (window: W) => HeldPlaylist | undefined,
  pollMs: number,
  clock: Clock
): Gen<ReloadHeld<W>, E> {
  const held = yield* heldUntil(function*(): Gen<Held<ReloadHeld<W>>, E> {
    const window = yield* read()
    const playlist = playlistOf(window)
    if (playlist === undefined || playlist.state === "ready") return { ended: { verdict: "ready", window } }
    if (playlist.state === "too-far") return { ended: { verdict: "beyond-reach" } }
    return { targetSeconds: playlist.targetSeconds }
  }, clock.now(), pollMs, clock)
  return held?.ended ?? { verdict: "not-in-time" }
}

/** What a held reload tells a client; how it is carried is the caller's. */
export const notADirective = (named: string): string => `${named} is not a delivery directive this playlist accepts.`

export const beyondReach = (named: string): string => `${named} is further ahead than this playlist can reach.`

export const notInTime = (named: string): string => `${named} did not become available within ${HOLD_TARGETS} target durations.`
