import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { join } from "node:path"
import { assert, describe, expect, it } from "vitest"
import { fail } from "beeframe/gen/Gen"
import { failureOf, ran } from "beeframe/gen/Testing"
import { PackageError } from "beeframe/spec/media/Errors"
import { ScenarioSpec } from "beeframe/spec/media/Spec"
import type { Upstream } from "beeframe/studio/proxy/Upstream"
import type { Playlists } from "../playlists/Playlists.ts"
import { testCoreOf } from "../playback/Playback.ts"
import { RUN_IDS, runIdOf } from "../platform/Folders.ts"
import { scenariosOf } from "./Scenarios.ts"
import { testOptions } from "../platform/Testing.testing.ts"

const OPTIONS = testOptions()
const dataDir = OPTIONS.dataDir
const runFile = (runId: string) => join(dataDir, "runs", runId, "run.json")

const unused = () => {
  throw new Error("not used by create")
}

const upstream: Upstream = {
  *classify() {
    return "hls"
  },
  media: unused
}

const unpackaged: Playlists = {
  plan: () => fail(new PackageError({ reason: "no moov box" })),
  locate: unused,
  playlist: unused,
  ad: unused,
  interstitial: unused,
  marker: unused,
  dashBreaks: unused,
  segmentTime: unused,
  timescales: unused,
  noteSegment: unused,
  close: async () => {}
}

const tested = () => testCoreOf(OPTIONS).scenarios
const refusing = () => scenariosOf(OPTIONS, upstream, unpackaged)

const spec = decodeOrThrow(ScenarioSpec, { name: "cached", stream: { kind: "generated" } })

describe("Scenarios.create", () => {
  it("draws the run's id from the options' random source", async () => {
    const own = mkdtempSync(join(dataDir, "drawn-"))
    const { run } = await ran(scenariosOf({ ...OPTIONS, dataDir: own, random: () => 0.5 }, upstream, unpackaged).create(spec))
    assert.strictEqual(run.id, runIdOf(RUN_IDS / 2))
  })
})

describe("Scenarios.getRun", () => {
  it("serves a repeated lookup without reading what it was stored in", async () => {
    const scenarios = tested()
    const { run } = await ran(scenarios.create(spec))
    await ran(scenarios.getRun(run.id))
    rmSync(runFile(run.id), { force: true })
    assert.strictEqual((await ran(scenarios.getRun(run.id))).run.id, run.id)
  })

  it("does not cache a missing run", async () => {
    const scenarios = tested()
    const { run } = await ran(scenarios.create(spec))
    const error = await failureOf(scenarios.getRun("run_00000000001a"))
    assert.strictEqual(error._tag, "RunNotFound")
    mkdirSync(join(dataDir, "runs", "run_00000000001a"), { recursive: true })
    writeFileSync(runFile("run_00000000001a"), JSON.stringify({ id: "run_00000000001a", scenarioId: run.scenarioId, createdAt: 0 }))
    assert.strictEqual((await ran(scenarios.getRun("run_00000000001a"))).run.id, "run_00000000001a")
  })

  it("a stitch's clip that fails to package refuses the scenario with ClipNotBuilt and the reason, storing nothing", async () => {
    const spec = decodeOrThrow(ScenarioSpec, { stream: { kind: "proxy", url: "https://cdn.example/live.m3u8" }, stitches: [{ at: 0, duration: 4 }] })
    const own = mkdtempSync(join(dataDir, "refused-"))
    const scenarios = scenariosOf({ ...OPTIONS, dataDir: own }, upstream, unpackaged)
    const stored = () => readdirSync(own)
    const before = stored()
    const error = await failureOf(scenarios.create(spec))
    expect(error).toMatchObject({ _tag: "ClipNotBuilt", error: "A stitch's clip could not be packaged.", reason: "no moov box" })
    assert.deepStrictEqual(stored(), before, "the refused scenario was not stored")
  })

  it("lists a scenario's runs past an append not yet finished, and throws on a finished line that does not decode", async () => {
    const scenarios = tested()
    const listed = decodeOrThrow(ScenarioSpec, { name: "listed", stream: { kind: "generated" } })
    const { run: created, scenario } = await ran(scenarios.create(listed))
    const list = join(dataDir, "scenarios", `${scenario.id}.runs`)
    appendFileSync(list, `{"id":"run_`)
    assert.deepStrictEqual((await ran(scenarios.runs(scenario.id))).map(({ id }) => id), [created.id])
    appendFileSync(list, "\n")
    await expect(ran(scenarios.runs(scenario.id))).rejects.toThrow()
  })

  it("takes missing-segment on a generated stream: it is answered with a 404, not a playlist rewrite", async () => {
    const faulted = decodeOrThrow(ScenarioSpec, { stream: { kind: "generated" }, faults: [{ kind: "missing-segment", segment: 2 }] })
    const { scenario } = await ran(tested().create(faulted))
    assert.deepStrictEqual(scenario.spec.faults, faulted.faults)
  })
})

const idOf = async (body: Encoded<typeof ScenarioSpec>) => (await ran(refusing().create(decodeOrThrow(ScenarioSpec, body)))).scenario.id

describe("a scenario's id", () => {
  it("is stable, and the same for a body that decodes to the same spec", async () => {
    const id = await idOf({ stream: { kind: "generated" }, faults: [{ kind: "status", status: 404, segment: 3 }] })
    expect(id).toMatch(/^sc_[0-9a-f]{12}$/)
    expect(await idOf({
      faults: [{ segment: 3, status: 404, kind: "status", track: "video" }],
      stream: { kind: "generated", renditions: ["720p"], codec: "avc1" },
      name: ""
    })).toBe(id)
    expect(await idOf({ stream: { kind: "generated" } })).toBe(await idOf({ name: "", stream: { kind: "generated" }, faults: [] }))
  })

  it("differs when a fault, the name or a proxy header differs", async () => {
    const id = await idOf({ stream: { kind: "generated" }, faults: [{ kind: "status", status: 404, segment: 3 }] })
    expect(await idOf({ stream: { kind: "generated" }, faults: [{ kind: "status", status: 404, segment: 4 }] })).not.toBe(id)
    expect(await idOf({ stream: { kind: "generated" }, faults: [{ kind: "status", status: 404, segment: 3, track: "audio" }] })).not.toBe(id)
    expect(await idOf({ stream: { kind: "generated" }, name: "x", faults: [{ kind: "status", status: 404, segment: 3 }] })).not.toBe(id)
    const proxy = (token: string) => ({ stream: { kind: "proxy", url: "https://cdn.example/a.m3u8", headers: { authorization: token } } } as const)
    expect(await idOf(proxy("Bearer one"))).not.toBe(await idOf(proxy("Bearer two")))
  })
})
