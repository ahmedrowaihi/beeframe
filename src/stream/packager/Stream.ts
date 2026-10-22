import { Bounded } from "beeframe/base/Bounded"
import { type Fetch, type Fetched, fetchedOf, shownOf } from "./Fetch.ts"
import type { Protection } from "beeframe/packager/drm/Domain"
import { type CryptoPeriod, KEYS_KEPT } from "beeframe/packager/drm/Keys"
import { hashed, type Hashing } from "beeframe/packager/drm/Hash"
import { type Clock, type Gen, memo, type Memo, tryWait } from "beeframe/gen/Gen"
import { ALL_FORMATS, CustomSource, Input, MalformedInputError, type Source } from "mediabunny"
import { heldInput, type HeldInput, PLAIN_WRITING, releasedInput } from "./Progressive.ts"
import { hostCall, type OriginFailure, type SourceMalformed, type SourceMissing, UnknownStream, sourceErrorOf, SourceUnreadable, SourceUnsupported } from "./Errors.ts"
import { idsOf, indexOf, type RenditionBytes, type RenditionSource, type SegmentIndex } from "./Engine.ts"
import type { ServedAd } from "beeframe/breaks/HlsSplice"
import type { Beacon, BreakRequest, PlannedBreak } from "./Breaks.ts"
import type { LiveSource } from "./LiveSource.ts"
import { feedOf, type UpstreamFeed } from "./Upstream.ts"
import type { Cue } from "./Cues.ts"
import { type Accessibility, type DashProfile, type MpdSettings, NO_ACCESSIBILITY, type PeriodTrigger, type StartTag, type UtcTiming } from "./Manifest.ts"
import type { AdMarkers } from "./Markers.ts"
import type { Steering } from "./Steering.ts"
import type { Subtitles } from "./Subtitles.ts"
import type { ThumbnailSpec } from "./Thumbnails.ts"
import type { SmoothLayout } from "./Smooth.ts"

/**
 * What a stream's HLS lists its media as, which its text tracks are timed against.
 *
 * @internal
 */
export const listedAs = (stream: Pick<Stream, "segments">): "cmaf" | "ts" => (stream.segments === "ts" ? "ts" : "cmaf")

/**
 * What a stream name stands for: the media, and what the origin says about it. A host states this per
 * request from its own catalogue (`StreamRule`), and the origin derives everything else — VOD or live
 * is the source's state, never a kind of URL.
 */
export interface Stream {
  readonly source: StreamSource
  /** HLS lists MPEG-TS remuxed per request rather than CMAF; DASH is CMAF either way. */
  readonly segments?: "ts"
  /**
   * Under `segments: "ts"`, the first audio rendition muxed into every video rendition's `.ts` and listed with it, no
   * audio group, as MediaPackage's TS with `TsUseAudioRenditionGroup` off: a finished stream's, for players that take
   * one transport stream. A live stream lists its audio group either way.
   */
  readonly tsAudio?: "muxed"
  /**
   * The key the media is encrypted under, for the track ids it carries and, when the stream rotates, the crypto period
   * asked for; absent serves it clear. A rejection is a `KeyError`. A `KeyRule` states it as
   * `(tracks, period) => rule(contentId, tracks, period)`.
   */
  readonly protection?: (tracks: ReadonlyArray<number>, period: CryptoPeriod | null) => Protection | Promise<Protection>
  /**
   * MediaPackage's `KeyRotationIntervalSeconds`: each crypto period of this many seconds of the presentation is
   * encrypted under the key `protection` answers for it, the key changing at the first segment opening in a period
   * (`KEY_ROTATION_SECONDS` is MediaPackage's default). Absent never rotates, asking `protection` with `null`.
   */
  readonly keyRotationSeconds?: number
  /**
   * MediaPackage's DASH `PeriodTriggers`: `drm-key-rotation` (its `DRM_KEY_ROTATION`) opens a new MPD Period at each key
   * change, signalling that period's `default_KID` and `pssh`. Absent rotates in band, one Period signalled under the
   * first key the MPD lists, each segment naming its own in `seig` (DASH-IF IOP v5 Part 6). `avails` (its `AVAILS`)
   * opens one at the start and the end of each SCTE-35 avail `adMarkers` signals, at the segments there, with no ad
   * inserted.
   */
  readonly periodTriggers?: ReadonlyArray<PeriodTrigger>
  /** Where a player fetches key `kid` over MPEG-TS, under AES-128 or a SAMPLE-AES that is not FairPlay. */
  readonly keyUri?: (kid: Uint8Array) => string
  /**
   * The ad breaks a media playlist announces. A rejection, or no answer within `decisionTimeoutSeconds` — when
   * `signal` aborts — serves the last decision for the same request, else the playlist without ads.
   */
  readonly breaks?: (requested: BreakRequest, signal: AbortSignal) => ReadonlyArray<PlannedBreak> | Promise<ReadonlyArray<PlannedBreak>>
  /**
   * What a live MPD plays while its media is late — an outage an encoder then skips, or the wall clock a restarted
   * one is down for — by rendition id, each packaged at its own absolute URLs as a spliced ad is. Once the media is
   * `slateAfterSeconds` late it plays by the wall clock from where the media stopped, each pass a Period of its own, and the
   * last is cut where the media resumes, since a Period holds no missing segments (DASH-IF Timing Model 14). Without
   * one, the next Period opens where the media resumes over the hole, which dash.js 5.2.1 never crosses. HLS states
   * the hole as a discontinuity either way.
   */
  readonly slate?: Readonly<Record<string, ServedAd>>
  /**
   * Server-side ad tracking, for a stream that is an ad: each beacon is sent through `fetch` once per
   * `sessionId`, when that session requests the segment that plays its `at`, with `X-Device-User-Agent`
   * and `X-Device-IP` (VAST 4.3 1.1.3). Never awaited by the response; a failure is logged. A request
   * naming no session sends none, since nothing then says which viewer has already been counted.
   */
  readonly beacons?: ReadonlyArray<Beacon>
  /** Each trick-play image stream, as MediaPackage offers several sizes: its own HLS `EXT-X-IMAGE-STREAM-INF` and Representation of the MPD's image AdaptationSet, under its own `id`. */
  readonly thumbnails?: ReadonlyArray<ThumbnailSpec>
  readonly steering?: Steering
  /**
   * CEA-608 roll-up captions written into the video of a stream packaged from progressive files, each in
   * the first frame at or after its time; a fragmented file is served as it was cut, so it refuses them.
   */
  readonly captions?: ReadonlyArray<Cue>
  /**
   * The WebVTT and TTML tracks a finished stream lists beside its media, each its own HLS `SUBTITLES` rendition and DASH
   * `text` AdaptationSet, cut on its segment length; an upstream's own are listed after them.
   */
  readonly subtitles?: ReadonlyArray<Subtitles>
  /** How the SCTE-35 signals a live source carries are marked, and which are; absent is `AD_MARKERS`, every one as it arrived. */
  readonly adMarkers?: AdMarkers
  /**
   * HLS lists an `EXT-X-I-FRAME-STREAM-INF` per video rendition, as MediaPackage's `IncludeIframeOnlyStreams`: each key
   * frame a byte range of the CMAF segment it opens, measured by reading every segment. A stream listing MPEG-TS refuses it.
   */
  readonly iFrames?: boolean
  /**
   * Under `protection`, a finished stream's first segments served clear, each sample signalled unprotected under the
   * encrypted init, so a player starts before its licence arrives (clear lead). MPEG-TS segments stay encrypted.
   */
  readonly clearLeadSegments?: number
  /** Where a player starts, as MediaPackage's `StartTag`: an `EXT-X-START` in the HLS master and every media playlist. */
  readonly startTag?: StartTag
  /**
   * The MPD under a broadcast profile rather than ISO's, its segments addressed by template and its AdaptationSets
   * aligned, sized and given a `Role`: `dvb-dash` (ETSI TS 103 285) or `hbbtv-1.5` (ETSI TS 102 796's
   * `urn:hbbtv:dash:profile:isoff-live:2012`).
   */
  readonly dashProfile?: DashProfile
  /**
   * MediaPackage's DASH `Compactness`: `standard` states one `SegmentTemplate` per AdaptationSet whose Representations'
   * agree, each naming its own as `$RepresentationID$`; absent states one per Representation.
   */
  readonly compactness?: "standard"
  /**
   * MediaPackage's DASH `DrmSignaling` `REFERENCED`: each protection system's `<ContentProtection>` states its `pssh` once
   * under an `@refId`, every other AdaptationSet naming it by `@ref`; absent is `INDIVIDUAL`, every one whole.
   */
  readonly drmSignaling?: "referenced"
  /**
   * The audio renditions, by id, that describe the picture for the visually impaired, as MediaConvert's and MediaPackage's
   * `AUDIO_DESCRIPTION`: HLS `CHARACTERISTICS="public.accessibility.describes-video"`, a DASH AdaptationSet of their own in
   * the `description` Role with AudioPurposeCS 1, and in MPEG-TS an ISO 639 descriptor of `audio_type` 0x03. An upstream's
   * own audio descriptions are carried either way.
   */
  readonly audioDescriptions?: ReadonlyArray<string>
  /**
   * MediaPackage's DASH `SegmentTemplateFormat`: the MPD addresses each video and audio segment by a `SegmentTemplate`
   * and its `SegmentTimeline`, named by `$Number$` (`number-with-timeline`) or by `$Time$` (`time-with-timeline`), its
   * sample time, served at `<rendition>/t<time>.m4s`. Absent lists each segment, unless `dashProfile` or low latency
   * templates them by number.
   */
  readonly segmentTemplateFormat?: "number-with-timeline" | "time-with-timeline"
  /** MediaPackage's MSS `ManifestLayout`: `full` states every chunk's `t` and `d`; absent is `compact`, each run of equal chunks one `c` with an `r`. */
  readonly mssManifestLayout?: SmoothLayout
  /**
   * MediaConvert's `audioOnlyImage`: a stream of audio alone, listed as MPEG-TS under `segments: "ts"`, carries this
   * picture in every segment as an ID3 `APIC` tag on a timed metadata PES (stream type 0x15, PID `TIMED_METADATA_PID`)
   * where the segment starts, which a player shows while the audio plays. CMAF segments carry none.
   */
  readonly audioOnlyImage?: AudioOnlyImage
  /** What an MPD states beside its index, as MediaPackage's DASH manifest settings: absent derives each. */
  readonly mpd?: MpdSettings
  /**
   * The ID3 tags a live source carries beside its media (`SegmentIndex.id3`, MediaLive's timed-metadata track), as
   * MediaPackage's metadata passthrough: each an `emsg` of `ID3_SCHEME` in the CMAF segment that covers it and a timed ID3
   * PES (stream type 0x15, PID `TIMED_METADATA_PID`) in the MPEG-TS one, in every video rendition (every audio one of a
   * stream without video), and an MPD `InbandEventStream` on their AdaptationSets. Absent is `"passthrough"`; `"none"`
   * serves none. ID3 a publisher carried in the media segments themselves is served as pushed either way.
   */
  readonly timedMetadata?: "passthrough" | "none"
}

/** A still image an audio-only stream shows, as MediaConvert's `audioOnlyImage`: a JPEG or PNG. */
export interface AudioOnlyImage {
  readonly data: Uint8Array
  readonly mimeType: "image/jpeg" | "image/png"
}

/**
 * Where a stream's bytes are, every one read through the deployment's `fetch`. A stream's identity — what
 * every `ETag`, index and protection is keyed by — is each source's URL with its validator: its `ETag`,
 * else its `Last-Modified`, else its size; a live source's is its stream name.
 */
export type StreamSource =
  /**
   * Packaged per request from one URL per rendition file, progressive or fragmented, read by `Range`
   * requests. Each is probed for its tracks: a file's video and audio are renditions `v0`, `v1`… and
   * `a0`, `a1`… in the order given.
   */
  | { readonly files: ReadonlyArray<string> }
  /**
   * Packaged upstream already: the URL of its HLS master playlist or its MPD, read as HLS or DASH,
   * finished or growing until it ends. Every playlist, init and segment is read through the deployment's fetch
   * wherever it links, if that is the upstream's own origin or one of `readsFrom` (origins such as
   * `https://cdn.example`; empty reads the upstream's own only). Any other origin is refused.
   */
  | { readonly upstream: string; readonly readsFrom: ReadonlyArray<string> }
  /** Growing, from any backend. */
  | { readonly live: LiveSource; readonly manifests: LiveManifests }

/** What a live stream's manifests state about the wall clock, and how much of it they list. */
export interface LiveManifests {
  /** Seconds listed back from the edge; `null` lists all the source retains. */
  readonly windowSeconds: number | null
  /** Whether a media playlist offers parts where the source has them: `EXT-X-PART`, a chunked `SegmentTemplate`. */
  readonly lowLatency: boolean
  /** Seconds between the wall-clock times an HLS playlist states; `null` dates the first segment only. */
  readonly programDateTimeInterval: number | null
  /** DASH `@suggestedPresentationDelay`, which DASH defines no default for; `null` advises none. */
  readonly presentationDelay: number | null
  /** The `<UTCTiming>` a live MPD states, the clock its player reads; `null` states none. */
  readonly utcTiming: UtcTiming | null
  /**
   * Seconds every format lists behind the wall clock, as MediaPackage's `TimeDelaySeconds`: a segment is listed once its
   * program date-time end is this far past, the window measured back from there, and no parts are offered.
   */
  readonly timeDelaySeconds: number
  /** When its manifests are refused with `EndpointError` instead of served frozen; `null` always serves them. */
  readonly endpointErrors: EndpointErrors | null
  /**
   * Pushed segments joined end to end into each served one, as MediaPackage's `SegmentDurationSeconds` makes an
   * endpoint's segments a multiple of its input's: segment `g` is pushed `g * n` to `g * n + n - 1`, listed once whole,
   * and offered with no parts. `1` serves them as pushed.
   */
  readonly joinedSegments: number
  /**
   * MediaPackage's HLS `PlaylistType` `EVENT`: every media playlist states `EXT-X-PLAYLIST-TYPE:EVENT`, for a source that
   * keeps every segment it was pushed, listed from its first under `windowSeconds: null`; a request narrowing the window
   * states none. `null` states none.
   */
  readonly playlistType: "event" | null
}

/**
 * MediaPackage's force endpoint error conditions, for a CDN that fails over to a redundant origin on a 404: a manifest
 * is stale (`STALE_MANIFEST`) once a listed rendition's publisher has delivered no segment for `staleSeconds`, and
 * incomplete (`INCOMPLETE_MANIFEST`), where `incomplete` is set, while a listed rendition has a gap, and slate
 * (`SLATE_INPUT`), where `slate` is set, while a listed segment's publisher stated a media quality confidence score of
 * 0, which MediaLive pushes for the fill it encodes while its input is lost. An ended stream is never refused.
 */
export interface EndpointErrors {
  readonly staleSeconds: number
  readonly incomplete: boolean
  readonly slate: boolean
}

/** Three of MediaLive's default six-second HLS segments. */
export const STALE_SECONDS = 18

export const ENDPOINT_ERRORS: EndpointErrors = { staleSeconds: STALE_SECONDS, incomplete: true, slate: true }

export const LIVE_MANIFESTS: LiveManifests = {
  windowSeconds: null,
  lowLatency: true,
  programDateTimeInterval: 2,
  presentationDelay: null,
  utcTiming: null,
  timeDelaySeconds: 0,
  endpointErrors: null,
  joinedSegments: 1,
  playlistType: null
}

/** One file of a stream packaged from files: what the engine reads it as, and whether it changed since it was probed. */
export interface FileSource {
  readonly url: string
  readonly source: Source
  /** The validator its first read returned, which the stream's identity is made of. */
  readonly validator: () => Promise<string>
  readonly changed: () => boolean
}

/** @internal */
export interface FoundStream {
  /** Which memo entry this is, in this process only: what its index is held under, never served. */
  readonly key: string
  readonly name: string
  readonly files: ReadonlyArray<FileSource & { readonly held: HeldInput }>
  /** Where a stream read from an upstream is read, every segment through it; `undefined` for one packaged from files. */
  readonly upstream: UpstreamFeed | undefined
}

/** @internal */
export const sourceFor = (found: FoundStream, file: number | undefined): RenditionBytes | undefined => {
  if (found.upstream !== undefined) return { _tag: "Upstream", read: found.upstream.bytes }
  const own = file === undefined ? undefined : found.files[file]
  return own === undefined ? undefined : { _tag: "File", source: own.source, held: own.held }
}

interface Placed {
  readonly identity: string
  readonly renditions: ReadonlyArray<RenditionSource & { readonly file: number }>
}

const kindsOf = async ({ source, url }: FileSource) => {
  const input = new Input({ source, formats: ALL_FORMATS })
  try {
    const kinds: Array<"video" | "audio"> = []
    if ((await input.getPrimaryVideoTrack()) !== null) kinds.push("video")
    if ((await input.getPrimaryAudioTrack()) !== null) kinds.push("audio")
    if (kinds.length === 0) throw new MalformedInputError(`${shownOf(url)} carries neither a video nor an audio track`)
    return kinds
  } finally {
    input.dispose()
  }
}

const placing = async (files: ReadonlyArray<FileSource>): Promise<Placed> => {
  const probed = await Promise.all(files.map(async (file) => ({ validator: await file.validator(), kinds: await kindsOf(file) })))
  const placed = probed.flatMap(({ kinds }, file) => kinds.map((kind) => ({ kind, file, source: files[file]!.source })))
  const ids = idsOf(placed.map(({ kind }) => kind))
  return {
    identity: probed.map(({ validator }, at) => `${files[at]!.url} ${validator}`).join(" "),
    renditions: placed.map((rendition, at) => ({ ...rendition, id: ids[at]! }))
  }
}

const placedOf = (found: FoundStream) => tryWait(() => placing(found.files), (error) => sourceErrorOf(`Probing ${found.name}`, error))

/**
 * What one file's bytes may come to in memory, `SERVE_DEFAULTS.sourceCacheBytes`. A ceiling rather than
 * an allocation — but it is per file and files are held, so a deployment multiplies it by the memo's
 * capacity before raising it; every miss is a range request through the deployment's fetch.
 */
export const SOURCE_CACHE_BYTES = 8 * 1024 * 1024

/**
 * A file read by `Range` requests through the deployment's fetch. Its first read states its size and
 * validator; a later read returning another validator fails, and marks the file changed so the memo
 * probes it again rather than cutting new bytes at old offsets. The first read is held once returned,
 * and forgotten if it fails, so a file that was missing is probed again.
 */
export const fileOver = (fetch: Fetch, url: string, cacheBytes: number): FileSource => {
  let probing: Promise<Fetched> | undefined
  let changed = false
  const probed = () => {
    if (probing !== undefined) return probing
    const reading = fetchedOf(fetch, url, { begin: 0, end: 0 })
    probing = reading
    reading.catch(() => {
      if (probing === reading) probing = undefined
    })
    return reading
  }
  const source = new CustomSource({
    getSize: async () => (await probed()).size,
    read: async (start, end) => {
      const [first, read] = await Promise.all([probed(), fetchedOf(fetch, url, { begin: start, end: end - 1 })])
      if (read.validator === first.validator) return read.bytes
      changed = true
      throw new Error(`${shownOf(url)} returned ${read.validator}, not the ${first.validator} it was indexed at`)
    },
    maxCacheSize: cacheBytes
  })
  return { url, source, validator: async () => (await probed()).validator, changed: () => changed }
}

/**
 * What the origin calls a host's rule with: `name` is the stream name the URL carries, `variant` the
 * watermarking variant's sub-path the path named (`""` for the neutral content), and `request` the
 * request itself, so a host may decide by its headers — a device, a CDN's region header, a tenant by
 * `Host`, an entitlement.
 */
export interface StreamRequest {
  readonly name: string
  readonly variant: string
  readonly request: Request
}

/**
 * What a stream name stands for, called on every request. `undefined` is no such stream, a 404 a CDN may
 * keep; a rejection is "could not tell", a 502 it must not (`SourceUnreadable`, unless it rejects with one of the
 * origin's own failures). A variant resolves bytes only, so its manifests, descriptor and key stay the neutral
 * content's. A rule that needs no I/O returns its answer as it is; one over a slow catalogue keeps its own cache.
 */
export type StreamRule = (requested: StreamRequest) => Stream | undefined | Promise<Stream | undefined>

/** How many streams one origin holds in memory, their sources open, their indexes and their protection: as many as a shipped key provider keeps keys for. */
export const STREAMS_CAPACITY = KEYS_KEPT

/** A fixed catalogue as a rule. A listed stream has no watermarking variants. */
export const streamsOf = (listed: Readonly<Record<string, Stream>>): StreamRule => {
  const byName = new Map(Object.entries(listed))
  return ({ name, variant }) => (variant === "" ? byName.get(name) : undefined)
}

/**
 * A stream's sources with a ref on each until it is disposed, so an eviction cannot dispose one a request is reading.
 *
 * @internal
 */
export interface Pinned extends Disposable {
  readonly found: FoundStream
}

const pinned = (found: FoundStream): Pinned => {
  const refs = found.files.map(({ source }) => source.ref())
  return { found, [Symbol.dispose]: () => refs.forEach((ref) => ref.free()) }
}

interface Held {
  readonly found: FoundStream
  readonly free: ReadonlyArray<() => void>
}

/** A source the origin reads by URL rather than from a live backend: its files, or an upstream. */
export type FinishedSource = Exclude<StreamSource, { readonly live: LiveSource }>

/** @internal */
export interface Sources {
  /** Where a finished stream's bytes are, readable until the pin is disposed whatever the memo evicts. */
  sourcesOf(name: string, variant: string, source: FinishedSource): Pinned
  readonly close: () => void
}

/**
 * A memo of the sources each finished stream is read from, keyed by the variant and the sources' URLs — what the
 * host returned, never the name it was called with — so two streams one name resolves to by request never share
 * bytes. A file that changed under its entry drops it, so the next request probes and indexes it again.
 *
 * The least recently used entry goes past `capacity`. Freeing the last ref disposes a source, and a request still reading it fails with `InputDisposedError`, a 502; so
 * whoever reads holds a ref per source until it is done (`Pinned`), and eviction frees only the entry's.
 *
 * @internal
 */
export const sourcesOver = (fetch: Fetch, capacity: number, cacheBytes: number, playlistBytes: number, clock: Clock): Sources => {
  const freed = (entry: Held) => entry.free.forEach((release) => release())
  const held = new Bounded<string, Held>({ capacity, evicted: (_, entry) => freed(entry) })
  let built = 0

  const builtFrom = (key: string, name: string, source: FinishedSource): Held => {
    const entry = `${key}#${built++}`
    if ("upstream" in source) return { found: { key: entry, name, files: [], upstream: feedOf(name, source.upstream, source.readsFrom, playlistBytes, fetch, clock) }, free: [] }
    const files = source.files.map((url) => ({ ...fileOver(fetch, url, cacheBytes), held: heldInput() }))
    const free = files.flatMap(({ held, source }) => {
      const ref = source.ref()
      return [() => releasedInput(held), () => ref.free()]
    })
    return { found: { key: entry, name, files, upstream: undefined }, free }
  }

  const heldOf = (name: string, variant: string, source: FinishedSource) => {
    const at = "upstream" in source ? `${variant} upstream ${source.upstream} ${source.readsFrom.join(" ")}` : `${variant} files ${source.files.join(" ")}`
    const hit = held.get(at)
    if (hit !== undefined && !hit.found.files.some((file) => file.changed())) return hit
    if (hit !== undefined) freed(hit)
    const fresh = builtFrom(at, name, source)
    held.set(at, fresh)
    return fresh
  }

  return {
    sourcesOf: (name, variant, source) => pinned(heldOf(name, variant, source).found),
    close: () => {
      held.forEach(freed)
      held.clear()
    }
  }
}

/** @internal */
export interface Streams {
  streamOf(requested: StreamRequest): Gen<Stream, OriginFailure>
  /** Where a finished stream's bytes are, readable until the pin is disposed whatever the memo evicts. */
  sourcesOf(name: string, variant: string, stream: Stream): Gen<Pinned, UnknownStream>
  readonly close: () => void
}

/** @internal */
export const streamsOver = (rule: StreamRule, fetch: Fetch, capacity: number, cacheBytes: number, playlistBytes: number, clock: Clock): Streams => {
  const sources = sourcesOver(fetch, capacity, cacheBytes, playlistBytes, clock)
  return {
    *streamOf(requested) {
      const { name, variant } = requested
      const stream = yield* hostCall(() => rule(requested), (message) => new SourceUnreadable({ error: `stream ${name}: ${message}` }))
      if (stream !== undefined) return stream
      return yield* new UnknownStream({ error: variant === "" ? `No stream ${name}.` : `No stream ${name} under variant ${variant}.` })
    },
    *sourcesOf(name, variant, stream) {
      const { source } = stream
      if ("live" in source) return yield* new UnknownStream({ error: `${name} is a live source, which has no files.` })
      return sources.sourcesOf(name, variant, source)
    },
    close: sources.close
  }
}

/** @internal */
export interface Indexed {
  readonly index: SegmentIndex
  /** An upstream's own subtitle tracks, read whole. */
  readonly subtitles: ReadonlyArray<Subtitles>
  readonly accessibility: Accessibility
  readonly identity: string
  readonly fileAt: ReadonlyMap<string, number>
}

type IndexFailure = SourceUnreadable | SourceMissing | SourceMalformed | SourceUnsupported

/**
 * Each memo entry's index, held for good once read; a failure is never kept.
 *
 * @internal
 */
export const indexesOf = (capacity: number): Memo<Indexed, IndexFailure> => memo({ capacity })

/**
 * A finished stream's index; an upstream still growing is refused, never held as one. A written segment depends on `progressiveSegmentSeconds` and the captions, so its stream's
 * `identity` carries both (`<identity>@<ms>ms@cc<digest>`) and no cut is served for another.
 *
 * @internal
 */
export const indexForOf = (progressiveSegmentSeconds: number, indexes: Memo<Indexed, IndexFailure>, hashing: Hashing) => {
  const cut = `@${progressiveSegmentSeconds * 1000}ms`
  function* built(found: FoundStream, captions: Stream["captions"], captioned: string): Gen<Indexed, IndexFailure> {
    if (found.upstream !== undefined) {
      const { accessibility, ended, identity, index, subtitles } = yield* found.upstream.read()
      if (!ended) return yield* new SourceUnsupported({ error: `${found.name} is still growing, and is indexed only once it has ended.` })
      return { index, identity, fileAt: new Map<string, number>(), subtitles: yield* subtitles(), accessibility }
    }
    const placed = yield* placedOf(found)
    const writing = captions === undefined ? PLAIN_WRITING : { captions, partSeconds: null }
    const index = yield* indexOf({ name: found.name, renditions: placed.renditions }, progressiveSegmentSeconds, writing)
    const written = index.renditions.some(({ segments }) => segments.some(({ location }) => location._tag === "Written"))
    const fileAt = new Map(placed.renditions.map(({ file, id }) => [id, file]))
    return { index, identity: written ? `${placed.identity}${cut}${captioned}` : placed.identity, fileAt, subtitles: [], accessibility: NO_ACCESSIBILITY }
  }
  return function*(found: FoundStream, captions: Stream["captions"]): Gen<Indexed, IndexFailure> {
    const captioned = captions === undefined ? "" : `@cc${yield* hashed(hashing.hex(JSON.stringify(captions)))}`
    return yield* indexes.get(`${found.key}${captioned}`, () => built(found, captions, captioned))
  }
}
