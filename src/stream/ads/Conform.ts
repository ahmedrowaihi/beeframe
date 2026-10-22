import { Bounded } from "beeframe/base/Bounded"
import { sum } from "beeframe/base/Numbers"
import { hexOf } from "beeframe/base/Bytes"
import { type Fetch, fetchedOf } from "beeframe/packager/Fetch"
import { attempt, type Clock, type ErrorOf, type Gen, memo, TaggedError, timeout, tryWait, wait } from "beeframe/gen/Gen"
import { ALL_FORMATS, BufferSource, Input, type Target } from "mediabunny"
import { encode, type Rendition, spanOf } from "beeframe/encoder/Encode"
import type { HardwareAcceleration } from "beeframe/encoder/Coding"
import { idsOf, indexOf, type SegmentIndex } from "beeframe/packager/Engine"
import { PLAIN_WRITING } from "beeframe/packager/Progressive"
import { fileOver, SOURCE_CACHE_BYTES, type Stream } from "beeframe/packager/Stream"
import { feedOf } from "beeframe/packager/Upstream"
import type { AdsEvent } from "./Events.ts"
import type { Delivered } from "./Schedule.ts"
import { isVpaid, NO_EXTRAS, type ResolvedAd, sourceFileOf, streamingFileOf, VAST_ERROR } from "./Vast.ts"

/** An ad whose creative is conforming or conformed under `key`, before its index is read. */
export interface Prefetched {
  readonly ad: ResolvedAd
  readonly key: string
  readonly bumper: boolean
  /** A VPAID ad, `key` the slate that stands in for it: it plays no longer than one pass of the slate. */
  readonly vpaid: boolean
}

export interface Conformed extends Prefetched {
  readonly index: SegmentIndex
}

class ConformFailed extends TaggedError("ConformFailed")<{ readonly error: string }> {}

/** The whole segments an ad of `seconds` plays as, conformed with `wholeIntervals` at `segmentSeconds`: at least one. */
export const wholeSegmentsOf = (seconds: number, segmentSeconds: number) => Math.round(spanOf(0, seconds, segmentSeconds).end / segmentSeconds)

export interface Conforming {
  readonly fetch: Fetch
  readonly ladder: ReadonlyArray<Rendition>
  readonly segmentSeconds: number
  readonly targetOf: (path: string) => Target
  readonly urlOf: (path: string) => string
  readonly mediaBytes: number
  readonly retryAfterSeconds: number
  readonly conformTimeoutSeconds: number
  readonly hardwareAcceleration: HardwareAcceleration
  readonly playlistBytes: number
  readonly clock: Clock
  readonly creativesKept: number
  readonly onEvent: (event: AdsEvent) => void
  readonly errored: (templates: ReadonlyArray<string>, code: number) => void
  readonly background: (body: Gen<unknown>) => void
}

/** @internal */
export const digestOf = async (text: string) => hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))))

/** What `digestOf` names a creative by: SHA-256 as lowercase hex. */
const CREATIVE_KEY = /^[0-9a-f]{64}$/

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

/**
 * Each creative conformed once onto the stream's own ladder, in the background, as soon as a decision names it, or
 * under `conditioning: "none"` read as the HLS it already is; a failed one is tried again `retryAfterSeconds` later.
 * Every cache is keyed by creative and holds `creativesKept`.
 */
export const conformerOf = (options: Conforming) => {
  const { clock, creativesKept, errored, fetch, ladder, onEvent, segmentSeconds, urlOf } = options
  const retryMs = options.retryAfterSeconds * 1000
  const tallest = Math.max(0, ...ladder.map((rendition) => (rendition.type === "video" ? rendition.height : 0)))
  const filesOf = (key: string) => ladder.map((_, at) => urlOf(`${key}/${at}.mp4`))
  const ids = idsOf(ladder.map(({ type }) => type))
  const indexes = memo<SegmentIndex, ErrorOf<ReturnType<typeof indexOf>>>({ capacity: creativesKept })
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
  const packaged = new Bounded<string, string>({ capacity: creativesKept })
  const packagedIndexes = memo<SegmentIndex, ErrorOf<ReturnType<ReturnType<typeof feedOf>["read"]>>>({ capacity: creativesKept })
  const conforming = new Set<string>()
  const failed = new Bounded<string, number>({ capacity: creativesKept })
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
          source: new BufferSource((await fetchedOf(fetch, url, { atMost: options.mediaBytes })).bytes),
          renditions: ladder.map((rendition, at) => ({ ...rendition, at })),
          keyFrameInterval: segmentSeconds,
          targetOf: ({ at }) => options.targetOf(`${key}/${at}.mp4`),
          hardwareAcceleration: options.hardwareAcceleration,
          wholeIntervals: true,
          signal
        })
      }, (error) => new ConformFailed({ error: String(error) })), options.conformTimeoutSeconds * 1000, clock))
      if (conformed.ok) {
        onEvent({ type: "CREATIVE_CONFORMED", url, key })
        return
      }
      failed.set(key, clock.now())
      onEvent({ type: "ERROR_CONFORMING_CREATIVE", url, error: conformed.error.error })
    } finally {
      conforming.delete(key)
    }
  }

  function* conformAhead(key: string, url: string): Gen<void> {
    if (hasFailed(key) || conforming.has(key)) return
    conforming.add(key)
    if ((yield* attempt(indexFor(key))).ok) conforming.delete(key)
    else options.background(encoded(key, url))
  }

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
    const stands = yield* slateOf(slate)
    return stands.map((stand) => ({ ...stand, ad, bumper: false, vpaid: true }))
  }

  /** The slate at `url`, conformed as a bumper is: it plays wherever a break's ads leave seconds, and stands in for a VPAID ad. */
  const slateOf = (url: string) => prefetched(ownAdOf(url, 0), true, "transcode", null)

  const playedSecondsOf = (index: SegmentIndex) =>
    wholeSegmentsOf(sum(index.renditions[0]!.segments.map(({ duration }) => duration)), segmentSeconds) * segmentSeconds

  const playedOf = (ad: ResolvedAd): ResolvedAd => ({ ...ad, duration: wholeSegmentsOf(ad.duration, segmentSeconds) * segmentSeconds })

  const bumperSeconds = memo<number, string>({ capacity: creativesKept })

  function* bumperOf(url: string | null): Gen<ReadonlyArray<ResolvedAd>> {
    if (url === null) return []
    const seconds = yield* attempt(bumperSeconds.get(url, () =>
      tryWait(() => new Input({ source: fileOver(fetch, url, SOURCE_CACHE_BYTES).source, formats: ALL_FORMATS }).computeDuration(), String)))
    if (!seconds.ok) {
      onEvent({ type: "ERROR_READING_BUMPER", url, error: seconds.error })
      return []
    }
    return [playedOf(ownAdOf(url, seconds.value))]
  }

  /** The ad conformed under `index`, playing its whole segments; a VPAID ad no longer than its VAST duration. */
  const conformedOf = (each: Prefetched, index: SegmentIndex): Conformed => {
    const played = playedSecondsOf(index)
    return { ...each, ad: { ...each.ad, duration: each.vpaid ? Math.min(each.ad.duration, played) : played }, index }
  }

  return {
    prefetched,
    conformanceOf,
    conformedOf,
    bumperOf,
    playedOf,
    slateOf,
    sourceOf: (key: string): Stream["source"] | undefined => {
      if (!CREATIVE_KEY.test(key)) return undefined
      const streaming = packaged.get(key)
      return streaming === undefined ? { files: filesOf(key) } : { upstream: streaming, readsFrom: [] }
    },
    close: () => Promise.all([indexes, packagedIndexes, bumperSeconds].map((each) => each.close()))
  }
}
