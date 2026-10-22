import { isRecord, isText, parseJson } from "beeframe/base/Json"
import { base64Of, bytesOfBase64, bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { type Store, textIn } from "beeframe/store/Store"
import { type Gen, memo, NEVER, promised, tryWait } from "beeframe/gen/Gen"
import { type Licence, type Scheme, staticProtection, type System } from "./Domain.ts"
import { KeyError } from "./Errors.ts"
import { first16, hashed, type Hashing } from "./Hash.ts"
import { forTracks, type KeyRule } from "./Keys.ts"
import type { Wrapper } from "./KeyWrap.ts"
import { messageOf } from "beeframe/base/Result"

export interface MintedOptions {
  readonly scheme: Scheme
  readonly systems: ReadonlyArray<System>
  /** PlayReady's licence URL, written into its PSSH header. */
  readonly laUrl?: string | undefined
  /** Where a player requests a licence; carried on the Protection, never called here. */
  readonly licence?: Licence | undefined
  /** A deployment secret every instance shares: a stream's key and kid are derived from it, so a mint is the same everywhere. */
  readonly secret?: Uint8Array | undefined
  /** How many streams' keys are held after their first read, so later requests neither read the store nor unwrap: `KEYS_KEPT`. */
  readonly keysKept: number
  /** Where each stream's wrapped key is kept, shared by every instance that must serve the same key. */
  readonly store: Store
  /** What every key is wrapped in before it is kept: KMS, an HSM or your own, or `plainWrapper` for local development. */
  readonly wrapper: Wrapper
  /** How a key is derived from `secret`: `nodeHashing`, or `webHashing` where there is no `node:crypto`. */
  readonly hashing: Hashing
}

/** A stream's key and kid under a deployment secret: the same everywhere, so a concurrent mint is not a second key. */
function* derivedFrom(hashing: Hashing, secret: Uint8Array, contentId: string) {
  return {
    kid: first16(yield* hashed(hashing.hmac(secret, `${contentId}/kid`))),
    key: first16(yield* hashed(hashing.hmac(secret, `${contentId}/key`)))
  }
}

const recordOf = (text: string): { readonly kid: string; readonly wrapped: string } | undefined => {
  const parsed = parseJson(text)
  if (!parsed.ok || !isRecord(parsed.value)) return undefined
  const { kid, wrapped } = parsed.value
  return isText(kid) && isText(wrapped) ? { kid, wrapped } : undefined
}

/**
 * Keys the origin mints itself: a key and kid once per stream, and once per crypto period of a stream that rotates
 * (kept at `keys/<contentId>@<index>`), kept in `options.store` through `options.wrapper`. A mint
 * writes `absent`: the loser of a concurrent mint reads the winner's key rather than replacing it. A stored key is never
 * replaced, so what was read or minted is held for `keysKept` streams; a failure is not held.
 */
export const mintedKeys = (options: MintedOptions): KeyRule => {
  const { wrapper } = options
  const fromStore = <A>(call: () => Promise<A>) =>
    tryWait(call, (error) => new KeyError({ error: `The key store failed: ${messageOf(error)}` }))
  const wrapped = (call: () => Promise<Uint8Array>) =>
    tryWait(call, (error) => {
      if (error instanceof KeyError) return error
      return new KeyError({ error: `The key wrapper failed: ${messageOf(error)}` })
    })

  function* read(at: string): Gen<{ readonly kid: Uint8Array; readonly key: Uint8Array } | undefined, KeyError> {
    const text = textIn(yield* fromStore(() => options.store.read(at)))
    if (text === undefined) return undefined
    const record = recordOf(text)
    if (record === undefined) return yield* new KeyError({ error: `The key stored for ${at} does not decode as a kid and a wrapped key.` })
    const bytes = bytesOfBase64(record.wrapped)
    if (bytes === undefined) return yield* new KeyError({ error: `The key stored for ${at} is not base64.` })
    const kid = bytesOfHex(record.kid)
    if (kid === undefined) return yield* new KeyError({ error: `The kid stored for ${at} is not hex.` })
    return { kid, key: yield* wrapped(() => wrapper.unwrap(bytes)) }
  }

  function* mint(at: string, contentId: string) {
    const fresh = options.secret === undefined
      ? { kid: crypto.getRandomValues(new Uint8Array(16)), key: crypto.getRandomValues(new Uint8Array(16)) }
      : yield* derivedFrom(options.hashing, options.secret, contentId)
    const record = JSON.stringify({ kid: hexOf(fresh.kid), wrapped: base64Of(yield* wrapped(() => wrapper.wrap(fresh.key))) })
    yield* fromStore(() => options.store.write(at, record, "absent"))
    const stored = yield* read(at)
    if (stored === undefined) return yield* new KeyError({ error: `The key store holds none for ${at} right after a key was written there.` })
    return stored
  }

  const keys = memo<{ readonly kid: Uint8Array; readonly key: Uint8Array }, KeyError>({ capacity: options.keysKept })

  function* keyOf(contentId: string) {
    const at = `keys/${contentId}`
    const held = yield* read(at)
    return held === undefined ? yield* mint(at, contentId) : held
  }

  return async (contentId, tracks, period) => {
    const id = period === null ? contentId : `${contentId}@${period.index}`
    const minted = await promised(keys.get(id, () => keyOf(id)), NEVER)
    return forTracks(
      staticProtection({
        scheme: options.scheme,
        kid: minted.kid,
        key: minted.key,
        systems: options.systems,
        laUrl: options.laUrl,
        licence: options.licence
      }),
      tracks
    )
  }
}
