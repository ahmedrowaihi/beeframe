import type { Fetch } from "../Fetch.ts"
import type { Beacon } from "../Breaks.ts"
import type { SegmentIndex } from "../Engine.ts"
import type { Bounded } from "beeframe/base/Bounded"
import { attempt, type Gen, run, tryWait, wait } from "beeframe/gen/Gen"
import type { RequestHeaders } from "./Request.ts"

/** Which beacons, by their index, segment `n` of a rendition plays: those whose second it covers, and at the last segment those past the end. */
const crossedBy = (beacons: ReadonlyArray<Beacon>, index: SegmentIndex, rendition: string, n: number): ReadonlyArray<number> => {
  const segments = index.renditions.find(({ id }) => id === rendition)?.segments ?? []
  const segment = segments.find((each) => each.n === n)
  if (segment === undefined) return []
  const last = segment === segments.at(-1)
  return beacons.flatMap(({ at }, beacon) =>
    at >= segment.start && (at < segment.start + segment.duration || last) ? [beacon] : [])
}

/**
 * What one instance remembers of the beacons it sent: which session sent which, and per session when the ones in flight
 * are sent. `closing` ends every send still running, which `beaconsClosed` waits for.
 *
 * @internal
 */
export interface BeaconState {
  readonly config: { readonly fetch: Fetch }
  readonly sent: Bounded<string, true>
  readonly sending: Map<string, Promise<void>>
  readonly closing: AbortController
}

function* sentTo(fetch: Fetch, name: string, url: string, headers: Headers): Gen<void> {
  const answered = yield* attempt(tryWait((signal) => fetch(new Request(url, { headers, signal })), String))
  if (!answered.ok) return console.warn(`origin ${name}: a tracking beacon to ${url} was not sent: ${answered.error}`)
  const response = answered.value
  yield* attempt(tryWait(() => response.body?.cancel(), String))
  if (!response.ok) console.warn(`origin ${name}: a tracking beacon to ${url} was answered ${response.status}`)
}

/**
 * Each beacon segment `n` of `rendition` crosses that this session has not yet sent, sent detached so the
 * segment never waits on an ad server, every URL through the deployment's `fetch` on the viewer's behalf, a failure
 * logged and never served. Marked sent before it goes, so two renditions' segments of the same second count once, and
 * sent after the session's earlier beacons have been, so an ad server sees a viewer's events in the order they played.
 *
 * @internal
 */
export const beaconsSent = (
  { closing, config: { fetch }, sending, sent }: BeaconState,
  name: string,
  session: string,
  beacons: ReadonlyArray<Beacon>,
  index: SegmentIndex,
  { n, rendition }: { readonly rendition: string; readonly n: number },
  { forwardedFor, userAgent }: RequestHeaders
): void => {
  const keyOf = (beacon: number) => `${session}\n${name}\n${beacon}`
  const due = crossedBy(beacons, index, rendition, n).filter((beacon) => !sent.has(keyOf(beacon)))
  for (const beacon of due) sent.set(keyOf(beacon), true)
  const urls = due.flatMap((beacon) => beacons[beacon]!.urls)
  if (urls.length === 0 || closing.signal.aborted) return
  const headers = new Headers()
  if (userAgent !== undefined) headers.set("x-device-user-agent", userAgent)
  if (forwardedFor !== undefined) headers.set("x-device-ip", forwardedFor)
  const before = sending.get(session)
  function* sentInTurn(): Gen<void> {
    if (before !== undefined) yield* wait(before)
    for (const url of urls) yield* sentTo(fetch, name, url, headers)
  }
  const done = run(sentInTurn(), closing.signal).then(() => undefined, () => undefined)
  sending.set(session, done)
  void done.finally(() => {
    if (sending.get(session) === done) sending.delete(session)
  })
}

/**
 * Ends every beacon send still running and waits for each to let go.
 *
 * @internal
 */
export const beaconsClosed = async ({ closing, sending }: BeaconState): Promise<void> => {
  closing.abort()
  await Promise.all(sending.values())
}
