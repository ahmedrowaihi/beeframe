import { cmafEncryptedLayout, encryptCmafInit, type EncryptCmafOptions, encryptCmafSegment, getInitSegmentTimescales, type IsobmffChunkInfo } from "mediabunny"
import { keyForTrack, type KeyPeriod, type Protection, type SegmentKeyPeriod, type TrackKey } from "./Domain.ts"
import { KeyError } from "./Errors.ts"
import { ivStateFor } from "./Iv.ts"

/**
 * A key's periods in one track's own timescale, which is what `tfdt` counts. Each boundary is converted
 * rather than each duration, so periods contiguous in seconds stay contiguous in ticks: rounding two
 * durations apart can leave a tick between them, which the encryptor refuses as a gap.
 */
const periodsIn = (stated: ReadonlyArray<KeyPeriod | SegmentKeyPeriod>, trackId: number, timescale: number) => {
  if (!stated.every((period): period is KeyPeriod => "start" in period)) {
    throw new KeyError({ error: `Track ${trackId} states its key periods by segment: restate them in decode time before encrypting.` })
  }
  return stated.map((period) => {
    const start = Math.round(period.start * timescale)
    return { key: period.key, kid: period.kid, start, duration: Math.round((period.start + period.duration) * timescale) - start }
  })
}

const keyFor = (protection: Protection, trackId: number | undefined): TrackKey => {
  const key = trackId === undefined ? protection.keys[0] : keyForTrack(protection, trackId)
  if (key === undefined) throw new KeyError({ error: `No key for track ${trackId} of the protection it is served under.` })
  return key
}

/** Every track the init declares, with the key it is encrypted under: its own, or the first when it has none. */
const tracksOf = (init: Uint8Array, protection: Protection) => {
  const timescales = getInitSegmentTimescales(init)
  const primary = keyFor(protection, [...timescales.keys()][0])
  return {
    primary,
    tracks: [...timescales].map(([trackId, timescale]) => ({ trackId, timescale, key: keyForTrack(protection, trackId) ?? primary }))
  }
}

/** A track states its key material once: as key periods if it rotates, as a `trackKeys` entry if it does not. */
const optionsFor = (init: Uint8Array, protection: Protection): EncryptCmafOptions => {
  const { primary, tracks } = tracksOf(init, protection)
  const options: EncryptCmafOptions = {
    key: primary.key,
    kid: primary.kid,
    iv: protection.iv,
    scheme: protection.scheme,
    trackKeys: new Map(
      tracks.flatMap(({ key, trackId }) => key.periods === undefined ? [[trackId, { key: key.key, kid: key.kid }] as const] : [])
    )
  }
  const periods = tracks.flatMap(({ key, timescale, trackId }) =>
    key.periods === undefined ? [] : [[trackId, periodsIn(key.periods, trackId, timescale)] as const]
  )
  return periods.length === 0 ? options : { ...options, keyPeriods: new Map(periods) }
}

/**
 * DASH-IF IOP v5 Part 6 key rotation: a rotating segment carries the `pssh` of the period it is encrypted in, in its
 * `moof`, so a player meets each new key in band.
 */
const inBandPsshOf = (init: Uint8Array, protection: Protection) => {
  if (protection.rotation === undefined) return {}
  const periods: ReadonlyArray<KeyPeriod | SegmentKeyPeriod> | undefined = tracksOf(init, protection).primary.periods
  return { pssh: (periods?.at(-1)?.systems ?? protection.systems).flatMap((system) => system.pssh ?? []), inBandPssh: true }
}

const segmentOptionsFor = (init: Uint8Array, protection: Protection, n: number, lane: number) => ({
  ...optionsFor(init, protection),
  ...inBandPsshOf(init, protection),
  ivState: ivStateFor(protection, [...getInitSegmentTimescales(init).keys()], n, lane)
})

/** An init's bytes transformed for `protection`: its scheme, each track's key, and the `pssh` of every system it signals. */
export const encryptInit = (bytes: Uint8Array, protection: Protection): Uint8Array =>
  encryptCmafInit(bytes, { ...optionsFor(bytes, protection), pssh: protection.systems.flatMap((system) => system.pssh ?? []) })

/**
 * Segment `n` of a CMAF stream under `protection`, read against its `init`: cenc seeds every track the
 * init declares with segment `n`'s own counter window, so a segment encrypted on its own never reuses
 * another's keystream, while cbcs leaves them to the constant IV `tenc` announces.
 */
export const encryptSegment = (
  init: Uint8Array,
  bytes: Uint8Array,
  protection: Protection,
  n: number,
  lane: number
): Uint8Array => encryptCmafSegment(init, bytes, segmentOptionsFor(init, protection, n, lane))

/** Where each chunk of `encryptSegment`'s output starts and ends, measured without running the cipher. */
export const encryptedLayout = (
  init: Uint8Array,
  bytes: Uint8Array,
  protection: Protection,
  n: number,
  lane: number
): Array<IsobmffChunkInfo> => cmafEncryptedLayout(init, bytes, segmentOptionsFor(init, protection, n, lane))
