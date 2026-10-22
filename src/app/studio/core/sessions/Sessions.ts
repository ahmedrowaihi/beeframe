import { type Gen, fail } from "beeframe/gen/Gen"
import type { Scenario } from "beeframe/spec/scenarios/Domain"
import type { CoreOptions } from "../platform/Options.ts"
import { EVENT_CONTENT_TYPES, isEventContentType } from "beeframe/cmcd"
import { reportsFromEventBody, timelineOf } from "beeframe/studio/findings/Timeline"
import type { BreakPlan, Detail, Recording, ServedRequest } from "beeframe/spec/sessions/Domain"
import { UnsupportedContentType } from "beeframe/spec/sessions/Errors"
import type { SessionsError } from "beeframe/spec/sessions/Errors"
import { RunNotFound } from "beeframe/spec/scenarios/Errors"
import { findingsOf, type RuleOptions } from "beeframe/studio/findings/Findings"
import { metricsOf } from "beeframe/studio/findings/Metrics"
import { sessionsRepositoryOf } from "./Repository.ts"
import { traceOf, type Tracer } from "./Trace.ts"

/** Held beside the detail so a repeated read is the same object, which `summaries` callers rely on. */
type Summary = Pick<Detail, "metrics" | "findings">

/** What every run's analysis is read by, as this deployment states it: the rest of a rule's options come from the run. */
type Rules = Pick<RuleOptions, "windowMs" | "toleranceMs" | "frozenMs" | "silenced">

const rowsOf = (recording: Recording) => recording.requests.length + recording.reports.length

const analyse = (recording: Recording, { format, spec }: Scenario, rules: Rules) => {
  const timeline = timelineOf(recording)
  const findings = findingsOf(recording.requests, timeline, { ...rules, format, faults: spec.faults, breaks: recording.breaks })
  return { timeline, metrics: metricsOf(recording.requests, timeline), findings }
}

/**
 * What a run recorded, append-only, read back as a timeline with metrics and findings against the scenario the run was
 * created from. A scenario never changes, so a run is re-analysed only after it records something new; over
 * `analysedRows`, the oldest analysis goes first.
 */
export interface Sessions {
  /** A run that was never created is `RunNotFound`. A failure is typed so playback can log it and still serve. */
  recordRequest(runId: string, request: ServedRequest): Gen<number, RunNotFound | SessionsError>
  /** Keeps the run's break plan; a later request's record makes the run analysed again. */
  recordBreaks(runId: string, breaks: ReadonlyArray<BreakPlan>): Gen<void, RunNotFound | SessionsError>
  /** Marks a recorded request whose body ended early; `id` is what `recordRequest` returned. */
  recordCut(runId: string, id: number, reason: string): Gen<void, RunNotFound | SessionsError>
  /** Records every CMCD record in one Event Mode body, stamped with the origin clock; returns how many. */
  recordReports(runId: string, body: string, contentType: string | null): Gen<number, UnsupportedContentType | RunNotFound | SessionsError>
  detail(runId: string): Gen<Detail, RunNotFound>
  /** Emits the run as one trace through `tracer` and returns how many spans. */
  trace(runId: string, tracer: Tracer): Gen<number, RunNotFound>
  /** Metrics and findings per run, in the order given, read in one pass over the store. Each is a run created, or it throws. */
  summaries(runIds: ReadonlyArray<string>): ReadonlyArray<Summary>
}

interface Analysed {
  readonly revision: number
  readonly scenarioId: string
  readonly detail: Detail
  readonly summary: Summary
}

export const sessionsOf = (config: CoreOptions): Sessions => {
  const repository = sessionsRepositoryOf(config)
  const rules: Rules = {
    windowMs: config.findingsWindowMs,
    toleranceMs: config.findingsToleranceMs,
    frozenMs: config.findingsFrozenMs,
    silenced: config.silencedFindings
  }
  const analysed = new Map<string, Analysed>()
  let rows = 0

  const analysedOf = (runIds: ReadonlyArray<string>): ReadonlyArray<Analysed> | RunNotFound => {
    const revisions = repository.revisions(runIds)
    const stale = runIds.filter((id) => analysed.get(id)?.revision !== revisions.get(id))
    if (stale.length > 0) {
      const recordings = repository.recordings(stale)
      for (const id of stale) {
        const scenario = repository.scenarioOf(id)
        if (scenario === undefined) return new RunNotFound({ id })
        const recording = recordings.get(id)!
        const previous = analysed.get(id)
        if (previous !== undefined) rows -= rowsOf(previous.detail)
        analysed.delete(id)
        rows += rowsOf(recording)
        const detail = { ...recording, ...analyse(recording, scenario, rules) }
        analysed.set(id, { revision: revisions.get(id)!, scenarioId: scenario.id, detail, summary: { metrics: detail.metrics, findings: detail.findings } })
      }
    }
    const found = runIds.map((id) => analysed.get(id)!)
    for (const [oldest, entry] of analysed) {
      if (rows <= config.analysedRows) break
      analysed.delete(oldest)
      rows -= rowsOf(entry.detail)
    }
    return found
  }

  function* one(runId: string): Gen<Analysed, RunNotFound> {
    const found = analysedOf([runId])
    return found instanceof RunNotFound ? yield* fail(found) : found[0]!
  }

  return {
    recordRequest: (runId, request) => repository.insertRequest(runId, request),
    *recordBreaks(runId, breaks) {
      if (breaks.length > 0) yield* repository.upsertBreaks(runId, breaks)
    },
    recordCut: (runId, id, reason) => repository.markCut(runId, id, reason),
    *recordReports(runId, body, contentType) {
      if (!isEventContentType(contentType)) {
        return yield* fail(new UnsupportedContentType({
          error: `Event Mode reports must be ${EVENT_CONTENT_TYPES.join(" or ")}, not '${contentType ?? "none"}'.`,
          accepted: EVENT_CONTENT_TYPES
        }))
      }
      const reports = reportsFromEventBody(body, config.clock.now())
      yield* repository.insertReports(runId, reports)
      return reports.length
    },
    *detail(runId) {
      return (yield* one(runId)).detail
    },
    *trace(runId, tracer) {
      const { detail, scenarioId } = yield* one(runId)
      return traceOf(runId, scenarioId, detail, tracer)
    },
    summaries: (runIds) => {
      const found = analysedOf(runIds)
      if (found instanceof RunNotFound) throw found
      return found.map(({ summary }) => summary)
    }
  }
}
