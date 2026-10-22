import { createHash } from "node:crypto"
import { type Gen, attempt, fail, memo } from "beeframe/gen/Gen"
import { check } from "../platform/Check.ts"
import { RUN_IDS, runIdOf } from "../platform/Folders.ts"
import type { Overloaded } from "beeframe/spec/media/Errors"
import { type GeneratedSource, type Reason, type ScenarioSpec } from "beeframe/spec/media/Spec"
import { canonical } from "beeframe/spec/scenarios/Share"
import type { CoreOptions } from "../platform/Options.ts"
import type { UnsupportedUpstream, UpstreamError, UpstreamInvalid } from "beeframe/spec/proxy/Errors"
import type { Upstream } from "beeframe/studio/proxy/Upstream"
import type { Playlists } from "../playlists/Playlists.ts"
import type { Run, Scenario } from "beeframe/spec/scenarios/Domain"
import { ClipNotBuilt, InvalidStream, RunNotFound, ScenarioNotFound } from "beeframe/spec/scenarios/Errors"
import { scenariosRepositoryOf } from "./Repository.ts"
import { isNonEmpty } from "beeframe/base/Arrays"

/** Hashes the encoded spec, so bodies that decode to the same spec share an id. */
const scenarioIdOf = (spec: ScenarioSpec): string =>
  `sc_${createHash("sha256").update(canonical(spec)).digest("hex").slice(0, 12)}`

/** Scenarios and their runs. */
export interface Scenarios {
  /**
   * A proxy source is fetched once: refused unless allowed, reachable, HLS or DASH, and able to carry its faults. With
   * stitches, every media playlist and init segment is fetched too (a generated stream is built and read in both formats), and each clip is built before the scenario is stored.
   * DASH carries no transport stream, so a generated TS stream plays in HLS alone.
   */
  create(
    spec: ScenarioSpec
  ): Gen<{ readonly scenario: Scenario; readonly run: Run }, InvalidStream | ClipNotBuilt | UpstreamError | UnsupportedUpstream | UpstreamInvalid | Overloaded>
  get(id: string): Gen<Scenario, ScenarioNotFound>
  createRun(scenarioId: string): Gen<Run, ScenarioNotFound>
  /** Newest first. */
  runs(scenarioId: string): Gen<ReadonlyArray<Run>, ScenarioNotFound>
  /** Check this before recording anything for a run: recordings reference an existing run. */
  getRun(runId: string): Gen<{ readonly run: Run; readonly scenario: Scenario }, RunNotFound>
}

const generatedFormat = (stream: GeneratedSource) => (stream.container === "ts" ? ("hls" as const) : null)

export const scenariosOf = (config: CoreOptions, upstream: Upstream, playlists: Playlists): Scenarios => {
  const repository = scenariosRepositoryOf(config.dataDir)
  const { clock } = config

  const newRun = (scenarioId: string) => {
    const run = { id: runIdOf(Math.floor(Math.random() * RUN_IDS)), scenarioId, createdAt: clock.now() }
    repository.insertRun(run)
    return run
  }

  function* get(id: string): Gen<Scenario, ScenarioNotFound> {
    return repository.scenario(id) ?? (yield* fail(new ScenarioNotFound({ id })))
  }

  const stored = (id: string) => {
    const scenario = repository.scenario(id)
    if (scenario === undefined) throw new Error(`Scenario ${id} is not stored.`)
    return scenario
  }

  function* planned(spec: ScenarioSpec, format: "hls" | "dash" | null) {
    if (spec.stitches.length === 0) return { clips: [], format, refused: null }
    const plan = yield* attempt(playlists.plan(spec.stream, spec.stitches, format))
    if (plan.ok) return plan.value
    const error = plan.error
    if (error._tag === "UnsupportedStream") {
      return yield* fail(new InvalidStream({ error: `A stitch's clip cannot be built: ${error.reasons.join(", ")}.`, reasons: error.reasons }))
    }
    if (error._tag === "EncodeError") return yield* fail(new ClipNotBuilt({ error: "A stitch's clip could not be encoded.", reason: error.reason }))
    if (error._tag === "PackageError") return yield* fail(new ClipNotBuilt({ error: "A stitch's clip could not be packaged.", reason: error.reason }))
    return yield* fail(error)
  }

  const lookups = memo<{ readonly run: Run; readonly scenario: Scenario }, RunNotFound>({ capacity: config.runsCached })

  return {
    *create(spec) {
      const format = spec.stream.kind === "proxy" ? yield* upstream.classify(spec.stream, spec.faults) : generatedFormat(spec.stream)
      const reasons: ReadonlyArray<Reason> = spec.stream.kind !== "generated" ? [] : check(spec.stream)
      if (isNonEmpty(reasons)) return yield* fail(new InvalidStream({ error: `This stream cannot be built: ${reasons.join(", ")}.`, reasons }))
      const { clips, format: played, refused } = yield* planned(spec, format)
      const id = scenarioIdOf(spec)
      repository.insertScenario({ id, name: spec.name, spec, format: played, refused, clips, createdAt: clock.now() })
      return { scenario: stored(id), run: newRun(id) }
    },
    get,
    *createRun(scenarioId) {
      yield* get(scenarioId)
      return newRun(scenarioId)
    },
    *runs(scenarioId) {
      yield* get(scenarioId)
      return repository.runs(scenarioId)
    },
    getRun: (runId) =>
      lookups.get(runId, function*() {
        const run = repository.run(runId)
        if (run === undefined) return yield* fail(new RunNotFound({ id: runId }))
        return { run, scenario: stored(run.scenarioId) }
      })
  }
}
