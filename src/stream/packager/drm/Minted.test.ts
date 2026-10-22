import { hexOf } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { memoryStore, type Store, StoreFailed, textIn } from "beeframe/store/Store"
import { type Protection } from "./Domain.ts"
import { KeyError } from "./Errors.ts"
import { type Hashing, nodeHashing, webHashing } from "./Hash.ts"
import { KEYS_KEPT } from "./Keys.ts"
import type { Wrapper } from "./KeyWrap.ts"
import { mintedKeys, type MintedOptions } from "./Minted.ts"

/** Asymmetric on purpose: a wrapper that only flipped bytes would look the same as no wrapper at all. */
const MARK = 0xa7
const wrapping: Wrapper = {
  wrap: async (bytes) => Uint8Array.from([MARK, ...Uint8Array.from(bytes, (byte) => byte ^ 0xff)]),
  unwrap: async (bytes) => {
    if (bytes[0] !== MARK) throw new KeyError({ error: "not something this wrapper wrapped" })
    return Uint8Array.from(bytes.subarray(1), (byte) => byte ^ 0xff)
  }
}

const PRODUCER = { scheme: "cbcs", systems: ["clearkey", "playready"], laUrl: "https://licence.example/pr", keysKept: KEYS_KEPT, wrapper: wrapping, hashing: nodeHashing } as const

/** Each call builds a fresh rule over the one store it is handed. */
const producerKey = (store: Store, contentId: string, tracks: ReadonlyArray<number>, options: Partial<MintedOptions> = {}) =>
  mintedKeys({ ...PRODUCER, store, ...options })(contentId, tracks, null)

const keyErrorOf = async (got: Promise<Protection> | Protection) => {
  try {
    await got
  } catch (error) {
    assert.instanceOf(error, KeyError)
    return error
  }
  return assert.fail("resolved")
}

/** Not a hash at all: what a key derived through it is tells us the option was the one used. */
const fixed: Hashing = {
  bytes: () => new Uint8Array(32).fill(0x11),
  hex: () => "11".repeat(32),
  hmac: (_secret, text) => new Uint8Array(32).fill(text.endsWith("/kid") ? 0x22 : 0x33)
}

const secret = Uint8Array.from(Buffer.from("a deployment secret"))

describe("mintedKeys", () => {
  it("rejects when the store refuses a new key yet holds none, rather than handing out the key it refused", async () => {
    const refusing: Store = {
      read: async () => ({ bytes: undefined, version: null }),
      write: async () => false,
      remove: async () => {},
      keys: async () => []
    }
    assert.include((await keyErrorOf(producerKey(refusing, "stream-1", [1]))).error, "holds none")
  })

  it("mints one key and kid per stream, and a different one for another stream", async () => {
    const store = memoryStore()
    const first = await producerKey(store, "stream-1", [1, 2])
    const again = await producerKey(store, "stream-1", [1, 2])
    const other = await producerKey(store, "stream-2", [1])
    assert.deepStrictEqual(first.keys.map(({ trackId }) => trackId), [1, 2])
    assert.deepStrictEqual(again.keys[0]!.key, first.keys[0]!.key)
    assert.deepStrictEqual(again.keys[0]!.kid, first.keys[0]!.kid)
    assert.notDeepEqual(other.keys[0]!.key, first.keys[0]!.key)
    assert.strictEqual(first.keys[0]!.key.length, 16)
    assert.strictEqual(first.keys[0]!.kid.length, 16)
  })

  it("returns the same key from a fresh rule over the same store", async () => {
    const store = memoryStore()
    const first = await producerKey(store, "stream-1", [1])
    const later = await producerKey(store, "stream-1", [1])
    assert.deepStrictEqual(later.keys[0]!.key, first.keys[0]!.key)
  })

  it("never stores the raw key: what is at rest is what the wrapper made of it", async () => {
    const store = memoryStore()
    const raw = (await producerKey(store, "stream-1", [1])).keys[0]!.key
    const held = await Promise.all((await store.keys("")).map(async (at) => textIn(await store.read(at))!))
    assert.lengthOf(held, 1)
    assert.notInclude(held[0]!.toLowerCase(), hexOf(raw))
    assert.notInclude(held[0]!, Buffer.from(raw).toString("base64"))
    assert.include(held[0]!, Buffer.from(await wrapping.wrap(raw)).toString("base64"), "what is at rest went through the wrapper")
  })

  it("signals the systems and licence URL it was given, over the key it minted", async () => {
    const got = await producerKey(memoryStore(), "stream-1", [1])
    assert.deepStrictEqual(got.systems.length, 2)
    assert.include(new TextDecoder("utf-16le").decode(got.systems[1]!.pssh!), "https://licence.example/pr")
    assert.include(hexOf(got.systems[0]!.pssh!), hexOf(got.keys[0]!.kid))
  })

  it("mints the same key on two instances that never see each other, so a concurrent mint is one key", async () => {
    const minted = (store: Store) => producerKey(store, "stream-1", [1], { secret })
    const one = await minted(memoryStore())
    const other = await minted(memoryStore())
    assert.deepStrictEqual(other.keys[0]!.key, one.keys[0]!.key)
    assert.deepStrictEqual(other.keys[0]!.kid, one.keys[0]!.kid)

    const together = await Promise.all([minted(memoryStore()), minted(memoryStore())])
    assert.deepStrictEqual(together[1].keys[0]!.key, together[0].keys[0]!.key)
    assert.deepStrictEqual(together[0].keys[0]!.key, one.keys[0]!.key)
  })

  it("derives through the hashing it was handed, and the two adapters agree on what that is", async () => {
    const minted = (hashing: Hashing) => producerKey(memoryStore(), "stream-1", [1], { secret, hashing })
    const node = await minted(nodeHashing)
    assert.strictEqual(hexOf((await minted(webHashing)).keys[0]!.kid), hexOf(node.keys[0]!.kid))
    assert.strictEqual(hexOf((await minted(webHashing)).keys[0]!.key), hexOf(node.keys[0]!.key))

    const stubbed = await minted(fixed)
    assert.strictEqual(hexOf(stubbed.keys[0]!.kid), "22".repeat(16), "hashing never reached the derivation")
    assert.strictEqual(hexOf(stubbed.keys[0]!.key), "33".repeat(16))
  })

  it("mints a different key for another stream under the same secret", async () => {
    const store = memoryStore()
    const first = await producerKey(store, "stream-1", [1], { secret })
    const second = await producerKey(store, "stream-2", [1], { secret })
    assert.notDeepEqual(second.keys[0]!.key, first.keys[0]!.key)
    assert.notDeepEqual(second.keys[0]!.kid, first.keys[0]!.kid)
  })

  it("reads the store and unwraps once per stream, and reads again after a failed read", async () => {
    const memory = memoryStore()
    let reads = 0
    let unwraps = 0
    const counting: Store = {
      ...memory,
      read: (at) => {
        reads += 1
        return reads === 1 ? Promise.reject(new StoreFailed({ error: "the bucket is away" })) : memory.read(at)
      }
    }
    const unwrapping: Wrapper = { ...wrapping, unwrap: (bytes) => {
      unwraps += 1
      return wrapping.unwrap(bytes)
    } }
    const rule = mintedKeys({ ...PRODUCER, store: counting, wrapper: unwrapping })
    await keyErrorOf(rule("stream-1", [1], null))
    const first = await rule("stream-1", [1], null)
    const again = await rule("stream-1", [1, 2], null)
    assert.deepStrictEqual(again.keys[1]!.key, first.keys[0]!.key)
    assert.strictEqual(reads, 3, "the failed read, the read before the mint and the one after it")
    assert.strictEqual(unwraps, 1)
  })

  it("rejects with the wrapper's KeyError when it cannot unwrap what is at rest", async () => {
    const failure = await keyErrorOf(producerKey(memoryStore(), "stream-1", [1], {
      wrapper: { wrap: async (key) => key, unwrap: () => Promise.reject(new KeyError({ error: "no key of ours" })) }
    }))
    assert.include(failure.error, "no key of ours")
  })

  it("rejects with a KeyError naming the wrapper when it rejects with anything else", async () => {
    const failure = await keyErrorOf(producerKey(memoryStore(), "stream-1", [1], {
      wrapper: { wrap: () => Promise.reject(new Error("KMS is away")), unwrap: async (key) => key }
    }))
    assert.include(failure.error, "KMS is away")
  })
})

describe("mintedKeys over crypto periods", () => {
  const period = (index: number) => ({ index, start: index * 300, duration: 300 })

  it("mints one key per crypto period, each kept at its own key and never replaced", async () => {
    const store = memoryStore()
    const rule = mintedKeys({ ...PRODUCER, store })
    const [zero, one] = [await rule("live-1", [1], period(0)), await rule("live-1", [1], period(1))]
    assert.notDeepEqual(zero.keys[0]!.kid, one.keys[0]!.kid)
    assert.notDeepEqual(zero.keys[0]!.key, one.keys[0]!.key)
    assert.isDefined(textIn(await store.read("keys/live-1@0")))
    assert.isDefined(textIn(await store.read("keys/live-1@1")))
    const stored = textIn(await store.read("keys/live-1@1"))
    const again = await mintedKeys({ ...PRODUCER, store })("live-1", [1, 2], period(1))
    assert.deepStrictEqual(again.keys[1]!.key, one.keys[0]!.key, "another instance reads the period's key rather than minting one")
    assert.strictEqual(textIn(await store.read("keys/live-1@1")), stored)
    assert.notDeepEqual((await rule("live-1", [1], null)).keys[0]!.kid, zero.keys[0]!.kid, "the stream's unrotated key is not a period's")
  })
})
