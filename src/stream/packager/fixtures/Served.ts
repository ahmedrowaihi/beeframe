import { open, stat } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { rangedFor } from "beeframe/http/Range"
import { type Origin as Serving, SERVE_DEFAULTS } from "../Serve.ts"

/** A playlist's URI lines: every line neither blank nor a tag or comment. */
export const uriLines = (playlist: string) => playlist.split("\n").filter((line) => line !== "" && !line.startsWith("#"))

/** What a test fetches from: `serve(...)`'s own `fetch`. */
export type Origin = Pick<Serving, "fetch">

/** A web body is read once, so a test that compares a response with another reads it here, whole. */
export const responseOf = async (origin: Origin, name: string, path: string, headers: Record<string, string> = {}) => {
  const response = await origin.fetch(new Request(`http://origin.test/${name}/${path}`, { headers }))
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: new Uint8Array(await response.arrayBuffer())
  }
}

/** A deployment's fetch over local files: a `file:` URL served from disk by range, its `ETag` its mtime and size. */
export const fileFetch = async (request: Request): Promise<Response> => {
  const path = fileURLToPath(request.url)
  const stats = await stat(path).catch(() => undefined)
  if (stats === undefined) return new Response(null, { status: 404 })
  const ranged = rangedFor({ range: request.headers.get("range") ?? undefined, ifRange: request.headers.get("if-range") ?? undefined }, stats.size, { etag: `"${stats.mtimeMs.toString(36)}-${stats.size.toString(36)}"` })
  if (ranged.status === 416) return new Response(null, { status: 416, headers: ranged.headers })
  const { end, start } = ranged.range ?? { start: 0, end: stats.size - 1 }
  const handle = await open(path)
  try {
    const bytes = new Uint8Array(end - start + 1)
    await handle.read(bytes, 0, bytes.length, start)
    return new Response(bytes, { status: ranged.status, headers: ranged.headers })
  } finally {
    await handle.close()
  }
}

/**
 * A host's own fetch over bytes it holds, whatever URL it is requested, serving ranges as a store does; `etag` is its validator, and
 * `null` states none.
 */
export const heldFetch = (held: () => { readonly bytes: Uint8Array; readonly etag: string | null }) => async (request: Request) => {
  const { bytes, etag } = held()
  const ranged = rangedFor({ range: request.headers.get("range") ?? undefined, ifRange: request.headers.get("if-range") ?? undefined }, bytes.length, etag === null ? {} : { etag })
  if (ranged.range === null) return new Response(ranged.status === 416 ? null : bytes, { status: ranged.status, headers: ranged.headers })
  return new Response(bytes.subarray(ranged.range.start, ranged.range.end + 1), { status: 206, headers: ranged.headers })
}

/** The `file:` URL of a fixture, which `fileFetch` reads. */
export const fixture = (name: string) => pathToFileURL(join(import.meta.dirname, name)).href

/** The library's defaults over `fileFetch`, for a test that states only its `streamOf`. */
export const FILE_DEFAULTS = { ...SERVE_DEFAULTS, fetch: fileFetch }

/** `read` over an origin `serve(...)` built, closed however it ends. */
export const within = async <A>(origin: Serving, read: (origin: Origin) => Promise<A>) => {
  try {
    return await read(origin)
  } finally {
    await origin.close()
  }
}
