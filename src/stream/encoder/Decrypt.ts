import { type CipherGCMTypes, createDecipheriv } from "node:crypto"
import { BufferSource, type Source, CustomSource } from "mediabunny"

/**
 * How an input file is encrypted whole, as MediaConvert's decryption settings: `aes-ctr` (the `iv` the first counter
 * block), `aes-cbc` (PKCS#7 padded) or `aes-gcm` (a 12-byte `iv`, the 16-byte tag the file's last bytes), under a 16, 24
 * or 32-byte `key` the host has already unwrapped.
 */
export interface Decryption {
  readonly mode: "aes-ctr" | "aes-cbc" | "aes-gcm"
  readonly key: Uint8Array
  readonly iv: Uint8Array
}

/** The encrypted file, read as a `CustomSource` reads: its size, and the bytes from `start` up to `end`. */
export interface EncryptedFile {
  readonly size: number
  readonly read: (start: number, end: number) => Promise<Uint8Array>
}

const BLOCK = 16

const GCM_TAG = 16

const GCM_CIPHERS = new Map<number, CipherGCMTypes>([[16, "aes-128-gcm"], [24, "aes-192-gcm"], [32, "aes-256-gcm"]])

const cipherOf = (mode: "ctr" | "cbc" | "gcm", key: Uint8Array) => {
  if (![16, 24, 32].includes(key.length)) throw new Error(`an AES key is 16, 24 or 32 bytes, not ${key.length}`)
  return `aes-${key.length * 8}-${mode}`
}

/** The counter block `blocks` on from `iv`, a 128-bit big-endian count. */
const counterAt = (iv: Uint8Array, blocks: number) => {
  const counter = Uint8Array.from(iv)
  let carry = BigInt(blocks)
  for (let at = BLOCK - 1; at >= 0 && carry > 0n; at--) {
    const sum = BigInt(counter[at]!) + (carry & 0xffn)
    counter[at] = Number(sum & 0xffn)
    carry = (carry >> 8n) + (sum >> 8n)
  }
  return counter
}

const deciphered = (cipher: string, key: Uint8Array, iv: Uint8Array, bytes: Uint8Array, padded: boolean) => {
  const decipher = createDecipheriv(cipher, key, iv)
  decipher.setAutoPadding(padded)
  return new Uint8Array(Buffer.concat([decipher.update(bytes), decipher.final()]))
}

/** CTR, any range decrypted on its own from the counter of the block it starts in. */
const ctrSourceOf = (file: EncryptedFile, { iv, key }: Decryption) => {
  const cipher = cipherOf("ctr", key)
  return new CustomSource({
    getSize: () => file.size,
    read: async (start, end) => {
      const first = Math.floor(start / BLOCK) * BLOCK
      const plain = deciphered(cipher, key, counterAt(iv, first / BLOCK), await file.read(first, end), false)
      return plain.subarray(start - first)
    }
  })
}

/** CBC, a range decrypted from the ciphertext block before it, the size the file's less its last block's padding. */
const cbcSourceOf = async (file: EncryptedFile, { iv, key }: Decryption) => {
  const cipher = cipherOf("cbc", key)
  if (file.size === 0 || file.size % BLOCK !== 0) throw new Error(`AES-CBC ciphertext is whole ${BLOCK}-byte blocks, not ${file.size} bytes`)
  const ivAt = async (block: number) => (block === 0 ? iv : file.read((block - 1) * BLOCK, block * BLOCK))
  const lastBlock = file.size / BLOCK - 1
  const size = file.size - BLOCK + deciphered(cipher, key, await ivAt(lastBlock), await file.read(file.size - BLOCK, file.size), true).length
  return new CustomSource({
    getSize: () => size,
    read: async (start, end) => {
      const [first, last] = [Math.floor(start / BLOCK), Math.ceil(Math.min(end, size) / BLOCK)]
      const plain = deciphered(cipher, key, await ivAt(first), await file.read(first * BLOCK, last * BLOCK), false)
      return plain.subarray(start - first * BLOCK, end - first * BLOCK)
    }
  })
}

/** GCM, read and authenticated whole before anything of it is decoded, so a tampered input is refused rather than read. */
const gcmSourceOf = async (file: EncryptedFile, { iv, key }: Decryption) => {
  const sealed = await file.read(0, file.size)
  cipherOf("gcm", key)
  const decipher = createDecipheriv(GCM_CIPHERS.get(key.length)!, key, iv)
  decipher.setAuthTag(sealed.subarray(sealed.length - GCM_TAG))
  try {
    return new BufferSource(Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - GCM_TAG)), decipher.final()]))
  } catch {
    throw new Error("the AES-GCM input fails its authentication tag: the key, the IV or the file is not what it was sealed with")
  }
}

/**
 * An encrypted input as a `Source` any `encode` input takes, as MediaConvert decrypts an input: CTR and CBC read range by
 * range as the demuxer asks, GCM decrypted whole once its tag holds. Unwrapping the key (SPEKE, KMS) is the host's.
 *
 * @example
 * const source = await decryptedSourceOf({ size, read: (start, end) => bucket.range(name, start, end) }, { mode: "aes-ctr", key, iv })
 */
export const decryptedSourceOf = async (file: EncryptedFile, decryption: Decryption): Promise<Source> => {
  if (decryption.mode === "aes-ctr") return ctrSourceOf(file, decryption)
  if (decryption.mode === "aes-cbc") return cbcSourceOf(file, decryption)
  return gcmSourceOf(file, decryption)
}
