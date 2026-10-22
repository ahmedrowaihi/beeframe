import { decodedUri } from "beeframe/base/Uri"
import { isRecord, isText, type Json, parseJson } from "beeframe/base/Json"
import type { Result } from "beeframe/base/Result"
import { Bounded } from "beeframe/base/Bounded"
import { round3, sum } from "beeframe/base/Numbers"
import { base64Of, hexOf } from "beeframe/base/Bytes"
import { type Fetch, fetchedOf } from "beeframe/packager/Fetch"
import { attempt, type Clock, type ErrorOf, forEach, type Gen, memo, promised, run, SYSTEM_CLOCK, timeout, tryWait, type ValueOf, wait } from "beeframe/gen/Gen"
import { ALL_FORMATS, BufferSource, Input, type Target } from "mediabunny"
import { assetListOf } from "beeframe/breaks/HlsStitch"
import type { BreakPlan } from "beeframe/breaks/Plan"
import { encode, type Rendition, spanOf } from "beeframe/encoder/Encode"
import { type HardwareAcceleration, REPRODUCIBLE } from "beeframe/encoder/Coding"
import { type Beacon, type BreakRequest, BreaksUnavailable, NO_BREAKS, type PlannedBreak, type Viewer } from "beeframe/packager/Breaks"
import { idsOf, indexOf, type SegmentIndex } from "beeframe/packager/Engine"
import { MANIFESTS, SERVE_NAMING } from "beeframe/packager/Manifest"
import { PLAIN_WRITING } from "beeframe/packager/Progressive"
import { PLAYER_PARAM_PREFIX, SESSION_PARAM } from "beeframe/packager/serve/Request"
import { fileOver, SOURCE_CACHE_BYTES, type Stream, type StreamRule } from "beeframe/packager/Stream"
import { feedOf, PLAYLIST_BYTES } from "beeframe/packager/Upstream"
import { overlayAdIdOf, overlayJsonOf, type TrackedBreak, trackingOf } from "./Tracking.ts"
import {
  beaconsOf,
  errorUrlsOf,
  filledOf,
  NO_EXTRAS,
  type Pod,
  type VastAd,
  VAST_TIME_PRECISION,
  type InLine,
  type Overlay,
  overlayOf,
  podOf,
  type ResolvedAd,
  resolvedOf,
  signalingOf,
  sourceFileOf,
  streamingFileOf,
  isVpaid,
  adTagOf,
  availVariablesOf,
  type Vast,
  VAST_ERROR,
  vastOf,
  type Wrapper,
  WRAPPER_DEPTH
} from "./Vast.ts"
import { positionOf, vmapOf } from "./Vmap.ts"
import { type AdSchedule, type AdsRequest, type Avail, type AvailSchedule, type AvailSuppression, NO_SUPPRESSION, filledRequestOf, GET_ADS_REQUEST, type Bumpers, consumes, type Delivered, personalizedOf, PRE_ROLL_SEGMENTS, type Prefetch, unsuppressedOf, within } from "./Schedule.ts"
import { landingOf } from "beeframe/breaks/Domain"

/**
 * The dynamic ad variables a request fills a tag with: the session's and its viewer's, the avail's when it is one (a live
 * one's `avail.source_content_time_epoch_ms` too), and each player param as `player_params.<name>`.
 */
const variablesOf = (request: BreakRequest, viewer: Viewer, avail: { readonly at: number; readonly duration: number; readonly index: number } | null) => {
  const variables: Record<string, string | number> = Object.fromEntries(Object.entries(request.playerParams).map(([name, value]) => [`player_params.${name}`, value]))
  if (request.session !== null) Object.assign(variables, { "session.id": request.session, "session.uuid": request.session })
  const stated = { "session.client_ip": viewer.clientIp, "session.user_agent": viewer.userAgent, "session.referer": viewer.referer, "session.accept_language": viewer.acceptLanguage }
  for (const [name, value] of Object.entries(stated)) if (value !== null) variables[name] = value
  if (avail !== null) Object.assign(variables, availVariablesOf(avail, avail.index))
  if (avail !== null && request.live) variables["avail.source_content_time_epoch_ms"] = Math.round(avail.at * 1000)
  return variables
}

/** VAST 4.3 1.1.3: a server-side ad request names the device it is made for, as its beacons do; and as a proxy would, the viewer's own `User-Agent` and `X-Forwarded-For`. */
const viewedThrough = (fetch: Fetch, { clientIp, userAgent }: Viewer): Fetch => (request) => {
  const headers = new Headers(request.headers)
  if (userAgent !== null) for (const name of ["user-agent", "x-device-user-agent"]) headers.set(name, userAgent)
  if (clientIp !== null) for (const name of ["x-forwarded-for", "x-device-ip"]) headers.set(name, clientIp)
  return fetch(new Request(request, { headers }))
}

/** The ad decision request as `ads` states it: its method, headers and body, the body gzipped when it says so. */
const askedThrough = (fetch: Fetch, ads: AdsRequest): Fetch => async (request) => {
  const headers = new Headers(request.headers)
  for (const [name, value] of Object.entries(ads.headers)) headers.set(name, value)
  if (ads.method === "GET" || ads.body === null) return fetch(new Request(request, { method: ads.method, headers }))
  if (ads.compression === "none") return fetch(new Request(request, { method: "POST", headers, body: ads.body }))
  headers.set("content-encoding", "gzip")
  const body = new Uint8Array(await new Response(new Blob([ads.body]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer())
  return fetch(new Request(request, { method: "POST", headers, body }))
}

/** MediaTailor's `[avail.random]`, from 0 to 10,000,000,000: drawn once for an avail, so every request deciding it asks the same (FNV-1a of `seed`). */
const availRandomOf = (seed: string) => {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(seed)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return Number(hash % 10_000_000_001n)
}

/** A prefetch's retrieval is made for no viewer: MediaTailor fills none of its `session.*` variables. */
const UNSEEN: Viewer = { clientIp: null, userAgent: null, referer: null, acceptLanguage: null }

/** Where an inserted break lands on a finished stream: the first segment starting at or after its second, as the splice places it, else the stream's end. */
const landedOf = (at: number, { boundaries, duration }: BreakRequest) => {
  const landed = boundaries[landingOf(boundaries, at)]
  if (landed !== undefined) return landed
  return duration === null ? at : duration
}

/** Where a live session's pre-roll starts: on the segment `PRE_ROLL_SEGMENTS` behind its edge, else the first it lists. */
const preRollAtOf = ({ boundaries }: BreakRequest, edge: number) => boundaries.at(-PRE_ROLL_SEGMENTS) ?? boundaries[0] ?? edge

export interface VastBreaksOptions {
  /** Every VAST, VMAP, media file and error request goes through it. */
  readonly fetch: Fetch
  /** What a media playlist's ads are decided by; `null` plays none. */
  readonly scheduleOf: (request: BreakRequest) => AdSchedule | null
  /** Where this origin's streams are served, absolute and ending in `/`: a spliced ad's segments are served there. */
  readonly origin: string
  /**
   * The renditions the stream was encoded with, in the order its files are listed, so a conformed ad's `v0`, `a0`… are
   * the stream's own: the same codecs, rungs and encoder, and so the same timescale.
   */
  readonly ladder: ReadonlyArray<Rendition>
  /** The stream's segment length: the key-frame interval an ad is conformed at, and `serve`'s `progressiveSegmentSeconds`. */
  readonly segmentSeconds: number
  /** Where a conformed ad's file at `path` is written, and the URL `fetch` reads it back from. */
  readonly targetOf: (path: string) => Target
  readonly urlOf: (path: string) => string
  /** Wrappers followed before an InLine; `WRAPPER_DEPTH`. */
  readonly wrapperDepth: number
  /** Wrapper fetches one decision may make across all its chains; `WRAPPERS_FOLLOWED`. */
  readonly wrappersFollowed: number
  /** A VMAP's breaks whose ad tags are asked at once, as MediaTailor's `AdsPersonalizationConcurrency`; `VMAP_BREAKS_AT_ONCE`. */
  readonly vmapBreaksAtOnce: number
  /** The most bytes read of one VAST or VMAP response; `VAST_BYTES`. */
  readonly vastBytes: number
  /** The most bytes read of one creative's media file; `MEDIA_BYTES`. */
  readonly mediaBytes: number
  /** How long after a creative fails to conform a later decision tries it again; `RETRY_SECONDS`. */
  readonly retryAfterSeconds: number
  /** Viewer sessions whose decisions one instance remembers, and the tracking of each ad it placed for them. */
  readonly decisionsKept: number
  /** How long conforming one creative may take before it is given up. */
  readonly conformTimeoutSeconds: number
  readonly hardwareAcceleration: HardwareAcceleration
  /** The most one preconditioned creative's HLS playlist may come to; `PLAYLIST_BYTES`. */
  readonly playlistBytes: number
  /** What retries, prefetch windows and conform timeouts are timed by; `SYSTEM_CLOCK`. */
  readonly clock: Clock
  /**
   * `client`: a request's `sessionId` is the session it names. `minted`: only an id `sessionInit` or `implicitSessions`
   * minted is one, as MediaTailor's are; any other plays its ads as a request naming none, and its `tracking` is a 404.
   */
  readonly sessionIds: "client" | "minted"
  /** Where the host routes `tracking`, absolute and ending in `/`: a session initialization's `trackingUrl` is the session under it. */
  readonly trackingOrigin: string
  /**
   * Where the host routes `assetList`, absolute and ending in `/`, as MediaTailor's server-guided ad insertion: an
   * `interstitial-list` break's `X-ASSET-LIST` is a URL under it, its media playlist the same for every viewer, and its
   * ads decided when the player fetches the list. `null` writes each decided list into the playlist as a `data:` URI.
   */
  readonly assetListOrigin: string | null
  /** Hears every ad decision interaction as it happens, MediaTailor's ADS interaction log; `NO_ADS_EVENTS` hears none. */
  readonly onEvent: (event: AdsEvent) => void
}

/**
 * MediaTailor's ADS interaction log event types this client emits: each VAST or VMAP request and its raw response, a
 * Wrapper followed (`VAST_REDIRECT`), a response that cannot be read or holds no ad, each VAST error code reported
 * through `<Error>` URIs (`VAST_ERROR`), a break filled or left unfilled as it settles, a VPAID ad no slate can stand in
 * for, and each error URI fired or not.
 */
export type AdsEvent =
  | { readonly type: "MAKING_ADS_REQUEST"; readonly url: string; readonly document: "VAST" | "VMAP" }
  | { readonly type: "VAST_RESPONSE" | "VMAP_RESPONSE"; readonly url: string; readonly body: string }
  | { readonly type: "VAST_REDIRECT"; readonly url: string }
  | { readonly type: "ERROR_ADS_IO" | "ERROR_ADS_RESPONSE_PARSE"; readonly url: string; readonly error: string }
  | { readonly type: "EMPTY_VAST_RESPONSE"; readonly url: string }
  | { readonly type: "VAST_ERROR"; readonly code: number; readonly urls: ReadonlyArray<string> }
  | { readonly type: "FILLED_AVAIL"; readonly at: number; readonly duration: number; readonly filled: number; readonly ads: number }
  | { readonly type: "FILLED_OVERLAY_AVAIL"; readonly at: number; readonly overlays: number }
  | { readonly type: "WARNING_NO_ADVERTISEMENTS"; readonly at: number; readonly duration: number }
  | { readonly type: "WARNING_VPAID_AD_DROPPED"; readonly vastAdId: string | null }
  | { readonly type: "BEACON_FIRED"; readonly url: string }
  | { readonly type: "ERROR_FIRING_BEACON_FAILED"; readonly url: string; readonly error: string }

export const NO_ADS_EVENTS = (_event: AdsEvent) => {}

/** Enough for every concurrent viewer of a mid-sized service on one instance; a decision is a few hundred bytes. */
export const DECISIONS_KEPT = 10_000

/** Conforming a 30 s spot onto a five-rung ladder in software is a minute or two; ten is a creative that will not. */
export const CONFORM_SECONDS = 600

/** Five deep with a few Ads at each level is dozens of fetches; a decision that wants more is a fan-out. */
export const WRAPPERS_FOLLOWED = 32

/** MediaTailor's default `AdsPersonalizationConcurrency`. */
export const VMAP_BREAKS_AT_ONCE = 3

/** A VAST document is kilobytes; a megabyte is an ad server that is not sending one. */
export const VAST_BYTES = 1024 * 1024

/** A creative is a spot of tens of seconds; half a gibibyte is a file that is not one. */
export const MEDIA_BYTES = 512 * 1024 * 1024

/** Long enough that a creative whose host is down is not hammered, short enough that a recovered one plays again. */
export const RETRY_SECONDS = 60

export const VAST_DEFAULTS = {
  wrapperDepth: WRAPPER_DEPTH,
  wrappersFollowed: WRAPPERS_FOLLOWED,
  vmapBreaksAtOnce: VMAP_BREAKS_AT_ONCE,
  vastBytes: VAST_BYTES,
  mediaBytes: MEDIA_BYTES,
  retryAfterSeconds: RETRY_SECONDS,
  decisionsKept: DECISIONS_KEPT,
  conformTimeoutSeconds: CONFORM_SECONDS,
  hardwareAcceleration: REPRODUCIBLE,
  playlistBytes: PLAYLIST_BYTES,
  clock: SYSTEM_CLOCK,
  sessionIds: "client",
  assetListOrigin: null,
  onEvent: NO_ADS_EVENTS
} satisfies Partial<VastBreaksOptions>

/** The delivery a session plays: its schedule's, or under `PLAYER_SELECT` the insertion its initialization asked. */
const deliveryOf = ({ delivery, insertionMode }: Delivered, insertion: SessionSettings["insertion"]): Delivered["delivery"] => {
  if (insertionMode === "STITCHED_ONLY" || insertion === null) return delivery
  return insertion === "GUIDED" ? "interstitial-list" : "spliced"
}

const isManifest = (file: string | undefined) => file === MANIFESTS.hls || file === MANIFESTS.dash

/** What a session states of itself over its schedule's, each `null` for the schedule's own. */
interface SessionSettings {
  readonly reporting: Delivered["reporting"] | null
  readonly adSignaling: boolean | null
  readonly suppression: AvailSuppression | null
  /** MediaTailor's `overlayAvails.enabled`: whether the session's breaks admit non-linear ads. */
  readonly overlayAvails: boolean | null
  /** `GUIDED` asks server-guided insertion, which a schedule of `insertionMode` `PLAYER_SELECT` grants. */
  readonly insertion: "STITCHED" | "GUIDED" | null
}

const UNSTATED: SessionSettings = { reporting: null, adSignaling: null, suppression: null, overlayAvails: null, insertion: null }

/** MediaTailor's avail suppression value, `HH:MM:SS`, as seconds; `null` for any other text. */
const clockSecondsOf = (text: string) => {
  const parts = /^(\d+):([0-5]\d):([0-5]\d)$/.exec(text)
  return parts === null ? null : Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3])
}

/** MediaTailor's `availSuppression` `mode`, `value` and `fillPolicy`, from a session initialization's body or its `aws.availSuppression*` query; all absent states none. */
const suppressionOf = (mode: Json | undefined, value: Json | undefined, fillPolicy: Json | undefined): Result<AvailSuppression | null, string> => {
  if (mode === undefined && value === undefined && fillPolicy === undefined) return { ok: true, value: null }
  if (mode === "OFF") return { ok: true, value: NO_SUPPRESSION }
  const seconds = isText(value) ? clockSecondsOf(value) : null
  if (seconds === null) return { ok: false, error: "availSuppression's value is not HH:MM:SS" }
  if (mode === "BEHIND_LIVE_EDGE") return { ok: true, value: { mode, value: seconds } }
  if (mode !== "AFTER_LIVE_EDGE") return { ok: false, error: "availSuppression's mode is none of OFF, BEHIND_LIVE_EDGE and AFTER_LIVE_EDGE" }
  if (fillPolicy === undefined) return { ok: true, value: { mode, value: seconds, fillPolicy: "FULL_AVAIL_ONLY" } }
  if (fillPolicy === "FULL_AVAIL_ONLY" || fillPolicy === "PARTIAL_AVAIL") return { ok: true, value: { mode, value: seconds, fillPolicy } }
  return { ok: false, error: "availSuppression's fillPolicy is neither PARTIAL_AVAIL nor FULL_AVAIL_ONLY" }
}

const insertionOf = (mode: Json | undefined): Result<SessionSettings["insertion"], string> => {
  if (mode === undefined) return { ok: true, value: null }
  return mode === "STITCHED" || mode === "GUIDED" ? { ok: true, value: mode } : { ok: false, error: "insertionMode is neither STITCHED nor GUIDED" }
}

/** MediaTailor's implicit session query: `aws.availSuppressionMode`, `aws.availSuppressionValue`, `aws.availSuppressionFillPolicy` and `aws.insertionMode`. */
const queriedOf = (query: URLSearchParams): Result<SessionSettings, string> => {
  const stated = (name: string) => query.get(`aws.${name}`) ?? undefined
  const suppression = suppressionOf(stated("availSuppressionMode"), stated("availSuppressionValue"), stated("availSuppressionFillPolicy"))
  if (!suppression.ok) return suppression
  const insertion = insertionOf(stated("insertionMode"))
  return insertion.ok ? { ok: true, value: { ...UNSTATED, suppression: suppression.value, insertion: insertion.value } } : insertion
}

/**
 * A session initialization's body: MediaTailor's `adsParams` as player params, its `reportingMode`, and its
 * `adSignaling.enabled` (`"true"` or `"false"`); an empty body states none.
 */
const initOf = (body: string): Result<{ readonly adsParams: Readonly<Record<string, string>> } & SessionSettings, string> => {
  const json = body.trim() === "" ? { ok: true as const, value: {} } : parseJson(body)
  if (!json.ok || !isRecord(json.value)) return { ok: false, error: "the body is not a JSON object" }
  const { adSignaling = null, adsParams = {}, availSuppression = {}, insertionMode, overlayAvails = null, reportingMode = null } = json.value
  const enabled = isRecord(adSignaling) ? adSignaling.enabled : adSignaling
  if (enabled !== null && enabled !== "true" && enabled !== "false") return { ok: false, error: "adSignaling.enabled is neither \"true\" nor \"false\"" }
  const overlays = isRecord(overlayAvails) ? overlayAvails.enabled : overlayAvails
  if (overlays !== null && overlays !== "true" && overlays !== "false") return { ok: false, error: "overlayAvails.enabled is neither \"true\" nor \"false\"" }
  if (!isRecord(availSuppression)) return { ok: false, error: "availSuppression is not an object" }
  const suppression = suppressionOf(availSuppression.mode, availSuppression.value, availSuppression.fillPolicy)
  if (!suppression.ok) return suppression
  const insertion = insertionOf(insertionMode)
  if (!insertion.ok) return insertion
  if (!isRecord(adsParams) || !Object.values(adsParams).every(isText)) return { ok: false, error: "adsParams is not an object of strings" }
  if (reportingMode !== null && reportingMode !== "client" && reportingMode !== "server") return { ok: false, error: "reportingMode is neither client nor server" }
  /** SAFETY: every value was checked to be a string above. */
  return { ok: true, value: { adsParams: adsParams as Readonly<Record<string, string>>, reporting: reportingMode, adSignaling: enabled === null ? null : enabled === "true", suppression: suppression.value, overlayAvails: overlays === null ? null : overlays === "true", insertion: insertion.value } }
}

/** The stream name a conformed ad is served under: `~ad-<creative>.<break ms>.<place in pod>`. */
export const AD_STREAM = "~ad-"

/**
 * A stream's `breaks`, the rule that serves the ads they splice beside the deployment's own streams, `tracking`, the
 * client-side tracking of a session at `<anything>/<sessionId>` over the fetch contract, and `close` on shutdown, which
 * stops the conforms and beacons still running.
 */
export interface VastBreaks {
  readonly breaks: NonNullable<Stream["breaks"]>
  readonly streamOf: (rule: StreamRule) => StreamRule
  readonly tracking: (request: Request) => Promise<Response>
  /**
   * MediaTailor's explicit session initialization: a `POST` to `<anything>/<stream>/<manifest>` (`MANIFESTS`), its JSON
   * body's optional `adsParams` the session's player params, `reportingMode` (`client` or `server`) its reporting and
   * `adSignaling: { enabled }` its ad ID decoration (`Delivered.adSignaling`),
   * answered with the `manifestUrl` under `origin` that names a newly minted session and the session's `trackingUrl`.
   */
  readonly sessionInit: (request: Request) => Promise<Response>
  /**
   * An interstitial's asset list at `<assetListOrigin>/<break>` under server-guided insertion, decided for the session its
   * query names (`sessionId`, else the `_HLS_primary_id` an HLS client adds) and the viewer its headers state.
   */
  readonly assetList: (request: Request) => Promise<Response>
  /**
   * `handler` (the origin's `fetch`) with MediaTailor's implicit session initialization in front: a master playlist or MPD
   * requested without a `sessionId` is answered as the one naming a newly minted session, uncacheable.
   */
  readonly implicitSessions: (handler: (request: Request) => Promise<Response>) => (request: Request) => Promise<Response>
  readonly close: () => Promise<void>
}

/** RFC 8216bis Appendix D: the playback session an HLS client names on every interstitial asset request. */
const PRIMARY_ID_PARAM = "_HLS_primary_id"

const headersViewerOf = (headers: Headers): Viewer => ({
  clientIp: headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null,
  userAgent: headers.get("user-agent"),
  referer: headers.get("referer"),
  acceptLanguage: headers.get("accept-language")
})

/** A live session's edge at its first request, and where its pre-roll starts, both epoch seconds. */
interface Joined {
  readonly edge: number
  readonly preRoll: number
}

/** A break announced under server-guided insertion, decided when its asset list is fetched. */
interface Guided {
  readonly asked: Asked
  readonly request: BreakRequest
  readonly reporting: Delivered["reporting"]
}

interface Conformed {
  readonly ad: ResolvedAd
  readonly key: string
  readonly index: SegmentIndex
  readonly bumper: boolean
  /** A VPAID ad, `key` the slate that stands in for it: it plays no longer than one pass of the slate. */
  readonly vpaid: boolean
}

/** One break of a decision: where it plays, the seconds it replaces (`0` inserts), its ads, the slate after them and its overlays. */
interface Break<Ad> {
  readonly at: number
  readonly duration: number
  readonly ads: ReadonlyArray<Ad>
  readonly slate: Ad | null
  readonly overlays: ReadonlyArray<Overlay>
  readonly breakStart: ReadonlyArray<string>
  readonly breakEnd: ReadonlyArray<string>
}

type Placed = Break<Conformed>

type Prefetched = Omit<Conformed, "index">

/** A decided break before it settles: its bumpers, and its pod, whose buffet fills the slots that do not conform in time. */
interface Decided extends Omit<Break<Prefetched>, "ads"> {
  readonly start: ReadonlyArray<Prefetched>
  readonly pod: Pod<Prefetched>
  readonly end: ReadonlyArray<Prefetched>
}

interface Resolved {
  readonly ads: ReadonlyArray<ResolvedAd>
  readonly overlays: ReadonlyArray<Overlay>
  /** The sequences of the pod's ads that yielded none, each a slot its buffet may fill. */
  readonly unresolved: ReadonlyArray<number>
}

const NOTHING: Resolved = { ads: [], overlays: [], unresolved: [] }

/**
 * One break to decide, whichever schedule listed it: an avail's tag to request, or a VMAP break's VAST, read in place or
 * requested when the VMAP was; which of its ads the break admits, and the beacons around it.
 */
interface Asked {
  readonly at: number
  readonly duration: number
  readonly source: { readonly tag: string; readonly request: AdsRequest } | { readonly vast: Vast | null }
  /** A live avail's own identity, its tag before it is filled, which a shorter `duration` (an early return) keeps; `null` for any other break. */
  readonly slot: string | null
  readonly admits: { readonly linear: boolean; readonly nonLinear: boolean }
  readonly breakStart: ReadonlyArray<string>
  readonly breakEnd: ReadonlyArray<string>
  readonly prefetch: Prefetch | null
  readonly threshold: number | null
  readonly bumpers: Bumpers
  readonly slate: string | null
  readonly session: string | null
  readonly viewer: Viewer
  readonly conditioning: Delivered["conditioning"]
  /** The schedule's, unfilled: what a consumed prefetch's retrieval was requested by. */
  readonly adsRequest: AdsRequest
}

const digestOf = async (text: string) => hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))))

const base64OfText = (text: string) => base64Of(new TextEncoder().encode(text))

const planOf = (at: number, duration: number, delivery: BreakPlan["delivery"]): BreakPlan => ({
  at,
  every: null,
  duration,
  clip: null,
  delivery,
  assetList: { duration: "number" },
  timestamps: "continuous",
  signal: "none",
  scte35: { command: "time_signal", hls: [] }
})

/** @internal */
export const beaconsBySession = (sessionsKept: number) => {
  const sessions = new Bounded<string, Map<string, ReadonlyArray<Beacon>>>({ capacity: sessionsKept })
  return {
    set: (session: string, name: string, beacons: ReadonlyArray<Beacon>) =>
      void sessions.set(session, (sessions.get(session) ?? new Map()).set(name, beacons)),
    get: (session: string, name: string) => sessions.get(session)?.get(name)
  }
}

/**
 * An ad decision client in the place of AWS Elemental MediaTailor's: a stream's `breaks` that asks a VAST 4.x ad server
 * (2.0 and 3.0 read alike) what plays, follows its Wrappers to `wrapperDepth`, fills each break with its pod in
 * sequence between its bumpers, and stitches each ad conformed to the stream's own ladder. Each avail is decided, and its
 * creatives start conforming, as soon as `scheduleOf` lists it, so an avail listed before it airs is prefetched. A break
 * settles for a session once: a live one when the playlist it is asked for reaches it (`BreakRequest.edge`) or when every
 * ad in it is conformed, unannounced until then, and a finished stream's on the first request. An ad not conformed when
 * its break settles is skipped, with VAST error 407 (VAST 4.3 1.1.2), and the seconds a replacing break's ads leave
 * unfilled play the schedule's `slate`, else the content; one whose ads fall short of it by more than its
 * `personalizationThreshold` plays the content. What settles is kept per `sessionId`, so every
 * rendition of one session plays the same ads, and the ads' beacons are the origin's to send as that session plays them,
 * or the player's from `tracking`. A session's live edge at its first request is where it joined: what `suppression`
 * measures from, and where its `preRoll` plays, `PRE_ROLL_SEGMENTS` segments behind it, in place of the content and of any avail
 * starting under it.
 *
 * It is a function the host passes as `Stream.breaks`, not a mode of the origin, and `streamOf` serves the
 * conformed ads under `AD_STREAM` names beside the host's own rule.
 */
export const vastBreaks = (options: VastBreaksOptions): VastBreaks => {
  const { clock, decisionsKept, fetch, ladder, mediaBytes, onEvent, origin, segmentSeconds, urlOf, vastBytes, wrapperDepth, wrappersFollowed } = options
  const retryMs = options.retryAfterSeconds * 1000
  const tallest = Math.max(0, ...ladder.map((rendition) => (rendition.type === "video" ? rendition.height : 0)))
  const tracked = beaconsBySession(decisionsKept)
  const settled = new Bounded<string, Placed>({ capacity: decisionsKept })
  const joined = new Bounded<string, Joined>({ capacity: decisionsKept })
  const viewers = new Bounded<string, Viewer>({ capacity: decisionsKept })
  const retrieved = new Bounded<string, true>({ capacity: decisionsKept })
  const claimed = new Bounded<string, number>({ capacity: decisionsKept })
  const sessions = new Bounded<string, { readonly live: boolean; readonly breaks: Map<string, TrackedBreak> }>({ capacity: decisionsKept })
  const minted = new Bounded<string, SessionSettings>({ capacity: decisionsKept })
  const mint = (settings: SessionSettings) => {
    const id = hexOf(crypto.getRandomValues(new Uint8Array(16)))
    minted.set(id, settings)
    return id
  }
  const guided = new Bounded<string, Guided>({ capacity: decisionsKept })
  const isSession = (session: string) => options.sessionIds === "client" || minted.has(session)
  const stopping = new AbortController()
  const running = new Set<Promise<void>>()
  const background = (body: Gen<unknown>) => {
    const done = run(body, stopping.signal).then(() => {}, (cause) => {
      if (!stopping.signal.aborted) console.error("ads: defect", cause)
    })
    running.add(done)
    void done.finally(() => running.delete(done))
  }
  const filesOf = (key: string) => ladder.map((_, at) => urlOf(`${key}/${at}.mp4`))

  const reported = (urls: ReadonlyArray<string>) => {
    if (urls.length === 0) return
    background(forEach(urls, function*(url) {
      const sent = yield* attempt(tryWait(async (signal) => {
        const response = await fetch(new Request(url, { signal }))
        await response.body?.cancel()
      }, String))
      onEvent(sent.ok ? { type: "BEACON_FIRED", url } : { type: "ERROR_FIRING_BEACON_FAILED", url, error: sent.error })
      if (!sent.ok) console.warn(`ads: ${url} was not reported: ${sent.error}`)
    }, { concurrency: 1 }))
  }

  const errored = (templates: ReadonlyArray<string>, code: number) => {
    const urls = errorUrlsOf(templates, code)
    onEvent({ type: "VAST_ERROR", code, urls })
    reported(urls)
  }

  function* textAt(url: string, viewer: Viewer, request: AdsRequest, document: "VAST" | "VMAP") {
    onEvent({ type: "MAKING_ADS_REQUEST", url, document })
    const read = yield* attempt(tryWait(async () => new TextDecoder().decode((await fetchedOf(askedThrough(viewedThrough(fetch, viewer), request), url, null, vastBytes)).bytes), (error) => new BreaksUnavailable({ error: String(error) })))
    if (!read.ok) {
      onEvent({ type: "ERROR_ADS_IO", url, error: read.error.error })
      return yield* read.error
    }
    onEvent({ type: document === "VAST" ? "VAST_RESPONSE" : "VMAP_RESPONSE", url, body: read.value })
    return read.value
  }

  const parsedAt = (url: string, text: string) => {
    const vast = vastOf(text)
    if (!vast.ok) onEvent({ type: "ERROR_ADS_RESPONSE_PARSE", url, error: vast.error })
    else if (vast.value.ads.length === 0) onEvent({ type: "EMPTY_VAST_RESPONSE", url })
    return vast
  }

  const inlineOf = (ad: InLine, wrappers: ReadonlyArray<Wrapper>): Resolved => ({
    ads: [resolvedOf(ad, wrappers)].flatMap((resolved) => resolved ?? []),
    overlays: [overlayOf(ad, wrappers)].flatMap((overlay) => overlay ?? []),
    unresolved: []
  })

  const failedSlotOf = (ad: VastAd, resolved: Resolved) => {
    if (ad.sequence === null || resolved.ads.length > 0) return []
    const fallsBack = ad.kind === "InLine" ? ad.nonLinears.length === 0 : ad.fallbackOnNoAd
    return fallsBack ? [ad.sequence] : []
  }

  function* adsFrom(vast: Vast, wrappers: ReadonlyArray<Wrapper>, budget: { left: number }, viewer: Viewer): Gen<Resolved> {
    const errors = wrappers.flatMap(({ errors }) => errors)
    if (vast.ads.length === 0) {
      if (wrappers.length > 0) errored([...errors, ...vast.errors], VAST_ERROR.noAdAfterWrapper)
      return NOTHING
    }
    const outer = wrappers.at(-1)
    const allowed = outer === undefined || outer.allowMultipleAds ? vast.ads : vast.ads.filter(({ sequence }) => sequence === null).slice(0, 1)
    const each: Array<Resolved> = []
    const unresolved: Array<number> = []
    for (const ad of allowed) {
      const resolved = ad.kind === "InLine" ? inlineOf(ad, wrappers) : yield* wrapped(ad, wrappers, budget, viewer)
      each.push(resolved)
      unresolved.push(...failedSlotOf(ad, resolved))
    }
    return { ads: each.flatMap(({ ads }) => ads), overlays: each.flatMap(({ overlays }) => overlays), unresolved }
  }

  function* wrapped(ad: Wrapper, wrappers: ReadonlyArray<Wrapper>, budget: { left: number }, viewer: Viewer): Gen<Resolved> {
    if (wrappers.at(-1)?.followAdditionalWrappers === false) return NOTHING
    const chain = [...wrappers, ad]
    const errors = chain.flatMap(({ errors }) => errors)
    if (chain.length > wrapperDepth || budget.left <= 0) {
      errored(errors, VAST_ERROR.wrapperLimit)
      return NOTHING
    }
    budget.left--
    onEvent({ type: "VAST_REDIRECT", url: ad.adTagUri })
    const text = yield* attempt(textAt(ad.adTagUri, viewer, GET_ADS_REQUEST, "VAST"))
    if (!text.ok) {
      errored(errors, VAST_ERROR.wrapperTimeout)
      return NOTHING
    }
    const vast = parsedAt(ad.adTagUri, text.value)
    if (!vast.ok) {
      errored(errors, VAST_ERROR.xml)
      return NOTHING
    }
    return yield* adsFrom(vast.value, chain, budget, viewer)
  }

  function* resolvedAt(url: string, request: AdsRequest, budget: { left: number }, viewer: Viewer) {
    const vast = parsedAt(url, yield* textAt(url, viewer, request, "VAST"))
    if (!vast.ok) return yield* new BreaksUnavailable({ error: `${url}: ${vast.error}` })
    return yield* adsFrom(vast.value, [], budget, viewer)
  }

  const ids = idsOf(ladder.map(({ type }) => type))
  const indexes = memo<SegmentIndex, ErrorOf<ReturnType<typeof indexOf>>>({ capacity: decisionsKept })
  const indexFor = (key: string) =>
    indexes.get(key, () => indexOf({
      name: key,
      renditions: filesOf(key).map((url, at) => ({
        id: ids[at]!,
        source: fileOver(fetch, url, SOURCE_CACHE_BYTES).source,
        kind: ladder[at]!.type
      }))
    }, segmentSeconds, PLAIN_WRITING))

  /** Each preconditioned creative's HLS by its key; ponytail: known only to the instance that decided it, kept with the decision if decisions are ever shared. */
  const packaged = new Bounded<string, string>({ capacity: decisionsKept })
  const packagedIndexes = memo<SegmentIndex, ErrorOf<ReturnType<ReturnType<typeof feedOf>["read"]>>>({ capacity: decisionsKept })
  const conforming = new Set<string>()
  const failed = new Bounded<string, number>({ capacity: decisionsKept })
  const hasFailed = (key: string) => {
    const at = failed.get(key)
    if (at === undefined) return false
    if (clock.now() - at < retryMs) return true
    failed.delete(key)
    return false
  }

  function* encoded(key: string, url: string): Gen<void> {
    try {
      const conformed = yield* attempt(timeout(tryWait(async (signal) => {
        await encode({
          source: new BufferSource((await fetchedOf(fetch, url, null, mediaBytes)).bytes),
          renditions: ladder.map((rendition, at) => ({ ...rendition, at })),
          keyFrameInterval: segmentSeconds,
          targetOf: ({ at }) => options.targetOf(`${key}/${at}.mp4`),
          hardwareAcceleration: options.hardwareAcceleration,
          wholeIntervals: true,
          signal
        })
      }, String), options.conformTimeoutSeconds * 1000, clock))
      if (conformed.ok) {
        console.info(`ads: conformed ${url} as ${key}`)
        return
      }
      failed.set(key, clock.now())
      console.warn(`ads: ${url} cannot be conformed`, conformed.error)
    } finally {
      conforming.delete(key)
    }
  }

  /** Starts conforming `url` as `key` in the background, unless it is conformed, conforming, or failed within `retryAfterSeconds`. */
  function* conformAhead(key: string, url: string): Gen<void> {
    if (hasFailed(key) || conforming.has(key)) return
    conforming.add(key)
    if ((yield* attempt(indexFor(key))).ok) conforming.delete(key)
    else background(encoded(key, url))
  }

  /** A creative's conformed index, or the VAST error a break that cannot wait for it reports. */
  function* conformanceOf(key: string): Gen<{ readonly index: SegmentIndex } | { readonly error: number }> {
    const streaming = packaged.get(key)
    if (streaming !== undefined) {
      const read = yield* attempt(packagedIndexes.get(key, function*() {
        return (yield* feedOf(key, streaming, [], options.playlistBytes, fetch, clock).read()).index
      }))
      return read.ok ? { index: read.value } : { error: VAST_ERROR.unplayable }
    }
    if (hasFailed(key)) return { error: VAST_ERROR.unplayable }
    if (conforming.has(key)) return { error: VAST_ERROR.transcoding }
    const index = yield* attempt(indexFor(key))
    return index.ok ? { index: index.value } : { error: VAST_ERROR.transcoding }
  }

  function* prefetched(ad: ResolvedAd, bumper: boolean, conditioning: Delivered["conditioning"], slate: string | null): Gen<ReadonlyArray<Prefetched>> {
    if (conditioning === "none") {
      const streaming = streamingFileOf(ad.mediaFiles)
      if (streaming === undefined) return yield* unstitchableOf(ad, slate)
      const key = yield* wait(digestOf(JSON.stringify(["streaming", streaming.url])))
      packaged.set(key, streaming.url)
      return [{ ad, key, bumper, vpaid: false }]
    }
    const file = sourceFileOf(ad.mediaFiles, tallest)
    if (file === undefined) return yield* unstitchableOf(ad, slate)
    const key = yield* wait(digestOf(JSON.stringify([file.url, segmentSeconds, ladder])))
    yield* conformAhead(key, file.url)
    return [{ ad, key, bumper, vpaid: false }]
  }

  /**
   * An ad with no file to stitch: VAST error 403, unless it is a VPAID unit, which as MediaTailor does plays the slate
   * for its seconds in the stream and is handed to the player whole in `tracking`; with no slate it is dropped.
   */
  function* unstitchableOf(ad: ResolvedAd, slate: string | null): Gen<ReadonlyArray<Prefetched>> {
    if (!ad.mediaFiles.some(isVpaid)) {
      errored(ad.errors, VAST_ERROR.noMediaFile)
      return []
    }
    if (slate === null) {
      onEvent({ type: "WARNING_VPAID_AD_DROPPED", vastAdId: ad.id })
      return []
    }
    const stands = yield* prefetched(ownAdOf(slate, 0), true, "transcode", null)
    return stands.map((stand) => ({ ...stand, ad, bumper: false, vpaid: true }))
  }

  const playedDurationOf = ({ ad, vpaid }: Prefetched, index: SegmentIndex) => (vpaid ? Math.min(ad.duration, playedSecondsOf(index)) : playedSecondsOf(index))

  const playedSecondsOf = (index: SegmentIndex) =>
    Math.round(sum(index.renditions[0]!.segments.map(({ duration }) => duration)) / segmentSeconds) * segmentSeconds

  const playedOf = (ad: ResolvedAd): ResolvedAd => ({ ...ad, duration: spanOf(0, ad.duration, segmentSeconds).end })

  const bumperSeconds = memo<number, string>({ capacity: decisionsKept })

  /** A media file of the deployment's own, played as an ad that sends no beacons: a bumper or the slate. */
  const ownAdOf = (url: string, duration: number): ResolvedAd => ({
    id: null,
    adSystem: null,
    adTitle: null,
    sequence: null,
    universalAdId: null,
    duration,
    mediaFiles: [{ url, delivery: "progressive", type: "video/mp4", width: 0, height: 0, mezzanine: true, apiFramework: null }],
    impressions: [],
    errors: [],
    tracking: [],
    extras: NO_EXTRAS
  })

  function* bumperOf(url: string | null): Gen<ReadonlyArray<ResolvedAd>> {
    if (url === null) return []
    const seconds = yield* attempt(bumperSeconds.get(url, () =>
      tryWait(() => new Input({ source: fileOver(fetch, url, SOURCE_CACHE_BYTES).source, formats: ALL_FORMATS }).computeDuration(), String)))
    if (!seconds.ok) {
      console.warn(`ads: the bumper ${url} cannot be read: ${seconds.error}`)
      return []
    }
    return [playedOf(ownAdOf(url, seconds.value))]
  }

  function* decidedOf(
    at: number,
    duration: number,
    resolved: Resolved,
    { breakEnd, breakStart, bumpers, conditioning, slate }: Pick<Asked, "breakStart" | "breakEnd" | "bumpers" | "slate" | "conditioning">
  ): Gen<Decided> {
    const start = yield* bumperOf(bumpers.start)
    const end = yield* bumperOf(bumpers.end)
    const bumped = sum([...start, ...end].map((ad) => ad.duration))
    const { buffet, slots } = podOf(resolved.ads.map(playedOf), resolved.unresolved)
    const fitting = buffet.filter((ad) => duration === 0 || ad.duration <= duration - bumped + VAST_TIME_PRECISION)
    const each = function*(ads: ReadonlyArray<ResolvedAd>, bumper: boolean) {
      const all: Array<Prefetched> = []
      for (const ad of ads) all.push(...(yield* prefetched(ad, bumper, bumper ? "transcode" : conditioning, slate)))
      return all
    }
    const prefetchedSlots: Array<Prefetched | null> = []
    for (const slot of slots) prefetchedSlots.push(slot === null ? null : (yield* prefetched(slot, false, conditioning, slate))[0] ?? null)
    const slated = slate === null || duration === 0 ? [] : yield* prefetched(ownAdOf(slate, 0), true, "transcode", null)
    return {
      at,
      duration,
      start: yield* each(start, true),
      pod: { slots: prefetchedSlots, buffet: yield* each(fitting, false) },
      end: yield* each(end, true),
      slate: slated[0] ?? null,
      overlays: resolved.overlays,
      breakStart,
      breakEnd
    }
  }

  const retrievals = memo<Resolved, BreaksUnavailable>({ capacity: decisionsKept })
  const retrievalKeyOf = (prefetch: Prefetch, session: string) => JSON.stringify({ prefetch, session })
  const retrievalOf = (prefetch: Prefetch, session: string, { adsRequest, conditioning, slate }: Pick<AvailSchedule, "adsRequest" | "conditioning" | "slate">) =>
    retrievals.get(retrievalKeyOf(prefetch, session), function*() {
      const resolved = yield* resolvedAt(prefetch.vast, filledRequestOf(adsRequest, {}), { left: wrappersFollowed }, UNSEEN)
      for (const ad of resolved.ads) yield* prefetched(playedOf(ad), false, conditioning, slate)
      return resolved
    })

  function* decide(asked: Asked) {
    const { admits, at, duration, prefetch, session, source, viewer } = asked
    const budget = { left: wrappersFollowed }
    let resolved = NOTHING
    if (prefetch !== null && session !== null) resolved = yield* retrievalOf(prefetch, session, asked)
    else if ("tag" in source) resolved = yield* resolvedAt(source.tag, source.request, budget, viewer)
    else if (source.vast !== null) resolved = yield* adsFrom(source.vast, [], budget, viewer)
    const admitted = { ads: admits.linear ? resolved.ads : [], overlays: admits.nonLinear ? resolved.overlays : [], unresolved: admits.linear ? resolved.unresolved : [] }
    return yield* decidedOf(at, duration, admitted, asked)
  }

  function* vmapListedOf(vmap: string, request: AdsRequest, duration: number, viewer: Viewer) {
    const parsed = vmapOf(yield* textAt(vmap, viewer, request, "VMAP"))
    if (!parsed.ok) {
      onEvent({ type: "ERROR_ADS_RESPONSE_PARSE", url: vmap, error: parsed.error })
      return yield* new BreaksUnavailable({ error: `${vmap}: ${parsed.error}` })
    }
    const placed = parsed.value.flatMap((adBreak) => {
      const at = positionOf(adBreak.timeOffset, duration)
      return at === null || adBreak.source === null ? [] : [{ adBreak, at, source: adBreak.source }]
    })
    return yield* forEach(placed, function*({ adBreak, at, source }) {
      let vast: Vast | null = "vast" in source ? source.vast : null
      if ("adTagUri" in source) {
        const read = parsedAt(source.adTagUri, yield* textAt(source.adTagUri, viewer, GET_ADS_REQUEST, "VAST"))
        if (read.ok) vast = read.value
      }
      if (vast === null) errored(adBreak.error, VAST_ERROR.xml)
      return { at, vast, admits: { linear: adBreak.linear, nonLinear: adBreak.nonLinear }, breakStart: adBreak.breakStart, breakEnd: adBreak.breakEnd }
    }, { concurrency: options.vmapBreaksAtOnce })
  }

  const vmapBreaks = memo<ValueOf<ReturnType<typeof vmapListedOf>>, BreaksUnavailable>({ capacity: decisionsKept })

  const decisions = memo<Decided, BreaksUnavailable>({ capacity: decisionsKept })

  const nameOf = (placed: Placed, { key }: Conformed, place: number) => `${AD_STREAM}${key}.${Math.round(placed.at * 1000)}.${place}`

  const trackedFor = (session: string, placed: Placed, conformed: Conformed, place: number) =>
    tracked.set(session, nameOf(placed, conformed, place), [
      ...(place === 0 ? [{ at: 0, urls: placed.breakStart }] : []),
      ...beaconsOf(conformed.ad),
      ...(place === placed.ads.length - 1 ? [{ at: conformed.ad.duration, urls: placed.breakEnd }] : [])
    ].filter(({ urls }) => urls.length > 0))

  const splicedFor = (request: BreakRequest, placed: Placed, { adSignaling, reporting }: Delivered): ReadonlyArray<PlannedBreak> => {
    const query = request.session === null ? "" : `?${SESSION_PARAM}=${encodeURIComponent(request.session)}`
    const signalingFor = ({ ad, bumper }: Conformed) => (adSignaling && !bumper ? base64OfText(JSON.stringify(signalingOf(ad, 0, reporting))) : undefined)
    const pieceOf = (conformed: Conformed, place: number, at: number, whole: number): ReadonlyArray<PlannedBreak> => {
      const rendition = conformed.index.renditions.find(({ id }) => id === request.rendition)
      if (rendition === undefined) return []
      const name = nameOf(placed, conformed, place)
      return [{
        asset: `${origin}${name}/${MANIFESTS.hls}`,
        signaling: signalingFor(conformed),
        plan: planOf(at, placed.duration === 0 ? 0 : whole * segmentSeconds, "spliced"),
        spliced: {
          map: `${origin}${name}/${SERVE_NAMING.init(rendition.id, undefined)}`,
          segments: rendition.segments.slice(0, whole).map(({ duration, n }) => ({ uri: `${origin}${name}/${SERVE_NAMING.segment(rendition.id, n, "m4s")}${query}`, seconds: duration })),
          codecs: rendition.codecs,
          timeline: { timescale: rendition.timescale, start: Math.max(0, rendition.segments[0]!.decodeTime) / rendition.timescale }
        }
      }]
    }
    let offset = 0
    const signals: Array<PlannedBreak> = []
    const ads = placed.ads.flatMap((conformed, place) => {
      const at = placed.at + (placed.duration === 0 ? 0 : offset)
      const plays = (placed.duration === 0 ? landedOf(placed.at, request) : placed.at) + offset
      offset += conformed.ad.duration
      const pieces = pieceOf(conformed, place, at, Math.round(conformed.ad.duration / segmentSeconds))
      if (pieces.length > 0 && request.session !== null && reporting === "server") trackedFor(request.session, placed, conformed, place)
      const signaling = signalingFor(conformed)
      if (pieces.length > 0 && signaling !== undefined) signals.push({ asset: signaling, plan: planOf(plays, conformed.ad.duration, "creative-signaling") })
      return pieces
    })
    const { slate } = placed
    const pass = slate === null ? 0 : Math.round(slate.ad.duration / segmentSeconds)
    const passes: Array<PlannedBreak> = []
    for (let left = Math.round((placed.duration - offset) / segmentSeconds); slate !== null && pass > 0 && left > 0; left -= pass) {
      passes.push(...pieceOf(slate, placed.ads.length + passes.length, placed.at + offset, Math.min(pass, left)))
      offset += Math.min(pass, left) * segmentSeconds
    }
    return [...ads, ...passes, ...signals]
  }

  /**
   * An interstitial's asset list. Under `server` reporting each asset is the session's, so the origin beacons as the
   * player fetches its segments, as MediaTailor's SGAI does, and the list states no tracking; a request naming no
   * session cannot be beaconed for, so its player is given the tracking.
   */
  const listedFor = (request: BreakRequest, placed: Placed, reporting: Delivered["reporting"]): ReadonlyArray<PlannedBreak> => {
    if (placed.ads.length === 0) return []
    const plan = planOf(placed.at, placed.duration, "interstitial-list")
    return [{ asset: `data:application/json;base64,${base64OfText(assetListFor(request, placed, reporting))}`, plan }]
  }

  const assetListFor = (request: BreakRequest, placed: Placed, reporting: Delivered["reporting"]) => {
    const { session } = request
    const reports = session === null ? "client" : reporting
    const query = session === null || reports === "client" ? "" : `?${SESSION_PARAM}=${encodeURIComponent(session)}`
    let start = 0
    const assets = placed.ads.map((conformed, place) => {
      if (session !== null && reports === "server") trackedFor(session, placed, conformed, place)
      const asset = {
        uri: `${origin}${nameOf(placed, conformed, place)}/${MANIFESTS.hls}${query}`,
        seconds: conformed.ad.duration,
        "X-AD-CREATIVE-SIGNALING": signalingOf(conformed.ad, start, reports)
      }
      start += conformed.ad.duration
      return asset
    })
    return assetListOf(assets, "number")
  }

  const overlaySecondsOf = (placed: Placed) => {
    const suggested = placed.overlays.flatMap(({ nonLinears }) => nonLinears.flatMap(({ minSuggestedDuration }) => minSuggestedDuration ?? []))
    return suggested.length === 0 ? placed.duration : Math.max(...suggested)
  }

  const overlaidFor = (placed: Placed): ReadonlyArray<PlannedBreak> => {
    if (placed.overlays.length === 0) return []
    const overlays = placed.overlays.map((overlay, place) => overlayJsonOf(overlay, 0, overlayAdIdOf(placed.at, place)))
    return [{
      asset: `data:application/json;base64,${base64OfText(JSON.stringify({ OVERLAYS: overlays }))}`,
      plan: planOf(placed.at, round3(overlaySecondsOf(placed)), "overlay")
    }]
  }

  const recorded = (session: string, live: boolean, key: string, placed: Placed, landed: number) => {
    const kept = sessions.get(session) ?? { live, breaks: new Map<string, TrackedBreak>() }
    kept.breaks.set(key, {
      at: placed.at,
      landed,
      replaces: placed.duration,
      ads: placed.ads.map(({ ad, bumper }) => ({ ad, bumper })),
      overlays: placed.overlays,
      overlaySeconds: overlaySecondsOf(placed),
      breakStart: placed.breakStart,
      breakEnd: placed.breakEnd
    })
    sessions.set(session, kept)
  }

  /** The break cut to `seconds` when a live avail returns early: the ads that end by then, the slate filling the rest. */
  const returnedOf = (placed: Placed, seconds: number): Placed => {
    let offset = 0
    const ads = placed.ads.filter(({ ad }) => {
      offset += ad.duration
      return offset <= seconds + VAST_TIME_PRECISION
    })
    return { ...placed, duration: seconds, ads: ads.some(({ bumper }) => !bumper) ? ads : [] }
  }

  function* settledOf(asked: Asked, decided: Decided, request: BreakRequest): Gen<ReadonlyArray<Placed>> {
    const key = `${keyOf(asked)}\n${decided.at}`
    const conformances = new Map<Prefetched, ValueOf<ReturnType<typeof conformanceOf>>>()
    for (const each of [...decided.start, ...decided.pod.slots.flatMap((slot) => slot ?? []), ...decided.pod.buffet, ...decided.end]) {
      conformances.set(each, yield* conformanceOf(each.key))
    }
    const conformedOf = (each: Prefetched): Conformed | undefined => {
      const conformance = conformances.get(each)
      return conformance !== undefined && "index" in conformance ? { ...each, ad: { ...each.ad, duration: playedDurationOf(each, conformance.index) }, index: conformance.index } : undefined
    }
    const needed = [...decided.start, ...decided.pod.slots.flatMap((slot) => slot ?? []), ...decided.end]
    const early = request.edge !== null && needed.some((each) => conformedOf(each) === undefined) && request.edge < decided.at
    const slate = decided.slate === null ? null : yield* conformanceOf(decided.slate.key)
    const slated = decided.slate !== null && slate !== null && "index" in slate
      ? { ...decided.slate, ad: { ...decided.slate.ad, duration: playedSecondsOf(slate.index) }, index: slate.index }
      : null
    const kept = settled.get(key)
    const returning = (placed: Placed) => {
      if (!request.live || asked.duration >= placed.duration - VAST_TIME_PRECISION) return [placed]
      const returned = returnedOf(placed, asked.duration)
      settled.set(key, returned)
      if (request.session !== null) recorded(request.session, request.live, key, returned, returned.at)
      return [returned]
    }
    if (kept !== undefined) return returning(kept)
    if (early || (request.edge !== null && decided.slate !== null && slated === null && request.edge < decided.at)) return []
    const start = decided.start.flatMap((each) => conformedOf(each) ?? [])
    const end = decided.end.flatMap((each) => conformedOf(each) ?? [])
    const bumped = sum([...start, ...end].map(({ ad }) => ad.duration))
    const pod = filledOf(decided.pod, decided.duration === 0 ? null : decided.duration - bumped, (each) => conformedOf(each)?.ad.duration ?? null).map((each) => conformedOf(each)!)
    const conformed = pod.length === 0 ? [] : [...start, ...pod, ...end]
    const filled = sum(pod.map(({ ad }) => ad.duration))
    const fits = personalizedOf(decided.duration, filled, asked.threshold)
    const placed = { ...decided, ads: pod.length > 0 && fits ? conformed : [], slate: fits ? slated : null }
    settled.set(key, placed)
    const played = placed.ads.filter(({ bumper }) => !bumper)
    onEvent(played.length > 0
      ? { type: "FILLED_AVAIL", at: placed.at, duration: placed.duration, filled: sum(played.map(({ ad }) => ad.duration)), ads: played.length }
      : { type: "WARNING_NO_ADVERTISEMENTS", at: placed.at, duration: placed.duration })
    if (placed.overlays.length > 0) onEvent({ type: "FILLED_OVERLAY_AVAIL", at: placed.at, overlays: placed.overlays.length })
    if (request.session !== null) recorded(request.session, request.live, key, placed, !request.live && placed.duration === 0 && placed.ads.length > 0 ? landedOf(placed.at, request) : placed.at)
    for (const [{ ad }, conformance] of conformances) if ("error" in conformance) errored(ad.errors, conformance.error)
    return returning(placed)
  }

  /** What a break is decided and settled once by: a live avail by its own identity, so an early return shortens what it decided. */
  const keyOf = (asked: Asked) => (asked.slot === null ? JSON.stringify(asked) : JSON.stringify({ ...asked, duration: null, source: null }))

  /** Who a session is, read from the request that first named it: MediaTailor's session initialization. */
  const viewerOf = ({ session, viewer }: BreakRequest) => {
    if (session === null) return viewer
    const seen = viewers.get(session)
    if (seen !== undefined) return seen
    viewers.set(session, viewer)
    return viewer
  }

  const joinOf = (session: string, request: BreakRequest, edge: number) => {
    const known = joined.get(session)
    if (known !== undefined) return known
    const join = { edge, preRoll: preRollAtOf(request, edge) }
    joined.set(session, join)
    return join
  }

  function* retrieve({ adsRequest, conditioning, prefetches, slate }: AvailSchedule, session: string): Gen<void> {
    const now = clock.now() / 1000
    for (const prefetch of prefetches.filter(({ retrieval }) => within(retrieval, now))) {
      if ((yield* attempt(retrievalOf(prefetch, session, { adsRequest, conditioning, slate }))).ok) retrieved.set(retrievalKeyOf(prefetch, session), true)
    }
  }

  const consumerOf = (prefetches: ReadonlyArray<Prefetch>, avail: Avail, session: string): Prefetch | null | "waiting" => {
    const now = clock.now() / 1000
    const matching = prefetches.filter((prefetch) => consumes(prefetch, avail))
    for (const prefetch of matching) {
      const key = retrievalKeyOf(prefetch, session)
      if (!retrieved.has(key)) continue
      const claim = claimed.get(key)
      if (claim === avail.at) return prefetch
      if (claim !== undefined) continue
      claimed.set(key, avail.at)
      return prefetch
    }
    return matching.some((prefetch) => !retrieved.has(retrievalKeyOf(prefetch, session)) && now <= prefetch.retrieval.end) ? "waiting" : null
  }

  function* availsAskedOf(schedule: AvailSchedule, request: BreakRequest): Gen<ReadonlyArray<Asked>> {
    const { session } = request
    const viewer = viewerOf(request)
    const join = request.live && session !== null && request.edge !== null ? joinOf(session, request, request.edge) : null
    const preRoll = join === null || schedule.preRoll === null
      ? []
      : [{ at: join.preRoll, duration: schedule.preRoll.maxDuration, vast: schedule.preRoll.vast, variables: {} }]
    const listed = [...schedule.avails].sort((a, b) => a.at - b.at)
    const filled = (avail: Avail, index: number) => {
      const variables = {
        ...avail.variables,
        ...variablesOf(request, viewer, { at: avail.at, duration: avail.duration, index }),
        "avail.random": availRandomOf(JSON.stringify([session, avail.at, avail.vast]))
      }
      return { ...avail, vast: adTagOf(avail.vast, variables), request: filledRequestOf(schedule.adsRequest, variables), slot: request.live ? JSON.stringify([avail.at, avail.vast, avail.variables]) : null }
    }
    const under = (avail: Avail) => preRoll.some((roll) => avail.at >= roll.at && avail.at < roll.at + roll.duration)
    const avails = join === null ? schedule.avails : schedule.avails.flatMap((avail) => {
      const kept = under(avail) ? null : unsuppressedOf(avail, schedule.suppression, join.edge)
      return kept === null ? [] : [kept]
    })
    if (session !== null) yield* retrieve(schedule, session)
    const { bumpers, personalizationThreshold: threshold } = schedule
    const asked = (avail: ReturnType<typeof filled>, prefetch: Prefetch | null): Asked =>
      ({ at: avail.at, duration: avail.duration, source: { tag: avail.vast, request: avail.request }, slot: avail.slot, admits: { linear: true, nonLinear: true }, breakStart: [], breakEnd: [], prefetch, threshold, bumpers, slate: schedule.slate, session, viewer, conditioning: schedule.conditioning, adsRequest: schedule.adsRequest })
    return [
      ...preRoll.map((roll) => ({ ...asked(filled(roll, 0), null), slate: null })),
      ...[...avails].sort((a, b) => a.at - b.at).flatMap((avail) => {
        const prefetch = session === null ? null : consumerOf(schedule.prefetches, avail, session)
        return prefetch === "waiting" ? [] : [asked(filled(avail, 1 + listed.findIndex(({ at, duration }) => avail.at >= at && avail.at <= at + duration)), prefetch)]
      })
    ]
  }

  function* vmapAskedOf(schedule: Delivered & { readonly vmap: string }, request: BreakRequest): Gen<ReadonlyArray<Asked>, BreaksUnavailable> {
    const { duration, session } = request
    if (duration === null) return []
    const viewer = viewerOf(request)
    const variables = { ...variablesOf(request, viewer, null), "avail.random": availRandomOf(JSON.stringify([session, schedule.vmap])) }
    const vmap = adTagOf(schedule.vmap, variables)
    const asking = filledRequestOf(schedule.adsRequest, variables)
    const listed = yield* vmapBreaks.get(JSON.stringify({ vmap, asking, duration, session, viewer }), () => vmapListedOf(vmap, asking, duration, viewer))
    return listed.map(({ admits, at, breakEnd, breakStart, vast }) =>
      ({ at, duration: 0, source: { vast }, slot: null, admits, breakStart, breakEnd, prefetch: null, threshold: null, bumpers: schedule.bumpers, slate: null, session, viewer, conditioning: schedule.conditioning, adsRequest: schedule.adsRequest }))
  }

  function* breaksOf(named: BreakRequest): Gen<ReadonlyArray<PlannedBreak>, BreaksUnavailable> {
    const request = named.session === null || isSession(named.session) ? named : { ...named, session: null }
    const stated = options.scheduleOf(request)
    if (stated === null) return NO_BREAKS
    const settings = (request.session === null ? undefined : minted.get(request.session)) ?? UNSTATED
    const schedule = {
      ...stated,
      reporting: settings.reporting ?? stated.reporting,
      adSignaling: settings.adSignaling ?? stated.adSignaling,
      delivery: deliveryOf(stated, settings.insertion)
    }
    const guiding = schedule.delivery === "interstitial-list" ? options.assetListOrigin : null
    const asking = guiding === null ? request : { ...request, session: null, viewer: UNSEEN }
    const listed = "vmap" in schedule
      ? yield* vmapAskedOf(schedule, asking)
      : yield* availsAskedOf({ ...schedule, suppression: settings.suppression ?? schedule.suppression }, asking)
    const asked = settings.overlayAvails === false ? listed.map((each) => ({ ...each, admits: { ...each.admits, nonLinear: false } })) : listed
    if (guiding !== null) return yield* guidedOf(asked, asking, schedule.reporting, guiding)
    const placed: Array<Placed> = []
    for (const each of asked) placed.push(...(yield* settledOf(each, yield* decisions.get(keyOf(each), () => decide(each)), request)))
    return placed.flatMap((each) => [
      ...(schedule.delivery === "spliced" ? splicedFor(request, each, schedule) : listedFor(request, each, schedule.reporting)),
      ...overlaidFor(each)
    ])
  }

  function* guidedOf(asked: ReadonlyArray<Asked>, request: BreakRequest, reporting: Delivered["reporting"], at: string): Gen<ReadonlyArray<PlannedBreak>> {
    const planned: Array<PlannedBreak> = []
    for (const each of asked) {
      const id = yield* wait(digestOf(keyOf(each)))
      guided.set(id, { asked: each, request, reporting })
      planned.push({ asset: `${at}${id}`, plan: planOf(each.at, each.duration, "interstitial-list") })
    }
    return planned
  }

  function* guidedListOf({ asked, reporting, request }: Guided): Gen<string, BreaksUnavailable> {
    const [placed] = yield* settledOf(asked, yield* decisions.get(keyOf(asked), () => decide(asked)), request)
    return placed === undefined ? assetListOf([], "number") : assetListFor(request, placed, reporting)
  }

  const adStreamOf = (key: string, name: string, request: Request): Stream => {
    const session = new URL(request.url).searchParams.get(SESSION_PARAM)
    const streaming = packaged.get(key)
    const source = streaming === undefined ? { files: filesOf(key) } : { upstream: streaming, readsFrom: [] }
    return { source, beacons: (session === null ? undefined : tracked.get(session, name)) ?? [] }
  }

  return {
    breaks: (request, signal) => promised(breaksOf(request), signal),
    streamOf: (rule) => (requested) => {
      if (!requested.name.startsWith(AD_STREAM)) return rule(requested)
      const key = requested.name.slice(AD_STREAM.length).split(".")[0]!
      return /^[0-9a-f]{64}$/.test(key) && requested.variant === "" ? adStreamOf(key, requested.name, requested.request) : undefined
    },
    tracking: async (request) => {
      const session = decodedUri(new URL(request.url).pathname.split("/").at(-1)!)
      const known = session !== undefined && isSession(session)
      if (!known && options.sessionIds === "minted") return new Response(null, { status: 404, headers: { "cache-control": "no-store" } })
      const kept = known ? sessions.get(session) : undefined
      const body = kept === undefined ? trackingOf([], false) : trackingOf([...kept.breaks.values()], kept.live)
      return Response.json(body, { headers: { "cache-control": "no-store" } })
    },
    sessionInit: async (request) => {
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
      const [stream, file] = new URL(request.url).pathname.split("/").slice(-2).map(decodedUri)
      if (stream === undefined || stream === "" || !isManifest(file)) return new Response(null, { status: 404 })
      const init = initOf(await request.text())
      if (!init.ok) return Response.json({ error: init.error }, { status: 400 })
      const session = mint(init.value)
      const query = new URLSearchParams([[SESSION_PARAM, session], ...Object.entries(init.value.adsParams).map(([name, value]) => [`${PLAYER_PARAM_PREFIX}${name}`, value])])
      return Response.json({
        manifestUrl: `${origin}${encodeURIComponent(stream)}/${file}?${query.toString()}`,
        trackingUrl: `${options.trackingOrigin}${session}`
      }, { headers: { "cache-control": "no-store" } })
    },
    assetList: async (request) => {
      const url = new URL(request.url)
      const pending = guided.get(decodedUri(url.pathname.split("/").at(-1)!) ?? "")
      if (pending === undefined) return new Response(null, { status: 404, headers: { "cache-control": "no-store" } })
      const named = url.searchParams.get(SESSION_PARAM) ?? url.searchParams.get(PRIMARY_ID_PARAM)
      const session = named !== null && isSession(named) ? named : null
      const viewer = viewerOf({ ...pending.request, session, viewer: headersViewerOf(request.headers) })
      const listed = await run(guidedListOf({
        asked: { ...pending.asked, session, viewer },
        request: { ...pending.request, session, viewer, edge: null },
        reporting: pending.reporting
      }), request.signal)
      if (!listed.ok) console.warn(`ads: the asset list ${url.pathname} is empty: ${listed.error.error}`)
      return new Response(listed.ok ? listed.value : assetListOf([], "number"), { headers: { "content-type": "application/json", "cache-control": "no-store" } })
    },
    implicitSessions: (handler) => async (request) => {
      const url = new URL(request.url)
      if (url.searchParams.has(SESSION_PARAM) || !isManifest(url.pathname.split("/").at(-1))) return await handler(request)
      const settings = queriedOf(url.searchParams)
      if (!settings.ok) return Response.json({ error: settings.error }, { status: 400, headers: { "cache-control": "no-store" } })
      url.searchParams.set(SESSION_PARAM, mint(settings.value))
      const response = await handler(new Request(url, request))
      const headers = new Headers(response.headers)
      headers.set("cache-control", "private, no-store")
      headers.delete("etag")
      return new Response(response.body, { status: response.status, headers })
    },
    close: async () => {
      stopping.abort()
      await Promise.all([...running, ...[indexes, packagedIndexes, bumperSeconds, retrievals, vmapBreaks, decisions].map((each) => each.close())])
    }
  }
}
