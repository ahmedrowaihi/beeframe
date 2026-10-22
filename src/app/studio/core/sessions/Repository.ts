import { Bounded } from "beeframe/base/Bounded"
import { type Gen, attempt, fail } from "beeframe/gen/Gen"
import { appendFileSync, closeSync, openSync, readSync, statSync } from "node:fs"
import type { Scenario } from "beeframe/spec/scenarios/Domain"
import { type BreakPlan, breakKeyOf, type PlayerReport, type ServedRequest } from "beeframe/spec/sessions/Domain"
import { RunNotFound } from "beeframe/spec/scenarios/Errors"
import { SessionsError } from "beeframe/spec/sessions/Errors"
import { foldersAt, isAbsent, RUN_ID, runAt, scenarioAt } from "../platform/Folders.ts"
import type { CoreOptions } from "../platform/Options.ts"

interface Recording {
  readonly requests: Array<ServedRequest>
  readonly reports: Array<PlayerReport>
  readonly breaks: Array<BreakPlan>
}

/** A line of a run's log. The order they were written is the order they happened, which is what a timeline needs. */
type Entry =
  | { readonly kind: "request"; readonly request: ServedRequest }
  | { readonly kind: "cut"; readonly id: number; readonly reason: string }
  | { readonly kind: "report"; readonly report: PlayerReport }
  | { readonly kind: "break"; readonly plan: BreakPlan }

/**
 * What a run recorded, in the folder its creation made: appended and never changed, so a reader folds only the tail
 * since its last read, keeping a line the writer has not finished for the next. The file's size is the revision, so a
 * stale check costs a `stat`. A write never makes the folder, so recording to a run never created, or to an id that is
 * not a run's, is `RunNotFound` even with nothing to write. A run with no log has recorded nothing; a log that cannot be
 * read, or a finished line of it that does not parse, is broken and dies. Over `runsCached` held folds or request counts, the oldest
 * goes first; a request's position is counted from the log once and then from this instance's own appends.
 */
export interface SessionsRepository {
  /** Returns the request's position in the run, which `markCut` names. */
  insertRequest(runId: string, request: ServedRequest): Gen<number, RunNotFound | SessionsError>
  markCut(runId: string, id: number, reason: string): Gen<void, RunNotFound | SessionsError>
  insertReports(runId: string, reports: ReadonlyArray<PlayerReport>): Gen<void, RunNotFound | SessionsError>
  /** A known `from` or `to` is never replaced by null. */
  upsertBreaks(runId: string, breaks: ReadonlyArray<BreakPlan>): Gen<void, RunNotFound | SessionsError>
  /** Every id is a key, with empty arrays when nothing was recorded; the arrays are copies, breaks ordered by break then track. */
  recordings(runIds: ReadonlyArray<string>): ReadonlyMap<string, Recording>
  /** Bytes a run has written: it changes exactly when the run records something. */
  revisions(runIds: ReadonlyArray<string>): ReadonlyMap<string, number>
  /** The scenario a run was created from; `undefined` for a run never created. A run whose scenario is gone is broken and throws. */
  scenarioOf(runId: string): Scenario | undefined
}

function* tried<A, E>(run: () => A, onThrow: (cause: unknown) => E): Gen<A, E> {
  try {
    return run()
  } catch (cause) {
    return yield* fail(onThrow(cause))
  }
}

export const sessionsRepositoryOf = ({ dataDir, runsCached }: Pick<CoreOptions, "dataDir" | "runsCached">): SessionsRepository => {
  const logOf = foldersAt(dataDir).log

  const held = new Bounded<string, { readonly recording: Recording; readonly index: Map<string, number>; offset: number; rest: string }>({ capacity: runsCached })

  function* append(runId: string, entries: ReadonlyArray<Entry>): Gen<void, RunNotFound | SessionsError> {
    if (!RUN_ID.test(runId)) return yield* fail(new RunNotFound({ id: runId }))
    yield* tried(
      () => appendFileSync(logOf(runId), entries.map((entry) => `${JSON.stringify(entry)}\n`).join("")),
      (cause) => (isAbsent(cause) ? new RunNotFound({ id: runId }) : new SessionsError({ cause }))
    )
  }

  const sizeOf = (runId: string) => {
    if (!RUN_ID.test(runId)) return 0
    try {
      return statSync(logOf(runId)).size
    } catch (cause) {
      if (isAbsent(cause)) return 0
      throw cause
    }
  }

  const tailOf = (runId: string, from: number) => {
    const size = sizeOf(runId)
    if (size <= from) return { text: "", to: size }
    const file = openSync(logOf(runId), "r")
    try {
      const buffer = Buffer.allocUnsafe(size - from)
      const read = readSync(file, buffer, 0, buffer.length, from)
      return { text: buffer.toString("utf8", 0, read), to: from + read }
    } finally {
      closeSync(file)
    }
  }

  const foldedInto = (recording: Recording, index: Map<string, number>, entries: ReadonlyArray<Entry>) => {
    for (const entry of entries) {
      if (entry.kind === "request") recording.requests.push(entry.request)
      else if (entry.kind === "report") recording.reports.push(entry.report)
      else if (entry.kind === "cut") {
        const request = recording.requests[entry.id]
        if (request !== undefined) recording.requests[entry.id] = { ...request, cut: entry.reason }
      } else {
        const key = breakKeyOf(entry.plan)
        const at = index.get(key)
        if (at === undefined) {
          index.set(key, recording.breaks.length)
          recording.breaks.push(entry.plan)
        } else {
          const kept = recording.breaks[at]!
          recording.breaks[at] = { ...entry.plan, from: entry.plan.from ?? kept.from, to: entry.plan.to ?? kept.to }
        }
      }
    }
    return recording
  }

  const upToDate = (runId: string): Recording => {
    const since = held.get(runId) ?? { recording: { requests: [], reports: [], breaks: [] }, offset: 0, rest: "", index: new Map<string, number>() }
    const { text, to } = tailOf(runId, since.offset)
    if (text === "") {
      held.set(runId, { ...since, offset: to })
      return since.recording
    }
    const lines = (since.rest + text).split("\n")
    const rest = lines.pop() ?? ""
    const entries: Array<Entry> = lines.flatMap((line) => (line === "" ? [] : [JSON.parse(line)]))
    held.set(runId, { recording: foldedInto(since.recording, since.index, entries), offset: to, rest, index: since.index })
    return since.recording
  }

  const requests = new Bounded<string, number>({ capacity: runsCached })

  function* insertRequest(runId: string, request: ServedRequest): Gen<number, RunNotFound | SessionsError> {
    const at = requests.get(runId) ?? (yield* tried(() => upToDate(runId).requests.length, (cause) => new SessionsError({ cause })))
    requests.set(runId, at + 1)
    const appended = yield* attempt(append(runId, [{ kind: "request", request }]))
    if (!appended.ok) {
      requests.delete(runId)
      return yield* fail(appended.error)
    }
    return at
  }

  return {
    insertRequest,
    markCut: (runId, id, reason) => append(runId, [{ kind: "cut", id, reason }]),
    insertReports: (runId, reports) => append(runId, reports.map((report) => ({ kind: "report", report }) as const)),
    upsertBreaks: (runId, breaks) => append(runId, breaks.map((plan) => ({ kind: "break", plan }) as const)),
    recordings: (runIds) => {
      const byRun = new Map<string, Recording>()
      for (const runId of runIds) {
        const held = upToDate(runId)
        byRun.set(runId, {
          requests: [...held.requests],
          reports: [...held.reports],
          breaks: [...held.breaks].sort((a, b) => a.break.localeCompare(b.break) || a.track.localeCompare(b.track))
        })
      }
      return byRun
    },
    revisions: (runIds) => new Map(runIds.map((runId) => [runId, sizeOf(runId)])),
    scenarioOf: (runId) => {
      const run = runAt(dataDir, runId)
      if (run === undefined) return undefined
      const scenario = scenarioAt(dataDir, run.scenarioId)
      if (scenario === undefined) throw new Error(`Run ${runId} names scenario ${run.scenarioId}, which is not stored.`)
      return scenario
    }
  }
}
