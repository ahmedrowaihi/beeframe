import { hexOf } from "beeframe/base/Bytes"
import { createHash, createHmac } from "node:crypto"
import { type Gen, wait } from "beeframe/gen/Gen"

const UTF8 = new TextEncoder()

/** SHA-256 and HMAC-SHA256 as the runtime supplies them: a plain value where it hashes synchronously, else a promise. */
export interface Hashing {
  readonly bytes: (text: string) => Uint8Array | Promise<Uint8Array>
  readonly hex: (text: string) => string | Promise<string>
  readonly hmac: (secret: Uint8Array, text: string) => Uint8Array | Promise<Uint8Array>
}

/** The default: `node:crypto`, synchronous, and what every deployment today runs on. */
export const nodeHashing: Hashing = {
  bytes: (text) => Uint8Array.from(createHash("sha256").update(text).digest()),
  hex: (text) => createHash("sha256").update(text).digest("hex"),
  hmac: (secret, text) => Uint8Array.from(createHmac("sha256", secret).update(text).digest())
}

const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", UTF8.encode(text)))

/**
 * `crypto.subtle`, for a runtime without `node:crypto`: a web worker, Deno, Bun. Every call is a promise,
 * and a zero-length HMAC key is a `DataError` here while `node:crypto` accepts one.
 */
export const webHashing: Hashing = {
  bytes: digest,
  hex: async (text) => hexOf(await digest(text)),
  hmac: async (secret, text) => {
    const imported = await crypto.subtle.importKey("raw", new Uint8Array(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    return new Uint8Array(await crypto.subtle.sign("HMAC", imported, UTF8.encode(text)))
  }
}

/**
 * A `Hashing` result as a step: a plain value is used as it is, and only a promise is awaited.
 *
 * @internal
 */
export function* hashed<A>(value: A | Promise<A>): Gen<A> {
  return value instanceof Promise ? yield* wait(value) : value
}

/** The first sixteen bytes of a digest, which is what a kid and a derived key each take. */
export const first16 = (bytes: Uint8Array): Uint8Array => Uint8Array.from(bytes.subarray(0, 16))
