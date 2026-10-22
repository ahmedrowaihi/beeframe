import { hexOf, sameBytes } from "beeframe/base/Bytes"
import {
  buildCommonPssh,
  buildPlayReadyPssh,
  buildWidevinePssh,
  COMMON_SYSTEM_ID,
  type DrmSystem,
  FAIRPLAY_SYSTEM_ID,
  PLAYREADY_SYSTEM_ID,
  WIDEVINE_SYSTEM_ID
} from "mediabunny"

export type Scheme = "cbcs" | "cenc"

export type System = "clearkey" | "widevine" | "playready" | "fairplay" | "irdeto"

/** Irdeto's DRM system id, which a SPEKE v2 server answers for as MediaPackage's `IRDETO`. */
export const IRDETO_SYSTEM_ID = "80a6be7e-1448-4c37-9e70-d5aebe04c8d2"

export interface TrackKey {
  /** The track id inside the media file this key encrypts. */
  readonly trackId: number
  readonly kid: Uint8Array
  readonly key: Uint8Array
  /** The key periods this track rotates through; the first is what `tenc` announces. */
  readonly periods?: ReadonlyArray<KeyPeriod> | ReadonlyArray<SegmentKeyPeriod>
}

/** One span of a track's timeline and the key its samples are encrypted under, as CPIX states rotation. */
export interface KeyPeriod {
  readonly kid: Uint8Array
  readonly key: Uint8Array
  /**
   * Seconds on the track's **decode** timeline, which is what a fragment's `tfdt` states. A segment's
   * presentation start differs from it by the composition offset, so a boundary taken from a manifest
   * time can land inside a segment.
   */
  readonly start: number
  readonly duration: number
  /** What a segment of this period signals its key by: the `pssh` in its `moof` and its HLS `EXT-X-KEY`s; absent is the protection's. */
  readonly systems?: ReadonlyArray<DrmSystem> | undefined
}

/**
 * A key period opening at a segment's first fragment and running until the next one opens, the last to
 * the end of the track. Numbered as the serving side numbers segments, which restates it as a
 * `KeyPeriod` at the `tfdt` of each segment it encrypts.
 */
export interface SegmentKeyPeriod {
  readonly kid: Uint8Array
  readonly key: Uint8Array
  readonly segment: number
  readonly systems?: ReadonlyArray<DrmSystem> | undefined
  /** Where the crypto period this key was asked for opens, in seconds of the presentation: what a DASH Period at the key change starts at. */
  readonly opensAt?: number | undefined
}

/** Where a player requests a licence. The origin never calls it: a harness or app configures its CDM with this. */
export interface Licence {
  readonly url: string
  /** A header the licence request needs, such as a test server's token. */
  readonly headers?: Record<string, string>
}

export interface Protection {
  readonly scheme: Scheme
  readonly keys: ReadonlyArray<TrackKey>
  /** cbcs uses this as the constant IV; under cenc only its length is used, and `Iv.ivStateFor` derives each segment's value. */
  readonly iv: Uint8Array
  readonly systems: ReadonlyArray<DrmSystem>
  /** The `skd:` URI HLS names the default kid by under FairPlay, which has no PSSH to build one from; absent is `skd://<kid>`. */
  readonly fairplayKeyUri?: string
  /**
   * Over HLS MPEG-TS, SAMPLE-AES under a key the player fetches from the URI a stream's `keyUri`
   * names, rather than whole segments under AES-128. FairPlay is SAMPLE-AES either way.
   */
  readonly sampleAes?: boolean
  readonly licence?: Licence
  /**
   * What every audio track is protected under instead, as SPEKE v2's separate video and audio presets key them: its own
   * key, systems and IV, under the same scheme. Absent shares this protection (`SHARED`). An MPD signals it on each
   * audio AdaptationSet, an audio media playlist states its key, and MSS, whose one ProtectionHeader names every
   * track's key, refuses it.
   */
  readonly audio?: Protection | undefined
  /**
   * The crypto period, in seconds, its key periods were asked by (MediaPackage's `KeyRotationIntervalSeconds`). Every
   * segment then names its key in a `seig` group, even under the key `tenc` states, since the init a player holds may
   * be one served under an earlier window.
   */
  readonly rotation?: number | undefined
}

/** The kid a manifest announces as `cenc:default_KID`: the first track's, as every player reads one per AdaptationSet. */
export const defaultKidOf = (protection: Protection): Uint8Array => protection.keys[0]!.kid

/** The protection a track of `kind` is served under: a separate audio key's, else the stream's. */
export const protectionFor = (protection: Protection, kind: "video" | "audio"): Protection =>
  kind === "audio" && protection.audio !== undefined ? protection.audio : protection

export const keyForTrack = (protection: Protection, trackId: number): TrackKey | undefined =>
  protection.keys.find((each) => each.trackId === trackId) ?? (protection.keys.length === 1 ? protection.keys[0] : undefined)

/** RFC 8216bis 5.2: segment `n`'s AES-128 IV, its media sequence number as a big-endian 128-bit integer. */
export const sequenceIvOf = (n: number): Uint8Array => {
  const iv = new Uint8Array(16)
  new DataView(iv.buffer).setBigUint64(8, BigInt(n))
  return iv
}

/** `kid -> key` in lowercase hex, as shaka's `drm.clearKeys` and the W3C ClearKey CDM take it. */
export const clearKeysOf = (protection: Protection): Record<string, string> =>
  Object.fromEntries(protection.keys.map(({ key, kid }) => [hexOf(kid), hexOf(key)]))

/** The dashed lowercase UUID a CPIX document, an MPD and a licence server name a key id by. */
export const uuidOf = (bytes: Uint8Array): string => {
  const hex = hexOf(bytes)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const SYSTEM_ID = {
  clearkey: COMMON_SYSTEM_ID,
  widevine: WIDEVINE_SYSTEM_ID,
  playready: PLAYREADY_SYSTEM_ID,
  fairplay: FAIRPLAY_SYSTEM_ID,
  irdeto: IRDETO_SYSTEM_ID
} satisfies Record<System, string>

/** Whether a protection signals FairPlay, which HLS names by `skd:` URI and carries over MPEG-TS as SAMPLE-AES. */
export const signalsFairPlay = (protection: Protection): boolean => protection.systems.some(({ uuid }) => uuid === FAIRPLAY_SYSTEM_ID)

/** The `skd:` URI HLS names `kid` by under FairPlay: the protection's own for its default kid, else `skd://<kid>`. */
export const fairplayKeyUriOf = (protection: Protection, kid: Uint8Array): string =>
  protection.fairplayKeyUri !== undefined && sameBytes(kid, defaultKidOf(protection)) ? protection.fairplayKeyUri : `skd://${hexOf(kid)}`

const IV_BYTES = { cbcs: 16, cenc: 8 } as const

/** The IV size a scheme declares for a whole stream: cbcs is one constant IV, cenc counts up per sample. */
export const ivBytesOf = (scheme: Scheme): number => IV_BYTES[scheme]

/**
 * The PSSH-bearing systems to signal, one per named system. PlayReady under cenc needs the content
 * key: its v4.0 header carries a checksum derived from it. FairPlay carries none, and Irdeto's is its key server's own,
 * which only a CPIX response states, so neither is built here.
 */
export const systemsFor = (
  systems: ReadonlyArray<System>,
  key: Pick<TrackKey, "key" | "kid">,
  options: { readonly scheme: Scheme; readonly laUrl?: string }
): ReadonlyArray<DrmSystem> =>
  systems.map((system): DrmSystem => {
    switch (system) {
      case "clearkey":
        return { uuid: COMMON_SYSTEM_ID, pssh: buildCommonPssh([key.kid]) }
      case "widevine":
        return { uuid: WIDEVINE_SYSTEM_ID, pssh: buildWidevinePssh(key.kid) }
      case "playready":
        return {
          uuid: PLAYREADY_SYSTEM_ID,
          pssh: buildPlayReadyPssh(
            key.kid,
            options.laUrl === undefined
              ? { scheme: options.scheme, key: key.key }
              : { scheme: options.scheme, key: key.key, laUrl: options.laUrl }
          )
        }
      case "fairplay":
        return { uuid: FAIRPLAY_SYSTEM_ID }
      case "irdeto":
        return { uuid: IRDETO_SYSTEM_ID }
    }
  })

/** The track a one-key protection files its key under; `keyForTrack` hands the only key to whichever track asks. */
const ONE_KEY_TRACK = 1

/**
 * One key for every track of a stream, with its systems signalled. The IV defaults to 16 zero bytes
 * for cbcs and 8 for cenc, the sizes each scheme declares for a whole stream.
 */
export const staticProtection = (options: {
  readonly scheme: Scheme
  readonly kid: Uint8Array
  readonly key: Uint8Array
  readonly systems: ReadonlyArray<System>
  readonly iv?: Uint8Array | undefined
  readonly laUrl?: string | undefined
  readonly licence?: Licence | undefined
}): Protection => {
  const key = { trackId: ONE_KEY_TRACK, kid: options.kid, key: options.key }
  const systems = systemsFor(
    options.systems,
    key,
    options.laUrl === undefined ? { scheme: options.scheme } : { scheme: options.scheme, laUrl: options.laUrl }
  )
  const protection: Protection = {
    scheme: options.scheme,
    keys: [key],
    iv: options.iv ?? new Uint8Array(ivBytesOf(options.scheme)),
    systems
  }
  return options.licence === undefined ? protection : { ...protection, licence: options.licence }
}
