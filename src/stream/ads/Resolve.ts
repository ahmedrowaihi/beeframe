import { type Fetch, fetchedOf } from "beeframe/packager/Fetch"
import { attempt, forEach, type Gen, tryWait } from "beeframe/gen/Gen"
import { BreaksUnavailable, type Viewer } from "beeframe/packager/Breaks"
import type { AdsEvent } from "./Events.ts"
import { type AdsRequest, GET_ADS_REQUEST } from "./Schedule.ts"
import { errorUrlsOf, type InLine, overlayOf, type Overlay, type ResolvedAd, resolvedOf, type Vast, type VastAd, VAST_ERROR, vastOf, type Wrapper } from "./Vast.ts"
import { positionOf, vmapOf } from "./Vmap.ts"

/** What one decision's VAST yielded: its ads, its overlays, and the sequences of the pod's ads that yielded none, each a slot its buffet may fill. */
export interface Resolved {
  readonly ads: ReadonlyArray<ResolvedAd>
  readonly overlays: ReadonlyArray<Overlay>
  readonly unresolved: ReadonlyArray<number>
}

export const NOTHING: Resolved = { ads: [], overlays: [], unresolved: [] }

/** Wrapper fetches one decision may still make across all its chains. */
export interface Budget {
  left: number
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

/** Each URL requested once in the background, one at a time, each outcome heard as `BEACON_FIRED` or `ERROR_FIRING_BEACON_FAILED`. */
export const reporterOf = (fetch: Fetch, onEvent: (event: AdsEvent) => void, background: (body: Gen<unknown>) => void) =>
  (urls: ReadonlyArray<string>) => {
    if (urls.length === 0) return
    background(forEach(urls, function*(url) {
      const sent = yield* attempt(tryWait(async (signal) => {
        const response = await fetch(new Request(url, { signal }))
        await response.body?.cancel()
      }, String))
      onEvent(sent.ok ? { type: "BEACON_FIRED", url } : { type: "ERROR_FIRING_BEACON_FAILED", url, error: sent.error })
    }, { concurrency: 1 }))
  }

export interface Resolving {
  readonly fetch: Fetch
  readonly onEvent: (event: AdsEvent) => void
  readonly reported: (urls: ReadonlyArray<string>) => void
  readonly vastBytes: number
  readonly wrapperDepth: number
  readonly vmapBreaksAtOnce: number
}

/**
 * Asking the ad server: each VAST or VMAP read through the viewer's headers and the schedule's request, every Wrapper
 * followed to `wrapperDepth` within a decision's `Budget`, and each VAST error code reported through its `<Error>` URIs.
 */
export const resolverOf = ({ fetch, onEvent, reported, vastBytes, vmapBreaksAtOnce, wrapperDepth }: Resolving) => {
  const errored = (templates: ReadonlyArray<string>, code: number) => {
    const urls = errorUrlsOf(templates, code)
    onEvent({ type: "VAST_ERROR", code, urls })
    reported(urls)
  }

  function* textAt(url: string, viewer: Viewer, request: AdsRequest, document: "VAST" | "VMAP") {
    onEvent({ type: "MAKING_ADS_REQUEST", url, document })
    const read = yield* attempt(tryWait(async () => new TextDecoder().decode((await fetchedOf(askedThrough(viewedThrough(fetch, viewer), request), url, { atMost: vastBytes })).bytes), (error) => new BreaksUnavailable({ error: String(error) })))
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

  function* adsFrom(vast: Vast, wrappers: ReadonlyArray<Wrapper>, budget: Budget, viewer: Viewer): Gen<Resolved> {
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

  function* wrapped(ad: Wrapper, wrappers: ReadonlyArray<Wrapper>, budget: Budget, viewer: Viewer): Gen<Resolved> {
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

  function* resolvedAt(url: string, request: AdsRequest, budget: Budget, viewer: Viewer) {
    const vast = parsedAt(url, yield* textAt(url, viewer, request, "VAST"))
    if (!vast.ok) return yield* new BreaksUnavailable({ error: `${url}: ${vast.error}` })
    return yield* adsFrom(vast.value, [], budget, viewer)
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
    }, { concurrency: vmapBreaksAtOnce })
  }

  return { errored, adsFrom, resolvedAt, vmapListedOf }
}
