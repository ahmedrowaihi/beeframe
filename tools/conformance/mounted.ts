
export type Fetch = (request: Request) => Promise<Response>

/** A fetch handler answering `methods` at `path`: under it when `path` ends in `/`, which is stripped off the front, else at it exactly. */
export interface Route {
  readonly path: `/${string}`
  readonly methods: ReadonlyArray<string>
  readonly fetch: Fetch
}

const stripped = (mount: string, request: Request) => {
  const url = new URL(request.url)
  url.pathname = url.pathname.slice(mount.length - 1)
  return new Request(url, { method: request.method, headers: request.headers, body: request.body, signal: request.signal, duplex: "half" })
}

const handled = ({ fetch, path }: Route, request: Request, pathname: string) => {
  if (!path.endsWith("/")) return pathname === path ? fetch(request) : undefined
  return pathname.startsWith(path) ? fetch(stripped(path, request)) : undefined
}

/** The first route that takes the request, or 404. */
export const routed = (routes: ReadonlyArray<Route>): Fetch => async (request) => {
  const { pathname } = new URL(request.url)
  for (const route of routes) {
    const response = route.methods.includes(request.method) ? handled(route, request, pathname) : undefined
    if (response !== undefined) return response
  }
  return new Response(null, { status: 404 })
}

/** The origin's `fetch` under `mount`: what a verifier serves players from. */
export const originAt = (mount: `/${string}/`, origin: { readonly fetch: Fetch }): Route => ({ path: mount, methods: ["GET", "HEAD"], fetch: origin.fetch })

/** The ingest receiver's `fetch` under `mount`. */
export const receiverAt = (mount: `/${string}/`, receiver: { readonly fetch: Fetch }): Route => ({ path: mount, methods: ["PUT", "POST", "DELETE"], fetch: receiver.fetch })
