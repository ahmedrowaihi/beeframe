import { isNumber, isText } from "beeframe/base/Json"
import type { CmcdData, Detail, Finding, Metrics, PlayerState, ServedRequest, TimelineEntry } from "beeframe/spec/sessions/Domain"
import { STATE } from "beeframe/spec/sessions/Domain"
import { bitrateOf, entryStateOf, isError } from "beeframe/studio/findings/Timeline"

/** Nanoseconds since the epoch, which is what a span is stamped with. */
const nanos = (ms: number) => BigInt(Math.round(ms * 1e6))

/** CTA-2066 names for the CMCD v2 `sta` tokens; `k`, `w` and `q` have no CTA-2066 event and keep the token. */
const EVENTS = {
  [STATE.starting]: "playbackRequest",
  [STATE.preloading]: "playbackRequest",
  [STATE.playing]: "playbackStart",
  [STATE.rebuffering]: "playbackStall",
  [STATE.paused]: "playbackPause",
  [STATE.ended]: "playbackFinish",
  [STATE.fatal]: "playbackFail",
  [STATE.seeking]: "seeking",
  [STATE.waiting]: "waiting",
  [STATE.quit]: "quit"
} satisfies Record<PlayerState, string>

/** What a span attribute may hold: OTLP carries primitives, so anything else is written as its JSON. */
export type Attribute = string | number | boolean | ReadonlyArray<string>

const attributeOf = (value: CmcdData[string]): Attribute =>
  isText(value) || isNumber(value) || value === true || value === false ? value : JSON.stringify(value)

const attributesOf = (request: ServedRequest) => {
  const attributes = new Map<string, Attribute>([
    ["http.request.method", request.method],
    ["url.path", request.file],
    ["http.response.status_code", request.status],
    ["beeframe.handled_ms", request.handledMs]
  ])
  if (request.bytes !== null) attributes.set("http.response.body.size", request.bytes)
  if (request.range !== null) attributes.set("http.request.header.range", request.range)
  if (request.faults.length > 0) attributes.set("beeframe.faults", request.faults.map((fault) => fault.kind))
  if (request.cut !== null) attributes.set("beeframe.cut", request.cut)
  if (request.upstreamMs !== null) attributes.set("beeframe.upstream_ms", request.upstreamMs)
  if (request.upstreamStatus !== null) attributes.set("beeframe.upstream_status", request.upstreamStatus)
  if (request.blocking) attributes.set("beeframe.blocking", true)
  for (const [key, value] of Object.entries(request.cmcd ?? {})) attributes.set(`cmcd.${key}`, attributeOf(value))
  return attributes
}

/**
 * What the player stated, CTA-2066-named; one naming no state and no failure is named for what it carries, not dropped.
 * An inferred state is marked, so an exported trace never reads as the player having stated what the origin worked out.
 */
const eventOf = (entry: Extract<TimelineEntry, { kind: "player" }>) => {
  const state = entryStateOf(entry)
  const nameOf = () => {
    if (state !== null) return EVENTS[state]
    if (isError(entry.cmcd)) return "playbackFail"
    if (entry.cmcd.cen !== undefined) return "cue"
    return bitrateOf(entry.cmcd) !== null ? "renditionUpdate" : undefined
  }
  const name = nameOf()
  if (name === undefined) return undefined
  const attributes = new Map<string, Attribute>()
  for (const [key, value] of Object.entries(entry.cmcd)) attributes.set(`cmcd.${key}`, attributeOf(value))
  if (entry.inferred !== undefined) attributes.set("beeframe.state_inferred", entry.inferred)
  return { name, attributes }
}

const metricAttributes = (metrics: Metrics) => {
  const attributes = new Map<string, Attribute>([["beeframe.failure", metrics.failure ?? "none"]])
  for (const [key, value] of Object.entries(metrics)) {
    if (isNumber(value)) attributes.set(`cta2066.${key}`, value)
  }
  return attributes
}

const findingEvent = (finding: Finding) => ({
  name: `finding.${finding.rule}`,
  attributes: new Map<string, Attribute>([["beeframe.claimed", finding.claimed], ["beeframe.observed", finding.observed]])
})

/** From the first thing the run recorded to the last; requests and reports both, since either may come first. */
const spanOf = (detail: Detail) => {
  let started = Infinity
  let ended = -Infinity
  for (const request of detail.requests) {
    started = Math.min(started, request.at)
    ended = Math.max(ended, request.at + request.handledMs)
  }
  for (const entry of detail.timeline) {
    started = Math.min(started, entry.at)
    ended = Math.max(ended, entry.at)
  }
  return started === Infinity ? undefined : { started, ended }
}

export interface TraceSpan {
  attribute(key: string, value: Attribute): void
  event(name: string, at: bigint, attributes: Record<string, Attribute>): void
  end(at: bigint): void
}

/**
 * What a run is exported through, every time in nanoseconds since the epoch; a span with no `parent` is the trace's root.
 * Each span takes its start time, because a tracer that stamps a span with now would date a run exported long after it
 * happened.
 */
export interface Tracer {
  span(options: { readonly name: string; readonly parent: TraceSpan | undefined; readonly startTime: bigint }): TraceSpan
}

/** The run as one trace: a root span with its metrics, a child per request, the player's account as events. */
export const traceOf = (runId: string, scenarioId: string, detail: Detail, tracer: Tracer): number => {
  const at = spanOf(detail)
  if (at === undefined) return 0

  const run = tracer.span({ name: `run ${runId}`, parent: undefined, startTime: nanos(at.started) })
  run.attribute("beeframe.run_id", runId)
  run.attribute("beeframe.scenario_id", scenarioId)
  for (const [key, value] of metricAttributes(detail.metrics)) run.attribute(key, value)

  for (const request of detail.requests) {
    const span = tracer.span({ name: `${request.method} ${request.file}`, parent: run, startTime: nanos(request.at) })
    for (const [key, value] of attributesOf(request)) span.attribute(key, value)
    span.end(nanos(request.at + request.handledMs))
  }

  for (const entry of detail.timeline) {
    if (entry.kind !== "player") continue
    const event = eventOf(entry)
    if (event !== undefined) run.event(event.name, nanos(entry.at), Object.fromEntries(event.attributes))
  }
  for (const finding of detail.findings) {
    const event = findingEvent(finding)
    run.event(event.name, nanos(finding.at), Object.fromEntries(event.attributes))
  }

  run.end(nanos(at.ended))
  return detail.requests.length + 1
}
