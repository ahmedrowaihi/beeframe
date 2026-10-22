import { hexOf } from "beeframe/base/Bytes"
import { createCipheriv, randomBytes } from "node:crypto"
import { assert, describe, it } from "vitest"
import { CPIX } from "cpixts"
import { handleSpeke } from "cpixts/speke"
import { SYSTEM_ID, uuidOf } from "beeframe/packager/drm/Domain"
import { KeyError } from "beeframe/packager/drm/Errors"
import { type Hashing, webHashing } from "beeframe/packager/drm/Hash"
import { nodeHashing } from "beeframe/packager/drm/NodeHashing"
import { type CryptoPeriod, type KeyRule, KEYS_KEPT } from "beeframe/packager/drm/Keys"
import { cpixKeys, SPEKE_DEFAULT } from "./Cpix.ts"

const LA_URL = "https://licence.example/playready"

/** cpixts' own SPEKE handler as the key server, in process: a real CPIX exchange with no network. */
const keyServer = (respond: (request: string) => Promise<string>): typeof fetch => (url, init) =>
  new Request(url, init).text()
    .then(respond)
    .then((xml) => new Response(xml, { status: 200, headers: { "content-type": "application/xml" } }))

const speke = (request: string) => handleSpeke(request, { playreadyLaUrl: LA_URL, widevineProvider: "beeframe" })

/** A response whose key is wrapped under a document key (CPIX §9): IV-prefixed AES-256-CBC, with a MAC present. */
const wrapped = (documentKey: Uint8Array) => async (request: string) => {
  const response = CPIX.parse(await speke(request))
  const contentKey = response.contentKeys[0]!
  const key = Buffer.from(contentKey.cek!, "base64")
  const iv = randomBytes(16)
  const cipher = createCipheriv("aes-256-cbc", documentKey, iv)
  contentKey.cek = Buffer.concat([iv, cipher.update(key), cipher.final()]).toString("base64")
  contentKey.valueMac = Buffer.alloc(64).toString("base64")
  return response.toString()
}

const keysOf = (rule: KeyRule) => ({
  protectionOf: async (contentId: string, tracks: ReadonlyArray<number>) => rule(contentId, tracks, null),
  protectionOfPeriod: async (contentId: string, tracks: ReadonlyArray<number>, period: CryptoPeriod) => rule(contentId, tracks, period)
})

/** What a rule rejected with, which is always a `KeyError`; a resolve fails the test. */
const rejected = async (pending: Promise<unknown>) => {
  const error = await pending.then(() => assert.fail("expected the rule to reject"), (cause: unknown) => cause)
  assert.instanceOf(error, KeyError, "a KeyRule rejects with a KeyError")
  return error
}

const cpix = (fetchImpl: typeof fetch, documentKey?: Uint8Array, hashing: Hashing = nodeHashing) =>
  keysOf(cpixKeys({
    endpoint: "https://keys.example/cpix",
    scheme: "cbcs",
    systems: ["widevine", "playready"],
    speke: SPEKE_DEFAULT,
    keysKept: KEYS_KEPT,
    fetch: fetchImpl,
    documentKey,
    hashing
  }))

const protectionOf = (fetchImpl: typeof fetch, documentKey?: Uint8Array) =>
  cpix(fetchImpl, documentKey).protectionOf("stream-1", [1, 2])

/** A key server that binds the IV it hands a player, as CPIX lets it. */
const withExplicitIv = (hex: string) => async (request: string) => {
  const response = CPIX.parse(await speke(request))
  response.contentKeys[0]!.explicitIv = Buffer.from(hex, "hex").toString("base64")
  return response.toString()
}

const cencProtectionOf = (fetchImpl: typeof fetch) =>
  keysOf(cpixKeys({ endpoint: "https://keys.example/cpix", scheme: "cenc", systems: ["widevine"], speke: SPEKE_DEFAULT, keysKept: KEYS_KEPT, fetch: fetchImpl, hashing: nodeHashing }))
    .protectionOf("stream-1", [1])

describe("an explicit IV from the key server", () => {
  it("is taken as the stream's IV when it is the size the scheme states", async () => {
      const protection = await cencProtectionOf(keyServer(withExplicitIv("0909090909090909")))
      assert.deepStrictEqual(protection.iv, new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]))
  })

  it("is refused rather than silently reshaping the per-segment counter when it is not", async () => {
      for (const hex of ["09090909", "090909090909090909090909"]) {
        const failure = await rejected(cencProtectionOf(keyServer(withExplicitIv(hex))))
        assert.strictEqual(failure._tag, "KeyError", hex)
        assert.include(failure.error, "IV", hex)
      }
  })
})

describe("cpixKeys", () => {
  it("requests the stream's kid from a SPEKE key server and keys every track with its response", async () => {
      const requests: Array<string> = []
      const protection = await protectionOf(keyServer((request) => {
        requests.push(request)
        return speke(request)
      }))
      assert.deepStrictEqual(protection.keys.map(({ trackId }) => trackId), [1, 2])
      assert.strictEqual(protection.keys[0]!.key.length, 16)
      assert.deepStrictEqual(protection.keys[1]!.kid, protection.keys[0]!.kid)
      assert.strictEqual(protection.scheme, "cbcs")
      assert.include(requests[0]!, uuidOf(protection.keys[0]!.kid))
      assert.include(requests[0]!, SYSTEM_ID.widevine)
  })

  it("derives the kid through the adapter it was handed, and the two adapters agree on what that is", async () => {
      const protectionWith = (hash: Hashing) => cpix(keyServer(speke), undefined, hash).protectionOf("stream-1", [1, 2])
      const node = await protectionWith(nodeHashing)
      assert.strictEqual(hexOf((await protectionWith(webHashing)).keys[0]!.kid), hexOf(node.keys[0]!.kid))
      const fixed: Hashing = {
        bytes: () => new Uint8Array(32).fill(0x11),
        hex: () => "11".repeat(32),
        hmac: () => new Uint8Array(32)
      }
      assert.strictEqual(hexOf((await protectionWith(fixed)).keys[0]!.kid), "11".repeat(16), "hashing never reached the kid")
  })

  it("reads a key whose base64 the XML wrapped across lines, as a CPIX text node may be", async () => {
      let cek = ""
      const wrapping = async (request: string) => {
        const response = CPIX.parse(await speke(request))
        const contentKey = response.contentKeys[0]!
        cek = contentKey.cek!
        contentKey.cek = `\n  ${cek.match(/.{1,8}/g)!.join("\n  ")}\n`
        return response.toString()
      }
      const protection = await protectionOf(keyServer(wrapping))
      assert.strictEqual(protection.keys[0]!.key.length, 16)
      assert.strictEqual(hexOf(protection.keys[0]!.key), Buffer.from(cek, "base64").toString("hex"))
  })

  it("signals the server's own PSSH, with the licence URL it wrote into the PlayReady header", async () => {
      const protection = await protectionOf(keyServer(speke))
      const [widevine, playready] = protection.systems
      assert.deepStrictEqual(protection.systems.map(({ uuid }) => uuid), [SYSTEM_ID.widevine, SYSTEM_ID.playready])
      assert.strictEqual(new TextDecoder().decode(widevine!.pssh!.subarray(4, 8)), "pssh")
      assert.include(hexOf(widevine!.pssh!), hexOf(protection.keys[0]!.kid))
      assert.include(new TextDecoder("utf-16le").decode(playready!.pssh!), LA_URL)
  })

  it("asks for Irdeto by its system id and signals the PSSH the server answers for it", async () => {
    const irdetoPssh = new Uint8Array([0, 0, 0, 32, 112, 115, 115, 104, 0, 0, 0, 0, ...Array.from({ length: 16 }, () => 0), 0, 0, 0, 0])
    let asked = ""
    const answering = async (request: string) => {
      asked = request
      const irdeto = `systemId="${SYSTEM_ID.irdeto}"`
      return (await speke(request)).replace(`${irdeto}/>`, `${irdeto}><PSSH>${Buffer.from(irdetoPssh).toString("base64")}</PSSH></DRMSystem>`)
    }
    const protection = await keysOf(cpixKeys({ endpoint: "https://keys.example/cpix", scheme: "cenc", systems: ["widevine", "irdeto"], speke: SPEKE_DEFAULT, keysKept: KEYS_KEPT, fetch: keyServer(answering), hashing: nodeHashing }))
      .protectionOf("stream-1", [1])
    assert.include(asked, "80a6be7e-1448-4c37-9e70-d5aebe04c8d2")
    assert.deepStrictEqual(protection.systems.map(({ uuid }) => uuid), [SYSTEM_ID.widevine, "80a6be7e-1448-4c37-9e70-d5aebe04c8d2"])
    assert.deepStrictEqual(protection.systems[1]!.pssh, irdetoPssh)
  })

  it("derives one kid per stream, so the same stream requests the same key twice", async () => {
      const requests: Array<string> = []
      const server = keyServer((request) => {
        requests.push(request)
        return speke(request)
      })
      const first = await protectionOf(server)
      const second = await protectionOf(server)
      assert.deepStrictEqual(second.keys[0]!.kid, first.keys[0]!.kid)
      assert.strictEqual(requests[0], requests[1])
  })

  it("unwraps a document-key-wrapped key, and a wrong document key gives a KeyError", async () => {
      const documentKey = randomBytes(32)
      const server = keyServer(wrapped(documentKey))
      const protection = await protectionOf(server, Uint8Array.from(documentKey))
      assert.strictEqual(protection.keys[0]!.key.length, 16)

      const wrong = Uint8Array.from(randomBytes(32))
      const failure = await rejected(protectionOf(server, wrong))
      assert.strictEqual(failure._tag, "KeyError")
      assert.include(failure.error, "stream-1")
  })

  it("refuses a plain key when a document key is configured, rather than trusting it", async () => {
      const failure = await rejected(protectionOf(keyServer(speke), Uint8Array.from(randomBytes(32))))
      assert.strictEqual(failure._tag, "KeyError")
      assert.include(failure.error, "plain key")
  })

  it("fails with a KeyError when the response has no key for the kid it requested", async () => {
      const failure = await rejected(protectionOf(keyServer(() => Promise.resolve(new CPIX({ contentId: "stream-1" }).toString()))))
      assert.strictEqual(failure._tag, "KeyError")
      assert.include(failure.error, "no key for")
  })

  it("fails with a KeyError when the key server refuses", async () => {
      const failure = await rejected(protectionOf(() => Promise.resolve(new Response("no", { status: 503 }))))
      assert.strictEqual(failure._tag, "KeyError")
      assert.include(failure.error, "503")
  })

  it("asks the key server once per stream, whatever tracks each request names", async () => {
    const asked: Array<string> = []
    const server = keyServer((request) => {
      asked.push(request)
      return speke(request)
    })
    const keys = cpix(server)
      const first = await keys.protectionOf("stream-1", [1, 2])
      const again = await keys.protectionOf("stream-1", [3])
      await keys.protectionOf("stream-2", [1])
      assert.strictEqual(asked.length, 2)
      assert.deepStrictEqual(again.keys.map(({ trackId }) => trackId), [3])
      assert.deepStrictEqual(again.keys[0]!.key, first.keys[0]!.key)
      assert.deepStrictEqual(again.keys[0]!.kid, first.keys[0]!.kid)
  })

  it("asks again after a failed exchange, rather than keeping the failure", async () => {
    let calls = 0
    const server: typeof fetch = (url, init) => {
      calls += 1
      return calls === 1 ? Promise.resolve(new Response("no", { status: 503 })) : keyServer(speke)(url, init)
    }
    const keys = cpix(server)
      assert.strictEqual((await rejected(keys.protectionOf("stream-1", [1])))._tag, "KeyError")
      assert.strictEqual((await keys.protectionOf("stream-1", [1])).keys[0]!.key.length, 16)
      assert.strictEqual(calls, 2)
  })
})

describe("cpixKeys over crypto periods", () => {
  it("asks for each period as SPEKE v2 live rotation does: a ContentKeyPeriod by index, the kid's usage rule filtered to it", async () => {
    const requests: Array<string> = []
    const rule = cpix(keyServer((request) => {
      requests.push(request)
      return speke(request)
    }))
    const seven = await rule.protectionOfPeriod("live-1", [1], { index: 7, start: 2100, duration: 300 })
    const eight = await rule.protectionOfPeriod("live-1", [1], { index: 8, start: 2400, duration: 300 })
    await rule.protectionOfPeriod("live-1", [1], { index: 7, start: 2100, duration: 300 })
    assert.lengthOf(requests, 2, "a period's key is held once answered")
    assert.notDeepEqual(seven.keys[0]!.kid, eight.keys[0]!.kid)
    const periods = [...requests[0]!.matchAll(/<ContentKeyPeriod id="([^"]+)" index="(\d+)"\/>/g)]
    assert.deepStrictEqual(periods.map(([, , index]) => index), ["7"])
    const rules = [...requests[0]!.matchAll(/<ContentKeyUsageRule kid="([^"]+)"[^>]*>(.*?)<\/ContentKeyUsageRule>/g)]
    assert.lengthOf(rules, 1)
    assert.strictEqual(rules[0]![1], uuidOf(seven.keys[0]!.kid))
    assert.strictEqual(rules[0]![2], `<KeyPeriodFilter periodId="${periods[0]![1]}"/>`)
    assert.include(requests[1], `index="8"`)
  })

  it("asks for no period when the stream does not rotate", async () => {
    const requests: Array<string> = []
    await cpix(keyServer((request) => {
      requests.push(request)
      return speke(request)
    })).protectionOf("vod-1", [1])
    assert.notInclude(requests[0], "ContentKeyPeriod")
  })
})
