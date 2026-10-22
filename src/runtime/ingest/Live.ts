import { sum, windowDepthOf } from "beeframe/base/Numbers"
import {
  bandwidthOf,
  type ChannelWindow,
  channelSecondsOf,
  durationsOf,
  edgeIndexOf,
  eventsOf,
  type IngestPart,
  type IngestTrack,
  partsOf,
  partTargetOf,
  playableIn,
  targetOf
} from "./Window.ts"
import { inWindow, listedWindowOf, retainsParts } from "beeframe/http/Reload"
import { ID3_SCHEME } from "beeframe/scte35/Emsg"
import { eventIdOf } from "beeframe/scte35"

/** A signal a publisher placed on the timeline, with its payload as the publisher wrote it, base64. */
export interface TimedEvent {
  readonly scheme: string
  readonly id: number
  readonly start: number
  readonly duration: number
  readonly message: string
  readonly variables?: Readonly<Record<string, string>> | undefined
}

export interface IndexedSegment {
  readonly n: number
  readonly start: number
  readonly duration: number
  readonly decodeTime: number
  readonly location: SegmentLocation
  readonly discontinuity?: boolean | undefined
  readonly gap?: boolean | undefined
  readonly period?: Period | undefined
}

export interface Period {
  readonly start: number
  readonly offset: number
  readonly init?: number | undefined
}

export type SegmentLocation = { readonly _tag: "InFile"; readonly begin: number; readonly end: number }

export type Colour = NonNullable<IngestTrack["colour"]>

export type DolbyVision = NonNullable<IngestTrack["dolbyVision"]>

export type RenditionFacts = Pick<IndexedRendition, "trackId" | "timescale" | "codecs" | "width" | "height" | "channels" | "sampleRate" | "colour" | "dolbyVision" | "views" | "projection" | "interlaced">

export interface IndexedRendition {
  readonly id: string
  readonly kind: "video" | "audio"
  readonly trackId: number
  readonly timescale: number
  readonly init: SegmentLocation
  readonly codecs: string | null
  readonly bandwidth: number
  readonly averageBandwidth?: number | undefined
  readonly width: number | null
  readonly height: number | null
  readonly language: string | null
  readonly channels?: number | undefined
  readonly sampleRate?: number | undefined
  readonly colour?: Colour | undefined
  readonly dolbyVision?: DolbyVision | undefined
  readonly views?: number | undefined
  readonly projection?: "rect" | "equi" | "hequ" | "fish" | "prim" | undefined
  readonly interlaced?: boolean | undefined
  readonly segments: ReadonlyArray<IndexedSegment>
  readonly discontinuitySequence?: number | undefined
  readonly earlier?: ReadonlyArray<RenditionFacts & { readonly until: number }> | undefined
}

export interface IndexedText {
  readonly id: string
  readonly codecs: string | null
  readonly timescale: number
  readonly language: string | null
  readonly bandwidth: number
  readonly segments: ReadonlyArray<IndexedSegment>
  readonly discontinuitySequence?: number | undefined
}

export interface SegmentIndex {
  readonly stream: string
  readonly renditions: ReadonlyArray<IndexedRendition>
  readonly text?: ReadonlyArray<IndexedText> | undefined
  readonly events?: ReadonlyArray<TimedEvent> | undefined
  readonly id3?: ReadonlyArray<TimedEvent> | undefined
}

export interface LiveEdge {
  readonly availabilityStartTime: number
  readonly minimumUpdatePeriod: number | null
  readonly timeShiftBufferDepth: number
}

export type LivePart = IngestPart

export interface LivePartial {
  readonly n: number
  readonly parts: ReadonlyArray<LivePart>
  readonly hint: number | null
  readonly partTarget: number
  readonly duration: number
  readonly retained: ReadonlyMap<number, ReadonlyArray<LivePart>>
}

export interface LiveChannel {
  readonly index: SegmentIndex
  readonly edge: LiveEdge
  readonly target: number
  readonly partTarget: number
  readonly heardAt: number | null
  keyOf(rendition: string, n: number): string | undefined
  initKeyOf(rendition: string, n: number | undefined): string | undefined
  pushedAtOf(rendition: string, n: number): number | undefined
  qualityOf(rendition: string, n: number): number | null
  initPushedAtOf(rendition: string, n: number | undefined): number | undefined
  partialOf(rendition: string): LivePartial | undefined
  partsOf(rendition: string, n: number): ReadonlyArray<LivePart>
}

/** Pushed media is served whole, as it arrived, so a segment's byte range in a source means nothing here. */
const WHOLE: SegmentLocation = { _tag: "InFile", begin: 0, end: 0 }

/**
 * Everything a render reads of one identity of a track, read once. An identity is immutable for the life of a window, and
 * its durations are a map over every segment and its edge a scan of every segment: a six-hour window
 * holds ten thousand.
 */
interface Facts {
  readonly track: IngestTrack
  readonly durations: ReadonlyArray<number>
  /** The segment still being written, by index; `null` on a track whose publisher pushes whole segments. */
  readonly edge: number | null
  /** The segments a playlist lists: a segment still being written is not one, its parts stand for it. */
  readonly complete: IngestTrack["segments"]
  readonly partTarget: number
}

/**
 * Only the Periods every track has reached are listed, so a track whose jump is still to arrive is never served as
 * continuing. Only the newest identity is still being written.
 */
const factsOf = (reached: number, newest: IngestTrack) => (track: IngestTrack): Facts => {
  const listable = track.segments.findLastIndex((segment) => segment.period <= reached) + 1
  const writing = track === newest ? edgeIndexOf(track) : null
  const edge = writing !== null && writing < listable ? writing : null
  return {
    track,
    durations: durationsOf(track),
    edge,
    complete: track.segments.slice(0, edge ?? listable),
    partTarget: partTargetOf(track)
  }
}

/** What a manifest lists of the window. Each segment keeps its number in the whole window, listed or not. */
export interface Listing {
  /** Seconds to list, back from the live edge; `null` lists all of them. Ignored when `within` is set. */
  readonly seconds: number | null
  /** Epoch seconds `[start, end)` a request names, or `null` for the live edge. */
  readonly within: { readonly start: number; readonly end: number } | null
}

/** Where a listing falls on the wall clock: `epochZero` the epoch seconds the channel's presentation time 0 falls on. */
interface Span {
  readonly within: Listing["within"]
  readonly epochZero: number
}

/** Each segment is numbered from what the window has already let go of, so it keeps its number as the window slides. */
const textOf = ({ epochZero, within }: Span) => ({ complete: whole, durations, track }: Facts): IndexedText => {
  const numbered = whole.map((segment, index) => [segment, index] as const)
  const kept = within === null ? numbered : numbered.filter(([segment, index]) => {
    return inWindow(epochZero + channelSecondsOf(segment), durations[index]!, within)
  })
  const skipped = kept.length === 0 ? whole : whole.slice(0, kept[0]![1])
  return {
    id: track.id,
    codecs: track.codecs,
    timescale: track.timescale,
    bandwidth: bandwidthOf(track, durations),
    language: track.language,
    discontinuitySequence: track.evictedBreaks + skipped.filter((segment) => segment.discontinuity).length,
    segments: kept.map(([segment, index]) => ({
      n: track.evicted + index,
      start: channelSecondsOf(segment),
      duration: durations[index]!,
      decodeTime: segment.decodeTime,
      location: WHOLE,
      discontinuity: segment.discontinuity,
      gap: segment.gap,
      period: track.opensAt > 0 ? { start: segment.period, offset: segment.shift, init: track.opensAt } : { start: segment.period, offset: segment.shift }
    }))
  }
}

const renditionOf = (span: Span) => (facts: Facts): IndexedRendition => {
  const { track } = facts
  return {
    ...textOf(span)(facts),
    kind: track.kind === "audio" ? "audio" : "video",
    trackId: track.trackId,
    init: WHOLE,
    averageBandwidth: track.segments.length === 0 ? undefined : Math.round((sum(track.segments.map(({ size }) => size)) * 8) / sum(facts.durations)),
    width: track.width,
    height: track.height,
    channels: track.channels ?? undefined,
    sampleRate: track.sampleRate ?? undefined,
    colour: track.colour ?? undefined,
    dolbyVision: track.dolbyVision ?? undefined,
    views: track.views ?? undefined,
    projection: track.projection ?? undefined,
    interlaced: track.interlaced
  }
}

const joinedOf = <R extends IndexedText>(listed: ReadonlyArray<R>): R => {
  const newest = listed.at(-1)!
  const first = listed.find(({ segments }) => segments.length > 0) ?? newest
  return {
    ...newest,
    segments: listed.flatMap(({ segments }) => segments),
    bandwidth: Math.max(...listed.map(({ bandwidth }) => bandwidth)),
    discontinuitySequence: first.discontinuitySequence
  }
}

const factsIn = ({ channels, codecs, colour, dolbyVision, height, interlaced, projection, sampleRate, timescale, trackId, views, width }: IndexedRendition): RenditionFacts =>
  ({ trackId, timescale, codecs, width, height, channels, sampleRate, colour, dolbyVision, views, projection, interlaced })

const joinedRenditionOf = (span: Span) => (identities: ReadonlyArray<Facts>): IndexedRendition => {
  const listed = identities.map(renditionOf(span))
  const joined = joinedOf(listed)
  if (listed.length === 1) return joined
  return { ...joined, earlier: listed.slice(0, -1).map((each, at) => ({ ...factsIn(each), until: identities[at + 1]!.track.opensAt })) }
}

/** No successor has measured the partial segment yet, so the cadence so far is what it is stated to last. */
const partialOf = ({ durations, edge, partTarget: target, track }: Facts): LivePartial | undefined => {
  if (edge === null || target <= 0) return undefined
  const parts = partsOf(track, edge)
  const duration = durations[edge]!
  const startOf = (index: number) => channelSecondsOf(track.segments[index]!)
  const end = startOf(edge) + duration
  const holds = retainsParts(durations)
  const retained = new Map<number, ReadonlyArray<IngestPart>>()
  for (let index = 0; index < edge; index++) {
    if (!holds(startOf(index), end)) continue
    const held = partsOf(track, index)
    if (held.length > 0) retained.set(track.evicted + index, held)
  }
  return {
    n: track.evicted + edge,
    parts,
    hint: track.segments[edge]!.chunks[parts.length]?.offset ?? null,
    partTarget: target,
    duration,
    retained
  }
}

/**
 * What every track of the channel signalled, on the presentation timeline the manifests state. A publisher
 * repeats a signal in each segment it reaches, so the same scheme and id is one event however often it came.
 */
const signalsIn = (window: ChannelWindow): ReadonlyArray<TimedEvent> => {
  const seen = new Map<string, TimedEvent>()
  for (const track of window.tracks) {
    for (const event of eventsOf(track)) {
      if (track.kind === "other" && event.scheme === ID3_SCHEME) continue
      const key = `${event.scheme}/${event.id}`
      if (!seen.has(key)) seen.set(key, { scheme: event.scheme, id: event.id, start: event.presentation, duration: event.duration, message: event.message })
    }
  }
  return [...seen.values()].sort((a, b) => a.start - b.start)
}

/**
 * The ID3 tags of the channel's timed-metadata tracks, one per time and payload however many pipelines pushed it. MediaLive
 * states id `0` for every tag, and a player keeps one event per id, so each is given its millisecond on the timeline.
 */
const id3In = (window: ChannelWindow): ReadonlyArray<TimedEvent> | undefined => {
  const seen = new Map<string, TimedEvent>()
  for (const event of window.tracks.filter(({ kind }) => kind === "other").flatMap(eventsOf)) {
    const key = `${event.presentation}/${event.message}`
    if (event.scheme === ID3_SCHEME && !seen.has(key)) {
      seen.set(key, { scheme: event.scheme, id: eventIdOf(event.presentation), start: event.presentation, duration: event.duration, message: event.message })
    }
  }
  return seen.size === 0 ? undefined : [...seen.values()].sort((a, b) => a.start - b.start)
}

/** A listing of everything the window retains, narrowed neither by seconds nor by a range. */
export const WHOLE_WINDOW: Listing = { seconds: null, within: null }

/**
 * A track whose only segment is still being written has nothing whole to offer yet. One wall-clock
 * cut-off holds for every track, since audio and video segment lengths differ; a narrowed window states
 * only the signals that fall in it; and `timeShiftBufferDepth` is what the manifest lists (the shortest
 * track's), not what the window retains, or the MPD promises media it cannot address. A text track is listed
 * beside the media and decides neither the depth nor the end, and a channel of text alone is nothing to play.
 */
const liveChannelOf = (
  window: ChannelWindow,
  listing: Listing,
  behindBy: number
): LiveChannel | undefined => {
  const grouped = [...Map.groupBy(playableIn(window, behindBy), ({ id }) => id).values()]
  const reached = Math.min(...grouped.map((identities) => identities.at(-1)!.segments.at(-1)!.period))
  const tracks = grouped
    .map((identities) => identities.map(factsOf(reached, identities.at(-1)!)))
    .filter((identities) => identities.some(({ complete }) => complete.length > 0))

  const media = tracks.filter((identities) => identities.at(-1)!.track.kind !== "text")
  const { startedAt } = window
  if (media.length === 0 || startedAt === null) return undefined
  const target = Math.max(...tracks.flat().map(({ durations }) => targetOf(durations)))
  const held = new Map(tracks.map((identities): readonly [string, ReadonlyArray<Facts>] => [identities[0]!.track.id, identities]))
  const epochZero = startedAt / 1000
  const edge = Math.max(...tracks.map((identities) => {
    const { complete, durations } = identities.findLast(({ complete }) => complete.length > 0)!
    const last = complete.length - 1
    return epochZero + channelSecondsOf(complete[last]!) + durations[last]!
  }))
  const within = listedWindowOf(listing, edge)
  const span = { within, epochZero }
  const renditions = media.map(joinedRenditionOf(span))
  const text = tracks.filter((identities) => identities.at(-1)!.track.kind === "text").map((identities) => joinedOf(identities.map(textOf(span))))
  const listed = (signalled: ReadonlyArray<TimedEvent>) => within === null
    ? signalled
    : signalled.filter((event) => inWindow(epochZero + event.start, event.duration, within))
  const events = listed(signalsIn(window))
  const id3 = id3In(window)
  const segmentAt = (rendition: string, n: number) => {
    for (const { track } of held.get(rendition) ?? []) {
      const segment = track.segments[n - track.evicted]
      if (segment !== undefined) return { track, index: n - track.evicted, segment }
    }
    return undefined
  }
  const decodingUnder = (rendition: string, n: number | undefined) => {
    const identities = held.get(rendition)?.map(({ track }) => track)
    if (identities === undefined) return undefined
    if (n === undefined) return identities.find(({ opensAt }) => opensAt === 0) ?? identities.at(-1)
    return segmentAt(rendition, n)?.track ?? identities.find(({ opensAt }) => opensAt === n)
  }
  const index: SegmentIndex = { stream: window.channel, renditions, text, events }
  return {
    index: id3 === undefined ? index : { ...index, id3: listed(id3) },
    target,
    partTarget: Math.max(0, ...tracks.flat().map(({ partTarget }) => partTarget)),
    heardAt: Math.min(...media.map((identities) => identities.at(-1)!.track.heardAt)),
    edge: {
      availabilityStartTime: startedAt,
      minimumUpdatePeriod: media.every((identities) => identities.at(-1)!.track.segments.at(-1)?.last === true) ? null : target,
      timeShiftBufferDepth: windowDepthOf(renditions)
    },
    keyOf: (rendition, n) => segmentAt(rendition, n)?.segment.key,
    initKeyOf: (rendition, n) => {
      const track = decodingUnder(rendition, n)
      return track?.initStoredAt ?? track?.initKey ?? undefined
    },
    pushedAtOf: (rendition, n) => segmentAt(rendition, n)?.segment.pushedAt,
    qualityOf: (rendition, n) => segmentAt(rendition, n)?.segment.quality ?? null,
    initPushedAtOf: (rendition, n) => decodingUnder(rendition, n)?.initPushedAt,
    partialOf: (rendition) => {
      const newest = held.get(rendition)?.at(-1)
      return newest === undefined ? undefined : partialOf(newest)
    },
    partsOf: (rendition, n) => {
      const at = segmentAt(rendition, n)
      return at === undefined ? [] : partsOf(at.track, at.index)
    }
  }
}

/**
 * What a reader of a channel is served from, which `beeframe/packager` reads as its `LiveSource`. Every type here is
 * that folder's, declared again structurally because neither folder may import the other; their docs are its.
 */
export interface LiveSource {
  window(): Promise<LiveWindow>
  latestWindow(): Promise<LiveWindow>
  bytesOf(key: string): Promise<Uint8Array | undefined>
  objectOf(path: string): Promise<PushedObject | undefined>
}

export interface PushedObject {
  readonly bytes: Uint8Array
  readonly contentType: string
  readonly revision: string
}

export interface LiveWindow {
  readonly revision: number
  readonly passedThrough: boolean
  readonly listed: (listing: Listing) => LiveChannel | undefined
}

export const liveWindowOf = (window: ChannelWindow, behindBy: number): LiveWindow => ({
  revision: window.pushes,
  passedThrough: window.passedThrough,
  listed: (listing) => liveChannelOf(window, listing, behindBy)
})
