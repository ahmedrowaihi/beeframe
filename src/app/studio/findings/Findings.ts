import { type Fault, refusedWith, TRACKS } from "beeframe/spec/media/Spec"
import { bufferLengthMs, entryStateOf, errorCodeOf, framesOf, isError, objectDurationMs } from "./Timeline.ts"
import { breakKeyOf, type BreakPlan, type Finding, type PlayerState, type Rule as RuleName, type ServedRequest, STATE, type TimelineEntry } from "beeframe/spec/sessions/Domain"
import { formatOfFile } from "beeframe/spec/scenarios/Domain"
import { stateSpans } from "./Metrics.ts"

const stated = (entry: TimelineEntry): PlayerState | null => (entry.kind === "player" ? entryStateOf(entry) : null)

/** Everything a rule reads beyond the recording itself. Required in full: a caller that omits one takes a judgement it never made. */
export interface RuleOptions {
  /** How far back a rule looks for a cause of what the player reported. */
  readonly windowMs: number
  /** How late a response may be before a rule calls it the cause. */
  readonly toleranceMs: number
  /** How long the decoded-frame count may stay flat while the player says it is playing before the picture is called frozen. */
  readonly frozenMs: number
  /** The proxied upstream's kind; `null` for a generated stream, whose files name their kind. */
  readonly format: "hls" | "dash" | null
  readonly faults: ReadonlyArray<Fault>
  readonly breaks: ReadonlyArray<BreakPlan>
  /** Rule names this deployment does not want reported. A rule still runs; its findings are dropped. */
  readonly silenced: ReadonlyArray<RuleName>
}

/** One judgement over a run. The timeline is sorted by `at`, so a rule can stop scanning at the edge of its window. */
type Rule = (
  requests: ReadonlyArray<ServedRequest>,
  timeline: ReadonlyArray<TimelineEntry>,
  options: RuleOptions
) => Array<Finding>

/** How far back a rule looks for a cause by default; a deployment whose player reports late needs longer. */
export const FINDINGS_WINDOW_MS = 10_000

/** How late a response may be before a rule calls it the cause of what the player reported. */
export const FINDINGS_TOLERANCE_MS = 2000

/** The report interval is 5 s, so flat across fewer than three reports cannot be told from a slow one. */
export const FINDINGS_FROZEN_MS = 10_000

/** A `304` is a delivery a player is perfectly happy with. */
const delivered = (status: number) => status === 200 || status === 206 || status === 304

const isMediaSegment = ({ segment }: ServedRequest) => Object.keys(segment).length > 0

/** Fires when a playing gap exceeds the last reported `bl + d` by `toleranceMs`. */
const playingWithoutSegments: Rule = (requests, timeline, { toleranceMs }) => {
  const served: Array<ServedRequest> = []
  for (const e of timeline) {
    if (e.kind !== "request") continue
    const request = requests[e.requestIndex]!
    if (isMediaSegment(request) && delivered(request.status)) served.push(request)
  }
  const findings: Array<Finding> = []
  let first = 0
  let known = 0
  for (const span of stateSpans(timeline)) {
    if (span.state !== STATE.playing) continue
    while (first < served.length && served[first]!.at < span.start) first++
    let start = span.start
    for (let i = first;; i++) {
      const inside = i < served.length && served[i]!.at <= span.end
      const end = inside ? served[i]!.at : span.end
      while (known < served.length && served[known]!.at <= start) known++
      const reference = served[known - 1]
      const buffer = bufferLengthMs(reference?.cmcd ?? null)
      if (reference !== undefined && buffer !== null) {
        const duration = objectDurationMs(reference.cmcd) ?? 0
        const gapMs = end - start
        if (gapMs - (buffer + duration) >= toleranceMs) {
          findings.push({
            rule: "playing-without-segments",
            at: start,
            claimed: `player reported ${buffer}ms of buffer plus a ${duration}ms object at ${reference.at}, then played ${gapMs}ms`,
            observed: `origin served no media segment between ${start} and ${end} (${gapMs}ms)`
          })
        }
      }
      if (!inside) break
      start = end
    }
  }
  return findings
}

const responseFaultOf = (request: ServedRequest) => request.faults.find((fault) => refusedWith(fault) !== null)

const segmentOf = (request: ServedRequest): ServedRequest["segment"] => {
  const fault = responseFaultOf(request)
  return fault === undefined || !("segment" in fault) ? request.segment : { ...request.segment, [fault.track]: fault.segment }
}

/** What the run claims about a fault nothing responded to; without event reports only a retry could have been seen at all. */
const claimedOf = (reported: boolean, attempts: number, windowMs: number): string => {
  if (!reported) {
    return `player sent no event reports (request-mode CMCD only), so only a retry could be seen, and none came within ${windowMs}ms`
  }
  if (attempts > 1) return `after ${attempts} attempts, player reported no error, no state change and no further retry within ${windowMs}ms`
  return `player reported no error, no state change and no retry within ${windowMs}ms`
}

/**
 * A retried fault is a reaction: any later request for the faulted segment number on any rendition of
 * its track. A fault is judged only once the recording covers its window.
 */
const faultWithoutReaction: Rule = (requests, timeline, { windowMs }) => {
  const reported = timeline.some((e) => e.kind !== "request")
  const end = timeline.at(-1)?.at ?? 0
  const attemptsByFault = new Map<string, number>()
  const firstHits = new Map<string, number>()
  const findings: Array<Finding> = []
  let stateAtFault: PlayerState | undefined
  let alarm = -1
  for (let index = 0; index < timeline.length; index++) {
    const entry = timeline[index]!
    if (entry.kind === "player" && isError(entry.cmcd)) alarm = index
    stateAtFault = stated(entry) ?? stateAtFault
    if (entry.kind !== "request") continue
    const faulted = requests[entry.requestIndex]!
    const responseFault = faulted.status < 400 ? undefined : responseFaultOf(faulted)
    if (responseFault === undefined) continue
    const fault = JSON.stringify(responseFault)
    const attempts = (attemptsByFault.get(fault) ?? 0) + 1
    attemptsByFault.set(fault, attempts)
    const firstHit = firstHits.get(fault) ?? index
    firstHits.set(fault, firstHit)
    const segment = segmentOf(faulted)
    const sameSegment = (other: ServedRequest) => {
      const addressed = segmentOf(other)
      return TRACKS.some((track) => segment[track] !== undefined && addressed[track] === segment[track])
    }
    if ((!reported && attempts > 1) || alarm > firstHit) continue
    let reacted = false
    for (let next = index + 1; next < timeline.length && !reacted; next++) {
      const e = timeline[next]!
      if (e.at > entry.at + windowMs) break
      const state = stated(e)
      reacted = (e.kind === "player" && isError(e.cmcd)) ||
        (state !== null && (stateAtFault === undefined || state !== stateAtFault)) ||
        (e.kind === "request" && sameSegment(requests[e.requestIndex]!))
    }
    if (reacted || entry.at + windowMs > end) continue
    findings.push({
      rule: "fault-without-reaction",
      at: entry.at,
      claimed: claimedOf(reported, attempts, windowMs),
      observed: `origin served ${faulted.file} with ${faulted.status} (fault ${responseFault.kind})`
    })
  }
  return findings
}

/** A response a fault shaped was not delivered as the stream describes it, whatever its status: the cause may be ours. */
const errorWithoutDeliveryCause: Rule = (requests, timeline, { windowMs }) => {
  const findings: Array<Finding> = []
  for (let index = 0; index < timeline.length; index++) {
    const e = timeline[index]!
    if (e.kind !== "player" || !isError(e.cmcd)) continue
    let recent = 0
    let allDelivered = true
    for (let before = index - 1; before >= 0 && timeline[before]!.at >= e.at - windowMs; before--) {
      const r = timeline[before]!
      if (r.kind !== "request") continue
      recent++
      const served = requests[r.requestIndex]!
      allDelivered &&= delivered(served.status) && served.faults.length === 0
    }
    if (recent === 0 || !allDelivered) continue
    findings.push({
      rule: "error-without-delivery-cause",
      at: e.at,
      claimed: `player reported error ${errorCodeOf(e.cmcd) ?? "unspecified"}`,
      observed: `origin served all ${recent} requests in the preceding ${windowMs}ms successfully`
    })
  }
  return findings
}

function isPlaylist(request: ServedRequest): boolean {
  return formatOfFile(request.file) !== null
}

/** RFC 8216bis 4.4.4.7: a segment tagged EXT-X-GAP SHOULD NOT be loaded. A dropped segment was in no playlist or SegmentTimeline served. */
const unlistedSegmentRequested: Rule = (requests, timeline) => {
  type Unlisted = Extract<Fault, { kind: "drop-segment" | "gap" }>
  const byFile = new Map<string, { readonly first: ServedRequest; readonly fault: Unlisted; attempts: number }>()
  for (const e of timeline) {
    if (e.kind !== "request") continue
    const request = requests[e.requestIndex]!
    const fault = isPlaylist(request)
      ? undefined
      : request.faults.find((f): f is Unlisted => f.kind === "drop-segment" || f.kind === "gap")
    if (fault === undefined) continue
    const seen = byFile.get(request.file)
    if (seen === undefined) byFile.set(request.file, { first: request, fault, attempts: 1 })
    else seen.attempts++
  }
  return [...byFile].map(([file, { attempts, fault, first }]): Finding => {
    const claimed = `player requested ${file} ${attempts === 1 ? "once" : `${attempts} times`}`
    return fault.kind === "gap"
      ? {
        rule: "gap-segment-requested",
        at: first.at,
        claimed,
        observed: `origin listed ${fault.track} segment ${fault.segment} with EXT-X-GAP, which RFC 8216bis 4.4.4.7 says SHOULD NOT be loaded`
      }
      : {
        rule: "dropped-segment-requested",
        at: first.at,
        claimed,
        observed: `origin removed ${fault.track} segment ${fault.segment} from every ${fault.track} playlist or SegmentTimeline it served (drop-segment)`
      }
  })
}

/**
 * RFC 8216bis 6.3.4: after an unchanged playlist, wait half a target duration. Compared within one freeze
 * of a track and one variant; a blocking reload (6.2.5.2) waits on the server, so it is never too fast.
 */
const stalePlaylistReload: Rule = (requests, timeline) => {
  const previous = new Map<string, ServedRequest>()
  const frozenAt = new Map<string, number>()
  const findings: Array<Finding> = []
  for (const e of timeline) {
    if (e.kind !== "request") continue
    const request = requests[e.requestIndex]!
    const fault = request.faults.find((f) => f.kind === "stale-playlist")
    if (!isPlaylist(request) || fault === undefined || request.targetDuration === null) continue
    const before = previous.get(fault.track)
    previous.set(fault.track, request)
    if (!frozenAt.has(fault.track)) frozenAt.set(fault.track, request.at)
    if (before === undefined || before.file !== request.file || request.at - frozenAt.get(fault.track)! > fault.seconds * 1000) continue
    const waitedMs = request.at - before.at
    const targetMs = request.targetDuration * 1000
    const fast = waitedMs < targetMs / 2 && !request.blocking
    if (!fast && waitedMs <= targetMs * 1.5) continue
    findings.push({
      rule: "stale-playlist-reload",
      at: request.at,
      claimed: `player reloaded ${request.file} ${waitedMs}ms after a reload that found it unchanged`,
      observed: fast
        ? `origin served it unchanged (stale-playlist); RFC 8216bis 6.3.4 says wait one-half the ${request.targetDuration}s target duration (${targetMs / 2}ms) before retrying`
        : `origin served it unchanged (stale-playlist); the player looked less often than every 1.5 target durations (${targetMs * 1.5}ms), after which RFC 8216bis 6.3.4 lets a client conclude the server is not behaving properly`
    })
  }
  return findings
}

const reloadAfterEndlist: Rule = (requests, timeline, { format }) => {
  const byFile = new Map<string, { readonly second: ServedRequest; count: number }>()
  const first = new Set<string>()
  for (const e of timeline) {
    if (e.kind !== "request") continue
    const request = requests[e.requestIndex]!
    if (!request.ended && !request.faults.some((f) => f.kind === "endlist-early")) continue
    if (!first.has(request.file)) first.add(request.file)
    else {
      const seen = byFile.get(request.file)
      if (seen === undefined) byFile.set(request.file, { second: request, count: 1 })
      else seen.count++
    }
  }
  return [...byFile].map(([file, { count, second }]): Finding => {
    const reloaded = `player reloaded ${file} ${count === 1 ? "once" : `${count} times`}`
    const how = second.faults.some((f) => f.kind === "endlist-early") ? "early (endlist)" : "when live.duration ran out"
    return format === "dash" || (format === null && formatOfFile(file) === "dash")
      ? {
        rule: "reload-after-endlist",
        at: second.at,
        claimed: `${reloaded} after it was served without MPD@minimumUpdatePeriod`,
        observed: `origin ended the MPD ${how}; DASH-IF Timing Model 13.6.1: without MPD@minimumUpdatePeriod the MPD will never be updated`
      }
      : {
        rule: "reload-after-endlist",
        at: second.at,
        claimed: `${reloaded} after it was served with EXT-X-ENDLIST`,
        observed: `origin ended the playlist ${how}; RFC 8216bis 4.4.3.4: no more Media Segments will be added`
      }
  })
}

/** One ad break on one track: what it plans to return at, and the inits and slots of it the player requested. */
interface Seen {
  readonly id: string
  readonly track: "video" | "audio"
  readonly to: number | null
  readonly inits: Array<ServedRequest>
  readonly slots: Array<ServedRequest>
}

/**
 * Per `<break> <track>`, the ad requests the player made, and every successful media request outside a break.
 * A return the origin faulted was still requested, which is what a break's findings examine.
 */
const seenBreaks = (
  requests: ReadonlyArray<ServedRequest>,
  timeline: ReadonlyArray<TimelineEntry>,
  plans: ReadonlyArray<BreakPlan>
) => {
  const breaks = new Map<string, Seen>(plans.map((plan) => [breakKeyOf(plan), { id: plan.break, track: plan.track, to: plan.to, inits: [], slots: [] }]))
  const media: Array<ServedRequest> = []
  for (const e of timeline) {
    if (e.kind !== "request") continue
    const request = requests[e.requestIndex]!
    const { stitch } = request
    if (stitch === null) {
      if (isMediaSegment(request) && (delivered(request.status) || request.faults.length > 0)) {
        media.push(request)
      }
      continue
    }
    if (isPlaylist(request)) continue
    const key = breakKeyOf(stitch)
    const seen = breaks.get(key) ?? { id: stitch.break, track: stitch.track, to: null, inits: [], slots: [] }
    breaks.set(key, seen)
    if (!isMediaSegment(request)) seen.inits.push(request)
    else seen.slots.push(request)
  }
  return { breaks, media }
}

const slotsSkipped = (id: string, { to, track }: Seen, past: ServedRequest | undefined, dash: boolean): Array<Finding> => {
  if (past === undefined) return []
  return [{
    rule: "stitch-slots-skipped",
    at: past.at,
    claimed: `player requested ${track} segment ${past.segment[track]} after ad break ${id} without requesting any of its slots`,
    observed: dash
      ? `origin listed break ${id} as an ad Period in place of ${track} segments before ${to}`
      : `origin listed break ${id} in place of ${track} segments before ${to}, behind EXT-X-DISCONTINUITY`
  }]
}

const initNotRequested = (id: string, { slots, track }: Seen, dash: boolean): Finding => ({
  rule: "stitch-init-not-requested",
  at: slots[0]!.at,
  claimed: `player requested ${slots.length} ad slot${slots.length === 1 ? "" : "s"} of break ${id} (${track}) but never its init segment`,
  observed: dash
    ? "origin listed an ad Period whose Representations have their own SegmentTemplate@initialization and no period connectivity with the Period before (DASH-IF IOP 4.3 3.2.12), so its segments need that init"
    : "origin listed EXT-X-DISCONTINUITY and the clip's own EXT-X-MAP before the first slot; RFC 8216bis 4.4.4.5 applies that map to the slots"
})

const returnNotRequested = (id: string, { to, track }: Seen, last: ServedRequest, { dash, windowMs }: { readonly dash: boolean; readonly windowMs: number }): Finding => ({
  rule: "stitch-return-not-requested",
  at: last.at,
  claimed: `player requested no ${track} segment from ${to} on in the ${windowMs}ms after its last slot of break ${id}`,
  observed: dash
    ? `origin returned to upstream at ${track} segment ${to} in a new Period whose @presentationTimeOffset keeps upstream's sample times (DASH-IF Timing Model 9.1)`
    : `origin returned to upstream at ${track} segment ${to} with EXT-X-DISCONTINUITY and upstream's EXT-X-MAP`
})

/**
 * Per ad break and track: slots played without the clip's init (RFC 8216bis 4.4.4.5, or the Period's
 * `SegmentTemplate@initialization`), a break jumped over, and a player gone quiet after the return.
 */
const stitchedBreaks: Rule = (requests, timeline, { breaks: plans, format, windowMs }) => {
  const dash = format === "dash"
  const { breaks, media } = seenBreaks(requests, timeline, plans)
  const end = timeline.at(-1)?.at ?? 0
  return [...breaks.values()].flatMap((seen): Array<Finding> => {
    const { id, inits, slots, to, track } = seen
    const returned = media.filter((request) => {
      const n = request.segment[track]
      return to !== null && n !== undefined && n >= to
    })
    const last = slots.at(-1)
    if (last === undefined) return slotsSkipped(id, seen, returned[0], dash)
    return [
      ...(inits.length === 0 ? [initNotRequested(id, seen, dash)] : []),
      ...(to !== null && last.at + windowMs <= end && !returned.some((request) => request.at >= last.at) ? [returnNotRequested(id, seen, last, { dash, windowMs })] : [])
    ]
  })
}

const identityOf = (fault: Fault) => JSON.stringify(fault, Object.keys(fault).sort())

/** Where a fault was aimed, as a phrase: a track and its segment, a track alone, or nowhere in particular. */
const namedOf = (fault: Fault): string => {
  if (!("track" in fault)) return ""
  return "segment" in fault && fault.segment !== undefined ? ` on ${fault.track} segment ${fault.segment}` : ` on ${fault.track}`
}

/** A fault that shaped no served response never fired: the run did not list, or the player did not request, what it names. */
const faultNeverFired: Rule = (requests, timeline, { faults }) => {
  const end = timeline.at(-1)
  if (end === undefined) return []
  const fired = new Set(requests.flatMap((request) => request.faults.map(identityOf)))
  return faults.flatMap((fault): Array<Finding> => {
    if (fired.has(identityOf(fault))) return []
    return [{
      rule: "fault-never-fired",
      at: end.at,
      claimed: `scenario set a ${fault.kind} fault${namedOf(fault)}`,
      observed: "segment" in fault && fault.segment !== undefined
        ? `fault never fired: no response served during the run was shaped by it; ${fault.track} segment ${fault.segment} was never requested, or never listed where the fault applies`
        : "fault never fired: no response served during the run was shaped by it"
    }]
  })
}

/**
 * The decoded-frame count stayed flat while the player said it was playing and media kept arriving.
 * Startup, seeks, pauses and stalls are not `playing`, so they break a run; a count that falls is a new
 * baseline (a new MediaSource); a recording with no frame reports is unknown and yields nothing.
 */
const frozenPicture: Rule = (requests, timeline, { frozenMs }) => {
  const findings: Array<Finding> = []
  let state: PlayerState | null = null
  let run: { readonly at: number; readonly frames: number; served: boolean; fired: boolean } | null = null
  for (const entry of timeline) {
    if (entry.kind === "request") {
      const served = requests[entry.requestIndex]!
      if (run !== null && isMediaSegment(served) && delivered(served.status)) run.served = true
      continue
    }
    state = stated(entry) ?? state
    const frames = framesOf(entry.cmcd)
    if (state !== STATE.playing) {
      run = null
      continue
    }
    if (frames === null) continue
    if (run === null || frames !== run.frames) {
      run = { at: entry.at, frames, served: false, fired: false }
      continue
    }
    if (run.fired || !run.served || entry.at - run.at < frozenMs) continue
    run.fired = true
    findings.push({
      rule: "frozen-picture",
      at: run.at,
      claimed: `player reported playing from ${run.at} to ${entry.at}`,
      observed: `decoded frame count stayed at ${frames} for ${entry.at - run.at}ms while media segments were served`
    })
  }
  return findings
}

const RULES: ReadonlyArray<Rule> = [
  faultNeverFired,
  playingWithoutSegments,
  faultWithoutReaction,
  errorWithoutDeliveryCause,
  unlistedSegmentRequested,
  stalePlaylistReload,
  reloadAfterEndlist,
  stitchedBreaks,
  frozenPicture
]

/** `timeline` must be `timelineOf` the recording `requests` came from: request entries index into it. */
export function findingsOf(
  requests: ReadonlyArray<ServedRequest>,
  timeline: ReadonlyArray<TimelineEntry>,
  options: RuleOptions
): Array<Finding> {
  const silenced = new Set(options.silenced)
  return RULES
    .flatMap((rule) => rule(requests, timeline, options))
    .filter((finding) => !silenced.has(finding.rule))
    .sort((a, b) => a.at - b.at)
}
