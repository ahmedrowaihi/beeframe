import { fairplayKeyUriOf, keyForTrack, keyPeriodAt, type Protection, protectionFor, sampleAesIvOf, type SegmentKeyPeriod, signalsFairPlay, type TrackKey, tsMethodOf } from "beeframe/packager/drm/Domain"
import { type CryptoPeriod, cryptoPeriodOf } from "beeframe/packager/drm/Keys"
import type { Gen } from "beeframe/gen/Gen"
import { leadOf } from "../Breaks.ts"
import { renditionOf, type SegmentIndex, type Sealing, tsKeysOf, writingSegmentOf } from "../Engine.ts"
import { KeyError } from "beeframe/packager/drm/Errors"
import { hostCall, ProtectedTs } from "../Errors.ts"
import { aes128KeyOf, cmafSessionKeysOf, distinctKeys, fairplayKeyOf, type HlsKey, type KeyedTs, sampleAesKeyOf } from "../Manifest.ts"
import type { Stream } from "../Stream.ts"

/**
 * The crypto periods `index`'s segments open in, each at the first segment of the lead rendition opening in it, and
 * the first at the earliest segment any rendition lists. The segment after the lead's last is the one a live channel
 * is still writing, so its parts are encrypted under the key it is listed under once whole.
 */
const periodsIn = (index: SegmentIndex, seconds: number) => {
  const lead = leadOf(index)
  const writing = lead === undefined ? undefined : writingSegmentOf(lead)
  const opening = lead === undefined || writing === undefined ? [] : [...lead.segments, writing]
  const earliest = Math.min(...index.renditions.flatMap((rendition) => rendition.segments.map(({ n }) => n)))
  const periods: Array<{ readonly segment: number; readonly period: CryptoPeriod }> = []
  for (const { n, start } of opening) {
    const period = cryptoPeriodOf(start, seconds)
    if (periods.at(-1)?.period.index !== period.index) periods.push({ segment: periods.length === 0 ? Math.min(n, earliest) : n, period })
  }
  return periods.length === 0 ? [{ segment: 0, period: cryptoPeriodOf(0, seconds) }] : periods
}

function* rotated(name: string, answered: ReadonlyArray<{ readonly segment: number; readonly start: number; readonly protection: Protection }>, seconds: number): Gen<Protection, KeyError> {
  const head = answered[0]!.protection
  const keys: Array<TrackKey> = []
  for (const { key, kid, trackId } of head.keys) {
    const periods: Array<SegmentKeyPeriod> = []
    for (const { protection, segment, start } of answered) {
      const own = keyForTrack(protection, trackId)
      if (own === undefined) return yield* new KeyError({ error: `${name}: the key of the crypto period opening at segment ${segment} states none for track ${trackId}.` })
      periods.push({ kid: own.kid, key: own.key, segment, systems: protection.systems, opensAt: start })
    }
    keys.push({ trackId, kid, key, keyPeriods: { by: "segment", periods } })
  }
  const audio = head.audio === undefined ? undefined : yield* rotated(name, answered.map(({ protection, segment, start }) => ({ segment, start, protection: protection.audio ?? protection })), seconds)
  return { ...head, keys, rotation: seconds, audio }
}

/** Refuses a protection whose key periods stated by segment leave a listed segment under none, so no manifest announces a key its segment is not encrypted under. */
function* coveredBy(protection: Protection, index: SegmentIndex): Gen<Protection, KeyError> {
  for (const { kind, segments: [first], trackId } of index.renditions) {
    const trackKey = keyForTrack(protectionFor(protection, kind), trackId)
    if (first === undefined || trackKey?.keyPeriods?.by !== "segment" || trackKey.keyPeriods.periods.length === 0) continue
    const placed = keyPeriodAt(trackKey, trackKey.keyPeriods.periods, first.n)
    if (!placed.ok) return yield* placed.error
  }
  return protection
}

/**
 * Refuses a protection HLS cannot signal: RFC 8216bis 4.4.4.4 names `cenc` SAMPLE-AES-CTR and `cbcs` SAMPLE-AES and
 * no method for `cbc1` or `cens`, and FairPlay decrypts `cbcs` only. A host's rule states its scheme at runtime, so
 * one outside `Scheme` is refused too.
 */
function* signallable(name: string, protection: Protection): Gen<void, KeyError> {
  const scheme: string = protection.scheme
  if (scheme !== "cenc" && scheme !== "cbcs") return yield* new KeyError({ error: `${name}: HLS states no method for the ${scheme} scheme, only for cenc and cbcs.` })
  if (scheme === "cenc" && signalsFairPlay(protection)) return yield* new KeyError({ error: `${name}: FairPlay decrypts cbcs only, and its protection signals it under cenc.` })
}

/** @internal */
export function* protectionOf(stream: Stream, index: SegmentIndex) {
  const own = yield* answeredOf(stream, index)
  return own === undefined ? undefined : yield* coveredBy(own, index)
}

function* answeredOf(stream: Stream, index: SegmentIndex) {
  const { keyRotationSeconds, protection } = stream
  if (protection === undefined) return undefined
  const tracks = [...new Set(index.renditions.map(({ trackId }) => trackId))]
  const ask = (period: CryptoPeriod | null) => hostCall(() => protection(tracks, period), (message) => new KeyError({ error: `${index.stream}: ${message}` }))
  if (keyRotationSeconds !== undefined && !(keyRotationSeconds > 0)) {
    return yield* new KeyError({ error: `${index.stream}: keyRotationSeconds is ${keyRotationSeconds}, and a crypto period lasts some time.` })
  }
  const answered: Array<{ readonly segment: number; readonly start: number; readonly protection: Protection }> = []
  for (const { period, segment } of keyRotationSeconds === undefined ? [{ period: null, segment: 0 }] : periodsIn(index, keyRotationSeconds)) {
    const keyed = yield* ask(period)
    if (keyed.keys.length === 0) return yield* new KeyError({ error: `${index.stream}: its protection states no key.` })
    yield* signallable(index.stream, keyed)
    if (keyed.audio !== undefined) yield* signallable(`${index.stream}'s audio`, keyed.audio)
    answered.push({ segment, start: period?.start ?? 0, protection: keyed })
  }
  return keyRotationSeconds === undefined ? answered[0]!.protection : yield* rotated(index.stream, answered, keyRotationSeconds)
}

/**
 * The protection one rendition's bytes and media playlist are under: its kind's, which a separate audio key changes.
 *
 * @internal
 */
export const sealedFor = (protection: Sealing | undefined, index: SegmentIndex, rendition: string): Sealing | undefined => {
  const kind = index.renditions.find(({ id }) => id === rendition)?.kind
  if (protection === undefined || kind === undefined) return protection
  const sealed = protectionFor(protection, kind)
  return protection.clearLeadSegments === undefined ? sealed : { ...sealed, clearLeadSegments: protection.clearLeadSegments }
}

/**
 * A finished stream's protection with its `clearLeadSegments`; a live one's segments are all encrypted.
 *
 * @internal
 */
export const leadingClear = (protection: Protection | undefined, stream: Stream): Sealing | undefined =>
  protection === undefined || stream.clearLeadSegments === undefined ? protection : { ...protection, clearLeadSegments: stream.clearLeadSegments }

/**
 * The `EXT-X-KEY` of each key a protected stream is encrypted under over MPEG-TS, or why it is
 * refused. FairPlay names a key by its `skd:` URI, AES-128 and any other SAMPLE-AES by the stream's `keyUri`.
 */
function* tsKeyOf(keyUri: Stream["keyUri"], name: string, protection: Protection) {
  if (signalsFairPlay(protection)) {
    const iv = yield* sampleAesIvOf(protection)
    return (kid: Uint8Array) => fairplayKeyOf(fairplayKeyUriOf(protection, kid), iv)
  }
  const method = tsMethodOf(protection)
  if (keyUri === undefined) {
    return yield* new ProtectedTs({ error: `${name} is protected, and states no keyUri saying where a player fetches its ${method} key.` })
  }
  if (method === "SAMPLE-AES") {
    const iv = yield* sampleAesIvOf(protection)
    return (kid: Uint8Array) => sampleAesKeyOf(keyUri(kid), iv)
  }
  return (kid: Uint8Array) => aes128KeyOf(keyUri(kid))
}

/**
 * Why `stream`'s MPEG-TS cannot be served under `protection`, failing as a document or segment of it would.
 *
 * @internal
 */
export function* tsKeyCheckOf(stream: Stream, name: string, container: "cmaf" | "ts", protection: Protection | undefined) {
  if (container === "ts" && protection !== undefined) yield* tsKeyOf(stream.keyUri, name, protection)
}

/**
 * What a media playlist lists `rendition`'s segments as: CMAF, clear MPEG-TS, or protected MPEG-TS with the key each
 * segment is encrypted under, and the key of `writing`, the segment a live channel is still writing, whose parts the
 * playlist lists after the last segment.
 *
 * @internal
 */
export function* keyedTsOf(
  stream: Stream,
  name: string,
  whole: SegmentIndex,
  index: SegmentIndex,
  rendition: string,
  container: "cmaf" | "ts",
  protection: Protection | undefined,
  writing: number | undefined
) {
  if (container === "cmaf" || protection === undefined) return container
  const keyOf = yield* tsKeyOf(stream.keyUri, name, protection)
  const keyAt = yield* tsKeysOf(whole, rendition, protection)
  const listed = (yield* renditionOf(index, rendition)).segments.map(({ n }) => n)
  const keyed = writing === undefined ? listed : [...listed, writing]
  const keys: Array<readonly [number, ReturnType<typeof keyOf>]> = []
  for (const n of keyed) keys.push([n, keyOf((yield* keyAt(n)).kid)])
  return new Map(keys) satisfies KeyedTs
}

/**
 * A protected stream's `EXT-X-SESSION-KEY`s: each `EXT-X-KEY` its media playlists open under, MPEG-TS's that of each
 * kind's first rendition's first listed segment.
 *
 * @internal
 */
export function* sessionKeysOf(stream: Stream, name: string, whole: SegmentIndex, index: SegmentIndex, container: "cmaf" | "ts", protection: Protection | undefined) {
  if (protection === undefined) return []
  if (container === "cmaf") return cmafSessionKeysOf(index, protection)
  const keys: Array<HlsKey> = []
  for (const kind of ["video", "audio"] as const) {
    const first = index.renditions.find((rendition) => rendition.kind === kind)
    if (first === undefined) continue
    const keyed = yield* keyedTsOf(stream, name, whole, index, first.id, container, protectionFor(protection, kind), undefined)
    const key = keyed instanceof Map ? keyed.values().next().value : undefined
    if (key !== undefined) keys.push(key)
  }
  return distinctKeys(keys)
}
