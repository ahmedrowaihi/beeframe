import { EPSILON, sum, windowDepthOf } from "beeframe/base/Numbers"
import { base64Of } from "beeframe/base/Bytes"
import { cueSectionsOf } from "beeframe/breaks/Cues"
import { decodeCue, SCTE35_SCHEMES } from "beeframe/scte35"
import { type Fetch, fetchedOf, shownOf } from "./Fetch.ts"
import { BytesAbsent, sourceErrorOf, SourceMalformed, SourceMissing, SourceUnreadable, SourceUnsupported } from "./Errors.ts"
import { attempt, type Clock, type Gen, tryWait } from "beeframe/gen/Gen"
import {
  ALL_FORMATS,
  BufferSource,
  getInitSegmentTracks,
  getSegmentDecodeTime,
  Input,
  MalformedInputError,
  parseManifest,
  readSegmentHead,
  resolveBaseURL,
  substituteTemplate,
  UnsupportedMediaError
} from "mediabunny"
import { HEAD_BYTES, idsOf, ONE_PERIOD, pictureOf, refusedAsEncrypted, type IndexedRendition, type IndexedSegment, type SegmentIndex, type TimedEvent, type UpstreamBytes } from "./Engine.ts"
import type { GrowingSource, LiveChannel, Listing, LiveWindow } from "./LiveSource.ts"
import { type Accessibility, type ClosedCaptions, durationOf } from "./Manifest.ts"
import { fragmentCuesOf, type Subtitles, webvttCuesOf } from "./Subtitles.ts"
import type { Cue } from "./Cues.ts"

/** The most one upstream playlist or MPD may come to. */
export const PLAYLIST_BYTES = 4 * 1024 * 1024

/** What one read of the upstream found. `availabilityStartTime` is the epoch milliseconds presentation time 0 falls on. */
export interface UpstreamRead {
  readonly index: SegmentIndex
  readonly ended: boolean
  /** The longest target duration any playlist states, in seconds. */
  readonly target: number
  readonly availabilityStartTime: number
  /** The top document's URL and validator: the identity a finished upstream is served under. */
  readonly identity: string
  readonly accessibility: Accessibility
  /** Its own subtitle and caption tracks, every segment read: called once a finished upstream is indexed. */
  readonly subtitles: () => Gen<ReadonlyArray<Subtitles>, UpstreamUnreadable>
}

type UpstreamUnreadable = SourceUnreadable | SourceMissing | SourceMalformed | SourceUnsupported

/**
 * An upstream's HLS or DASH read as a segment index, re-read until it ends, and every byte it links.
 *
 * @internal
 */
export interface UpstreamFeed {
  readonly bytes: UpstreamBytes
  /** The upstream as last read: read again half a target duration later while it grows, never once it has ended. */
  readonly read: () => Gen<UpstreamRead, UpstreamUnreadable>
  /** The same reads as a growing stream, which a live upstream is served from. */
  readonly live: GrowingSource<UpstreamUnreadable>
}

type Parsed = ReturnType<typeof parseManifest>
type HlsDocument = Extract<Parsed, { readonly format: "hls" }>["playlist"]
type HlsMaster = Extract<HlsDocument, { readonly kind: "master" }>
type HlsSegment = Extract<HlsDocument, { readonly kind: "media" }>["segments"][number]
type Mpd = Extract<Parsed, { readonly format: "dash" }>["mpd"]
type Period = Mpd["periods"][number]
type AdaptationSet = Period["adaptationSets"][number]
type Representation = AdaptationSet["representations"][number]
type Timeline = NonNullable<NonNullable<Representation["segmentTemplate"]>["timeline"]>

type Range = { readonly begin: number; readonly end: number }

interface Located {
  readonly url: string
  readonly range: Range | null
}

/** Where a Period presents, as a segment states it (DASH-IF Timing Model 9.1). */
type Placement = NonNullable<IndexedSegment["period"]>

/** A segment as a playlist lists it: `start` in seconds where the playlist states it, `null` where only its duration is. */
interface Listed extends Located {
  readonly n: number
  readonly start: number | null
  readonly duration: number
  readonly discontinuity: boolean
  readonly period: Placement
}

type Stated = Pick<IndexedRendition, "bandwidth" | "averageBandwidth" | "frameRate" | "interlaced">

interface ListedRendition extends Stated {
  readonly language: string | null
  readonly describesVideo: boolean
  readonly init: Located
  /** Each later Period whose init is not `init`, by the segment it opens at. */
  readonly inits: ReadonlyArray<{ readonly n: number; readonly init: Located }>
  readonly segments: ReadonlyArray<Listed>
}

/** A subtitle track as the upstream lists it: each segment, and the seconds its cues are shifted by onto the stream's timeline. */
interface ListedText {
  readonly language: string | null
  readonly name: string
  readonly kind: Subtitles["kind"]
  readonly init: Located | null
  readonly segments: ReadonlyArray<Located & { readonly shift: number }>
}

interface ListedStream {
  readonly renditions: ReadonlyArray<ListedRendition>
  /** Read only once a finished upstream is indexed, so a growing one never reads its subtitle playlists. */
  readonly text: () => Promise<ReadonlyArray<ListedText>>
  readonly closedCaptions: ReadonlyArray<ClosedCaptions>
  readonly ended: boolean
  readonly target: number
  /** Its own ad markers as SCTE-35 events on the index's timeline, once each segment's start is known. */
  readonly eventsOf: (renditions: ReadonlyArray<IndexedRendition>) => ReadonlyArray<TimedEvent>
  /** What the upstream states presentation time 0 falls on, as `epochOf` reads it once each segment's start is known; `null` where it dates nothing. */
  readonly epochOf: (renditions: ReadonlyArray<IndexedRendition>) => number | null
}

/** A manifest's own markers (`cueSectionsOf`) as in-band SCTE-35 events, `shift` seconds onto the index's timeline. */
const markersOf = (text: string, shift: number): ReadonlyArray<TimedEvent> => {
  const cues = cueSectionsOf(text)
  return !cues.ok ? [] : cues.value.map(({ assets, at, duration, section }) => ({
    variables: Object.keys(assets).length === 0 ? undefined : assets,
    scheme: SCTE35_SCHEMES.inband,
    id: decodeCue(section)?.id ?? 0,
    start: at + shift,
    duration: duration ?? 0,
    message: base64Of(section)
  }))
}

const keyOf = ({ range, url }: Located) => (range === null ? url : `${url} ${range.begin} ${range.end}`)

/** RFC 8216bis 4.4.4.2: a range with no offset continues the previous range of the same resource. */
const byteRangeIn = (byteRange: HlsSegment["byteRange"], url: string, next: Map<string, number>) => {
  if (byteRange === null) return { url, range: null }
  const begin = byteRange.offset === null ? next.get(url) : byteRange.offset
  if (begin === undefined) throw new MalformedInputError(`${shownOf(url)}: a byte range states no offset and follows no range of its resource`)
  next.set(url, begin + byteRange.length)
  return { url, range: { begin, end: begin + byteRange.length - 1 } }
}

const hlsRenditionOf = async (url: string, text: string, stated: Stated, language: string | null, describesVideo: boolean) => {
  const parsed = parseManifest(text)
  if (parsed.format !== "hls" || parsed.playlist.kind !== "media") throw new MalformedInputError(`${shownOf(url)} is not an HLS media playlist`)
  const { playlist } = parsed
  if (playlist.targetDuration === null) throw new MalformedInputError(`${shownOf(url)} states no EXT-X-TARGETDURATION`)
  const keyed = playlist.segments.flatMap(({ keys }) => keys).find(({ method }) => method !== "NONE")
  if (keyed !== undefined) throw refusedAsEncrypted(url, `EXT-X-KEY METHOD=${keyed.method}`)
  const map = playlist.segments[0]?.map
  if (map === undefined) throw new BytesAbsent(`${shownOf(url)}'s first segment`)
  if (map === null) {
    throw new UnsupportedMediaError(`${shownOf(url)} lists MPEG-TS segments (no EXT-X-MAP): this origin cuts, encrypts and remuxes CMAF, and reads no init from a transport stream.`)
  }
  if (playlist.segments.some((segment) => JSON.stringify(segment.map) !== JSON.stringify(map))) {
    throw new UnsupportedMediaError(`${shownOf(url)} changes its EXT-X-MAP: this origin serves one init per rendition.`)
  }
  const next = new Map<string, number>()
  const segments = playlist.segments.map((segment, at): Listed => ({
    ...byteRangeIn(segment.byteRange, new URL(segment.uri, url).href, next),
    n: playlist.mediaSequence + at,
    start: null,
    duration: segment.duration,
    discontinuity: segment.discontinuityBefore,
    period: ONE_PERIOD
  }))
  const dated = playlist.segments[0]?.programDateTime ?? null
  const rendition: ListedRendition = { ...stated, language, describesVideo, init: byteRangeIn(map.byteRange, new URL(map.uri, url).href, new Map()), inits: [], segments }
  return { rendition, ended: playlist.endlist, target: playlist.targetDuration, dated, text }
}

/** A SUBTITLES rendition's media playlist: WebVTT segments, or fragmented MP4 after its `EXT-X-MAP`. */
const hlsTextOf = (url: string, text: string, media: HlsMaster["media"][number]): ListedText => {
  const parsed = parseManifest(text)
  if (parsed.format !== "hls" || parsed.playlist.kind !== "media") throw new MalformedInputError(`${shownOf(url)} is not an HLS media playlist`)
  const next = new Map<string, number>()
  const map = parsed.playlist.segments[0]?.map ?? null
  return {
    language: media.language,
    name: media.name,
    kind: (media.characteristics ?? "").includes("transcribes-spoken-dialog") ? "captions" : "subtitles",
    init: map === null ? null : byteRangeIn(map.byteRange, new URL(map.uri, url).href, new Map()),
    segments: parsed.playlist.segments.map((segment) => ({ ...byteRangeIn(segment.byteRange, new URL(segment.uri, url).href, next), shift: 0 }))
  }
}

const CHANNELS = new Set(["CC1", "CC2", "CC3", "CC4"])
const isChannel = (value: string | null): value is ClosedCaptions["channel"] => value !== null && CHANNELS.has(value)

/**
 * One rendition per distinct video playlist and per audio rendition, an audio description where its `CHARACTERISTICS`
 * state one; each SUBTITLES rendition a subtitle track, and each CEA-608 CLOSED-CAPTIONS channel as stated. I-frame
 * playlists are not served.
 */
const hlsOf = async (url: string, master: HlsMaster, textOf: (url: string) => Promise<string>): Promise<ListedStream> => {
  if (master.sessionKeys.length > 0) throw refusedAsEncrypted(url, "EXT-X-SESSION-KEY")
  const variants = [...new Map(master.variants.map((variant): [string, Stated] => [new URL(variant.uri, url).href, {
    bandwidth: variant.bandwidth,
    averageBandwidth: variant.averageBandwidth ?? undefined,
    frameRate: variant.frameRate ?? undefined
  }])).entries()]
  const linked = (type: string) => master.media.flatMap((media) => (media.type === type && media.uri !== null ? [{ media, at: new URL(media.uri, url).href }] : []))
  const read = await Promise.all([
    ...variants.map(async ([at, stated]) => hlsRenditionOf(at, await textOf(at), stated, null, false)),
    ...linked("AUDIO").map(async ({ at, media }) => hlsRenditionOf(at, await textOf(at), { bandwidth: 0, averageBandwidth: 0 }, media.language, (media.characteristics ?? "").includes("describes-video")))
  ])
  const closedCaptions = master.media.flatMap(({ instreamId, language, name, type }) =>
    type === "CLOSED-CAPTIONS" && isChannel(instreamId) ? [{ channel: instreamId, language, name }] : [])
  const dating = read.findIndex(({ dated }) => dated !== null)
  return {
    renditions: read.map(({ rendition }) => rendition),
    text: () => Promise.all(linked("SUBTITLES").map(async ({ at, media }) => hlsTextOf(at, await textOf(at), media))),
    closedCaptions: [...new Map(closedCaptions.map((each) => [each.channel, each])).values()],
    ended: read.every(({ ended }) => ended),
    target: Math.max(...read.map(({ target }) => target)),
    eventsOf: (renditions) => {
      const first = renditions[0]?.segments[0]
      return read[0] === undefined || first === undefined ? [] : markersOf(read[0].text, first.start)
    },
    epochOf: (renditions) => {
      const dated = read[dating]?.dated
      return dated === undefined || dated === null ? null : dated - renditions[dating]!.segments[0]!.start * 1000
    }
  }
}

interface Timed {
  readonly number: number
  /** In the template's timescale, on the media timeline. */
  readonly time: number
  readonly duration: number
}

/** DASH 5.3.9.6: an `S` with no `@t` follows the one before, and `@r="-1"` repeats up to the next `S` or the end of the period. */
const timelineOf = (timeline: Timeline, startNumber: number, end: number | null): ReadonlyArray<Timed> => {
  const timed: Array<Timed> = []
  let time = 0
  timeline.forEach(({ d, r, t }, at) => {
    if (t !== null) time = t
    const until = timeline[at + 1]?.t ?? end
    if (r < 0 && until === null) throw new UnsupportedMediaError("a SegmentTimeline repeats up to the wall clock, which this origin does not compute")
    const repeats = r < 0 ? Math.ceil((until! - time) / d) - 1 : r
    for (let each = 0; each <= repeats; each++) {
      timed.push({ number: startNumber + timed.length, time, duration: d })
      time += d
    }
  })
  return timed
}

const evenlyOf = (duration: number | null, startNumber: number, offset: number, end: number | null): ReadonlyArray<Timed> => {
  if (duration === null) throw new MalformedInputError("a SegmentTemplate or SegmentList states neither a SegmentTimeline nor a @duration")
  if (end === null) throw new UnsupportedMediaError("a dynamic SegmentTemplate@duration numbers its segments by the wall clock, which this origin does not compute")
  return Array.from({ length: Math.ceil((end - offset) / duration) }, (_, at) => ({ number: startNumber + at, time: offset + at * duration, duration }))
}

/** A static Period's span on the presentation timeline; a dynamic MPD's one Period has none, since it is still growing. */
interface PeriodSpan {
  readonly start: number
  readonly end: number | null
}

/**
 * ISO/IEC 23009-1 5.3.9.6: an `S@t` past where the `S` before it ends leaves media out, which HLS states as a
 * discontinuity. A static Period places each sample time at `Period@start + (t - @presentationTimeOffset) / @timescale`.
 */
const timedSegmentsOf = (
  timed: ReadonlyArray<Timed>,
  timescale: number,
  presentationTimeOffset: number,
  span: PeriodSpan | null,
  locate: (each: Timed, at: number) => Located
): ReadonlyArray<Listed> => {
  const period = span === null ? ONE_PERIOD : { start: span.start, offset: span.start - presentationTimeOffset / timescale }
  return timed.map((each, at) => {
    const previous = timed[at - 1]
    return {
      ...locate(each, at),
      n: each.number,
      start: each.time / timescale + period.offset,
      duration: each.duration / timescale,
      discontinuity: previous !== undefined && each.time > previous.time + previous.duration,
      period
    }
  })
}

/**
 * Where a Representation's init and segments are, by its `SegmentTemplate` or `SegmentList`; `null` when it states
 * neither, as a sidecar at its `BaseURL` does. A text track may have no init.
 */
const addressedOf = (
  mpd: Mpd,
  url: string,
  period: Period,
  span: PeriodSpan | null,
  set: AdaptationSet,
  representation: Representation
): { readonly base: string; readonly init: Located | null; readonly segments: ReadonlyArray<Listed> } | null => {
  const base = resolveBaseURL(url, mpd.baseURLs, period.baseURLs, set.baseURLs, representation.baseURLs)
  const values = { bandwidth: representation.bandwidth, representationId: representation.id }
  const endOf = (timescale: number, offset: number) =>
    span === null || span.end === null ? null : offset + (span.end - span.start) * timescale
  const at = (relative: string, range: { readonly start: number; readonly end: number } | null): Located =>
    ({ url: new URL(relative, base).href, range: range === null ? null : { begin: range.start, end: range.end } })
  const template = representation.segmentTemplate ?? set.segmentTemplate
  const list = representation.segmentList ?? set.segmentList
  if (template !== null && template.media !== null) {
    const { initialization, media, presentationTimeOffset, startNumber, timeline, timescale } = template
    const end = endOf(timescale, presentationTimeOffset)
    const timed = timeline === null ? evenlyOf(template.duration, startNumber, presentationTimeOffset, end) : timelineOf(timeline, startNumber, end)
    return {
      base,
      init: initialization === null ? null : at(substituteTemplate(initialization, values, "throw"), null),
      segments: timedSegmentsOf(timed, timescale, presentationTimeOffset, span, ({ number, time }) => at(substituteTemplate(media, { ...values, number, time }, "throw"), null))
    }
  }
  if (list !== null) {
    const opening = list.initialization
    const { presentationTimeOffset, startNumber, timeline, timescale } = list
    const end = endOf(timescale, presentationTimeOffset)
    const timed = timeline === null ? evenlyOf(list.duration, startNumber, presentationTimeOffset, end) : timelineOf(timeline, startNumber, end)
    return {
      base,
      init: opening === null || opening.sourceURL === null ? null : at(opening.sourceURL, opening.range),
      segments: timedSegmentsOf(timed, timescale, presentationTimeOffset, span, (_, index) => {
        const segment = list.segments[index]
        if (segment === undefined || segment.media === null) throw new MalformedInputError(`${shownOf(url)}: Representation ${representation.id} times more segments than its SegmentList names`)
        return at(segment.media, segment.mediaRange)
      })
    }
  }
  return null
}

const dashRenditionOf = (
  mpd: Mpd,
  url: string,
  period: Period,
  span: PeriodSpan | null,
  set: AdaptationSet,
  representation: Representation
): ListedRendition => {
  const addressed = addressedOf(mpd, url, period, span, set, representation)
  if (addressed === null || addressed.init === null) {
    throw new UnsupportedMediaError(
      `${shownOf(url)}: Representation ${representation.id} addresses its media through neither a SegmentTemplate nor a SegmentList with an init; one indexed by its own sidx is a files source, not an upstream.`
    )
  }
  const describesVideo = set.roles.some(({ value }) => value === "description") || set.accessibility.some(({ schemeIdUri, value }) => schemeIdUri === AUDIO_PURPOSE && value === "1")
  const frameRate = representation.frameRate ?? set.frameRate
  return {
    bandwidth: representation.bandwidth,
    frameRate: frameRate === null ? undefined : frameRate.numerator / frameRate.denominator,
    interlaced: (representation.scanType ?? set.scanType) === "interlaced" ? true : undefined,
    language: set.lang,
    describesVideo,
    inits: [],
    init: addressed.init,
    segments: addressed.segments
  }
}

const AUDIO_PURPOSE = "urn:tva:metadata:cs:AudioPurposeCS:2007"
const CEA_608 = "urn:scte:dash:cc:cea-608:2015"

/**
 * A text Representation as a subtitle track: its segments, each cue shifted onto the Period's place, a WebVTT sidecar at
 * its `BaseURL` one segment; `null` for one addressed by its own `sidx`, which is not carried.
 */
const dashTextOf = (mpd: Mpd, url: string, period: Period, span: PeriodSpan | null, set: AdaptationSet, representation: Representation): ListedText | null => {
  const addressed = addressedOf(mpd, url, period, span, set, representation)
  const webvtt = [set.mimeType, representation.mimeType].includes("text/vtt")
  if (addressed === null ? !webvtt : addressed.init === null && !webvtt) return null
  const captions = set.roles.some(({ value }) => value === "caption") || set.accessibility.some(({ schemeIdUri, value }) => schemeIdUri === AUDIO_PURPOSE && value === "2")
  const base = resolveBaseURL(url, mpd.baseURLs, period.baseURLs, set.baseURLs, representation.baseURLs)
  return {
    language: set.lang,
    name: set.labels[0]?.value ?? set.lang ?? representation.id,
    kind: captions ? "captions" : "subtitles",
    init: addressed?.init ?? null,
    segments: addressed === null
      ? [{ url: new URL(base).href, range: null, shift: span?.start ?? 0 }]
      : addressed.segments.map(({ period: { offset }, range, url }) => ({ url, range, shift: offset }))
  }
}

/** DASH-IF IOP 6.4.3: `CC1=eng;CC3=spa`, each channel with its language. */
const closedCaptionsOf = (set: AdaptationSet): ReadonlyArray<ClosedCaptions> =>
  set.accessibility.filter(({ schemeIdUri }) => schemeIdUri === CEA_608).flatMap(({ value }) => (value ?? "").split(";")).flatMap((each) => {
    const [channel = "", language = null] = each.split("=")
    return isChannel(channel) ? [{ channel, language, name: language ?? channel }] : []
  })

const TEXT = /^(text|application\/ttml)/
const TEXT_CODECS = /^(stpp|wvtt)/

const isText = (set: AdaptationSet, representation: Representation) =>
  [set.contentType, set.mimeType, representation.mimeType].some((type) => type !== null && TEXT.test(type)) ||
  [set.codecs, representation.codecs].some((codecs) => codecs !== null && TEXT_CODECS.test(codecs))

const MEDIA = /^(video|audio)/

/**
 * ISO/IEC 23009-1 5.3.2.1: a first Period with no `@start` starts at 0 in a static MPD; in a dynamic one it is Early
 * Available, and has no start yet.
 */
const periodStartOf = (mpd: Mpd, period: Mpd["periods"][number]) => {
  if (period.start !== null) return period.start
  return mpd.type === "dynamic" ? null : 0
}

/**
 * Each static Period's span, from its `@start`, or where the one before it ends by its `@duration` (ISO/IEC 23009-1
 * 5.3.2.1), to where the next starts or the presentation ends.
 */
const spansOf = (url: string, mpd: Mpd): ReadonlyArray<PeriodSpan | null> => {
  if (mpd.type === "dynamic") return mpd.periods.map(() => null)
  const starts: Array<number> = []
  mpd.periods.forEach((period, at) => {
    const previous = mpd.periods[at - 1]
    if (period.start !== null) starts.push(period.start)
    else if (previous === undefined) starts.push(0)
    else if (previous.duration !== null) starts.push(starts[at - 1]! + previous.duration)
    else throw new MalformedInputError(`${shownOf(url)}: Period ${at + 1} states no @start, and the one before it no @duration`)
  })
  return starts.map((start, at) => ({ start, end: starts[at + 1] ?? mpd.mediaPresentationDuration }))
}

const continuedBy = (held: ListedRendition, { init, segments }: ListedRendition): ListedRendition => {
  const [first] = segments
  if (first === undefined) return held
  const own = keyOf(init) !== keyOf(held.init)
  const opened = segments.map((segment, at) => ({
    ...segment,
    discontinuity: at === 0 || segment.discontinuity,
    period: own ? { ...segment.period, init: first.n } : segment.period
  }))
  return { ...held, inits: own ? [...held.inits, { n: first.n, init }] : held.inits, segments: [...held.segments, ...opened] }
}

/**
 * A dynamic MPD's segments sit at their sample times, unshifted by the Period's `@start` or `@presentationTimeOffset`:
 * an event, placed by both, is moved back by the start and on by the first media template's offset, which DASH-IF IOP
 * has its EventStream share.
 */
const dynamicShiftOf = (mpd: Mpd, period: Period) => {
  const template = period.adaptationSets.flatMap((set) => set.representations.flatMap((representation) => {
    const stated = representation.segmentTemplate ?? set.segmentTemplate
    return stated === null || !isMedia(set, representation) ? [] : [stated]
  }))[0]
  return (template === undefined ? 0 : template.presentationTimeOffset / template.timescale) - (periodStartOf(mpd, period) ?? 0)
}

const isMedia = (set: AdaptationSet, representation: Representation) =>
  [set.contentType, set.mimeType, representation.mimeType].some((type) => type !== null && MEDIA.test(type))

/**
 * A dynamic MPD's one Period, or every Period of a static one, with its video and audio Representations, its text sets
 * as subtitle tracks (one per set, across Periods) and the CEA-608 channels its video states; image sets are not served. A Representation keeps its `@id` from one Period to the next (DASH-IF IOP period continuity), so
 * one id's segments across Periods are one rendition, each later Period opening with a discontinuity and under its own init where it changes.
 */
const dashOf = (url: string, mpd: Mpd, text: string): ListedStream => {
  const [period, ...more] = mpd.periods
  if (period === undefined || (mpd.type === "dynamic" && more.length > 0)) {
    throw new UnsupportedMediaError(`${shownOf(url)} states ${mpd.periods.length} periods: this origin reads one Period of a dynamic MPD.`)
  }
  const spans = spansOf(url, mpd)
  const byId = new Map<string, ListedRendition>()
  mpd.periods.forEach((each, at) => {
    for (const set of each.adaptationSets) {
      for (const representation of set.representations.filter((candidate) => isMedia(set, candidate))) {
        if (set.contentProtections.length > 0 || representation.contentProtections.length > 0) {
          throw refusedAsEncrypted(url, `ContentProtection on Representation ${representation.id}`)
        }
        const listed = dashRenditionOf(mpd, url, each, spans[at]!, set, representation)
        const held = byId.get(representation.id)
        byId.set(representation.id, held === undefined ? listed : continuedBy(held, listed))
      }
    }
  })
  const renditions = [...byId.values()]
  const sets = mpd.periods.flatMap((each, at) => each.adaptationSets.map((set) => ({ each, set, span: spans[at]! })))
  const closedCaptions = sets.filter(({ set }) => set.representations.some((representation) => isMedia(set, representation))).flatMap(({ set }) => closedCaptionsOf(set))
  return {
    renditions,
    text: async () => {
      const byTrack = new Map<string, ListedText>()
      for (const { each, set, span } of sets) {
        const [representation] = set.representations.filter((candidate) => isText(set, candidate))
        const listed = representation === undefined ? null : dashTextOf(mpd, url, each, span, set, representation)
        if (listed === null) continue
        const key = `${set.id ?? representation!.id} ${listed.language}`
        const held = byTrack.get(key)
        byTrack.set(key, held === undefined ? listed : { ...held, segments: [...held.segments, ...listed.segments] })
      }
      return [...byTrack.values()]
    },
    closedCaptions: [...new Map(closedCaptions.map((each) => [each.channel, each])).values()],
    ended: mpd.type !== "dynamic",
    target: Math.max(1, Math.ceil(Math.max(...renditions.flatMap(({ segments }) => segments.map(({ duration }) => duration))))),
    eventsOf: () => markersOf(text, mpd.type === "dynamic" ? dynamicShiftOf(mpd, period) : 0),
    epochOf: () => {
      const start = periodStartOf(mpd, period)
      return mpd.availabilityStartTime === null || start === null ? null : mpd.availabilityStartTime + start * 1000
    }
  }
}

const listedStreamOf = (url: string, text: string, textOf: (url: string) => Promise<string>) => {
  const parsed = parseManifest(text)
  if (parsed.format === "dash") return Promise.resolve(dashOf(url, parsed.mpd, text))
  if (parsed.playlist.kind === "master") return hlsOf(url, parsed.playlist, textOf)
  throw new UnsupportedMediaError(`${shownOf(url)} is a media playlist: an upstream is named by its master playlist or its MPD.`)
}

/** A rendition's track as its init describes it: one track, video or audio. */
const describedOf = async (init: Uint8Array, url: string) => {
  const tracks = getInitSegmentTracks(init)
  if (tracks.length !== 1) throw new UnsupportedMediaError(`${shownOf(url)} carries ${tracks.length} tracks: this origin serves one track per rendition.`)
  const input = new Input({ source: new BufferSource(init), formats: ALL_FORMATS })
  try {
    const track = (await input.getPrimaryVideoTrack()) ?? (await input.getPrimaryAudioTrack())
    if (track === null) throw new MalformedInputError(`${shownOf(url)} carries neither a video nor an audio track`)
    const encryption = await track.getEncryptionInfo()
    if (encryption !== null) throw refusedAsEncrypted(url, `${encryption.scheme} in its init`)
    const { timescale, trackId } = tracks[0]!
    const language = await track.getLanguageCode()
    const described = {
      kind: track.isVideoTrack() ? "video" as const : "audio" as const,
      trackId,
      timescale,
      codecs: await track.getCodecParameterString(),
      width: track.isVideoTrack() ? await track.getCodedWidth() : null,
      height: track.isVideoTrack() ? await track.getCodedHeight() : null,
      language: language === "und" ? null : language
    }
    return track.isVideoTrack() ? { ...described, ...(await pictureOf(track)) } : described
  } finally {
    input.dispose()
  }
}

/** A segment's first `tfdt`, from its head, or from the whole segment when the prelude runs past it. */
const ticksOf = async (bytes: UpstreamBytes, { range, url }: Located) => {
  const head = range === null ? { begin: 0, end: HEAD_BYTES - 1 } : { begin: range.begin, end: Math.min(range.begin + HEAD_BYTES, range.end + 1) - 1 }
  const ticks = readSegmentHead(await bytes(url, head))?.ticks ?? getSegmentDecodeTime(await bytes(url, range))
  if (ticks === null) throw new MalformedInputError(`${shownOf(url)} states no tfdt`)
  return ticks
}

/**
 * A rendition on its media timeline. A DASH timeline states each segment's start; an HLS playlist only
 * its duration, so its first segment's `tfdt` anchors them.
 */
const indexedOf = async (
  bytes: UpstreamBytes,
  listed: ListedRendition,
  ticksAt: (first: Located) => Promise<number>,
  relative: (url: string) => string
): Promise<Omit<IndexedRendition, "id">> => {
  const described = await describedOf(await bytes(listed.init.url, listed.init.range), listed.init.url)
  const { timescale } = described
  const [first] = listed.segments
  let start = first === undefined || first.start !== null ? 0 : (await ticksAt(first)) / timescale
  const segments = listed.segments.map(({ discontinuity, duration, n, period, range, url, ...stated }): IndexedSegment => {
    const at = stated.start ?? start
    start = at + duration
    return {
      n,
      start: at,
      duration,
      decodeTime: Math.round((at - period.offset) * timescale),
      location: { _tag: "AtUrl", url: relative(url), range },
      discontinuity,
      period
    }
  })
  return {
    interlaced: listed.interlaced,
    ...described,
    language: listed.language ?? described.language,
    describesVideo: listed.describesVideo,
    init: { _tag: "AtUrl", url: relative(listed.init.url), range: listed.init.range },
    periodInits: listed.inits.map(({ init, n }) => ({ n, location: { _tag: "AtUrl", url: relative(init.url), range: init.range } })),
    bandwidth: listed.bandwidth,
    averageBandwidth: listed.averageBandwidth,
    frameRate: listed.frameRate,
    segments
  }
}

const namedOf = (renditions: ReadonlyArray<Omit<IndexedRendition, "id">>): ReadonlyArray<IndexedRendition> => {
  const ids = idsOf(renditions.map(({ kind }) => kind))
  return renditions.map((rendition, at) => ({ ...rendition, id: ids[at]! }))
}

const listedIn = (index: SegmentIndex, availabilityStartTime: number, listing: Listing) => {
  const zero = availabilityStartTime / 1000
  const edge = Math.max(...index.renditions.map(({ segments }) => zero + segments.at(-1)!.start + segments.at(-1)!.duration))
  const within = listing.within ?? (listing.seconds === null ? null : { start: edge - listing.seconds, end: Number.POSITIVE_INFINITY })
  if (within === null) return index.renditions
  return index.renditions.map((rendition) => ({
    ...rendition,
    segments: rendition.segments.filter(({ duration, start }) => zero + start + duration > within.start + EPSILON && zero + start < within.end - EPSILON)
  }))
}

const channelOf = (read: UpstreamRead, listing: Listing): LiveChannel | undefined => {
  const { availabilityStartTime, index, target } = read
  if (index.renditions.some(({ segments }) => segments.length === 0)) return undefined
  const renditions = listedIn(index, availabilityStartTime, listing)
  const from = Math.min(...renditions.flatMap(({ segments }) => segments.slice(0, 1).map(({ start }) => start)))
  return {
    index: { stream: index.stream, renditions, events: index.events?.filter(({ duration, start }) => start + duration > from) },
    edge: {
      availabilityStartTime,
      minimumUpdatePeriod: target,
      timeShiftBufferDepth: windowDepthOf(renditions)
    },
    target,
    partTarget: 0,
    heardAt: null,
    keyOf: (rendition, n) => {
      const segment = index.renditions.find(({ id }) => id === rendition)?.segments.find((each) => each.n === n)
      return segment === undefined || segment.location._tag !== "AtUrl" ? undefined : keyOf(segment.location)
    },
    initKeyOf: (rendition) => {
      const init = index.renditions.find(({ id }) => id === rendition)?.init
      return init === undefined || init._tag !== "AtUrl" ? undefined : keyOf(init)
    },
    pushedAtOf: () => 0,
    qualityOf: () => null,
    initPushedAtOf: () => 0,
    partialOf: () => undefined,
    partsOf: () => []
  }
}

/**
 * A listed subtitle track read whole: every segment's cues on the stream's timeline, a cue a WebVTT segment repeats because
 * it spans a boundary kept once.
 */
const subtitlesOf = async (bytes: UpstreamBytes, track: ListedText): Promise<Subtitles> => {
  const init = track.init === null ? null : await bytes(track.init.url, track.init.range)
  const read = await Promise.all(track.segments.map(async ({ range, shift, url }) => {
    const segment = await bytes(url, range)
    const { cues, format } = init === null ? { cues: webvttCuesOf(new TextDecoder().decode(segment)), format: "webvtt" as const } : await fragmentCuesOf(init, segment)
    return { format, cues: cues.map((cue): Cue => ({ ...cue, timestamp: cue.timestamp + shift })) }
  }))
  const cues = [...new Map(read.flatMap(({ cues }) => cues).map((cue) => [JSON.stringify([cue.timestamp, cue.duration, cue.text]), cue])).values()]
  return { format: read[0]?.format ?? "webvtt", cues, language: track.language ?? "und", name: track.name, kind: track.kind }
}

/** Counts up as any rendition gains or lets go of a segment, and is the same on every instance reading the same upstream. */
const revisionOf = ({ renditions }: SegmentIndex) =>
  sum(renditions.flatMap(({ segments }) => [...segments.slice(0, 1), ...segments.slice(-1)]).map(({ n }) => n))

/**
 * The upstream at `upstream`, named `name`, every playlist, init and segment read through `fetch`. A link under the
 * top document is kept relative to it, so a watermarking variant's upstream resolves the same paths against its own;
 * each listed first segment's `tfdt` is kept, since a live playlist lists the same one on many reads.
 */
export const feedOf = (name: string, upstream: string, readsFrom: ReadonlyArray<string>, playlistBytes: number, fetch: Fetch, clock: Clock): UpstreamFeed => {
  const home = new URL(upstream)
  const origins = new Set([home.origin, ...readsFrom.map((each) => new URL(each).origin)])
  const fetched = async (url: string, range: { readonly begin: number; readonly end: number } | null, limit: number) => {
    const at = new URL(url, upstream)
    const allowed = at.protocol === "http:" || at.protocol === "https:" ? origins.has(at.origin) : at.protocol === "file:" && home.protocol === "file:"
    if (!allowed) throw new UnsupportedMediaError(`${shownOf(at.href)}'s origin is not one the stream reads from`)
    return fetchedOf(fetch, at.href, range, limit)
  }
  const bytes: UpstreamBytes = async (url, range) => (await fetched(url, range, Number.POSITIVE_INFINITY)).bytes
  const directory = new URL(".", upstream).href
  const relative = (url: string) => (url.startsWith(directory) ? url.slice(directory.length) : url)
  const textOf = async (url: string) => new TextDecoder().decode((await fetched(url, null, playlistBytes)).bytes)
  let heads = new Map<string, number>()
  const ticksAt = async (first: Located) => heads.get(keyOf(first)) ?? ticksOf(bytes, first)
  let epoch: number | undefined
  const readAt = async (now: number): Promise<UpstreamRead> => {
    const top = new URL(upstream).href
    const document = await fetched(top, null, playlistBytes)
    const listed = await listedStreamOf(top, new TextDecoder().decode(document.bytes), textOf)
    const renditions = namedOf(await Promise.all(listed.renditions.map((rendition) => indexedOf(bytes, rendition, ticksAt, relative))))
    heads = new Map(renditions.flatMap(({ segments, timescale }, at) => {
      const first = listed.renditions[at]!.segments[0]
      return first === undefined ? [] : [[keyOf(first), Math.round(segments[0]!.start * timescale)] as const]
    }))
    const stated = listed.epochOf(renditions)
    if (stated !== null) epoch = stated
    if (epoch === undefined) epoch = now - durationOf({ stream: name, renditions }) * 1000
    const subtitles = () => tryWait(async () => Promise.all((await listed.text()).map((track) => subtitlesOf(bytes, track))), (error) => sourceErrorOf(`Reading ${shownOf(upstream)}'s subtitles`, error))
    return { index: { stream: name, renditions, events: listed.eventsOf(renditions) }, ended: listed.ended, target: listed.target, availabilityStartTime: epoch, identity: `${top} ${document.validator}`, accessibility: { closedCaptions: listed.closedCaptions }, subtitles }
  }
  let held: { readonly read: Promise<UpstreamRead>; until: number } | undefined
  const started = (now: number) => {
    const entry = { read: readAt(now), until: Number.POSITIVE_INFINITY }
    entry.read.then(
      ({ ended, target }) => {
        entry.until = ended ? Number.POSITIVE_INFINITY : now + target * 500
      },
      () => {
        if (held === entry) held = undefined
      }
    )
    return entry
  }
  const read = () => {
    const now = clock.now()
    if (held === undefined || now >= held.until) held = started(now)
    const { read: reading } = held
    return tryWait(() => reading, (error) => sourceErrorOf(`Reading ${shownOf(upstream)}`, error))
  }
  function* window(): Gen<LiveWindow, UpstreamUnreadable> {
    const state = yield* read()
    return { revision: revisionOf(state.index), passedThrough: false, listed: (listing) => channelOf(state, listing) }
  }
  return {
    bytes,
    read,
    live: {
      window,
      latestWindow: window,
      *bytesOf(key) {
        const [url = "", begin, end] = key.split(" ")
        const range = begin === undefined || end === undefined ? null : { begin: Number(begin), end: Number(end) }
        const read = yield* attempt(tryWait(() => bytes(url, range), (error) => sourceErrorOf(`Reading ${shownOf(upstream)}`, error)))
        if (read.ok) return read.value
        if (read.error._tag === "SourceMissing") return undefined
        return yield* read.error
      },
      *objectOf() {
        return undefined
      }
    }
  }
}
