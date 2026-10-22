import { readFileSync } from "node:fs"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { join } from "node:path"
import { Run, Scenario } from "beeframe/spec/scenarios/Domain"

/** A run's id, and the name of its folder under `<dataDir>/runs`. */
export const RUN_ID = /^run_[0-9a-f]{12}$/
export const SCENARIO_ID = /^sc_[0-9a-f]{12}$/

/** How many run ids there are: `runIdOf(n)` for each `0 <= n < RUN_IDS`. */
export const RUN_IDS = 16 ** 12

export const runIdOf = (n: number) => `run_${n.toString(16).padStart(12, "0")}`

/** Every path under `dataDir`: a scenario is a file beside the list of its runs, a run a folder of its own. */
export const foldersAt = (dataDir: string) => ({
  scenarios: join(dataDir, "scenarios"),
  scenario: (id: string) => join(dataDir, "scenarios", `${id}.json`),
  runList: (scenarioId: string) => join(dataDir, "scenarios", `${scenarioId}.runs`),
  run: (id: string) => join(dataDir, "runs", id),
  runFile: (id: string) => join(dataDir, "runs", id, "run.json"),
  log: (id: string) => join(dataDir, "runs", id, "log.jsonl")
})

export const isAbsent = (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === "ENOENT"

/** A file's text; `undefined` when there is no such file. Any other failure throws: a broken file is not an absent one. */
export const textOf = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8")
  } catch (cause) {
    if (isAbsent(cause)) return undefined
    throw cause
  }
}

const decodeScenario = (text: string) => decodeOrThrow(Scenario, JSON.parse(text))
/** @internal */
export const decodeRun = (text: string) => decodeOrThrow(Run, JSON.parse(text))

/** `undefined` for an id no run has; a file that does not decode throws. */
export const runAt = (dataDir: string, id: string): Run | undefined => {
  const text = RUN_ID.test(id) ? textOf(foldersAt(dataDir).runFile(id)) : undefined
  return text === undefined ? undefined : decodeRun(text)
}

export const scenarioAt = (dataDir: string, id: string): Scenario | undefined => {
  const text = SCENARIO_ID.test(id) ? textOf(foldersAt(dataDir).scenario(id)) : undefined
  return text === undefined ? undefined : decodeScenario(text)
}
