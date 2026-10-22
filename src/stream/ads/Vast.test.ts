import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { errorOf, valueOf } from "beeframe/gen/Testing"
import {
  adTagOf,
  availVariablesOf,
  beaconsOf,
  errorUrlsOf,
  overlayOf,
  streamingFileOf,
  filledOf,
  NO_EXTRAS,
  podOf,
  resolvedOf,
  type ResolvedAd,
  signalingOf,
  sourceFileOf,
  trackedEventsOf,
  type VastAd,
  vastOf
} from "./Vast.ts"

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")
const read = (name: string) => valueOf(vastOf(fixture(name)))
const tagged = <T extends VastAd["kind"]>(ad: VastAd | undefined, tag: T): Extract<VastAd, { readonly kind: T }> => {
  if (ad?.kind !== tag) throw new Error(`expected an ${tag}, read ${ad?.kind}`)
  /** SAFETY: the tag was just checked, and `kind` is what discriminates the union. */
  return ad as Extract<VastAd, { readonly kind: T }>
}
const inlineOf = (name: string) => tagged(read(name).ads[0], "InLine")
const wrapperOf = (name: string) => tagged(read(name).ads[0], "Wrapper")

describe("vastOf", () => {
  it("reads IAB's VAST 4 InLine Linear sample: impressions, errors, tracking, duration and every media file", () => {
    const vast = read("inline-linear.xml")
    assert.strictEqual(vast.version, "4.3")
    const ad = inlineOf("inline-linear.xml")
    assert.strictEqual(ad.kind, "InLine")
    assert.strictEqual(ad.sequence, 1)
    assert.strictEqual(ad.universalAdId, "8465")
    assert.strictEqual(ad.duration, 16)
    assert.deepStrictEqual(ad.impressions, ["https://example.com/track/impression"], "about:blank is a placeholder, never dispatched")
    assert.deepStrictEqual(ad.errors, ["https://example.com/error?code=[ERRORCODE]"])
    assert.deepStrictEqual(ad.tracking.map(({ event }) => event), ["start", "progress", "firstQuartile", "midpoint", "thirdQuartile", "complete", "pause"])
    assert.deepStrictEqual(ad.mediaFiles.map(({ height }) => height), [720, 480, 360, 720])
    assert.strictEqual(ad.mediaFiles[3]!.delivery, "streaming")
  })

  it("reads a Wrapper with its tag, its tracking-only Linear, and xs:boolean attributes written as 0 and 1", () => {
    const ad = wrapperOf("wrapper.xml")
    assert.strictEqual(ad.kind, "Wrapper")
    assert.include(ad.adTagUri, "Inline_Linear_Tag-test.xml")
    assert.isFalse(ad.followAdditionalWrappers)
    assert.isTrue(ad.allowMultipleAds)
    assert.deepStrictEqual(ad.tracking.map(({ url }) => url), ["https://example.com/wrapper/complete"])
  })

  it("reads VAST 2.0 the way 4.x is read", () => {
    const ad = inlineOf("vast2-inline.xml")
    assert.strictEqual(ad.duration, 31)
    assert.isNull(ad.universalAdId)
    assert.deepStrictEqual(ad.errors, ["http://example.com/vast2/error"])
  })

  it("reads a no-ad response as no ads and its root error, and refuses what is not VAST", () => {
    const vast = read("no-ad.xml")
    assert.deepStrictEqual(vast.ads, [])
    assert.deepStrictEqual(errorUrlsOf(vast.errors, 303), ["http://adserver.com/noad.gif?code=303"])
    assert.include(errorOf(vastOf("<VAST><Ad>")), "not XML")
    assert.include(errorOf(vastOf("<VMAP/>")), "not <VAST>")
  })
})

describe("resolvedOf", () => {
  it("folds every wrapper's impressions, errors and tracking in, outermost first, and takes the outer sequence", () => {
    const wrapper = { ...wrapperOf("wrapper.xml"), sequence: 4 }
    const resolved = resolvedOf(inlineOf("inline-linear.xml"), [wrapper])!
    assert.deepStrictEqual(resolved.impressions, ["https://example.com/wrapper/impression", "https://example.com/track/impression"])
    assert.deepStrictEqual(resolved.errors.length, 2)
    assert.strictEqual(resolved.tracking[0]!.url, "https://example.com/wrapper/complete")
    assert.strictEqual(resolved.sequence, 4)
  })
})

describe("podOf and filledOf", () => {
  const ads = read("pod.xml").ads.map((ad) => resolvedOf(tagged(ad, "InLine"), [])!)
  const ids = (played: ReadonlyArray<ResolvedAd>) => played.map(({ id }) => id)
  const every = ({ duration }: ResolvedAd) => duration

  it("plays the pod in sequence order, not document order, and leaves the stand-alone ad out", () => {
    assert.deepStrictEqual(ids(filledOf(podOf(ads, []), null, every)), ["pod-1", "pod-2", "pod-3"])
  })

  it("truncates the pod at its end to fit the break", () => {
    assert.deepStrictEqual(ids(filledOf(podOf(ads, []), 30, every)), ["pod-1", "pod-2"])
    assert.deepStrictEqual(filledOf({ slots: podOf(ads, []).slots, buffet: [] }, 9, every), [])
  })

  it("fills a break from stand-alone ads when there is no pod", () => {
    const buffet = ads.filter(({ sequence }) => sequence === null)
    assert.deepStrictEqual(ids(filledOf(podOf(buffet, []), 10, every)), ["buffet"])
  })

  it("puts a stand-alone ad in the place of a pod ad that cannot play, and of one that yielded no ad, as MediaTailor's ad buffet", () => {
    const failing = (failed: string) => (ad: ResolvedAd) => (ad.id === failed ? null : ad.duration)
    assert.deepStrictEqual(ids(filledOf(podOf(ads, []), null, failing("pod-2"))), ["pod-1", "buffet", "pod-3"])
    const unresolved = podOf(ads.filter(({ id }) => id !== "pod-2"), [2])
    assert.deepStrictEqual(unresolved.slots.map((slot) => slot?.id ?? null), ["pod-1", null, "pod-3"])
    assert.deepStrictEqual(ids(filledOf(unresolved, null, every)), ["pod-1", "buffet", "pod-3"])
  })

  it("puts a stand-alone ad that fits in the place of a pod ad that does not, and uses each stand-alone ad once", () => {
    assert.deepStrictEqual(ids(filledOf(podOf(ads, []), 35, every)), ["pod-1", "pod-2", "buffet"])
    const failing = (ad: ResolvedAd) => (ad.sequence === null ? ad.duration : null)
    assert.deepStrictEqual(ids(filledOf(podOf(ads, []), null, failing)), ["buffet"])
  })
})

describe("a Linear ad's extras", () => {
  const ad = resolvedOf(inlineOf("extras.xml"), [{ ...wrapperOf("wrapper.xml"), extras: { ...NO_EXTRAS, videoClicks: { ...NO_EXTRAS.videoClicks, clickTracking: ["https://example.com/wrapper/click"] } } }])!

  it("reads its AdVerifications, VAST 3's in an Extension too, its companions, icons, clicks, extensions, skip offset and ad parameters", () => {
    const { adParameters, adVerifications, companionAds, extensions, icons, skipOffset, videoClicks } = ad.extras
    assert.deepStrictEqual(adVerifications.map(({ vendor }) => vendor), ["company.com-omid", "vast3-vendor"])
    assert.deepStrictEqual(adVerifications[0]!.javaScriptResource, [{ apiFramework: "omid", browserOptional: "true", uri: "https://verification.example.com/omid.js" }])
    assert.deepStrictEqual(adVerifications[0]!.trackingEvents, [{ event: "verificationNotExecuted", uri: "https://verification.example.com/not-executed/[REASON]" }])
    assert.strictEqual(adVerifications[0]!.verificationParameters, `{"campaign":7}`)
    assert.deepStrictEqual(companionAds.map(({ attributes, companionClickThrough, sequence, staticResource }) => [attributes, sequence, staticResource, companionClickThrough]), [
      [{ id: "2", width: "300", height: "250" }, "1", "https://example.com/companion.png", "https://example.com/companion/landing"]
    ])
    assert.strictEqual(icons[0]!.attributes.program, "AdChoices")
    assert.deepStrictEqual(icons[0]!.staticResource, { creativeType: "image/png", uri: "https://example.com/adchoices.png" })
    assert.deepStrictEqual(icons[0]!.iconClicks.iconClickTracking, { id: "why", uri: "https://example.com/why/click" })
    assert.strictEqual(icons[0]!.iconViewTracking, "https://example.com/why/view")
    assert.deepStrictEqual(videoClicks, { clickThrough: "https://example.com/landing", clickTracking: ["https://example.com/wrapper/click", "https://example.com/extras/click"], customClick: [] })
    assert.deepStrictEqual(extensions[0], { type: "InteractiveCreativeFile", content: `<InteractiveCreativeFile type="text/html" apiFramework="SIMID" xmlns="http://www.iab.com/VAST">https://example.com/simid.html</InteractiveCreativeFile>` })
    assert.strictEqual(skipOffset, "00:00:05")
    assert.strictEqual(adParameters, `{"skin":"dark"}`)
  })

  it("beacons none of them from the server", () => {
    assert.notInclude(beaconsOf(ad).flatMap(({ urls }) => urls), "https://example.com/extras/click")
  })
})

describe("sourceFileOf", () => {
  const files = inlineOf("inline-linear.xml").mediaFiles

  it("takes the smallest progressive file at least as tall as the ladder, and never a streaming one", () => {
    assert.strictEqual(sourceFileOf(files, 400)!.height, 480)
    assert.strictEqual(sourceFileOf(files, 1080)!.height, 720)
    assert.strictEqual(sourceFileOf(files, 1080)!.delivery, "progressive")
  })

  it("prefers the Mezzanine VAST 4.3 gives a stitcher, and finds nothing in a Flash-only ad", () => {
    const mezzanine = { ...files[0]!, url: "https://example.com/mezzanine.mov", type: "video/quicktime", mezzanine: true }
    assert.strictEqual(sourceFileOf([...files, mezzanine], 360)!.url, mezzanine.url)
    assert.isUndefined(sourceFileOf([{ ...files[0]!, type: "video/x-flv" }], 360))
  })
})

describe("beaconsOf", () => {
  const ad: ResolvedAd = resolvedOf(inlineOf("inline-linear.xml"), [])!

  it("sends the impression with start, then each quartile and progress offset at its second, and nothing for a pause", () => {
    assert.deepStrictEqual(beaconsOf(ad).map(({ at, urls }) => [at, urls[0]]), [
      [0, "https://example.com/track/impression"],
      [0, "https://example.com/tracking/start"],
      [4, "https://example.com/tracking/firstQuartile"],
      [8, "https://example.com/tracking/midpoint"],
      [10, "http://example.com/tracking/progress-10"],
      [12, "https://example.com/tracking/thirdQuartile"],
      [16, "https://example.com/tracking/complete"]
    ])
  })

  it("signals the same events to a player as SVTA2053-2 slot tracking, a progress offset in seconds", () => {
    const { payload, type, version } = signalingOf(ad, 0, "client")
    assert.strictEqual(version, 2)
    assert.strictEqual(type, "slot")
    assert.strictEqual(payload[0]!.duration, 16)
    assert.deepStrictEqual(payload[0]!.tracking.map((event) => event.type), ["impression", "start", "progress", "firstQuartile", "midpoint", "thirdQuartile", "complete"])
    assert.deepStrictEqual(payload[0]!.tracking[2], { type: "progress", urls: ["http://example.com/tracking/progress-10"], offset: 10 })
  })
})

describe("overlayOf", () => {
  const ad = inlineOf("nonlinear.xml")

  it("reads each NonLinear's resource, size, minSuggestedDuration and click-through, and its NonLinearAds' tracking", () => {
    assert.deepStrictEqual(ad.nonLinears.map(({ id, resource }) => [id, resource.kind, resource.content]), [
      ["lower-third", "static", "https://example.com/overlay/banner.png"],
      ["frame", "iframe", "https://example.com/overlay/frame.html"]
    ])
    assert.strictEqual(ad.nonLinears[0]!.minSuggestedDuration, 10)
    assert.isNull(ad.nonLinears[1]!.minSuggestedDuration)
    assert.strictEqual(ad.nonLinears[0]!.resource.creativeType, "image/png")
    assert.strictEqual(ad.nonLinears[0]!.clickThrough, "https://example.com/landing")
    assert.deepStrictEqual(ad.nonLinears[0]!.clickTracking, ["https://example.com/overlay/click"])
    assert.deepStrictEqual(ad.nonLinearTracking.map(({ event }) => event), ["creativeView"])
    assert.isNull(resolvedOf(ad, []), "an overlay-only ad has no Linear creative to stitch")
  })

  it("gives an overlay-only ad's impressions to its overlay, and none to the overlay of an ad that also plays linear", () => {
    const overlay = overlayOf(ad, [])!
    assert.deepStrictEqual(overlay.impressions, ["https://example.com/overlay/impression"])
    assert.strictEqual(overlay.adSystem, "example")
    assert.deepStrictEqual(overlayOf({ ...ad, duration: 16 }, [])!.impressions, [])
    assert.isNull(overlayOf(inlineOf("inline-linear.xml"), []))
  })
})

describe("trackedEventsOf", () => {
  it("states every event a client sends at its second of the ad, the impression first", () => {
    const ad = resolvedOf(inlineOf("inline-linear.xml"), [])!
    assert.deepStrictEqual(trackedEventsOf(ad).map(({ at, type }) => [type, at]), [
      ["impression", 0], ["start", 0], ["progress", 10], ["firstQuartile", 4], ["midpoint", 8], ["thirdQuartile", 12], ["complete", 16]
    ])
  })
})

describe("adTagOf", () => {
  it("fills session, player and avail variables URL-encoded, empties an unknown one and keeps [ERRORCODE]", () => {
    const tag = "https://ads.example/vast?sid=[session.id]&genre=[player_params.genre]&pod=[avail.index]&d=[session.avail_duration_secs]&x=[unknown]&e=[ERRORCODE]"
    const variables = { "session.id": "viewer 1", ...availVariablesOf({ duration: 29.97 }, 2), "player_params.genre": "drama&news" }
    assert.strictEqual(adTagOf(tag, variables), "https://ads.example/vast?sid=viewer%201&genre=drama%26news&pod=2&d=30&x=&e=[ERRORCODE]")
  })
})

describe("streamingFileOf", () => {
  const file = (type: string, delivery = "streaming") => ({ url: `https://cdn.example/${type}`, delivery, type, width: 640, height: 360, mezzanine: false, apiFramework: null })
  it("takes an HLS streaming file before a DASH one, a DASH one alone, and never a progressive one", () => {
    assert.strictEqual(streamingFileOf([file("application/dash+xml"), file("application/x-mpegurl")])?.type, "application/x-mpegurl")
    assert.strictEqual(streamingFileOf([file("video/mp4"), file("application/dash+xml")])?.type, "application/dash+xml")
    assert.isUndefined(streamingFileOf([file("application/dash+xml", "progressive"), file("video/mp4")]))
  })
})
