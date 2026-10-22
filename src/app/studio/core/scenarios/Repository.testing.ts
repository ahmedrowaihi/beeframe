import { decodeOrThrow } from "beeframe/schema/Schema"
import { ScenarioSpec } from "beeframe/spec/media/Spec"
import { scenariosRepositoryOf } from "./Repository.ts"

const SCENARIO_ID = "sc_000000000000"

/** Runs created under `dataDir` from one scenario of a generated stream, through the repository creating them writes with. */
export const createdRuns = (dataDir: string, runIds: ReadonlyArray<string>) => {
  const repository = scenariosRepositoryOf(dataDir)
  repository.insertScenario({ id: SCENARIO_ID, name: "", spec: decodeOrThrow(ScenarioSpec, { stream: { kind: "generated" } }), format: null, refused: null, clips: [], createdAt: 0 })
  for (const id of runIds) repository.insertRun({ id, scenarioId: SCENARIO_ID, createdAt: 0 })
}
