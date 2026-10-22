import { queryTextOf } from "beeframe/base/Uri"
import { beyondReach, type Directive, directiveOf, heldUntil, holdReload, HOLD_TARGETS, notADirective, notInTime, type PlaylistEdge, queryOf, reloadStateOf } from "beeframe/http/Reload"
import { type Clock, type Gen, run } from "beeframe/gen/Gen"
import { BadQuery, PartIncomplete, ReloadUnavailable, SegmentIncomplete } from "../Errors.ts"

/** What one poll of a held reload read: the window to respond from, and the numbers a playlist of it would state. */
export interface BlockingReload<W> {
  readonly window: W
  /** `undefined` when the channel holds no such rendition, or nothing of it listed or being written: nothing a reload can wait for. */
  readonly playlist: {
    readonly edge: PlaylistEdge
    /** The segment being written, whose parts `edge.trailingParts` counts; `null` when none is. */
    readonly writingAt: number | null
    readonly target: number
  } | undefined
}

/**
 * A request's delivery directive, read once from its path, and the query that named it.
 *
 * @internal
 */
export interface Directed {
  readonly directive: Directive | "invalid" | null
  readonly named: string
}

/** @internal */
export const directedOf = (path: string): Directed => ({ directive: directiveOf(queryOf(path)), named: queryTextOf(path) })

const stateOf = (playlist: NonNullable<BlockingReload<unknown>["playlist"]>, directive: Directive) =>
  reloadStateOf(playlist.edge, directive, directive.msn === playlist.writingAt ? playlist.edge.trailingParts : 0)

/**
 * RFC 8216bis 6.2.5.2: a reload naming what has not arrived is held, and refused after three target durations.
 *
 * Responds with the window the last poll read, so a held reload and its response cost one read. `undefined`
 * is a request that named no directive, which is not held at all and reads nothing.
 *
 * Like every live wait here (a hinted part, a growing segment's body), it polls through http's `heldUntil` rather than
 * subscribes: a live source is all two instances share, and a push another instance took has to reach this reader.
 *
 * @internal
 */
export function* heldReload<W, E>(
  { directive, named }: Directed,
  read: () => Gen<BlockingReload<W>, E>,
  pollMs: number,
  clock: Clock
): Gen<W | undefined, E | BadQuery | ReloadUnavailable> {
  if (directive === null) return undefined
  if (directive === "invalid") return yield* new BadQuery({ error: notADirective(named) })
  const held = yield* holdReload(
    read,
    ({ playlist }) => (playlist === undefined ? undefined : { state: stateOf(playlist, directive), targetSeconds: playlist.target }),
    pollMs,
    clock
  )
  if (held.verdict === "beyond-reach") return yield* new BadQuery({ error: beyondReach(named) })
  if (held.verdict === "not-in-time") return yield* new ReloadUnavailable({ error: notInTime(named) })
  return held.window.window
}

/** What one poll for a hinted part read: the part once it has landed, the target to wait against while it has not, or `undefined` once it never will. */
export type PartWait<A> = { readonly landed: A } | { readonly target: number } | undefined

/**
 * A preload hint names a part before it exists, so a request for it is held until the part lands, and
 * refused after three target durations. `undefined` is a part that stopped being hinted without landing.
 *
 * @internal
 */
export function* heldPart<A, E>(what: string, read: () => Gen<PartWait<A>, E>, pollMs: number, clock: Clock): Gen<A | undefined, E | PartIncomplete> {
  const held = yield* heldUntil(function*() {
    const landing = yield* read()
    if (landing === undefined) return { ended: undefined }
    return "landed" in landing ? { ended: landing.landed } : { targetSeconds: landing.target }
  }, clock.now(), pollMs, clock)
  if (held === undefined) return yield* new PartIncomplete({ error: `${what} did not land within ${HOLD_TARGETS} target durations.` })
  return held.ended
}

/** What one poll of a growing segment read: the bytes stored so far, and whether a publisher is still adding to them. */
export interface GrowingSegment {
  readonly bytes: Uint8Array
  readonly writing: boolean
  /** The channel's target duration; three of them is how long a body waits for its segment to complete. */
  readonly target: number
}

/**
 * The body of a segment that is still being written: whatever is stored goes out at once, and each poll
 * sends what landed since.
 *
 * Status 200 is sent before this runs, so a segment that stops being held must break the transfer and
 * never end it — a prefix delivered as the whole segment is a decode failure a player cannot attribute.
 * A poll reading `undefined` is exactly that case, and so is a poll that fails.
 *
 * @internal
 */
export const growingBody = <E>(
  what: string,
  read: () => Gen<GrowingSegment | undefined, E>,
  started: number,
  pollMs: number,
  clock: Clock
): ReadableStream<Uint8Array> => {
  const cancelled = new AbortController()
  let sent = 0
  function* next(): Gen<{ readonly piece: Uint8Array; readonly done: boolean }, E | SegmentIncomplete> {
    const held = yield* heldUntil(function*() {
      const grown = yield* read()
      if (grown === undefined) return yield* new SegmentIncomplete({ error: `${what} stopped being held while its body was still being sent.` })
      const piece = grown.bytes.subarray(sent)
      if (!grown.writing || piece.length > 0) return { ended: { piece, done: !grown.writing } }
      return { targetSeconds: grown.target }
    }, started, pollMs, clock)
    if (held === undefined) return yield* new SegmentIncomplete({ error: `${what} did not complete within ${HOLD_TARGETS} target durations.` })
    return held.ended
  }
  return new ReadableStream<Uint8Array>({
    async pull(body) {
      const result = await run(next(), cancelled.signal)
      if (!result.ok) return body.error(result.error)
      const { done, piece } = result.value
      sent += piece.length
      if (piece.length > 0) body.enqueue(piece)
      if (done) body.close()
    },
    cancel: (reason) => cancelled.abort(reason)
  })
}
