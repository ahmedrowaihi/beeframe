import { bytesOfBase64 } from "beeframe/base/Bytes"
import type { ContentKey, CPIX, CpixVersion } from "cpixts"
import { type CpixAuth, CpixClient, type CpixClientOptions } from "cpixts/client"
import { buildSpekeRequest } from "cpixts/speke"
import { type Gen, memo, NEVER, promised, tryWait } from "beeframe/gen/Gen"
import { ivBytesOf, type Protection, type Scheme, SYSTEM_ID, type System, systemsFor, uuidOf } from "beeframe/packager/drm/Domain"
import { KeyError } from "beeframe/packager/drm/Errors"
import { first16, hashed, type Hashing } from "beeframe/packager/drm/Hash"
import { type CryptoPeriod, forTracks, type KeyRule } from "beeframe/packager/drm/Keys"

/** The SPEKE version a deployment speaks unless its key server needs 1.0. */
export const SPEKE_DEFAULT = "2.0"

export interface CpixOptions {
  readonly endpoint: string
  readonly scheme: Scheme
  readonly systems: ReadonlyArray<System>
  /** SPEKE 1.0 requests in CPIX 2.0's shape, 2.0 in CPIX 2.3's, with a scheme per key. */
  readonly speke: "1.0" | "2.0"
  /** The CPIX version the request document is serialized as. */
  readonly version?: CpixVersion
  readonly auth?: CpixAuth
  readonly headers?: Record<string, string>
  /** The unwrapped AES-256 document key, for a server that returns the content key wrapped (CPIX §9). */
  readonly documentKey?: Uint8Array | undefined
  /** PlayReady's licence URL, for a server whose own PSSH carries none. */
  readonly laUrl?: string
  /** How many streams' protection is held, each from one exchange: `KEYS_KEPT`. */
  readonly keysKept: number
  /** How the key server is called: the deployment's own `fetch`, in the global signature the CPIX client calls, which signs and retries. */
  readonly fetch: typeof fetch
  /** How a stream's kid is derived from its content id: `nodeHashing`, or `webHashing` where there is no `node:crypto`. */
  readonly hashing: Hashing
}

/** XML `base64Binary` may wrap or space its text, which strict base64 does not take. */
function* decoded(base64: string, what: string, contentId: string): Gen<Uint8Array, KeyError> {
  const bytes = bytesOfBase64(base64.replace(/\s/g, ""))
  return bytes === undefined ? yield* new KeyError({ error: `The CPIX response for ${contentId} states ${what} that is not base64.` }) : bytes
}

const clientFor = (options: CpixOptions): CpixClient => {
  const client: CpixClientOptions = { endpoint: options.endpoint }
  if (options.auth !== undefined) client.auth = options.auth
  if (options.headers !== undefined) client.headers = options.headers
  if (options.version !== undefined) client.version = options.version
  return new CpixClient({ ...client, fetch: options.fetch })
}

/**
 * The SPEKE request for one stream: its kid, the systems to be signalled, and the scheme they protect. A crypto period
 * is SPEKE v2's live rotation: a `ContentKeyPeriodList` of that one `ContentKeyPeriod`, the kid's usage rule a
 * `KeyPeriodFilter` on it.
 */
const requestFor = (contentId: string, kid: Uint8Array, period: CryptoPeriod | null, options: CpixOptions): CPIX => {
  const request: Parameters<typeof buildSpekeRequest>[0] = {
    version: options.speke,
    contentId,
    keyIds: [uuidOf(kid)],
    drmSystems: options.systems.map((system) => ({ systemId: SYSTEM_ID[system] })),
    commonEncryptionScheme: options.scheme
  }
  if (period !== null) request.rotation = { periods: [{ index: period.index }] }
  return buildSpekeRequest(request)
}

function* keyOf(contentKey: ContentKey, documentKey: Uint8Array | undefined, contentId: string): Gen<Uint8Array, KeyError> {
  const cek = contentKey.cek
  if (cek === null) return yield* new KeyError({ error: `The CPIX response for ${contentId} carries no key.` })
  if (contentKey.valueMac === null) {
    if (documentKey === undefined) return yield* decoded(cek, "a key", contentId)
    return yield* new KeyError({ error: `The CPIX response for ${contentId} holds a plain key while a document key is configured.` })
  }
  if (documentKey === undefined) return yield* new KeyError({ error: `The key for ${contentId} is wrapped and no document key is configured.` })
  const key = yield* tryWait(() => contentKey.decrypt(documentKey), (error) => new KeyError({ error: `Unwrapping the key for ${contentId} failed: ${String(error)}` }))
  if (key.length === 16) return key
  return yield* new KeyError({ error: `Unwrapping the key for ${contentId} gave ${key.length} bytes, not a 16-byte content key.` })
}

/**
 * The protection a CPIX response states for one stream. A system the response carries no PSSH for is
 * built here from the key instead, so a server that returns keys but no signalling still works. An explicit IV the
 * scheme does not declare would move the per-segment counter, so it is refused rather than reshaped.
 */
function* protectionOf(
  response: CPIX,
  contentId: string,
  kid: Uint8Array,
  options: CpixOptions
) {
  const contentKey = response.keyFor(uuidOf(kid))
  if (contentKey === undefined) {
    return yield* new KeyError({ error: `The CPIX response for ${contentId} has no key for ${uuidOf(kid)}.` })
  }
  const key = yield* keyOf(contentKey, options.documentKey, contentId)
  const local = (system: System) =>
    systemsFor([system], { key, kid }, options.laUrl === undefined ? { scheme: options.scheme } : { scheme: options.scheme, laUrl: options.laUrl })[0]!
  const systems: Array<Protection["systems"][number]> = []
  for (const system of options.systems) {
    const pssh = response.psshFor(SYSTEM_ID[system])
    systems.push(pssh === undefined ? local(system) : { uuid: SYSTEM_ID[system], pssh: yield* decoded(pssh, `a ${system} PSSH`, contentId) })
  }
  const explicit = contentKey.explicitIv === null ? undefined : yield* decoded(contentKey.explicitIv, "an explicit IV", contentId)
  if (explicit !== undefined && explicit.length !== ivBytesOf(options.scheme)) {
    return yield* new KeyError({
      error: `The CPIX response for ${contentId} states a ${explicit.length}-byte explicit IV, and ${options.scheme} declares ${
        ivBytesOf(options.scheme)
      }.`
    })
  }
  const protection: Protection = {
    scheme: options.scheme,
    keys: [{ trackId: 0, kid, key }],
    iv: explicit ?? new Uint8Array(ivBytesOf(options.scheme)),
    systems
  }
  const fairplayKeyUri = options.systems.includes("fairplay") ? response.hlsKeyUriFor(SYSTEM_ID.fairplay) : undefined
  return fairplayKeyUri === undefined ? protection : { ...protection, fairplayKeyUri }
}

/**
 * Keys from a CPIX/SPEKE key server, as a `KeyRule`: its own PSSH and `explicitIV` are used where it
 * states them. One exchange per stream, and per crypto period of a stream that rotates: the kid is derived from the
 * content id and the period's index, so the key it names is that period's for good, and what the server answered is
 * held for `keysKept` streams and periods. A failed exchange is not held.
 *
 * Its own package, because it is the only thing in this project that needs a CPIX client. A deployment
 * that holds keys elsewhere installs `beeframe/packager/drm` and never acquires one.
 */
export const cpixKeys = (options: CpixOptions): KeyRule => {
  const client = clientFor(options)
  const exchanged = memo<Protection, KeyError>({ capacity: options.keysKept })
  function* exchange(contentId: string, period: CryptoPeriod | null) {
    const kid = first16(yield* hashed(options.hashing.bytes(period === null ? contentId : `${contentId}@${period.index}`)))
    const response = yield* tryWait(() => client.request(requestFor(contentId, kid, period, options)), (error) => new KeyError({ error: `The CPIX exchange for ${contentId} failed: ${String(error)}` }))
    return yield* protectionOf(response.cpix, contentId, kid, options)
  }
  return async (contentId, tracks, period) => {
    if (tracks.length === 0) throw new KeyError({ error: `No track to protect for ${contentId}.` })
    const held = period === null ? contentId : `${contentId}@${period.index}`
    return forTracks(await promised(exchanged.get(held, () => exchange(contentId, period)), NEVER), tracks)
  }
}
