import { assert, describe, it } from "vitest"
import { memoryStore, type Store } from "beeframe/store/Store"
import { nodeHashing } from "beeframe/packager/drm/Hash"
import { plainWrapper } from "beeframe/packager/drm/KeyWrap"
import { KEYS_KEPT } from "beeframe/packager/drm/Keys"
import { serve } from "./Serve.ts"
import { responseOf, FILE_DEFAULTS, fixture } from "./fixtures/Served.ts"
import { streamsOf } from "./Stream.ts"
import { mintedKeys } from "beeframe/packager/drm/Minted"

const files = [
  fixture("cmaf-video-sidx.mp4"),
  fixture("cmaf-audio-sidx.mp4")
]

/** The deployment secret every instance is given, so a key minted twice at once is one key. */
const secret = Uint8Array.from(Buffer.from("multi-instance test secret"))

/** One origin process sharing nothing but the store its keys are minted in: the key follows the stream, minted once. */
const instanceOn = (store: Store, minting = secret) => {
  const rule = mintedKeys({ scheme: "cbcs", systems: ["clearkey"], secret: minting, keysKept: KEYS_KEPT, store, wrapper: plainWrapper, hashing: nodeHashing })
  return serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ t1: { source: { files }, protection: (tracks, period) => rule("t1", tracks, period) } }) })
}

const served = (instance: ReturnType<typeof instanceOn>, path: string) => responseOf(instance, "t1", path)

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const PATHS = ["master.m3u8", "v0/index.m3u8", "v0/init.mp4", "v0/1.m4s"] as const

describe("two instances over one key store", () => {
  /** The agreement here comes from the deployment secret: every response is computed, never shared. */
  it("serves the same bytes from either instance as one instance alone serves", async () => {
    const shared = memoryStore()
    const [a, b, one] = [instanceOn(shared), instanceOn(shared), instanceOn(memoryStore())]
    try {
      const master = await served(a, "master.m3u8")
      const media = await served(a, "v0/index.m3u8")
      const init = await served(b, "v0/init.mp4")
      const segment = await served(b, "v0/1.m4s")
      assert.strictEqual(master.status, 200)
      assert.strictEqual(segment.status, 200)
      assert.include(text(media.body), "#EXT-X-KEY:METHOD=SAMPLE-AES")

      for (const [path, response] of [["master.m3u8", master], ["v0/index.m3u8", media], ["v0/init.mp4", init], ["v0/1.m4s", segment]] as const) {
        const only = await served(one, path)
        assert.deepStrictEqual(response.body, only.body, path)
        assert.strictEqual(response.headers.etag, only.headers.etag, path)
        assert.strictEqual(response.headers["cache-control"], only.headers["cache-control"], path)
      }
    } finally {
      await Promise.all([a.close(), b.close(), one.close()])
    }
  })

  /**
   * Minted first under another secret, because a key minted under this one is derivable from it and so proves nothing
   * about the store. Every document and init states the KID, the master in its `EXT-X-SESSION-KEY`s.
   */
  it("serves under the key the store already holds instead of minting its own", async () => {
    const shared = memoryStore()
    const [first, a, b, one] = [instanceOn(shared, Uint8Array.from([1])), instanceOn(shared), instanceOn(shared), instanceOn(memoryStore())]
    try {
      assert.strictEqual((await served(first, "v0/init.mp4")).status, 200)
      for (const path of PATHS) {
        const [response, derived] = [await served(a, path), await served(one, path)]
        assert.notDeepEqual(response.body, derived.body, path)
        assert.deepStrictEqual((await served(b, path)).body, response.body, path)
      }
      assert.deepStrictEqual((await served(first, "v0/init.mp4")).body, (await served(a, "v0/init.mp4")).body, "nothing overwrote it")
    } finally {
      await Promise.all([first.close(), a.close(), b.close(), one.close()])
    }
  })
})
