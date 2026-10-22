import { assert, describe, it } from "vitest"
import { bucketStore } from "./BucketStore.ts"
import { fakeBucket } from "./fixtures/Bucket.ts"
import { memoryStore, type Store, textIn } from "./Store.ts"

const STORES: ReadonlyArray<readonly [string, () => Store]> = [
  ["memoryStore", memoryStore],
  ["bucketStore", () => bucketStore({ endpoint: "http://bucket.test", bucket: "b", prefix: "p/", fetch: fakeBucket().fetch })]
]

describe.each(STORES)("%s keeps the store's contract", (_, storeOf) => {
  it("returns nothing for an absent key, and a version once it holds something", async () => {
    const store = storeOf()
    const empty = await store.read("a")
    assert.isUndefined(empty.bytes)
    assert.isNull(empty.version, "an absent key has no version to require")
    assert.isTrue(await store.write("a", "first", "absent"))
    const held = await store.read("a")
    assert.strictEqual(textIn(held), "first")
    assert.isNotNull(held.version)
  })

  it("refuses a create over something present, and a replace of a version that moved", async () => {
    const store = storeOf()
    assert.isTrue(await store.write("a", "first", "absent"))
    assert.isFalse(await store.write("a", "again", "absent"), "absent means create, so this is a refusal")
    const { version } = await store.read("a")
    assert.isTrue(await store.write("a", "second", { version: version! }))
    assert.isFalse(await store.write("a", "third", { version: version! }), "that version is no longer what is held")
    assert.strictEqual(textIn(await store.read("a")), "second")
  })

  /** The property the whole port exists for: two writers holding one version, and only one may win. */
  it("lets exactly one of two writers at the same version through", async () => {
    const store = storeOf()
    await store.write("a", "start", "absent")
    const { version } = await store.read("a")
    const both = await Promise.all([store.write("a", "one", { version: version! }), store.write("a", "two", { version: version! })])
    assert.deepStrictEqual(both.filter(Boolean).length, 1, "one accepted, one told to read again")
  })

  it("overwrites whatever is there when told any, and forgets a key on remove", async () => {
    const store = storeOf()
    await store.write("a", "first", "any")
    assert.isTrue(await store.write("a", "second", "any"))
    assert.strictEqual(textIn(await store.read("a")), "second")
    await store.remove("a")
    assert.isUndefined((await store.read("a")).bytes)
    assert.isNull((await store.read("a")).version, "and it may be created again")
  })

  it("never names two holdings of a key by one version, not even across a remove", async () => {
    const store = storeOf()
    await store.write("a", "first", "absent")
    const { version } = await store.read("a")
    await store.remove("a")
    await store.write("a", "second", "absent")
    assert.notStrictEqual((await store.read("a")).version, version)
    assert.isFalse(await store.write("a", "third", { version: version! }), "a version read before the remove replaces nothing")
  })

  it("lists the keys under a prefix and nothing beside them", async () => {
    const store = storeOf()
    for (const key of ["w/a", "w/b", "other"]) await store.write(key, key, "any")
    assert.deepStrictEqual([...(await store.keys("w/"))].sort(), ["w/a", "w/b"])
  })

  it("lists a prefix's keys once each, after rewrites and removals", async () => {
    const store = storeOf()
    for (const key of ["x", "w/a", "w", "wa", "v", "w/b", "w/a", "w/c"]) await store.write(key, key, "any")
    await store.remove("w/b")
    await store.remove("nothing")
    assert.deepStrictEqual([...(await store.keys("w"))].sort(), ["w", "w/a", "w/c", "wa"])
    assert.deepStrictEqual([...(await store.keys("w/"))].sort(), ["w/a", "w/c"])
    assert.deepStrictEqual([...(await store.keys(""))].sort(), ["v", "w", "w/a", "w/c", "wa", "x"])
  })
})
