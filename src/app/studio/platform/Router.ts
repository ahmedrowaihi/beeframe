import { parseJson } from "beeframe/base/Json"
import { decodedUri } from "beeframe/base/Uri"
import { type Gen, run } from "beeframe/gen/Gen"
import { type Infer, decode } from "beeframe/schema/Schema"
import { InvalidRequest, invalidRequestOf, type Route, type RouteError, type Routes, ROUTES } from "beeframe/spec/Api"

export type Params = { readonly [name: string]: string }

/** A route the router serves: a method, a path whose `:name` segments are params and whose `*` takes the rest. */
export interface Handled {
  readonly method: "GET" | "POST"
  readonly path: string
  readonly handle: (request: Request, params: Params) => Promise<Response>
}

type PayloadOf<R extends Route> = R["payload"] extends { readonly kind: "json"; readonly schema: infer S } ? Infer<S>
  : R["payload"] extends { readonly kind: "text" } ? string
  : null

type ResponseOf<R extends Route> = R["response"] extends null ? void : Infer<R["response"]>

/** What a handler is given: the path's params, the decoded payload and the request itself. */
export interface Input<R extends Route> {
  readonly params: Params
  readonly payload: PayloadOf<R>
  readonly request: Request
}

/** A route's handler: its response's value, or a `Response` it wrote itself; a failure the route declares is its status. */
export type Handler<R extends Route> = (input: Input<R>) => Gen<ResponseOf<R> | Response, Error>

export type Handlers = { readonly [K in keyof Routes]: Handler<Routes[K]> }

const jsonResponse = (body: string, status: number, headers: { readonly [name: string]: string } | undefined) =>
  new Response(body, { status, headers: { "content-type": "application/json", ...headers } })

/** `error` as the response the one of `errors` it is an instance of declares; an error none declares is thrown. */
export const declaredResponseOf = (errors: ReadonlyArray<RouteError>, error: Error): Response => {
  const declared = errors.find((each) => error instanceof each)
  if (declared === undefined) throw error
  return jsonResponse(JSON.stringify(error), declared.status, declared.headers)
}

const NOT_JSON = new InvalidRequest({ error: "Invalid request: Expected a valid JSON body.", issues: [{ path: "", message: "Expected a valid JSON body" }] })

const payloadOf = async (route: Route, request: Request): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: InvalidRequest }> => {
  if (route.payload === null) return { ok: true, value: null }
  const text = await request.text()
  if (route.payload.kind === "text") return { ok: true, value: text }
  const json = parseJson(text)
  if (!json.ok) return { ok: false, error: NOT_JSON }
  const decoded = decode(route.payload.schema, json.value)
  return decoded.ok ? decoded : { ok: false, error: invalidRequestOf(decoded.error) }
}

const handledOf = <R extends Route>(route: R, handler: Handler<R>): Handled => ({
  method: route.method,
  path: route.path,
  handle: async (request, params) => {
    const payload = await payloadOf(route, request)
    if (!payload.ok) return jsonResponse(JSON.stringify(payload.error), InvalidRequest.status, undefined)
    // SAFETY: payloadOf decoded the body with this route's own payload schema, which is what PayloadOf<R> states
    const result = await run(handler({ params, payload: payload.value as PayloadOf<R>, request }), request.signal)
    if (!result.ok) return declaredResponseOf(route.errors, result.error)
    if (result.value instanceof Response) return result.value
    return route.response === null ? new Response(null, { status: route.status }) : jsonResponse(JSON.stringify(result.value), route.status, undefined)
  }
})

/** The API's routes from `spec`'s table, each over its handler. */
export const apiRoutesOf = (handlers: Partial<Handlers>): ReadonlyArray<Handled> =>
  Object.entries(ROUTES).flatMap(([name, route]) => {
    // SAFETY: `name` is a key of ROUTES, which is what Routes is the type of
    const handler: Handler<Route> | undefined = handlers[name as keyof Routes]
    return handler === undefined ? [] : [handledOf(route, handler)]
  })

const paramsOf = (pattern: string, path: string): Params | null => {
  const wanted = pattern.split("/")
  const given = path.split("/")
  const params: { [name: string]: string } = {}
  for (const [i, part] of wanted.entries()) {
    if (part === "*") return given.length > i ? params : null
    const segment = given[i]
    if (segment === undefined) return null
    if (part.startsWith(":")) {
      const decoded = decodedUri(segment)
      if (decoded === undefined) return null
      params[part.slice(1)] = decoded
    } else if (part !== segment) return null
  }
  return given.length === wanted.length ? params : null
}

export const NOT_FOUND = async (): Promise<Response> => new Response("Not Found", { status: 404 })

/** The first route whose method and path match answers; a HEAD is answered as its GET, and anything else by `unmatched`. */
export const routerOf = (routes: ReadonlyArray<Handled>, unmatched: (request: Request) => Promise<Response>) => (request: Request): Promise<Response> => {
  const { pathname } = new URL(request.url)
  const method = request.method === "HEAD" ? "GET" : request.method
  for (const route of routes) {
    const params = route.method === method ? paramsOf(route.path, pathname) : null
    if (params !== null) return route.handle(request, params)
  }
  return unmatched(request)
}
