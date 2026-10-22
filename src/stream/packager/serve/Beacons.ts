import type { Fetch } from "../Fetch.ts"
import type { Beacon } from "../Breaks.ts"
import type { SegmentIndex } from "../Engine.ts"
import type { Bounded } from "beeframe/base/Bounded"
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
 * are sent.
 *
 * @internal
 */
export interface BeaconState {
  readonly config: { readonly fetch: Fetch }
  readonly sent: Bounded<string, true>
  readonly sending: Map<string, Promise<void>>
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
  { config: { fetch }, sending, sent }: BeaconState,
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
  if (urls.length === 0) return
  const headers = new Headers()
  if (userAgent !== undefined) headers.set("x-device-user-agent", userAgent)
  if (forwardedFor !== undefined) headers.set("x-device-ip", forwardedFor)
  const before = sending.get(session)
  const done = (async () => {
    await before
    for (const url of urls) {
      try {
        const response = await fetch(new Request(url, { headers }))
        await response.body?.cancel()
        if (!response.ok) throw new Error(`${url} responded ${response.status}`)
      } catch (cause) {
        console.warn(`origin ${name}: a tracking beacon was not sent`, cause)
      }
    }
  })()
  sending.set(session, done)
  void done.finally(() => {
    if (sending.get(session) === done) sending.delete(session)
  })
}
