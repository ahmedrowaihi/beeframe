import { run } from "beeframe/gen/Gen"
import { InvalidRequest } from "beeframe/spec/Api"
import { linked, type LinkedRun, type Scenario, shown, type Shown } from "beeframe/spec/scenarios/Domain"
import { specOf } from "beeframe/spec/scenarios/Share"
import type { Detail } from "beeframe/spec/sessions/Domain"
import type { Core } from "beeframe/studio/core/playback/Playback"
import type { Tracer } from "beeframe/studio/core/sessions/Trace"
import { page, renderNotFound } from "../platform/Html.ts"
import type { Handled, Handlers } from "../platform/Router.ts"
import { renderRun } from "../sessions/Page.ts"
import { renderScenario } from "./Page.ts"

/** The scheme the studio serves itself: it terminates no TLS, so only a proxy in front names another. */
const OWN_SCHEME = "http"

/** `PUBLIC_URL` when an operator set one, else the request's own Host, so a shared or forwarded host is served as itself. */
const baseUrl = (publicUrl: string | null, request: Request) =>
  publicUrl ?? `${request.headers.get("x-forwarded-proto") ?? OWN_SCHEME}://${new URL(request.url).host}`

const detailJson = new WeakMap<Detail, string>()

/**
 * A run's detail, encoded once. `Sessions` hands back the same object until the run records
 * something new, so a repeated read costs nothing, and a run carries every request it served.
 */
const jsonOf = (detail: Detail) => {
  let json = detailJson.get(detail)
  if (json === undefined) {
    json = JSON.stringify(detail)
    detailJson.set(detail, json)
  }
  return json
}

/**
 * Two JSON objects as one, without encoding either twice. `Http.test.ts` decodes this against
 * `RunDetail`, so the shape it returns cannot drift from the one the OpenAPI document promises.
 */
const merged = (head: { readonly run: LinkedRun; readonly scenario: Shown }, json: string) => {
  const encoded = JSON.stringify(head)
  return encoded === "{}" ? json : `${encoded.slice(0, -1)},${json.slice(1)}`
}

function* runsWithMetrics({ scenarios, sessions }: Core, scenario: Scenario) {
  const runs = yield* scenarios.runs(scenario.id)
  const summaries = sessions.summaries(runs.map((run) => run.id))
  return runs.map((run, i) => ({ run, ...summaries[i]! }))
}

/** The `/v1` handlers over core's services, a run's trace exported through `tracer`. */
export const scenariosHandlers = (core: Core, publicUrl: string | null, tracer: Tracer): Omit<Handlers, "health"> => {
  const { scenarios, sessions } = core
  return {
    *create({ payload, request }) {
      const spec = "share" in payload ? specOf(payload.share) : { ok: true as const, value: payload }
      if (!spec.ok) return yield* new InvalidRequest({ error: spec.error, issues: [{ path: "share", message: spec.error }] })
      const { run, scenario } = yield* scenarios.create(spec.value)
      return { scenario: shown(scenario), run: linked(baseUrl(publicUrl, request), run) }
    },
    *get({ params }) {
      return shown(yield* scenarios.get(params.id!))
    },
    *createRun({ params, request }) {
      return { run: linked(baseUrl(publicUrl, request), yield* scenarios.createRun(params.id!)) }
    },
    *runs({ params, request }) {
      const runs = yield* runsWithMetrics(core, yield* scenarios.get(params.id!))
      return runs.map(({ run, ...rest }) => ({ ...linked(baseUrl(publicUrl, request), run), ...rest }))
    },
    *run({ params, request }) {
      const { run, scenario } = yield* scenarios.getRun(params.id!)
      const head = { run: linked(baseUrl(publicUrl, request), run), scenario: shown(scenario) }
      const detail = yield* sessions.detail(run.id)
      return new Response(merged(head, jsonOf(detail)), { headers: { "content-type": "application/json" } })
    },
    *trace({ params }) {
      return { spans: yield* sessions.trace(params.id!, tracer) }
    },
    *events({ params, payload, request }) {
      yield* sessions.recordReports(params.id!, payload, request.headers.get("content-type"))
    }
  }
}

function* scenarioPage(core: Core, id: string) {
  const scenario = yield* core.scenarios.get(id)
  return renderScenario(shown(scenario), yield* runsWithMetrics(core, scenario))
}

function* runPage({ scenarios, sessions }: Core, id: string) {
  const { run } = yield* scenarios.getRun(id)
  return renderRun(id, run.scenarioId, yield* sessions.detail(run.id))
}

/** The `/scenarios/:id` and `/runs/:id` pages. */
export const scenariosPages = (core: Core): ReadonlyArray<Handled> => [
    {
      method: "GET",
      path: "/scenarios/:id",
      handle: async (request, { id = "" }) => {
        const found = await run(scenarioPage(core, id), request.signal)
        return found.ok ? page(found.value, 200) : page(renderNotFound("scenario", id), 404)
      }
    },
    {
      method: "GET",
      path: "/runs/:id",
      handle: async (request, { id = "" }) => {
        const found = await run(runPage(core, id), request.signal)
        return found.ok ? page(found.value, 200) : page(renderNotFound("run", id), 404)
      }
    }
]
