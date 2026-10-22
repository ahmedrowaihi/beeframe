import { type Result } from "beeframe/base/Result"
import { type Element, XMLSerializer } from "@xmldom/xmldom"
import { childrenNamed, textOf, xmlRootOf } from "beeframe/breaks/Xml"
import type { Beacon } from "beeframe/packager/Breaks"

/** VAST 4.3 2.3.5.1: a player need follow no more than five Wrappers to an InLine; past them it moves on. */
export const WRAPPER_DEPTH = 5

/** VAST states times as `HH:MM:SS.mmm`, so seconds this close are the same time. */
export const VAST_TIME_PRECISION = 1e-3

/** The VAST 4.3 2.3.6 error codes this client reports through an `<Error>` URI's `[ERRORCODE]`. */
export const VAST_ERROR = {
  xml: 100,
  wrapperTimeout: 301,
  wrapperLimit: 302,
  noAdAfterWrapper: 303,
  noMediaFile: 403,
  unplayable: 405,
  transcoding: 407
} as const

export interface MediaFile {
  readonly url: string
  /** `progressive` or `streaming`; `null` when the file states neither. */
  readonly delivery: string | null
  /** The container's MIME type, lower-cased. */
  readonly type: string | null
  /** Pixels; `0` for an audio file, as VAST states it. */
  readonly width: number
  readonly height: number
  /** `<Mezzanine>`, the raw file VAST 4.3 3.9.2 gives an ad stitcher to transcode, rather than a ready-to-serve `<MediaFile>`. */
  readonly mezzanine: boolean
  /** The API the file is played through, `VPAID` for an interactive unit only a player can run; `null` when it states none. */
  readonly apiFramework: string | null
}

/** VAST 4.3 3.9.1: a media file played through the VPAID API, which a stitcher cannot conform and MediaTailor hands the player. */
export const isVpaid = ({ apiFramework }: MediaFile) => apiFramework === "VPAID"

/** A `<Tracking>` of a Linear creative; `offset` is a `progress` event's, as written: `HH:MM:SS(.mmm)` or `n%`. */
export interface Tracking {
  readonly event: string
  readonly offset: string | null
  readonly url: string
}

/** A `<NonLinear>` overlay creative (VAST 4.3 3.13): its resource, size and how long it suggests showing. */
export interface NonLinear {
  readonly id: string | null
  readonly width: number
  readonly height: number
  /** `minSuggestedDuration` in seconds, `null` when unstated. */
  readonly minSuggestedDuration: number | null
  /** Its one resource: a `StaticResource` URL (with its `creativeType`), an `IFrameResource` URL, or `HTMLResource` markup. */
  readonly resource: { readonly kind: "static" | "iframe" | "html"; readonly creativeType: string | null; readonly content: string }
  readonly clickThrough: string | null
  readonly clickTracking: ReadonlyArray<string>
}

/** An `<AdVerifications>` `<Verification>` (VAST 4.3 3.16): the measurement code a player runs beside the ad, as MediaTailor's tracking states it. */
export interface Verification {
  readonly vendor: string
  readonly javaScriptResource: ReadonlyArray<{ readonly apiFramework: string; readonly browserOptional: string; readonly uri: string }>
  readonly executableResource: ReadonlyArray<{ readonly apiFramework: string; readonly type: string; readonly language: string; readonly uri: string }>
  readonly trackingEvents: ReadonlyArray<{ readonly event: string; readonly uri: string }>
  readonly verificationParameters: string
}

/** A `<Companion>` banner shown beside the ad (VAST 4.3 3.14), as MediaTailor's tracking states it. */
export interface Companion {
  readonly attributes: Readonly<Record<string, string>>
  readonly sequence: string
  readonly staticResource: string
  readonly iFrameResource: string
  readonly htmlResource: string
  readonly altText: string
  readonly adParameters: string
  readonly companionClickThrough: string
  readonly companionClickTracking: string
  readonly trackingEvents: ReadonlyArray<{ readonly event: string; readonly uri: string }>
}

/** A Linear creative's `<Icon>` (VAST 4.3 3.12), such as an AdChoices or Why This Ad mark, as MediaTailor's tracking states it. */
export interface Icon {
  readonly attributes: Readonly<Record<string, string>>
  readonly staticResource: { readonly creativeType: string; readonly uri: string }
  readonly iFrameResource: string
  readonly htmlResource: string
  readonly iconClicks: {
    readonly iconClickThrough: string
    readonly iconClickTracking: { readonly id: string; readonly uri: string }
    readonly iconClickFallbackImages: ReadonlyArray<{
      readonly altText: string
      readonly height: string
      readonly width: string
      readonly staticResource: { readonly creativeType: string; readonly uri: string }
    }>
  }
  readonly iconViewTracking: string
}

/** A Linear creative's `<VideoClicks>`: where a click on the ad goes, and who hears of it. */
export interface VideoClicks {
  readonly clickThrough: string
  readonly clickTracking: ReadonlyArray<string>
  readonly customClick: ReadonlyArray<string>
}

/** What a client SDK renders and measures beside a Linear ad: its verifications, companions, icons, clicks and extensions. */
export interface Extras {
  readonly adVerifications: ReadonlyArray<Verification>
  readonly companionAds: ReadonlyArray<Companion>
  readonly icons: ReadonlyArray<Icon>
  readonly videoClicks: VideoClicks
  /** Each `<Extension>`: its `type`, and its children as written. */
  readonly extensions: ReadonlyArray<{ readonly type: string; readonly content: string }>
  readonly skipOffset: string
  readonly adParameters: string
}

export const NO_EXTRAS: Extras = {
  adVerifications: [],
  companionAds: [],
  icons: [],
  videoClicks: { clickThrough: "", clickTracking: [], customClick: [] },
  extensions: [],
  skipOffset: "",
  adParameters: ""
}

interface Common {
  readonly id: string | null
  /** The Ad's `sequence`: its place in a pod, or `null` for a stand-alone ad. */
  readonly sequence: number | null
  readonly impressions: ReadonlyArray<string>
  readonly errors: ReadonlyArray<string>
  readonly tracking: ReadonlyArray<Tracking>
  /** The `<NonLinearAds>`' own `<Tracking>`: what an overlay of this ad sends. */
  readonly nonLinearTracking: ReadonlyArray<Tracking>
  readonly extras: Extras
}

export interface InLine extends Common {
  readonly kind: "InLine"
  readonly adSystem: string | null
  readonly adTitle: string | null
  readonly nonLinears: ReadonlyArray<NonLinear>
  readonly universalAdId: string | null
  /** The Linear creative's `<Duration>` in seconds, `null` when the ad carries no Linear creative. */
  readonly duration: number | null
  readonly mediaFiles: ReadonlyArray<MediaFile>
}

export interface Wrapper extends Common {
  readonly kind: "Wrapper"
  readonly adTagUri: string
  readonly followAdditionalWrappers: boolean
  readonly allowMultipleAds: boolean
  /** Whether a pod's stand-alone ad may take this Wrapper's place when it yields no ad (VAST 4.3 3.19.1). */
  readonly fallbackOnNoAd: boolean
}

export type VastAd = InLine | Wrapper

export interface Vast {
  readonly version: string | null
  /** The root `<Error>`, a no-ad response's. */
  readonly errors: ReadonlyArray<string>
  readonly ads: ReadonlyArray<VastAd>
}

/** An InLine ad with every Wrapper it was reached through folded in, outermost first (VAST 4.3 3.4.4, 2.3.5). */
export interface ResolvedAd {
  readonly id: string | null
  readonly adSystem: string | null
  readonly adTitle: string | null
  readonly sequence: number | null
  readonly universalAdId: string | null
  readonly duration: number
  readonly mediaFiles: ReadonlyArray<MediaFile>
  readonly impressions: ReadonlyArray<string>
  readonly errors: ReadonlyArray<string>
  readonly tracking: ReadonlyArray<Tracking>
  readonly extras: Extras
}

const child = (element: Element, name: string): Element | undefined => childrenNamed(element, name)[0]

const urlsIn = (element: Element, name: string) => childrenNamed(element, name).map(textOf).filter((url) => url !== "" && url !== "about:blank")

/** `HH:MM:SS` or `HH:MM:SS.mmm` in seconds, or `null` when it is neither. @internal */
export const clockOf = (text: string): number | null => {
  const found = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)$/.exec(text.trim())
  return found === null ? null : Number(found[1]) * 3600 + Number(found[2]) * 60 + Number(found[3])
}

/** `n%` as a fraction, or `null` when it is not one: a VAST `progress` offset's or a VMAP `timeOffset`'s. @internal */
export const percentOf = (text: string): number | null => {
  const found = /^(\d+(?:\.\d+)?)%$/.exec(text.trim())
  return found === null ? null : Number(found[1]) / 100
}

const sequenceOf = (ad: Element) => {
  const stated = Number(ad.getAttribute("sequence"))
  return Number.isInteger(stated) && stated > 0 ? stated : null
}

const flag = (element: Element, name: string, absent: boolean) => {
  const stated = element.getAttribute(name)
  return stated === null ? absent : ["true", "1"].includes(stated.trim())
}

const linearsIn = (body: Element) =>
  childrenNamed(child(body, "Creatives") ?? body, "Creative").flatMap((creative) => childrenNamed(creative, "Linear").map((linear) => ({ creative, linear })))

const nonLinearAdsIn = (body: Element) =>
  childrenNamed(child(body, "Creatives") ?? body, "Creative").flatMap((creative) => childrenNamed(creative, "NonLinearAds"))

const RESOURCES = [["StaticResource", "static"], ["IFrameResource", "iframe"], ["HTMLResource", "html"]] as const

const resourceOf = (nonLinear: Element): NonLinear["resource"] | undefined => {
  for (const [name, kind] of RESOURCES) {
    const found = child(nonLinear, name)
    if (found !== undefined && textOf(found) !== "") return { kind, creativeType: found.getAttribute("creativeType"), content: textOf(found) }
  }
  return undefined
}

const nonLinearsIn = (body: Element): ReadonlyArray<NonLinear> =>
  nonLinearAdsIn(body).flatMap((ads) => childrenNamed(ads, "NonLinear")).flatMap((nonLinear) => {
    const resource = resourceOf(nonLinear)
    if (resource === undefined) return []
    const through = child(nonLinear, "NonLinearClickThrough")
    const suggested = nonLinear.getAttribute("minSuggestedDuration")
    return [{
      id: nonLinear.getAttribute("id"),
      width: Number(nonLinear.getAttribute("width")) || 0,
      height: Number(nonLinear.getAttribute("height")) || 0,
      minSuggestedDuration: suggested === null ? null : clockOf(suggested),
      resource,
      clickThrough: through === undefined ? null : textOf(through) || null,
      clickTracking: urlsIn(nonLinear, "NonLinearClickTracking")
    }]
  })

const trackingIn = (linear: Element | undefined): ReadonlyArray<Tracking> =>
  linear === undefined
    ? []
    : childrenNamed(child(linear, "TrackingEvents") ?? linear, "Tracking").flatMap((tracking) => {
      const url = textOf(tracking)
      const event = tracking.getAttribute("event")
      return url === "" || event === null ? [] : [{ event, offset: tracking.getAttribute("offset"), url }]
    })

const mediaFilesIn = (linear: Element): ReadonlyArray<MediaFile> => {
  const files = child(linear, "MediaFiles")
  if (files === undefined) return []
  return [...childrenNamed(files, "MediaFile"), ...childrenNamed(files, "Mezzanine")].flatMap((file) => {
    const url = textOf(file)
    if (url === "") return []
    return [{
      url,
      delivery: file.getAttribute("delivery"),
      type: file.getAttribute("type")?.toLowerCase() ?? null,
      width: Number(file.getAttribute("width")) || 0,
      height: Number(file.getAttribute("height")) || 0,
      mezzanine: file.localName === "Mezzanine",
      apiFramework: file.getAttribute("apiFramework")
    }]
  })
}

const named = (element: Element | undefined, name: string) => {
  const found = element === undefined ? undefined : child(element, name)
  return found === undefined ? "" : textOf(found)
}

const attributesOf = (element: Element, names: ReadonlyArray<string>) =>
  Object.fromEntries(names.flatMap((name) => {
    const value = element.getAttribute(name)
    return value === null ? [] : [[name, value]]
  }))

const eventsIn = (element: Element) =>
  childrenNamed(child(element, "TrackingEvents") ?? element, "Tracking").flatMap((tracking) => {
    const uri = textOf(tracking)
    return uri === "" ? [] : [{ event: tracking.getAttribute("event") ?? "", uri }]
  })

const verificationOf = (verification: Element): Verification => ({
  vendor: verification.getAttribute("vendor") ?? "",
  javaScriptResource: childrenNamed(verification, "JavaScriptResource").map((resource) => ({
    apiFramework: resource.getAttribute("apiFramework") ?? "",
    browserOptional: resource.getAttribute("browserOptional") ?? "",
    uri: textOf(resource)
  })),
  executableResource: childrenNamed(verification, "ExecutableResource").map((resource) => ({
    apiFramework: resource.getAttribute("apiFramework") ?? "",
    type: resource.getAttribute("type") ?? "",
    language: resource.getAttribute("language") ?? "",
    uri: textOf(resource)
  })),
  trackingEvents: eventsIn(verification),
  verificationParameters: named(verification, "VerificationParameters")
})

const extensionsIn = (body: Element) => childrenNamed(child(body, "Extensions") ?? body, "Extension")

/** VAST 4's `<AdVerifications>`, and VAST 3's carried in an `<Extension type="AdVerifications">`. */
const verificationsIn = (body: Element) =>
  [child(body, "AdVerifications"), ...extensionsIn(body).map((extension) => child(extension, "AdVerifications"))]
    .flatMap((verifications) => (verifications === undefined ? [] : childrenNamed(verifications, "Verification").map(verificationOf)))

const COMPANION_ATTRIBUTES = ["id", "width", "height", "assetWidth", "assetHeight", "expandedWidth", "expandedHeight", "apiFramework", "adSlotId", "pxratio", "renderingMode"]

const companionsIn = (body: Element): ReadonlyArray<Companion> =>
  childrenNamed(child(body, "Creatives") ?? body, "Creative").flatMap((creative) =>
    childrenNamed(creative, "CompanionAds").flatMap((ads) => childrenNamed(ads, "Companion")).map((companion) => ({
      attributes: attributesOf(companion, COMPANION_ATTRIBUTES),
      sequence: creative.getAttribute("sequence") ?? "",
      staticResource: named(companion, "StaticResource"),
      iFrameResource: named(companion, "IFrameResource"),
      htmlResource: named(companion, "HTMLResource"),
      altText: named(companion, "AltText"),
      adParameters: named(companion, "AdParameters"),
      companionClickThrough: named(companion, "CompanionClickThrough"),
      companionClickTracking: named(companion, "CompanionClickTracking"),
      trackingEvents: eventsIn(companion)
    })))

const ICON_ATTRIBUTES = ["program", "width", "height", "xPosition", "yPosition", "duration", "offset", "apiFramework", "pxratio"]

const staticOf = (element: Element) => {
  const found = child(element, "StaticResource")
  return { creativeType: found?.getAttribute("creativeType") ?? "", uri: found === undefined ? "" : textOf(found) }
}

const iconsIn = (linear: Element): ReadonlyArray<Icon> =>
  childrenNamed(child(linear, "Icons") ?? linear, "Icon").map((icon) => {
    const clicks = child(icon, "IconClicks")
    const tracking = clicks === undefined ? undefined : child(clicks, "IconClickTracking")
    const fallbacks = clicks === undefined ? undefined : child(clicks, "IconClickFallbackImages")
    return {
      attributes: attributesOf(icon, ICON_ATTRIBUTES),
      staticResource: staticOf(icon),
      iFrameResource: named(icon, "IFrameResource"),
      htmlResource: named(icon, "HTMLResource"),
      iconClicks: {
        iconClickThrough: named(clicks, "IconClickThrough"),
        iconClickTracking: { id: tracking?.getAttribute("id") ?? "", uri: tracking === undefined ? "" : textOf(tracking) },
        iconClickFallbackImages: (fallbacks === undefined ? [] : childrenNamed(fallbacks, "IconClickFallbackImage")).map((image) => ({
          altText: named(image, "AltText"),
          height: image.getAttribute("height") ?? "",
          width: image.getAttribute("width") ?? "",
          staticResource: staticOf(image)
        }))
      },
      iconViewTracking: named(icon, "IconViewTracking")
    }
  })

const clicksOf = (linear: Element | undefined): VideoClicks => {
  const clicks = linear === undefined ? undefined : child(linear, "VideoClicks")
  return {
    clickThrough: named(clicks, "ClickThrough"),
    clickTracking: clicks === undefined ? [] : urlsIn(clicks, "ClickTracking"),
    customClick: clicks === undefined ? [] : urlsIn(clicks, "CustomClick")
  }
}

const serializer = new XMLSerializer()

const contentOf = (extension: Element) => {
  const nodes = Array.from({ length: extension.childNodes.length }, (_, at) => extension.childNodes.item(at)!)
  return nodes.some((node) => node.nodeType === node.ELEMENT_NODE) ? nodes.map((node) => serializer.serializeToString(node)).join("").trim() : textOf(extension)
}

const extrasOf = (body: Element, linear: Element | undefined): Extras => ({
  adVerifications: verificationsIn(body),
  companionAds: companionsIn(body),
  icons: linear === undefined ? [] : iconsIn(linear),
  videoClicks: clicksOf(linear),
  extensions: extensionsIn(body).map((extension) => ({ type: extension.getAttribute("type") ?? "", content: contentOf(extension) })),
  skipOffset: linear?.getAttribute("skipoffset") ?? "",
  adParameters: named(linear, "AdParameters")
})

const adOf = (ad: Element): VastAd | undefined => {
  const common = { id: ad.getAttribute("id"), sequence: sequenceOf(ad) }
  const inline = child(ad, "InLine")
  if (inline !== undefined) {
    const first = linearsIn(inline)[0]
    const duration = first === undefined ? undefined : child(first.linear, "Duration")
    const universal = first === undefined ? undefined : child(first.creative, "UniversalAdId")
    const named = (name: string) => {
      const found = child(inline, name)
      return found === undefined ? null : textOf(found) || null
    }
    return {
      kind: "InLine",
      ...common,
      adSystem: named("AdSystem"),
      adTitle: named("AdTitle"),
      impressions: urlsIn(inline, "Impression"),
      errors: urlsIn(inline, "Error"),
      tracking: trackingIn(first?.linear),
      nonLinearTracking: nonLinearAdsIn(inline).flatMap(trackingIn),
      nonLinears: nonLinearsIn(inline),
      extras: extrasOf(inline, first?.linear),
      universalAdId: universal === undefined ? null : textOf(universal) || null,
      duration: duration === undefined ? null : clockOf(textOf(duration)),
      mediaFiles: first === undefined ? [] : mediaFilesIn(first.linear)
    }
  }
  const wrapper = child(ad, "Wrapper")
  const tag = wrapper === undefined ? undefined : child(wrapper, "VASTAdTagURI")
  if (wrapper === undefined || tag === undefined || textOf(tag) === "") return undefined
  return {
    kind: "Wrapper",
    ...common,
    impressions: urlsIn(wrapper, "Impression"),
    errors: urlsIn(wrapper, "Error"),
    tracking: linearsIn(wrapper).flatMap(({ linear }) => trackingIn(linear)),
    nonLinearTracking: nonLinearAdsIn(wrapper).flatMap(trackingIn),
    extras: extrasOf(wrapper, linearsIn(wrapper)[0]?.linear),
    adTagUri: textOf(tag),
    followAdditionalWrappers: flag(wrapper, "followAdditionalWrappers", true),
    allowMultipleAds: flag(wrapper, "allowMultipleAds", false),
    fallbackOnNoAd: flag(wrapper, "fallbackOnNoAd", true)
  }
}

/** A `<VAST>` element read as VAST 4.3 states it, which 2.0 and 3.0 documents also read as: what VMAP's `<VASTAdData>` holds. */
export const vastFrom = (root: Element): Result<Vast, string> => {
  if (root.localName !== "VAST") return { ok: false, error: `the document is a <${root.localName}>, not <VAST>` }
  return {
    ok: true,
    value: {
      version: root.getAttribute("version"),
      errors: urlsIn(root, "Error"),
      ads: childrenNamed(root, "Ad").flatMap((ad) => adOf(ad) ?? [])
    }
  }
}

/** @internal */
export const documentOf = (text: string): Result<Element, string> => {
  const root = xmlRootOf(text)
  return root.ok ? root : { ok: false, error: `not XML: ${root.error}` }
}

/** An ad server's VAST response, or why it is not one (VAST error 100). */
export const vastOf = (text: string): Result<Vast, string> => {
  const root = documentOf(text)
  return root.ok ? vastFrom(root.value) : root
}

/** Each `<Error>` URI with `[ERRORCODE]` filled in (VAST 4.3 2.3.6.2). */
export const errorUrlsOf = (templates: ReadonlyArray<string>, code: number): ReadonlyArray<string> =>
  templates.map((template) => template.replaceAll("[ERRORCODE]", String(code)))

/** The InLine `ad` as reached through `wrappers`, outermost first; `null` when it has no Linear creative to stitch. */
export const resolvedOf = (ad: InLine, wrappers: ReadonlyArray<Wrapper>): ResolvedAd | null => {
  if (ad.duration === null || ad.duration <= 0) return null
  const chain = [...wrappers, ad]
  return {
    id: ad.id,
    adSystem: ad.adSystem,
    adTitle: ad.adTitle,
    sequence: wrappers[0]?.sequence ?? ad.sequence,
    universalAdId: ad.universalAdId,
    duration: ad.duration,
    mediaFiles: ad.mediaFiles,
    impressions: chain.flatMap(({ impressions }) => impressions),
    errors: chain.flatMap(({ errors }) => errors),
    tracking: chain.flatMap(({ tracking }) => tracking),
    extras: {
      ...ad.extras,
      adVerifications: chain.flatMap(({ extras }) => extras.adVerifications),
      extensions: chain.flatMap(({ extras }) => extras.extensions),
      videoClicks: { ...ad.extras.videoClicks, clickTracking: chain.flatMap(({ extras }) => extras.videoClicks.clickTracking) }
    }
  }
}

/** An InLine ad's overlays as reached through `wrappers`, which the player renders over the content. */
export interface Overlay {
  readonly id: string | null
  readonly adSystem: string | null
  readonly impressions: ReadonlyArray<string>
  readonly errors: ReadonlyArray<string>
  readonly tracking: ReadonlyArray<Tracking>
  readonly nonLinears: ReadonlyArray<NonLinear>
}

/**
 * The InLine `ad`'s non-linear creatives as reached through `wrappers`, or `null` when it has none. The ad's
 * impressions are the overlay's only when it has no Linear creative, which sends them already.
 */
export const overlayOf = (ad: InLine, wrappers: ReadonlyArray<Wrapper>): Overlay | null => {
  if (ad.nonLinears.length === 0) return null
  const chain = [...wrappers, ad]
  return {
    id: ad.id,
    adSystem: ad.adSystem,
    impressions: ad.duration === null || ad.duration <= 0 ? chain.flatMap(({ impressions }) => impressions) : [],
    errors: chain.flatMap(({ errors }) => errors),
    tracking: chain.flatMap(({ nonLinearTracking }) => nonLinearTracking),
    nonLinears: ad.nonLinears
  }
}

/**
 * A break's pod in `sequence` order, each slot `null` whose sequenced ad yielded none, and its buffet: the stand-alone
 * ads that may take a failed slot's place (VAST 4.3 3.3.1, MediaTailor's ad buffet). With no pod, the stand-alone
 * ads are the slots, in document order, and there is no buffet.
 */
export interface Pod<Ad> {
  readonly slots: ReadonlyArray<Ad | null>
  readonly buffet: ReadonlyArray<Ad>
}

/** The pod of `ads`, `unresolved` the sequences of the sequenced ads that yielded none. */
export const podOf = (ads: ReadonlyArray<ResolvedAd>, unresolved: ReadonlyArray<number>): Pod<ResolvedAd> => {
  const sequenced = ads.filter(({ sequence }) => sequence !== null)
  const standAlone = ads.filter(({ sequence }) => sequence === null)
  if (sequenced.length === 0) return { slots: standAlone, buffet: [] }
  const slots = [...sequenced.map((ad) => ({ sequence: ad.sequence!, ad })), ...unresolved.map((sequence) => ({ sequence, ad: null }))]
  return { slots: slots.sort((a, b) => a.sequence - b.sequence).map(({ ad }) => ad), buffet: standAlone }
}

/**
 * What plays in a break of `seconds` (`null` for no bound): each slot whose ad `playedOf` gives seconds that fit, and
 * in place of one it gives `null` (it cannot play) or seconds that do not fit, the first unused buffet ad that plays
 * and fits. A pod is truncated at the first ad that does not fit and that none can take the place of.
 */
export const filledOf = <Ad>({ buffet, slots }: Pod<Ad>, seconds: number | null, playedOf: (ad: Ad) => number | null): ReadonlyArray<Ad> => {
  const taken: Array<Ad> = []
  const used = new Set<Ad>()
  let filled = 0
  const fits = (played: number | null): played is number => played !== null && (seconds === null || filled + played <= seconds + VAST_TIME_PRECISION)
  for (const slot of slots) {
    const played = slot === null ? null : playedOf(slot)
    const chosen = slot !== null && fits(played) ? slot : buffet.find((ad) => !used.has(ad) && fits(playedOf(ad)))
    if (chosen === undefined) {
      if (played !== null) break
      continue
    }
    used.add(chosen)
    taken.push(chosen)
    filled += playedOf(chosen)!
  }
  return taken
}

/** What an encoder in this package reads: an mp4, QuickTime or WebM container, or an audio file. */
const CONFORMABLE = /^(video\/(mp4|quicktime|webm|x-m4v)|audio\/(mp4|aac|mpeg))$/

const conformable = (file: MediaFile) => file.type !== null && CONFORMABLE.test(file.type) && !isVpaid(file)

/**
 * The file to conform to a ladder whose tallest rung is `height`: the Mezzanine when there is one, since VAST
 * 4.3 3.9.2 gives it to stitchers for exactly this; else the smallest progressive file at least that tall,
 * else the tallest. `undefined` is VAST error 403.
 */
export const sourceFileOf = (files: ReadonlyArray<MediaFile>, height: number): MediaFile | undefined => {
  const mezzanine = files.find((file) => file.mezzanine && conformable(file))
  if (mezzanine !== undefined) return mezzanine
  const usable = files.filter((file) => !file.mezzanine && file.delivery === "progressive" && conformable(file)).sort((a, b) => a.height - b.height)
  return usable.find((file) => file.height >= height) ?? usable.at(-1)
}

const HLS_TYPES: ReadonlySet<string> = new Set(["application/x-mpegurl", "application/vnd.apple.mpegurl"])

const DASH_TYPE = "application/dash+xml"

const streamingOfType = (files: ReadonlyArray<MediaFile>, of: (type: string) => boolean) =>
  files.find((file) => !file.mezzanine && file.delivery === "streaming" && file.type !== null && of(file.type) && !isVpaid(file))

/** The ad already packaged as HLS, else as DASH, played as it is under MediaTailor's `StreamingMediaFileConditioning: NONE`; `undefined` is VAST error 403. */
export const streamingFileOf = (files: ReadonlyArray<MediaFile>): MediaFile | undefined =>
  streamingOfType(files, (type) => HLS_TYPES.has(type)) ?? streamingOfType(files, (type) => type === DASH_TYPE)

const QUARTILES:ReadonlyArray<readonly [string, number]> = [["start", 0], ["firstQuartile", 0.25], ["midpoint", 0.5], ["thirdQuartile", 0.75], ["complete", 1]]

/** A `progress` offset in seconds of a `duration` ad, or `null` when it is neither a clock nor a percentage. */
const offsetOf = (offset: string, duration: number) => {
  const percent = percentOf(offset)
  return percent === null ? clockOf(offset) : percent * duration
}

/** Each event's second of the ad, or `null` for an event no segment marks (a click, a pause). */
const secondOf = ({ event, offset }: Tracking, duration: number) => {
  if (event === "progress") return offset === null ? null : offsetOf(offset, duration)
  const quartile = QUARTILES.find(([name]) => name === event)
  return quartile === undefined ? null : quartile[1] * duration
}

/** A tracking event a client sends itself: its VAST event name, its URLs, and the second of the ad it is sent at. */
export interface TrackedEvent {
  readonly type: string
  readonly urls: ReadonlyArray<string>
  readonly at: number
}

/** The ad's impression and each tracking event a second of it marks: what a client-side tracker sends, and when. */
export const trackedEventsOf = (ad: ResolvedAd): ReadonlyArray<TrackedEvent> => [
  ...(ad.impressions.length === 0 ? [] : [{ type: "impression", urls: ad.impressions, at: 0 }]),
  ...ad.tracking.flatMap((tracking) => {
    const at = secondOf(tracking, ad.duration)
    return at === null ? [] : [{ type: tracking.event, urls: [tracking.url], at }]
  })
]

/**
 * The beacons an ad stitcher sends for an ad as the viewer reaches each point of it (VAST 4.3 1.1.2, 2.3.4):
 * every `<Impression>` together with `start`, then each quartile and `progress` offset, in the order they play.
 */
export const beaconsOf = (ad: ResolvedAd): ReadonlyArray<Beacon> =>
  trackedEventsOf(ad).map(({ at, urls }) => ({ at, urls })).sort((a, b) => a.at - b.at)

/** One SVTA2053-2 tracking event: a VAST event's name and URLs, and a `progress` event's second of the ad. */
export interface SignaledEvent {
  readonly type: string
  readonly urls: ReadonlyArray<string>
  readonly offset?: number
}

const signaledOf = (ad: ResolvedAd): ReadonlyArray<SignaledEvent> =>
  trackedEventsOf(ad).map(({ at, type, urls }) => (type === "progress" ? { type, urls, offset: at } : { type, urls }))

/**
 * The SVTA2053-2 Ad Creative Signaling slot for an ad an interstitial plays: the asset list's `X-AD-CREATIVE-SIGNALING`
 * member, where a player such as shaka reads client-side tracking. Under `"server"` reporting it lists none, as
 * MediaTailor omits an SGAI asset list's tracking when it beacons from the ad's segment requests itself.
 */
export const signalingOf = (ad: ResolvedAd, start: number, reporting: "server" | "client") => ({
  version: 2,
  type: "slot",
  payload: [{ type: "linear", start, duration: ad.duration, tracking: reporting === "server" ? [] : signaledOf(ad) }]
})

/**
 * An ad tag with each `[name]` replaced by `variables[name]`, URL-encoded, and a `[name]` it does not state by nothing, as
 * MediaTailor's dynamic ad variables: `[session.id]`, `[player_params.<name>]`, `[avail.index]`, `[scte.<field>]` or any
 * name the host fills. `[ERRORCODE]` is left for `errorUrlsOf`.
 */
export const adTagOf = (template: string, variables: Readonly<Record<string, string | number>>): string =>
  template.replaceAll(/\[([\w.-]+)\]/g, (whole, name: string) => {
    if (name === "ERRORCODE") return whole
    const value = variables[name]
    return value === undefined ? "" : encodeURIComponent(String(value))
  })

/** The dynamic ad variables of a session's `index`th avail, which a host merges `session.id` and its `player_params.<name>` into. */
export const availVariablesOf = (avail: { readonly duration: number }, index: number) => ({
  "session.avail_duration_secs": Math.round(avail.duration),
  "session.avail_duration_ms": Math.round(avail.duration * 1000),
  "avail.index": index
})
