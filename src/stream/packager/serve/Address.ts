import { hexOf } from "beeframe/base/Bytes"
import { type KeyPeriod, type Protection, type SegmentKeyPeriod, type TrackKey } from "beeframe/packager/drm/Domain"
import { hashed, type Hashing } from "beeframe/packager/drm/Hash"
import type { Gen } from "beeframe/gen/Gen"
import { type SegmentIndex, type TimedEvent, tsMethodOf } from "../Engine.ts"
import { AD_MARKERS, markedOf } from "../Markers.ts"
import type { Stream } from "../Stream.ts"

/** @internal */
export const digestOf = (hashing: Hashing, parts: ReadonlyArray<string>): Gen<string> => hashed(hashing.hex(parts.join(" ")))

/**
 * The one ETag builder: a digest of every part that decides the response's bytes, quoted. Every ETag the origin states
 * is this over the parts its response was built from, derived from the stream's identity and its sources' URLs and
 * validators, never from the name the request spells: a name republished under new validators is a new stream at a
 * new address, and two names over one set of sources share one.
 *
 * @internal
 */
export function* etagOf(hashing: Hashing, parts: ReadonlyArray<string>): Gen<string> {
  return `"${yield* digestOf(hashing, parts)}"`
}

const periodsOf = (trackKey: TrackKey): ReadonlyArray<KeyPeriod | SegmentKeyPeriod> => trackKey.periods ?? []

/**
 * Everything about the key that decides bytes, and no key: only a digest of one, and of the audio's own when it has one.
 *
 * @internal
 */
export function* guardOf(hashing: Hashing, protection: Protection | undefined): Gen<string> {
  if (protection === undefined) return "clear"
  const { audio } = protection
  if (audio !== undefined) return `${yield* guardOf(hashing, { ...protection, audio: undefined })} audio ${yield* guardOf(hashing, audio)}`
  const held = protection.keys.flatMap((trackKey): ReadonlyArray<readonly [Pick<TrackKey, "key" | "kid">, string]> => [
    [trackKey, ""],
    ...periodsOf(trackKey).map((period) => [period, "segment" in period ? `@${period.segment}` : `@${period.start}+${period.duration}`] as const)
  ])
  const keys = [protection.scheme, hexOf(protection.iv)]
  for (const [{ key, kid }, at] of held) keys.push(`${hexOf(kid)}:${yield* digestOf(hashing, [hexOf(key)])}${at}`)
  return keys.join(" ")
}

/**
 * What a TS response is addressed under beside its guard: one guard is served under AES-128, or under
 * SAMPLE-AES when it signals FairPlay or requests it, and those are different bytes.
 *
 * @internal
 */
export const sampleAesAs = (protection: Protection | undefined): ReadonlyArray<string> =>
  protection !== undefined && tsMethodOf(protection) === "SAMPLE-AES" ? ["sample-aes"] : []

/**
 * Empty for CMAF, so a CMAF response's address never depends on whether a stream could have listed MPEG-TS.
 *
 * @internal
 */
export const muxedAs = (container: "cmaf" | "ts", protection: Protection | undefined): ReadonlyArray<string> =>
  container === "ts" ? ["ts", ...sampleAesAs(protection)] : []

/**
 * What a TS segment's address adds for an audio description, whose ISO 639 descriptor states it.
 *
 * @internal
 */
export const describedAs = (container: "cmaf" | "ts", index: SegmentIndex, rendition: string): ReadonlyArray<string> =>
  container === "ts" && index.renditions.some(({ describesVideo, id }) => id === rendition && describesVideo === true) ? ["describes video"] : []

const kidsOf = (protection: Protection): ReadonlyArray<Uint8Array> => [
  ...protection.keys.flatMap((trackKey) => [trackKey.kid, ...periodsOf(trackKey).map(({ kid }) => kid)]),
  ...(protection.audio === undefined ? [] : kidsOf(protection.audio))
]

/**
 * How a stream's SCTE-35 signals are marked, which its documents are written and addressed by alike.
 *
 * @internal
 */
export const markersOf = (stream: Stream) => stream.adMarkers ?? AD_MARKERS

/**
 * Everything a stream states that shapes its documents, beside what is addressed apart: its sources by identity, its
 * key by guard, its container by muxing, its breaks by what they decided, and its beacons, which no document carries.
 * A field `Stream` gains is in it unless named here. A function is stated by what it returns: `keyUri` per kid under
 * MPEG-TS, and `adMarkers.signals` by which of `events` it keeps.
 *
 * @internal
 */
export const statedOf = (stream: Stream, container: "cmaf" | "ts", protection: Protection | undefined, events: ReadonlyArray<TimedEvent>) => {
  const { adMarkers: _adMarkers, beacons: _beacons, breaks: _breaks, keyUri, protection: _protection, segments: _segments, source, ...stated } = stream
  const markers = markersOf(stream)
  return JSON.stringify({
    ...stated,
    manifests: "live" in source ? source.manifests : null,
    markers: { hls: markers.hls, dash: markers.dash, kept: markedOf(events, markers).map(({ event }) => events.indexOf(event)) },
    keyUris: keyUri === undefined || protection === undefined || container === "cmaf" ? [] : kidsOf(protection).map(keyUri)
  })
}
