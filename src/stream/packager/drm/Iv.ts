import type { Protection } from "./Domain.ts"
import { err, ok, type Result } from "beeframe/base/Result"
import { KeyError } from "./Errors.ts"

/** Tail bytes an AES-CTR IV leaves to its per-sample counter: 2^32 samples for an 8-byte IV, 2^64 for a 16-byte one. */
const counterBytesOf = (size: number): number => (size === 16 ? 8 : 4)

const counterBytes = (counter: bigint, size: number) => {
  const iv = new Uint8Array(size)
  let rest = counter & ((1n << BigInt(8 * size)) - 1n)
  for (let at = size - 1; at >= 0; at--) {
    iv[at] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return iv
}

const LANE_BITS = 5

/** Segment numbers a lane holds: 2^27 under an 8-byte IV (4 years of 1 s segments), 2^59 under a 16-byte one. */
const segmentsPerLane = (ivSize: number): bigint => 1n << BigInt(8 * ivSize - 8 * counterBytesOf(ivSize) - LANE_BITS)

/**
 * The lane a rendition counts in: its position among the stream's rendition ids sorted lexicographically, so the
 * order an index lists them in does not matter and any id (`v0`, `main`, `video_1080p`) gets one. Refused with
 * `KeyError` for more than 32 renditions or an id not among them. The lanes hold only while the set of renditions
 * is fixed: a live channel whose set changes mid-stream reassigns lanes, which can reuse a counter range for one
 * segment number, so keep the set fixed under cenc.
 */
export const laneOf = (ids: ReadonlyArray<string>, id: string): Result<number, KeyError> => {
  const lane = [...ids].sort().indexOf(id)
  return lane < 0 || ids.length > 1 << LANE_BITS
    ? err(new KeyError({ error: `Rendition ${id} has no cenc lane: ${ids.length} renditions, at most ${1 << LANE_BITS} under cenc.` }))
    : ok(lane)
}

/**
 * Each track's starting IV for segment `n`, as `encryptCmafSegment` takes it. cbcs has a constant IV
 * and gets an empty map. cenc counts its IV up once per sample, so segment `n` starts one counter span
 * above segment `n - 1`, measured from the stream's own IV: a key exchange that bound an explicit IV is
 * followed rather than overridden, and two segments overlap only past 2^32 samples in one of them.
 * Renditions share the stream's key, so each counts in its own `lane`, the counter's top `LANE_BITS` bits
 * above the span: lane then segment then sample, and two renditions never share a counter range.
 * Refused with `KeyError` when `n` or `lane` is past what the IV holds, rather than wrap into another's counters.
 */
export const ivStateFor = (
  protection: Protection,
  trackIds: ReadonlyArray<number>,
  n: number,
  lane: number
): Result<Map<number, Uint8Array>, KeyError> => {
  if (protection.scheme === "cbcs") return ok(new Map())
  const size = protection.iv.length
  const segments = segmentsPerLane(size)
  if (!Number.isInteger(n) || n < 0 || BigInt(n) >= segments || !Number.isInteger(lane) || lane < 0 || lane >= 1 << LANE_BITS) {
    return err(new KeyError({ error: `cenc counters hold lanes 0-${(1 << LANE_BITS) - 1} of ${segments} segments each, not segment ${n} of lane ${lane}.` }))
  }
  const counter = counterOf(protection.iv) + (BigInt(lane) * segments + BigInt(n)) * counterSpanOf(protection.iv)
  return ok(new Map(trackIds.map((trackId) => [trackId, counterBytes(counter, size)])))
}

const counterOf = (iv: Uint8Array): bigint => iv.reduce((total, byte) => (total << 8n) | BigInt(byte), 0n)

/** Samples a segment may hold before its IV would reach the next segment's. */
const counterSpanOf = (iv: Uint8Array): bigint => 1n << BigInt(8 * counterBytesOf(iv.length))
