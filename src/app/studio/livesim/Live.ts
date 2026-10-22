import { Bounded } from "beeframe/base/Bounded"
import { sum } from "beeframe/base/Numbers"
import { getInitSegmentTimescales, getSegmentDecodeTime, insertBoxesBeforeMoof, iterateIsobmffBoxes, type SegmentPart, serializeManifest, setSegmentDecodeTime } from "mediabunny"
import { type Bundle, BUNDLE_EPOCH, BUNDLE_NAMING, bundleFileOf, bundleMediaOf, Manifests, textOf } from "./Bundle.ts"
import type { IndexedRendition } from "beeframe/packager/Engine"
import { finishedSegmentsChannelOf, type LiveChannel, type LivePartial, type Listing, type LiveWindow } from "beeframe/packager/LiveSource"
import { type LiveEdge, manifestOf, PLAIN_MANIFEST, subtitlePlaylistOf, targetOf, versioned } from "beeframe/packager/Manifest"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { bundleIndexOf, durationOf, producingAt, startOf } from "./Clock.ts"
import { emsgOf, type InbandEvent } from "beeframe/scte35/Emsg"
import { inWindow, type ListedWindow, listedWindowOf, retainsParts, retainsSegments } from "beeframe/http/Reload"

export interface LiveOptions {
  readonly lowLatency: boolean
  /** Segments each playlist lists. */
  readonly window: number
  /** Epoch seconds the event ends; `null` runs forever. */
  readonly endsAt: number | null
}

export interface LiveSegment {
  readonly file: string
  /** Presentation seconds the bundle file's `tfdt` must be rebased onto (`setSegmentDecodeTime`) before serving. */
  readonly startsAt: number
}

export interface LiveInstant {
  readonly manifests: ReadonlyMap<string, string>
  readonly segments: ReadonlyMap<string, LiveSegment>
  /** The in-progress segment of each rendition, as its parts; empty unless low latency. */
  readonly parts: ReadonlyMap<string, ReadonlyArray<SegmentPart>>
  /** The live event is over: the window is the final one, and no part is in production. */
  readonly ended: boolean
}

interface Rendition {
  readonly id: string
  readonly durations: Array<number>
  readonly files: ReadonlyArray<string>
}

/** A rendition's segment in production, as far as its `ready` parts of `cut`. */
interface Edge {
  readonly rendition: Rendition
  readonly number: number
  readonly cut: ReadonlyArray<SegmentPart>
  readonly ready: number
}

/**
 * What a live instant needs from a bundle that never changes with the clock, plus the latest instants served, one per
 * window, end and latency mode the bundle is played with: an instant only changes when a segment completes or, with low
 * latency, a part does.
 */
interface Looped {
  readonly master: string
  /** The index's renditions and the subtitle track, each with a segment file. */
  readonly renditions: ReadonlyMap<string, Rendition>
  /** Ids of the video renditions. */
  readonly video: ReadonlySet<string>
  readonly own: Array<number>
  /** The lead rendition's target duration, which the packager states as every live source's `@minimumUpdatePeriod`. */
  readonly target: number
  readonly period: number
  readonly timescales: Map<string, ReturnType<typeof getInitSegmentTimescales>>
  /** Rebased bytes by live segment name, `held` of them; a name always rebases to the same bytes. */
  rebased: Bounded<string, Uint8Array>
  /** The most segments an instant served names. */
  held: number
  readonly instants: Bounded<string, LiveInstant>
}

const byNumber = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })

const sources = new WeakMap<Bundle, Looped>()

const INSTANTS_KEPT = 16

const segmentOf = (name: string) => {
  const file = bundleFileOf(name)
  return file?.kind === "segment" ? file : undefined
}

const sourceOf = (bundle: Bundle): Looped => {
  const cached = sources.get(bundle)
  if (cached !== undefined) return cached
  const names = [...bundle.files.keys()].sort(byNumber)
  const { index, subtitles } = bundle
  const tracks = [...index.renditions, ...(subtitles === undefined ? [] : [subtitles])]
  const renditions = new Map(tracks.map(({ id, segments }) => [id, { id, durations: segments.map(({ duration }) => duration), files: names.filter((file) => segmentOf(file)?.rendition === id) }]))
  const lead = index.renditions.find(({ kind }) => kind === "video") ?? index.renditions[0]
  const own = lead === undefined ? [] : renditions.get(lead.id)!.durations
  if (own.length === 0) throw new Error("the bundle holds no media playlist with a segment to time a live stream by")
  const source: Looped = {
    master: textOf(bundle, Manifests.hls),
    renditions,
    video: new Set(index.renditions.filter(({ kind }) => kind === "video").map(({ id }) => id)),
    own,
    target: targetOf({ segments: own.map((duration) => ({ duration })) }),
    period: sum(own),
    timescales: new Map(),
    rebased: new Bounded({ capacity: 0 }),
    held: 0,
    instants: new Bounded({ capacity: INSTANTS_KEPT })
  }
  sources.set(bundle, source)
  return source
}

/** A segment at its place on the bundle's clock, in seconds from `BUNDLE_EPOCH`. */
interface Clocked {
  readonly n: number
  readonly start: number
  readonly duration: number
}

/** `rendition`'s whole segments by `now`, oldest first, back as far as `keeps` holds them. */
const wholeWhile = ({ durations }: Rendition, period: number, now: number, keeps: (segment: Clocked) => boolean): ReadonlyArray<Clocked> => {
  const whole: Array<Clocked> = []
  for (let n = producingAt({ durations, now, period }).number - 1; n >= 0; n--) {
    const segment = { n, start: startOf(n, durations, period), duration: durationOf(n, durations) }
    if (!keeps(segment)) break
    whole.push(segment)
  }
  return whole.reverse()
}

/** The media renditions of `bundle` that have segment files, each with its clock. */
const timedOf = (bundle: Bundle) => {
  const { renditions } = sourceOf(bundle)
  return bundle.index.renditions.flatMap((whole) => {
    const rendition = renditions.get(whole.id)!
    return rendition.files.length === 0 ? [] : [{ whole, rendition }]
  })
}

/** Epoch seconds the newest whole segment of any media rendition ends at by `now`: one edge for every track, as the packager's live sources keep. */
const edgeAt = (bundle: Bundle, now: number) => {
  const { period } = sourceOf(bundle)
  return BUNDLE_EPOCH + Math.max(...timedOf(bundle).map(({ rendition: { durations } }) => startOf(producingAt({ durations, now, period }).number, durations, period)))
}

const shownAt = (edge: number, seconds: number | null, within: ListedWindow | null, windowSeconds: number) =>
  listedWindowOf({ seconds: Math.min(seconds ?? windowSeconds, windowSeconds), within }, edge)!

/**
 * A bundle on the wall clock at `now`, epoch seconds, as the packager reads any live source: every media rendition's whole
 * segments, listed `windowSeconds` back from the edge, or less where a listing asks it, and held as long as RFC 8216bis
 * 6.2.2 keeps a segment that left a playlist of `windowSeconds`. One bundle and instant always give one channel.
 */
export const bundleWindowAt = (bundle: Bundle, now: number, windowSeconds: number): LiveWindow => {
  const { index } = bundle
  const { own, period, renditions: clocked, target } = sourceOf(bundle)
  const timed = timedOf(bundle)
  const edge = edgeAt(bundle, now)
  const retains = retainsSegments(windowSeconds)
  const held = new Map(timed.map(({ rendition }) => [rendition.id, wholeWhile(rendition, period, now, ({ duration, start }) => retains(BUNDLE_EPOCH + start, duration, edge))]))
  const keyOf = (rendition: string, n: number) => {
    const holds = held.get(rendition)
    if (holds === undefined || n < (holds[0]?.n ?? 0) || n > (holds.at(-1)?.n ?? -1)) return undefined
    const { files } = clocked.get(rendition)!
    return files[bundleIndexOf(n, files.length)]
  }
  const listed = ({ seconds, within }: Listing): LiveChannel => {
    const shown = shownAt(edge, seconds, within, windowSeconds)
    const renditions = timed.map(({ rendition, whole }): IndexedRendition => ({
      ...whole,
      segments: held.get(rendition.id)!
        .filter(({ duration, start }) => inWindow(BUNDLE_EPOCH + start, duration, shown))
        .map((each) => ({ ...whole.segments[bundleIndexOf(each.n, whole.segments.length)]!, ...each }))
    }))
    return finishedSegmentsChannelOf({ ...index, renditions }, BUNDLE_EPOCH * 1000, target, keyOf, (rendition) => BUNDLE_NAMING.init(rendition, undefined))
  }
  return { revision: producingAt({ durations: own, now, period }).number, passedThrough: false, listed }
}

/**
 * `now` and `endsAt` in epoch seconds. Each rendition keeps its own segment numbering against one shared period. The
 * packager decides the window as it does any live source's (`bundleWindowAt`, `window` segments of
 * `cadence.segmentSeconds` back from the edge) and writes it as a live stream's: every segment dated on the MPD's clock,
 * updated every target duration, the presentation delay `LIVE_MANIFESTS` advises, and in low latency the segment in
 * production as its parts. From `endsAt` the window stops: media playlists gain EXT-X-ENDLIST (RFC 8216bis 6.2.1) and
 * the MPD ends where every track still has media, @minimumUpdatePeriod removed (DASH-IF Timing Model 13.6.1, IOP 4.4.3.1).
 */
export const liveAt = (
  bundle: Bundle,
  now: number,
  { endsAt, lowLatency, window: depth }: LiveOptions
): LiveInstant => {
  const source = sourceOf(bundle)
  const { master, own, period, renditions } = source
  const ending = endsAt !== null && now >= endsAt ? liveEndOf(bundle, endsAt) : null
  const ended = ending !== null
  const low = lowLatency && !ended
  const at = Math.min(now, endsAt ?? Infinity)

  const edges: Array<Edge> = []
  let key = `${low}:${ended}:${endsAt}:${depth}:${producingAt({ durations: own, now: at, period }).number}`
  for (const rendition of renditions.values()) {
    const { durations, files } = rendition
    if (files.length === 0) continue
    const edge = producingAt({ durations, now: at, period })
    const cut = low ? bundle.parts.get(files[bundleIndexOf(edge.number, files.length)]!) ?? [] : []
    const ready = wholeBy(cut, edge.seconds)
    key += `:${edge.number}.${ready}`
    edges.push({ rendition, number: edge.number, cut, ready })
  }
  const known = source.instants.get(key)
  if (known !== undefined) return known

  const windowSeconds = depth * bundle.cadence.segmentSeconds
  const listing = { seconds: windowSeconds, within: null }
  const channel = bundleWindowAt(bundle, at, windowSeconds).listed(listing)!
  const shown = shownAt(edgeAt(bundle, at), listing.seconds, listing.within, windowSeconds)
  const manifests = new Map<string, string>([[Manifests.hls, master]])
  const segments = new Map<string, LiveSegment>()
  const parts = new Map<string, ReadonlyArray<SegmentPart>>()
  const { index, protection, subtitles } = bundle
  const live: LiveEdge = {
    ...channel.edge,
    minimumUpdatePeriod: ended ? null : channel.edge.minimumUpdatePeriod,
    programDateTimeInterval: 0,
    presentationDelay: LIVE_MANIFESTS.presentationDelay,
    mediaPresentationDuration: ending === null ? null : ending.mpd
  }
  const target = low ? bundle.cadence.partSeconds : null
  const windowed: Array<IndexedRendition> = []
  const coming = new Map<string, number>()
  let subtitled = subtitles
  for (const edge of edges) {
    const { cut, number, rendition: { durations, files, id } } = edge
    const { extension } = segmentOf(files[0]!)!
    const serve = (n: number) => segments.set(BUNDLE_NAMING.segment(id, n, extension), { file: files[bundleIndexOf(n, files.length)]!, startsAt: startOf(n, durations, period) })
    if (subtitles?.id === id) {
      const timed = wholeWhile(edge.rendition, period, at, ({ duration, start }) => inWindow(BUNDLE_EPOCH + start, duration, shown))
      for (const { n } of timed) serve(n)
      subtitled = { ...subtitles, segments: timed }
      manifests.set(BUNDLE_NAMING.playlist(id), serializeManifest(versioned(subtitlePlaylistOf(subtitled, BUNDLE_NAMING, { edge: live, targetDuration: targetOf(subtitles) }))))
      continue
    }
    const rendition = channel.index.renditions.find((each) => each.id === id)!
    for (let n = number - 1; channel.keyOf(id, n) !== undefined; n--) serve(n)
    if (low) serve(number)
    if (cut.length > 0) parts.set(BUNDLE_NAMING.segment(id, number, extension), cut)
    windowed.push(rendition)
    coming.set(id, durationOf(number, durations))
    const media = bundleMediaOf(index, rendition, {
      segments: extension === "ts" ? "ts" : "cmaf",
      protection,
      live,
      partial: target === null ? undefined : partialOf(bundle, edge, rendition.segments, target),
      file: undefined,
      epoch: undefined,
      targetDuration: targetOf(index.renditions.find((each) => each.id === id)!)
    })
    manifests.set(BUNDLE_NAMING.playlist(id), serializeManifest(versioned(media)))
  }
  if (segments.size > source.held) {
    source.held = segments.size
    source.rebased = new Bounded({ capacity: segments.size })
  }
  if (bundle.files.has(Manifests.dash)) {
    const options = { ...PLAIN_MANIFEST, naming: BUNDLE_NAMING, templated: true, live, lowLatency: target === null ? undefined : { partTarget: target, coming }, protection, subtitles: subtitled === undefined ? [] : [subtitled] }
    manifests.set(Manifests.dash, serializeManifest(manifestOf({ ...index, renditions: windowed }, "dash", options)))
  }
  const instant = { manifests, segments, parts, ended }
  source.instants.set(key, instant)
  return instant
}

/** The segment in production as its `ready` parts, and the parts of the `listed` segments RFC 8216bis 6.2.2 keeps. */
const partialOf = (bundle: Bundle, { cut, number, ready, rendition }: Edge, listed: ReadonlyArray<{ readonly n: number; readonly start: number }>, partTarget: number): LivePartial => {
  const { durations, files } = rendition
  const holds = retainsParts(durations)
  const end = startOf(number, durations, sourceOf(bundle).period) + durationOf(number, durations)
  const retained = new Map<number, ReadonlyArray<SegmentPart>>()
  for (const { n, start } of listed) {
    const held = bundle.parts.get(files[bundleIndexOf(n, files.length)]!) ?? []
    if (held.length > 0 && holds(start, end)) retained.set(n, held)
  }
  return { n: number, parts: cut.slice(0, ready), hint: cut[ready]?.offset ?? null, partTarget, duration: durationOf(number, durations), retained }
}

const wholeBy = (parts: ReadonlyArray<SegmentPart>, seconds: number) => {
  let elapsed = 0
  let whole = 0
  for (const part of parts) if ((elapsed += part.duration) <= seconds) whole++
  return whole
}

/** The parts live segment `number` of rendition `id` was written in; empty without low latency. */
export const partsOf = (bundle: Bundle, id: string, number: number): ReadonlyArray<SegmentPart> => {
  const files = sourceOf(bundle).renditions.get(id)?.files ?? []
  return files.length === 0 ? [] : bundle.parts.get(files[bundleIndexOf(number, files.length)]!) ?? []
}

/** Rendition `id`'s timescale per track, from its init; none when the bundle holds no init for it. */
const scalesOf = (bundle: Bundle, id: string): ReadonlyMap<number, number> => {
  const { timescales } = sourceOf(bundle)
  const init = BUNDLE_NAMING.init(id, undefined)
  const cached = timescales.get(init)
  if (cached !== undefined) return cached
  const file = bundle.files.get(init)
  if (file === undefined) return new Map()
  const scales = getInitSegmentTimescales(file.bytes)
  timescales.set(init, scales)
  return scales
}

/** A live segment's bytes, `tfdt` rebased onto its place in the timeline. Keeps as many as an instant names. */
export const liveBytes = (bundle: Bundle, name: string, segment: LiveSegment): Uint8Array => {
  const { rebased } = sourceOf(bundle)
  const cached = rebased.get(name)
  if (cached !== undefined) return cached
  const scales = scalesOf(bundle, segmentOf(name)!.rendition)
  const bytes = setSegmentDecodeTime(bundle.files.get(segment.file)!.bytes, segment.startsAt, (id) => scales.get(id))
  rebased.set(name, bytes)
  return bytes
}

export interface LiveEnd {
  /** Per media playlist, its final media sequence number and each segment's duration. */
  readonly playlists: ReadonlyMap<string, { readonly last: number; readonly extinfOf: (msn: number) => number }>
  /** Where every track's final window still has media, on the MPD timeline: audio drifts around video, and a player waits for a track that ends short. */
  readonly mpd: number
}

/**
 * A generated live stream as served at `now`, epoch seconds: its instant, and, for an event that ends, its final window.
 * The one read every manifest and segment of a generated live run goes through.
 */
export const liveReadAt = (bundle: Bundle, now: number, options: LiveOptions) => ({
  instant: liveAt(bundle, now, options),
  ending: options.endsAt === null ? null : liveEndOf(bundle, options.endsAt)
})

/** The last whole segment of each track of a live stream that ends at `endsAt`, epoch seconds. */
const liveEndOf = (bundle: Bundle, endsAt: number): LiveEnd => {
  const { period, renditions } = sourceOf(bundle)
  const lastOf = (durations: Array<number>) => producingAt({ durations, now: endsAt, period }).number - 1
  const tracks = [...renditions.values()].filter(({ files }) => files.length > 0)
  const playlists = new Map(tracks.map(({ durations, id }) => [BUNDLE_NAMING.playlist(id), { last: lastOf(durations), extinfOf: (msn: number) => durationOf(msn, durations) }]))
  return { playlists, mpd: Math.min(...tracks.map(({ durations }) => startOf(lastOf(durations) + 1, durations, period))) }
}

/** Seconds media sequence number `msn` of rendition `id` starts at as served: live, rebased onto the timeline; VOD, its own `tfdt`. */
export const segmentStartOf = (bundle: Bundle, id: string, msn: number, live: boolean): number | null => {
  const { period, renditions } = sourceOf(bundle)
  const rendition = renditions.get(id)
  if (rendition === undefined) return null
  if (live) return startOf(msn, rendition.durations, period)
  const file = rendition.files[msn]
  if (file === undefined) return null
  const segment = bundle.files.get(file)
  const ticks = segment === undefined ? null : getSegmentDecodeTime(segment.bytes)
  const timescale = [...scalesOf(bundle, id).values()][0]
  return ticks == null || timescale === undefined ? null : ticks / timescale
}

/** Boxes placed before the first `moof`; a segment carrying none is served as it is, rather than refused as the fork's own insert does. */
export const withBoxesBeforeMoof = (segment: Uint8Array, boxes: ReadonlyArray<Uint8Array>): Uint8Array =>
  [...iterateIsobmffBoxes(segment)].some(({ type }) => type === "moof") ? insertBoxesBeforeMoof(segment, [...boxes]) : segment

/**
 * A live segment with `emsg` boxes in its video track's timescale; audio segments are returned as they are. Each event's time
 * snaps to the rendition's segment start nearest it, so presentation_time is that segment's `tfdt` to the tick.
 */
export const withInbandEvents = (bundle: Bundle, name: string, bytes: Uint8Array, events: ReadonlyArray<InbandEvent>): Uint8Array => {
  const id = segmentOf(name)?.rendition
  const { period, renditions, video } = sourceOf(bundle)
  if (events.length === 0 || id === undefined || !video.has(id)) return bytes
  const durations = renditions.get(id)?.durations
  const timescale = [...scalesOf(bundle, id).values()][0]
  if (durations === undefined || timescale === undefined) return bytes
  const startNear = (seconds: number) => {
    const { number, seconds: into } = producingAt({ durations, now: BUNDLE_EPOCH + seconds, period })
    return startOf(into < durationOf(number, durations) / 2 ? number : number + 1, durations, period)
  }
  return withBoxesBeforeMoof(bytes, events.map((event) => emsgOf({ ...event, presentation: startNear(event.presentation) }, timescale)))
}
