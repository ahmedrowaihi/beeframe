import { decodedUri } from "beeframe/base/Uri"
import { cmcdFromRequest } from "beeframe/cmcd"
import { IMMUTABLE, NO_STORE } from "beeframe/http/Cache"
import { notModified } from "beeframe/http/Conditional"
import { rangedFor } from "beeframe/http/Range"
import { beyondReach, directiveOf, HOLD_POLL, holdReload, notADirective, notInTime, queryOf } from "beeframe/http/Reload"
import { attempt, type Clock, type Gen, isClosing, NEVER, run } from "beeframe/gen/Gen"
import { liveAt, liveBytes, type LiveInstant, partsOf, withBoxesBeforeMoof, withInbandEvents } from "beeframe/studio/livesim/Live"
import { AD_PATH, SNAP_SECONDS } from "beeframe/breaks/Domain"
import { assetListOf, INTERSTITIAL_PATH } from "beeframe/breaks/HlsStitch"
import { fileOf } from "beeframe/breaks/Url"
import { inDecodeOrder } from "beeframe/studio/manifest/Media"
import { cueFlawsOf, flawedSectionsOf } from "beeframe/studio/manifest/Scte35"
import { initMismatch } from "beeframe/studio/manifest/InitMismatch"
import { type Bundle, BUNDLE_NAMING, bundleFileOf, Manifests, reloadState, segmentsOf, textOf } from "beeframe/studio/livesim/Bundle"
import { type Media as UpstreamMedia, nodeSend, remoteOf } from "beeframe/studio/proxy/Remote"
import { type Upstream, upstreamOf } from "beeframe/studio/proxy/Upstream"
import { SCTE35_SCHEMES } from "beeframe/scte35"
import { emsgOf, type InbandEvent } from "beeframe/scte35/Emsg"
import type { Fault, GeneratedSource, Live, ProxySource, ScenarioSpec, Source, Stitch, StreamSpec } from "beeframe/spec/media/Spec"
import { formatOfFile, MASTERS, playedOf } from "beeframe/spec/scenarios/Domain"
import { isUpstreamFailure, statusOf, type UpstreamFailure, UpstreamUnreachable } from "beeframe/spec/proxy/Errors"
import { type EncodeError, Overloaded, type PackageError, type UnsupportedStream } from "beeframe/spec/media/Errors"
import type { SegmentPart } from "mediabunny"
import { readSegmentHead } from "mediabunny"
import type { CoreOptions } from "../platform/Options.ts"
import { type Builds, mediaBuildsOf, testBuildsOf } from "../media/Builds.ts"
import { type Marker } from "beeframe/studio/manifest/StitchClock"
import { type DashBreak } from "beeframe/studio/manifest/MpdStitch"
import { generatedUrl, orWarned, type Playlists, playlistsOf } from "../playlists/Playlists.ts"
import { type Scenarios, scenariosOf } from "../scenarios/Scenarios.ts"
import { type Sessions, sessionsOf } from "../sessions/Sessions.ts"
import {
  contentTypeOf,
  playlistTypeOf,
  emsgTagOf,
  opaqueTagOf,
  type Plan,
  planOf,
  releasesOf,
  rewritten,
  type Segments,
  servedEtagOf,
  truncated,
  unknownSegment
} from "./Domain.ts"
import { playlistsIn } from "beeframe/breaks/Hls"

interface PlaybackRequest {
  readonly runId: string
  /** What follows `/play/<runId>/` as sent, percent-encoded, with its query. */
  readonly path: string
  readonly method: string
  /** Lower-case names. */
  readonly headers: Readonly<Record<string, string>>
}

/**
 * `null` is no body at all, which a 304 carries and a zero-length 200 does not. A cut stream is recorded
 * as cut and then errors, and states its own Content-Length, or none.
 */
interface PlaybackResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array | ReadableStream<Uint8Array> | null
}

const withLength = (headers: PlaybackResponse["headers"], length: number | null) =>
  length === null ? headers : { ...headers, "content-length": String(length) }

type Query = { readonly [key: string]: string | ReadonlyArray<string> | undefined }

/** Per stitch, its clip streams. */
type Clips = ReadonlyArray<ReadonlyArray<StreamSpec>>

interface Served {
  readonly response: PlaybackResponse
  readonly faults: ReadonlyArray<Fault>
  readonly segment?: Plan["segment"]
  readonly bytes: number | null
  readonly upstreamMs?: number | null
  readonly upstreamStatus?: number | null
  readonly targetDuration?: number | null
  readonly stitch?: Marker | null
  readonly ended?: boolean
}

interface Media {
  readonly source: string
  readonly bytes: Uint8Array
  /** The opaque-tag, quoted and served `W/` when `weak`. */
  readonly etag: string
  readonly weak: boolean
  readonly cacheControl: string
  /** The parts of a segment still in production; each is released once it is whole. */
  readonly producing: ReadonlyArray<SegmentPart> | null
  readonly startsAt: number
}

const encoder = new TextEncoder()

const empty = (status: number, headers: Readonly<Record<string, string>>): PlaybackResponse => ({ status, headers, body: null })

const text = (status: number, body: string, contentType: string): PlaybackResponse => ({
  status,
  headers: { "cache-control": NO_STORE, "content-type": contentType },
  body: encoder.encode(body)
})

const refuse = (status: number, body: Readonly<Record<string, string | ReadonlyArray<string>>>, headers = {}): Served => ({
  response: {
    status,
    headers: { "cache-control": NO_STORE, ...headers, "content-type": "application/json" },
    body: encoder.encode(JSON.stringify(body))
  },
  faults: [],
  bytes: null
})

const upstreamRefused = (error: UpstreamFailure): Served => ({
  ...refuse(statusOf(error), error._tag === "UnsupportedUpstream" ? { error: error.error, reasons: error.reasons } : { error: error.error }),
  upstreamStatus: error._tag === "UpstreamInvalid" ? error.upstreamStatus : null
})

const injected = (status: number, plan: Plan, file: string): Served => ({
  ...refuse(status, { error: `Injected fault: ${status} on ${file}.` }),
  faults: plan.faults,
  segment: plan.segment
})

function* delayedPlanOf(clock: Clock, ...args: Parameters<typeof planOf>): Gen<Plan> {
  const plan = planOf(...args)
  if (plan.delayMs > 0) yield* clock.sleep(plan.delayMs)
  return plan
}

const decodedFileOf = (path: string) => decodedUri(fileOf(path)) ?? fileOf(path)

/** Each part of a segment in production, sent once it is whole on `clock`; cancelling the body stops the wait. */
const producedBody = (media: Media & { readonly producing: ReadonlyArray<SegmentPart> }, start: number, end: number, clock: Clock) => {
  const releases = releasesOf(media.startsAt, media.producing, { start, end })[Symbol.iterator]()
  const stopped = new AbortController()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const release = releases.next()
      if (release.done === true) return controller.close()
      const waitMs = Math.ceil((release.value.at - clock.now() / 1000) * 1000)
      if (waitMs > 0) await run(clock.sleep(waitMs), stopped.signal)
      controller.enqueue(media.bytes.subarray(release.value.start, release.value.end + 1))
    },
    cancel: () => stopped.abort()
  })
}

const once = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    }
  })

/**
 * A faulted response is never cached: a retry served from a client's own cache is one we never record. Decode order is
 * applied before the length is taken and any range cut; an offset is fixed-width, so the bytes do not move.
 */
const respond = (request: PlaybackRequest, file: string, media: Media, plan: Plan, clock: Clock): Served => {
  const { faults, segment } = plan
  if (plan.status !== null) return injected(plan.status, plan, file)
  const etag = servedEtagOf(`${media.weak ? "W/" : ""}"${media.etag}"`, faults)
  const headers = { "content-type": contentTypeOf(file), "accept-ranges": "bytes", etag, "cache-control": faults.length === 0 ? media.cacheControl : NO_STORE }
  if (notModified(request.headers["if-none-match"], etag)) {
    return { response: empty(304, headers), faults, segment, bytes: 0 }
  }
  const served = plan.decodeOrder ? inDecodeOrder(media.bytes) : media.bytes
  const total = plan.truncate ? Math.floor(served.length / 2) : served.length
  const ranged = rangedFor({ range: plan.ignoreRange ? undefined : request.headers.range, ifRange: request.headers["if-range"] }, total, headers)
  if (ranged.status === 416) return { response: empty(416, ranged.headers), faults, segment, bytes: 0 }
  const { end, start } = ranged.range ?? { start: 0, end: total - 1 }
  const { headers: sent, status } = ranged
  const length = end + 1 - start
  const stated = plan.omitLength ? null : length
  if (media.producing === null && !plan.omitLength) return { response: { status, headers: sent, body: served.subarray(start, end + 1) }, faults, segment, bytes: length }
  const body = media.producing === null ? once(served.subarray(start, end + 1)) : producedBody({ ...media, producing: media.producing }, start, end, clock)
  return { response: { status, headers: withLength(sent, stated), body }, faults, segment, bytes: length }
}

/** The first `count` bytes of `body`, which is cancelled after them; `onError` hears why it failed, if it does. */
const takeBytes = (body: ReadableStream<Uint8Array>, count: number | null, onError: (reason: string) => void) => {
  const reader = body.getReader()
  let sent = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) return controller.close()
        const chunk = count === null ? next.value : next.value.subarray(0, count - sent)
        sent += chunk.length
        controller.enqueue(chunk)
        if (count !== null && sent >= count) {
          controller.close()
          await reader.cancel()
        }
      } catch (cause) {
        onError(cause instanceof UpstreamUnreachable ? cause.error : String(cause))
        controller.error(cause)
      }
    },
    cancel: (reason) => reader.cancel(reason)
  })
}

interface Delivering {
  readonly media: UpstreamMedia
  readonly plan: Plan
  /** Marks the recorded request as cut when the body fails midway. */
  readonly cut: (reason: string) => void
}

/** Upstream's validators name its own bytes, not the rewritten ones served; a Range under If-Range is then answered whole (RFC 9110 13.1.5). */
const unconditionalOf = (headers: PlaybackRequest["headers"]) => {
  const { "if-modified-since": _, "if-none-match": __, "if-range": ___, ...unconditional } = headers
  return unconditional
}

/** Applies truncate and omit-length to an upstream response; status, delay and ignore-range were applied before fetching. */
function* delivered({ cut, media, plan }: Delivering) {
  const upstream = { faults: plan.faults, segment: plan.segment, upstreamMs: media.upstreamMs, upstreamStatus: media.status }
  const bodiless = (response: PlaybackResponse) => {
    media.discard()
    return { response, bytes: 0, ...upstream }
  }
  if (media.status === 304) return bodiless(empty(304, media.headers))
  const cutting = plan.truncate && (media.status === 200 || media.status === 206)
  const buffered = cutting && media.length === null ? yield* media.whole() : null
  const whole = buffered === null ? { body: media.body, length: media.length } : { body: once(buffered), length: buffered.length }
  const halved = cutting && whole.length !== null ? truncated(media.status, whole.length, media.headers["content-range"]) : null
  if (halved !== null && "unsatisfiable" in halved) {
    return bodiless(empty(416, { ...media.headers, "content-range": halved.unsatisfiable, "cache-control": NO_STORE }))
  }
  const { "content-range": _, etag, ...uncut } = media.headers
  const retagged = etag === undefined ? uncut : { ...uncut, etag: servedEtagOf(etag, plan.faults) }
  const cutHeaders = halved?.contentRange === undefined ? retagged : { ...retagged, "content-range": halved.contentRange }
  const headers = halved === null ? media.headers : cutHeaders
  const length = halved === null ? whole.length : halved.length
  const response: PlaybackResponse = { status: media.status, headers: withLength(headers, plan.omitLength ? null : length), body: takeBytes(whole.body, halved?.length ?? null, cut) }
  return { response, bytes: length, ...upstream }
}

/** Holds a playlist request until its delivery directive can be met, then the instant to respond from; ignored once the stream ended (RFC 8216bis 6.2.5.2). */
function* blockingReload(clock: Clock, bundle: Bundle, file: string, rendition: string, query: Query, read: () => Gen<LiveInstant>): Gen<LiveInstant | Served> {
  const directive = directiveOf(query)
  if (directive === null) return yield* read()
  const named = `_HLS_msn=${JSON.stringify(query._HLS_msn ?? null)}&_HLS_part=${JSON.stringify(query._HLS_part ?? null)}`
  if (directive === "invalid") {
    const instant = yield* read()
    return instant.ended || !instant.manifests.has(file) ? instant : refuse(400, { error: notADirective(named) })
  }
  const partCount = partsOf(bundle, rendition, directive.msn).length
  const held = yield* holdReload(read, (polled) => {
    const playlist = polled.manifests.get(file)
    return polled.ended || playlist === undefined ? undefined : { state: reloadState(playlist, directive, partCount), targetSeconds: bundle.cadence.segmentSeconds }
  }, HOLD_POLL, clock)
  if (held.verdict === "beyond-reach") return refuse(400, { error: beyondReach(named) })
  if (held.verdict === "not-in-time") return refuse(503, { error: notInTime(named) })
  return held.window
}

function* liveMedia(clock: Clock, bundle: Bundle, file: string, live: Live, query: Query, endsAt: number | null): Gen<Media | Served | null> {
  const named = bundleFileOf(file)
  const rendition = named?.kind === "playlist" ? named.rendition : undefined
  function* read(): Gen<LiveInstant> {
    return liveAt(bundle, clock.now() / 1000, { ...live, endsAt })
  }
  const instant = live.lowLatency && rendition !== undefined ? yield* blockingReload(clock, bundle, file, rendition, query, read) : yield* read()
  if ("response" in instant) return instant
  const manifest = instant.manifests.get(file)
  if (manifest !== undefined) {
    return { response: text(200, manifest, contentTypeOf(file)), faults: [], bytes: manifest.length, ended: instant.ended }
  }
  if (named?.kind !== "segment") return null
  const segment = instant.segments.get(file)
  if (segment === undefined) return refuse(404, { error: `Segment '${file}' is not in the live window now.` })
  const parts = instant.parts.get(file)
  return {
    source: segment.file,
    bytes: liveBytes(bundle, file, segment),
    etag: `${bundle.files.get(segment.file)!.etag}-${Math.round(segment.startsAt * 1000)}`,
    weak: false,
    cacheControl: parts === undefined ? IMMUTABLE : NO_STORE,
    producing: parts ?? null,
    startsAt: segment.startsAt
  }
}

/** SCTE 214-1 7.7.3: each DASH break's OUT section, carried in the segments that start in its lead: one of them is whole 4 s before the break. */
const inbandEventsAt = (
  breaks: ReadonlyArray<DashBreak>,
  stitches: ReadonlyArray<Stitch>,
  faults: ReadonlyArray<Fault>,
  startsAt: number,
  leadSeconds: number
) =>
  breaks.flatMap((each) => {
    const stitch = stitches[each.stitch]
    const lead = each.segment * (1 + Math.ceil(leadSeconds / each.segment))
    if (stitch?.signal !== "scte35" || each.pts === null || startsAt < each.out - lead - SNAP_SECONDS || startsAt >= each.out - SNAP_SECONDS) return []
    const id = each.k * stitches.length + each.stitch
    const message = flawedSectionsOf(stitch, cueFlawsOf(faults), { id, start: each.pts, planned: stitch.duration, back: null }).out
    const event: InbandEvent = { scheme: SCTE35_SCHEMES.inband, id, presentation: each.pts, duration: stitch.duration, message }
    return [event]
  })

const fileMedia = (source: string, { bytes, etag }: { readonly bytes: Uint8Array; readonly etag: string }): Media => ({
  source,
  bytes,
  etag,
  weak: false,
  cacheControl: formatOfFile(source) === null ? IMMUTABLE : NO_STORE,
  producing: null,
  startsAt: 0
})

const bundleMedia = (bundle: Bundle, file: string): Media | null => {
  const own = bundle.files.get(file)
  return own === undefined ? null : fileMedia(file, own)
}

/** A video playlist of the bundle with `init-mismatch` applied: its init from `segment` on is the next video rendition's. */
const initMismatchedPlaylist = (bundle: Bundle, file: string, segment: number): string | null => {
  const videos = playlistsIn(textOf(bundle, Manifests.hls), "video")
  const at = videos.indexOf(file)
  if (at === -1) return null
  const next = bundleFileOf(videos[(at + 1) % videos.length]!)
  return next === undefined ? null : initMismatch(textOf(bundle, file), segment, BUNDLE_NAMING.init(next.rendition, undefined))
}

interface Services {
  /** The deployment's limits, so a helper takes one as an argument rather than closing over a literal. */
  readonly config: CoreOptions
  readonly scenarios: Scenarios
  readonly sessions: Sessions
  readonly builds: Builds
  readonly upstream: Upstream
  readonly playlists: Playlists
}

interface Proxying<S extends Source = Source> {
  readonly runId: string
  readonly source: S
  readonly spec: ScenarioSpec
  readonly clips: Clips
  /** What follows `/play/<runId>/`, with its query. */
  readonly path: string
  readonly request: PlaybackRequest
  readonly cut: (reason: string) => void
  /** Epoch seconds a generated live stream ends at; `null` otherwise. */
  readonly endsAt: number | null
}

/**
 * With `numbered`, faults count segments as the run's stitched playlists numbered them, by the name served. Live
 * segments carry the SCTE-35 sections of the run's DASH `breaks`.
 */
function* generated({ builds, config }: Services, { breaks, endsAt, faults, file, numbered, query, request, stitches, stream }: {
  readonly stream: GeneratedSource
  readonly faults: ReadonlyArray<Fault>
  readonly stitches: ReadonlyArray<Stitch>
  readonly breaks: ReadonlyArray<DashBreak>
  readonly file: string
  readonly request: PlaybackRequest
  readonly query: Query
  readonly endsAt: number | null
  readonly numbered: Segments | null
}) {
  const { clock } = config
  const bundle = yield* builds.build(stream)
  const segments = { video: segmentsOf(bundle, "video"), audio: segmentsOf(bundle, "audio") }
  const missing = numbered === null ? unknownSegment(faults, segments) : null
  if (missing !== null) return refuse(422, { error: missing })

  const live = stream.live === null ? null : yield* liveMedia(clock, bundle, file, stream.live, query, endsAt)
  if (live !== null && "response" in live) return live
  const events = live === null ? [] : inbandEventsAt(breaks, stitches, faults, live.startsAt, config.inbandLeadSeconds)
  const mediaOf = () => {
    if (live === null) return bundleMedia(bundle, file)
    if (events.length === 0) return live
    return {
      ...live,
      bytes: withInbandEvents(bundle, file, live.bytes, events),
      etag: `${live.etag}${emsgTagOf(events)}`
    }
  }
  const media = mediaOf()
  if (media === null) return refuse(404, { error: `No file '${file}' in this stream.` })

  const plan = numbered === null
    ? yield* delayedPlanOf(clock, faults, media.source, segments, request.headers.range)
    : yield* delayedPlanOf(clock, faults, file, numbered, request.headers.range)
  const mismatch = faults.find((fault) => fault.kind === "init-mismatch")
  const mismatched = mismatch === undefined ? null : initMismatchedPlaylist(bundle, file, mismatch.segment)
  if (mismatch === undefined || mismatched === null) return respond(request, file, media, plan, clock)
  return respond(request, file, { ...media, bytes: encoder.encode(mismatched) }, { ...plan, faults: [...plan.faults, mismatch] }, clock)
}

const INTERSTITIAL = new RegExp(`^${INTERSTITIAL_PATH}(\\d+)/([^/?]+)`)

/**
 * The player's own fetch of an interstitial's asset: the stitch's bundle, cut to the break. Planned from the request's
 * path, so segment-numbered faults hit nothing here and `interstitial-asset` hits every file; a faulted list still responds 200.
 */
function* interstitialServed({ config: { clock }, playlists }: Services, { clips, path, request, runId, spec }: Proxying) {
  const [, stitch, file] = INTERSTITIAL.exec(path) ?? []
  if (file === undefined) return refuse(404, { error: `'${fileOf(path)}' is not a file of an interstitial asset.` })
  const plan = yield* delayedPlanOf(clock, spec.faults, fileOf(path), { video: [], audio: [] }, request.headers.range)
  if (plan.status !== null) return injected(plan.status, plan, file)
  const listed = plan.faults.find(({ kind }) => kind === "interstitial-list-malformed" || kind === "interstitial-list-empty")
  if (listed !== undefined) {
    const body = listed.kind === "interstitial-list-empty" ? assetListOf([], "number") : "<ASSETS/>"
    return respond(request, file, { ...fileMedia(file, { bytes: encoder.encode(body), etag: listed.kind }), cacheControl: NO_STORE }, plan, clock)
  }
  const found = yield* playlists.interstitial(runId, Number(stitch), file, clips, spec.stitches)
  if (found === null) return refuse(404, { error: `No file '${file}' in the interstitial asset of stitch ${stitch}.` })
  return respond(request, file, fileMedia(file, found), plan, clock)
}

/** A slot keeps the sequence number of the upstream segment it replaces, so faults count it as that segment. */
function* adServed({ config: { clock }, playlists }: Services, { clips, path, request, runId, source, spec }: Proxying) {
  const ad = yield* playlists.ad(runId, source, path, spec.stitches, clips)
  if (ad === null) return refuse(404, { error: `No ad file '${fileOf(path)}' is listed for this run; reload the playlist.` })
  if (ad.body === null) return refuse(404, { error: `No ad file '${fileOf(path)}' is in this clip.` })
  const plan = yield* delayedPlanOf(clock, spec.faults, ad.path, yield* playlists.noteSegment(runId, ad.path), request.headers.range)
  return { ...respond(request, fileOf(path), fileMedia(ad.path, ad.body), plan, clock), stitch: ad.marker }
}

function* playlistServed(services: Services, proxying: Proxying, url: URL) {
  const { clips, endsAt, path, runId, source, spec } = proxying
  const file = fileOf(path)
  const formatOf = () => {
    if (source.kind === "generated") return null
    return file === MASTERS.hls || file === MASTERS.dash ? formatOfFile(file) : null
  }
  const served = yield* services.playlists.playlist({ runId, source, faults: spec.faults, stitches: spec.stitches, clips, url, format: formatOf(), endsAt })
  yield* orWarned(services.sessions.recordBreaks(runId, served.breaks), "Recording a break plan failed; the response is unaffected")
  const { ended, faults, stitch, status, targetDuration, upstreamMs } = served
  const response = text(status, served.text, playlistTypeOf(served.format))
  const proxy = source.kind === "proxy"
  return { response, faults, bytes: served.text.length, upstreamMs: proxy ? upstreamMs : null, upstreamStatus: proxy ? status : null, targetDuration, stitch, ended }
}

/**
 * A proxied segment whose bytes are rewritten: read whole, at most `wholeBytes`, then served as a file of ours, so Range,
 * conditionals, decode order, truncate and omit-length apply to the rewritten bytes. A DASH video segment in a SCTE-35
 * lead carries `events` as emsg boxes before its first `moof`, in its track's timescale from the init the upstream MPD
 * names (SCTE 214-1 7.7.3).
 */
function* wholeServed({ config: { clock }, playlists, upstream }: Services, { cut, request, source }: Proxying<ProxySource>, { events, file, plan, url }: {
  readonly events: ReadonlyArray<InbandEvent>
  readonly file: string
  readonly plan: Plan
  readonly url: URL
}) {
  const media = yield* upstream.media(source, url, "GET", {}, true)
  if (media.status !== 200) return yield* delivered({ media, plan, cut })
  const bytes = yield* media.whole()
  const track = events.length === 0 ? undefined : readSegmentHead(bytes)?.trackId ?? undefined
  const timescales = track === undefined
    ? null
    : yield* orWarned(playlists.timescales(source, url), "Reading a segment's init timescales failed; its SCTE-35 emsg boxes are not inserted")
  const timescale = track === undefined ? undefined : timescales?.get(track)
  const upstreamTag = media.headers.etag ?? String(bytes.length)
  const served: Media = {
    source: file,
    bytes: timescale === undefined ? bytes : withBoxesBeforeMoof(bytes, events.map((event) => emsgOf(event, timescale))),
    etag: `${opaqueTagOf(upstreamTag)}${timescale === undefined ? "" : emsgTagOf(events)}`,
    weak: upstreamTag.startsWith("W/"),
    cacheControl: media.headers["cache-control"] ?? NO_STORE,
    producing: null,
    startsAt: 0
  }
  return { ...respond(request, file, served, plan, clock), upstreamMs: media.upstreamMs, upstreamStatus: media.status }
}

function* inbandFor({ config, playlists }: Services, { runId, spec }: Proxying, path: string) {
  if (!spec.stitches.some(({ signal }) => signal === "scte35")) return []
  const at = yield* playlists.segmentTime(runId, path)
  if (at === null || at.track !== "video") return []
  return inbandEventsAt(yield* playlists.dashBreaks(runId), spec.stitches, spec.faults, at.start, config.inbandLeadSeconds)
}

/** Faults count a run's segments from its first playlist load; the file is the local path, whatever upstream names it. */
function* proxied(services: Services, proxying: Proxying<ProxySource>) {
  const { cut, path, request, runId, source, spec } = proxying
  const { config: { clock }, playlists, upstream } = services
  const file = fileOf(path)
  if (spec.stitches.length > 0 && path.startsWith(AD_PATH)) return yield* adServed(services, proxying)
  if (spec.stitches.length > 0 && path.startsWith(INTERSTITIAL_PATH)) return yield* interstitialServed(services, proxying)
  const located = yield* playlists.locate(runId, source, path)
  if (located === null) return refuse(404, { error: `No upstream file '${file}' is listed for this run; reload the playlist.` })
  if (located.playlist) return yield* playlistServed(services, proxying, located.url)
  const plan = yield* delayedPlanOf(clock, spec.faults, located.path, yield* playlists.noteSegment(runId, located.path), request.headers.range)
  if (plan.status !== null) return injected(plan.status, plan, file)
  const events = yield* inbandFor(services, proxying, located.path)
  if (events.length > 0 || plan.decodeOrder) return yield* wholeServed(services, proxying, { events, file, plan, url: located.url })
  const media = rewritten(plan.faults)
    ? yield* upstream.media(source, located.url, request.method, unconditionalOf(request.headers), plan.ignoreRange || request.headers["if-range"] !== undefined)
    : yield* upstream.media(source, located.url, request.method, request.headers, plan.ignoreRange)
  return yield* delivered({ media, plan, cut })
}

/**
 * A generated stream with stitches: its manifests are the run's stitched copies, read through Playlists as a proxied upstream's
 * are; ad files come from the clip and every other file from the bundle. A format the stitches do not fit responds 422 with why.
 */
function* stitchedGenerated(services: Services, proxying: Proxying<GeneratedSource>, { format, query, refused }: {
  readonly format: "hls" | "dash" | null
  readonly refused: readonly [string, ...Array<string>] | null
  readonly query: Query
}) {
  const { endsAt, path, request, runId, source, spec } = proxying
  const { playlists } = services
  const file = fileOf(path)
  if (path.startsWith(AD_PATH)) return yield* adServed(services, proxying)
  if (path.startsWith(INTERSTITIAL_PATH)) return yield* interstitialServed(services, proxying)
  const requested = formatOfFile(file)
  if (requested === null) {
    const breaks = spec.stitches.some(({ signal }) => signal === "scte35") ? yield* playlists.dashBreaks(runId) : []
    const numbered = yield* playlists.noteSegment(runId, file)
    return yield* generated(services, { stream: source, faults: spec.faults, stitches: spec.stitches, breaks, file, request, query, endsAt, numbered })
  }
  if (format !== null && format !== requested && refused !== null) {
    return refuse(422, { error: `This run's stitches play only in ${format.toUpperCase()}; play run.playback.${format}.`, reasons: refused })
  }
  return yield* playlistServed(services, proxying, generatedUrl(file))
}

/** The recorded request's id; `null` when recording failed, which never changes the response. */
function* recordServed({ config: { clock }, playlists, sessions }: Services, { at, file, query, request, served, spec }: {
  readonly at: number
  readonly file: string
  readonly request: PlaybackRequest
  readonly query: Query
  readonly served: Served
  readonly spec: ScenarioSpec
}) {
  const { path, runId } = request
  const handledMs = clock.now() - at
  const stitch = served.stitch ?? (spec.stitches.length > 0 && path.startsWith(AD_PATH) ? yield* playlists.marker(runId, path) : null)
  return yield* orWarned((function*() {
    return yield* sessions.recordRequest(runId, {
      at,
      handledMs,
      method: request.method,
      file,
      status: served.response.status,
      bytes: served.bytes,
      range: request.headers.range ?? null,
      faults: served.faults,
      segment: served.segment ?? {},
      cmcd: cmcdFromRequest(path, request.headers),
      upstreamMs: served.upstreamMs ?? null,
      upstreamStatus: served.upstreamStatus ?? null,
      targetDuration: served.targetDuration ?? null,
      blocking: query._HLS_msn !== undefined,
      ended: served.ended ?? false,
      cut: null,
      stitch
    })
  })(), "Recording a served request failed; the response is unaffected")
}

const playbackRequestOf = (request: Request): PlaybackRequest | null => {
  const url = new URL(request.url)
  const played = playedOf(url.pathname)
  if (played === null) return null
  return { runId: played.runId, path: `${played.file}${url.search}`, method: request.method, headers: Object.fromEntries(request.headers) }
}

/** A web Response states no Content-Length of its own, and a transport would otherwise send the body chunked. */
const webOf = ({ body, headers, status }: PlaybackResponse) => {
  if (body instanceof Uint8Array) return new Response(body, { status, headers: withLength(headers, body.length) })
  return new Response(body, { status, headers })
}

const servedOf = (services: Services, { cut, endsAt, path, query, request, runId, scenario }: Omit<Proxying, "source" | "spec" | "clips"> & {
  readonly query: Query
  readonly scenario: { readonly clips: ReadonlyArray<{ readonly streams: ReadonlyArray<StreamSpec> }>; readonly format: "hls" | "dash" | null; readonly refused: readonly [string, ...Array<string>] | null; readonly spec: ScenarioSpec }
}) => {
  const { clips, format, refused, spec } = scenario
  const { faults, stream } = spec
  const streams = clips.map((clip) => clip.streams)
  if (stream.kind === "proxy") return proxied(services, { runId, source: stream, spec, clips: streams, path, request, cut, endsAt })
  return spec.stitches.length > 0
    ? stitchedGenerated(services, { runId, source: stream, spec, clips: streams, path, request, cut, endsAt }, { format, query, refused })
    : generated(services, { stream, faults, stitches: [], breaks: [], file: decodedFileOf(path), request, query, endsAt, numbered: null })
}

const refusedFor = (error: UnsupportedStream | EncodeError | PackageError | Overloaded | UpstreamFailure): Served => {
  if (isUpstreamFailure(error)) return upstreamRefused(error)
  switch (error._tag) {
    case "UnsupportedStream":
      return refuse(422, { error: "This stream cannot be built.", reasons: error.reasons })
    case "Overloaded":
      return refuse(Overloaded.status, { error: error.error }, Overloaded.headers)
    case "EncodeError":
      return refuse(500, { error: `Encoding failed: ${error.reason}` })
    case "PackageError":
      return refuse(500, { error: "Packaging failed.", reason: error.reason })
  }
}

function* refusalOf(body: Gen<Served, UnsupportedStream | EncodeError | PackageError | Overloaded | UpstreamFailure>): Gen<Served> {
  try {
    const served = yield* attempt(body)
    return served.ok ? served.value : refusedFor(served.error)
  } catch (defect) {
    if (isClosing(defect)) throw defect
    console.error("Serving a playback request failed", defect)
    return refuse(500, { error: "Internal error." })
  }
}

function* handle(services: Services, request: PlaybackRequest): Gen<PlaybackResponse> {
  const { path, runId } = request
  const found = yield* attempt(services.scenarios.getRun(runId))
  if (!found.ok) return refuse(404, { error: `No run '${runId}'.` }).response

  const at = services.config.clock.now()
  const { run: created, scenario } = found.value
  const { stream } = scenario.spec
  const query = queryOf(path)
  let recorded: number | null = null
  const cut = (reason: string) => {
    if (recorded === null) return
    void run(orWarned(services.sessions.recordCut(runId, recorded, reason), "Marking a cut response failed"), NEVER)
  }
  const endsAt = stream.kind === "generated" && stream.live?.duration != null ? created.createdAt / 1000 + stream.live.duration : null
  const served = yield* refusalOf(servedOf(services, { runId, path, request, cut, endsAt, query, scenario }))
  recorded = yield* recordServed(services, { at, file: decodedFileOf(path), request, query, served, spec: scenario.spec })
  return served.response
}

/** A run's stream, any transport: faults, Range, live timing and proxying applied, and every request recorded against the run. */
export interface Playback {
  /**
   * Responds to `/play/<runId>/<path>`; a refusal is a response and a cut body errors its stream. A request whose
   * `signal` aborts is let go of, recorded as nothing, and answered with a `no-store` 503 that nobody reads.
   */
  fetch(request: Request): Promise<Response>
}

export const playbackOf = (services: Services): Playback => ({
  fetch: async (request) => {
    const parsed = playbackRequestOf(request)
    if (parsed === null) return webOf(refuse(404, { error: "Not a playback path." }).response)
    const handled = await run(handle(services, parsed), request.signal).catch((cause: unknown) => {
      if (request.signal.aborted) return null
      throw cause
    })
    if (handled === null) return new Response(null, { status: 503, headers: { "cache-control": NO_STORE } })
    return webOf(handled.ok ? handled.value : handled.error)
  }
})

/** Every core service over one set of options, as a transport serves them; `close` saves run state and stops the media workers. */
export interface Core extends Services {
  readonly playback: Playback
  close(): Promise<void>
}

/** Every core service over `builds`, `stop` run once `close` has saved run state: for a host or test that brings its own builds. */
export const coreWith = (config: CoreOptions, builds: Builds, stop: () => Promise<void>): Core => {
  const remote = remoteOf(config.proxy, config.clock, nodeSend(config.proxy))
  const upstream = upstreamOf(remote, config.proxy.classifyTimeoutMs, config.clock)
  const playlists = playlistsOf(config, remote, builds)
  const scenarios = scenariosOf(config, upstream, playlists)
  const sessions = sessionsOf(config)
  const services = { config, scenarios, sessions, builds, upstream, playlists }
  return {
    ...services,
    playback: playbackOf(services),
    close: async () => {
      await playlists.close()
      await stop()
    }
  }
}

/** Generated streams encoded and packaged on `media.mediaWorkers` threads. */
export const coreOf = (config: CoreOptions): Core => {
  const { builds, close } = mediaBuildsOf(config.media)
  return coreWith(config, builds, close)
}

/** Generated streams packaged from `long.mp4` on the calling thread, with no encode: for tests of everything above media. */
export const testCoreOf = (config: CoreOptions): Core => coreWith(config, testBuildsOf(config.media), async () => {})
