import { type Expect, type Store, StoreFailed } from "./Store.ts"

/**
 * Where the bucket is, and the fetch every request goes through. The fetch signs (SigV4 through the
 * host's AWS SDK, `aws4fetch` or an R2 binding; nothing for a bucket that needs none) and retries;
 * every request here is safe to repeat, a conditional `PUT` because a repeat of one that landed is a `412`.
 */
export interface BucketOptions {
  /** The service root, without the bucket: `https://s3.eu-central-1.amazonaws.com`, or a container's address. */
  readonly endpoint: string
  readonly bucket: string
  /** Prefix every key is written under, so one bucket may hold more than one deployment; `""` for none. */
  readonly prefix: string
  readonly fetch: (request: Request) => Promise<Response>
}

const ENTITIES = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", "\""], ["apos", "'"]])

const unescaped = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (entity, name: string) => {
    if (name.startsWith("#x")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16))
    if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10))
    return ENTITIES.get(name) ?? entity
  })

const conditionOf = (expect: Expect): Record<string, string> => {
  if (expect === "any") return {}
  return expect === "absent" ? { "If-None-Match": "*" } : { "If-Match": expect.version }
}

/**
 * The shared state on an S3-compatible bucket, which is what makes several instances serve as one. The
 * version is the object's `ETag`; `expect` is a conditional `PUT` — `If-None-Match: *` creates, `If-Match`
 * replaces, and `412` (or `409`) is the refusal. A listing is narrowed by the bucket's own `prefix`
 * parameter and paged to its end, a thousand keys a response; a bucket that hands back a continuation token it
 * already gave rejects with `StoreFailed`, since its listing would never end.
 */
export const bucketStore = ({ bucket, endpoint, fetch, prefix }: BucketOptions): Store => {
  const at = (key: string) => {
    if (key.split("/").some((part) => part === "." || part === "..")) {
      throw new StoreFailed({ error: `${key} has a dot segment, which a URL would resolve outside its prefix` })
    }
    return `${endpoint}/${bucket}/${prefix}${key.split("/").map(encodeURIComponent).join("/")}`
  }
  const failed = (what: string) => (cause: unknown) => {
    throw new StoreFailed({ error: `${what}: ${String(cause)}` })
  }
  const sent = (url: string, init?: RequestInit) => fetch(new Request(url, init)).catch(failed(`${init?.method ?? "GET"} ${url}`))
  const refused = (what: string, response: Response) => new StoreFailed({ error: `${what} responded ${response.status}` })

  return {
    read: async (key) => {
      const response = await sent(at(key))
      if (response.status === 404) return { bytes: undefined, version: null }
      if (!response.ok) throw refused(`GET ${key}`, response)
      return { bytes: new Uint8Array(await response.arrayBuffer().catch(failed(`GET ${key} body`))), version: response.headers.get("etag") }
    },
    write: async (key, value, expect) => {
      const response = await sent(at(key), { method: "PUT", body: value, headers: conditionOf(expect) })
      if (response.status === 412 || response.status === 409) return false
      if (!response.ok) throw refused(`PUT ${key}`, response)
      return true
    },
    remove: async (key) => {
      const response = await sent(at(key), { method: "DELETE" })
      if (!response.ok && response.status !== 404) throw refused(`DELETE ${key}`, response)
    },
    keys: async (under) => {
      const keys: Array<string> = []
      const seen = new Set<string>()
      let after: string | undefined
      while (true) {
        const query = new URLSearchParams({ "list-type": "2", prefix: `${prefix}${under}` })
        if (after !== undefined) query.set("continuation-token", after)
        const response = await sent(`${endpoint}/${bucket}?${query.toString()}`)
        if (!response.ok) throw refused("LIST", response)
        const xml = await response.text().catch(failed("LIST body"))
        for (const [, key] of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(unescaped(key!).slice(prefix.length))
        const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1]
        if (next === undefined) return keys
        after = unescaped(next)
        if (seen.has(after)) throw new StoreFailed({ error: `LIST ${under} answered continuation token ${after} twice, so its listing never ends` })
        seen.add(after)
      }
    }
  }
}
