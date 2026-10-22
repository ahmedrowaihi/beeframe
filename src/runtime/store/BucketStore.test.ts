import { assert, describe, expect, it } from "vitest"
import { bucketStore } from "./BucketStore.ts"
import { fakeBucket } from "./fixtures/Bucket.ts"
import { StoreFailed } from "./Store.ts"

/** A bucket that records what was requested of it and answers every request with one listing. */
const recording = (listing: string) => {
  const requested: Array<string> = []
  const fetch = (request: Request) => {
    requested.push(request.url)
    return Promise.resolve(new Response(`<?xml version="1.0"?><ListBucketResult><Name>b</Name>${listing}</ListBucketResult>`))
  }
  return { requested, fetch }
}

const keysOn = (fetch: (request: Request) => Promise<Response>, prefix: string, under: string) =>
  bucketStore({ endpoint: "http://bucket.test", bucket: "b", prefix, fetch }).keys(under)

/**
 * A listing narrowed in memory still pages the whole bucket: on a store holding a day of segments that
 * is thousands of signed requests to learn about a handful of keys. The narrowing has to reach the
 * store's own `prefix` parameter, and only the request it sends can show that it did.
 */
describe("what a listing requests of the store", () => {
  it("narrows at the store, so a prefix never becomes a whole-bucket page and a filter", async () => {
    const { fetch, requested } = recording("")
    await keysOn(fetch, "deployment/", "control/originEndpoint/")
    assert.strictEqual(requested.length, 1, "one page, since the store returned one")
    const query = new URL(requested[0]!).searchParams
    assert.strictEqual(query.get("prefix"), "deployment/control/originEndpoint/", "the store does the narrowing")
    assert.strictEqual(query.get("list-type"), "2")
  })

  it("lists a key as it was written, not as the XML escapes it", async () => {
    const { fetch } = recording("<Contents><Key>d/a&amp;b&lt;&#62;&#x27;.mp4</Key></Contents>")
    assert.deepStrictEqual(await keysOn(fetch, "d/", ""), ["a&b<>'.mp4"])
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
    const bucket = fakeBucket()
    return { urls: bucket.requested, store: bucketStore({ endpoint: "http://bucket.test", bucket: "b", prefix: "p/", fetch: bucket.fetch }) }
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
