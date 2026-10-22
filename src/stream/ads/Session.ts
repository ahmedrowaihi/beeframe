import { decodedUri } from "beeframe/base/Uri"
import { isRecord, isText, type Json, parseJson } from "beeframe/base/Json"
import type { Result } from "beeframe/base/Result"
import { Bounded } from "beeframe/base/Bounded"
import { hexOf } from "beeframe/base/Bytes"
import { type Beacon, type BreakRequest, type Viewer, viewerOfHeaders } from "beeframe/packager/Breaks"
import { MANIFESTS } from "beeframe/packager/Manifest"
import { PLAYER_PARAM_PREFIX, SESSION_PARAM } from "beeframe/packager/serve/Request"
import { type AvailSuppression, type Delivered, NO_SUPPRESSION, PRE_ROLL_SEGMENTS } from "./Schedule.ts"
import { type TrackedBreak, trackingOf } from "./Tracking.ts"
import { clockOf } from "./Vast.ts"

/** What a session states of itself over its schedule's, each `null` for the schedule's own. */
export interface SessionSettings {
  readonly reporting: Delivered["reporting"] | null
  readonly adSignaling: boolean | null
  readonly suppression: AvailSuppression | null
  /** MediaTailor's `overlayAvails.enabled`: whether the session's breaks admit non-linear ads. */
  readonly overlayAvails: boolean | null
  /** `GUIDED` asks server-guided insertion, which a schedule of `insertionMode` `PLAYER_SELECT` grants. */
  readonly insertion: "STITCHED" | "GUIDED" | null
}

export const UNSTATED: SessionSettings = { reporting: null, adSignaling: null, suppression: null, overlayAvails: null, insertion: null }

/** The delivery a session plays: its schedule's, or under `PLAYER_SELECT` the insertion its initialization asked. */
export const deliveryOf = ({ delivery, insertionMode }: Delivered, insertion: SessionSettings["insertion"]): Delivered["delivery"] => {
  if (insertionMode === "STITCHED_ONLY" || insertion === null) return delivery
  return insertion === "GUIDED" ? "interstitial-list" : "spliced"
}

/** RFC 8216bis Appendix D: the playback session an HLS client names on every interstitial asset request. */
const PRIMARY_ID_PARAM = "_HLS_primary_id"

const NO_STORE = { "cache-control": "no-store" }

/** A live session's edge at its first request, and where its pre-roll starts, both epoch seconds. */
interface Joined {
  readonly edge: number
  readonly preRoll: number
}

const isManifest = (file: string | undefined) => file === MANIFESTS.hls || file === MANIFESTS.dash

/** MediaTailor's `availSuppression` `mode`, `value` (`HH:MM:SS`, whole seconds) and `fillPolicy`, from a session initialization's body or its `aws.availSuppression*` query; all absent states none. */
const suppressionOf = (mode: Json | undefined, value: Json | undefined, fillPolicy: Json | undefined): Result<AvailSuppression | null, string> => {
  if (mode === undefined && value === undefined && fillPolicy === undefined) return { ok: true, value: null }
  if (mode === "OFF") return { ok: true, value: NO_SUPPRESSION }
  const seconds = isText(value) && !value.includes(".") ? clockOf(value) : null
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

/** MediaTailor's `{ enabled }` switch, or the bare string, as `"true"` or `"false"`; `null` when unstated. */
const enabledOf = (stated: Json, name: string): Result<boolean | null, string> => {
  const enabled = isRecord(stated) ? stated.enabled : stated
  if (enabled === null) return { ok: true, value: null }
  return enabled === "true" || enabled === "false" ? { ok: true, value: enabled === "true" } : { ok: false, error: `${name}.enabled is neither "true" nor "false"` }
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
  const signaling = enabledOf(adSignaling, "adSignaling")
  if (!signaling.ok) return signaling
  const overlays = enabledOf(overlayAvails, "overlayAvails")
  if (!overlays.ok) return overlays
  if (!isRecord(availSuppression)) return { ok: false, error: "availSuppression is not an object" }
  const suppression = suppressionOf(availSuppression.mode, availSuppression.value, availSuppression.fillPolicy)
  if (!suppression.ok) return suppression
  const insertion = insertionOf(insertionMode)
  if (!insertion.ok) return insertion
  if (!isRecord(adsParams) || !Object.values(adsParams).every(isText)) return { ok: false, error: "adsParams is not an object of strings" }
  if (reportingMode !== null && reportingMode !== "client" && reportingMode !== "server") return { ok: false, error: "reportingMode is neither client nor server" }
  /** SAFETY: every value was checked to be a string above. */
  return { ok: true, value: { adsParams: adsParams as Readonly<Record<string, string>>, reporting: reportingMode, adSignaling: signaling.value, suppression: suppression.value, overlayAvails: overlays.value, insertion: insertion.value } }
}

export interface SessionEndpoints {
  /** Where the origin's streams are served, absolute and ending in `/`. */
  readonly origin: string
  readonly trackingOrigin: string
  readonly sessionIds: "client" | "minted"
  readonly sessionsKept: number
  /**
   * The asset list of a pending server-guided break `id`, decided for `session` and `viewer`; `undefined` when no such
   * break is pending.
   */
  readonly assetListOf: (id: string, session: string | null, viewer: Viewer, signal: AbortSignal) => Promise<string | undefined>
}

type Handler = (request: Request) => Promise<Response>

/** The viewer sessions one instance remembers, and MediaTailor's session endpoints over them. */
export interface Sessions {
  readonly isSession: (session: string) => boolean
  readonly viewerOf: (session: string | null, viewer: Viewer) => Viewer
  readonly settingsOf: (session: string | null) => SessionSettings
  readonly joinOf: (session: string, request: BreakRequest, edge: number) => Joined
  readonly track: (session: string, name: string, tracked: ReadonlyArray<Beacon>) => void
  readonly beaconsOf: (session: string, name: string) => ReadonlyArray<Beacon> | undefined
  readonly record: (session: string, live: boolean, key: string, tracked: TrackedBreak) => void
  readonly tracking: Handler
  readonly sessionInit: Handler
  readonly assetList: Handler
  readonly implicitSessions: (handler: Handler) => Handler
}

/**
 * Each viewer session one instance remembers, `sessionsKept` of them: the ids it minted with their settings, who each
 * is, where a live one joined, the breaks each was served and the beacons the origin sends as it plays each ad stream;
 * and MediaTailor's session endpoints over them on the fetch contract. @internal
 */
export const sessionsOf = ({ assetListOf, origin, sessionIds, sessionsKept, trackingOrigin }: SessionEndpoints): Sessions => {
  const minted = new Bounded<string, SessionSettings>({ capacity: sessionsKept })
  const viewers = new Bounded<string, Viewer>({ capacity: sessionsKept })
  const served = new Bounded<string, { readonly live: boolean; readonly breaks: Map<string, TrackedBreak> }>({ capacity: sessionsKept })
  const joined = new Bounded<string, Joined>({ capacity: sessionsKept })
  const beacons = new Bounded<string, Map<string, ReadonlyArray<Beacon>>>({ capacity: sessionsKept })
  const mint = (settings: SessionSettings) => {
    const id = hexOf(crypto.getRandomValues(new Uint8Array(16)))
    minted.set(id, settings)
    return id
  }
  const isSession = (session: string) => sessionIds === "client" || minted.has(session)
  /** Who a session is, read from the request that first named it: MediaTailor's session initialization. */
  const viewerOf = (session: string | null, viewer: Viewer) => {
    if (session === null) return viewer
    const seen = viewers.get(session)
    if (seen !== undefined) return seen
    viewers.set(session, viewer)
    return viewer
  }
  return {
    isSession,
    viewerOf,
    settingsOf: (session: string | null) => (session === null ? undefined : minted.get(session)) ?? UNSTATED,
    joinOf: (session: string, { boundaries }: BreakRequest, edge: number) => {
      const known = joined.get(session)
      if (known !== undefined) return known
      const join = { edge, preRoll: boundaries.at(-PRE_ROLL_SEGMENTS) ?? boundaries[0] ?? edge }
      joined.set(session, join)
      return join
    },
    track: (session: string, name: string, tracked: ReadonlyArray<Beacon>) => void beacons.set(session, (beacons.get(session) ?? new Map()).set(name, tracked)),
    beaconsOf: (session: string, name: string) => beacons.get(session)?.get(name),
    record: (session: string, live: boolean, key: string, tracked: TrackedBreak) => {
      const kept = served.get(session) ?? { live, breaks: new Map<string, TrackedBreak>() }
      kept.breaks.set(key, tracked)
      served.set(session, kept)
    },
    tracking: async (request: Request) => {
      const session = decodedUri(new URL(request.url).pathname.split("/").at(-1)!)
      const known = session !== undefined && isSession(session)
      if (!known && sessionIds === "minted") return new Response(null, { status: 404, headers: NO_STORE })
      const kept = known ? served.get(session) : undefined
      const body = kept === undefined ? trackingOf([], false) : trackingOf([...kept.breaks.values()], kept.live)
      return Response.json(body, { headers: NO_STORE })
    },
    sessionInit: async (request: Request) => {
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
      const [stream, file] = new URL(request.url).pathname.split("/").slice(-2).map(decodedUri)
      if (stream === undefined || stream === "" || !isManifest(file)) return new Response(null, { status: 404 })
      const init = initOf(await request.text())
      if (!init.ok) return Response.json({ error: init.error }, { status: 400 })
      const session = mint(init.value)
      const query = new URLSearchParams([[SESSION_PARAM, session], ...Object.entries(init.value.adsParams).map(([name, value]) => [`${PLAYER_PARAM_PREFIX}${name}`, value])])
      return Response.json({
        manifestUrl: `${origin}${encodeURIComponent(stream)}/${file}?${query.toString()}`,
        trackingUrl: `${trackingOrigin}${session}`
      }, { headers: NO_STORE })
    },
    assetList: async (request: Request) => {
      const url = new URL(request.url)
      const named = url.searchParams.get(SESSION_PARAM) ?? url.searchParams.get(PRIMARY_ID_PARAM)
      const session = named !== null && isSession(named) ? named : null
      const listed = await assetListOf(decodedUri(url.pathname.split("/").at(-1)!) ?? "", session, viewerOfHeaders(request.headers), request.signal)
      if (listed === undefined) return new Response(null, { status: 404, headers: NO_STORE })
      return new Response(listed, { headers: { "content-type": "application/json", ...NO_STORE } })
    },
    implicitSessions: (handler: (request: Request) => Promise<Response>) => async (request: Request) => {
      const url = new URL(request.url)
      if (url.searchParams.has(SESSION_PARAM) || !isManifest(url.pathname.split("/").at(-1))) return await handler(request)
      const settings = queriedOf(url.searchParams)
      if (!settings.ok) return Response.json({ error: settings.error }, { status: 400, headers: NO_STORE })
      url.searchParams.set(SESSION_PARAM, mint(settings.value))
      const response = await handler(new Request(url, request))
      const headers = new Headers(response.headers)
      headers.set("cache-control", "private, no-store")
      headers.delete("etag")
      return new Response(response.body, { status: response.status, headers })
    }
  }
}
