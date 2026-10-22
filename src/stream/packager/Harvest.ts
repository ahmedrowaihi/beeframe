import { EPSILON } from "beeframe/base/Numbers"
import { sameBytes } from "beeframe/base/Bytes"
import { TaggedError } from "beeframe/gen/Gen"
import { serializeManifest } from "mediabunny"
import { ONE_PERIOD, type SegmentIndex, type TimedEvent } from "./Engine.ts"
import type { LiveChannel, LiveSource } from "./LiveSource.ts"
import { durationOf, MANIFESTS, manifestOf, PLAIN_MANIFEST, SERVE_NAMING } from "./Manifest.ts"

/** The range asked for is no range, or a longer one than the harvest allows. */
export class InvalidHarvestRange extends TaggedError("InvalidHarvestRange")<{ readonly error: string }> {}

/** Some rendition holds no segment at one end of the range, or let one go while it was being copied. */
export class HarvestOutsideWindow extends TaggedError("HarvestOutsideWindow")<{ readonly error: string }> {}

/** A day of a channel, which is about forty thousand two-second segments a rendition listed in one MPD. */
export const HARVEST_MAX_SECONDS = 24 * 60 * 60

/** Objects read and written at a time: a store's round trips overlap, and a day's harvest stays bounded in memory. */
const AT_ONCE = 8

export interface HarvestOptions {
  readonly live: LiveSource
  readonly from: Date
  readonly to: Date
  readonly maxSeconds: number
  /** Where the host keeps each object, by its path relative to the harvest's `manifest.mpd`, which is written last: its presence means the rest is there. */
  readonly write: (path: string, bytes: Uint8Array) => Promise<void>
  readonly signal: AbortSignal
}

export interface Harvested {
  readonly manifest: string
  /** The wall clock the VOD's time 0 shows: the start of the first segment harvested. */
  readonly startsAt: Date
  readonly duration: number
  /** What the publisher signalled within the range, SCTE-35 among it, on the VOD's own timeline. */
  readonly events: ReadonlyArray<TimedEvent>
}

const heldBy = (channel: LiveChannel, from: number, to: number) => {
  const zero = channel.edge.availabilityStartTime / 1000
  return channel.index.renditions.every(({ segments }) => {
    const [first, last] = [segments[0], segments.at(-1)]
    return first !== undefined && last !== undefined && zero + first.start <= from + EPSILON && zero + last.start + last.duration >= to - EPSILON
  })
}

/** Where a live Period lands on the VOD's timeline: the seconds it moves by, and where it opens. */
interface Moved {
  readonly by: number
  readonly opens: number
}

/**
 * Each live Period's move onto a timeline that starts at the first segment, every later Period opening where the one
 * before it ends: the wall clock an encoder was down for is no part of a VOD.
 */
const movesOf = (index: SegmentIndex, base: number): ReadonlyMap<number, Moved> => {
  const segments = index.renditions.flatMap((rendition) => rendition.segments)
  const starts = [...new Set(segments.map(({ period }) => (period ?? ONE_PERIOD).start))].sort((a, b) => a - b)
  const moves = new Map<number, Moved>()
  let ends = 0
  for (const start of starts) {
    const opens = ends
    const by = moves.size === 0 ? -base : opens - start
    moves.set(start, { by, opens })
    ends = Math.max(...segments.filter(({ period }) => (period ?? ONE_PERIOD).start === start).map((segment) => segment.start + segment.duration + by))
  }
  return moves
}

/** The live Period an instant of the channel's timeline falls in: the last to open at or before it, else the first. */
const movedAt = (moves: ReadonlyMap<number, Moved>, start: number): Moved => {
  const starts = [...moves.keys()]
  return moves.get(starts.findLast((each) => each <= start + EPSILON) ?? starts[0]!)!
}

/**
 * Every segment keeps its own sample times, which the moved Period's `@presentationTimeOffset` places, and the init
 * its Period opened unless every Period of its rendition opened the same one.
 */
const rebased = (index: SegmentIndex, moves: ReadonlyMap<number, Moved>, oneInit: ReadonlySet<string>): SegmentIndex => ({
  stream: index.stream,
  renditions: index.renditions.map((rendition) => ({
    ...rendition,
    segments: rendition.segments.map((segment) => {
      const period = segment.period ?? ONE_PERIOD
      const { by, opens } = moves.get(period.start)!
      return { ...segment, start: segment.start + by, period: { start: opens, offset: period.offset + by, init: oneInit.has(rendition.id) ? undefined : period.init } }
    })
  }))
})


const unheld = (what: string) => new HarvestOutsideWindow({ error: `${what} left the window while it was harvested.` })

/**
 * A range of a live source written as a VOD, MediaPackage's harvest job: the init and every whole segment overlapping
 * `[from, to)` of each rendition, byte for byte as the window holds them, then a static MPD over them, through the
 * host's `write`. The host serves it as a stream whose source is `{ upstream }` at the MPD's URL, and the origin
 * derives the rest — HLS, DASH, encryption, MPEG-TS, filters and windows — as for any upstream.
 *
 * A segment is never cut: it opens on a key frame and keeps the bytes the live stream served, so the VOD covers the
 * range and a little either side. A Period the publisher opened in the range stays a Period, and a failover is one
 * timeline already. A rendition whose Periods all open the same init bytes is written under that one init, which an
 * `upstream` requires; otherwise each Period keeps its own. Signals stay in the segments as they were pushed, and the MPD states none: a VOD player has no
 * live splice to act on, so `events` hands them to the host, whose `breaks` places an ad a player can play.
 *
 * Rejects with `InvalidHarvestRange`, `HarvestOutsideWindow`, the source's own failure, or what `write` threw.
 */
export const harvest = async (options: HarvestOptions): Promise<Harvested> => {
  const { from, live, maxSeconds, signal, to, write } = options
  const [start, end] = [from.getTime() / 1000, to.getTime() / 1000]
  if (!(end > start)) throw new InvalidHarvestRange({ error: `[${from.toISOString()}, ${to.toISOString()}) is not a range.` })
  if (end - start > maxSeconds) throw new InvalidHarvestRange({ error: `${end - start} s is longer than the ${maxSeconds} s a harvest may take.` })
  signal.throwIfAborted()
  const window = await live.latestWindow()
  const channel = window.listed({ seconds: null, within: { start, end } })
  if (channel === undefined || !heldBy(channel, start, end)) {
    throw new HarvestOutsideWindow({ error: `The window does not hold every rendition from ${from.toISOString()} to ${to.toISOString()}.` })
  }
  const bytesAt = async (key: string | undefined, what: string) => {
    const bytes = key === undefined ? undefined : await live.bytesOf(key)
    if (bytes === undefined) throw unheld(what)
    return bytes
  }
  const inits = await Promise.all(channel.index.renditions.map(({ id, segments }) =>
    Promise.all([...new Set(segments.map(({ period }) => period?.init))].map(async (init) =>
      ({ id, init, bytes: await bytesAt(channel.initKeyOf(id, init), `The init of ${id}`) })))))
  const oneInit = new Set(inits.filter((each) => each.every(({ bytes }) => sameBytes(bytes, each[0]!.bytes))).map((each) => each[0]!.id))
  for (const { bytes, id, init } of inits.flatMap((each) => (oneInit.has(each[0]!.id) ? [{ ...each[0]!, init: undefined }] : each))) {
    await write(SERVE_NAMING.init(id, init), bytes)
  }
  const segments = channel.index.renditions.flatMap(({ id, segments }) =>
    segments.map(({ n }) => ({ path: SERVE_NAMING.segment(id, n, "m4s"), key: channel.keyOf(id, n), what: `Segment ${n} of ${id}` })))
  for (let at = 0; at < segments.length; at += AT_ONCE) {
    signal.throwIfAborted()
    await Promise.all(segments.slice(at, at + AT_ONCE).map(async ({ key, path, what }) => write(path, await bytesAt(key, what))))
  }
  const base = Math.min(...channel.index.renditions.map(({ segments }) => segments[0]!.start))
  const moves = movesOf(channel.index, base)
  const vod = rebased(channel.index, moves, oneInit)
  signal.throwIfAborted()
  await write(MANIFESTS.dash, new TextEncoder().encode(serializeManifest(manifestOf(vod, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))))
  return {
    manifest: MANIFESTS.dash,
    startsAt: new Date(channel.edge.availabilityStartTime + base * 1000),
    duration: durationOf(vod),
    events: (channel.index.events ?? []).map((event) => ({ ...event, start: event.start + movedAt(moves, event.start).by }))
  }
}
