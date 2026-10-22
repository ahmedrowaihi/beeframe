import { hexOf } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { type Hashing, webHashing } from "./Hash.ts"
import { nodeHashing } from "./NodeHashing.ts"

/** Short, a kid derivation, a cache key, UTF-8 past one byte, and long enough to cross a block. */
const TEXTS = ["", "a", "stream-42", "stream-42/kid", "clé-é 🎬", "x".repeat(1000)]
const SECRETS = [Uint8Array.from([1, 2, 3]), new Uint8Array(32).fill(0xa7), new Uint8Array(200).fill(9)]

const both: ReadonlyArray<readonly [string, Hashing]> = [["node", nodeHashing], ["web", webHashing]]

describe("Hashing", () => {
  it("both adapters agree on the digest of the same text", async () => {
    for (const text of TEXTS) {
      const [node, web] = [await nodeHashing.bytes(text), await webHashing.bytes(text)]
      assert.strictEqual(node.length, 32)
      assert.deepStrictEqual(hexOf(node), hexOf(web), `bytes disagree for ${JSON.stringify(text)}`)
    }
  })

  it("both adapters agree on the hex of the same text", async () => {
    for (const text of TEXTS) {
      const node = await nodeHashing.hex(text)
      assert.strictEqual(node, await webHashing.hex(text), `hex disagrees for ${JSON.stringify(text)}`)
      assert.strictEqual(node, hexOf(await nodeHashing.bytes(text)))
    }
  })

  it("both adapters agree on HMAC-SHA256 under the same secret", async () => {
    for (const secret of SECRETS) {
      for (const text of TEXTS) {
        const [node, web] = [await nodeHashing.hmac(secret, text), await webHashing.hmac(secret, text)]
        assert.strictEqual(node.length, 32)
        assert.deepStrictEqual(hexOf(node), hexOf(web), `hmac disagrees for ${secret.length}/${JSON.stringify(text)}`)
      }
    }
  })

  it("returns the published SHA-256 and HMAC-SHA256 vectors, so agreement is not two matching mistakes", async () => {
    for (const [name, hash] of both) {
      assert.strictEqual(
        await hash.hex("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        `${name} sha256("abc")`
      )
      assert.strictEqual(
        hexOf(await hash.hmac(new Uint8Array(20).fill(0x0b), "Hi There")),
        "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
        `${name} RFC 4231 case 1`
      )
    }
  })

  it("returns a plain Uint8Array, since a web runtime has no Buffer to hand back", async () => {
    for (const [name, hash] of both) {
      assert.strictEqual((await hash.bytes("stream-42")).constructor, Uint8Array, name)
      assert.strictEqual((await hash.hmac(Uint8Array.from([1]), "stream-42")).constructor, Uint8Array, name)
    }
  })
})
