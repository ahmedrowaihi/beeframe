import { Bounded } from "beeframe/base/Bounded"
import { base64Of } from "beeframe/base/Bytes"
import { EPSILON } from "beeframe/base/Numbers"
import { type Result } from "beeframe/base/Result"
import { type Fetch } from "./Fetch.ts"
import { BREAKS_IN_BUFFER } from "beeframe/breaks/Domain"
import { fileOf } from "beeframe/breaks/Url"
import { serializeCmsdStatic } from "beeframe/cmcd/Cmsd"
import type { Protection } from "beeframe/packager/drm/Domain"
import { type Hashing, nodeHashing } from "beeframe/packager/drm/Hash"
import { IMMUTABLE, liveManifestCache, manifestCache, NO_STORE } from "beeframe/http/Cache"
import { MEDIA_TYPES } from "beeframe/http/MediaType"
import { awsManifestFilter } from "beeframe/ladder/Aws"
import { FilterError, type FilterSpec } from "beeframe/ladder/Ladder"
import { directiveOf, HOLD_POLL, queryOf } from "beeframe/http/Reload"
import { attempt, type Clock, type Gen, run, SYSTEM_CLOCK, tryWait, type ValueOf } from "beeframe/gen/Gen"
import type { Manifest } from "mediabunny"
import { type AdPeriod, type BreakRequest, cueAvailsOf, DECISION_SECONDS, leadOf, type PlannedBreak, SLATE_AFTER_SECONDS } from "./Breaks.ts"
import {
  decoderDescriptionOf,
  type IndexedRendition,
  type IndexedSegment,
  ONE_PERIOD,
  audioMuxedOf,
  audioMuxedTsSegmentOf,
  initOf,
  protectedInit,
  renditionOf,
  type SegmentIndex,
  type Sealing,
  servedSegmentOf,
  trimmed,
  unknownRenditionOf
} from "./Engine.ts"
import { BadQuery, EndpointError, type OriginFailure, type Statuses, statusOf, UnknownStream, sourceErrorOf, SourceUnreadable, SourceUnsupported, WindowOutsideStream } from "./Errors.ts"
import { iFramePlaylistOf, type KeyFrame, keyFramesOf } from "./IFrames.ts"
import type { LiveChannel, LivePartial, LiveWindow } from "./LiveSource.ts"
import { durationOf, hlsMediaOf, type LiveEdge, leadingSegmentsOf, manifestOf, type ManifestOptions, NO_ACCESSIBILITY, PLAIN_MANIFEST, type RenditionReport, SERVE_NAMING, subtitlePlaylistOf, textListedIn, textPlaylistOf, thumbnailPlaylistOf } from "./Manifest.ts"
import { PROGRESSIVE_SEGMENT_SECONDS } from "./Progressive.ts"
import { codecPrivateDataOf, LOOKAHEAD_FRAGMENTS, smoothFragmentOf, smoothManifestOf, smoothSegmentOf } from "./Smooth.ts"
import { refusalsOf } from "./Steering.ts"
import {
  type FoundStream,
  type Indexed,
  indexesOf,
  indexForOf,
  LIVE_MANIFESTS,
  type LiveManifests,
  type Pinned,
  SOURCE_CACHE_BYTES,
  sourceFor,
  type Stream,
  type StreamRequest,
  type StreamRule,
  type Streams,
  STREAMS_CAPACITY,
  streamsOver
} from "./Stream.ts"
import { subtitleTrackOf } from "./Subtitles.ts"
import { PLAYLIST_BYTES } from "./Upstream.ts"
import { describedAs, etagOf, guardOf, markersOf, muxedAs, statedOf } from "./serve/Address.ts"
import { adPeriodsOf, type AdState, announcedTextOf, type CarriedPeriods, announcingOf, boundariesOf, liveBoundariesOf, liveEdgeOf, NO_PERIODS, NOTHING_ANNOUNCED, overlaidOf, slatePeriodsOf } from "./serve/Ads.ts"
import { type BeaconState, beaconsSent } from "./serve/Beacons.ts"
import { joinedBy } from "./serve/Aggregate.ts"
import { delayedBy, liveVersionOf } from "./serve/Delay.ts"
import { growingBody, heldReload } from "./serve/Hold.ts"
import { id3In, id3PartOf, id3PictureOf } from "./serve/Id3.ts"
import { iFrameBandwidthsOf, iFrameRenditionOf, keyFramesOver } from "./serve/KeyFrames.ts"
import { keyedTsOf, leadingClear, protectionOf, sealedFor, sessionKeysOf, tsKeyCheckOf } from "./serve/Keys.ts"
import { blockingReloadFor, type Growing, growthOf, liveSegmentOf, liveServedOf, partialFor, readAsSource, textIn, tsGrown, tsPartResponseOf } from "./serve/Live.ts"
import { passedThroughOf, pushedCmsdOf } from "./serve/PassThrough.ts"
import { type RequestHeaders, requestHeadersOf, type Selection, selectionOf, sessionCarried, timeShiftQueryOf, viewerOf, WHOLE_STREAM, windowQueryOf } from "./serve/Request.ts"
import { type Cacheable, encode, NOT_FOUND, NOT_GET, respond, type Responded, webOf } from "./serve/Respond.ts"
import {
  CONTENT_TYPE,
  isStreamingFile,
  MANIFEST_FORMAT,
  type RequestedFile,
  requestedFileOf,
  routeOf,
  SMOOTH_CONTENT_TYPE,
  type SmoothFile,
  smoothFileOf,
  underVariant,
  WM_PACE_INFO
} from "./serve/Route.ts"
import { publishedSheetsOf, type PublishedSheets, sheetResponseOf, trimmedSheetsOf } from "./serve/Sheets.ts"
import { listedBeside, pushedVttOf, subtitleFileOf } from "./serve/Text.ts"
import { sidecarOf, type Variant, variantCheckOf, variantSegmentOf, variantsRefusal } from "./serve/Watermark.ts"

/** How an origin serves: the host's `streamOf` and `fetch`, and the limits it states; `SERVE_DEFAULTS` holds a value for each limit. */
export interface ServeOptions {
  readonly streamOf: StreamRule
  /**
   * The renditions a request's master or MPD is narrowed to, read off the request however the host decides: a
   * query grammar, a header, a token's entitlement. `undefined` filters nothing; a `FilterError` is a 400. Asked
   * only for `master.m3u8` and `manifest.mpd`, the documents a filter narrows. `awsManifestFilter` reads
   * MediaPackage's `aws.manifestfilter` query.
   */
  readonly filterOf: (request: Request) => FilterSpec | undefined | FilterError
  /**
   * How every source byte is read — files by `Range` requests, an upstream's playlists and segments, a
   * trick-play sheet: `globalThis.fetch`, or the host's own over its storage, auth or retries. A 404 or
   * 410 is absence, a 404 to the player; a network error or any other status is a 502. Its timeouts and
   * retries are what the origin waits on.
   */
  readonly fetch: Fetch
  /** How long a finished stream's manifest may be held: its segments never change, so this is long. */
  readonly manifestMaxAgeSeconds: number
  /**
   * What one file's bytes may come to in memory. Per file and files are held, so the figure is
   * multiplied by `STREAMS_CAPACITY`; every cache miss is a range request through `fetch`.
   */
  readonly sourceCacheBytes: number
  /** The most one upstream playlist or MPD may come to; a larger one is refused with `SourceUnsupported`. */
  readonly playlistBytes: number
  /** What a progressive source's segments are cut to, at its sync samples. */
  readonly progressiveSegmentSeconds: number
  /**
   * The watermarking variant sub-paths this origin publishes, as ETSI TS 104 002 5.5.4.1 addresses them:
   * `/pathname/<subPath>/filename` per variant, beside `/pathname/WMPaceInfo/filename`. Empty publishes
   * none, and a path naming an unpublished sub-path is an ordinary path. Bits and sub-paths must each be
   * unique and `WMPaceInfo` is reserved; `docs/production-origin.md` has why `cenc` hides a mark and
   * `cbcs` does not.
   */
  readonly variants: ReadonlyArray<Variant>
  /**
   * How many ad breaks one media playlist or MPD may carry. A break costs two discontinuities and the ad's own
   * segments, so a cadence that fits a short window buries a long one; past this the splice is refused
   * whole rather than listed half.
   */
  readonly breaksInBuffer: number
  /**
   * How long a media playlist or an MPD waits on a stream's `breaks`. Past it the document is served as a failed
   * decision is: with the last decision this instance got for the same request, else without ads.
   */
  readonly decisionTimeoutSeconds: number
  /** How a failure becomes a status: `statusOf`, or a host's own `Statuses` for a CDN that reads statuses differently. */
  readonly status: Statuses
  /** How many sessions' sent beacons one instance remembers, so a session is never counted twice; see `Stream.beacons`. */
  readonly beaconsKept: number
  /**
   * How many (session, rendition) ad decisions one instance remembers to serve when a later decision fails, per
   * kind (playlist breaks, carried playlist breaks, carried MPD Periods). Their keys are held to
   * `DECISION_KEY_BYTES` each on average, so a client cannot grow one without bound.
   */
  readonly decisionsKept: number
  /**
   * How late a live stream's media may be before its MPD plays the stream's `slate` in its place. At least the ingest's
   * `jumpSeconds`, within which a late push still continues its Period rather than leaving a hole; a player that waited
   * at the media's end follows the slate this much further behind the live edge, so its time-shift buffer must hold
   * this and the player's own delay.
   */
  readonly slateAfterSeconds: number
  /** SHA-256 and HMAC as the runtime supplies them: `nodeHashing`, or `webHashing` where there is no `node:crypto`. */
  readonly hashing: Hashing
  /** Every time the origin reads or waits on: a held reload, a growing body, a decision's bound, a live delay. */
  readonly clock: Clock
}

/** A session sends an ad's handful of beacons, so this remembers about twenty thousand viewers' ads at once. */
export const BEACONS_KEPT = 100_000

/** About ten thousand viewers' renditions, a few of which each session asks for. */
export const DECISIONS_KEPT = 10_000

/** A request key is a stream name, a rendition and a session of at most `SESSION_MAX` characters. */
export const DECISION_KEY_BYTES = 1024

export const SERVE_DEFAULTS: Omit<ServeOptions, "streamOf" | "fetch"> = {
  filterOf: awsManifestFilter,
  manifestMaxAgeSeconds: 60 * 60,
  sourceCacheBytes: SOURCE_CACHE_BYTES,
  playlistBytes: PLAYLIST_BYTES,
  progressiveSegmentSeconds: PROGRESSIVE_SEGMENT_SECONDS,
  variants: [],
  breaksInBuffer: BREAKS_IN_BUFFER,
  decisionTimeoutSeconds: DECISION_SECONDS,
  status: statusOf,
  beaconsKept: BEACONS_KEPT,
  decisionsKept: DECISIONS_KEPT,
  slateAfterSeconds: SLATE_AFTER_SECONDS,
  hashing: nodeHashing,
  clock: SYSTEM_CLOCK
}

interface Deps extends AdState, BeaconState {
  readonly config: ServeOptions
  readonly streams: Streams
  /** A variant's alignment with the neutral content, remembered per rendition; see `variantCheckOf`. */
  readonly variantCheck: ReturnType<typeof variantCheckOf>
  readonly indexFor: ReturnType<typeof indexForOf>
  /** Which session has sent which beacon of which stream. */
  readonly sent: Bounded<string, true>
  /** Per session, when the beacons it has in flight are sent: what its next ones wait on. */
  readonly sending: Map<string, Promise<void>>
  /** A finished stream's documents' `cache-control`, from `manifestMaxAgeSeconds`. */
  readonly manifestHeader: string
}

/**
 * A finished stream as every response to one request reads it, opened once: its sources pinned for the request, its
 * index under the name the request spells (the memo's is whichever name first read the sources), and its key.
 */
interface Finished {
  readonly name: string
  readonly stream: Stream
  readonly found: FoundStream
  readonly indexed: Indexed
  readonly protection: Sealing | undefined
}

/** A live stream as every response to one request reads it: the window it was read at, listed as the request asks. */
interface Live {
  readonly name: string
  readonly stream: Stream
  readonly growing: Growing
  readonly window: LiveWindow
  readonly channel: LiveChannel
  readonly protection: Protection | undefined
  /** Whether its media playlists offer parts: its manifests are low-latency and its source holds parts. */
  readonly offersParts: boolean
}

/** What a stream's HLS lists its media as, which its text tracks are timed against. */
const listedAs = (stream: Stream): "cmaf" | "ts" => (stream.segments === "ts" ? "ts" : "cmaf")

const AUDIO_MUXED = "audio muxed"

/** An index whose renditions the stream states as audio descriptions (`Stream.audioDescriptions`) are marked as one. */
const describedIn = (index: SegmentIndex, described: ReadonlyArray<string> | undefined): SegmentIndex =>
  described === undefined ? index : { ...index, renditions: index.renditions.map((rendition) => (described.includes(rendition.id) ? { ...rendition, describesVideo: true } : rendition)) }

/** A live window as the stream lists it: its ID3 dropped under `timedMetadata: "none"`, its audio descriptions marked. */
const listedChannelOf = (stream: Stream, listed: LiveChannel): LiveChannel => {
  const kept = stream.timedMetadata === "none" && listed.index.id3 !== undefined ? { ...listed.index, id3: undefined } : listed.index
  return { ...listed, index: describedIn(kept, stream.audioDescriptions) }
}

const audioMuxing = (stream: Stream, container: "cmaf" | "ts") => container === "ts" && stream.tsAudio === "muxed"

/** The audio rendition `audioMuxedOf` muxes into video rendition `id`'s `.ts`, or `undefined` where it muxes none. */
const audioMuxedInto = (index: SegmentIndex, id: string) => {
  const muxed = audioMuxedOf(index)
  return muxed !== index && muxed.renditions.some((each) => each.id === id) ? index.renditions.find(({ kind }) => kind === "audio")?.id : undefined
}

/** What a request's media is muxed as: a `.ts` path and the HLS documents of a stream listing MPEG-TS are TS, all else CMAF. */
const containerOf = (stream: Stream, requested: RequestedFile): "cmaf" | "ts" => {
  if (requested.kind === "ts") return "ts"
  return requested.kind === "master" || requested.kind === "media" ? listedAs(stream) : "cmaf"
}

type Document = Extract<RequestedFile, { readonly kind: "master" | "mpd" | "media" | "iframes" }>

const isDocument = (requested: RequestedFile): requested is Document =>
  requested.kind === "master" || requested.kind === "mpd" || requested.kind === "media" || requested.kind === "iframes"

const objectTypeOf = (requested: RequestedFile) => {
  if (isDocument(requested)) return "m"
  return requested.kind === "init" ? "i" : undefined
}

/** `CMSD-Static` describes the object, so a cache may hold it; nothing per request is written beside it. */
const cmsdOf = (live: boolean, requested: RequestedFile, mqcs: number | undefined) => serializeCmsdStatic({ objectType: objectTypeOf(requested), streamType: live ? "l" : "v", mqcs })

/**
 * Whether a document names the viewer's session in every URI it lists: a master playlist, whose every other document is
 * the session's already, and a media playlist of a stream that beacons, whose segments are what its beacons are sent on.
 */
const carriesSession = (requested: RequestedFile, selection: Selection, stream: Stream) =>
  selection.session !== null && (requested.kind === "master" || (requested.kind === "media" && stream.beacons !== undefined))

const carriedOf = (requested: RequestedFile, selection: Selection, stream: Stream, text: string) =>
  selection.session !== null && carriesSession(requested, selection, stream) ? sessionCarried(text, selection.session, selection.playerParams) : text

/** The directory a request's manifest is served from, which steering puts back between another CDN's root and its links. */
const underOf = (stream: Stream, request: Request) => {
  if (stream.steering === undefined) return PLAIN_MANIFEST.under
  const { pathname } = new URL(request.url)
  return pathname.slice(1, pathname.lastIndexOf("/") + 1)
}

/** A stream's steering, refused rather than published when a player could not be steered by it. */
function* steeringOf(name: string, stream: Stream) {
  const { steering } = stream
  const refusals = steering === undefined ? [] : refusalsOf(steering)
  if (refusals.length === 0) return steering
  return yield* new SourceUnsupported({ error: `${name} states steering no player can follow: ${refusals.join("; ")}` })
}

function* sourceIn({ found, indexed }: Finished, rendition: string) {
  const source = sourceFor(found, indexed.fileAt.get(rendition))
  return source === undefined ? yield* unknownRenditionOf(indexed.index, rendition) : source
}

/** What a live stream's documents state beyond a finished one's: its edge, its parts, its slate. */
interface LiveListing {
  readonly view: Live
  readonly edge: LiveEdge
  /** Whether a reload was held for this response, which a CDN must then not answer from a stale copy. */
  readonly held: boolean
  readonly partialOf: (rendition: string, protection: Protection | undefined) => ReturnType<typeof partialFor>
  readonly slated: () => ReadonlyArray<AdPeriod>
}

/**
 * A stream as its documents are written from it, finished or live: the index they list, what they are addressed by,
 * and how each differs. `version` is what besides the identity and the request the documents depend on: a variant's
 * sub-path for a finished stream, a live window's revision and delayed edge.
 */
interface Listing<E> {
  readonly name: string
  readonly stream: Stream
  readonly identity: string
  readonly version: ReadonlyArray<string>
  readonly whole: SegmentIndex
  readonly index: SegmentIndex
  readonly protection: Protection | undefined
  readonly cacheControl: (blocking: boolean) => string
  readonly live: LiveListing | undefined
  /** What a stream's `breaks` is asked, built only for a document that asks it. */
  readonly asked: () => Omit<BreakRequest, "rendition" | "format">
  /** Epoch seconds the index's timeline starts at: what an MPD's ad Periods are placed against. */
  readonly epoch: number
  /** Where the listing starts on a finished stream's timeline; `null` on a live one. */
  readonly anchor: number | null
  readonly sheets: ReadonlyArray<PublishedSheets>
  readonly framesOf: (rendition: IndexedRendition) => Gen<ReadonlyArray<KeyFrame>, E>
  /** The text track's own playlist when `rendition` is one, listed beside the lead rendition's as its breaks leave it. */
  readonly besideOf: (rendition: string, container: "cmaf" | "ts") => Manifest | undefined
  readonly options: Pick<ManifestOptions, "naming" | "subtitles" | "accessibility" | "window" | "under">
}

/** Each rendition but `own` at its newest part: of the segment it is writing, else of its newest listed one, else at its newest segment alone. */
const reportsOf = (channel: LiveChannel, index: SegmentIndex, own: string): ReadonlyArray<RenditionReport> =>
  index.renditions.filter(({ id }) => id !== own).flatMap(({ id, segments }) => {
    const partial = channel.partialOf(id)
    if (partial !== undefined && partial.parts.length > 0) return [{ rendition: id, lastMsn: partial.n, lastPart: partial.parts.length - 1 }]
    const last = segments.at(-1)
    if (last === undefined) return []
    const parts = partial?.retained.get(last.n)
    return [{ rendition: id, lastMsn: last.n, lastPart: parts === undefined || parts.length === 0 ? null : parts.length - 1 }]
  })

/**
 * Every document of a stream, finished or live: filtered to the ladder requested, the breaks decided, spliced or
 * announced, and addressed by everything it is built from — the listing's identity and version, what the request
 * selected, what the stream states, the key, the muxing and the ads.
 */
const documentResponseOf = (deps: Deps) => {
  const { config: { hashing } } = deps
  const announcing = announcingOf(deps)
  const adPeriods = adPeriodsOf(deps)
  const announcedText = announcedTextOf(deps)
  function* builtOf<E>(listing: Listing<E>, requested: Document, listed: string, periods: CarriedPeriods, slated: ReadonlyArray<AdPeriod>, own: Protection | undefined, container: "cmaf" | "ts", listsIFrames: boolean, excludeSessionKeys: boolean) {
    const { index, live, name, protection, stream } = listing
    const markers = markersOf(stream)
    const edge = live?.edge
    const mediaOf = (rendition: IndexedRendition, segments: ValueOf<ReturnType<typeof keyedTsOf>>, partial: LivePartial | undefined) =>
      hlsMediaOf(index, rendition, {
        segments,
        protection: own,
        live: edge,
        partial,
        naming: SERVE_NAMING,
        file: undefined,
        epoch: undefined,
        targetDuration: undefined,
        markers,
        reports: partial === undefined || live === undefined ? [] : reportsOf(live.view.channel, index, rendition.id),
        start: stream.startTag ?? null
      })
    if (requested.kind === "iframes") {
      const rendition = yield* renditionOf(index, listed)
      return iFramePlaylistOf(mediaOf(rendition, "cmaf", undefined), rendition.segments, yield* listing.framesOf(rendition))
    }
    const sheets = requested.kind === "media" ? listing.sheets.find(({ spec }) => spec.id === listed) : undefined
    if (sheets !== undefined) return thumbnailPlaylistOf(sheets.spec, sheets.window, live !== undefined, SERVE_NAMING)
    if (requested.kind === "media") {
      const measuredUnder = container === "ts" ? undefined : own
      const partial = live !== undefined && live.view.offersParts ? yield* live.partialOf(listed, measuredUnder) : undefined
      const muxing = yield* keyedTsOf(stream, name, listing.whole, index, listed, container, own, partial?.n)
      return mediaOf(yield* renditionOf(index, listed), muxing, partial)
    }
    yield* tsKeyCheckOf(stream, name, container, own)
    return manifestOf(overlaidOf(index, periods.overlays), MANIFEST_FORMAT[requested.kind], {
      ...PLAIN_MANIFEST,
      ...listing.options,
      protection,
      live: edge,
      lowLatency: live !== undefined && live.view.offersParts ? { partTarget: live.view.channel.partTarget } : undefined,
      iFrames: listsIFrames ? yield* iFrameBandwidthsOf(name, stream, index, listing.framesOf) : PLAIN_MANIFEST.iFrames,
      steering: yield* steeringOf(name, stream),
      thumbnails: listing.sheets,
      breaks: periods.periods,
      slate: slated,
      markers,
      dashProfile: stream.dashProfile,
      templated: stream.segmentTemplateFormat !== undefined,
      segmentAddressing: stream.segmentTemplateFormat === "time-with-timeline" ? "$Time$" : "$Number$",
      compactness: stream.compactness ?? PLAIN_MANIFEST.compactness,
      drmSignaling: stream.drmSignaling ?? PLAIN_MANIFEST.drmSignaling,
      periodTriggers: stream.periodTriggers ?? PLAIN_MANIFEST.periodTriggers,
      start: stream.startTag ?? null,
      sessionKeys: requested.kind === "master" && !excludeSessionKeys ? yield* sessionKeysOf(stream, name, listing.whole, index, container, protection) : [],
      mpd: stream.mpd
    })
  }
  return function*<E>(given: Listing<E>, requested: Document, selection: Selection) {
    const container = containerOf(given.stream, requested)
    const audioMuxed = audioMuxing(given.stream, container) && given.live === undefined
    const muxed = audioMuxed ? { ...given, index: audioMuxedOf(given.index) } : given
    const listing = muxed.index.text === undefined ? muxed : { ...muxed, index: { ...muxed.index, text: muxed.index.text.map((track) => textListedIn(track, container)) } }
    const { index, live, name, protection, stream } = listing
    const named = requested.kind === "media" || requested.kind === "iframes" ? requested.rendition : ""
    const beside = requested.kind === "media" ? listing.besideOf(requested.rendition, container) : undefined
    const lead = leadOf(index)
    const listed = beside !== undefined && lead !== undefined ? lead.id : named
    if (requested.kind === "iframes") yield* iFrameRenditionOf(name, stream, index, listed)
    const own = sealedFor(protection, listing.whole, listed)
    const asksBreaks = stream.breaks !== undefined
    const ads = asksBreaks && requested.kind === "media" ? yield* announcing(stream, { ...listing.asked(), rendition: listed, format: "hls" }) : NOTHING_ANNOUNCED
    const periods = asksBreaks && requested.kind === "mpd" ? yield* adPeriods(stream, { ...listing.asked(), format: "dash" }, index, listing.epoch, { live: live !== undefined }) : NO_PERIODS
    const slated = requested.kind === "mpd" && live !== undefined ? live.slated() : []
    const listsIFrames = requested.kind === "master" && stream.iFrames === true
    const cacheable: Cacheable<E | OriginFailure> = {
      type: CONTENT_TYPE[requested.kind],
      cacheControl: listing.cacheControl(live !== undefined && (live.held || (requested.kind === "media" && live.view.offersParts))),
      ranges: false,
      parts: [
        listing.identity,
        ...listing.version,
        requested.kind,
        named,
        JSON.stringify({ filter: selection.filter ?? "", window: selection.window, seconds: selection.manifestSeconds, delay: selection.delaySeconds ?? undefined, clip: selection.clipStart ?? undefined, sessionKeys: selection.excludeSessionKeys ? "excluded" : undefined }),
        yield* guardOf(hashing, protection),
        ...muxedAs(container, protection),
        ...(audioMuxed ? [AUDIO_MUXED] : []),
        ...(listsIFrames ? ["iframes"] : []),
        ads.key,
        periods.key,
        statedOf(stream, container, protection, index.events ?? []),
        ...slated.map(({ ads: slot, at, replaces }) => `slate ${at} ${replaces} ${[...slot.values()].map(({ segments }) => segments.length).join(",")}`),
        ...(carriesSession(requested, selection, stream) ? [`session ${selection.session}`, JSON.stringify(selection.playerParams)] : [])
      ],
      *body() {
        const built = yield* builtOf(listing, requested, listed, periods, slated, own, container, listsIFrames, selection.excludeSessionKeys)
        const text = yield* announcedText(name, built, index.renditions, listed, selection.filter, requested.kind === "iframes" ? NOTHING_ANNOUNCED : ads, listing.anchor)
        return encode(carriedOf(requested, selection, stream, beside === undefined ? text : listedBeside(text, built, beside)))
      }
    }
    return cacheable
  }
}

/** A trim window's manifest links each media playlist under the window, since each window's playlist is its own document. */
const windowedOf = ({ window }: Selection): Pick<ManifestOptions, "naming" | "window"> =>
  window === null ? { naming: SERVE_NAMING, window: undefined } : { window, naming: namingWith(windowQueryOf(window)) }

/** Each media playlist a master lists, linked under `query`. */
const namingWith = (query: string) => query === "" ? SERVE_NAMING : {
  ...SERVE_NAMING,
  playlist: (rendition: string) => `${SERVE_NAMING.playlist(rendition)}?${query}`,
  iFrames: (rendition: string) => `${SERVE_NAMING.iFrames(rendition)}?${query}`
}

type MediaRequest = Extract<RequestedFile, { readonly kind: "init" | "segment" | "ts" }>

/**
 * The segment a `$Time$` template names, by its `S@t` on its Period's own sample timeline; in a low-latency MPD, the one
 * still being written after the last `rendition` lists, which `comingOf` templates too.
 */
function* timedSegmentOf(name: string, index: SegmentIndex, { rendition: id, time }: Extract<RequestedFile, { readonly kind: "timed" }>) {
  const rendition = index.renditions.find((each) => each.id === id)
  if (rendition === undefined) return yield* unknownRenditionOf(index, id)
  const ticks = (segment: IndexedSegment, at: number) => Math.round((at - (segment.period ?? ONE_PERIOD).offset) * rendition.timescale)
  const found = rendition.segments.find((segment) => ticks(segment, segment.start) === time)
  if (found !== undefined) return { kind: "segment", rendition: id, n: found.n } as const
  const last = rendition.segments.at(-1)
  if (last !== undefined && ticks(last, last.start + last.duration) === time) return { kind: "segment", rendition: id, n: last.n + 1 } as const
  return yield* new UnknownStream({ error: `${name} has no segment of ${id} at ${time}.` })
}

/**
 * A finished stream's segment or init: the neutral sources decide the key and the index, a variant's only the bytes
 * (ETSI TS 104 002: one manifest and `sidx` serve either). A variant that could not be read is served from the neutral
 * content, uncacheable, since it stands for a read rather than a verdict.
 */
const finishedMediaOf = (deps: Deps) => {
  const { config: { hashing }, variantCheck } = deps
  return function*(streamRequest: StreamRequest, view: Finished, requested: MediaRequest, selection: Selection, request: RequestHeaders, variant: string) {
    const { found, indexed: { fileAt, identity, index: whole }, name, protection, stream } = view
    const file = fileAt.get(requested.rendition)
    using checked = variant === "" ? undefined : yield* variantCheck({ ...streamRequest, variant }, found)
    if (checked?.instead !== undefined) console.warn(`origin ${name}: variant ${variant} ${checked.instead}, serving the neutral content`)
    const source = sourceFor(checked?.found ?? found, file)
    if (source === undefined) return yield* unknownRenditionOf(whole, requested.rendition)
    const own = sealedFor(protection, whole, requested.rendition)
    const container = containerOf(stream, requested)
    yield* tsKeyCheckOf(stream, name, container, own)
    const unread = checked?.unread === true
    const muxedAudio = requested.kind === "ts" && audioMuxing(stream, container) && checked === undefined ? audioMuxedInto(whole, requested.rendition) : undefined
    const picture = requested.kind === "ts" && stream.audioOnlyImage !== undefined && whole.renditions.every(({ kind }) => kind === "audio") ? id3PictureOf(stream.audioOnlyImage) : undefined
    const audioSource = muxedAudio === undefined ? undefined : sourceFor(found, fileAt.get(muxedAudio))
    const parts = [
      identity,
      variant,
      requested.rendition,
      requested.kind === "init" ? SERVE_NAMING.init(requested.rendition, requested.period) : String(requested.n),
      yield* guardOf(hashing, protection),
      ...muxedAs(container, protection),
      ...describedAs(container, whole, requested.rendition),
      ...(audioSource === undefined ? [] : [AUDIO_MUXED, muxedAudio!]),
      ...(picture === undefined ? [] : [base64Of(picture)])
    ]
    if (requested.kind !== "init" && stream.beacons !== undefined && selection.session !== null) {
      beaconsSent(deps, name, selection.session, stream.beacons, whole, requested, request)
    }
    const varied = checked !== undefined && checked.instead === undefined
    const cacheable: Cacheable<OriginFailure> = {
      type: CONTENT_TYPE[requested.kind],
      cacheControl: unread ? NO_STORE : IMMUTABLE,
      ranges: true,
      parts: unread ? null : parts,
      body: () => {
        if (requested.kind === "init") return initOf(whole, requested.rendition, requested.period, source, own)
        if (varied) return variantSegmentOf(name, variant, found, file, whole, requested, source, own)
        if (audioSource !== undefined && requested.kind === "ts") return audioMuxedTsSegmentOf(whole, requested.rendition, muxedAudio!, requested.n, source, audioSource, own)
        return servedSegmentOf(requested.kind === "ts" ? "ts" : "cmaf", whole, requested.rendition, requested.n, source, own, picture)
      }
    }
    return cacheable
  }
}

/**
 * A finished stream packaged from its files or read from an ended upstream, once its path is parsed and the request
 * admitted. An interstitial is a media playlist's DATERANGE, so only a media playlist requests breaks. A trick-play
 * track's playlist lists sheets, not segments; a sheet is never encrypted.
 */
const finishedResponseOf = (deps: Deps) => {
  const { config: { fetch, hashing, variants }, manifestHeader } = deps
  const documentResponse = documentResponseOf(deps)
  const finishedMedia = finishedMediaOf(deps)
  const keyFrames = keyFramesOver(hashing)
  return function*(
    streamRequest: StreamRequest,
    view: Finished,
    requested: RequestedFile,
    selection: Selection,
    request: RequestHeaders,
    { pace, variant }: { readonly pace: boolean; readonly variant: string }
  ) {
    const { indexed: { accessibility, identity, index: whole, subtitles: own }, name, protection, stream } = view
    if (pace) {
      if (requested.kind !== "segment") return yield* new UnknownStream({ error: `${WM_PACE_INFO} describes a segment, not a ${requested.kind} request.` })
      return yield* sidecarOf(variants, name, requested, whole, yield* sourceIn(view, requested.rendition))
    }
    if (requested.kind === "timed") return yield* finishedMedia(streamRequest, view, yield* timedSegmentOf(name, whole, requested), selection, request, variant)
    const trim = selection.window === null ? undefined : trimmed(whole, selection.window)
    if (trim?.ok === false) return yield* trim.error
    const index = trim === undefined ? whole : trim.value
    const subtitles = [...(stream.subtitles ?? []), ...own].map((each, at) => subtitleTrackOf(each, leadingSegmentsOf(index), at))
    const asked = requested.kind !== "media" && "rendition" in requested ? subtitles.find(({ id }) => id === requested.rendition) : undefined
    if (asked !== undefined) return yield* subtitleFileOf(name, identity, asked, requested, listedAs(stream))
    if (requested.kind === "vtt") return yield* new UnknownStream({ error: `${name} lists no WebVTT track ${requested.rendition}.` })
    if (requested.kind === "tsPart") return yield* new UnknownStream({ error: `${name} is finished, and only a live stream publishes parts.` })
    if (requested.kind === "sheet") return yield* sheetResponseOf(fetch, name, identity, publishedSheetsOf(stream, whole, undefined), requested, false)
    if (!isDocument(requested)) return yield* finishedMedia(streamRequest, view, requested, selection, request, variant)
    return yield* documentResponse({
      name,
      stream,
      identity,
      version: [variant],
      whole,
      index,
      protection,
      cacheControl: () => manifestHeader,
      live: undefined,
      asked: () => ({ name, live: false, window: selection.window, edge: null, duration: durationOf(whole), session: selection.session, playerParams: selection.playerParams, boundaries: boundariesOf(whole), avails: cueAvailsOf(whole.events, 0), viewer: viewerOf(request) }),
      epoch: 0,
      anchor: selection.window === null ? 0 : selection.window.start,
      sheets: trimmedSheetsOf(publishedSheetsOf(stream, whole, undefined), index, selection.window),
      *framesOf(rendition) {
        const listed = new Set(rendition.segments.map(({ n }) => n))
        return (yield* keyFrames(whole, rendition.id, yield* sourceIn(view, rendition.id), sealedFor(protection, whole, rendition.id))).filter(({ n }) => listed.has(n))
      },
      besideOf: (rendition) => {
        const track = subtitles.find(({ id }) => id === rendition)
        return track === undefined ? undefined : subtitlePlaylistOf(track, SERVE_NAMING, null)
      },
      options: { ...windowedOf(selection), subtitles, accessibility, under: underOf(stream, streamRequest.request) }
    }, requested, selection)
  }
}

const id3PartsOf = (channel: LiveChannel, requested: MediaRequest) => {
  const tags = requested.kind === "init" ? [] : id3In(channel, requested.rendition, requested.n)
  return tags.length === 0 ? [] : [id3PartOf(tags)]
}

function* liveBytesOf({ channel, growing }: Live, requested: MediaRequest, key: string, protection: Protection | undefined) {
  if (requested.kind === "init") return yield* growing.live.bytesOf(key)
  if (requested.kind === "segment") return yield* liveSegmentOf(growing.live, channel, requested.rendition, requested.n, protection)
  return (yield* tsGrown(growing.live, channel, requested.rendition, requested.n, protection))?.bytes
}

/**
 * A live segment or init. A segment requested whole while written streams as stored, chunked, and is `immutable`; a
 * validator follows the revision that wrote an object, since a publisher reuses names.
 */
const liveMediaOf = (deps: Deps) => {
  const { config: { clock, hashing } } = deps
  return function*(view: Live, requested: MediaRequest, request: RequestHeaders) {
    const { channel, growing, name, protection, stream } = view
    const container = containerOf(stream, requested)
    const sealed = textIn(channel.index, requested.rendition) === undefined ? sealedFor(protection, channel.index, requested.rendition) : undefined
    yield* tsKeyCheckOf(stream, name, container, sealed)
    const key = requested.kind === "init" ? channel.initKeyOf(requested.rendition, requested.period) : channel.keyOf(requested.rendition, requested.n)
    if (key === undefined) {
      return yield* new UnknownStream({ error: `${name} holds no ${requested.kind === "init" ? "init" : `segment ${requested.n}`} of ${requested.rendition}.` })
    }
    const writing = requested.kind !== "init" && requested.n === channel.partialOf(requested.rendition)?.n
    const mqcs = requested.kind === "init" ? undefined : channel.qualityOf(requested.rendition, requested.n) ?? undefined
    if (writing && request.range === undefined) {
      const growingSegment: Cacheable<never> = {
        mqcs,
        type: CONTENT_TYPE[requested.kind],
        cacheControl: IMMUTABLE,
        ranges: true,
        parts: null,
        *body() {
          return growingBody(`${name}/${requested.rendition} segment ${requested.n}`, () => growthOf(growing.live, requested, sealed), clock.now(), HOLD_POLL, clock)
        }
      }
      return growingSegment
    }
    const pushedAt = requested.kind === "init" ? channel.initPushedAtOf(requested.rendition, requested.period) : channel.pushedAtOf(requested.rendition, requested.n)
    if (pushedAt === undefined) return yield* new SourceUnreadable({ error: `${name}'s live source names ${key} but no revision that wrote it.` })
    const cacheable: Cacheable<OriginFailure> = {
      mqcs,
      type: CONTENT_TYPE[requested.kind],
      cacheControl: writing ? NO_STORE : IMMUTABLE,
      ranges: true,
      parts: [growing.identity, key, String(pushedAt), yield* guardOf(hashing, sealed), ...muxedAs(container, sealed), ...describedAs(container, channel.index, requested.rendition), ...id3PartsOf(channel, requested)],
      *body() {
        const bytes = yield* liveBytesOf(view, requested, key, sealed)
        if (bytes === undefined) return yield* new UnknownStream({ error: `${name} no longer holds ${key}.` })
        return requested.kind === "init" && sealed !== undefined ? yield* protectedInit(channel.index, requested.rendition, bytes, sealed) : bytes
      }
    }
    return cacheable
  }
}

/** A live stream's manifests refused under its `endpointErrors`: a publisher silent past the bound, a gap listed, or slate listed. */
function* endpointCheckOf(name: string, { endpointErrors }: LiveManifests, channel: LiveChannel, now: number) {
  if (endpointErrors === null || channel.edge.minimumUpdatePeriod === null) return
  const { heardAt } = channel
  if (heardAt !== null && now - heardAt > endpointErrors.staleSeconds * 1000) {
    return yield* new EndpointError({ error: `${name}'s input has delivered no segment for ${Math.round((now - heardAt) / 1000)} seconds.` })
  }
  const gapped = endpointErrors.incomplete ? channel.index.renditions.find(({ segments }) => segments.some(({ gap }) => gap === true)) : undefined
  if (gapped !== undefined) return yield* new EndpointError({ error: `${name} lists a gap in ${gapped.id}.` })
  const slated = endpointErrors.slate ? channel.index.renditions.find(({ id, segments }) => segments.some(({ n }) => channel.qualityOf(id, n) === 0)) : undefined
  if (slated !== undefined) return yield* new EndpointError({ error: `${name} lists slate in ${slated.id}.` })
}

const listsBefore = ({ edge, index }: LiveChannel, epochSeconds: number) =>
  index.renditions.some(({ segments }) => segments[0] !== undefined && edge.availabilityStartTime / 1000 + segments[0].start < epochSeconds - EPSILON)

/** Every rendition's media has reached the range's end, so nothing more will be listed in it. */
const reachedEnd = ({ edge, index }: LiveChannel, within: Selection["window"]) =>
  within !== null && Number.isFinite(within.end) && index.renditions.every(({ segments }) => {
    const last = segments.at(-1)
    return last !== undefined && edge.availabilityStartTime / 1000 + last.start + last.duration >= within.end - EPSILON
  })

/**
 * A live stream as a request lists it, its key read for what is listed; refused while nothing whole is playable. A range
 * whose end the media has reached is finished, as MediaPackage's time-shifted manifest becomes VOD at its end time.
 */
function* liveOf(name: string, stream: Stream, growing: Growing, window: LiveWindow, seconds: number | null, within: Selection["window"], clipStart: number | null) {
  const sliding = window.listed({ seconds, within })
  const read = sliding !== undefined && within === null && clipStart !== null && listsBefore(sliding, clipStart)
    ? window.listed({ seconds: null, within: { start: clipStart, end: Number.POSITIVE_INFINITY } })
    : sliding
  if (read === undefined) return yield* new UnknownStream({ error: `Nothing of live stream ${name} is playable yet.` })
  const listed = reachedEnd(read, within) ? { ...read, edge: { ...read.edge, minimumUpdatePeriod: null }, partTarget: 0, partialOf: () => undefined } : read
  const channel = listedChannelOf(stream, listed)
  const view: Live = {
    name,
    stream,
    growing,
    window,
    channel,
    protection: yield* protectionOf(stream, channel.index),
    offersParts: growing.manifests.lowLatency && channel.partTarget > 0
  }
  return view
}

/**
 * A live stream, or an upstream still growing. `start` and `end` are epoch seconds, against the MPD's
 * `availabilityStartTime`; a held reload's window is reused, and a range the window no longer holds is
 * refused rather than listed empty. A TS part is measured on the clear remux, and a manifest offering no parts lists
 * none. A live sheet is addressed by its number on the stream's clock and is `no-store` while newest.
 */
const liveResponseOf = (deps: Deps) => {
  const { config: { clock, fetch, hashing, slateAfterSeconds } } = deps
  const documentResponse = documentResponseOf(deps)
  const liveMedia = liveMediaOf(deps)
  return function*(
    streamRequest: StreamRequest,
    stream: Stream,
    growing: Growing,
    path: string,
    requested: RequestedFile,
    selection: Selection,
    request: RequestHeaders,
    read: LiveWindow | undefined
  ) {
    const { name } = streamRequest
    const { manifests } = growing
    const delay = Math.max(manifests.timeDelaySeconds, selection.delaySeconds ?? 0)
    const live = delay === manifests.timeDelaySeconds ? growing.live : delayedBy(growing.undelayed, delay, clock)
    const held = requested.kind === "media" ? yield* heldReload(path, blockingReloadFor(live, requested.rendition, manifests.windowSeconds), HOLD_POLL, clock) : undefined
    const narrowed = selection.manifestSeconds
    const stated = manifests.windowSeconds
    let seconds = stated
    if (narrowed !== null) seconds = stated === null ? narrowed : Math.min(stated, narrowed)
    const view = yield* liveOf(name, stream, growing, held ?? (live === growing.live ? read : undefined) ?? (yield* live.window()), seconds, selection.window, selection.clipStart)
    const { channel, protection, window } = view
    const empty = selection.window === null ? undefined : channel.index.renditions.find(({ segments }) => segments.length === 0)
    if (empty !== undefined && selection.window !== null) {
      return yield* new WindowOutsideStream({
        error: `[${selection.window.start}, ${selection.window.end}) in epoch seconds holds no segment of ${empty.id} that ${name} still retains.`
      })
    }
    if (isDocument(requested)) {
      yield* endpointCheckOf(name, manifests, channel, clock.now())
      const edge: LiveEdge = {
        ...channel.edge,
        programDateTimeInterval: manifests.programDateTimeInterval,
        presentationDelay: manifests.presentationDelay,
        utcTiming: manifests.utcTiming,
        playlistType: seconds === null ? manifests.playlistType : null
      }
      const { slate } = stream
      const index = channel.index.stream === name ? channel.index : { ...channel.index, stream: name }
      return yield* documentResponse({
        name,
        stream,
        identity: growing.identity,
        version: liveVersionOf(window.revision, channel, delay),
        whole: index,
        index,
        protection,
        cacheControl: (blocking) => liveManifestCache(channel.target, blocking),
        live: {
          view,
          edge,
          held: held !== undefined,
          partialOf: (rendition, measuredUnder) => partialFor(growing.live, channel, rendition, measuredUnder),
          slated: () => (slate === undefined ? [] : slatePeriodsOf(name, channel, slate, slateAfterSeconds, clock.now()))
        },
        asked: () => ({ name, live: true, window: selection.window, edge: liveEdgeOf(channel), duration: null, session: selection.session, playerParams: selection.playerParams, boundaries: liveBoundariesOf(channel), avails: cueAvailsOf(channel.index.events, channel.edge.availabilityStartTime / 1000), viewer: viewerOf(request) }),
        epoch: channel.edge.availabilityStartTime / 1000,
        anchor: null,
        sheets: publishedSheetsOf(stream, channel.index, channel.edge.timeShiftBufferDepth),
        *framesOf(rendition) {
          return keyFramesOf(yield* liveServedOf(growing.live, channel, rendition, sealedFor(protection, channel.index, rendition.id)), rendition.timescale)
        },
        besideOf: (rendition, container) => {
          const pushed = textIn(channel.index, rendition)
          return pushed === undefined ? undefined : textPlaylistOf(textListedIn(pushed, container), SERVE_NAMING, edge, view.offersParts)
        },
        options: { naming: namingWith(timeShiftQueryOf(selection)), subtitles: [], accessibility: NO_ACCESSIBILITY, window: undefined, under: underOf(stream, streamRequest.request) }
      }, requested, selection)
    }
    if (requested.kind === "sheet") {
      return yield* sheetResponseOf(fetch, name, growing.identity, publishedSheetsOf(stream, channel.index, channel.edge.timeShiftBufferDepth), requested, true)
    }
    if (requested.kind === "tsPart") return yield* tsPartResponseOf(hashing, clock, name, growing, channel, requested, sealedFor(protection, channel.index, requested.rendition), (fresh) => listedChannelOf(stream, fresh))
    if (requested.kind === "vtt") return yield* pushedVttOf(name, growing, channel, requested, listedAs(stream))
    if (requested.kind === "timed") return yield* liveMedia(view, yield* timedSegmentOf(name, channel.index, requested), request)
    return yield* liveMedia(view, requested, request)
  }
}

/** One CodecPrivateData per rendition, refused when it changes between the rendition's Periods. */
function* privatesOf<E>(name: string, index: SegmentIndex, initFor: (id: string, period: number | undefined) => Gen<Uint8Array, E>) {
  const privates = new Map<string, string>()
  for (const rendition of index.renditions) {
    const own = new Set<string>()
    for (const period of new Set(rendition.segments.map((segment) => segment.period?.init))) {
      const init = yield* initFor(rendition.id, period)
      const description = yield* tryWait(() => decoderDescriptionOf(rendition.kind, init), (error) => sourceErrorOf(`Reading the init of ${rendition.id}`, error))
      own.add(codecPrivateDataOf(rendition, description))
    }
    if (own.size > 1) return yield* new SourceUnsupported({ error: `${name} cannot be served as MSS: the CodecPrivateData of ${rendition.id} changes between its Periods.` })
    privates.set(rendition.id, [...own][0] ?? "")
  }
  return privates
}

function* writtenOf(name: string, built: Result<string, ReadonlyArray<string>>) {
  if (!built.ok) return yield* new SourceUnsupported({ error: `${name} cannot be served as MSS: ${built.error.join("; ")}` })
  return encode(built.value)
}

const unknownFragment = (name: string, smooth: SmoothFile) =>
  new UnknownStream({ error: `${name} has no MSS fragment at ${smooth.kind === "fragment" ? `${smooth.name}=${smooth.time}, ${smooth.bitrate} b/s` : "that path"}.` })

/**
 * A stream as MSS under `index.ism/`: the client manifest written from the index HLS and DASH are, and each fragment the
 * stream's own segment, addressed apart from it since its bytes differ. A fragment still being written is refused: MSS
 * lists only whole fragments.
 */
const smoothResponseOf = (deps: Deps) => {
  const { config: { clock, hashing }, manifestHeader } = deps
  const finishedMedia = finishedMediaOf(deps)
  const liveMedia = liveMediaOf(deps)
  function* fragmentOf(name: string, media: Cacheable<OriginFailure>, at: NonNullable<ReturnType<typeof smoothSegmentOf>>) {
    const fragment: Cacheable<OriginFailure> = {
      type: SMOOTH_CONTENT_TYPE.fragment,
      cacheControl: media.cacheControl,
      ranges: false,
      parts: media.parts === null ? null : [yield* etagOf(hashing, media.parts), "smooth"],
      *body() {
        const segment = yield* media.body()
        if (!(segment instanceof Uint8Array)) return yield* new UnknownStream({ error: `${name} is still writing that fragment.` })
        return smoothFragmentOf(segment, at.trackId, at.timing, at.following)
      }
    }
    return fragment
  }
  const manifestOf = (parts: ReadonlyArray<string>, cacheControl: string, body: () => Gen<Uint8Array, OriginFailure>): Cacheable<OriginFailure> =>
    ({ type: SMOOTH_CONTENT_TYPE.manifest, cacheControl, ranges: false, parts, body })
  function* finishedOf(streamRequest: StreamRequest, view: Finished, smooth: SmoothFile) {
    const { indexed: { identity, index }, name, protection, stream } = view
    if (smooth.kind === "fragment") {
      const at = smoothSegmentOf(index, smooth, 0)
      if (at === undefined) return yield* unknownFragment(name, smooth)
      return yield* fragmentOf(name, yield* finishedMedia(streamRequest, view, { kind: "segment", rendition: at.rendition, n: at.n }, WHOLE_STREAM, {}, ""), at)
    }
    const layout = stream.mssManifestLayout ?? "compact"
    return manifestOf([identity, "smooth", layout, yield* guardOf(hashing, protection)], manifestHeader, function*() {
      const privates = yield* privatesOf(name, index, function*(id, period) {
        return yield* initOf(index, id, period, yield* sourceIn(view, id), undefined)
      })
      return yield* writtenOf(name, smoothManifestOf(index, privates, protection, undefined, layout))
    })
  }
  function* liveOf(view: Live, smooth: SmoothFile) {
    const { channel, growing, name, protection, stream, window } = view
    if (smooth.kind === "fragment") {
      const at = smoothSegmentOf(channel.index, smooth, LOOKAHEAD_FRAGMENTS)
      if (at === undefined) return yield* unknownFragment(name, smooth)
      return yield* fragmentOf(name, yield* liveMedia(view, { kind: "segment", rendition: at.rendition, n: at.n }, {}), at)
    }
    yield* endpointCheckOf(name, growing.manifests, channel, clock.now())
    const layout = stream.mssManifestLayout ?? "compact"
    const parts = [growing.identity, "smooth", layout, ...liveVersionOf(window.revision, channel, growing.manifests.timeDelaySeconds), yield* guardOf(hashing, protection)]
    return manifestOf(parts, liveManifestCache(channel.target, false), function*() {
      const privates = yield* privatesOf(name, channel.index, function*(id, period) {
        const key = channel.initKeyOf(id, period)
        const init = key === undefined ? undefined : yield* growing.live.bytesOf(key)
        return init === undefined ? yield* new UnknownStream({ error: `${name} holds no init of ${id}.` }) : init
      })
      const dvr = channel.edge.minimumUpdatePeriod === null ? undefined : { dvrWindow: channel.edge.timeShiftBufferDepth }
      return yield* writtenOf(name, smoothManifestOf(channel.index, privates, protection, dvr, layout))
    })
  }
  return { finishedOf, liveOf }
}

/** A refusal is `no-store`: how long a CDN keeps a 404 is the CDN's to say. */
const refusalOf = (status: Statuses, failure: OriginFailure): Responded => ({
  status: status(failure),
  headers: { "content-type": MEDIA_TYPES.json, "cache-control": NO_STORE },
  body: encode(JSON.stringify({ _tag: failure._tag, error: failure.error }))
})

/**
 * A live source is served under its stream name, an upstream still growing as one under its URL until it ends; a
 * publisher that writes its own playlists is served what it pushed, which a request carrying a delivery directive
 * never is. A variant sub-path and `WMPaceInfo` address a finished stream only: a growing one has no index they align
 * with, and subtitles are a finished stream's too.
 */
const streamResponseOf = (deps: Deps) => {
  const { config: { clock, filterOf, hashing, status, variants }, indexFor, streams } = deps
  const published = new Set(variants.map(({ subPath }) => subPath))
  function* grownOf(name: string, stream: Stream, pinned: Pinned | undefined): Gen<Growing | undefined, OriginFailure> {
    const { source } = stream
    if ("live" in source) {
      const undelayed = joinedBy(readAsSource(name, source.live), source.manifests.joinedSegments)
      return { live: delayedBy(undelayed, source.manifests.timeDelaySeconds, clock), undelayed, manifests: source.manifests, identity: name }
    }
    const upstream = pinned?.found.upstream
    if (!("upstream" in source) || upstream === undefined || (yield* upstream.read()).ended) return undefined
    return { live: upstream.live, undelayed: upstream.live, manifests: LIVE_MANIFESTS, identity: source.upstream }
  }
  function* growingOf(name: string, stream: Stream, pinned: Pinned | undefined) {
    const growing = yield* grownOf(name, stream, pinned)
    if (growing !== undefined && (stream.subtitles ?? []).length > 0) {
      return yield* new SourceUnsupported({ error: `${name} is live and states subtitles, which only a finished stream lists: push a WebVTT text track instead.` })
    }
    return growing
  }
  function* finishedOf(name: string, stream: Stream, found: FoundStream) {
    const held = yield* indexFor(found, stream.captions)
    const indexed = { ...held, index: describedIn(held.index.stream === name ? held.index : { ...held.index, stream: name }, stream.audioDescriptions) }
    const view: Finished = { name, stream, found, indexed, protection: leadingClear(yield* protectionOf(stream, indexed.index), stream) }
    return view
  }
  const finishedResponse = finishedResponseOf(deps)
  const liveResponse = liveResponseOf(deps)
  const smoothResponse = smoothResponseOf(deps)
  function* responded(streamRequest: StreamRequest, path: string, request: RequestHeaders): Gen<Responded, OriginFailure> {
    const { name } = streamRequest
    const stream = yield* streams.streamOf(streamRequest)
    using pinned = "live" in stream.source ? undefined : yield* streams.sourcesOf(name, "", stream)
    const growing = yield* growingOf(name, stream, pinned)
    const directed = directiveOf(queryOf(path)) !== null
    const window = growing === undefined || directed ? undefined : yield* growing.live.window()
    if (growing !== undefined && window?.passedThrough === true) {
      const pushed = yield* passedThroughOf(growing, fileOf(path))
      if (pushed !== undefined) return yield* respond(hashing, pushed, request, pushedCmsdOf(pushed.type))
    }
    const parsed = underVariant(path, published)
    if (growing !== undefined && (parsed.pace || parsed.variant !== "")) {
      return yield* new UnknownStream({ error: `${name} is growing: variants are served for finished streams.` })
    }
    const smooth = smoothFileOf(parsed.path)
    if (smooth !== undefined) {
      const cacheable = growing === undefined
        ? yield* smoothResponse.finishedOf(streamRequest, yield* finishedOf(name, stream, pinned!.found), smooth)
        : yield* smoothResponse.liveOf(yield* liveOf(name, stream, growing, window ?? (yield* growing.live.window()), growing.manifests.windowSeconds, null, null), smooth)
      return yield* respond(hashing, cacheable, request, undefined)
    }
    const requested = requestedFileOf(parsed.path, stream.segments === "ts")
    if (requested === undefined) return NOT_FOUND
    const filter = requested.kind === "master" || requested.kind === "mpd" ? filterOf(streamRequest.request) : undefined
    if (filter instanceof FilterError) return yield* filter
    const selected = selectionOf(parsed.path, requested, filter, growing === undefined ? null : clock.now() / 1000)
    if (selected.error !== undefined) return yield* new BadQuery({ error: selected.error })
    const cacheable = growing === undefined
      ? yield* finishedResponse(streamRequest, yield* finishedOf(name, stream, pinned!.found), requested, selected.selection, request, parsed)
      : yield* liveResponse(streamRequest, stream, growing, path, requested, selected.selection, request, window)
    return yield* respond(hashing, cacheable, request, cmsdOf(growing !== undefined, requested, cacheable.mqcs))
  }
  return function*(streamRequest: StreamRequest, path: string, request: RequestHeaders): Gen<Responded> {
    if (!isStreamingFile(path)) return NOT_FOUND
    const result = yield* attempt(responded(streamRequest, path, request))
    if (result.ok) return result.value
    console.warn(`origin ${streamRequest.name}/${path}: ${result.error._tag}`, result.error)
    return refusalOf(status, result.error)
  }
}

const DEFECT = JSON.stringify({ _tag: "Defect", error: "the origin failed" })

/** What `serve` returns: the origin on the fetch contract, and `close` to let go of what its sources hold. */
export interface Origin {
  readonly fetch: (request: Request) => Promise<Response>
  readonly close: () => Promise<void>
}

/**
 * A just-in-time origin: one function from the deployment, `streamOf`, says what a stream name is —
 * files to package per request, an upstream's HLS or DASH, or a live source — and everything served is
 * derived from that. It serves `/<name>/<file>`: a host that serves streams under a prefix strips it in
 * its own router, and every link the origin writes is relative.
 *
 * Every response is computed from the stream, the same bytes on every request and every instance, and
 * states its `cache-control` and `etag`. Holding responses is a CDN's job, and who may read them, which
 * browsers may, and what is counted are the host's: its router, its CDN, its middleware.
 *
 * `fetch` is the WHATWG fetch contract, `(Request) => Promise<Response>`, which Node, Bun, Deno, a Worker and every
 * fetch-shaped router mount as they are. It never rejects: a refusal is a response, a defect a logged 500, and a request
 * whose `signal` aborts is let go of at once and answered with a `no-store` 503 that nobody reads. A body still being
 * written is a `ReadableStream` that errors if the segment stops being held, so a transport breaks the connection rather
 * than ending a body that is quietly missing bytes. Build it once at startup, not per request, and `close` it on shutdown
 * to let go of what its sources hold. Throws on a `variants` list that cannot say which bit a sub-path carries: that is
 * the host's code, not a request.
 */
export const serve = (options: ServeOptions): Origin => {
  const refused = variantsRefusal(options.variants)
  if (refused !== undefined) throw new Error(`variants: ${refused}`)
  const streams = streamsOver(options.streamOf, options.fetch, STREAMS_CAPACITY, options.sourceCacheBytes, options.playlistBytes, options.clock)
  const indexes = indexesOf(STREAMS_CAPACITY)
  const decisions = <A>() =>
    new Bounded<string, A>({ capacity: options.decisionsKept, weight: { of: (_, key) => key.length, limit: options.decisionsKept * DECISION_KEY_BYTES } })
  const respondTo = streamResponseOf({
    config: options,
    streams,
    indexFor: indexForOf(options.progressiveSegmentSeconds, indexes, options.hashing),
    variantCheck: variantCheckOf(streams, STREAMS_CAPACITY),
    decisions: decisions<ReadonlyArray<PlannedBreak>>(),
    carried: decisions<ReadonlyArray<PlannedBreak>>(),
    carriedPeriods: decisions<ReadonlyArray<AdPeriod>>(),
    sent: new Bounded({ capacity: options.beaconsKept }),
    sending: new Map(),
    manifestHeader: manifestCache(Math.round(options.manifestMaxAgeSeconds))
  })
  function* handled(request: Request): Gen<Response> {
    const head = request.method === "HEAD"
    if (!head && request.method !== "GET") return webOf(false, NOT_GET)
    const { pathname, search } = new URL(request.url)
    const route = routeOf(`${pathname}${search}`)
    if (route === undefined) return webOf(head, NOT_FOUND)
    return webOf(head, yield* respondTo({ name: route.name, variant: "", request }, route.path, requestHeadersOf(Object.fromEntries(request.headers))))
  }
  return {
    fetch: async (request: Request): Promise<Response> => {
      try {
        const result = await run(handled(request), request.signal)
        return result.ok ? result.value : result.error
      } catch (cause) {
        if (request.signal.aborted) return new Response(null, { status: 503, headers: { "cache-control": NO_STORE } })
        console.error("origin defect", cause)
        return new Response(DEFECT, { status: 500, headers: { "content-type": MEDIA_TYPES.json, "cache-control": NO_STORE } })
      }
    },
    close: async (): Promise<void> => {
      await indexes.close()
      streams.close()
    }
  }
}
