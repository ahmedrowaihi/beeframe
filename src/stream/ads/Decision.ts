import { Bounded } from "beeframe/base/Bounded"
import { sum } from "beeframe/base/Numbers"
import { type Fetch } from "beeframe/packager/Fetch"
import { attempt, type Clock, type Gen, memo, promised, run, SYSTEM_CLOCK, type ValueOf, wait } from "beeframe/gen/Gen"
import type { Target } from "mediabunny"
import { assetListOf } from "beeframe/breaks/HlsStitch"
import type { Rendition } from "beeframe/encoder/Encode"
import { type HardwareAcceleration, REPRODUCIBLE } from "beeframe/encoder/Coding"
import { type BreakRequest, BreaksUnavailable, NO_BREAKS, type PlannedBreak, type Viewer } from "beeframe/packager/Breaks"
import { SESSION_PARAM } from "beeframe/packager/serve/Request"
import type { Stream, StreamRule } from "beeframe/packager/Stream"
import { PLAYLIST_BYTES } from "beeframe/packager/Upstream"
import { type Conformed, conformerOf, digestOf, type Prefetched } from "./Conform.ts"
import { type AdsEvent, NO_ADS_EVENTS } from "./Events.ts"
import { NOTHING, type Resolved, reporterOf, resolverOf } from "./Resolve.ts"
import { deliveryOf, sessionsOf } from "./Session.ts"
import { adKeyOf, assetListFor, type Break, landedOf, listedFor, overlaidFor, overlaySecondsOf, type Placed, planOf, returnedOf, splicedFor, type Splicing } from "./Splice.ts"
import { adTagOf, availVariablesOf, filledOf, type Pod, podOf, type ResolvedAd, type Vast, VAST_TIME_PRECISION, WRAPPER_DEPTH } from "./Vast.ts"
import { type AdSchedule, type AdsRequest, type Avail, type AvailSchedule, filledRequestOf, type Bumpers, consumes, type Delivered, personalizedOf, type Prefetch, unsuppressedOf, within } from "./Schedule.ts"

/**
 * The dynamic ad variables a request fills a tag with: the session's and its viewer's, the avail's when it is one (a live
 * one's `avail.source_content_time_epoch_ms` too), and each player param as `player_params.<name>`.
 */
const variablesOf = (request: BreakRequest, viewer: Viewer, avail: { readonly at: number; readonly duration: number; readonly index: number } | null) => {
  const variables: Record<string, string | number> = Object.fromEntries(Object.entries(request.playerParams).map(([name, value]) => [`player_params.${name}`, value]))
  if (request.session !== null) Object.assign(variables, { "session.id": request.session, "session.uuid": request.session })
  const stated = { "session.client_ip": viewer.clientIp, "session.user_agent": viewer.userAgent, "session.referer": viewer.referer, "session.accept_language": viewer.acceptLanguage }
  for (const [name, value] of Object.entries(stated)) if (value !== null) variables[name] = value
  if (avail !== null) Object.assign(variables, availVariablesOf(avail, avail.index))
  if (avail !== null && request.live) variables["avail.source_content_time_epoch_ms"] = Math.round(avail.at * 1000)
  return variables
}

/** MediaTailor's `[avail.random]`, from 0 to 10,000,000,000: drawn once for an avail, so every request deciding it asks the same (FNV-1a of `seed`). */
const availRandomOf = (seed: string) => {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(seed)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return Number(hash % 10_000_000_001n)
}

/** A prefetch's retrieval is made for no viewer: MediaTailor fills none of its `session.*` variables. */
const UNSEEN: Viewer = { clientIp: null, userAgent: null, referer: null, acceptLanguage: null }

export interface VastBreaksOptions {
  /** Every VAST, VMAP, media file and error request goes through it. */
  readonly fetch: Fetch
  /** What a media playlist's ads are decided by; `null` plays none. */
  readonly scheduleOf: (request: BreakRequest) => AdSchedule | null
  /** Where this origin's streams are served, absolute and ending in `/`: a spliced ad's segments are served there. */
  readonly origin: string
  /**
   * The renditions the stream was encoded with, in the order its files are listed, so a conformed ad's `v0`, `a0`… are
   * the stream's own: the same codecs, rungs and encoder, and so the same timescale.
   */
  readonly ladder: ReadonlyArray<Rendition>
  /** The stream's segment length: the key-frame interval an ad is conformed at, and `serve`'s `progressiveSegmentSeconds`. */
  readonly segmentSeconds: number
  /** Where a conformed ad's file at `path` is written, and the URL `fetch` reads it back from. */
  readonly targetOf: (path: string) => Target
  readonly urlOf: (path: string) => string
  /** Wrappers followed before an InLine; `WRAPPER_DEPTH`. */
  readonly wrapperDepth: number
  /** Wrapper fetches one decision may make across all its chains; `WRAPPERS_FOLLOWED`. */
  readonly wrappersFollowed: number
  /** A VMAP's breaks whose ad tags are asked at once, as MediaTailor's `AdsPersonalizationConcurrency`; `VMAP_BREAKS_AT_ONCE`. */
  readonly vmapBreaksAtOnce: number
  /** The most bytes read of one VAST or VMAP response; `VAST_BYTES`. */
  readonly vastBytes: number
  /** The most bytes read of one creative's media file; `MEDIA_BYTES`. */
  readonly mediaBytes: number
  /** How long after a creative fails to conform a later decision tries it again; `RETRY_SECONDS`. */
  readonly retryAfterSeconds: number
  /** Viewer sessions one instance remembers: what each was decided, who it is, and the tracking of each ad placed for it; `DECISIONS_KEPT`. */
  readonly decisionsKept: number
  /** Creatives one instance remembers conformed, packaged, failed or measured; `CREATIVES_KEPT`. */
  readonly creativesKept: number
  /** How long conforming one creative may take before it is given up. */
  readonly conformTimeoutSeconds: number
  readonly hardwareAcceleration: HardwareAcceleration
  /** The most one preconditioned creative's HLS playlist may come to; `PLAYLIST_BYTES`. */
  readonly playlistBytes: number
  /** What retries, prefetch windows and conform timeouts are timed by; `SYSTEM_CLOCK`. */
  readonly clock: Clock
  /**
   * `client`: a request's `sessionId` is the session it names. `minted`: only an id `sessionInit` or `implicitSessions`
   * minted is one, as MediaTailor's are; any other plays its ads as a request naming none, and its `tracking` is a 404.
   */
  readonly sessionIds: "client" | "minted"
  /** Where the host routes `tracking`, absolute and ending in `/`: a session initialization's `trackingUrl` is the session under it. */
  readonly trackingOrigin: string
  /**
   * Where the host routes `assetList`, absolute and ending in `/`, as MediaTailor's server-guided ad insertion: an
   * `interstitial-list` break's `X-ASSET-LIST` is a URL under it, its media playlist the same for every viewer, and its
   * ads decided when the player fetches the list. `null` writes each decided list into the playlist as a `data:` URI.
   */
  readonly assetListOrigin: string | null
  /** Hears every ad decision interaction as it happens, MediaTailor's ADS interaction log; `NO_ADS_EVENTS` hears none. */
  readonly onEvent: (event: AdsEvent) => void
}

/** Enough for every concurrent viewer of a mid-sized service on one instance; a decision is a few hundred bytes. */
export const DECISIONS_KEPT = 10_000

/** Every creative a mid-sized service's ad server rotates through; each is an index of a spot's few segments. */
export const CREATIVES_KEPT = 10_000

/** Conforming a 30 s spot onto a five-rung ladder in software is a minute or two; ten is a creative that will not. */
export const CONFORM_SECONDS = 600

/** Five deep with a few Ads at each level is dozens of fetches; a decision that wants more is a fan-out. */
export const WRAPPERS_FOLLOWED = 32

/** MediaTailor's default `AdsPersonalizationConcurrency`. */
export const VMAP_BREAKS_AT_ONCE = 3

/** A VAST document is kilobytes; a megabyte is an ad server that is not sending one. */
export const VAST_BYTES = 1024 * 1024

/** A creative is a spot of tens of seconds; half a gibibyte is a file that is not one. */
export const MEDIA_BYTES = 512 * 1024 * 1024

/** Long enough that a creative whose host is down is not hammered, short enough that a recovered one plays again. */
export const RETRY_SECONDS = 60

export const VAST_DEFAULTS = {
  wrapperDepth: WRAPPER_DEPTH,
  wrappersFollowed: WRAPPERS_FOLLOWED,
  vmapBreaksAtOnce: VMAP_BREAKS_AT_ONCE,
  vastBytes: VAST_BYTES,
  mediaBytes: MEDIA_BYTES,
  retryAfterSeconds: RETRY_SECONDS,
  decisionsKept: DECISIONS_KEPT,
  creativesKept: CREATIVES_KEPT,
  conformTimeoutSeconds: CONFORM_SECONDS,
  hardwareAcceleration: REPRODUCIBLE,
  playlistBytes: PLAYLIST_BYTES,
  clock: SYSTEM_CLOCK,
  sessionIds: "client",
  assetListOrigin: null,
  onEvent: NO_ADS_EVENTS
} satisfies Partial<VastBreaksOptions>

/**
 * A stream's `breaks`, the rule that serves the ads they splice beside the deployment's own streams, `tracking`, the
 * client-side tracking of a session at `<anything>/<sessionId>` over the fetch contract, and `close` on shutdown, which
 * stops the conforms and beacons still running.
 */
export interface VastBreaks {
  readonly breaks: NonNullable<Stream["breaks"]>
  readonly streamOf: (rule: StreamRule) => StreamRule
  readonly tracking: (request: Request) => Promise<Response>
  /**
   * MediaTailor's explicit session initialization: a `POST` to `<anything>/<stream>/<manifest>` (`MANIFESTS`), its JSON
   * body's optional `adsParams` the session's player params, `reportingMode` (`client` or `server`) its reporting and
   * `adSignaling: { enabled }` its ad ID decoration (`Delivered.adSignaling`),
   * answered with the `manifestUrl` under `origin` that names a newly minted session and the session's `trackingUrl`.
   */
  readonly sessionInit: (request: Request) => Promise<Response>
  /**
   * An interstitial's asset list at `<assetListOrigin>/<break>` under server-guided insertion, decided for the session its
   * query names (`sessionId`, else the `_HLS_primary_id` an HLS client adds) and the viewer its headers state.
   */
  readonly assetList: (request: Request) => Promise<Response>
  /**
   * `handler` (the origin's `fetch`) with MediaTailor's implicit session initialization in front: a master playlist or MPD
   * requested without a `sessionId` is answered as the one naming a newly minted session, uncacheable.
   */
  readonly implicitSessions: (handler: (request: Request) => Promise<Response>) => (request: Request) => Promise<Response>
  readonly close: () => Promise<void>
}

/** A break announced under server-guided insertion, decided when its asset list is fetched. */
interface Guided {
  readonly asked: Asked
  readonly request: BreakRequest
  readonly reporting: Delivered["reporting"]
}

/** A decided break before it settles: its bumpers, and its pod, whose buffet fills the slots that do not conform in time. */
interface Decided extends Omit<Break<Prefetched>, "ads"> {
  readonly start: ReadonlyArray<Prefetched>
  readonly pod: Pod<Prefetched>
  readonly end: ReadonlyArray<Prefetched>
}

/**
 * One break to decide, whichever schedule listed it: an avail's tag to request, or a VMAP break's VAST, read in place or
 * requested when the VMAP was; which of its ads the break admits, and the beacons around it.
 */
interface Asked {
  readonly at: number
  readonly duration: number
  readonly source: { readonly tag: string; readonly request: AdsRequest } | { readonly vast: Vast | null }
  /** A live avail's own identity, its tag before it is filled, which a shorter `duration` (an early return) keeps; `null` for any other break. */
  readonly slot: string | null
  readonly admits: { readonly linear: boolean; readonly nonLinear: boolean }
  readonly breakStart: ReadonlyArray<string>
  readonly breakEnd: ReadonlyArray<string>
  readonly prefetch: Prefetch | null
  readonly threshold: number | null
  readonly bumpers: Bumpers
  readonly slate: string | null
  readonly session: string | null
  readonly viewer: Viewer
  readonly conditioning: Delivered["conditioning"]
  /** The schedule's, unfilled: what a consumed prefetch's retrieval was requested by. */
  readonly adsRequest: AdsRequest
}

/** What a break is decided and settled once by: a live avail by its own identity, so an early return shortens what it decided. */
const keyOf = (asked: Asked) => (asked.slot === null ? JSON.stringify(asked) : JSON.stringify({ ...asked, duration: null, source: null }))

/**
 * An ad decision client in the place of AWS Elemental MediaTailor's: a stream's `breaks` that asks a VAST 4.x ad server
 * (2.0 and 3.0 read alike) what plays, follows its Wrappers to `wrapperDepth`, fills each break with its pod in
 * sequence between its bumpers, and stitches each ad conformed to the stream's own ladder. Each avail is decided, and its
 * creatives start conforming, as soon as `scheduleOf` lists it, so an avail listed before it airs is prefetched. A break
 * settles for a session once: a live one when the playlist it is asked for reaches it (`BreakRequest.edge`) or when every
 * ad in it is conformed, unannounced until then, and a finished stream's on the first request. An ad not conformed when
 * its break settles is skipped, with VAST error 407 (VAST 4.3 1.1.2), and the seconds a replacing break's ads leave
 * unfilled play the schedule's `slate`, else the content; one whose ads fall short of it by more than its
 * `personalizationThreshold` plays the content. What settles is kept per `sessionId`, so every
 * rendition of one session plays the same ads, and the ads' beacons are the origin's to send as that session plays them,
 * or the player's from `tracking`. A session's live edge at its first request is where it joined: what `suppression`
 * measures from, and where its `preRoll` plays, `PRE_ROLL_SEGMENTS` segments behind it, in place of the content and of any avail
 * starting under it.
 *
 * It is a function the host passes as `Stream.breaks`, not a mode of the origin, and `streamOf` serves the
 * conformed ads under `AD_STREAM` names beside the host's own rule. Its jobs are modules of their own: `Resolve` asks
 * the ad server, `Conform` conforms each creative, `Splice` writes each break as the stream's `PlannedBreak`s, and
 * `Session` keeps each viewer session and answers its endpoints.
 */
export const vastBreaks = (options: VastBreaksOptions): VastBreaks => {
  const { clock, decisionsKept, fetch, onEvent, wrappersFollowed } = options
  const stopping = new AbortController()
  const running = new Set<Promise<void>>()
  const background = (body: Gen<unknown>) => {
    const done = run(body, stopping.signal).then(() => {}, (cause) => {
      if (!stopping.signal.aborted) onEvent({ type: "DEFECT", error: String(cause) })
    })
    running.add(done)
    void done.finally(() => running.delete(done))
  }
  const { adsFrom, errored, resolvedAt, vmapListedOf } = resolverOf({ ...options, reported: reporterOf(fetch, onEvent, background) })
  const conformer = conformerOf({ ...options, errored, background })
  const { playedOf, prefetched } = conformer
  const settled = new Bounded<string, Placed>({ capacity: decisionsKept })
  const retrieved = new Bounded<string, true>({ capacity: decisionsKept })
  const claimed = new Bounded<string, number>({ capacity: decisionsKept })
  const guided = new Bounded<string, Guided>({ capacity: decisionsKept })
  const sessions = sessionsOf({
    ...options,
    sessionsKept: decisionsKept,
    assetListOf: async (id, session, viewer, signal) => {
      const pending = guided.get(id)
      if (pending === undefined) return undefined
      const seen = sessions.viewerOf(session, viewer)
      const listed = await run(guidedListOf({
        asked: { ...pending.asked, session, viewer: seen },
        request: { ...pending.request, session, viewer: seen, edge: null },
        reporting: pending.reporting
      }), signal)
      if (listed.ok) return listed.value
      onEvent({ type: "ERROR_ASSET_LIST", id, error: listed.error.error })
      return assetListOf([], "number")
    }
  })
  const splicing: Splicing = { origin: options.origin, segmentSeconds: options.segmentSeconds, track: sessions.track }

  function* decidedOf(
    at: number,
    duration: number,
    resolved: Resolved,
    { breakEnd, breakStart, bumpers, conditioning, slate }: Pick<Asked, "breakStart" | "breakEnd" | "bumpers" | "slate" | "conditioning">
  ): Gen<Decided> {
    const start = yield* conformer.bumperOf(bumpers.start)
    const end = yield* conformer.bumperOf(bumpers.end)
    const bumped = sum([...start, ...end].map((ad) => ad.duration))
    const { buffet, slots } = podOf(resolved.ads.map(playedOf), resolved.unresolved)
    const fitting = buffet.filter((ad) => duration === 0 || ad.duration <= duration - bumped + VAST_TIME_PRECISION)
    const each = function*(ads: ReadonlyArray<ResolvedAd>, bumper: boolean) {
      const all: Array<Prefetched> = []
      for (const ad of ads) all.push(...(yield* prefetched(ad, bumper, bumper ? "transcode" : conditioning, slate)))
      return all
    }
    const prefetchedSlots: Array<Prefetched | null> = []
    for (const slot of slots) prefetchedSlots.push(slot === null ? null : (yield* prefetched(slot, false, conditioning, slate))[0] ?? null)
    const slated = slate === null || duration === 0 ? [] : yield* conformer.slateOf(slate)
    return {
      at,
      duration,
      start: yield* each(start, true),
      pod: { slots: prefetchedSlots, buffet: yield* each(fitting, false) },
      end: yield* each(end, true),
      slate: slated[0] ?? null,
      overlays: resolved.overlays,
      breakStart,
      breakEnd
    }
  }

  const retrievals = memo<Resolved, BreaksUnavailable>({ capacity: decisionsKept })
  const retrievalKeyOf = (prefetch: Prefetch, session: string) => JSON.stringify({ prefetch, session })
  const retrievalOf = (prefetch: Prefetch, session: string, { adsRequest, conditioning, slate }: Pick<AvailSchedule, "adsRequest" | "conditioning" | "slate">) =>
    retrievals.get(retrievalKeyOf(prefetch, session), function*() {
      const resolved = yield* resolvedAt(prefetch.vast, filledRequestOf(adsRequest, {}), { left: wrappersFollowed }, UNSEEN)
      for (const ad of resolved.ads) yield* prefetched(playedOf(ad), false, conditioning, slate)
      return resolved
    })

  function* decide(asked: Asked) {
    const { admits, at, duration, prefetch, session, source, viewer } = asked
    const budget = { left: wrappersFollowed }
    let resolved = NOTHING
    if (prefetch !== null && session !== null) resolved = yield* retrievalOf(prefetch, session, asked)
    else if ("tag" in source) resolved = yield* resolvedAt(source.tag, source.request, budget, viewer)
    else if (source.vast !== null) resolved = yield* adsFrom(source.vast, [], budget, viewer)
    const admitted = { ads: admits.linear ? resolved.ads : [], overlays: admits.nonLinear ? resolved.overlays : [], unresolved: admits.linear ? resolved.unresolved : [] }
    return yield* decidedOf(at, duration, admitted, asked)
  }

  const vmapBreaks = memo<ValueOf<ReturnType<typeof vmapListedOf>>, BreaksUnavailable>({ capacity: decisionsKept })

  const decisions = memo<Decided, BreaksUnavailable>({ capacity: decisionsKept })

  const recorded = (session: string, live: boolean, key: string, placed: Placed, landed: number) =>
    sessions.record(session, live, key, {
      at: placed.at,
      landed,
      replaces: placed.duration,
      ads: placed.ads.map(({ ad, bumper }) => ({ ad, bumper })),
      overlays: placed.overlays,
      overlaySeconds: overlaySecondsOf(placed),
      breakStart: placed.breakStart,
      breakEnd: placed.breakEnd
    })

  function* settledOf(asked: Asked, decided: Decided, request: BreakRequest): Gen<ReadonlyArray<Placed>> {
    const key = `${keyOf(asked)}\n${decided.at}`
    const conformances = new Map<Prefetched, ValueOf<ReturnType<typeof conformer.conformanceOf>>>()
    for (const each of [...decided.start, ...decided.pod.slots.flatMap((slot) => slot ?? []), ...decided.pod.buffet, ...decided.end]) {
      conformances.set(each, yield* conformer.conformanceOf(each.key))
    }
    const conformedOf = (each: Prefetched): Conformed | undefined => {
      const conformance = conformances.get(each)
      return conformance !== undefined && "index" in conformance ? conformer.conformedOf(each, conformance.index) : undefined
    }
    const needed = [...decided.start, ...decided.pod.slots.flatMap((slot) => slot ?? []), ...decided.end]
    const early = request.edge !== null && needed.some((each) => conformedOf(each) === undefined) && request.edge < decided.at
    const slate = decided.slate === null ? null : yield* conformer.conformanceOf(decided.slate.key)
    const slated = decided.slate !== null && slate !== null && "index" in slate ? conformer.conformedOf(decided.slate, slate.index) : null
    const kept = settled.get(key)
    const returning = (placed: Placed) => {
      if (!request.live || asked.duration >= placed.duration - VAST_TIME_PRECISION) return [placed]
      const returned = returnedOf(placed, asked.duration)
      settled.set(key, returned)
      if (request.session !== null) recorded(request.session, request.live, key, returned, returned.at)
      return [returned]
    }
    if (kept !== undefined) return returning(kept)
    if (early || (request.edge !== null && decided.slate !== null && slated === null && request.edge < decided.at)) return []
    const start = decided.start.flatMap((each) => conformedOf(each) ?? [])
    const end = decided.end.flatMap((each) => conformedOf(each) ?? [])
    const bumped = sum([...start, ...end].map(({ ad }) => ad.duration))
    const pod = filledOf(decided.pod, decided.duration === 0 ? null : decided.duration - bumped, (each) => conformedOf(each)?.ad.duration ?? null).map((each) => conformedOf(each)!)
    const conformed = pod.length === 0 ? [] : [...start, ...pod, ...end]
    const filled = sum(pod.map(({ ad }) => ad.duration))
    const fits = personalizedOf(decided.duration, filled, asked.threshold)
    const placed = { ...decided, ads: pod.length > 0 && fits ? conformed : [], slate: fits ? slated : null }
    settled.set(key, placed)
    const played = placed.ads.filter(({ bumper }) => !bumper)
    onEvent(played.length > 0
      ? { type: "FILLED_AVAIL", at: placed.at, duration: placed.duration, filled: sum(played.map(({ ad }) => ad.duration)), ads: played.length }
      : { type: "WARNING_NO_ADVERTISEMENTS", at: placed.at, duration: placed.duration })
    if (placed.overlays.length > 0) onEvent({ type: "FILLED_OVERLAY_AVAIL", at: placed.at, overlays: placed.overlays.length })
    if (request.session !== null) recorded(request.session, request.live, key, placed, !request.live && placed.duration === 0 && placed.ads.length > 0 ? landedOf(placed.at, request) : placed.at)
    for (const [{ ad }, conformance] of conformances) if ("error" in conformance) errored(ad.errors, conformance.error)
    return returning(placed)
  }

  function* retrieve({ adsRequest, conditioning, prefetches, slate }: AvailSchedule, session: string): Gen<void> {
    const now = clock.now() / 1000
    for (const prefetch of prefetches.filter(({ retrieval }) => within(retrieval, now))) {
      if ((yield* attempt(retrievalOf(prefetch, session, { adsRequest, conditioning, slate }))).ok) retrieved.set(retrievalKeyOf(prefetch, session), true)
    }
  }

  const consumerOf = (prefetches: ReadonlyArray<Prefetch>, avail: Avail, session: string): Prefetch | null | "waiting" => {
    const now = clock.now() / 1000
    const matching = prefetches.filter((prefetch) => consumes(prefetch, avail))
    for (const prefetch of matching) {
      const key = retrievalKeyOf(prefetch, session)
      if (!retrieved.has(key)) continue
      const claim = claimed.get(key)
      if (claim === avail.at) return prefetch
      if (claim !== undefined) continue
      claimed.set(key, avail.at)
      return prefetch
    }
    return matching.some((prefetch) => !retrieved.has(retrievalKeyOf(prefetch, session)) && now <= prefetch.retrieval.end) ? "waiting" : null
  }

  function* availsAskedOf(schedule: AvailSchedule, request: BreakRequest): Gen<ReadonlyArray<Asked>> {
    const { session } = request
    const viewer = sessions.viewerOf(session, request.viewer)
    const join = request.live && session !== null && request.edge !== null ? sessions.joinOf(session, request, request.edge) : null
    const preRoll = join === null || schedule.preRoll === null
      ? []
      : [{ at: join.preRoll, duration: schedule.preRoll.maxDuration, vast: schedule.preRoll.vast, variables: {} }]
    const listed = [...schedule.avails].sort((a, b) => a.at - b.at)
    const filled = (avail: Avail, index: number) => {
      const variables = {
        ...avail.variables,
        ...variablesOf(request, viewer, { at: avail.at, duration: avail.duration, index }),
        "avail.random": availRandomOf(JSON.stringify([session, avail.at, avail.vast]))
      }
      return { ...avail, vast: adTagOf(avail.vast, variables), request: filledRequestOf(schedule.adsRequest, variables), slot: request.live ? JSON.stringify([avail.at, avail.vast, avail.variables]) : null }
    }
    const under = (avail: Avail) => preRoll.some((roll) => avail.at >= roll.at && avail.at < roll.at + roll.duration)
    const avails = join === null ? schedule.avails : schedule.avails.flatMap((avail) => {
      const kept = under(avail) ? null : unsuppressedOf(avail, schedule.suppression, join.edge)
      return kept === null ? [] : [kept]
    })
    if (session !== null) yield* retrieve(schedule, session)
    const { bumpers, personalizationThreshold: threshold } = schedule
    const asked = (avail: ReturnType<typeof filled>, prefetch: Prefetch | null): Asked =>
      ({ at: avail.at, duration: avail.duration, source: { tag: avail.vast, request: avail.request }, slot: avail.slot, admits: { linear: true, nonLinear: true }, breakStart: [], breakEnd: [], prefetch, threshold, bumpers, slate: schedule.slate, session, viewer, conditioning: schedule.conditioning, adsRequest: schedule.adsRequest })
    return [
      ...preRoll.map((roll) => ({ ...asked(filled(roll, 0), null), slate: null })),
      ...[...avails].sort((a, b) => a.at - b.at).flatMap((avail) => {
        const prefetch = session === null ? null : consumerOf(schedule.prefetches, avail, session)
        return prefetch === "waiting" ? [] : [asked(filled(avail, 1 + listed.findIndex(({ at, duration }) => avail.at >= at && avail.at <= at + duration)), prefetch)]
      })
    ]
  }

  function* vmapAskedOf(schedule: Delivered & { readonly vmap: string }, request: BreakRequest): Gen<ReadonlyArray<Asked>, BreaksUnavailable> {
    const { duration, session } = request
    if (duration === null) return []
    const viewer = sessions.viewerOf(session, request.viewer)
    const variables = { ...variablesOf(request, viewer, null), "avail.random": availRandomOf(JSON.stringify([session, schedule.vmap])) }
    const vmap = adTagOf(schedule.vmap, variables)
    const asking = filledRequestOf(schedule.adsRequest, variables)
    const listed = yield* vmapBreaks.get(JSON.stringify({ vmap, asking, duration, session, viewer }), () => vmapListedOf(vmap, asking, duration, viewer))
    return listed.map(({ admits, at, breakEnd, breakStart, vast }) =>
      ({ at, duration: 0, source: { vast }, slot: null, admits, breakStart, breakEnd, prefetch: null, threshold: null, bumpers: schedule.bumpers, slate: null, session, viewer, conditioning: schedule.conditioning, adsRequest: schedule.adsRequest }))
  }

  function* breaksOf(named: BreakRequest): Gen<ReadonlyArray<PlannedBreak>, BreaksUnavailable> {
    const request = named.session === null || sessions.isSession(named.session) ? named : { ...named, session: null }
    const stated = options.scheduleOf(request)
    if (stated === null) return NO_BREAKS
    const settings = sessions.settingsOf(request.session)
    const schedule = {
      ...stated,
      reporting: settings.reporting ?? stated.reporting,
      adSignaling: settings.adSignaling ?? stated.adSignaling,
      delivery: deliveryOf(stated, settings.insertion)
    }
    const guiding = schedule.delivery === "interstitial-list" ? options.assetListOrigin : null
    const asking = guiding === null ? request : { ...request, session: null, viewer: UNSEEN }
    const listed = "vmap" in schedule
      ? yield* vmapAskedOf(schedule, asking)
      : yield* availsAskedOf({ ...schedule, suppression: settings.suppression ?? schedule.suppression }, asking)
    const asked = settings.overlayAvails === false ? listed.map((each) => ({ ...each, admits: { ...each.admits, nonLinear: false } })) : listed
    if (guiding !== null) return yield* guidedOf(asked, asking, schedule.reporting, guiding)
    const placed: Array<Placed> = []
    for (const each of asked) placed.push(...(yield* settledOf(each, yield* decisions.get(keyOf(each), () => decide(each)), request)))
    return placed.flatMap((each) => [
      ...(schedule.delivery === "spliced" ? splicedFor(splicing, request, each, schedule) : listedFor(splicing, request, each, schedule.reporting)),
      ...overlaidFor(each)
    ])
  }

  function* guidedOf(asked: ReadonlyArray<Asked>, request: BreakRequest, reporting: Delivered["reporting"], at: string): Gen<ReadonlyArray<PlannedBreak>> {
    const planned: Array<PlannedBreak> = []
    for (const each of asked) {
      const id = yield* wait(digestOf(keyOf(each)))
      guided.set(id, { asked: each, request, reporting })
      planned.push({ asset: `${at}${id}`, plan: planOf(each.at, each.duration, "interstitial-list") })
    }
    return planned
  }

  function* guidedListOf({ asked, reporting, request }: Guided): Gen<string, BreaksUnavailable> {
    const [placed] = yield* settledOf(asked, yield* decisions.get(keyOf(asked), () => decide(asked)), request)
    return placed === undefined ? assetListOf([], "number") : assetListFor(splicing, request, placed, reporting)
  }

  return {
    breaks: (request, signal) => promised(breaksOf(request), signal),
    streamOf: (rule) => (requested) => {
      const key = adKeyOf(requested.name)
      if (key === undefined) return rule(requested)
      const source = conformer.sourceOf(key)
      if (source === undefined || requested.variant !== "") return undefined
      const session = new URL(requested.request.url).searchParams.get(SESSION_PARAM)
      return { source, beacons: (session === null ? undefined : sessions.beaconsOf(session, requested.name)) ?? [] }
    },
    tracking: sessions.tracking,
    sessionInit: sessions.sessionInit,
    assetList: sessions.assetList,
    implicitSessions: sessions.implicitSessions,
    close: async () => {
      stopping.abort()
      await Promise.all([...running, conformer.close(), ...[retrievals, vmapBreaks, decisions].map((each) => each.close())])
    }
  }
}
