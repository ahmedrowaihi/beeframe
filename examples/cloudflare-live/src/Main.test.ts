import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { assert, describe, it } from "vitest"
import { type R2Bucket, type R2ListOptions, type R2PutOptions, r2Store } from "./R2Store.ts"
import worker from "./Worker.ts"

const PUSHES = ["v0/init.cmfv", "v0/1.cmfv", "v0/2.cmfv", "v0/3.cmfv", "a0/init.cmfa", "a0/1.cmfa", "a0/2.cmfa", "a0/3.cmfa"]

const pushedBytes = (push: string) => new Uint8Array(readFileSync(new URL(`../pushed/${push.replace("/", "-")}`, import.meta.url)))

/** R2 as the binding behaves: an `httpEtag` the MD5 of the bytes, `onlyIf` refused as `null`, a listing two keys a page. */
const fakeBucket = (): R2Bucket => {
  const held = new Map<string, { bytes: Uint8Array; httpEtag: string }>()
  const met = (key: string, onlyIf: Headers | undefined) => {
    const now = held.get(key)
    if (onlyIf?.get("if-none-match") === "*") return now === undefined
    const match = onlyIf?.get("if-match")
    return match === null || match === undefined || now?.httpEtag === match
  }
  return {
    get: async (key) => {
      const found = held.get(key)
      return found === undefined ? null : { httpEtag: found.httpEtag, arrayBuffer: async () => found.bytes.slice().buffer }
    },
    put: async (key, value, options?: R2PutOptions) => {
      if (!met(key, options?.onlyIf)) return null
      const bytes = await new Response(value).bytes()
      held.set(key, { bytes, httpEtag: `"${createHash("md5").update(bytes).digest("hex")}"` })
      return {}
    },
    delete: async (key) => {
      held.delete(key)
    },
    list: async ({ prefix, cursor }: R2ListOptions) => {
      const keys = [...held.keys()].filter((key) => key.startsWith(prefix)).sort()
      const from = cursor === undefined ? 0 : Number(cursor)
      const truncated = from + 2 < keys.length
      const objects = keys.slice(from, from + 2).map((key) => ({ key }))
      return truncated ? { objects, truncated, cursor: String(from + 2) } : { objects, truncated }
    }
  }
}

const bytesOf = (text: string) => new TextEncoder().encode(text)

describe("r2Store over an R2 binding", () => {
  it("keeps the Store contract: create once, compare-and-set on the version, a removed key absent, every key listed", async () => {
    const store = r2Store(fakeBucket())
    assert.isTrue(await store.write("k", "one", "absent"))
    assert.isFalse(await store.write("k", "two", "absent"), "a second create is refused")
    const first = (await store.read("k")).version!
    assert.isTrue(await store.write("k", "two", { version: first }))
    assert.isFalse(await store.write("k", "three", { version: first }), "a stale version is refused")
    assert.deepStrictEqual((await store.read("k")).bytes, bytesOf("two"))
    await store.remove("k")
    assert.deepStrictEqual(await store.read("k"), { bytes: undefined, version: null })
    assert.isTrue(await store.write("k", "again", "absent"))
    for (const key of ["p/1", "p/2", "p/3", "q/1"]) await store.write(key, key, "any")
    assert.sameMembers([...(await store.keys("p/"))], ["p/1", "p/2", "p/3"], "a listing is followed past its first page")
  })
})

describe("the Worker over a fake R2 bucket", () => {
  it("takes a broadcaster's pushes under /ingest and serves the channel as live HLS and DASH", async () => {
    const env = { LIVE: fakeBucket() }
    const get = (path: string) => worker.fetch(new Request(`https://live.example${path}`), env)
    for (const push of PUSHES) {
      const response = await worker.fetch(new Request(`https://live.example/ingest/ch1/${push}`, { method: "PUT", body: pushedBytes(push) }), env)
      assert.strictEqual(response.status, 204, push)
    }

    const master = await get("/ch1/master.m3u8")
    assert.strictEqual(master.status, 200)
    const masterText = await master.text()
    assert.include(masterText, "v0/index.m3u8")
    assert.include(masterText, "a0/index.m3u8")

    const media = await (await get("/ch1/v0/index.m3u8")).text()
    assert.notInclude(media, "#EXT-X-ENDLIST")
    assert.deepStrictEqual(media.split("\n").filter((line) => line.endsWith(".m4s")), ["0.m4s", "1.m4s", "2.m4s"])

    const mpd = await (await get("/ch1/manifest.mpd")).text()
    assert.include(mpd, 'type="dynamic"')
    assert.include(mpd, 'id="v0"')
    assert.include(mpd, 'id="a0"')

    for (const [served, pushed] of [["v0/0.m4s", "v0/1.cmfv"], ["a0/2.m4s", "a0/3.cmfa"]] as const) {
      const segment = await get(`/ch1/${served}`)
      assert.strictEqual(segment.status, 200, served)
      assert.deepStrictEqual(new Uint8Array(await segment.arrayBuffer()), pushedBytes(pushed), `${served} is ${pushed} as pushed`)
    }
  })
})
