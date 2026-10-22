/**
 * How a content key is protected at rest, wherever a key provider persists one: KMS, an HSM or your own. Every
 * provider that stores a key passes it through here first, so the store never holds raw key bytes. A failure is a
 * rejection.
 */
export interface Wrapper {
  wrap(key: Uint8Array): Promise<Uint8Array>
  unwrap(wrapped: Uint8Array): Promise<Uint8Array>
}

/**
 * Stores keys exactly as they are: **for local development only**, since anything that can read the
 * store can decrypt the content. In production pass a wrapper backed by KMS, an HSM or your own.
 */
export const plainWrapper: Wrapper = { wrap: async (key) => key, unwrap: async (wrapped) => wrapped }
