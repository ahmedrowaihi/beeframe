import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { all } from "beeframe/gen/Gen"
import { failureOf, ran } from "beeframe/gen/Testing"
import { createdRuns } from "../scenarios/Repository.testing.ts"
import { coreOptionsAt } from "../platform/Options.ts"
import type { PlayerReport, ServedRequest } from "beeframe/spec/sessions/Domain"
import { type SessionsRepository, sessionsRepositoryOf } from "./Repository.ts"

import { sessionsOf } from "./Sessions.ts"

/** One run's recording through `recordings`, the only read the repository offers. */
const oneOf = (repo: SessionsRepository, runId: string) => repo.recordings([runId]).get(runId)!

const request = (over: Partial<ServedRequest>): ServedRequest => ({
  at: 1_000,
  handledMs: 2.5,
  upstreamMs: null,
  upstreamStatus: null,
  targetDuration: null, blocking: false, ended: false, cut: null, stitch: null,
  method: "GET",
  file: "seg1.m4s",
  status: 404,
  bytes: 4096,
  range: "bytes=0-99",
  faults: [{ kind: "status", status: 404, segment: 1, track: "video" }],
  segment: { video: 1 },
  cmcd: { bl: 3200, br: 1500, nor: ["a", "b"], su: true },
  ...over
})

const report = (over: Partial<PlayerReport>): PlayerReport => ({
  receivedAt: 1_500,
  data: { e: "ps", sta: "p", ts: 1_400 },
  ...over
})

const optionsIn = (dataDir: string) => coreOptionsAt({ dataDir, assetsDir: "./assets", cacheDir: "./cache" })

/** Each test writes into a folder of its own, so one run's log is never another's. */
const dirs: Array<string> = []
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-runs-"))
  dirs.push(dir)
  return dir
}

const fresh = (runsCached?: number) => {
  const dataDir = tempDir()
  const options = optionsIn(dataDir)
  return { dataDir, repo: sessionsRepositoryOf(runsCached === undefined ? options : { ...options, runsCached }) }
}

/** Creating a run makes its folder, which is what recording requires. */
const seedRuns = (dataDir: string) => createdRuns(dataDir, ["run_00000000000a", "run_00000000000b"])

describe("SessionsRepository", () => {
  it("over runsCached evicts the run read least recently, not the one held longest", async () => {
    const { dataDir, repo } = fresh(2)
    for (const run of ["run_00000000000a", "run_00000000000b", "run_00000000000c"]) mkdirSync(join(dataDir, "runs", run), { recursive: true })
    await ran(repo.insertRequest("run_00000000000a", request({ file: "a" })))
    await ran(repo.insertRequest("run_00000000000b", request({ file: "b" })))
    repo.recordings(["run_00000000000a"])
    await ran(repo.insertRequest("run_00000000000c", request({ file: "c" })))
    repo.recordings(["run_00000000000c"])
    for (const run of ["run_00000000000a", "run_00000000000b", "run_00000000000c"]) rmSync(join(dataDir, "runs", run, "log.jsonl"))
    const files = (run: string) => oneOf(repo, run).requests.map((each) => each.file)
    expect(files("run_00000000000a")).toEqual(["a"])
    expect(files("run_00000000000c")).toEqual(["c"])
    expect(files("run_00000000000b")).toEqual([])
  })

  it("round-trips requests and reports losslessly, nulls included", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    const full = request({})
    const sparse = request({ bytes: null, range: null, faults: [], segment: {}, cmcd: null, handledMs: 0 })
    const rep = report({ data: { e: "e", ec: null, nested: { a: [1, null] } } })
    await ran(repo.insertRequest("run_00000000000a", full))
    await ran(repo.insertRequest("run_00000000000a", sparse))
    await ran(repo.insertReports("run_00000000000a", [rep]))
    expect(oneOf(repo, "run_00000000000a")).toEqual({ breaks: [], requests: [full, sparse], reports: [rep] })
  })

  it("keeps arrival order per run even when `at` runs backwards, and keeps runs apart", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    await ran(repo.insertRequest("run_00000000000a", request({ file: "a", at: 3_000 })))
    await ran(repo.insertReports("run_00000000000b", [report({ data: { n: 0 } })]))
    await ran(repo.insertRequest("run_00000000000a", request({ file: "b", at: 1_000 })))
    await ran(repo.insertReports("run_00000000000a", [report({ receivedAt: 9, data: { n: 1 } }), report({ data: { n: 2 } })]))
    await ran(repo.insertRequest("run_00000000000a", request({ file: "c", at: 2_000 })))

    const recording = oneOf(repo, "run_00000000000a")
    expect(recording.requests.map((r) => r.file)).toEqual(["a", "b", "c"])
    expect(recording.reports.map((r) => r.data.n)).toEqual([1, 2])
    expect(oneOf(repo, "run_00000000000b").requests).toEqual([])
    expect(oneOf(repo, "nope")).toEqual({ breaks: [], requests: [], reports: [] })
  })

  it("reads many runs in one call, each with only its own rows in arrival order", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    await ran(repo.insertRequest("run_00000000000a", request({ file: "a1" })))
    await ran(repo.insertRequest("run_00000000000b", request({ file: "b1" })))
    await ran(repo.insertReports("run_00000000000b", [report({ data: { n: 1 } })]))
    await ran(repo.insertRequest("run_00000000000a", request({ file: "a2" })))

    const recordings = repo.recordings(["run_00000000000b", "run_00000000000a", "nope"])
    expect(recordings.get("run_00000000000a")).toEqual({ breaks: [], requests: [request({ file: "a1" }), request({ file: "a2" })], reports: [] })
    expect(recordings.get("run_00000000000b")).toEqual({ breaks: [], requests: [request({ file: "b1" })], reports: [report({ data: { n: 1 } })] })
    expect(recordings.get("nope")).toEqual({ breaks: [], requests: [], reports: [] })
  })

  it("keeps a run's break plan per break and track, never replacing a known segment number with null", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    await ran(repo.upsertBreaks("run_00000000000a", [{ break: "0.0", track: "video", from: 5, to: null }, { break: "0.0", track: "audio", from: 5, to: null }]))
    await ran(repo.upsertBreaks("run_00000000000a", [{ break: "0.0", track: "audio", from: null, to: 8 }]))
    await ran(repo.upsertBreaks("run_00000000000b", [{ break: "0.0", track: "video", from: 1, to: 2 }]))
    expect(oneOf(repo, "run_00000000000a").breaks).toEqual([
      { break: "0.0", track: "audio", from: 5, to: 8 },
      { break: "0.0", track: "video", from: 5, to: null }
    ])
  })

  it("keeps the order things happened in, and names a request by its position", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    expect(await ran(repo.insertRequest("run_00000000000a", request({ file: "first.m4s" })))).toBe(0)
    await ran(repo.insertReports("run_00000000000a", [report({}), report({})]))
    expect(await ran(repo.insertRequest("run_00000000000a", request({ file: "second.m4s" })))).toBe(1)
    await ran(repo.markCut("run_00000000000a", 0, "upstream stopped"))

    const recording = oneOf(repo, "run_00000000000a")
    expect(recording.requests.map((r) => r.file)).toEqual(["first.m4s", "second.m4s"])
    expect(recording.reports).toHaveLength(2)
    expect(recording.requests[0]?.cut).toBe("upstream stopped")
    expect(recording.requests[1]?.cut).toBeNull()
  })

  it("a revision moves when a run records, and a run that recorded nothing has none", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    expect(repo.revisions(["run_00000000000a", "run_00000000000b"]).get("run_00000000000a")).toBe(0)
    await ran(repo.insertRequest("run_00000000000a", request({})))
    const after = repo.revisions(["run_00000000000a", "run_00000000000b"]).get("run_00000000000a")!
    expect(after).toBeGreaterThan(0)
    await ran(repo.insertReports("run_00000000000a", [report({})]))
    expect(repo.revisions(["run_00000000000a"]).get("run_00000000000a")!).toBeGreaterThan(after)
    expect(repo.revisions(["run_00000000000b"]).get("run_00000000000b")).toBe(0)
  })

  it("numbers concurrent requests of one run once each, in the order they were logged", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    const files = Array.from({ length: 50 }, (_, i) => `seg${i}`)
    const indices = await ran(all(files.map((file) => repo.insertRequest("run_00000000000a", request({ file }))), { concurrency: files.length }))
    expect(indices).toEqual(files.map((_, i) => i))
    expect(oneOf(repo, "run_00000000000a").requests.map((each) => each.file)).toEqual(files)
  })

  it("a failed append leaves the next valid request numbered from the log", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    expect(await ran(repo.insertRequest("run_00000000000a", request({})))).toBe(0)
    rmSync(join(dataDir, "runs", "run_00000000000a"), { recursive: true })
    expect(await failureOf(repo.insertRequest("run_00000000000a", request({})))).toMatchObject({ _tag: "RunNotFound", id: "run_00000000000a" })
    mkdirSync(join(dataDir, "runs", "run_00000000000a"))
    expect(await ran(repo.insertRequest("run_00000000000a", request({})))).toBe(0)
  })

  it("refuses every write to a run that was never created, and makes no folder for it", async () => {
    const { dataDir, repo } = fresh()
    const refused = [
      () => repo.insertRequest("run_00000000dead", request({})),
      () => repo.markCut("run_00000000dead", 0, "cut"),
      () => repo.insertReports("run_00000000dead", [report({})]),
      () => repo.insertReports("run_00000000dead", []),
      () => repo.upsertBreaks("run_00000000dead", [{ break: "0.0", track: "video", from: 1, to: 2 }])
    ]
    for (const write of refused) expect(await failureOf<unknown, unknown>(write())).toMatchObject({ _tag: "RunNotFound", id: "run_00000000dead" })
    expect(existsSync(join(dataDir, "runs", "run_00000000dead"))).toBe(false)
    seedRuns(dataDir)
    for (const id of ["..", ".", "run_00000000000a/..", "../runs"]) {
      expect(await failureOf(repo.insertReports(id, [report({})]))).toMatchObject({ _tag: "RunNotFound", id })
    }
    expect(existsSync(join(dataDir, "runs", "log.jsonl"))).toBe(false)
    expect(existsSync(join(dataDir, "log.jsonl"))).toBe(false)
  })

  it("reads a log's unfinished last line as not yet written, and a finished line that does not parse as broken", async () => {
    const { dataDir, repo } = fresh()
    seedRuns(dataDir)
    const log = join(dataDir, "runs", "run_00000000000a", "log.jsonl")
    await ran(repo.insertRequest("run_00000000000a", request({ file: "a" })))
    appendFileSync(log, `{"kind":"req`)
    expect(oneOf(repo, "run_00000000000a").requests.map((each) => each.file)).toEqual(["a"])
    appendFileSync(log, `\n${JSON.stringify({ kind: "request", request: request({ file: "b" }) })}\n`)
    expect(() => oneOf(repo, "run_00000000000a")).toThrow()
  })
})

describe("Sessions", () => {
  it("rejects a body that is not CMCD with 415 and records nothing", async () => {
    const dataDir = tempDir()
    seedRuns(dataDir)
    const sessions = sessionsOf(optionsIn(dataDir))
    const error = await failureOf(sessions.recordReports("run_00000000000a", "e=ps,sta=s", "application/json"))
    expect(error).toMatchObject({ _tag: "UnsupportedContentType", accepted: ["application/cmcd", "text/cmcd"] })
    expect((await ran(sessions.detail("run_00000000000a"))).reports).toEqual([])
  })

  it("a run never created has no detail", async () => {
    expect(await failureOf(sessionsOf(optionsIn(tempDir())).detail("run_00000000dead"))).toMatchObject({ _tag: "RunNotFound", id: "run_00000000dead" })
  })

  it("a store that fails surfaces a typed SessionsError, so a caller can still serve", async () => {
    const sessions = sessionsOf(optionsIn("/dev/null/nowhere"))
    expect((await failureOf(sessions.recordRequest("run_00000000000a", request({}))))._tag).toBe("SessionsError")
  })

  it("summaries reuse a run's analysis until that run records something new", async () => {
    const dataDir = tempDir()
    seedRuns(dataDir)
    const sessions = sessionsOf(optionsIn(dataDir))
    await ran(sessions.recordRequest("run_00000000000a", request({})))
    const [a1, b1] = sessions.summaries(["run_00000000000a", "run_00000000000b"])
    const [a2, b2] = sessions.summaries(["run_00000000000a", "run_00000000000b"])
    expect(a2).toBe(a1)
    expect(b2).toBe(b1)
    expect(a1!.metrics.playingDuration).toBeNull()

    await ran(sessions.recordReports("run_00000000000a", "e=ps,sid=\"s\",sta=p,ts=1000\ne=ps,sid=\"s\",sta=a,ts=3000", "application/cmcd"))
    const [a3, b3] = sessions.summaries(["run_00000000000a", "run_00000000000b"])
    expect(a3).not.toBe(a1)
    expect(a3!.metrics.playingDuration).toBe(2000)
    expect(b3).toBe(b1)
  })
})
