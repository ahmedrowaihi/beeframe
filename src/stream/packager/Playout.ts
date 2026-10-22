import { EPSILON, sum, windowDepthOf } from "beeframe/base/Numbers"
import { isRecord, isText, type Json, parseJson } from "beeframe/base/Json"
import { base64Of } from "beeframe/base/Bytes"
import { overlayIdOf } from "beeframe/breaks/Domain"
import { ASSET_PREFIX } from "beeframe/breaks/Cues"
import { type CueSegmentation, encodeCue, SCTE35_SCHEMES, type SpliceInsertNumbering, ticks } from "beeframe/scte35"
import { hostCall, type OriginFailure, SourceUnreadable, SourceUnsupported } from "./Errors.ts"
import { type Fetch } from "./Fetch.ts"
import { type Hashing, nodeHashing } from "beeframe/packager/drm/Hash"
import { type Clock, type ErrorOf, type Gen, NEVER, promised, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { type IndexedRendition, type IndexedSegment, initOf, type SegmentIndex, segmentOf, type TimedEvent } from "./Engine.ts"
import { GROWN, type GrownSource, type GrowingSource, isGrown, type LiveChannel, type LiveSource, type LiveWindow, type Listing } from "./LiveSource.ts"
import { type FinishedSource, indexesOf, indexForOf, SOURCE_CACHE_BYTES, sourceFor, sourcesOver } from "./Stream.ts"
import { PLAYLIST_BYTES } from "./Upstream.ts"

/**
 * A live event a program airs, as MediaTailor channel assembly's live source: its segments that fall wholly within the
 * `seconds` the program lasts on the wall clock, listed as they arrive, the channel cutting to it and back each at a
 * Period. `name` is its identity, which every object it serves is keyed by, so a schedule may return a new `LiveSource`
 * on every call. A segment it delivers after the program that follows has begun to air is never listed.
 */
export interface LiveProgramSource {
  readonly live: LiveSource
  readonly name: string
  readonly seconds: number
}

/** A VOD the packager reads, stated as a `Stream`'s source states one, or a live event. */
export type ProgramSource = FinishedSource | LiveProgramSource

/**
 * The SCTE-35 an avail is marked with where its slate starts, as channel assembly's ad break message: a `splice_insert`,
 * or a `time_signal` whose segmentation descriptor states `segmentation` (MediaTailor's default type is `0x30`,
 * Provider Advertisement Start) with its UPID's type and its `numbering`. A `splice_insert` states its `insert`
 * numbering (`uniqueProgramId`, `availNum`, `availsExpected`). Either lasts the avail, its event id `eventId`
 * (channel assembly's `SpliceEventId` or `SegmentationEventId`), else the avail's start (`overlayIdOf`).
 */
export type AvailSignal =
  | { readonly command: "splice_insert"; readonly eventId?: number; readonly insert?: SpliceInsertNumbering }
  | { readonly command: "time_signal"; readonly eventId?: number; readonly segmentation: CueSegmentation }

export const SPLICE_INSERT_SIGNAL: AvailSignal = { command: "splice_insert" }

/** An ad opportunity in a program: the program is cut there, and `slate` plays through it unless a stream's `breaks` replaces it. */
export interface ProgramAvail {
  /** Seconds into the program, cut at the segment boundary nearest it; at or past its end, it follows the program. */
  readonly at: number
  /** What plays when no ad does, as long as the avail lasts. */
  readonly slate: FinishedSource
  readonly signal: AvailSignal
  /**
   * Channel assembly's `AdBreakMetadata`: key/value pairs written on the avail's marker, an HLS `EXT-X-DATERANGE`'s
   * `X-<KEY>` attributes or, on enhanced markers, an `EXT-X-ASSET` on its opening segment.
   */
  readonly metadata?: Readonly<Record<string, string>>
}

export interface Program {
  readonly source: ProgramSource
  /** When it starts, or when the program before it ends if that is later; `null` follows the one before. The first states one. */
  readonly start: Date | null
  /** A live program's are its own SCTE-35 signals, carried onto the channel with its ID3: it refuses avails. */
  readonly avails: ReadonlyArray<ProgramAvail>
  /**
   * The seconds of a VOD program that air, as channel assembly's clip range: cut at the segment boundaries nearest
   * `start` and `end` (`null` for its end), its avails' `at` measured from where the clip starts. Absent airs it whole.
   */
  readonly clip?: { readonly start: number; readonly end: number | null }
  /**
   * Channel assembly's `FillerSlate`: what airs from the end of the program before until this one's stated `start`,
   * repeated end to end in its whole segments, each repeat a Period and, in HLS, a dated discontinuity. A schedule
   * states the channel's on each program; absent leaves the gap unaired.
   */
  readonly fillerSlate?: FinishedSource
}

/** An avail as it airs: epoch seconds it starts at, and how long its slate lasts. */
export interface AiredAvail {
  readonly at: number
  readonly duration: number
}

export interface PlayoutOptions {
  /**
   * A channel's programs around `now`, in the order they air. Called on every manifest request, so a schedule kept
   * somewhere slow keeps its own cache. A change applies only after what the channel has begun to air. A rejection is
   * `SourceUnreadable`.
   */
  readonly scheduleOf: (channel: string, now: Date) => ReadonlyArray<Program> | Promise<ReadonlyArray<Program>>
  /** How every program's bytes are read, as `serve`'s `fetch`. */
  readonly fetch: Fetch
  /**
   * The channels' time zero, DASH's `availabilityStartTime`: a channel numbers its first program's segments from the
   * seconds since it. cenc counts each rendition's IVs in a lane of 2^27 segments (`segmentsPerLane`), so an epoch holds for 4 years of 1 s segments.
   */
  readonly epoch: Date
  /** How much of a channel each manifest may list back from its edge, `timeShiftBufferDepth`. */
  readonly windowSeconds: number
  /** What a progressive program is cut to: `serve`'s `progressiveSegmentSeconds`. */
  readonly progressiveSegmentSeconds: number
  /** What one program file's bytes may come to in memory, `SOURCE_CACHE_BYTES`. */
  readonly sourceCacheBytes: number
  /** The most one upstream program's playlist or MPD may come to, `PLAYLIST_BYTES`. */
  readonly playlistBytes: number
  /** How many programs' sources and indexes one instance holds. */
  readonly programsKept: number
  /** The wall clock the channel airs by: `SYSTEM_CLOCK`. */
  readonly clock: Clock
  /** What a captioned program's index is keyed by: `nodeHashing`, or `webHashing` where there is no `node:crypto`. */
  readonly hashing: Hashing
}

/** A day's schedule of half-hour programs, each with its slates, with room to spare. */
export const PROGRAMS_KEPT = 256

/** A minute back from the edge, as a live channel commonly offers. */
export const PLAYOUT_WINDOW_SECONDS = 60

export interface Playout {
  /** The channel as a live source: a stream's `{ live, manifests }` serves it as HLS and DASH. */
  readonly liveSourceOf: (channel: string) => LiveSource
  /** The avails the channel has aired or is airing within its window, and the next ones its schedule holds: what `breaks` fills. */
  readonly availsOf: (channel: string) => ReadonlyArray<AiredAvail>
}

interface Read {
  readonly key: string
  readonly source: ProgramSource
  readonly identity: string
  readonly index: SegmentIndex
  /** A live program's window as last read; `null` for a VOD, and for a live one with nothing whole yet. */
  readonly live: LiveChannel | null
}

/**
 * Where a live program airs, `from` to `until` in epoch milliseconds, and its source's keys by rendition and segment. Its
 * segments are kept on their own decode timeline, `wall` the epoch seconds that timeline's zero falls on, read from its
 * first segment.
 */
interface LiveStretch {
  readonly from: number
  readonly until: number
  readonly wall: number | null
  readonly keys: ReadonlyMap<string, { readonly segment: string; readonly init: string | undefined }>
  /** The program's own events and ID3 tags within it, each `start` in epoch seconds. */
  readonly events: ReadonlyArray<TimedEvent>
  readonly id3: ReadonlyArray<TimedEvent>
}

/** A stretch of one program: each rendition's own segments, in the channel's ladder order. */
interface Stretch {
  readonly read: Read
  readonly segments: ReadonlyArray<ReadonlyArray<IndexedSegment>>
  /** How the stretch is marked when it is an avail's slate, else `null`. */
  readonly avail: ProgramAvail | null
  readonly live: LiveStretch | null
}

interface Aired {
  readonly stretch: Stretch
  /** Epoch milliseconds. */
  readonly start: number
  readonly end: number
  /** Each rendition's number for its first segment. */
  readonly first: ReadonlyArray<number>
  /** How many stretches the channel aired before this one: each boundary is one discontinuity. */
  readonly ordinal: number
}

interface Channel {
  aired: ReadonlyArray<Aired>
  upcoming: ReadonlyArray<AiredAvail>
}

const zeroOf = ({ segments }: Stretch) => Math.min(...segments.map((each) => each[0]?.start ?? Number.POSITIVE_INFINITY))

const lengthOf = (stretch: Stretch) => {
  if (stretch.live !== null) return (stretch.live.until - stretch.live.from) / 1000
  const zero = zeroOf(stretch)
  return Math.max(...stretch.segments.map((each) => {
    const last = each.at(-1)
    return last === undefined ? 0 : last.start + last.duration - zero
  }))
}

/** A stretch cut at second `at` of its program: a segment falls on the side its midpoint does. */
const cutAt = (stretch: Stretch, at: number): readonly [Stretch, Stretch] => [
  { ...stretch, segments: stretch.segments.map((each) => each.filter(({ duration, start }) => start + duration / 2 < at)) },
  { ...stretch, segments: stretch.segments.map((each) => each.filter(({ duration, start }) => start + duration / 2 >= at)) }
]

/**
 * An avail from where its slate's Period starts, at or before every rendition's first segment so a break is pinned to
 * that segment in each, written to the millisecond, until its end: one expression for an avail aired and one to come,
 * so the decision it keys stays one.
 */
const availOf = (stretch: Stretch, start: number): AiredAvail => {
  const opens = Math.floor(start)
  return { at: opens / 1000, duration: (start + lengthOf(stretch) * 1000 - opens) / 1000 }
}

const isEmpty = (stretch: Stretch) => stretch.segments.every((each) => each.length === 0)

const LADDER_FIELDS = ["kind", "codecs", "timescale", "trackId", "width", "height", "colour", "dolbyVision", "views"] as const

/**
 * Why a program cannot follow the ladder the channel airs, or `null`. A player keeps one decoder and one buffer per
 * rendition across a discontinuity or a Period, and a channel lists one ladder, so each program is the same renditions.
 */
const mismatchOf = (ladder: ReadonlyArray<IndexedRendition>, read: Read): string | null => {
  const ids = read.index.renditions.map(({ id }) => id)
  if (ids.length !== ladder.length || ladder.some(({ id }) => !ids.includes(id))) {
    return `${read.key} has renditions ${ids.join(", ")}, not the channel's ${ladder.map(({ id }) => id).join(", ")}`
  }
  for (const rendition of ladder) {
    const own = read.index.renditions.find(({ id }) => id === rendition.id)!
    const differs = LADDER_FIELDS.filter((field) => JSON.stringify(own[field]) !== JSON.stringify(rendition[field]))
    if (differs.length > 0) return `${read.key}'s ${rendition.id} differs from the channel's in ${differs.join(", ")}`
  }
  return null
}

const stretchOf = (read: Read, ladder: ReadonlyArray<IndexedRendition>, avail: ProgramAvail | null): Stretch => ({
  read,
  avail,
  segments: ladder.map(({ id }) => read.index.renditions.find((each) => each.id === id)!.segments),
  live: null
})

const isLive = (source: ProgramSource): source is LiveProgramSource => "live" in source

const keyFor = (source: ProgramSource) => (isLive(source) ? `live ${source.name}` : JSON.stringify(source))

/** A program cut at each avail, its slates between the pieces; a live one whole, its segments filled as it airs. */
const stretchesOf = (program: Program, readOf: (source: ProgramSource) => Read, ladder: ReadonlyArray<IndexedRendition>): ReadonlyArray<Stretch> => {
  if (isLive(program.source)) {
    const live = { from: 0, until: program.source.seconds * 1000, wall: null, keys: new Map(), events: [], id3: [] }
    return [{ read: readOf(program.source), avail: null, segments: ladder.map(() => []), live }]
  }
  const whole = clipped(stretchOf(readOf(program.source), ladder, null), program.clip)
  const zero = zeroOf(whole)
  const pieces: Array<Stretch> = []
  let rest = whole
  for (const avail of [...program.avails].sort((a, b) => a.at - b.at)) {
    const [before, after] = cutAt(rest, zero + avail.at)
    pieces.push(before, stretchOf(readOf(avail.slate), ladder, avail))
    rest = after
  }
  pieces.push(rest)
  return pieces.filter((piece) => !isEmpty(piece))
}

const clipped = (stretch: Stretch, clip: Program["clip"]) => {
  if (clip === undefined) return stretch
  const zero = zeroOf(stretch)
  const [, from] = cutAt(stretch, zero + clip.start)
  return clip.end === null ? from : cutAt(from, zero + clip.end)[0]
}

interface Placing {
  readonly stretch: Stretch
  readonly start: number
}

/**
 * The schedule laid on the wall clock after what the channel has aired: a stretch that would end by then is
 * history, and one that straddles it joins where the schedule says it is, at the segment nearest.
 */
const placedAfter = (
  stretches: ReadonlyArray<ReadonlyArray<Stretch>>,
  programs: ReadonlyArray<Program>,
  fillers: ReadonlyArray<Stretch | null>,
  aired: Aired | undefined
) => {
  const placing: Array<Placing> = []
  let alone: number | undefined
  let cursor = aired?.end
  let next = 0
  const place = (stretch: Stretch) => {
    const opens = next
    next = opens + lengthOf(stretch) * 1000
    alone = next
    if (stretch.live !== null) {
      if (cursor !== undefined && next <= cursor) return
      const start = Math.max(opens, cursor ?? Number.NEGATIVE_INFINITY)
      placing.push({ stretch: { ...stretch, live: { ...stretch.live, from: start, until: next } }, start })
      cursor = next
      return
    }
    const zero = zeroOf(stretch)
    const joined = cursor === undefined || opens >= cursor ? stretch : cutAt(stretch, zero + (cursor - opens) / 1000)[1]
    if ((cursor !== undefined && next <= cursor) || isEmpty(joined)) return
    const start = Math.max(opens + (zeroOf(joined) - zero) * 1000, cursor ?? Number.NEGATIVE_INFINITY)
    placing.push({ stretch: joined, start })
    cursor = start + lengthOf(joined) * 1000
  }
  for (const [at, program] of programs.entries()) {
    const stated = program.start?.getTime()
    const begins = stated === undefined ? alone : Math.max(stated, alone ?? Number.NEGATIVE_INFINITY)
    if (begins === undefined) return new SourceUnsupported({ error: "The schedule's first program states no start." })
    const filler = fillers[at]!
    if (filler !== null && alone !== undefined && stated !== undefined && stated > alone) {
      next = alone
      for (const piece of fillingOf(filler, (stated - alone) / 1000)) place(piece)
    }
    next = begins
    for (const stretch of stretches[at]!) place(stretch)
  }
  return placing
}

/** A filler slate repeated end to end over `seconds`, each repeat its whole segments that end within what is left. */
const fillingOf = (filler: Stretch, seconds: number): ReadonlyArray<Stretch> => {
  const zero = zeroOf(filler)
  const pieces: Array<Stretch> = []
  for (let left = seconds; ;) {
    const piece = { ...filler, segments: filler.segments.map((each) => each.filter(({ duration, start }) => start - zero + duration <= left + EPSILON)) }
    if (piece.segments.some((each) => each.length === 0)) return pieces
    pieces.push(piece)
    left -= lengthOf(piece)
  }
}

/**
 * A live program's segments that fall wholly within it on the wall clock, after those it already holds, which a live
 * source that has let them go keeps listed. Each is kept at its own decode time and placed by the Period its first
 * segment opened in, so a source that opens another mid-program, as a restarted encoder does, is placed as before it.
 */
const filledFrom = (stretch: Stretch, ladder: ReadonlyArray<IndexedRendition>): Stretch => {
  const { live, read } = stretch
  if (live === null || read.live === null) return stretch
  const channel = read.live
  const zero = channel.edge.availabilityStartTime / 1000
  const keys = new Map(live.keys)
  let wall = live.wall
  const segments = ladder.map(({ id }, rendition) => {
    const held = stretch.segments[rendition]!
    const after = held.at(-1)?.n ?? Number.NEGATIVE_INFINITY
    const listed = channel.index.renditions.find((each) => each.id === id)?.segments ?? []
    const fresh = listed.filter(({ duration, n, start }) =>
      n > after && (zero + start) * 1000 >= live.from - EPSILON && (zero + start + duration) * 1000 <= live.until + EPSILON)
    return [...held, ...fresh.map((segment) => {
      const offset = segment.period?.offset ?? 0
      wall ??= zero + offset
      const key = channel.keyOf(id, segment.n)
      if (key !== undefined) keys.set(`${id} ${segment.n}`, { segment: key, init: channel.initKeyOf(id, segment.n) })
      return { ...segment, start: segment.start - offset }
    })]
  })
  const within = (each: ReadonlyArray<TimedEvent>, held: ReadonlyArray<TimedEvent>) => {
    const fresh = each.map((event) => ({ ...event, start: zero + event.start })).filter(({ start }) => start * 1000 >= live.from - EPSILON && start * 1000 < live.until)
    const kept = new Set(held.map(({ id, scheme, start }) => `${scheme} ${id} ${start}`))
    return [...held, ...fresh.filter(({ id, scheme, start }) => !kept.has(`${scheme} ${id} ${start}`))]
  }
  return { ...stretch, segments, live: { ...live, wall, keys, events: within(channel.index.events ?? [], live.events), id3: within(channel.index.id3 ?? [], live.id3) } }
}

/** The SCTE-35 an avail aired at epoch milliseconds `start` is marked by, on the channel's timeline from `zero`. */
const availEventOf = (stretch: Stretch, { metadata, signal }: ProgramAvail, start: number, zero: number): TimedEvent => {
  const { at, duration } = availOf(stretch, start)
  const id = signal.eventId ?? overlayIdOf(at)
  const section = signal.command === "splice_insert"
    ? encodeCue({ command: "splice_insert", id, out: true, pts: null, duration: ticks(duration), insert: signal.insert }, {})
    : encodeCue({ command: "time_signal", id, out: true, pts: null, duration: ticks(duration), segmentation: signal.segmentation }, {})
  const variables = metadata === undefined ? undefined : Object.fromEntries(Object.entries(metadata).map(([key, value]) => [`${ASSET_PREFIX}${key}`, encodeURIComponent(value)]))
  return { scheme: SCTE35_SCHEMES.inband, id, start: at - zero / 1000, duration, message: base64Of(section), variables }
}

/** Where on its own timeline a stretch is when it airs at epoch milliseconds `start`. */
const baseOf = (stretch: Stretch, start: number) => (stretch.live === null ? zeroOf(stretch) : start / 1000 - (stretch.live.wall ?? 0))

/** What a channel names an object by: its program's source and identity, the rendition, and the program's own segment, or `null` for the init. */
type ObjectKey = readonly [source: FinishedSource, identity: string, rendition: string, own: number | null]

/** What a channel names a live program's object by: the program's name and the key its own source names the object by. */
type LiveKey = readonly [tag: "live", name: string, own: string]

const objectKeyOf = (key: ObjectKey) => JSON.stringify(key)

const isTexts = (value: Json | undefined): value is ReadonlyArray<string> => Array.isArray(value) && value.every(isText)
const programSourceOf = (value: Json | undefined): FinishedSource | undefined => {
  if (!isRecord(value)) return undefined
  const { files, readsFrom, upstream } = value
  const keys = Object.keys(value).length
  if (keys === 1 && isTexts(files)) return { files }
  return keys === 2 && isText(upstream) && isTexts(readsFrom) ? { upstream, readsFrom } : undefined
}

const objectOfKey = (key: string): ObjectKey | LiveKey | undefined => {
  const parsed = parseJson(key)
  if (!parsed.ok || !Array.isArray(parsed.value)) return undefined
  if (parsed.value.length === 3) {
    const [tag, name, own]: ReadonlyArray<Json> = parsed.value
    return tag === "live" && isText(name) && isText(own) ? ["live", name, own] : undefined
  }
  if (parsed.value.length !== 4) return undefined
  const [stated, identity, rendition, own]: ReadonlyArray<Json> = parsed.value
  const source = programSourceOf(stated)
  const segment = own === null || !Number.isInteger(own) ? null : Number(own)
  if (own !== null && segment === null) return undefined
  return source !== undefined && isText(identity) && isText(rendition) ? [source, identity, rendition, segment] : undefined
}

interface Listed {
  readonly segment: IndexedSegment
  readonly aired: Aired
  readonly rendition: number
  readonly own: number
}

/**
 * A linear channel played out from VOD programs on a schedule, with no encoding: each program's own segments,
 * renumbered onto the channel's timeline, each program and slate a Period (`init.<n>.mp4` its own init) and, in HLS,
 * behind an `EXT-X-DISCONTINUITY` dated by `EXT-X-PROGRAM-DATE-TIME`. A segment is listed once the wall clock has
 * passed its end, and a Period once every rendition has a segment in it, so a player never finds one missing a track.
 *
 * `scheduleOf` is the one function a deployment writes; the rest are limits, with `PROGRAMS_KEPT` and
 * `PLAYOUT_WINDOW_SECONDS` for two of them. What a channel has begun to air is kept by this instance and never
 * rewritten (RFC 8216bis 6.2.1), and numbers and discontinuities are counted on from it.
 */
export const playoutOf = (options: PlayoutOptions): Playout => {
  const { clock, epoch, programsKept, scheduleOf, windowSeconds } = options
  const sources = sourcesOver(options.fetch, programsKept, options.sourceCacheBytes, options.playlistBytes, clock)
  const indexFor = indexForOf(options.progressiveSegmentSeconds, indexesOf(programsKept), options.hashing)
  const channels = new Map<string, Channel>()
  const zero = epoch.getTime()

  const lives = new Map<string, LiveSource>()

  function* windowIn(live: LiveSource, failing: string): Gen<LiveWindow, OriginFailure> {
    if (isGrown(live)) return yield* live[GROWN].window()
    return yield* hostCall(() => live.window(), (message) => new SourceUnreadable({ error: `${failing}: ${message}` }))
  }

  function* liveReadOf(source: LiveProgramSource): Gen<Read, OriginFailure> {
    lives.set(source.name, source.live)
    const window = yield* windowIn(source.live, `live program ${source.name}`)
    const live = window.listed({ seconds: null, within: null }) ?? null
    return { key: source.name, source, identity: source.name, index: live?.index ?? { stream: source.name, renditions: [] }, live }
  }

  function* readOf(source: ProgramSource): Gen<Read, ErrorOf<ReturnType<typeof indexFor>> | OriginFailure> {
    if (isLive(source)) return yield* liveReadOf(source)
    const key = JSON.stringify(source)
    using pinned = sources.sourcesOf(key, "", source)
    const indexed = yield* indexFor(pinned.found, undefined)
    return { key, source, identity: indexed.identity, index: indexed.index, live: null }
  }

  function* refreshed(aired: Aired | undefined, ladder: ReadonlyArray<IndexedRendition>) {
    if (aired === undefined || aired.stretch.live === null || !isLive(aired.stretch.read.source)) return aired
    const read = yield* liveReadOf(aired.stretch.read.source)
    return { ...aired, stretch: filledFrom({ ...aired.stretch, read }, ladder) }
  }

  function* airedOf(name: string, now: number) {
    const programs = yield* hostCall(() => scheduleOf(name, new Date(now)), (message) => new SourceUnreadable({ error: `channel ${name}: ${message}` }))
    const avails = programs.find((program) => isLive(program.source) && program.avails.length > 0)
    if (avails !== undefined) return yield* new SourceUnsupported({ error: `${name}'s live program ${keyFor(avails.source)} states avails: a live source signals its own.` })
    const sources = programs.flatMap((program) => [program.source, ...program.avails.map(({ slate }) => slate), ...(program.fillerSlate === undefined ? [] : [program.fillerSlate])])
    const read = new Map<string, Read>()
    for (const source of sources) read.set(keyFor(source), yield* readOf(source))
    const readFor = (source: ProgramSource) => read.get(keyFor(source))!
    const channel = channels.get(name) ?? { aired: [], upcoming: [] }
    const ladders = [...channel.aired.map(({ stretch }) => stretch.read), ...programs.map(({ source }) => readFor(source))].map(({ index }) => index.renditions)
    const ladder = ladders.find((each) => each.length > 0) ?? []
    const mismatches = [...read.values()].flatMap((each) => (each.index.renditions.length === 0 ? [] : mismatchOf(ladder, each) ?? []))
    if (mismatches.length > 0) return yield* new SourceUnsupported({ error: `${name} refuses a program off its ladder: ${mismatches.join("; ")}` })
    const last = yield* refreshed(channel.aired.at(-1), ladder)
    const fillers = programs.map(({ fillerSlate }) => (fillerSlate === undefined ? null : stretchOf(readFor(fillerSlate), ladder, null)))
    const placing = placedAfter(programs.map((program) => stretchesOf(program, readFor, ladder)), programs, fillers, last)
    if (placing instanceof SourceUnsupported) return yield* placing
    const fresh: Array<Aired> = []
    for (const { start, stretch } of placing.filter((each) => each.start <= now)) {
      const before = fresh.at(-1) ?? last
      fresh.push({
        stretch: filledFrom(stretch, ladder),
        start,
        end: start + lengthOf(stretch) * 1000,
        first: before === undefined
          ? ladder.map(() => Math.ceil((start - zero) / 1000))
          : before.first.map((n, at) => n + before.stretch.segments[at]!.length),
        ordinal: before === undefined ? 0 : before.ordinal + 1
      })
    }
    const all = [...channel.aired.slice(0, -1), ...(last === undefined ? [] : [last]), ...fresh]
    const kept = all.filter(({ end }, at) => end > now - windowSeconds * 1000 || at === all.length - 1)
    const upcoming = placing.filter(({ start, stretch }) => start > now && stretch.avail).map(({ start, stretch }) => availOf(stretch, start))
    channels.set(name, { aired: kept, upcoming })
    return { aired: kept, ladder }
  }

  const keyOf = ({ live, read }: Stretch, rendition: string, own: number, init: boolean) => {
    if (!isLive(read.source)) return objectKeyOf([read.source, read.identity, rendition, init ? null : own])
    const keys = live?.keys.get(`${rendition} ${own}`)
    const key = init ? keys?.init : keys?.segment
    return key === undefined ? undefined : JSON.stringify(["live", read.key, key])
  }

  const windowOf = (name: string, aired: ReadonlyArray<Aired>, ladder: ReadonlyArray<IndexedRendition>, now: number): LiveWindow => {
    const reached = aired.filter((each) =>
      each.stretch.segments.every((segments) => segments.some((own) => each.start + (own.start - baseOf(each.stretch, each.start) + own.duration) * 1000 <= now + EPSILON)))
    const available = ladder.map((_, rendition) =>
      reached.flatMap((each) => {
        const segments = each.stretch.segments[rendition]!
        const base = baseOf(each.stretch, each.start)
        return segments.flatMap((own, at): ReadonlyArray<Listed> => {
          const start = (each.start - zero) / 1000 + own.start - base
          if (zero / 1000 + start + own.duration > now / 1000 + EPSILON) return []
          const segment: IndexedSegment = {
            n: each.first[rendition]! + at,
            start,
            duration: own.duration,
            decodeTime: own.decodeTime,
            location: own.location,
            discontinuity: at === 0,
            period: { start: (each.start - zero) / 1000, offset: (each.start - zero) / 1000 - base, init: each.first[rendition]! }
          }
          return [{ segment, aired: each, rendition, own: own.n }]
        })
      }))
    const ends = available.flatMap((each) => each.slice(-1).map(({ segment }) => zero / 1000 + segment.start + segment.duration))
    const edge = Math.max(...ends)
    const byN = available.map((each) => new Map(each.map((listed) => [listed.segment.n, listed])))
    const at = (rendition: string, n: number) => byN[ladder.findIndex(({ id }) => id === rendition)]?.get(n)
    const listed = ({ seconds, within }: Listing): LiveChannel | undefined => {
      if (ends.length < ladder.length || ladder.length === 0) return undefined
      const shown = within ?? { start: edge - Math.min(seconds ?? windowSeconds, windowSeconds), end: Number.POSITIVE_INFINITY }
      const lists = available.map((each) =>
        each.filter(({ segment }) => zero / 1000 + segment.start + segment.duration > shown.start + EPSILON && zero / 1000 + segment.start < shown.end - EPSILON))
      const reads = new Set(lists.flatMap((each) => each.map(({ aired }) => aired.stretch.read)))
      const renditions = ladder.map((rendition, index): IndexedRendition => {
        const own = lists[index]!
        const head = own[0]
        const removed = head?.segment.discontinuity === true ? 0 : 1
        const aired = [...reads].map((read) => read.index.renditions.find(({ id }) => id === rendition.id)!)
        const averages = aired.flatMap(({ averageBandwidth }) => (averageBandwidth === undefined ? [] : [averageBandwidth]))
        return {
          ...rendition,
          bandwidth: Math.max(...aired.map(({ bandwidth }) => bandwidth)),
          averageBandwidth: averages.length === aired.length ? Math.max(...averages) : undefined,
          segments: own.map(({ segment }) => segment),
          discontinuitySequence: head === undefined ? 0 : head.aired.ordinal + removed
        }
      })
      const target = Math.max(...lists.flatMap((each) => each.map(({ segment }) => segment.duration)))
      const shownOf = (events: ReadonlyArray<TimedEvent>) => {
        const kept = events.filter(({ duration, start }) => zero / 1000 + start + duration > shown.start && zero / 1000 + start < shown.end)
        return kept.length === 0 ? undefined : kept
      }
      const onChannel = (events: ReadonlyArray<TimedEvent>) => events.map((event) => ({ ...event, start: event.start - zero / 1000 }))
      const events = shownOf(reached.flatMap(({ start, stretch }) => [
        ...(stretch.avail === null ? [] : [availEventOf(stretch, stretch.avail, start, zero)]),
        ...onChannel(stretch.live?.events ?? [])
      ]))
      const id3 = shownOf(reached.flatMap(({ stretch }) => onChannel(stretch.live?.id3 ?? [])))
      return {
        index: { stream: name, renditions, events, id3 },
        target,
        partTarget: 0,
        heardAt: null,
        edge: {
          availabilityStartTime: zero,
          minimumUpdatePeriod: target,
          timeShiftBufferDepth: windowDepthOf(renditions)
        },
        keyOf: (rendition, n) => {
          const found = at(rendition, n)
          return found === undefined ? undefined : keyOf(found.aired.stretch, rendition, found.own, false)
        },
        initKeyOf: (rendition, n) => {
          const found = n === undefined ? undefined : at(rendition, n)
          return found === undefined ? undefined : keyOf(found.aired.stretch, rendition, found.own, true)
        },
        pushedAtOf: (rendition, n) => (at(rendition, n) === undefined ? undefined : 0),
        qualityOf: () => null,
        initPushedAtOf: (rendition, n) => (n === undefined || at(rendition, n) === undefined ? undefined : 0),
        partialOf: () => undefined,
        partsOf: () => []
      }
    }
    return {
      revision: sum(available.map((each) => each.at(-1)?.segment.n ?? 0)),
      passedThrough: false,
      listed
    }
  }

  function* bytesOf(key: string) {
    const named = objectOfKey(key)
    if (named === undefined) return undefined
    if (named[0] === "live") {
      const live = lives.get(named[1])
      if (live === undefined) return undefined
      if (isGrown(live)) return yield* live[GROWN].bytesOf(named[2])
      const [, program, own] = named
      return yield* hostCall(() => live.bytesOf(own), (message) => new SourceUnreadable({ error: `live program ${program}: ${message}` }))
    }
    const [source, identity, rendition, own] = named
    using pinned = sources.sourcesOf(JSON.stringify(source), "", source)
    const indexed = yield* indexFor(pinned.found, undefined)
    const bytes = sourceFor(pinned.found, indexed.fileAt.get(rendition))
    if (bytes === undefined || indexed.identity !== identity) return undefined
    return yield* (own === null ? initOf(indexed.index, rendition, undefined, bytes, undefined) : segmentOf(indexed.index, rendition, own, bytes, undefined))
  }

  const liveSourceOf = (name: string): GrownSource => {
    function* window() {
      const now = clock.now()
      const { aired, ladder } = yield* airedOf(name, now)
      return windowOf(name, aired, ladder, now)
    }
    const growing: GrowingSource<OriginFailure> = { window, latestWindow: window, bytesOf, *objectOf() {
      return undefined
    } }
    return {
      window: () => promised(window(), NEVER),
      latestWindow: () => promised(window(), NEVER),
      bytesOf: (key) => promised(bytesOf(key), NEVER),
      objectOf: async () => undefined,
      [GROWN]: growing
    }
  }

  return {
    liveSourceOf,
    availsOf: (name) => {
      const channel = channels.get(name)
      if (channel === undefined) return []
      const aired = channel.aired.filter(({ stretch }) => stretch.avail).map(({ start, stretch }) => availOf(stretch, start))
      return [...aired, ...channel.upcoming]
    }
  }
}

export const PLAYOUT_DEFAULTS = {
  windowSeconds: PLAYOUT_WINDOW_SECONDS,
  sourceCacheBytes: SOURCE_CACHE_BYTES,
  playlistBytes: PLAYLIST_BYTES,
  programsKept: PROGRAMS_KEPT,
  clock: SYSTEM_CLOCK,
  hashing: nodeHashing
} satisfies Partial<PlayoutOptions>

/** A program a looped schedule airs, and the seconds it airs for, its avails' slates included. */
export interface LoopedProgram {
  readonly program: Omit<Program, "start">
  readonly seconds: number
}

/**
 * Channel assembly's LOOP playback mode as a `scheduleOf`: `programs` end to end and repeated, the first loop starting
 * at the channel's `epoch`, each program stated at the start its place in the loop gives it, so a loop the channel has
 * run behind is caught up on at the next. Returns the loop airing at `now` and the one after it.
 */
export const loopedSchedule = (epoch: Date, programs: ReadonlyArray<LoopedProgram>) => {
  const loop = sum(programs.map(({ seconds }) => seconds)) * 1000
  return (_channel: string, now: Date): ReadonlyArray<Program> => {
    const first = Math.max(0, Math.floor((now.getTime() - epoch.getTime()) / loop))
    return [first, first + 1].flatMap((n) => {
      let start = epoch.getTime() + n * loop
      return programs.map(({ program, seconds }) => {
        const at = start
        start += seconds * 1000
        return { ...program, start: new Date(at) }
      })
    })
  }
}
