import { err, map, ok, type Result } from "beeframe/base/Result"
import {
  cmafEncryptedLayout,
  encryptCmafInit,
  type EncryptCmafOptions,
  encryptCmafSegment,
  getInitSegmentTimescales,
  getSegmentDecodeTime,
  type IsobmffChunkInfo
} from "mediabunny"
import { keyForTrack, type KeyPeriod, keyPeriodAt, type KeyPeriods, type Protection, type SegmentKeyPeriod, type TrackKey } from "./Domain.ts"
import { KeyError } from "./Errors.ts"
import { ivStateFor } from "./Iv.ts"

const opening = (period: SegmentKeyPeriod, start: number, duration: number): KeyPeriod =>
  ({ kid: period.kid, key: period.key, start, duration, systems: period.systems })

const placed = (trackKey: TrackKey, periods: ReadonlyArray<KeyPeriod>): Result<TrackKey, KeyError> =>
  ok({ ...trackKey, keyPeriods: { by: "decode-time", periods } })

/**
 * A track's key periods stated by segment, restated in decode time for segment `n`, whose first `tfdt` is `at`
 * seconds: the one in force at `n` opens exactly at `at`. A segment's bytes depend only on the first period and the
 * one its fragments fall in, so its own `tfdt` places it whatever else a window holds. `n` undefined is the init,
 * which announces the first period; `rotates` names every segment's key in a `seig` group, the first period's too.
 *
 * @internal
 */
export const placedKey = (trackKey: TrackKey, n: number | undefined, at: number | null, rotates: boolean): Result<TrackKey, KeyError> => {
  if (trackKey.keyPeriods?.by !== "segment" || trackKey.keyPeriods.periods.length === 0) return ok(trackKey)
  const { periods } = trackKey.keyPeriods
  const first = periods[0]!
  const current = keyPeriodAt(trackKey, periods, n ?? first.segment)
  if (!current.ok) return current
  if (n === undefined || (current.value === first && (!rotates || !at))) return placed(trackKey, [opening(first, 0, Number.POSITIVE_INFINITY)])
  if (at === null) return err(new KeyError({ error: `Segment ${n} states no tfdt for its key period to open at.` }))
  return placed(trackKey, [opening(first, 0, at), opening(current.value, at, Number.POSITIVE_INFINITY)])
}

/** @internal */
export const placedFor = (protection: Protection, n: number | undefined, at: number | null): Result<Protection, KeyError> => {
  const keys: Array<TrackKey> = []
  for (const trackKey of protection.keys) {
    const own = placedKey(trackKey, n, at, protection.rotation !== undefined)
    if (!own.ok) return own
    keys.push(own.value)
  }
  return ok({ ...protection, keys })
}

/**
 * Each boundary is converted rather than each duration, so periods contiguous in seconds stay contiguous in ticks:
 * rounding two durations apart can leave a tick between them, which the encryptor refuses as a gap.
 */
const spansIn = (periods: ReadonlyArray<KeyPeriod>, timescale: number) =>
  periods.map((period) => ({ period, open: Math.round(period.start * timescale), close: Math.round((period.start + period.duration) * timescale) }))

const timedOf = (keyPeriods: KeyPeriods, trackId: number): Result<ReadonlyArray<KeyPeriod>, KeyError> =>
  keyPeriods.by === "decode-time"
    ? ok(keyPeriods.periods)
    : err(new KeyError({ error: `Track ${trackId} states its key periods by segment: restate them in decode time before encrypting.` }))

/**
 * The key a whole segment opening at `ticks` of decode time is encrypted under, refused as the CMAF encryptor refuses
 * one: periods that leave a gap or overlap, or none covering the segment.
 *
 * @internal
 */
export const keyAtTicks = (trackKey: TrackKey, timescale: number, ticks: number): Result<Pick<TrackKey, "kid" | "key">, KeyError> => {
  if (trackKey.keyPeriods === undefined || trackKey.keyPeriods.periods.length === 0) return ok(trackKey)
  const timed = timedOf(trackKey.keyPeriods, trackKey.trackId)
  if (!timed.ok) return timed
  const spans = spansIn(timed.value, timescale)
  if (spans.some(({ open }, at) => at > 0 && open !== spans[at - 1]!.close)) {
    return err(new KeyError({ error: `Key periods of track ${trackKey.trackId} are not all in decode time, each opening where the one before closes.` }))
  }
  const current = periodAtTicks(trackKey.keyPeriods, timescale, ticks)
  return current === undefined ? err(new KeyError({ error: `No key period of track ${trackKey.trackId} is in force at ${ticks / timescale}s.` })) : ok(current)
}

const periodAtTicks = (keyPeriods: KeyPeriods | undefined, timescale: number, ticks: number | null) =>
  keyPeriods?.by !== "decode-time" || ticks === null
    ? undefined
    : spansIn(keyPeriods.periods, timescale).find(({ close, open }) => open <= ticks && ticks < close)?.period

const keyFor = (protection: Protection, trackId: number | undefined): Result<TrackKey, KeyError> => {
  const key = trackId === undefined ? protection.keys[0] : keyForTrack(protection, trackId)
  return key === undefined ? err(new KeyError({ error: `No key for track ${trackId} of the protection it is served under.` })) : ok(key)
}

/** Every track the init declares, with the key it is encrypted under: its own, or the first when it has none. */
interface Tracks {
  readonly primary: TrackKey
  readonly timescale: number
  readonly tracks: ReadonlyArray<{ readonly trackId: number; readonly timescale: number; readonly key: TrackKey }>
}

const tracksOf = (init: Uint8Array, protection: Protection): Result<Tracks, KeyError> => {
  const timescales = getInitSegmentTimescales(init)
  return map(keyFor(protection, [...timescales.keys()][0]), (primary) => ({
    primary,
    timescale: [...timescales.values()][0] ?? 1,
    tracks: [...timescales].map(([trackId, timescale]) => ({ trackId, timescale, key: keyForTrack(protection, trackId) ?? primary }))
  }))
}

/** A track states its key material once: as key periods if it rotates, as a `trackKeys` entry if it does not. */
const optionsFor = ({ primary, tracks }: Tracks, protection: Protection): Result<EncryptCmafOptions, KeyError> => {
  const periods: Array<[number, Array<{ key: Uint8Array; kid: Uint8Array; start: number; duration: number }>]> = []
  for (const { key, timescale, trackId } of tracks) {
    if (key.keyPeriods === undefined) continue
    const timed = timedOf(key.keyPeriods, trackId)
    if (!timed.ok) return timed
    periods.push([trackId, spansIn(timed.value, timescale).map(({ close, open, period }) => ({ key: period.key, kid: period.kid, start: open, duration: close - open }))])
  }
  const options: EncryptCmafOptions = {
    key: primary.key,
    kid: primary.kid,
    iv: protection.iv,
    scheme: protection.scheme,
    trackKeys: new Map(tracks.flatMap(({ key, trackId }) => key.keyPeriods === undefined ? [[trackId, { key: key.key, kid: key.kid }] as const] : []))
  }
  return ok<EncryptCmafOptions>(periods.length === 0 ? options : { ...options, keyPeriods: new Map(periods) })
}

/**
 * DASH-IF IOP v5 Part 6 key rotation: a rotating segment carries the `pssh` of the period its first `tfdt` falls in,
 * in its `moof`, so a player meets each new key in band.
 */
const inBandPsshOf = ({ primary, timescale }: Tracks, bytes: Uint8Array, protection: Protection) => {
  if (protection.rotation === undefined) return {}
  const current = periodAtTicks(primary.keyPeriods, timescale, getSegmentDecodeTime(bytes))
  return { pssh: (current?.systems ?? protection.systems).flatMap((system) => system.pssh ?? []), inBandPssh: true }
}

const segmentOptionsFor = (init: Uint8Array, bytes: Uint8Array, protection: Protection, n: number, lane: number): Result<EncryptCmafOptions & { ivState: Map<number, Uint8Array> }, KeyError> => {
  const found = tracksOf(init, protection)
  if (!found.ok) return found
  const options = optionsFor(found.value, protection)
  if (!options.ok) return options
  return map(ivStateFor(protection, found.value.tracks.map(({ trackId }) => trackId), n, lane), (ivState) => ({ ...options.value, ...inBandPsshOf(found.value, bytes, protection), ivState }))
}

/** An init's bytes transformed for `protection`: its scheme, each track's key, and the `pssh` of every system it signals. */
export const encryptInit = (bytes: Uint8Array, protection: Protection): Result<Uint8Array, KeyError> => {
  const found = tracksOf(bytes, protection)
  if (!found.ok) return found
  return map(optionsFor(found.value, protection), (options) => encryptCmafInit(bytes, { ...options, pssh: protection.systems.flatMap((system) => system.pssh ?? []) }))
}

/**
 * Segment `n` of a CMAF stream under `protection`, read against its `init`: cenc seeds every track the
 * init declares with segment `n`'s own counter window, so a segment encrypted on its own never reuses
 * another's keystream, while cbcs leaves them to the constant IV `tenc` announces.
 */
export const encryptSegment = (init: Uint8Array, bytes: Uint8Array, protection: Protection, n: number, lane: number): Result<Uint8Array, KeyError> =>
  map(segmentOptionsFor(init, bytes, protection, n, lane), (options) => encryptCmafSegment(init, bytes, options))

/** Where each chunk of `encryptSegment`'s output starts and ends, measured without running the cipher. */
export const encryptedLayout = (init: Uint8Array, bytes: Uint8Array, protection: Protection, n: number, lane: number): Result<Array<IsobmffChunkInfo>, KeyError> =>
  map(segmentOptionsFor(init, bytes, protection, n, lane), (options) => cmafEncryptedLayout(init, bytes, options))

/**
 * RFC 8216bis 5.2: a whole MPEG-TS segment under AES-128-CBC with PKCS7 padding, through `crypto.subtle`, which every
 * runtime the origin serves on has.
 *
 * @internal
 */
export const aes128Of = async (bytes: Uint8Array, key: Uint8Array, iv: Uint8Array): Promise<Uint8Array> => {
  const imported = await crypto.subtle.importKey("raw", new Uint8Array(key), "AES-CBC", false, ["encrypt"])
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: new Uint8Array(iv) }, imported, new Uint8Array(bytes)))
}

const AES_BLOCK = 16

/**
 * The whole blocks of `aes128Of` over a segment still being written, which `bytes` begins: CBC chains forward, so they
 * stay the first bytes of the segment `aes128Of` seals once it is whole.
 *
 * @internal
 */
export const aes128PrefixOf = async (bytes: Uint8Array, key: Uint8Array, iv: Uint8Array): Promise<Uint8Array> => {
  const whole = bytes.length - (bytes.length % AES_BLOCK)
  return (await aes128Of(bytes.subarray(0, whole), key, iv)).subarray(0, whole)
}
