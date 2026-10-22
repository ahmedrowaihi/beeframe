import { ran } from "beeframe/gen/Testing"
import { decodeOrThrow, type Encoded } from "beeframe/schema/Schema"
import { ScenarioSpec } from "beeframe/spec/media/Spec"
import type { Scenarios } from "../scenarios/Scenarios.ts"

/** The id of a run created from `spec`. */
export const runOf = async (scenarios: Scenarios, spec: Encoded<typeof ScenarioSpec>) => (await ran(scenarios.create(decodeOrThrow(ScenarioSpec, spec)))).run.id
