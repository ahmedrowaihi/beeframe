import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { valueOf } from "beeframe/gen/Testing"
import { type TrackedBreak, trackingOf } from "./Tracking.ts"
import { type InLine, overlayOf, resolvedOf, vastOf } from "./Vast.ts"
import { overlayEventsOf } from "beeframe/packager/Breaks"

const inlineOf = (name: string) => {
  const [ad] = valueOf(vastOf(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"))).ads
  if (ad?.kind !== "InLine") throw new Error(`${name} holds no InLine`)
  return ad satisfies InLine
}

const spot = resolvedOf(inlineOf("inline-linear.xml"), [])!
const bumper = { ...spot, id: null, impressions: [], tracking: [], duration: 2 }
const overlay = overlayOf(inlineOf("nonlinear.xml"), [])!

const breakAt = (at: number, replaces: number, over: Partial<TrackedBreak> = {}): TrackedBreak => ({
  at,
  landed: at,
  replaces,
  ads: [{ ad: spot, bumper: false }],
  overlays: [],
  overlaySeconds: 0,
  breakStart: [],
  breakEnd: [],
  ...over
})

describe("trackingOf", () => {
  it("places each finished stream's avail on the playback timeline, an inserted break pushing every later one back", () => {
    const { avails } = trackingOf([breakAt(60, 0), breakAt(10, 0)], false)
    assert.deepStrictEqual(avails.map(({ startTimeInSeconds }) => startTimeInSeconds), [10, 76])
    assert.deepStrictEqual(avails.map(({ durationInSeconds }) => durationInSeconds), [16, 16])
    assert.isNull(avails[0]!.dateTime, "a finished stream has no wall clock")
  })

  it("times every beacon of an ad from where the ad starts, after the start bumper, and reports no bumper as an ad", () => {
    const { avails } = trackingOf([breakAt(100, 30, { ads: [{ ad: bumper, bumper: true }, { ad: spot, bumper: false }, { ad: bumper, bumper: true }] })], false)
    const [ad] = avails[0]!.ads
    assert.lengthOf(avails[0]!.ads, 1)
    assert.strictEqual(ad!.startTimeInSeconds, 102)
    assert.strictEqual(ad!.startTime, "PT102S")
    assert.strictEqual(avails[0]!.durationInSeconds, 20)
    assert.deepStrictEqual(ad!.trackingEvents.map(({ eventType, startTimeInSeconds }) => [eventType, startTimeInSeconds]), [
      ["impression", 102], ["start", 102], ["progress", 112], ["firstQuartile", 106], ["midpoint", 110], ["thirdQuartile", 114], ["complete", 118], ["clickThrough", 102]
    ])
    assert.deepStrictEqual(ad!.trackingEvents[0]!.beaconUrls, ["https://example.com/track/impression"])
    assert.strictEqual(ad!.vastAdId, spot.id)
    assert.strictEqual(ad!.mediaFiles.mediaFilesList.length, spot.mediaFiles.length)
  })

  it("dates a live avail by its epoch second and carries the VMAP break's own tracking", () => {
    const at = Date.parse("2026-01-01T00:00:00Z") / 1000
    const { avails } = trackingOf([breakAt(at, 30, { breakStart: ["https://ads.example/break/start"], breakEnd: ["https://ads.example/break/end"] })], true)
    assert.strictEqual(avails[0]!.dateTime, "2026-01-01T00:00:00.000Z")
    assert.deepStrictEqual(avails[0]!.adBreakTrackingEvents.map(({ eventType, startTimeInSeconds }) => [eventType, startTimeInSeconds - at]), [["breakStart", 0], ["breakEnd", 16]])
  })

  it("lists a break's overlays under nonLinearAvails, and no avail for a break that played none of its linear ads", () => {
    const { avails, nonLinearAvails } = trackingOf([breakAt(30, 30, { ads: [], overlays: [overlay], overlaySeconds: 10 })], false)
    assert.deepStrictEqual(avails, [])
    assert.lengthOf(nonLinearAvails, 1)
    const [listed] = nonLinearAvails[0]!.nonLinearAdsList
    assert.strictEqual(nonLinearAvails[0]!.durationInSeconds, 10)
    assert.deepStrictEqual(listed!.nonLinearAds.map(({ staticResource, iFrameResource }) => [staticResource, iFrameResource]), [
      ["https://example.com/overlay/banner.png", ""],
      ["", "https://example.com/overlay/frame.html"]
    ])
    assert.deepStrictEqual(listed!.trackingEvents.map(({ eventType }) => eventType), ["impression", "creativeView"])
  })

  it("lists a live overlay under the availId its MPD event carries, an epoch millisecond wrapped to 32 bits", () => {
    const at = Date.parse("2026-01-01T00:00:00Z") / 1000 + 0.25
    const { nonLinearAvails } = trackingOf([breakAt(at, 30, { ads: [], overlays: [overlay], overlaySeconds: 10 })], true)
    const plan = {
      at, every: null, duration: 10, clip: null, delivery: "overlay", assetList: { duration: "number" }, timestamps: "reset", signal: "scte35",
      scte35: { command: "time_signal", hls: ["daterange"] }
    } as const
    const [event] = overlayEventsOf([{ plan, asset: "data:," }], at)
    assert.strictEqual(nonLinearAvails[0]!.availId, String(event!.id))
    assert.isBelow(event!.id, 2 ** 32)
  })
})

describe("an ad's extras in the tracking", () => {
  it("states its verifications, companions, icons, extensions, skip offset and click-through as MediaTailor's client-side tracking does", () => {
    const extras = resolvedOf(inlineOf("extras.xml"), [])!
    const [ad] = trackingOf([breakAt(0, 10, { ads: [{ ad: extras, bumper: false }] })], false).avails[0]!.ads
    assert.deepStrictEqual(ad!.adVerifications.map(({ vendor }) => vendor), ["company.com-omid", "vast3-vendor"])
    assert.deepStrictEqual(ad!.companionAds[0]!.trackingEvents, [{ eventType: "creativeView", beaconUrls: ["https://example.com/companion/view"] }])
    assert.strictEqual(ad!.companionAds[0]!.staticResource, "https://example.com/companion.png")
    assert.strictEqual(ad!.icons[0]!.iconClicks.iconClickThrough, "https://example.com/why")
    assert.deepStrictEqual(ad!.extensions.map(({ type }) => type), ["InteractiveCreativeFile", "AdVerifications"])
    assert.strictEqual(ad!.skipOffset, "00:00:05")
    assert.strictEqual(ad!.adParameters, `{"skin":"dark"}`)
    const clicks = ad!.trackingEvents.filter(({ eventType }) => eventType.startsWith("click"))
    assert.deepStrictEqual(clicks.map(({ beaconUrls, eventType, startTimeInSeconds }) => [eventType, beaconUrls, startTimeInSeconds]), [
      ["clickThrough", ["https://example.com/landing"], 0],
      ["clickTracking", ["https://example.com/extras/click"], 0]
    ])
    assert.isNull(trackingOf([breakAt(0, 30)], false).avails[0]!.ads[0]!.skipOffset, "an ad that cannot be skipped states none")
  })
})
