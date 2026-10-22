import { keyForTrack, type Licence, type Protection, type Scheme, staticProtection, type System } from "./Domain.ts"
import { KeyError } from "./Errors.ts"
import { EPSILON } from "beeframe/base/Numbers"

/**
 * How a deployment states a stream's protection: the scheme, a key per track, the IV and the
 * systems to signal. A key provider is whatever implements it — a vault, a row in your own catalogue, a
 * licence service; the helpers below are the cases that need no code of yours, `Minted` (beside this file) mints
 * and remembers one, and `beeframe/packager/cpix` requests one from a key server. A stream states it as
 * `protection: (tracks, period) => rule(contentId, tracks, period)`. A failure is a rejection, which the origin serves as a `KeyError`.
 *
 * `tracks` are the track ids of the media being protected, and every one of them must get a key. `period` is the
 * crypto period asked for when the stream rotates its key (`Stream.keyRotationSeconds`), and `null` when it does
 * not: a rule that rotates answers each period with its own key, the same one every time it is asked.
 *
 * ```ts
 * const rule: KeyRule = async (contentId, tracks, period) =>
 *   forTracks(staticProtection({ ...(await myVault.keyFor(contentId, period?.index)) }), tracks)
 * ```
 */
export type KeyRule = (contentId: string, tracks: ReadonlyArray<number>, period: CryptoPeriod | null) => Protection | Promise<Protection>

/** The `index`-th crypto period of a rotating stream: `[start, start + duration)` seconds of its presentation, as SPEKE v2 numbers a `ContentKeyPeriod`. */
export interface CryptoPeriod {
  readonly index: number
  readonly start: number
  readonly duration: number
}

/** MediaPackage's default and minimum `KeyRotationIntervalSeconds`. */
export const KEY_ROTATION_SECONDS = 300

/** The crypto period of `seconds` that a segment opening at `start` falls in. */
export const cryptoPeriodOf = (start: number, seconds: number): CryptoPeriod => {
  const index = Math.max(0, Math.floor(start / seconds + EPSILON))
  return { index, start: index * seconds, duration: seconds }
}

/** What a key is asked and held by: the content id, and the crypto period's index under rotation. */
export const periodIdOf = (contentId: string, period: CryptoPeriod | null): string =>
  period === null ? contentId : `${contentId}@${period.index}`

export interface LicenceOptions {
  readonly scheme: Scheme
  readonly kid: Uint8Array
  readonly key: Uint8Array
  readonly systems: ReadonlyArray<System>
  readonly licence: Licence
}

/**
 * How many streams' keys a shipped provider holds, which is how many streams an origin holds: a key
 * outlives every request for its stream, so asking again is only a round trip.
 */
export const KEYS_KEPT = 256

/** The same protection re-keyed for the requested tracks, which is what every provider ends with. */
export const forTracks = (protection: Protection, tracks: ReadonlyArray<number>): Protection => ({
  ...protection,
  keys: tracks.map((trackId) => ({ ...protection.keys[0]!, trackId }))
})

/** Refuses by name, for a deployment that serves only clear content: a stream stating `protection` is refused, never served clear. */
export const noKeys: KeyRule = (contentId) =>
  Promise.reject(new KeyError({ error: `${contentId} requests protection from an origin given no key provider.` }))

/** One protection for every stream and every crypto period, for development and for a key an operator already holds. */
export const staticKeys = (protection: Protection): KeyRule => (contentId, tracks) => {
  const keys = tracks.map((trackId) => keyForTrack(protection, trackId))
  const missing = tracks.filter((_, index) => keys[index] === undefined)
  if (missing.length > 0) return Promise.reject(new KeyError({ error: `No key for track ${missing.join(", ")} of ${contentId}.` }))
  return { ...protection, keys: keys.map((key, index) => ({ ...key!, trackId: tracks[index]! })) }
}

/** A key the operator already holds, for a licence server that knows it. */
export const licenceKeys = (options: LicenceOptions): KeyRule =>
  staticKeys(staticProtection({
    scheme: options.scheme,
    kid: options.kid,
    key: options.key,
    systems: options.systems,
    laUrl: options.licence.url,
    licence: options.licence
  }))
