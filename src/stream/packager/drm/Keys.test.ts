import { bytesOfHex } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { type Protection, staticProtection } from "./Domain.ts"
import { KeyError } from "./Errors.ts"
import { licenceKeys, noKeys, staticKeys } from "./Keys.ts"

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const protection = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })
const twoTracks = { ...protection, keys: [protection.keys[0]!, { trackId: 2, kid, key }] }

const keyErrorOf = async (got: Promise<Protection> | Protection) => {
  try {
    await got
  } catch (error) {
    assert.instanceOf(error, KeyError)
    return error
  }
  return assert.fail("resolved")
}

describe("staticKeys", () => {
  it("keys every track of the media it is requested for", async () => {
    const got = await staticKeys(protection)("stream-1", [1, 2], null)
    assert.deepStrictEqual(got.keys.map(({ trackId }) => trackId), [1, 2])
    assert.deepStrictEqual(got.keys.map(({ kid }) => kid), [kid, kid])
    assert.strictEqual(got.scheme, "cbcs")
  })

  it("rejects with a KeyError naming the content and the track it has no key for", async () => {
    const failure = await keyErrorOf(staticKeys(twoTracks)("stream-1", [1, 7], null))
    assert.include(failure.error, "track 7")
    assert.include(failure.error, "stream-1")
  })
})

describe("licenceKeys", () => {
  it("carries the operator's key, the licence URL and its header, and signals the requested systems", async () => {
    const got = await licenceKeys({
      scheme: "cenc",
      kid,
      key,
      systems: ["widevine", "playready"],
      licence: { url: "https://licence.example/wv", headers: { "X-Test-Token": "a-token" } }
    })("stream-1", [1], null)
    assert.deepStrictEqual(got.keys[0]!.key, key)
    assert.strictEqual(got.licence?.url, "https://licence.example/wv")
    assert.deepStrictEqual(got.licence?.headers, { "X-Test-Token": "a-token" })
    assert.strictEqual(got.scheme, "cenc")
    assert.deepStrictEqual(got.systems.map(({ uuid }) => uuid).length, 2)
    assert.include(new TextDecoder("utf-16le").decode(got.systems[1]!.pssh!), "https://licence.example/wv")
  })
})

describe("noKeys", () => {
  it("refuses a stream that requests protection, naming it", async () => {
    const refused = await keyErrorOf(noKeys("movie", [1], null))
    assert.include(refused.error, "movie")
    assert.include(refused.error, "no key provider")
  })
})
