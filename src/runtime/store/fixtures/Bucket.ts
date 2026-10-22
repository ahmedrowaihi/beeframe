/**
 * An S3-compatible bucket in memory, answering the requests `bucketStore` sends: GET, a conditional PUT (`If-None-Match:
 * *` and `If-Match`, `412` when unmet), DELETE, and a `list-type=2` listing narrowed by `prefix`. `requested` is every
 * URL it was sent.
 */
export const fakeBucket = () => {
  const held = new Map<string, { readonly bytes: Uint8Array; readonly etag: string }>()
  const requested: Array<string> = []
  let writes = 0
  const fetch = async (request: Request): Promise<Response> => {
    requested.push(request.url)
    const url = new URL(request.url)
    const key = decodeURIComponent(url.pathname)
    if (url.searchParams.get("list-type") === "2") {
      const prefix = `${url.pathname}/${url.searchParams.get("prefix") ?? ""}`
      const keys = [...held.keys()].filter((each) => each.startsWith(prefix)).map((each) => each.slice(url.pathname.length + 1))
      return new Response(`<ListBucketResult>${keys.map((each) => `<Contents><Key>${each}</Key></Contents>`).join("")}</ListBucketResult>`)
    }
    if (request.method === "GET") {
      const found = held.get(key)
      return found === undefined ? new Response(null, { status: 404 }) : new Response(found.bytes, { headers: { etag: found.etag } })
    }
    if (request.method === "DELETE") {
      held.delete(key)
      return new Response(null, { status: 204 })
    }
    const bytes = new Uint8Array(await request.arrayBuffer())
    const found = held.get(key)
    const match = request.headers.get("if-match")
    if ((request.headers.get("if-none-match") === "*" && found !== undefined) || (match !== null && match !== found?.etag)) return new Response(null, { status: 412 })
    held.set(key, { bytes, etag: `"${++writes}"` })
    return new Response(null, { status: 200 })
  }
  return { fetch, requested }
}
