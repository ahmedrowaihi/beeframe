import { execFileSync } from "node:child_process"
import { createCipheriv, createHash, randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, assert, beforeAll, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input, type Source } from "mediabunny"
import { decryptedSourceOf, type EncryptedFile } from "./Decrypt.ts"
import { LOSSLESS, moving, writeVideo } from "./fixtures/Media.ts"

const fileOf = (bytes: Uint8Array): EncryptedFile => ({ size: bytes.length, read: async (start, end) => bytes.slice(start, end) })

const packetsOf = async (source: Source) => {
  using input = new Input({ source, formats: ALL_FORMATS })
  const sizes: Array<string> = []
  for await (const packet of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) sizes.push(createHash("sha1").update(packet.data).digest("hex"))
  return sizes
}

describe("decryptedSourceOf", { timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-decrypt-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const [key, iv] = [randomBytes(16), randomBytes(16)]
  let plain = new Uint8Array()
  let expected: ReadonlyArray<string> = []
  beforeAll(async () => {
    const file = await writeVideo(join(dir, "plain.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25, paint: moving(4) })
    plain = readFileSync(file)
    expected = await packetsOf(new BufferSource(plain))
  })

  for (const mode of ["ctr", "cbc"] as const) {
    it(`decodes an input openssl encrypted with AES-128-${mode.toUpperCase()}, every packet as the clear file's`, async () => {
      const sealed = execFileSync("openssl", ["enc", `-aes-128-${mode}`, "-K", key.toString("hex"), "-iv", iv.toString("hex"), "-in", join(dir, "plain.mp4")])
      assert.notDeepEqual(sealed.subarray(4, 8), plain.subarray(4, 8))
      const source = await decryptedSourceOf(fileOf(sealed), { mode: `aes-${mode}`, key, iv })
      assert.deepStrictEqual(await packetsOf(source), expected)
    })
  }

  it("decodes an AES-256-GCM input whose tag holds, and refuses one a byte of which was changed", async () => {
    const [gcmKey, nonce] = [randomBytes(32), randomBytes(12)]
    const cipher = createCipheriv("aes-256-gcm", gcmKey, nonce)
    const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
    assert.deepStrictEqual(await packetsOf(await decryptedSourceOf(fileOf(sealed), { mode: "aes-gcm", key: gcmKey, iv: nonce })), expected)
    sealed.writeUInt8(sealed[100]! ^ 1, 100)
    const refused = await decryptedSourceOf(fileOf(sealed), { mode: "aes-gcm", key: gcmKey, iv: nonce }).then(() => "decoded", String)
    assert.match(refused, /authentication tag/)
  })

  it("refuses a key of no AES size", async () => {
    const refused = await decryptedSourceOf(fileOf(new Uint8Array(32)), { mode: "aes-cbc", key: new Uint8Array(10), iv }).then(() => "decoded", String)
    assert.match(refused, /16, 24 or 32 bytes/)
  })
})
