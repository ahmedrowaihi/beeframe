import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { COMMON_SYSTEM_ID, FAIRPLAY_SYSTEM_ID, PLAYREADY_SYSTEM_ID, WIDEVINE_SYSTEM_ID } from "mediabunny"
import { clearKeysOf, defaultKidOf, fairplayKeyUriOf, keyForTrack, sequenceIvOf, signalsFairPlay, staticProtection, systemsFor } from "./Domain.ts"

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!

describe("hex", () => {
  it("round-trips bytes through lowercase hex", () => {
    assert.strictEqual(hexOf(kid), "101112131415161718191a1b1c1d1e1f")
    assert.deepStrictEqual(bytesOfHex(hexOf(key)), key)
  })
})

describe("systemsFor", () => {
  it("gives clearkey, widevine and playready a pssh box naming their own system, and fairplay none", () => {
    const systems = systemsFor(["clearkey", "widevine", "playready", "fairplay"], { key, kid }, { scheme: "cbcs" })
    assert.deepStrictEqual(systems.map(({ uuid }) => uuid), [COMMON_SYSTEM_ID, WIDEVINE_SYSTEM_ID, PLAYREADY_SYSTEM_ID, FAIRPLAY_SYSTEM_ID])
    assert.isUndefined(systems[3]!.pssh)
    for (const system of systems.slice(0, 3)) {
      const pssh = system.pssh!
      assert.strictEqual(new TextDecoder().decode(pssh.subarray(4, 8)), "pssh")
      assert.include(hexOf(pssh), system.uuid.replaceAll("-", ""))
    }
  })

  it("carries the key id into the widevine pssh and the license URL into the playready header", () => {
    const [widevine, playready] = systemsFor(["widevine", "playready"], { key, kid }, { scheme: "cenc", laUrl: "https://license.example/pr" })
    assert.include(hexOf(widevine!.pssh!), hexOf(kid))
    assert.include(new TextDecoder("utf-16le").decode(playready!.pssh!), "https://license.example/pr")
  })

  it("signals nothing when no system is named", () => {
    assert.deepStrictEqual(systemsFor([], { key, kid }, { scheme: "cbcs" }), [])
  })
})

describe("staticProtection", () => {
  it("sizes the IV per scheme and names track 1 by default", () => {
    assert.strictEqual(staticProtection({ scheme: "cbcs", kid, key, systems: [] }).iv.length, 16)
    const cenc = staticProtection({ scheme: "cenc", kid, key, systems: [] })
    assert.strictEqual(cenc.iv.length, 8)
    assert.deepStrictEqual(cenc.keys.map(({ trackId }) => trackId), [1])
  })

  it("signals FairPlay only when it is named, its key by skd://<kid> unless the protection names the default kid's own", () => {
    assert.isFalse(signalsFairPlay(staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })))
    const fairplay = staticProtection({ scheme: "cbcs", kid, key, systems: ["fairplay"] })
    assert.isTrue(signalsFairPlay(fairplay))
    assert.strictEqual(fairplayKeyUriOf(fairplay, kid), `skd://${hexOf(kid)}`)
    const named = { ...fairplay, fairplayKeyUri: "skd://keys.example/1" }
    assert.strictEqual(fairplayKeyUriOf(named, kid), "skd://keys.example/1")
    assert.strictEqual(fairplayKeyUriOf(named, key), `skd://${hexOf(key)}`)
  })

  it("reads back its default kid, its ClearKey pairs and a key for any track, since one key covers the stream", () => {
    const protection = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })
    assert.deepStrictEqual(defaultKidOf(protection), kid)
    assert.deepStrictEqual(clearKeysOf(protection), { [hexOf(kid)]: hexOf(key) })
    assert.deepStrictEqual(keyForTrack(protection, 4)?.kid, kid)
  })

  it("has no key for an unnamed track once more than one track is keyed", () => {
    const protection = staticProtection({ scheme: "cbcs", kid, key, systems: [] })
    const two = { ...protection, keys: [protection.keys[0]!, { trackId: 2, kid, key }] }
    assert.isUndefined(keyForTrack(two, 5))
    assert.strictEqual(keyForTrack(two, 2)?.trackId, 2)
  })

  it("states a segment's AES-128 IV as its media sequence number, big-endian over 16 bytes", () => {
    assert.strictEqual(hexOf(sequenceIvOf(1)), "00000000000000000000000000000001")
    assert.strictEqual(hexOf(sequenceIvOf(0x1_0000_0001)), "00000000000000000000000100000001")
  })
})
