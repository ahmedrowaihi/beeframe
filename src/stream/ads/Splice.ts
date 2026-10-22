import { round3, sum } from "beeframe/base/Numbers"
import { base64Of } from "beeframe/base/Bytes"
import { landingOf } from "beeframe/breaks/Domain"
import { assetListOf } from "beeframe/breaks/HlsStitch"
import type { BreakPlan } from "beeframe/breaks/Plan"
import type { Beacon, BreakRequest, PlannedBreak } from "beeframe/packager/Breaks"
import { MANIFESTS, SERVE_NAMING } from "beeframe/packager/Manifest"
import { SESSION_PARAM } from "beeframe/packager/serve/Request"
import { type Conformed, wholeSegmentsOf } from "./Conform.ts"
import type { Delivered } from "./Schedule.ts"
import { adStartsOf, overlayAdIdOf, overlayJsonOf } from "./Tracking.ts"
import { type Overlay, type ResolvedAd, signalingOf, trackedEventsOf, VAST_TIME_PRECISION } from "./Vast.ts"

/** The stream name a conformed ad is served under: `~ad-<creative>.<break ms>.<place in pod>`. */
export const AD_STREAM = "~ad-"

/** One break of a decision: where it plays, the seconds it replaces (`0` inserts), its ads, the slate after them and its overlays. */
export interface Break<Ad> {
  readonly at: number
  readonly duration: number
  readonly ads: ReadonlyArray<Ad>
  readonly slate: Ad | null
  readonly overlays: ReadonlyArray<Overlay>
  readonly breakStart: ReadonlyArray<string>
  readonly breakEnd: ReadonlyArray<string>
}

export type Placed = Break<Conformed>

/**
 * The beacons an ad stitcher sends for an ad as the viewer reaches each point of it (VAST 4.3 1.1.2, 2.3.4):
 * every `<Impression>` together with `start`, then each quartile and `progress` offset, in the order they play.
 */
export const beaconsOf = (ad: ResolvedAd): ReadonlyArray<Beacon> =>
  trackedEventsOf(ad).map(({ at, urls }) => ({ at, urls })).sort((a, b) => a.at - b.at)

/** How a decision's breaks are written as the stream's `PlannedBreak`s: where its ads are served, and where each session's beacons are kept. */
export interface Splicing {
  /** Where this origin's streams are served, absolute and ending in `/`. */
  readonly origin: string
  readonly segmentSeconds: number
  /** Keeps the beacons the origin sends as `session` plays the ad stream `name`. */
  readonly track: (session: string, name: string, beacons: ReadonlyArray<Beacon>) => void
}

const base64OfText = (text: string) => base64Of(new TextEncoder().encode(text))

/** @internal */
export const planOf = (at: number, duration: number, delivery: BreakPlan["delivery"]): BreakPlan => ({
  at,
  every: null,
  duration,
  delivery,
  signal: "none",
  scte35: { command: "time_signal", hls: [] }
})

/** Where an inserted break lands on a finished stream: the first segment starting at or after its second, as the splice places it, else the stream's end. */
export const landedOf = (at: number, { boundaries, duration }: BreakRequest) => {
  const landed = boundaries[landingOf(boundaries, at)]
  if (landed !== undefined) return landed
  return duration === null ? at : duration
}

const nameOf = (placed: Placed, { key }: Conformed, place: number) => `${AD_STREAM}${key}.${Math.round(placed.at * 1000)}.${place}`

/** The creative key an ad stream `name` (`nameOf`'s) is served from; `undefined` for a stream that is no ad's. */
export const adKeyOf = (name: string) => (name.startsWith(AD_STREAM) ? name.slice(AD_STREAM.length).split(".")[0] : undefined)

const trackedFor = ({ track }: Splicing, session: string, placed: Placed, conformed: Conformed, place: number) =>
  track(session, nameOf(placed, conformed, place), [
    ...(place === 0 ? [{ at: 0, urls: placed.breakStart }] : []),
    ...beaconsOf(conformed.ad),
    ...(place === placed.ads.length - 1 ? [{ at: conformed.ad.duration, urls: placed.breakEnd }] : [])
  ].filter(({ urls }) => urls.length > 0))

/** A break's ads spliced into the request's rendition, a slate pass filling what they leave of a replacing break, and each ad's creative signalling. */
export const splicedFor = (splicing: Splicing, request: BreakRequest, placed: Placed, { adSignaling, reporting }: Delivered): ReadonlyArray<PlannedBreak> => {
  const { origin, segmentSeconds } = splicing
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
  const starts = adStartsOf(placed.ads)
  const signals: Array<PlannedBreak> = []
  const ads = placed.ads.flatMap((conformed, place) => {
    const at = placed.at + (placed.duration === 0 ? 0 : starts[place]!)
    const plays = (placed.duration === 0 ? landedOf(placed.at, request) : placed.at) + starts[place]!
    const pieces = pieceOf(conformed, place, at, wholeSegmentsOf(conformed.ad.duration, segmentSeconds))
    if (pieces.length > 0 && request.session !== null && reporting === "server") trackedFor(splicing, request.session, placed, conformed, place)
    const signaling = signalingFor(conformed)
    if (pieces.length > 0 && signaling !== undefined) signals.push({ asset: signaling, plan: planOf(plays, conformed.ad.duration, "creative-signaling") })
    return pieces
  })
  const { slate } = placed
  let offset = sum(placed.ads.map(({ ad }) => ad.duration))
  const pass = slate === null ? 0 : wholeSegmentsOf(slate.ad.duration, segmentSeconds)
  const passes: Array<PlannedBreak> = []
  for (let left = Math.round((placed.duration - offset) / segmentSeconds); slate !== null && left > 0; left -= pass) {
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
export const assetListFor = (splicing: Splicing, request: BreakRequest, placed: Placed, reporting: Delivered["reporting"]) => {
  const { session } = request
  const reports = session === null ? "client" : reporting
  const query = session === null || reports === "client" ? "" : `?${SESSION_PARAM}=${encodeURIComponent(session)}`
  const starts = adStartsOf(placed.ads)
  return assetListOf(placed.ads.map((conformed, place) => {
    if (session !== null && reports === "server") trackedFor(splicing, session, placed, conformed, place)
    return {
      uri: `${splicing.origin}${nameOf(placed, conformed, place)}/${MANIFESTS.hls}${query}`,
      seconds: conformed.ad.duration,
      "X-AD-CREATIVE-SIGNALING": signalingOf(conformed.ad, starts[place]!, reports)
    }
  }), "number")
}

/** A break announced as an interstitial whose asset list is written into the playlist as a `data:` URI. */
export const listedFor = (splicing: Splicing, request: BreakRequest, placed: Placed, reporting: Delivered["reporting"]): ReadonlyArray<PlannedBreak> => {
  if (placed.ads.length === 0) return []
  const plan = planOf(placed.at, placed.duration, "interstitial-list")
  return [{ asset: `data:application/json;base64,${base64OfText(assetListFor(splicing, request, placed, reporting))}`, plan }]
}

/** How long a break's overlays show: the longest `minSuggestedDuration` they state, else the break's own seconds. */
export const overlaySecondsOf = (placed: Placed) => {
  const suggested = placed.overlays.flatMap(({ nonLinears }) => nonLinears.flatMap(({ minSuggestedDuration }) => minSuggestedDuration ?? []))
  return suggested.length === 0 ? placed.duration : Math.max(...suggested)
}

export const overlaidFor = (placed: Placed): ReadonlyArray<PlannedBreak> => {
  if (placed.overlays.length === 0) return []
  const overlays = placed.overlays.map((overlay, place) => overlayJsonOf(overlay, 0, overlayAdIdOf(placed.at, place)))
  return [{
    asset: `data:application/json;base64,${base64OfText(JSON.stringify({ OVERLAYS: overlays }))}`,
    plan: planOf(placed.at, round3(overlaySecondsOf(placed)), "overlay")
  }]
}

/** The break cut to `seconds` when a live avail returns early: the ads that end by then, the slate filling the rest. */
export const returnedOf = (placed: Placed, seconds: number): Placed => {
  const starts = adStartsOf(placed.ads)
  const ads = placed.ads.filter(({ ad }, place) => starts[place]! + ad.duration <= seconds + VAST_TIME_PRECISION)
  return { ...placed, duration: seconds, ads: ads.some(({ bumper }) => !bumper) ? ads : [] }
}
