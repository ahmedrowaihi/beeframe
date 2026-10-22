import { VAST_TIME_PRECISION } from "./Vast.ts"

/**
 * One ad opportunity: `duration` seconds of the stream from `at` replaced, or `0` to insert into a finished stream.
 * `variables` fill its tag's `[name]`s and are what a prefetch's `availMatching` compares, such as the `scte.*` of the
 * cue that marks it (`scteVariablesOf`).
 */
export interface Avail {
  readonly at: number
  readonly duration: number
  /** The VAST ad tag requested for it. */
  readonly vast: string
  readonly variables: Readonly<Record<string, string>>
}

/** The media files played before and after every break that has an ad, conformed like any creative; `null` for none. */
export interface Bumpers {
  readonly start: string | null
  readonly end: string | null
}

export const NO_BUMPERS: Bumpers = { start: null, end: null }

/**
 * Which live breaks a session joining at its live edge leaves unfilled, as MediaTailor's AvailSuppression, `value`
 * seconds from that edge: `BEHIND_LIVE_EDGE` each break starting on or before `value` behind it; `AFTER_LIVE_EDGE`
 * each starting on or before `value` after it, or with `PARTIAL_AVAIL` the part of a break past that.
 */
export type AvailSuppression =
  | { readonly mode: "OFF" }
  | { readonly mode: "BEHIND_LIVE_EDGE"; readonly value: number }
  | { readonly mode: "AFTER_LIVE_EDGE"; readonly value: number; readonly fillPolicy: "PARTIAL_AVAIL" | "FULL_AVAIL_ONLY" }

export const NO_SUPPRESSION: AvailSuppression = { mode: "OFF" }

/** An ad a session joining a live stream plays first, as MediaTailor's LivePreRollConfiguration: its tag and the most seconds it fills. */
export interface PreRoll {
  readonly vast: string
  readonly maxDuration: number
}

/** Epoch seconds, both ends included. */
export interface Window {
  readonly start: number
  readonly end: number
}

/**
 * A session's ads decided ahead, as MediaTailor's PrefetchSchedule: asked of `vast` when a request of the session falls
 * in `retrieval`, and played by the first avail starting in `consumption` whose `variables` hold every `availMatching`.
 * A matching avail waits while its prefetch may still be retrieved, and is filled from its own tag once it no longer can.
 */
export interface Prefetch {
  readonly retrieval: Window
  readonly consumption: Window
  readonly vast: string
  readonly availMatching: ReadonlyArray<{ readonly variable: string; readonly value: string }>
}

/** MediaTailor's RECURRING prefetch: from `start` to `end`, a retrieval at `start` and `delayAfterAvailEnd` after each avail ends, each kept `retrievedAdExpiration` seconds. */
export interface RecurringPrefetch {
  readonly start: number
  readonly end: number
  readonly delayAfterAvailEnd: number
  readonly retrievedAdExpiration: number
  readonly vast: string
  readonly availMatching: Prefetch["availMatching"]
}

/**
 * How the ad decision request is made, as MediaTailor's `AdDecisionServerConfiguration.HttpRequest`: its method, the
 * headers it sends, and a POST's `body`, each `{{name}}` in a header or the body filled with the variable a tag's
 * `[name]` is (`filledRequestOf`), JSON-escaped in a body whose `Content-Type` is JSON; `gzip` compresses a POST's body.
 */
export interface AdsRequest {
  readonly method: "GET" | "POST"
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | null
  readonly compression: "none" | "gzip"
}

/** A plain GET of the tag, as MediaTailor's default. */
export const GET_ADS_REQUEST: AdsRequest = { method: "GET", headers: {}, body: null, compression: "none" }

const templatedOf = (template: string, variables: Readonly<Record<string, string | number>>, json: boolean) =>
  template.replaceAll(/\{\{([\w.-]+)\}\}/g, (_, name: string) => {
    const value = variables[name]
    const text = value === undefined ? "" : String(value)
    return json ? JSON.stringify(text).slice(1, -1) : text
  })

/** `request` with each `{{name}}` of its headers and body filled from `variables`, an unknown one by nothing. */
export const filledRequestOf = (request: AdsRequest, variables: Readonly<Record<string, string | number>>): AdsRequest => {
  const json = Object.entries(request.headers).some(([name, value]) => name.toLowerCase() === "content-type" && value.includes("json"))
  return {
    ...request,
    headers: Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, templatedOf(value, variables, false)])),
    body: request.body === null ? null : templatedOf(request.body, variables, json)
  }
}

/** `spliced` stitches the ads into the stream's segments; `interstitial-list` announces them as an HLS Interstitial's asset list. */
export interface Delivered {
  readonly delivery: "spliced" | "interstitial-list"
  /** `client` leaves a spliced ad's beacons to the player, which reads them from `tracking`; `server` has the origin send them. */
  readonly reporting: "server" | "client"
  readonly bumpers: Bumpers
  /** MediaTailor's ad ID decoration: each spliced ad stated as SVTA2053-2 Ad Creative Signaling, an HLS `EXT-X-DATERANGE` and an MPD Event over its seconds. */
  readonly adSignaling: boolean
  /** How the VMAP or each avail's tag is requested; `GET_ADS_REQUEST`. A Wrapper's tag and a prefetch's are a plain GET. */
  readonly adsRequest: AdsRequest
  /**
   * `transcode` conforms each creative's progressive or Mezzanine file to the ladder; `none` plays its HLS streaming
   * file as it is, already packaged to the stream's ladder and segment length (MediaTailor's
   * `StreamingMediaFileConditioning`), and an ad without one plays nothing. Bumpers and the slate are conformed either way.
   */
  readonly conditioning: "transcode" | "none"
  /**
   * MediaTailor's `InsertionMode`: `STITCHED_ONLY` plays `delivery` for every session; `PLAYER_SELECT` lets a session's
   * initialization choose, its `insertionMode` (or `aws.insertionMode`) `GUIDED` playing `interstitial-list` and
   * `STITCHED` playing `spliced`, one that chooses neither playing `delivery`.
   */
  readonly insertionMode: "STITCHED_ONLY" | "PLAYER_SELECT"
}

/** Avails a deployment knows of — a live stream's splice points — each filled from a VAST tag. */
export interface AvailSchedule extends Delivered {
  readonly avails: ReadonlyArray<Avail>
  /** The most seconds a replacing break may fall short of its avail and still play its ads, else its content plays; `null` for no bound. */
  readonly personalizationThreshold: number | null
  readonly suppression: AvailSuppression
  readonly preRoll: PreRoll | null
  readonly prefetches: ReadonlyArray<Prefetch>
  /**
   * The media file a spliced avail's seconds its ads leave unfilled play instead of the content, conformed like a
   * creative and looped, as MediaTailor's slate: the whole avail when no ad plays, nothing when the ads fall more than
   * `personalizationThreshold` short, and never under a pre-roll. `null` plays the content.
   */
  readonly slate: string | null
}

/** How a stream's ads are decided: one VMAP for a finished stream, which places its own breaks, or the avails the deployment knows of. */
export type AdSchedule = (Delivered & { readonly vmap: string }) | AvailSchedule

export const SCHEDULE_DEFAULTS = { reporting: "server", bumpers: NO_BUMPERS, adsRequest: GET_ADS_REQUEST, conditioning: "transcode", adSignaling: false, insertionMode: "STITCHED_ONLY" } satisfies Partial<Delivered>

export const AVAIL_SCHEDULE_DEFAULTS = {
  ...SCHEDULE_DEFAULTS,
  personalizationThreshold: null,
  suppression: NO_SUPPRESSION,
  preRoll: null,
  prefetches: [],
  slate: null
} satisfies Partial<AvailSchedule>

/** MediaTailor's HLS pre-roll starts `2 × EXT-X-TARGETDURATION` behind the live edge, where a player starts. */
export const PRE_ROLL_SEGMENTS = 2

/** The prefetches a recurring schedule makes of the avails listed so far, each played by the next avail after it. */
export const recurringPrefetchesOf = (recurring: RecurringPrefetch, avails: ReadonlyArray<Avail>): ReadonlyArray<Prefetch> => {
  const ends = avails.map(({ at, duration }) => at + duration + recurring.delayAfterAvailEnd)
  return [recurring.start, ...ends].filter((at) => at >= recurring.start && at < recurring.end).sort((a, b) => a - b).map((at) => ({
    retrieval: { start: at, end: Math.min(at + recurring.retrievedAdExpiration, recurring.end) },
    consumption: { start: at, end: at + recurring.retrievedAdExpiration },
    vast: recurring.vast,
    availMatching: recurring.availMatching
  }))
}

/** The part of `avail` a session that joined at epoch second `join` fills under `suppression`, or `null` for none of it. */
export const unsuppressedOf = (avail: Avail, suppression: AvailSuppression, join: number): Avail | null => {
  if (suppression.mode === "OFF") return avail
  if (suppression.mode === "BEHIND_LIVE_EDGE") return avail.at <= join - suppression.value ? null : avail
  const until = join + suppression.value
  if (avail.at > until) return avail
  const end = avail.at + avail.duration
  return suppression.fillPolicy === "PARTIAL_AVAIL" && end > until ? { ...avail, at: until, duration: end - until } : null
}

/** Whether a break replacing `replaces` seconds with `filled` seconds of ads plays them under `threshold`: an inserted break always does. */
export const personalizedOf = (replaces: number, filled: number, threshold: number | null): boolean =>
  threshold === null || replaces === 0 || replaces - filled <= threshold + VAST_TIME_PRECISION

/** Whether `seconds` falls in `window`, both ends included. */
export const within = ({ end, start }: Window, seconds: number): boolean => seconds >= start && seconds <= end

/** Whether `prefetch` may play in `avail`: it starts in the prefetch's consumption window and its variables hold every `availMatching`. */
export const consumes = (prefetch: Prefetch, avail: Avail): boolean =>
  within(prefetch.consumption, avail.at) && prefetch.availMatching.every(({ value, variable }) => avail.variables[variable] === value)
