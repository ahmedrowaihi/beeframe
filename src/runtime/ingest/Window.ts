import { base64Of } from "beeframe/base/Bytes"
import { EPSILON, sum } from "beeframe/base/Numbers"
import { retainsParts } from "beeframe/http/Reload"
import { eventsIn, trackedEventsIn } from "beeframe/scte35/Emsg"
import type { IngestPath } from "./Path.ts"
import { array, boolean, type Infer, int, literal, nullOr, number, string, strippedStruct, union, withDefault } from "beeframe/schema/Schema"

/** One event box a pushed segment carried, with its times in the track's own timescale so a segment's decode time places it. */
const IngestEvent = strippedStruct({
  scheme: string,
  id: int,
  presentation: number,
  duration: number,
  /** The payload as the publisher sent it, base64: a manifest states it, it is never read here. */
  message: string
})

const IngestSegment = strippedStruct({
  /** The store key its bytes are held under. */
  key: string,
  /** The segment's `tfdt` base media decode time, in the track's own timescale. */
  decodeTime: number,
  /**
   * Ticks past `decodeTime` at which its earliest sample is presented, the init's `elst` applied, which is what a
   * manifest states as the segment's start. Zero on a track coded in presentation order; `Live` reads it.
   */
  presents: int,
  /** Ticks its samples add up to, or `null` where any chunk of it states no duration of its own. */
  measured: nullOr(number),
  /** Bytes pushed, which is what a manifest states as bandwidth. */
  size: int,
  /** The CMAF chunks the object holds, one per `moof`: what an `EXT-X-PART` addresses by byte range. */
  chunks: array(strippedStruct({
    offset: int,
    size: int,
    decodeTime: number,
    /** Whether the chunk opens on an independent frame, read off its sample flags when it was pushed. */
    independent: withDefault(boolean, false)
  })),
  /** The channel's push count when these bytes last arrived; a publisher reuses a name, so a validator follows this. */
  pushedAt: int,
  /** The push before this one never arrived, or the feed restarted: the timeline breaks here. */
  discontinuity: boolean,
  /** The channel's timeline skips media before it: a missed push or a hole, never a new init or a restart that runs on where the last ended. */
  gap: withDefault(boolean, false),
  /** The event boxes these bytes carried; they leave the window when the segment does. */
  events: withDefault(array(IngestEvent), []),
  /** Its `styp` carried `lmsg`: the publisher ended the track here, and pushes nothing after it until a new init. */
  last: boolean,
  /** The media quality confidence score its publisher stated for it, 0 to 100, or `null` where it stated none. */
  quality: withDefault(nullOr(number), null),
  /** The timescale its `decodeTime` is written in, which is the one the init stated when it arrived. */
  timescale: number,
  /** Channel seconds the Period of its publisher's timeline starts at: `0` until a timeline jumps, and what orders one timeline before the next. */
  period: number,
  /** Seconds added to its own presentation time to place it on the channel's timeline. */
  shift: number
})

const Colour = strippedStruct({ primaries: string, transfer: string, matrix: string })

/** A Dolby Vision configuration record (`dvcC`, `dvvC` or `dvwC`), as mediabunny reads it from the init. */
const DolbyVision = strippedStruct({
  profile: int,
  level: int,
  blSignalCompatibilityId: int,
  rpuPresent: boolean,
  elPresent: boolean,
  blPresent: boolean
})

const IngestTrack = strippedStruct({
  id: string,
  /**
   * Which of the track's identities this is, from 1. An identity's `timescale` and the facts `UNDESCRIBED` names but
   * its language never change: an init that states others opens the next (`opensIdentity`), and the one before is
   * closed, ending at the last segment it holds.
   */
  identity: int,
  /** The number of the identity's first segment, which its init is served as (`init.<n>.mp4`) past the first identity. */
  opensAt: int,
  /** Which of the channel's publishers pushed it, as `IngestOptions.publisherOf` names them: `""` where a channel has one. */
  pipeline: string,
  /** Epoch milliseconds its publisher last delivered a segment of it, which is what a failover and a hole are measured from. */
  heardAt: number,
  kind: literal("video", "audio", "text", "other"),
  initKey: nullOr(string),
  /** Where this init's bytes are kept: under a key of its own push, so a re-pushed init never overwrites the one this window's segments were recorded against. */
  initStoredAt: nullOr(string),
  /** The channel's push count when the init last arrived, for the same reason a segment carries one. */
  initPushedAt: int,
  /** The track id inside the pushed init, which is what a track key and an IV state are named by. */
  trackId: int,
  timescale: int,
  codecs: nullOr(string),
  width: nullOr(int),
  height: nullOr(int),
  language: nullOr(string),
  channels: nullOr(int),
  sampleRate: nullOr(int),
  colour: nullOr(Colour),
  dolbyVision: nullOr(DolbyVision),
  /** MV-HEVC's views, as the VPS extension in its `hvcC` declares them where its init carries an `lhvC`: a stereo pair is 2. */
  views: nullOr(int),
  /** The projection its `vexu` states. */
  projection: nullOr(literal("rect", "equi", "hequ", "fish", "prim")),
  /** A field-coded picture, as its init's SPS states it. */
  interlaced: boolean,
  /** Segments that have rolled off the front, which is the HLS media sequence of what is left. */
  evicted: int,
  /** Discontinuities among the segments that left, which is the HLS discontinuity sequence of what is left (RFC 8216bis 6.2.2). */
  evictedBreaks: int,
  /** Oldest first; a segment pushed in pieces lists its chunks, which is how `edgeIndexOf` tells one still being written. */
  segments: array(IngestSegment)
})

/** @internal */
export const ChannelWindow = strippedStruct({
  channel: string,
  /** Every push this channel has taken, counting up and never reset: what makes one object's bytes tell from another's. */
  pushes: int,
  /** Epoch milliseconds the channel's presentation time 0 falls on; `null` until a segment arrives. */
  startedAt: nullOr(number),
  /** An Interface-2 object has been pushed to this channel, so a request may be one served as pushed. Set once, never cleared. */
  passedThrough: withDefault(boolean, false),
  /** The tracks one pipeline serves; every other pipeline's pushes of a track are held in `standby` for a failover. */
  tracks: array(IngestTrack),
  standby: array(IngestTrack)
})

type IngestChunk = IngestSegment["chunks"][number]
/** @internal */
export type IngestEvent = Infer<typeof IngestEvent>
type IngestSegment = Infer<typeof IngestSegment>
export type IngestTrack = Infer<typeof IngestTrack>
export type ChannelWindow = Infer<typeof ChannelWindow>

/** @internal */
export const emptyWindow = (channel: string): ChannelWindow => ({ channel, pushes: 0, startedAt: null, passedThrough: false, tracks: [], standby: [] })

const DESCRIPTION = {
  kind: "other",
  codecs: null,
  width: null,
  height: null,
  language: null,
  channels: null,
  sampleRate: null,
  colour: null,
  dolbyVision: null,
  views: null,
  projection: null,
  interlaced: false
} as const satisfies Partial<IngestTrack>

/** @internal */
export type Described = Pick<IngestTrack, keyof typeof DESCRIPTION>

/** @internal */
export const UNDESCRIBED: Described = DESCRIPTION

// SAFETY: DESCRIPTION is a literal naming exactly Described's keys, which is what Described is picked by.
const IDENTITY_FIELDS = (Object.keys(DESCRIPTION) as ReadonlyArray<keyof Described>).filter((field) => field !== "language")

const sameField = (described: Described[keyof Described], held: Described[keyof Described]) => {
  if (described === held) return true
  if (described === null || held === null || Object(described) !== described || Object(held) !== held) return false
  const [mine, theirs] = [Object.entries(described), new Map(Object.entries(held))]
  return mine.length === theirs.size && mine.every(([key, value]) => theirs.get(key) === value)
}

/** @internal */
export const opensIdentity = (held: IngestTrack, track: IngestTrack): boolean =>
  held.segments.length > 0 && (held.timescale !== track.timescale || IDENTITY_FIELDS.some((field) => !sameField(track[field], held[field])))

/** @internal */
export const emptyTrack = (id: string, kind: IngestTrack["kind"], pipeline: string): IngestTrack => ({
  ...UNDESCRIBED,
  id,
  identity: 1,
  opensAt: 0,
  pipeline,
  heardAt: 0,
  kind,
  initKey: null,
  initStoredAt: null,
  initPushedAt: 0,
  trackId: 1,
  timescale: 1,
  evicted: 0,
  evictedBreaks: 0,
  segments: []
})

/** The track's newest identity, which every push to it lands on. */
export const trackIn = (window: ChannelWindow, id: string): IngestTrack | undefined => window.tracks.findLast((track) => track.id === id)

const closedBefore = (window: ChannelWindow, track: IngestTrack): ReadonlyArray<IngestTrack> =>
  window.tracks.filter((each) => each.id === track.id && each.identity < track.identity)

const serves = (window: ChannelWindow, id: string, pipeline: string) => {
  const served = trackIn(window, id)
  return served === undefined || served.pipeline === pipeline
}

/** @internal */
export const trackOf = (window: ChannelWindow, id: string, pipeline: string): IngestTrack | undefined =>
  serves(window, id, pipeline)
    ? trackIn(window, id)
    : window.standby.find((each) => each.id === id && each.pipeline === pipeline)

const sameTrack = (a: IngestTrack, b: IngestTrack) => a.id === b.id && a.pipeline === b.pipeline && a.identity === b.identity

/** A new identity goes after the one it closes, so a manifest lists its renditions in the order they first came. */
const replaced = (tracks: ReadonlyArray<IngestTrack>, track: IngestTrack) => {
  if (tracks.some((each) => sameTrack(each, track))) return tracks.map((each) => (sameTrack(each, track) ? track : each))
  const after = tracks.findLastIndex((each) => each.id === track.id) + 1
  return after === 0 ? [...tracks, track] : [...tracks.slice(0, after), track, ...tracks.slice(after)]
}

/**
 * The identity an init stating other facts opens: numbered on from the last segment `held` holds, and counting its
 * discontinuities as let go of, so the rendition's media and discontinuity sequences run on across the change.
 * @internal
 */
export const nextIdentityOf = (held: IngestTrack, described: IngestTrack): IngestTrack => ({
  ...described,
  identity: held.identity + 1,
  opensAt: held.evicted + held.segments.length,
  evicted: held.evicted + held.segments.length,
  evictedBreaks: held.evictedBreaks + breaksIn(held.segments),
  segments: []
})

/** A track put where `trackOf` finds it: served when its pipeline serves it or nothing does yet, else in standby. */
const withTrack = (window: ChannelWindow, track: IngestTrack): ChannelWindow =>
  serves(window, track.id, track.pipeline)
    ? { ...window, tracks: replaced(window.tracks, track) }
    : { ...window, standby: replaced(window.standby, track) }

/** A push landing half again later than the cadence before it is a push that never came; `INGEST_DEFAULTS.gapRatio` is this. */
export const GAP_RATIO = 1.5

/** @internal */
export const channelSecondsOf = (segment: IngestSegment): number => (segment.decodeTime + segment.presents) / segment.timescale + segment.shift

/**
 * Where the timeline breaks, read off the window rather than off arrival order; a break announced stays
 * announced, and a timescale change or a new Period opens one whatever its decode time reads. A gap is judged on the
 * channel's timeline, so a Period that opens where the last one ends breaks the timeline and skips nothing.
 */
const marked = (segments: ReadonlyArray<IngestSegment>, gapRatio: number): ReadonlyArray<IngestSegment> =>
  segments.map((segment, index) => {
    const previous = segments[index - 1]
    if (previous === undefined) return segment
    const earlier = segments[index - 2]
    const cadence = earlier !== undefined && earlier.period === previous.period ? channelSecondsOf(previous) - channelSecondsOf(earlier) : 0
    const gap = segment.gap || (cadence > 0 && channelSecondsOf(segment) - channelSecondsOf(previous) > gapRatio * cadence)
    if (segment.timescale !== previous.timescale || segment.period !== previous.period) return { ...segment, discontinuity: true, gap }
    const delta = segment.decodeTime - previous.decodeTime
    const before = earlier !== undefined && earlier.period === previous.period ? previous.decodeTime - earlier.decodeTime : 0
    return { ...segment, discontinuity: segment.discontinuity || delta <= 0 || (before > 0 && delta > gapRatio * before), gap }
  })

const byTimeline = (a: IngestSegment, b: IngestSegment): number => a.period - b.period || a.decodeTime - b.decodeTime

const breaksIn = (segments: ReadonlyArray<IngestSegment>) => segments.filter((each) => each.discontinuity).length

/**
 * Seconds past where a track's newest segment ends that the next may start and still continue its timeline, on top
 * of however long its publisher has been silent; `INGEST_DEFAULTS.jumpSeconds` is this.
 */
export const JUMP_SECONDS = 10

/** Where a segment sits on the channel's timeline: the Period its publisher's timeline is presented in, and the seconds that place it there. */
interface Placement {
  readonly period: number
  readonly shift: number
}

const placementIn = ({ period, shift }: Placement): Placement => ({ period, shift })

const latestOf = (segments: ReadonlyArray<IngestSegment>, later: (a: number, b: number) => boolean) =>
  segments.reduce<IngestSegment | undefined>((found, each) => (found === undefined || later(each.period, found.period) ? each : found), undefined)

const mediaEndOf = (window: ChannelWindow) =>
  Math.max(0, ...window.tracks.flatMap((track) => {
    const newest = track.segments.at(-1)
    return newest === undefined ? [] : [channelSecondsOf(newest) + durationsOf(track).at(-1)!]
  }))

/**
 * Where a pushed segment lands on the channel's timeline. DASH-IF Live Media Ingest 6.2 has a track's `tfdt`s
 * arrive increasing, so one at or before the track's newest is a publisher on a new timeline; one up to
 * `jumpSeconds` past where the newest ends continues it. A live publisher's media runs no faster than the wall
 * clock, so one further on by no more than the seconds since the newest arrived is the same timeline resumed at
 * the live edge after an outage (Live Media Ingest 5.3), and the media it could not deliver is a hole: it keeps
 * the timeline's shift and opens a Period where it starts, since a DASH Period holds no missing segments (DASH-IF
 * Timing Model 9.2, 14). Further still is a new timeline, whose first track to jump opens a Period at the wall
 * clock it arrived on. Either Period starts no earlier than where the window's media ends, since Periods never
 * overlap, and every other track's jump joins the Period after its own. A track's first segment joins the
 * channel's newest Period. A track's next identity opens a Period where its first segment continues the closed one's
 * timeline, since a Representation's codecs and timescale hold for a Period, unless another track's already opened
 * one on that timeline; and a segment continuing its timeline joins a newer Period of it that opens before it ends.
 * @internal
 */
export const placementOf = (
  window: ChannelWindow,
  track: IngestTrack,
  segment: { readonly key: string; readonly decodeTime: number; readonly presents: number; readonly timescale: number },
  now: number,
  jumpSeconds: number
): Placement => {
  const known = track.segments.find((each) => each.key === segment.key)
  if (known !== undefined) return placementIn(known)
  const shown = (segment.decodeTime + segment.presents) / segment.timescale
  const others = window.tracks.filter((each) => each.id !== track.id).flatMap((each) => each.segments)
  const closed = track.segments.length === 0 ? closedBefore(window, track).findLast((each) => each.segments.length > 0) : undefined
  if (closed !== undefined) {
    const placed = placementOf(window, closed, segment, now, jumpSeconds)
    const was = closed.segments.at(-1)!.period
    if (placed.period !== was) return placed
    const opened = latestOf(others.filter((each) => each.period > was && each.shift === placed.shift), (a, b) => a > b)
    return opened === undefined ? { period: Math.max(shown + placed.shift, mediaEndOf(window)), shift: placed.shift } : placementIn(opened)
  }
  const newest = track.segments.at(-1)
  const at = segment.decodeTime / segment.timescale
  const from = newest === undefined ? Number.POSITIVE_INFINITY : newest.decodeTime / newest.timescale
  const ends = newest === undefined ? from : from + durationsOf(track).at(-1)!
  if (newest !== undefined && at > from && at <= ends + jumpSeconds) {
    const reached = latestOf(others.filter((each) => each.period > newest.period && each.shift === newest.shift && each.period < shown + newest.shift + ends - from - EPSILON), (a, b) => a > b)
    return placementIn(reached ?? newest)
  }
  const joined = newest === undefined
    ? latestOf(others, (a, b) => a > b)
    : latestOf(others.filter((each) => each.period > newest.period), (a, b) => a < b)
  if (joined !== undefined) return placementIn(joined)
  if (window.startedAt === null) return { period: 0, shift: 0 }
  if (newest !== undefined && at > from && at <= ends + jumpSeconds + Math.max(0, (now - track.heardAt) / 1000)) {
    return { period: Math.max(shown + newest.shift, mediaEndOf(window)), shift: newest.shift }
  }
  const start = Math.max((now - window.startedAt) / 1000, mediaEndOf(window))
  return { period: start, shift: start - shown }
}

interface Appended {
  readonly track: IngestTrack
  readonly dropped: ReadonlyArray<string>
  /** The segment as it was kept, which is what a record carries: a caller never searches for it. */
  readonly added: IngestSegment
}

/** @internal */
export interface Retention {
  readonly seconds: number
  readonly bytes: number
  /** How late a push may land before it is a discontinuity; `IngestOptions.gapRatio` states a deployment's. */
  readonly gapRatio: number
}

/**
 * One more pushed segment, oldest first, with the front evicted until what is left fits `retention`:
 * the count of what left is the media sequence of what remains. The newest is never evicted. A segment
 * keeps the timescale it arrived under, the newest init's, and the placement `placementOf` gave it, so
 * a timeline the publisher restarted follows the one before it rather than interleaving with it. An identity's first
 * segment is a discontinuity, since it decodes under another init.
 * @internal
 */
export const appended = (
  track: IngestTrack,
  segment: {
    readonly key: string
    readonly decodeTime: number
    readonly presents: number
    readonly measured: number | null
    readonly size: number
    readonly chunks: ReadonlyArray<IngestChunk>
    readonly pushedAt: number
    readonly events: ReadonlyArray<IngestEvent>
    readonly last: boolean
    readonly quality: number | null
    readonly period: number
    readonly shift: number
  },
  retention: Retention
): Appended => {
  const timescale = track.timescale
  const known = track.segments.find((each) => each.key === segment.key)
  const opens = track.segments.length === 0 && track.opensAt > 0 && track.evicted === track.opensAt
  const held = marked(
    [...track.segments.filter((each) => each.key !== segment.key), { ...segment, timescale, discontinuity: known?.discontinuity ?? opens, gap: known?.gap ?? false }]
      .sort(byTimeline),
    retention.gapRatio
  )
  const durations = durationsOf({ ...track, segments: held })
  const pruned = withoutStaleParts({ ...track, segments: held }, durations)
  let over = 0
  let span = sum(durations)
  let bytes = sum(pruned.map(({ size }) => size))
  while (over < pruned.length - 1 && (span > retention.seconds + EPSILON || bytes > retention.bytes)) {
    span -= durations[over]!
    bytes -= pruned[over]!.size
    over += 1
  }
  const kept = pruned.slice(over)
  const gone = pruned.slice(0, over)
  return {
    track: { ...track, evicted: track.evicted + over, evictedBreaks: track.evictedBreaks + breaksIn(gone), segments: kept },
    dropped: gone.map((each) => each.key),
    added: kept.find((each) => each.key === segment.key) ?? { ...segment, timescale, discontinuity: false, gap: false }
  }
}

/**
 * A part is only listed while its segment is within `PART-HOLD-BACK` of the edge, so a chunk list older
 * than that describes bytes no playlist can address. Derived from the window's own durations and no
 * configuration, so a writer and a reader folding its log drop exactly the same ones.
 */
const withoutStaleParts = (track: IngestTrack, durations: ReadonlyArray<number>): ReadonlyArray<IngestSegment> => {
  const keeps = retainsParts(durations)
  const [newest, lasts] = [track.segments.at(-1), durations.at(-1)]
  if (newest === undefined || lasts === undefined) return track.segments
  const endsAt = channelSecondsOf(newest) + lasts
  return track.segments.map((segment) =>
    keeps(channelSecondsOf(segment), endsAt) || segment.chunks.length === 0 ? segment : { ...segment, chunks: [] }
  )
}

/** @internal */
export const removed = (track: IngestTrack, key: string): IngestTrack => {
  const held = track.segments.filter((each) => each.key !== key)
  const gone = track.segments.filter((each) => each.key === key)
  return { ...track, evicted: track.evicted + gone.length, evictedBreaks: track.evictedBreaks + breaksIn(gone), segments: held }
}

/**
 * What `track`'s closed identities let go of for the whole track to fit `retention`, oldest first, and the init of
 * each they then hold nothing of: one DVR depth spans every identity, and a closed one is never appended to.
 * @internal
 */
export const closedBeyond = (window: ChannelWindow, track: IngestTrack, retention: Retention): ReadonlyArray<string> => {
  const closed = closedBefore(window, track)
  const all = [...closed, track]
  let span = sum(all.flatMap((each) => durationsOf(each)))
  let bytes = sum(all.flatMap((each) => each.segments.map(({ size }) => size)))
  const gone: Array<string> = []
  for (const each of closed) {
    const durations = durationsOf(each)
    for (const [index, segment] of each.segments.entries()) {
      if (span <= retention.seconds + EPSILON && bytes <= retention.bytes) break
      span -= durations[index]!
      bytes -= segment.size
      gone.push(segment.key)
    }
    if (each.segments.every(({ key }) => gone.includes(key)) && each.initStoredAt !== null) gone.push(each.initStoredAt)
  }
  return gone
}

/** What a segment lasts when nothing on the track has measured one yet: a single segment, or a timeline that only breaks. */
const UNMEASURED_SECONDS = 1

/**
 * Each segment's duration from decode-time deltas; a fragment states only its start, so the newest repeats
 * the last measured one. A delta across a timescale change is in neither unit, and one across Periods spans two
 * timelines. One into a discontinuity spans media that never arrived, so a segment whose samples state their
 * durations lasts what they add up to.
 * @internal
 */
export const durationsOf = (track: IngestTrack): ReadonlyArray<number> => {
  const deltas = track.segments.map((segment, index) => {
    const next = track.segments[index + 1]
    if (next === undefined || next.timescale !== segment.timescale || next.period !== segment.period) return null
    if (next.discontinuity && segment.measured !== null) return segment.measured / segment.timescale
    return (next.decodeTime - segment.decodeTime) / segment.timescale
  })
  const measured = deltas.findLast((delta) => delta !== null && delta > 0) ?? UNMEASURED_SECONDS
  return deltas.map((delta) => (delta === null || delta <= 0 ? measured : delta))
}

/** A segment whose samples do not fill the span its own timeline gives it, both in the track's timescale. */
export interface Drift {
  readonly key: string
  readonly measured: number
  readonly spanned: number
}

/** A gap or overlap in the publisher's own timeline. Nothing served depends on it: parts and segments both go by decode times. @internal */
export const driftOf = (track: IngestTrack, index: number): Drift | undefined => {
  const segment = track.segments[index]
  const next = track.segments[index + 1]
  if (segment === undefined || next === undefined || segment.measured === null || next.period !== segment.period) return undefined
  const spanned = next.decodeTime - segment.decodeTime
  return segment.measured === spanned ? undefined : { key: segment.key, measured: segment.measured, spanned }
}

/** One part of a segment still being written: where it lies in the segment, and how long it lasts. */
export interface IngestPart {
  readonly offset: number
  readonly size: number
  readonly duration: number
  readonly independent: boolean
}

/**
 * A chunk lasts until the next starts. The newest has nothing to measure against, so it is left out and a
 * preload hint names it; a segment that arrived in one piece has no parts.
 * @internal
 */
export const partsOf = (track: IngestTrack, index: number): ReadonlyArray<IngestPart> => {
  const segment = track.segments[index]
  if (segment === undefined || segment.chunks.length < 2) return []
  const following = track.segments[index + 1]
  const after = following?.period === segment.period ? following.decodeTime : undefined
  return segment.chunks.flatMap((chunk, at) => {
    const next = segment.chunks[at + 1]?.decodeTime ?? after
    if (next === undefined) return []
    const duration = (next - chunk.decodeTime) / track.timescale
    return duration > 0 ? [{ offset: chunk.offset, size: chunk.size, duration, independent: chunk.independent }] : []
  })
}

/** The longest part the window holds: what `PART-TARGET` states, and what `PART-HOLD-BACK` is three of. @internal */
export const partTargetOf = (track: IngestTrack): number => {
  let longest = 0
  for (let index = 0; index < track.segments.length; index++) {
    for (const part of partsOf(track, index)) {
      if (part.duration > longest) longest = part.duration
    }
  }
  return longest
}

/** The segment still being written: the newest, on a track whose publisher pushes in chunks. */
export const edgeIndexOf = (track: IngestTrack): number | null =>
  track.segments.some((segment) => segment.chunks.length > 1) ? track.segments.length - 1 : null

/** The longest segment, folded rather than spread: a deep window holds more durations than a call can pass. @internal */
export const targetOf = (durations: ReadonlyArray<number>): number => {
  let longest = 0
  for (const seconds of durations) if (seconds > longest) longest = seconds
  return longest
}

/** @internal */
export const bandwidthOf = (track: IngestTrack, durations: ReadonlyArray<number>): number => {
  let peak = 0
  for (const [index, segment] of track.segments.entries()) {
    const bits = (segment.size * 8) / durations[index]!
    if (bits > peak) peak = bits
  }
  return Math.round(peak)
}

/** Pushes a channel may take without a track before it stops being offered; `Infinity` never withdraws one. */
export const TRACK_BEHIND_BY = Number.POSITIVE_INFINITY

/**
 * The tracks a manifest may offer: video, audio and WebVTT text. Timed metadata (`.cmfm`, id3 or SCTE carriage) is
 * pushed alongside the media and is not playable, so it is left out of HLS and DASH alike. `behindBy` is how far behind
 * the channel's push count a track may fall before it is withdrawn, measured from the newest segment of any of its
 * identities, every one of which holding a segment is offered.
 * @internal
 */
export const playableIn = (window: ChannelWindow, behindBy: number): ReadonlyArray<IngestTrack> =>
  window.tracks.filter((track) => {
    if (track.segments.length === 0 || track.initKey === null || track.kind === "other") return false
    const heard = Math.max(...window.tracks.filter((each) => each.id === track.id).flatMap((each) => each.segments.slice(-1).map(({ pushedAt }) => pushedAt)))
    return window.pushes - heard <= behindBy
  })

/** Every event the track's held segments carry, with its times in seconds on the channel's own timeline. @internal */
export const eventsOf = (track: IngestTrack): ReadonlyArray<IngestEvent> =>
  track.segments.flatMap((segment) =>
    segment.events.map((event) => ({
      ...event,
      presentation: event.presentation / track.timescale + segment.shift,
      duration: event.duration / track.timescale
    }))
  )

/**
 * Segments of the serving pipeline's silence after which another pipeline's pushes are served; `INGEST_DEFAULTS.failoverSegments`
 * is this. Counted in the served track's own segment durations, so a channel of six-second segments is not failed over
 * between two of them.
 */
export const FAILOVER_SEGMENTS = 3

/** One pipeline's copy of a segment, as a `PipelineChoice` weighs it. */
export interface ScoredSegment {
  readonly pipeline: string
  /** The media quality confidence score the publisher stated, 0 to 100, or `null` for none. */
  readonly quality: number | null
}

/**
 * The deployment's rule for which pipeline's copy of one segment a channel serves, when two pipelines pushed the same
 * media: `true` serves `other`'s in place of the one `served` holds. `higherQuality` is one rule; a deployment that
 * prefers an input on a tie, as MediaPackage's preferred input does, writes its own.
 */
export type PipelineChoice = (served: ScoredSegment, other: ScoredSegment) => boolean

/** MediaPackage's MQCS input selection: the copy whose publisher stated the higher score, the served one where either stated none or they tie. */
export const higherQuality: PipelineChoice = (served, other) => served.quality !== null && other.quality !== null && other.quality > served.quality

/**
 * The served segment `segment` is another pipeline's copy of: the one starting within half the served track's
 * cadence of it, so a first segment opened a few frames earlier on one pipeline still matches.
 */
const sameSlotIn = (
  served: IngestTrack,
  segment: { readonly decodeTime: number; readonly timescale: number }
): IngestTrack["segments"][number] | undefined => {
  const half = (durationsOf(served).at(-1) ?? UNMEASURED_SECONDS) / 2
  return served.segments.find((each) => Math.abs(each.decodeTime / each.timescale - segment.decodeTime / segment.timescale) < half)
}

/**
 * Whether a segment comes after the served track's newest: it starts past the newest's middle, so the same
 * segment number from another pipeline, whose first segment may open a few frames earlier, never counts twice.
 */
const isAhead = (served: IngestTrack, segment: { readonly decodeTime: number; readonly timescale: number }): boolean => {
  const newest = served.segments.at(-1)
  if (newest === undefined) return true
  return segment.decodeTime / segment.timescale > newest.decodeTime / newest.timescale + durationsOf(served).at(-1)! / 2
}

/**
 * The serving pipeline has delivered nothing of the track for `failoverSegments` of its segments, so another
 * pipeline's next segment is served instead and the channel stays on that one until it too stops: MediaPackage v2's
 * input redundancy, which serves one of two inputs and switches when the active one misses segments.
 */
const stoppedServing = (served: IngestTrack, now: number, failoverSegments: number): boolean =>
  now - served.heardAt > failoverSegments * (durationsOf(served).at(-1) ?? UNMEASURED_SECONDS) * 1000

/**
 * One push's effect on a channel, as the writer decided it. A reader applies these and holds no
 * `Retention` of its own, so two instances configured differently fold one log to the same window.
 */
const CHANGES = {
  described: strippedStruct({
    kind: literal("described"),
    /** The track as the init described it, carrying no segments: a reader keeps the ones it holds. */
    track: IngestTrack
  }),
  appended: strippedStruct({
    kind: literal("appended"),
    track: string,
    /** The pipeline that pushed it, which `trackOf` routes to the served track or its standby. */
    pipeline: string,
    segment: IngestSegment,
    dropped: array(string),
    /** The channel's timeline zero where this push established it, `null` where it already had one. */
    startedAt: nullOr(number),
    /** The track as these bytes left it, carrying no segments; `null` leaves it as the window holds it. */
    described: nullOr(IngestTrack),
    /** Epoch milliseconds it arrived, which becomes its track's `heardAt`. */
    at: number
  }),
  "failed-over": strippedStruct({
    kind: literal("failed-over"),
    /** The served track as the new pipeline describes it, carrying no segments. */
    track: IngestTrack,
    /** The standby's segments past the served newest, placed on the served timeline, this push's last. */
    segments: array(IngestSegment),
    dropped: array(string),
    startedAt: nullOr(number),
    at: number
  }),
  replaced: strippedStruct({
    kind: literal("replaced"),
    track: string,
    /** The served segment another pipeline's copy of the same media takes the place of. */
    key: string,
    segment: IngestSegment
  }),
  removed: strippedStruct({ kind: literal("removed"), key: string }),
  "passed-through": strippedStruct({ kind: literal("passed-through") })
}

const WindowChange = union(Object.values(CHANGES))
export type WindowChange = Infer<typeof WindowChange>

/** @internal */
export const WindowRecord = strippedStruct({ n: int, change: WindowChange })
export type WindowRecord = Infer<typeof WindowRecord>

const grownBy = (track: IngestTrack, segments: ReadonlyArray<IngestSegment>, dropped: ReadonlyArray<string>, heardAt: number): IngestTrack => {
  const keys = new Set(segments.map((each) => each.key))
  const kept = [...track.segments.filter((each) => !keys.has(each.key)), ...segments].sort(byTimeline)
  const left = kept.filter((each) => !dropped.includes(each.key))
  const gone = kept.filter((each) => dropped.includes(each.key))
  const grown = { ...track, heardAt, segments: left, evicted: track.evicted + gone.length, evictedBreaks: track.evictedBreaks + breaksIn(gone) }
  return { ...grown, segments: withoutStaleParts(grown, durationsOf(grown)) }
}

const withoutKey = (key: string) => (track: IngestTrack) => {
  const held = track.segments.some((each) => each.key === key) ? removed(track, key) : track
  return held.initKey === key ? { ...held, initKey: null, initStoredAt: null } : held
}

/** A window with one record applied. `pushes` is the record's own `n`, so a fold never counts them itself. */
export const folded = (window: ChannelWindow, { change, n }: WindowRecord): ChannelWindow => {
  const at = { ...window, pushes: n }
  if (change.kind === "passed-through") return { ...at, passedThrough: true }
  if (change.kind === "replaced") {
    const swapped = (track: IngestTrack) => ({ ...track, segments: track.segments.map((each) => (each.key === change.key ? change.segment : each)) })
    return { ...at, tracks: at.tracks.map((each) => (each.id === change.track ? swapped(each) : each)) }
  }
  if (change.kind === "removed") return { ...at, tracks: at.tracks.map(withoutKey(change.key)), standby: at.standby.map(withoutKey(change.key)) }
  if (change.kind === "described") {
    const held = trackOf(at, change.track.id, change.track.pipeline)
    if (held !== undefined && held.identity !== change.track.identity) return withTrack(at, change.track)
    return withTrack(at, { ...change.track, segments: held?.segments ?? [], evicted: held?.evicted ?? 0, evictedBreaks: held?.evictedBreaks ?? 0 })
  }
  if (change.kind === "failed-over") {
    const served = trackIn(at, change.track.id)
    if (served === undefined) return at
    const track = grownBy({ ...change.track, segments: served.segments, evicted: served.evicted, evictedBreaks: served.evictedBreaks }, change.segments, change.dropped, change.at)
    const moved = {
      ...at,
      tracks: at.tracks.map((each) => (each.id === track.id && each.identity === track.identity ? track : each)),
      standby: at.standby.filter((each) => each.id !== track.id || each.pipeline !== track.pipeline)
    }
    return change.startedAt === null ? moved : { ...moved, startedAt: change.startedAt }
  }
  const known = trackOf(at, change.track, change.pipeline)
  const track = change.described === null
    ? known
    : { ...change.described, segments: known?.segments ?? [], evicted: known?.evicted ?? 0, evictedBreaks: known?.evictedBreaks ?? 0 }
  if (track === undefined) return at
  const grown = grownBy(track, [change.segment], change.dropped, change.at)
  const held = withTrack(at, grown)
  const trimmed = serves(at, change.track, change.pipeline) ? withoutClosed(held, grown, [...change.dropped, change.segment.key]) : held
  return change.startedAt === null ? trimmed : { ...trimmed, startedAt: change.startedAt }
}

/** `keys` taken out of the identities `track` closed, and any that then holds nothing gone: a key the newest reuses is its own from then on. */
const withoutClosed = (window: ChannelWindow, track: IngestTrack, keys: ReadonlyArray<string>): ChannelWindow => ({
  ...window,
  tracks: window.tracks.flatMap((each) => {
    if (each.id !== track.id || each.identity >= track.identity) return [each]
    const left = keys.reduce((held, key) => (held.segments.some((segment) => segment.key === key) ? removed(held, key) : held), each)
    return left.segments.length === 0 ? [] : [left]
  })
})

/** How many events one segment may carry into the window; a publisher repeating a signal must not grow it. */
const EVENTS_PER_SEGMENT = 8

/** The largest event message, in bytes, a window keeps; a larger one is dropped and its segment kept. */
const EVENT_MESSAGE_BYTES = 4096

/**
 * What the pushed bytes signal, in the track's own timescale. An `emsg` version 1, which SCTE 214-1 7.7.3
 * requires, states an absolute time; a version 0 a delta from the segment's start, and an `emib` a delta from the
 * sample of the event message track that encloses it.
 * @internal
 */
export const signalsOf = (bytes: Uint8Array, timescale: number, decodeTime: number): ReadonlyArray<IngestEvent> => {
  const ticks = (seconds: number) => Math.round(seconds * timescale)
  const inband = eventsIn(bytes).filter(({ message }) => message.length <= EVENT_MESSAGE_BYTES).map(({ duration, id, message, presentation, relative, scheme }) => ({
    scheme,
    id,
    presentation: (relative ? decodeTime : 0) + ticks(presentation),
    duration: ticks(duration),
    message: base64Of(message)
  }))
  const tracked = trackedEventsIn(bytes, timescale).filter(({ message }) => message.length <= EVENT_MESSAGE_BYTES).map(({ at, delta, duration, id, message, scheme }) => ({
    scheme,
    id,
    presentation: at + ticks(delta),
    duration: ticks(duration),
    message: base64Of(message)
  }))
  return [...inband, ...tracked].slice(0, EVENTS_PER_SEGMENT)
}

/** @internal */
export interface Revision {
  readonly change: WindowChange
  readonly dropped: ReadonlyArray<string>
}

/** @internal */
export const nothingDropped = (change: WindowChange): Revision => ({ change, dropped: [] })

/** @internal */
export const kindOf = (object: IngestPath, held: IngestTrack | undefined): IngestTrack["kind"] => {
  if (object.kind === "video" || object.kind === "audio" || object.kind === "text") return object.kind
  if (object.kind === "unknown" && held !== undefined) return held.kind
  return "other"
}

/** @internal */
export interface Shaping {
  readonly failoverSegments: number
  readonly jumpSeconds: number
  readonly pipelineChoice: PipelineChoice
  readonly windowSeconds: number
  readonly windowBytes: number
  readonly gapRatio: number
}

/** @internal */
export const retentionOf = ({ gapRatio, windowBytes, windowSeconds }: Shaping): Retention => ({ seconds: windowSeconds, bytes: windowBytes, gapRatio })

/** @internal */
export type Pushed = Omit<Parameters<typeof appended>[1], "period" | "shift"> & { readonly timescale: number }

/**
 * A push from a pipeline that does not serve the track. It is held in that pipeline's standby track, less
 * whatever the served track has already passed, until the serving pipeline stops (`stoppedServing`): then
 * the held segments past the served newest, and this one, join the served track on its timeline, and the
 * track is this pipeline's from then on. A key the served track names is never let go of here, since its
 * bytes are what a player is served. A copy of a segment the served track holds is served in its place where
 * `pipelineChoice` prefers it: it keeps the slot's number and placement, so a reload reads the same timeline.
 * @internal
 */
export const standingBy = (shaping: Shaping, window: ChannelWindow, served: IngestTrack, standby: IngestTrack, pushed: Pushed, now: number): Revision => {
  const { failoverSegments, jumpSeconds, pipelineChoice } = shaping
  const retention = retentionOf(shaping)
  const servedKeys = new Set(served.segments.map((each) => each.key))
  if (stoppedServing(served, now, failoverSegments) && isAhead(served, pushed)) {
    const pending = [...standby.segments.filter((each) => each.key !== pushed.key && isAhead(served, each)), pushed]
    let track: IngestTrack = {
      ...served,
      pipeline: standby.pipeline,
      initKey: standby.initKey,
      initPushedAt: standby.initPushedAt,
      trackId: standby.trackId,
      timescale: standby.timescale
    }
    const dropped: Array<string> = []
    for (const each of pending) {
      const step = appended(track, { ...each, ...placementOf(window, track, each, now, jumpSeconds) }, retention)
      track = step.track
      dropped.push(...step.dropped)
    }
    const promoted = new Set(pending.map((each) => each.key))
    const segments = track.segments.filter((each) => promoted.has(each.key))
    const [first] = segments
    const goes = [...dropped, ...standby.segments.filter((each) => !promoted.has(each.key) && !servedKeys.has(each.key)).map((each) => each.key)]
    return {
      change: {
        kind: "failed-over",
        track: { ...track, heardAt: now, segments: [] },
        segments,
        dropped: goes,
        startedAt: window.startedAt === null && first !== undefined ? now - channelSecondsOf(first) * 1000 : null,
        at: now
      },
      dropped: goes
    }
  }
  const copied = isAhead(served, pushed) ? undefined : sameSlotIn(served, pushed)
  if (copied !== undefined && copied.key !== pushed.key && pipelineChoice({ pipeline: served.pipeline, quality: copied.quality }, { pipeline: standby.pipeline, quality: pushed.quality })) {
    const segment = { ...pushed, timescale: copied.timescale, discontinuity: copied.discontinuity, gap: copied.gap, period: copied.period, shift: copied.shift }
    return { change: { kind: "replaced", track: served.id, key: copied.key, segment }, dropped: [copied.key] }
  }
  const step = appended(standby, { ...pushed, period: 0, shift: 0 }, retention)
  const goes = [...step.dropped, ...step.track.segments.filter((each) => !isAhead(served, each)).map((each) => each.key)]
    .filter((each) => !servedKeys.has(each))
  return {
    change: { kind: "appended", track: standby.id, pipeline: standby.pipeline, segment: step.added, dropped: goes, startedAt: null, described: null, at: now },
    dropped: goes
  }
}

/**
 * Another pipeline's copy of the segment the serving pipeline just pushed, held in standby because it arrived first,
 * where `choice` serves it instead. Pipelines are epoch-locked, so a copy decodes under the served init.
 * @internal
 */
export const betterCopyOf = (window: ChannelWindow, track: string, pipeline: string, pushed: Pushed, choice: PipelineChoice) =>
  window.standby
    .filter((each) => each.id === track && each.pipeline !== pipeline)
    .flatMap((each) => {
      const copied = sameSlotIn(each, pushed)
      return copied !== undefined && choice({ pipeline, quality: pushed.quality }, { pipeline: each.pipeline, quality: copied.quality }) ? [copied] : []
    })
    .at(0)
