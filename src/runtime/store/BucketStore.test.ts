import { type AddressInfo } from "node:net"
import { createServer } from "node:http"
import { assert, describe, expect, it } from "vitest"
import { bucketStore } from "./BucketStore.ts"
import { StoreFailed } from "./Store.ts"


/** A bucket that records what was requested of it and answers every request with one listing. */
const recording = async (listing: string) => {
  const requested: Array<string> = []
  const server = createServer((request, response) => {
    requested.push(request.url ?? "")
    response.writeHead(200, { "content-type": "application/xml" })
    response.end(`<?xml version="1.0"?><ListBucketResult><Name>b</Name>${listing}</ListBucketResult>`)
  })
  const port = await new Promise<number>((resolve) => {
    // SAFETY: a server listening on a TCP port has an AddressInfo address, never a pipe's name or null
    server.listen(0, () => resolve((server.address() as AddressInfo).port))
  })
  return { requested, port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

const keysOn = (port: number, prefix: string, under: string) =>
  bucketStore({ endpoint: `http://127.0.0.1:${port}`, bucket: "b", prefix, fetch }).keys(under)

/**
 * A listing narrowed in memory still pages the whole bucket: on a store holding a day of segments that
 * is thousands of signed requests to learn about a handful of keys. The narrowing has to reach the
 * store's own `prefix` parameter, and only the request it sends can show that it did.
 */
describe("what a listing requests of the store", () => {
  it("narrows at the store, so a prefix never becomes a whole-bucket page and a filter", async () => {
    const { close, port, requested } = await recording("")
    try {
      await keysOn(port, "deployment/", "control/originEndpoint/")
      assert.strictEqual(requested.length, 1, "one page, since the store returned one")
      const query = new URLSearchParams(requested[0]!.slice(requested[0]!.indexOf("?") + 1))
      assert.strictEqual(query.get("prefix"), "deployment/control/originEndpoint/", "the store does the narrowing")
      assert.strictEqual(query.get("list-type"), "2")
    } finally {
      await close()
    }
  })

  it("lists a key as it was written, not as the XML escapes it", async () => {
    const { close, port } = await recording("<Contents><Key>d/a&amp;b&lt;&#62;&#x27;.mp4</Key></Contents>")
    try {
      assert.deepStrictEqual(await keysOn(port, "d/", ""), ["a&b<>'.mp4"])
    } finally {
      await close()
    }
  })
})

describe("a listing longer than one page", () => {
  const paged = (tokenOf: (page: number) => string | undefined) => {
    let pages = 0
    const fetch = () => {
      const token = tokenOf(pages)
      const next = token === undefined ? "" : `<NextContinuationToken>${token}</NextContinuationToken>`
      return Promise.resolve(new Response(`<ListBucketResult><Contents><Key>k${pages++}</Key></Contents>${next}</ListBucketResult>`))
    }
    return bucketStore({ endpoint: "http://bucket", bucket: "b", prefix: "", fetch }).keys("")
  }

  it("pages to the end however many pages it takes", async () => {
    assert.lengthOf(await paged((page) => (page < 1500 ? `t${page}` : undefined)), 1501)
  })

  it("fails rather than looping when the bucket hands back a token it already gave", async () => {
    await expect(paged(() => "same")).rejects.toBeInstanceOf(StoreFailed)
  })
})

it("a body that breaks off is the store's failure, not a defect", async () => {
  const broken = () =>
    Promise.resolve(new Response(new ReadableStream({ start: (controller) => controller.error(new Error("reset")) })))
  await expect(bucketStore({ endpoint: "http://bucket", bucket: "b", prefix: "", fetch: broken }).read("k"), "a typed StoreFailed, which the caller can handle").rejects.toBeInstanceOf(StoreFailed)
})

describe("the URL a key becomes", () => {
  const stub = () => {
    const urls: Array<string> = []
    const fetch = (request: Request) => {
      urls.push(request.url)
      return Promise.resolve(new Response(null, { status: 404 }))
    }
    return { urls, store: bucketStore({ endpoint: "http://bucket.test", bucket: "b", prefix: "p/", fetch }) }
  }

  it("keeps a query or fragment mark in a key out of the URL's own query and fragment", async () => {
    const { store, urls } = stub()
    await store.read("x?y#z")
    assert.strictEqual(new URL(urls[0]!).pathname, "/b/p/x%3Fy%23z")
    assert.strictEqual(new URL(urls[0]!).search, "")
  })

  it("never sends a dot segment, which the URL parser would resolve out of the prefix", async () => {
    const { store, urls } = stub()
    await expect(store.read("a/../b")).rejects.toBeInstanceOf(StoreFailed)
    await expect(store.read("a/./b")).rejects.toBeInstanceOf(StoreFailed)
    assert.lengthOf(urls, 0)
  })
})
