import { createHash, createHmac } from "node:crypto"
import type { Hashing } from "./Hash.ts"

/** `node:crypto`, synchronous, for a host that chooses it over the default `webHashing`; nothing loads this unless imported. */
export const nodeHashing: Hashing = {
  bytes: (text) => Uint8Array.from(createHash("sha256").update(text).digest()),
  hex: (text) => createHash("sha256").update(text).digest("hex"),
  hmac: (secret, text) => Uint8Array.from(createHmac("sha256", secret).update(text).digest())
}
