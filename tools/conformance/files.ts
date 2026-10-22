import { open, stat } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { rangedFor } from "beeframe/http/Range"

/**
 * A deployment's fetch over local files, which is how a verifier hands the origin its fixtures: a
 * `file:` URL served from disk by range, its `ETag` its mtime and size, a missing file a 404.
 */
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

export const fileUrl = (path: string) => pathToFileURL(path).href
