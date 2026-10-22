import { type Json } from "beeframe/base/Json"
import { TaggedError } from "beeframe/gen/Gen"
import { type Encoded, type Infer, type JsonSchema, type Schema, type SchemaIssue, array, int, jsonSchemaOf, string, struct, union } from "beeframe/schema/Schema"
import { bodyOf, Overloaded } from "./media/Errors.ts"
import { ScenarioSpec } from "./media/Spec.ts"
import { ProxyNotAllowed, UnsupportedUpstream, UpstreamInvalid, UpstreamTooLarge, UpstreamUnreachable } from "./proxy/Errors.ts"
import { UnsupportedContentType } from "./sessions/Errors.ts"
import { Created, LinkedRun, RunDetail, RunSummary, Shared, Shown } from "./scenarios/Domain.ts"
import { ClipNotBuilt, InvalidStream, RunNotFound, ScenarioNotFound } from "./scenarios/Errors.ts"
import { EVENT_CONTENT_TYPES } from "beeframe/cmcd/Cmcd"

export interface Issue {
  readonly path: string
  readonly message: string
}

export class InvalidRequest extends TaggedError("InvalidRequest")<{ readonly error: string; readonly issues: ReadonlyArray<Issue> }> {
  static readonly status = 400
  static readonly body = bodyOf("InvalidRequest", { issues: array(struct({ path: string, message: string })) })
}

const pathOf = (path: ReadonlyArray<string | number>) =>
  path.reduce<string>((at, key) => {
    if (Number.isInteger(key)) return `${at}[${String(key)}]`
    return at === "" ? String(key) : `${at}.${String(key)}`
  }, "")

/** The 400 a body that does not decode responds with, naming where. */
export const invalidRequestOf = (issue: SchemaIssue): InvalidRequest => {
  const path = pathOf(issue.path)
  const text = path === "" ? issue.message : `${path}: ${issue.message}`
  return new InvalidRequest({ error: `Invalid request: ${text.endsWith(".") ? text : `${text}.`}`, issues: [{ path, message: issue.message }] })
}

/** A failure a route declares: its class, the status it responds with and the JSON it responds with. */
export interface RouteError {
  new (...args: never): Error
  readonly name: string
  readonly status: number
  readonly body: Schema<any, any>
  /** Headers its response carries beside the JSON, such as `retry-after`. */
  readonly headers?: { readonly [name: string]: string }
}

export type Payload =
  | { readonly kind: "json"; readonly schema: Schema<any, any> }
  | { readonly kind: "text"; readonly contentTypes: ReadonlyArray<string> }
  | null

export interface Route {
  readonly method: "GET" | "POST"
  /** `:name` is one path segment, handed to the handler as `params.name`. */
  readonly path: string
  readonly summary: string
  readonly description: string
  readonly payload: Payload
  readonly status: 200 | 201 | 204
  /** `null` for no body. */
  readonly response: Schema<any, any> | null
  readonly errors: ReadonlyArray<RouteError>
}

const Posted = union([ScenarioSpec, Shared])

/** A body with `share` is read as a shared line and any other as a spec, so each is reported against the shape it was meant as. */
const ScenarioBody: Schema<Infer<typeof Posted>, Encoded<typeof Posted>> = {
  ...Posted,
  parse: (input, path) => (Object.hasOwn(Object(input), "share") ? Shared : ScenarioSpec).parse(input, path)
}

/** Every route of the API: what it takes, what it returns and how it fails. The router and the OpenAPI document are built from it. */
export const ROUTES = {
  health: { method: "GET", path: "/health", summary: "Health", description: "", payload: null, status: 204, response: null, errors: [] },
  create: {
    method: "POST",
    path: "/v1/scenarios",
    summary: "Create a scenario and its first run",
    description: "The body is a spec, or `{ \"share\": \"cb1.…\" }` — the line another run responded with, which is the same scenario. Posting the same spec again returns the same scenario with a new run. A stream that cannot be generated is 422; " +
      "a proxy upstream that does not respond 200 in time is 504; one whose playlist or MPD does not parse is 502; one that is neither HLS nor DASH, or cannot carry the faults or stitches, is 422 with its reasons; " +
      "one on a private address outside PROXY_ALLOW_HOSTS is 403; a stitch's clip that fails to encode or package is 500. A key the spec does not name is 400.",
    payload: { kind: "json", schema: ScenarioBody },
    status: 201,
    response: Created,
    errors: [InvalidRequest, InvalidStream, ClipNotBuilt, ProxyNotAllowed, UpstreamUnreachable, UnsupportedUpstream, UpstreamInvalid, UpstreamTooLarge, Overloaded]
  },
  get: { method: "GET", path: "/v1/scenarios/:id", summary: "Get a scenario", description: "", payload: null, status: 200, response: Shown, errors: [ScenarioNotFound] },
  createRun: {
    method: "POST",
    path: "/v1/scenarios/:id/runs",
    summary: "Start another run",
    description: "Fresh playback URLs for the same scenario, for the next attempt.",
    payload: null,
    status: 201,
    response: struct({ run: LinkedRun }),
    errors: [ScenarioNotFound]
  },
  runs: {
    method: "GET",
    path: "/v1/scenarios/:id/runs",
    summary: "Compare runs",
    description: "Every run of the scenario, newest first, with its metrics and findings.",
    payload: null,
    status: 200,
    response: array(RunSummary),
    errors: [ScenarioNotFound]
  },
  run: {
    method: "GET",
    path: "/v1/runs/:id",
    summary: "Get a run",
    description: "What was served, what the player reported, and where they disagree.",
    payload: null,
    status: 200,
    response: RunDetail,
    errors: [RunNotFound]
  },
  trace: {
    method: "POST",
    path: "/v1/runs/:id/trace",
    summary: "Export a run to a collector",
    description: "Emits the run as one OpenTelemetry trace — a span per request the origin served, the player's CMCD as events " +
      "named for the CTA-2066 events they are, and the run's metrics on the root span — so a run is read in Jaeger, " +
      "Tempo or Grafana. Exports nowhere unless OTEL_EXPORTER_OTLP_ENDPOINT names a collector and OTEL_TRACES_EXPORTER is otlp.",
    payload: null,
    status: 200,
    response: struct({ spans: int }),
    errors: [RunNotFound]
  },
  events: {
    method: "POST",
    path: "/v1/runs/:id/events",
    summary: "Record player events",
    description: "CMCD v2 Event Mode target: one or more LF-separated records. Any other content type is 415.",
    payload: { kind: "text", contentTypes: EVENT_CONTENT_TYPES },
    status: 204,
    response: null,
    errors: [RunNotFound, UnsupportedContentType]
  }
} as const satisfies { readonly [name: string]: Route }

export type Routes = typeof ROUTES

const openApiPathOf = (path: string) => path.replace(/:(\w+)/g, "{$1}")

const json = (schema: JsonSchema) => ({ "application/json": { schema } })

const responsesOf = (route: Route) =>
  Object.fromEntries([
    [route.status, route.response === null ? { description: "Success" } : { description: "Success", content: json(jsonSchemaOf(route.response)) }],
    ...[...new Set(route.errors.map((error) => error.status))].map((status) => {
      const names = route.errors.filter((error) => error.status === status).map(({ name }) => name)
      const refs = names.map((name) => ({ $ref: `#/components/schemas/${name}` }))
      return [status, { description: names.join(" | "), content: json(refs.length === 1 ? refs[0]! : { anyOf: refs }) }]
    })
  ])

const requestBodyOf = (payload: NonNullable<Payload>): Json =>
  payload.kind === "json"
    ? { required: true, content: json(jsonSchemaOf(payload.schema)) }
    : { required: true, content: Object.fromEntries(payload.contentTypes.map((type) => [type, { schema: { type: "string" } }])) }

interface Operation {
  readonly operationId: string
  readonly summary: string
  readonly description: string
  readonly parameters: Json
  requestBody?: Json
  readonly responses: Json
}

const operationOf = (name: string, route: Route): Operation => {
  const operation: Operation = {
    operationId: name,
    summary: route.summary,
    description: route.description,
    parameters: [...route.path.matchAll(/:(\w+)/g)].map(([, param]) => ({ name: param!, in: "path", required: true, schema: { type: "string" } })),
    responses: responsesOf(route)
  }
  if (route.payload !== null) operation.requestBody = requestBodyOf(route.payload)
  return operation
}

/** The OpenAPI 3.1 document of `routes`, its JSON Schemas from the schemas the routes decode with. */
export const openApiOf = (info: { readonly title: string; readonly version: string; readonly description: string }, routes: { readonly [name: string]: Route }) => {
  const paths: { [path: string]: { [method: string]: Operation } } = {}
  const schemas: { [name: string]: Json } = {}
  for (const [name, route] of Object.entries(routes)) {
    paths[openApiPathOf(route.path)] = { ...paths[openApiPathOf(route.path)], [route.method.toLowerCase()]: operationOf(name, route) }
    for (const error of route.errors) schemas[error.name] = jsonSchemaOf(error.body)
  }
  return { openapi: "3.1.0", info, paths, components: { schemas } }
}
