import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, it } from "vitest"
import { ran } from "beeframe/gen/Testing"
import { createdRuns } from "../scenarios/Repository.testing.ts"
import { type CoreOptions, coreOptionsAt } from "../platform/Options.ts"
import type { ServedRequest } from "beeframe/spec/sessions/Domain"
import { type Sessions, sessionsOf } from "./Sessions.ts"

/** A data folder of its own holding three created runs, plus whatever else the test wants configured. */
const root = mkdtempSync(join(tmpdir(), "beeframe-runs-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const temp = (settings: Partial<CoreOptions>): CoreOptions => {
  const dir = mkdtempSync(join(root, "data-"))
  createdRuns(dir, ["run_00000000000a", "run_00000000000b", "run_00000000000c"])
  return { ...coreOptionsAt({ dataDir: dir, assetsDir: "./assets", cacheDir: "./cache" }), ...settings }
}

const request = (file: string): ServedRequest => ({
  at: 1_000,
  handledMs: 1,
  upstreamMs: null,
  upstreamStatus: null,
  targetDuration: null, blocking: false, ended: false, cut: null, stitch: null,
  method: "GET",
  file,
  status: 200,
  bytes: 10,
  range: null,
  faults: [], segment: {},
  cmcd: null
})

/**
 * The deployment's rule options have to reach the analysis, which is the one thing a unit test of
 * `findingsOf` cannot show: it is handed them. Both halves record the same two requests and differ only
 * by configuration, so what changes is the wiring.
 */
it("silences a finding this deployment does not want reported, by configuration", async () => {
  const ended = { kind: "endlist-early" as const, segment: 3, track: "video" as const }
  const reloaded = async (sessions: Sessions) => {
    await ran(sessions.recordRequest("run_00000000000a", { ...request("~k/index.m3u8"), at: 0, faults: [ended] }))
    await ran(sessions.recordRequest("run_00000000000a", { ...request("~k/index.m3u8"), at: 2000, faults: [ended] }))
    return (await ran(sessions.detail("run_00000000000a"))).findings.map((each) => each.rule)
  }
  const reported = await reloaded(sessionsOf(temp({})))
  expect(reported, "the rule never fired, so silencing it proves nothing").toContain("reload-after-endlist")

  const silenced = await reloaded(sessionsOf(temp({ silencedFindings: ["reload-after-endlist"] })))
  expect(silenced, "silencedFindings did not reach the analysis").not.toContain("reload-after-endlist")
})

it("detail reuses the analysis until the run records something new", async () => {
  const sessions = sessionsOf(temp({}))
  await ran(sessions.recordRequest("run_00000000000a", request("a")))
  const first = await ran(sessions.detail("run_00000000000a"))
  expect(await ran(sessions.detail("run_00000000000a"))).toBe(first)
  await ran(sessions.recordRequest("run_00000000000a", request("b")))
  const second = await ran(sessions.detail("run_00000000000a"))
  expect(second).not.toBe(first)
  expect(second.requests.map((r) => r.file)).toEqual(["a", "b"])
})

it("over its row budget, the analysis cache evicts the oldest run", async () => {
  const sessions = sessionsOf(temp({ analysedRows: 2 }))
  for (const run of ["run_00000000000a", "run_00000000000b", "run_00000000000c"]) await ran(sessions.recordRequest(run, request("a")))
  const a = await ran(sessions.detail("run_00000000000a"))
  const b = await ran(sessions.detail("run_00000000000b"))
  await ran(sessions.detail("run_00000000000c"))
  expect(await ran(sessions.detail("run_00000000000b"))).toBe(b)
  expect(await ran(sessions.detail("run_00000000000a"))).not.toBe(a)
})
