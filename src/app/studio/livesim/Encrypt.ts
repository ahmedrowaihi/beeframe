import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { ivBytesOf, type Protection, systemsFor, type TrackKey } from "beeframe/packager/drm/Domain"
import type { BundleDrm } from "./Bundle.ts"
import type { SegmentIndex } from "beeframe/packager/Engine"

/** @internal */
export const RING = [
  { kid: bytesOfHex("101112131415161718191a1b1c1d1e1f")!, key: bytesOfHex("202122232425262728292a2b2c2d2e2f")! },
  { kid: bytesOfHex("202122232425262728292a2b2c2d2e2f")!, key: bytesOfHex("303132333435363738393a3b3c3d3e3f")! },
  { kid: bytesOfHex("303132333435363738393a3b3c3d3e3f")!, key: bytesOfHex("404142434445464748494a4b4c4d4e4f")! }
] as const

/** ClearKey `kid -> key` in lowercase hex, as shaka's `drm.clearKeys` takes it: the first key, or the whole ring. */
export const ringKeysOf = (drm: BundleDrm): Record<string, string> => {
  return Object.fromEntries(RING.slice(0, drm.keys === "single" ? 1 : RING.length).map(({ key, kid }) => [hexOf(kid), hexOf(key)]))
}

/**
 * What the ring means for a stream's tracks: one key for everything, a key per track id as the
 * renditions carry them, or the whole ring rotating over the stream's length. Periods are stated in
 * seconds, which drm converts into each track's timescale, and the last runs past the end so no sample
 * falls outside every period.
 */
export const protectionOf = (drm: BundleDrm, index: SegmentIndex): Protection => {
  const trackIds = [...new Set(index.renditions.flatMap(({ audio, trackId }) => (audio === undefined ? [trackId] : [trackId, audio.trackId])))]
  const seconds = Math.max(...index.renditions.map(({ segments }) => segments.at(-1)!.start + segments.at(-1)!.duration))
  const span = seconds / RING.length
  const periods = RING.map((pair, period) => ({ ...pair, start: period * span, duration: period === RING.length - 1 ? seconds : span }))
  const keyOf = (trackId: number, at: number): TrackKey => {
    if (drm.keys === "rotating") return { trackId, ...RING[0], keyPeriods: { by: "decode-time", periods } }
    return { trackId, ...RING[drm.keys === "per-track" ? at % RING.length : 0]! }
  }
  return {
    scheme: drm.scheme,
    keys: trackIds.map(keyOf),
    iv: new Uint8Array(ivBytesOf(drm.scheme)).fill(0x30),
    systems: systemsFor([drm.system], RING[0], { scheme: drm.scheme, laUrl: undefined })
  }
}
