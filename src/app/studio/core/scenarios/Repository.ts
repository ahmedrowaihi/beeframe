import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import type { Run, Scenario } from "beeframe/spec/scenarios/Domain"
import { decodeRun, foldersAt, runAt, SCENARIO_ID, scenarioAt, textOf } from "../platform/Folders.ts"


/**
 * A scenario is a file, and posting the same spec again leaves the first write standing. A run is a file beside its
 * recording, and itself a line in its scenario's list, so listing is one read. A list's last line, unterminated, is one
 * an append has not finished; any other line that does not decode, like a file that does not, is broken and throws.
 */
export interface ScenariosRepository {
  insertScenario(scenario: Scenario): void
  insertRun(run: Run): void
  scenario(id: string): Scenario | undefined
  run(id: string): Run | undefined
  /** Newest first, as a comparison reads them. */
  runs(scenarioId: string): ReadonlyArray<Run>
}

export const scenariosRepositoryOf = (dataDir: string): ScenariosRepository => {
  const folders = foldersAt(dataDir)

  const runsOf = (scenarioId: string) => {
    const lines = (textOf(folders.runList(scenarioId)) ?? "").split("\n")
    lines.pop()
    return lines.map((line) => decodeRun(line))
  }

  return {
    insertScenario: (scenario) => {
      mkdirSync(folders.scenarios, { recursive: true })
      if (textOf(folders.scenario(scenario.id)) === undefined) writeFileSync(folders.scenario(scenario.id), JSON.stringify(scenario))
    },
    insertRun: (run) => {
      mkdirSync(folders.run(run.id), { recursive: true })
      mkdirSync(folders.scenarios, { recursive: true })
      const encoded = JSON.stringify(run)
      writeFileSync(folders.runFile(run.id), encoded)
      appendFileSync(folders.runList(run.scenarioId), `${encoded}\n`)
    },
    scenario: (id) => scenarioAt(dataDir, id),
    run: (id) => runAt(dataDir, id),
    runs: (scenarioId) => (SCENARIO_ID.test(scenarioId) ? runsOf(scenarioId).reverse() : [])
  }
}
