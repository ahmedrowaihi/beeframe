import { openApiOf, ROUTES } from "beeframe/spec/Api"
import { playPathOf } from "beeframe/spec/scenarios/Domain"
import { type Core, coreOf } from "beeframe/studio/core/playback/Playback"
import type { Tracer } from "beeframe/studio/core/sessions/Trace"
import { harnessRoutes } from "../harness/Http.ts"
import { scenariosHandlers, scenariosPages } from "../scenarios/Http.ts"
import { BRAND, type Brand } from "./Brand.ts"
import { type Listening, listen } from "./Node.ts"
import { NO_TRACER, otlpTracerOf } from "./Otlp.ts"
import { apiRoutesOf, NOT_FOUND, routerOf } from "./Router.ts"
import { type Environment, serverConfigOf } from "./ServerConfig.ts"

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "Content-Length,Content-Range,Accept-Ranges,ETag"
}

const PREFLIGHT = {
  ...CORS,
  "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
  "access-control-allow-headers": "CMCD-Request,CMCD-Object,CMCD-Status,CMCD-Session,Range,Content-Type"
}

/** The same response with the CORS headers every studio response carries, on headers a fetch may have frozen. */
const withCors = (response: Response) => {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(CORS)) headers.set(name, value)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/**
 * The studio over core's services: the `/v1` API and its OpenAPI document at `/openapi.json`, `/play/:runId/*`, the
 * pages and the harness, with CORS open to any origin, a run's trace exported through `tracer`.
 *
 * @internal
 */
export const studioFetchOf = (core: Core, brand: Brand, publicUrl: string | null, tracer: Tracer) => {
  const openapi = JSON.stringify(openApiOf({ title: brand.name, version: brand.version, description: brand.description }, ROUTES))
  const route = routerOf([
    ...apiRoutesOf({ *health() {}, ...scenariosHandlers(core, publicUrl, tracer) }),
    { method: "GET", path: "/openapi.json", handle: async () => new Response(openapi, { headers: { "content-type": "application/json" } }) },
    ...scenariosPages(core),
    ...harnessRoutes(core),
    { method: "GET", path: playPathOf(":runId", "*"), handle: (request) => core.playback.fetch(request) }
  ], NOT_FOUND)
  return async (request: Request): Promise<Response> =>
    request.method === "OPTIONS" ? new Response(null, { status: 204, headers: PREFLIGHT }) : withCors(await route(request))
}

export interface StudioOptions {
  /** The OpenAPI info and the telemetry service. */
  readonly brand: Brand
  /** Where the studio reads `PORT`, `DATA_DIR` and the rest (`serverConfigOf`). */
  readonly env: Environment
}

/** Branded from this package's package.json, configured by the process environment. */
export const STUDIO_DEFAULTS: StudioOptions = { brand: BRAND, env: process.env }

export interface Studio {
  /** The studio on the fetch contract, for a host's own server. */
  readonly fetch: (request: Request) => Promise<Response>
  /** Serves `fetch` on Node's `http` server at `PORT`, `0` taking any free port, which the result states. */
  readonly listen: () => Promise<Listening>
  /** Stops every server `listen` started, then core's services. */
  readonly close: () => Promise<void>
}

/**
 * The testing tool, built and ready: core's services are built before it answers, so a server `listen` starts never
 * sees a request before its handler. Throws the `ConfigError` of an environment it cannot read.
 */
export const studio = async ({ brand, env }: StudioOptions): Promise<Studio> => {
  const config = serverConfigOf(env)
  const core = coreOf(config.core)
  const tracer = config.otlpEndpoint === null ? NO_TRACER : otlpTracerOf(config.otlpEndpoint, brand)
  const fetch = studioFetchOf(core, brand, config.publicUrl, tracer)
  const servers: Array<Listening> = []
  return {
    fetch,
    listen: async () => {
      const listening = await listen(fetch, { port: config.port, host: undefined, bodyBytes: config.bodyBytes, idleTimeoutMs: config.idleTimeoutMs })
      servers.push(listening)
      return listening
    },
    close: async () => {
      await Promise.all(servers.map((server) => server.close()))
      await core.close()
    }
  }
}
