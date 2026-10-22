import { round3 } from "beeframe/base/Numbers"
import type { FilterSpec } from "beeframe/ladder/Ladder"
import { hasControl, type RequestedFile } from "./Route.ts"
import type { Viewer } from "../Breaks.ts"

/**
 * What the request carries beyond its URL: a conditional, a byte range and its `If-Range`, and who a tracking beacon is
 * sent on behalf of.
 * @internal
 */
export interface RequestHeaders {
  readonly ifNoneMatch?: string | undefined
  readonly range?: string | undefined
  readonly ifRange?: string | undefined
  /** A beacon's `X-Device-User-Agent` (VAST 4.3 1.1.3). */
  readonly userAgent?: string | undefined
  /** The client address first in `X-Forwarded-For`, a beacon's `X-Device-IP`. */
  readonly forwardedFor?: string | undefined
  readonly referer?: string | undefined
  readonly acceptLanguage?: string | undefined
}

/** @internal */
export const requestHeadersOf = (headers: Readonly<Record<string, string | undefined>>): RequestHeaders => ({
  ifNoneMatch: headers["if-none-match"],
  range: headers.range,
  ifRange: headers["if-range"],
  userAgent: headers["user-agent"],
  forwardedFor: headers["x-forwarded-for"]?.split(",")[0]?.trim(),
  referer: headers.referer,
  acceptLanguage: headers["accept-language"]
})

/** @internal */
export const viewerOf = ({ acceptLanguage, forwardedFor, referer, userAgent }: RequestHeaders): Viewer => ({
  clientIp: forwardedFor ?? null,
  userAgent: userAgent ?? null,
  referer: referer ?? null,
  acceptLanguage: acceptLanguage ?? null
})

/** `?aws.manifestsettings=manifest_window_seconds:30;time_delay:10`, MediaPackage's time-shift settings, each `name:value`, joined by `;`. */
export const SETTINGS_PARAM = "aws.manifestsettings"
const WINDOW_SETTING = "manifest_window_seconds"
const DELAY_SETTING = "time_delay"
const CLIP_SETTING = "clip_start_time"
const SETTINGS = [WINDOW_SETTING, DELAY_SETTING, CLIP_SETTING, "start", "end"]

/**
 * The query parameter a viewer's playback session is named by. A
 * master playlist requested with one carries it into every playlist it lists, since a player resolves a
 * relative URI without the query it was given; the origin never invents one.
 */
export const SESSION_PARAM = "sessionId"

/**
 * What the query selects of the stream, on top of the path.
 * @internal
 */
export interface Selection {
  /** What `ServeOptions.filterOf` returned; `undefined` when it states none. */
  readonly filter: FilterSpec | undefined
  /** Seconds of the stream to serve, for startover and catch-up; `null` for all of it. */
  readonly window: { readonly start: number; readonly end: number } | null
  /** Seconds a live manifest lists back from the edge, `null` for the stream's own. A request may only narrow it. */
  readonly manifestSeconds: number | null
  /** MediaPackage's `time_delay`: seconds a live manifest lists behind the wall clock, `null` for the stream's own. A request may only lengthen it. */
  readonly delaySeconds: number | null
  /** MediaPackage's `clip_start_time`: epoch seconds before which a live manifest lists nothing, its window sliding as ever; `null` for none. */
  readonly clipStart: number | null
  /** The viewer's `SESSION_PARAM`, `null` when the request named none. */
  readonly session: string | null
  /** Each `playerParams.<name>` the query states, by name: what an ad tag's `[player_params.<name>]` is filled with. */
  readonly playerParams: Readonly<Record<string, string>>
  /** MediaPackage's `aws.drmsettings=exclude_session_keys`: an HLS master states no `EXT-X-SESSION-KEY`. */
  readonly excludeSessionKeys: boolean
}

/** @internal */
export const WHOLE_STREAM: Selection = { filter: undefined, window: null, manifestSeconds: null, delaySeconds: null, clipStart: null, session: null, playerParams: {}, excludeSessionKeys: false }

/** MediaPackage's query of DRM settings: `name[:value]` pairs joined by `;`, nothing case-sensitive. */
export const DRM_SETTINGS_PARAM = "aws.drmsettings"

const EXCLUDE_SESSION_KEYS = "exclude_session_keys"

const drmSettingsOf = (query: URLSearchParams): { readonly excludeSessionKeys: boolean } | { readonly error: string } => {
  const stated = query.getAll(DRM_SETTINGS_PARAM)
  if (stated.length > 1) return { error: `${DRM_SETTINGS_PARAM} is given more than once` }
  let excludeSessionKeys = false
  for (const pair of (stated[0] ?? "").split(";").map((each) => each.trim().toLowerCase()).filter((each) => each !== "")) {
    const [name, value = "true"] = pair.split(":").map((part) => part.trim())
    if (name !== EXCLUDE_SESSION_KEYS || (value !== "true" && value !== "false")) return { error: `${DRM_SETTINGS_PARAM} takes ${EXCLUDE_SESSION_KEYS}, or ${EXCLUDE_SESSION_KEYS}:true or :false, not "${pair}"` }
    excludeSessionKeys = value === "true"
  }
  return { excludeSessionKeys }
}

/** MediaTailor's query prefix for what the player states of itself, `playerParams.<name>=<value>`. */
export const PLAYER_PARAM_PREFIX = "playerParams."

/** How many player params one request may state: each is part of a master's and an ad decision's address. */
export const PLAYER_PARAMS_MAX = 16

const playerParamsOf = (query: URLSearchParams): { readonly params: Readonly<Record<string, string>> } | { readonly error: string } => {
  const stated = [...query].filter(([name]) => name.startsWith(PLAYER_PARAM_PREFIX))
  if (stated.length > PLAYER_PARAMS_MAX) return { error: `at most ${PLAYER_PARAMS_MAX} ${PLAYER_PARAM_PREFIX}<name> are taken, not ${stated.length}` }
  const refused = stated.find(([name, value]) => name.length - PLAYER_PARAM_PREFIX.length === 0 || !/^[\w.-]+$/.test(name) || value.length > SESSION_MAX || hasControl(value))
  if (refused !== undefined) return { error: `${refused[0]} is a word of letters, digits, '.', '-' or '_' and a value of at most ${SESSION_MAX} printable characters` }
  return { params: Object.fromEntries(stated.map(([name, value]) => [name.slice(PLAYER_PARAM_PREFIX.length), value])) }
}

/**
 * What the query selected, or why the origin cannot honour it.
 * @internal
 */
export type Selected =
  | { readonly selection: Selection; readonly error?: undefined }
  | { readonly selection?: undefined; readonly error: string }

const given = (value: string | null) => (value === null || value.trim() === "" ? null : value)

export const SESSION_MAX = 128

const sessionOf = (value: string | null) => {
  const session = given(value)
  return session === null || session.length > SESSION_MAX || hasControl(session) ? null : session
}

const WINDOW_START = "start"
const WINDOW_END = "end"

/**
 * The query a trim window is requested by, as `selectionOf` reads it back: an open end states none.
 * @internal
 */
export const windowQueryOf = ({ end, start }: NonNullable<Selection["window"]>) =>
  Number.isFinite(end) ? `${WINDOW_START}=${start}&${WINDOW_END}=${end}` : `${WINDOW_START}=${start}`

/**
 * A window belongs on a manifest or a media playlist, never a segment, which is one URL whichever window lists it.
 * `now` is a live stream's wall clock in epoch seconds, against which a negative bound is seconds before it, as
 * MediaTailor's channel time shift reads `?start=-3600`; `null` for a finished stream, which refuses one.
 * @internal
 */
export const selectionOf = (path: string, requested: RequestedFile, filter: FilterSpec | undefined, now: number | null): Selected => {
  const at = path.indexOf("?")
  const query = new URLSearchParams(at === -1 ? "" : path.slice(at + 1))
  const sessions = query.getAll(SESSION_PARAM)
  if (sessions.length > 1) return { error: `${SESSION_PARAM} is given more than once` }
  const session = sessionOf(sessions[0] ?? null)
  const stated = playerParamsOf(query)
  if ("error" in stated) return { error: stated.error }
  const playerParams = stated.params
  const drm = drmSettingsOf(query)
  if ("error" in drm) return { error: drm.error }
  const { excludeSessionKeys } = drm
  const read = settingsOf(query)
  if ("error" in read) return { error: read.error }
  const { settings } = read
  const manifestSeconds = secondsOf(settings.get(WINDOW_SETTING))
  if (manifestSeconds !== null && !(manifestSeconds > 0)) return { error: `${WINDOW_SETTING} is a positive number of seconds, not ${settings.get(WINDOW_SETTING)}` }
  const delaySeconds = secondsOf(settings.get(DELAY_SETTING))
  if (delaySeconds !== null && !(delaySeconds >= 0)) return { error: `${DELAY_SETTING} is a number of seconds of at least 0, not ${settings.get(DELAY_SETTING)}` }
  const twice = [WINDOW_START, WINDOW_END].find((name) => given(query.get(name)) !== null && settings.has(name))
  if (twice !== undefined) return { error: `${twice} is given more than once` }
  const boundOf = (name: string) => given(query.get(name)) ?? settings.get(name) ?? null
  const [start, end] = [boundOf(WINDOW_START), boundOf(WINDOW_END)]
  const clip = settings.get(CLIP_SETTING)
  if (clip !== undefined && (start !== null || end !== null)) return { error: `${CLIP_SETTING} cannot be combined with start or end` }
  const clipStart = clip === undefined ? null : epochOf(clip)
  if (clipStart !== null && !(clipStart >= 0)) return { error: `${CLIP_SETTING} is epoch seconds or an ISO 8601 time, not ${clip}` }
  const shifted = { filter, manifestSeconds, delaySeconds, clipStart, session, playerParams, excludeSessionKeys }
  if (start === null && end === null) return { selection: { ...shifted, window: null } }
  if (requested.kind !== "master" && requested.kind !== "mpd" && requested.kind !== "media") {
    return { error: `start and end belong on a manifest or a media playlist, not on a ${requested.kind} request` }
  }
  const window = {
    start: start === null ? 0 : boundAt(start, now),
    end: end === null ? Number.POSITIVE_INFINITY : boundAt(end, now)
  }
  if (!Number.isFinite(window.start) || window.start < 0 || !(window.end > window.start) || (end !== null && !Number.isFinite(window.end))) {
    return { error: `start and end are epoch seconds or ISO 8601 times with 0 <= start < end, not [${start ?? ""}, ${end ?? ""}]` }
  }
  return { selection: { ...shifted, window } }
}

/** Every `name:value` of `SETTINGS_PARAM`, its name lower-cased since MediaPackage reads queries in any case. */
const settingsOf = (query: URLSearchParams): { readonly settings: ReadonlyMap<string, string> } | { readonly error: string } => {
  const values = query.getAll(SETTINGS_PARAM)
  if (values.length > 1) return { error: `${SETTINGS_PARAM} is given more than once` }
  const settings = new Map<string, string>()
  for (const setting of (values[0] ?? "").split(";").filter((each) => each.trim() !== "")) {
    const at = setting.indexOf(":")
    const name = setting.slice(0, at).trim().toLowerCase()
    if (at === -1 || !SETTINGS.includes(name)) return { error: `${SETTINGS_PARAM} takes ${SETTINGS.map((each) => `${each}:<value>`).join(";")}, not ${setting}` }
    if (settings.has(name)) return { error: `${name} is given more than once` }
    settings.set(name, setting.slice(at + 1).trim())
  }
  return { settings }
}

const secondsOf = (value: string | undefined) => (value === undefined ? null : round3(Number(value)))

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/** Epoch seconds, or an ISO 8601 date and time with its zone, whose `+` a query sent unencoded reads as a space; `NaN` for neither. */
const epochOf = (value: string) => {
  if (/^\d+(\.\d+)?$/.test(value)) return round3(Number(value))
  const iso = value.replaceAll(" ", "+")
  return ISO_8601.test(iso) ? round3(Date.parse(iso) / 1000) : Number.NaN
}

const boundAt = (value: string, now: number | null) =>
  now !== null && /^-\d+(\.\d+)?$/.test(value) ? round3(now + Number(value)) : epochOf(value)

/**
 * The query a selection's time shift is requested by, as `selectionOf` reads it back: what a master carries onto each
 * playlist it lists, so a player's media playlists shift as its master did. `""` for none.
 * @internal
 */
export const timeShiftQueryOf = (selection: Selection): string => {
  const settings = [
    ...(selection.manifestSeconds === null ? [] : [`${WINDOW_SETTING}:${selection.manifestSeconds}`]),
    ...(selection.delaySeconds === null ? [] : [`${DELAY_SETTING}:${selection.delaySeconds}`]),
    ...(selection.clipStart === null ? [] : [`${CLIP_SETTING}:${selection.clipStart}`])
  ]
  return [
    ...(selection.window === null ? [] : [windowQueryOf(selection.window)]),
    ...(settings.length === 0 ? [] : [`${SETTINGS_PARAM}=${encodeURIComponent(settings.join(";"))}`])
  ].join("&")
}

/**
 * A master playlist whose every URI carries the viewer's session and player params, so each playlist the player
 * requests from it names them too.
 * @internal
 */
export const sessionCarried = (master: string, session: string, playerParams: Readonly<Record<string, string>>): string => {
  const query = [[SESSION_PARAM, session], ...Object.entries(playerParams).map(([name, value]) => [`${PLAYER_PARAM_PREFIX}${name}`, value])]
    .map(([name, value]) => `${name}=${encodeURIComponent(value!)}`)
    .join("&")
  const carried = (uri: string) => `${uri}${uri.includes("?") ? "&" : "?"}${query}`
  return master.split("\n").map((line) => {
    if (line.trim() === "") return line
    if (line.startsWith("#")) return line.replace(/URI="([^"]*)"/g, (_, uri: string) => `URI="${carried(uri)}"`)
    return line.endsWith("\r") ? `${carried(line.slice(0, -1))}\r` : carried(line)
  }).join("\n")
}
