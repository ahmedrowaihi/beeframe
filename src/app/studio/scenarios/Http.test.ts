import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { ran } from "beeframe/gen/Testing"
import { type Encoded, type Schema, array, decodeOrThrow, struct } from "beeframe/schema/Schema"
import type { Upstream } from "beeframe/studio/proxy/Upstream"
import { type Core, testCoreOf } from "beeframe/studio/core/playback/Playback"
import type { ScenarioSpec } from "beeframe/spec/media/Spec"
import { Created, LinkedRun, RunDetail, RunSummary } from "beeframe/spec/scenarios/Domain"
import { scenariosOf } from "beeframe/studio/core/scenarios/Scenarios"
import { PLAIN, served, type Served } from "../platform/Loopback.testing.ts"
import { testOptions } from "beeframe/studio/core/platform/Testing.testing"

const OPTIONS = testOptions()
const dataDir = OPTIONS.dataDir

/** An upstream that responds without a network, so a proxy scenario can be created here. */
const stubUpstream: Upstream = {
  *classify() {
    return "hls" as const
  },
  media: () => {
    throw new Error("no upstream is fetched in these tests")
  }
}

const withStubUpstream = (): Core => {
  const core = testCoreOf(OPTIONS)
  return { ...core, upstream: stubUpstream, scenarios: scenariosOf(OPTIONS, stubUpstream, core.playlists) }
}

const FAULT = { kind: "status", status: 404, segment: 3 } as const

const decodedAs = <S extends Schema<any, any>>(schema: S) => async (response: Response) => decodeOrThrow(schema, JSON.parse(await response.text()))

const clientOf = (server: Served) => {
  const get = (path: string) => server.loopback.fetch(path)
  const post = (path: string, body: Encoded<typeof ScenarioSpec> | { readonly share: string }) =>
    server.loopback.fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  const postEvents = (runId: string, body: string, contentType = "application/cmcd") =>
    server.loopback.fetch(`/v1/runs/${runId}/events`, { method: "POST", headers: { "content-type": contentType }, body })
  const createScenario = async (spec: Encoded<typeof ScenarioSpec>) => {
    const response = await post("/v1/scenarios", spec)
    expect(response.status).toBe(201)
    return decodedAs(Created)(response)
  }
  const getRun = async (runId: string) => decodedAs(RunDetail)(await get(`/v1/runs/${runId}`))
  return { get, post, postEvents, createScenario, getRun }
}

describe("scenarios routes", () => {
  const server = served(() => testCoreOf(OPTIONS), PLAIN)
  const { get, post, postEvents, createScenario, getRun } = clientOf(server)

  describe("scenarios and runs", () => {
    it("POST /v1/scenarios returns the scenario and a run with absolute URLs from the request host", async () => {
        const { run, scenario } = await createScenario({ stream: { kind: "generated" }, name: "404 at 3", faults: [FAULT] })
        const origin = server.loopback.url
        expect(scenario).toMatchObject({ name: "404 at 3", spec: { faults: [{ ...FAULT, track: "video" }] } })
        expect(scenario.id).toMatch(/^sc_[0-9a-f]{12}$/)
        expect(run.id).toMatch(/^run_[0-9a-f]{12}$/)
        expect(run.scenarioId).toBe(scenario.id)
        expect(run.playback).toEqual({
          hls: `${origin}/play/${run.id}/master.m3u8`,
          dash: `${origin}/play/${run.id}/master.mpd`,
          events: `${origin}/v1/runs/${run.id}/events`,
          watch: `${origin}/runs/${run.id}`,
          play: `${origin}/runs/${run.id}/play`
        })

        const again = await createScenario({ stream: { kind: "generated" }, faults: [FAULT], name: "404 at 3" })
        expect(again.scenario).toEqual(scenario)
        expect(again.run.id).not.toBe(run.id)

        const fetched = await get(`/v1/scenarios/${scenario.id}`)
        expect(fetched.status).toBe(200)
        expect(await fetched.json()).toMatchObject({ id: scenario.id, name: "404 at 3" })
      })

    it("refuses a request body over the limit with 413", async () => {
        const big = "x".repeat(2 * 1024 * 1024)
        const created = await server.loopback.fetch("/v1/scenarios", { method: "POST", headers: { "content-type": "application/json" }, body: big })
        expect(created.status).toBe(413)
        expect((await postEvents("run_000000000000", big)).status).toBe(413)
      })

    it("answers an id that is not the shape the studio generates with 404, reading nothing", async () => {
        writeFileSync(join(dataDir, "decoy.json"), "not a scenario")
        mkdirSync(join(dataDir, "decoy"), { recursive: true })
        writeFileSync(join(dataDir, "decoy", "run.json"), "not a run")
        for (const path of ["/v1/scenarios/..%2Fdecoy", "/v1/scenarios/..%2Fdecoy/runs", "/v1/runs/..%2Fdecoy", "/scenarios/..%2Fdecoy", "/runs/..%2Fdecoy"]) {
          expect((await get(path)).status, path).toBe(404)
        }
        expect((await server.loopback.fetch("/v1/scenarios/..%2Fdecoy/runs", { method: "POST" })).status).toBe(404)
      })

    it("rejects a spec that does not decode", async () => {
        expect((await post("/v1/scenarios", { stream: { kind: "generated" }, faults: [{ kind: "status", status: 200, segment: 1 }] })).status).toBe(400)
      })

    it("refuses credentials in a proxy URL with 422, requesting headers instead", async () => {
        const response = await post("/v1/scenarios", { stream: { kind: "proxy", url: "https://user:s3cret@cdn.example/a.m3u8" } })
        expect(response.status).toBe(422)
        expect(await response.text()).toContain("stream.headers")
      })

    it("rejects a stream that cannot be built with 422 and its reasons, storing nothing", async () => {
        const spec = { name: "fairplay", stream: { kind: "generated", drm: { system: "fairplay" } } } as const
        const response = await post("/v1/scenarios", spec)
        expect(response.status).toBe(422)
        expect(await response.json()).toEqual({
          _tag: "UnsupportedStream",
          error: "This stream cannot be built: fairplay-needs-cbcs.",
          reasons: ["fairplay-needs-cbcs"]
        })
      })

    it("a scenario travels as one line that comes back as the same scenario", async () => {
        const { scenario } = await createScenario({ stream: { kind: "generated" }, name: "shared", faults: [FAULT] })
        expect(scenario.share).toMatch(/^cb1\.[A-Za-z0-9_-]+$/)
        expect(scenario.share.includes("\n")).toBe(false)

        const pasted = await post("/v1/scenarios", { share: scenario.share })
        expect(pasted.status).toBe(201)
        const received = (await decodedAs(Created)(pasted)).scenario
        expect(received.id).toBe(scenario.id)
        expect(received.spec).toEqual(scenario.spec)
      })

    it("a line that was mistyped is a request error naming what is wrong, not a crash", async () => {
        const response = await post("/v1/scenarios", { share: "cb1.not-base64-at-all!!" })
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ _tag: "InvalidRequest", issues: [{ path: "share" }] })
      })

    it("lists runs newest first, each with metrics and findings", async () => {
        const { run, scenario } = await createScenario({ stream: { kind: "generated" }, name: "listing" })
        const created = await post(`/v1/scenarios/${scenario.id}/runs`, { stream: { kind: "generated" }})
        expect(created.status).toBe(201)
        const second = (await decodedAs(struct({ run: LinkedRun }))(created)).run
        expect(second.playback.watch).toBe(`${server.loopback.url}/runs/${second.id}`)

        const runs = await decodedAs(array(RunSummary))(await get(`/v1/scenarios/${scenario.id}/runs`))
        expect(runs.slice(0, 2).map((r) => r.id)).toEqual([second.id, run.id])
        expect(runs[0]).toMatchObject({ metrics: { initialStartupTime: null, errors: [] }, findings: [] })
      })

    it("an unknown scenario or run is 404", async () => {
        const scenario = await get("/v1/scenarios/sc_000000000000")
        expect(scenario.status).toBe(404)
        expect(await scenario.json()).toEqual({ _tag: "ScenarioNotFound", error: "No scenario sc_000000000000.", id: "sc_000000000000" })
        expect((await post("/v1/scenarios/sc_000000000000/runs", { stream: { kind: "generated" } })).status).toBe(404)
        expect((await get("/v1/scenarios/sc_000000000000/runs")).status).toBe(404)
        const run = await get("/v1/runs/run_000000000000")
        expect(run.status).toBe(404)
        expect(await run.json()).toEqual({ _tag: "RunNotFound", error: "No run run_000000000000.", id: "run_000000000000" })
        const events = await postEvents("run_000000000000", "e=ps,sta=s")
        expect(events.status).toBe(404)
        expect(await events.json()).toEqual({ _tag: "RunNotFound", error: "No run run_000000000000.", id: "run_000000000000" })
        expect((await postEvents("run_000000000000", "")).status).toBe(404)
        expect(existsSync(join(dataDir, "runs", "run_000000000000"))).toBe(false)
      })
  })

  describe("recording a run", () => {
    it("events respond 204 and join served requests on one timeline", async () => {
        const { run } = await createScenario({ stream: { kind: "generated" }, name: "events" })
        const posted = await postEvents(run.id, "e=ps,sta=s,ts=1000,v=2\ne=ps,sta=p,ts=3000,v=2")
        expect(posted.status).toBe(204)

        const receivedAt = (await getRun(run.id)).reports[0]!.receivedAt
        const { sessions } = server.core
        const served = { handledMs: 1, method: "GET", status: 200, bytes: 1, range: null, faults: [], segment: {}, cmcd: null, upstreamMs: null, upstreamStatus: null, targetDuration: null, blocking: false, ended: false, cut: null, stitch: null }
        await ran(sessions.recordRequest(run.id, { ...served, at: receivedAt - 1000, file: "seg1.m4s" }))
        await ran(sessions.recordRequest(run.id, { ...served, at: receivedAt - 1500, file: "seg0.m4s" }))

        const detail = await getRun(run.id)
        expect(detail.run.id).toBe(run.id)
        expect(detail.scenario.id).toBe(run.scenarioId)
        expect(detail.requests.map((r) => r.file)).toEqual(["seg1.m4s", "seg0.m4s"])
        expect(detail.reports.map((r) => r.data.sta)).toEqual(["s", "p"])
        expect(detail.timeline.map((e) => (e.kind === "request" ? detail.requests[e.requestIndex]?.file : e.cmcd.sta)))
          .toEqual(["s", "seg0.m4s", "seg1.m4s", "p"])
        expect(detail.metrics.initialStartupTime).toBe(2000)
      })

    it("a content type other than application/cmcd or text/cmcd is 415 and records nothing", async () => {
        const { run } = await createScenario({ stream: { kind: "generated" }, name: "415" })
        const response = await postEvents(run.id, "e=ps,sta=s", "application/json")
        expect(response.status).toBe(415)
        expect(await response.json()).toEqual({
          _tag: "UnsupportedContentType",
          error: "Event Mode reports must be application/cmcd or text/cmcd, not 'application/json'.",
          accepted: ["application/cmcd", "text/cmcd"]
        })
        expect((await getRun(run.id)).reports).toEqual([])
      })
  })

  describe("pages", () => {
    it("the scenario and run pages respond 200, and 404 for unknown ids", async () => {
        const { run, scenario } = await createScenario({ stream: { kind: "generated" }, name: "pages" })
        const scenarioPage = await get(`/scenarios/${scenario.id}`)
        expect(scenarioPage.status).toBe(200)
        expect(scenarioPage.headers.get("content-type")).toContain("text/html")
        expect(await scenarioPage.text()).toContain(`href="/runs/${run.id}"`)

        const runPage = await get(`/runs/${run.id}`)
        expect(runPage.status).toBe(200)
        expect(runPage.headers.get("cache-control")).toBe("no-store")
        expect(await runPage.text()).toContain(`http-equiv="refresh"`)

        expect((await get("/scenarios/sc_000000000000")).status).toBe(404)
        expect((await get("/runs/run_000000000000")).status).toBe(404)
      })
  })

})

/**
 * Redaction is applied where a scenario is shown, so the thing that can go wrong is a path that
 * forgets to. This requests every path at once rather than trusting each one to remember.
 */
describe("an upstream's credentials", () => {
  const server = served(withStubUpstream, PLAIN)
  const { get, createScenario } = clientOf(server)

  describe("in every response", () => {
    it("never appear in anything this serves", async () => {
        const SECRET = "Bearer do-not-publish-me"
        const { run, scenario } = await createScenario({
          name: "secret",
          stream: { kind: "proxy", url: "https://cdn.example/a.m3u8", headers: { authorization: SECRET } }
        })
        expect(scenario.spec.stream).toMatchObject({ headers: { authorization: "…" } })

        const served = [
          `/v1/scenarios/${scenario.id}`,
          `/v1/scenarios/${scenario.id}/runs`,
          `/v1/runs/${run.id}`,
          `/scenarios/${scenario.id}`,
          `/runs/${run.id}`
        ]
        for (const path of served) {
          const body = await (await get(path)).text()
          expect(body.includes(SECRET), `${path} published the upstream's credential`).toBe(false)
          expect(body.includes("do-not-publish-me"), `${path} published the upstream's credential`).toBe(false)
        }

        expect(scenario.share.includes(Buffer.from(SECRET).toString("base64url").slice(0, 12))).toBe(false)
      })
  })
})
