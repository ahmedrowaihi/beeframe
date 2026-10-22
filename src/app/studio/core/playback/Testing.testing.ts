import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll } from "vitest"
import type { Json } from "beeframe/base/Json"
import { ran } from "beeframe/gen/Testing"
import { array, decodeOrThrow, type Encoded } from "beeframe/schema/Schema"
import { Fault, ScenarioSpec } from "beeframe/spec/media/Spec"
import { type CoreOptions, coreOptionsAt } from "../platform/Options.ts"
import type { Scenarios } from "../scenarios/Scenarios.ts"

/** Core's defaults over a data folder of the calling test file's own, removed after it, so no test writes to `./data`. */
export const testOptions = (): CoreOptions => {
  const dataDir = mkdtempSync(join(tmpdir(), "beeframe-data-"))
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }))
  return coreOptionsAt({ dataDir, assetsDir: "./assets", cacheDir: "./cache" })
}

/** A file in the repository's `assets`, wherever the run started. */
export const asset = (name: string) => fileURLToPath(new URL(`../../../../../assets/${name}`, import.meta.url))

export const faultsOf = (input: Json) => decodeOrThrow(array(Fault), input)

/** A playlist's URI lines, every tag and blank line dropped. */
export const uriLines = (playlist: string) => playlist.split("\n").filter((line) => line !== "" && !line.startsWith("#"))

/** The id of a run created from `spec`. */
export const runOf = async (scenarios: Scenarios, spec: Encoded<typeof ScenarioSpec>) => (await ran(scenarios.create(decodeOrThrow(ScenarioSpec, spec)))).run.id
