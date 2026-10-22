import { round3, sum } from "beeframe/base/Numbers"
import { type NonLinear, type Overlay, type ResolvedAd, trackedEventsOf } from "./Vast.ts"
import { isoDurationOf, overlayIdOf } from "beeframe/breaks/Domain"

/** One break a session was served, as its tracking reports it: where it plays, what of the stream it replaces, its ads and overlays. */
export interface TrackedBreak {
  /** Seconds into a finished stream, before any inserted break; epoch seconds on a live one. Its ids are of this second. */
  readonly at: number
  /** Where it plays on the same timeline: `at`, or the segment boundary an inserted break lands on. */
  readonly landed: number
  /** Seconds of the stream it replaces; `0` inserts into a finished stream. */
  readonly replaces: number
  /** In the order they play; a bumper takes its seconds of the break and reports nothing. */
  readonly ads: ReadonlyArray<{ readonly ad: ResolvedAd; readonly bumper: boolean }>
  readonly overlays: ReadonlyArray<Overlay>
  /** How long its overlays show. */
  readonly overlaySeconds: number
  readonly breakStart: ReadonlyArray<string>
  readonly breakEnd: ReadonlyArray<string>
}

const startOf = (seconds: number) => ({ startTime: isoDurationOf(seconds), startTimeInSeconds: round3(seconds) })

const lastingOf = (seconds: number) => ({ duration: isoDurationOf(seconds), durationInSeconds: round3(seconds) })

const eventOf = (type: string, urls: ReadonlyArray<string>, start: number, id: string) => ({
  eventId: id,
  eventType: type,
  beaconUrls: urls,
  ...startOf(start),
  ...lastingOf(0)
})

/** A non-linear creative as the player that renders it reads it: MediaTailor's `nonLinearAds` member. */
const nonLinearJsonOf = ({ clickThrough, clickTracking, height, id, minSuggestedDuration, resource, width }: NonLinear) => ({
  id: id ?? "",
  width,
  height,
  minSuggestedDuration: minSuggestedDuration === null ? null : isoDurationOf(minSuggestedDuration),
  staticResource: resource.kind === "static" ? resource.content : "",
  staticResourceCreativeType: resource.kind === "static" ? resource.creativeType ?? "" : "",
  iFrameResource: resource.kind === "iframe" ? resource.content : "",
  htmlResource: resource.kind === "html" ? resource.content : "",
  nonLinearClickThrough: clickThrough ?? "",
  nonLinearClickTracking: clickTracking
})

/** An overlay's impression and tracking events, all sent as it shows. */
const overlayEventsOf = (overlay: Overlay, start: number, id: string) => [
  ...(overlay.impressions.length === 0 ? [] : [eventOf("impression", overlay.impressions, start, `${id}.0`)]),
  ...overlay.tracking.map(({ event, url }, at) => eventOf(event, [url], start, `${id}.${at + 1}`))
]

/** @internal */
export const overlayAdIdOf = (at: number, place: number) => `${overlayIdOf(at)}.overlay.${place}`

/** An overlay as the player renders and reports it: MediaTailor's `nonLinearAdsList` member. */
export const overlayJsonOf = (overlay: Overlay, start: number, id: string) => ({
  adId: id,
  vastAdId: overlay.id ?? "",
  adSystem: overlay.adSystem ?? "",
  nonLinearAds: overlay.nonLinears.map(nonLinearJsonOf),
  trackingEvents: overlayEventsOf(overlay, start, id)
})

const adJsonOf = (ad: ResolvedAd, start: number, id: string) => ({
  adId: id,
  vastAdId: ad.id ?? "",
  adSystem: ad.adSystem ?? "",
  adTitle: ad.adTitle ?? "",
  creativeId: ad.universalAdId ?? "",
  creativeSequence: ad.sequence === null ? "" : String(ad.sequence),
  ...startOf(start),
  ...lastingOf(ad.duration),
  mediaFiles: {
    mediaFilesList: ad.mediaFiles.filter(({ mezzanine }) => !mezzanine).map((file) => ({
      mediaFileUri: file.url,
      delivery: file.delivery ?? "",
      mediaType: file.type ?? "",
      width: String(file.width),
      height: String(file.height),
      apiFramework: file.apiFramework ?? ""
    })),
    mezzanine: ad.mediaFiles.find(({ mezzanine }) => mezzanine)?.url ?? ""
  },
  trackingEvents: [
    ...trackedEventsOf(ad).map(({ at, type, urls }, place) => eventOf(type, urls, start + at, `${id}.${place}`)),
    ...clicksOf(ad).map(({ type, urls }) => eventOf(type, urls, start, `${id}.${type}`))
  ],
  adParameters: ad.extras.adParameters,
  skipOffset: ad.extras.skipOffset === "" ? null : ad.extras.skipOffset,
  adVerifications: ad.extras.adVerifications,
  companionAds: ad.extras.companionAds.map(({ trackingEvents, ...companion }) => ({
    ...companion,
    trackingEvents: trackingEvents.map(({ event, uri }) => ({ eventType: event, beaconUrls: [uri] }))
  })),
  icons: ad.extras.icons,
  extensions: ad.extras.extensions
})

/** A Linear ad's click-through and click-tracking URLs, which MediaTailor lists among its tracking events at the ad's start. */
const clicksOf = ({ extras: { videoClicks } }: ResolvedAd) => [
  ...(videoClicks.clickThrough === "" ? [] : [{ type: "clickThrough", urls: [videoClicks.clickThrough] }]),
  ...(videoClicks.clickTracking.length === 0 ? [] : [{ type: "clickTracking", urls: videoClicks.clickTracking }])
]

const playedOf = ({ ads }: TrackedBreak) => sum(ads.map(({ ad }) => ad.duration))

/**
 * A session's breaks as MediaTailor's client-side tracking API reports them (`GET /v1/tracking/<session>`): each avail with
 * its ads and their beacons, `startTimeInSeconds` on the session's playback timeline — seconds into a finished stream with
 * every inserted break before it counted, epoch seconds on a live one, whose `dateTime` it is — and each break's overlays
 * under `nonLinearAvails`. It is the same tracking an interstitial's `X-AD-CREATIVE-SIGNALING` carries, for a player
 * that sends its own beacons.
 */
export const trackingOf = (breaks: ReadonlyArray<TrackedBreak>, live: boolean) => {
  const ordered = [...breaks].sort((a, b) => a.landed - b.landed)
  let inserted = 0
  const placed = ordered.map((each) => {
    const start = each.landed + inserted
    if (!live && each.replaces === 0) inserted += playedOf(each)
    return { each, start, id: String(overlayIdOf(each.at)) }
  })
  const dated = (start: number) => ({ dateTime: live ? new Date(Math.round(start * 1000)).toISOString() : null })
  return {
    avails: placed.filter(({ each }) => each.ads.some(({ bumper }) => !bumper)).map(({ each, id, start }) => {
      let offset = start
      const ads = each.ads.flatMap(({ ad, bumper }, place) => {
        const at = offset
        offset += ad.duration
        return bumper ? [] : [{ ...adJsonOf(ad, at, `${id}.${place}`), ...dated(at) }]
      })
      return {
        availId: id,
        ...startOf(start),
        ...lastingOf(playedOf(each)),
        ...dated(start),
        adBreakTrackingEvents: [
          ...(each.breakStart.length === 0 ? [] : [eventOf("breakStart", each.breakStart, start, `${id}.start`)]),
          ...(each.breakEnd.length === 0 ? [] : [eventOf("breakEnd", each.breakEnd, offset, `${id}.end`)])
        ],
        ads
      }
    }),
    nonLinearAvails: placed.filter(({ each }) => each.overlays.length > 0).map(({ each, id, start }) => ({
      availId: id,
      ...startOf(start),
      ...lastingOf(each.overlaySeconds),
      ...dated(start),
      nonLinearAdsList: each.overlays.map((overlay, place) => overlayJsonOf(overlay, start, overlayAdIdOf(each.at, place)))
    })),
    nextToken: null
  }
}
