import { round3 } from "beeframe/base/Numbers"
import { getInitSegmentTracks, parseHlsPlaylist } from "mediabunny"
import { codecFamilyOf, codecKindOf, type Format } from "beeframe/breaks/Domain"
import { type Kind, listedOf, renditionsOf, segmentsIn } from "beeframe/breaks/Hls"

/** The codecs a clip is generated in, which a rendition's own codec must fall in the family of. */
export type ClipCodec = "avc1" | "hvc1" | "av01"
type FrameRate = "24000:1001" | "25" | "30000:1001" | "50" | "60000:1001" | "vfr"

/** A clip stream as the matcher reads it; a wider stream specification is one. */
export interface ClipStream {
  readonly codec: ClipCodec
  readonly frameRate: FrameRate
}

/** What a player's decoder may disagree with upstream about, and the wire reports as a mismatch. */
const FIELDS = ["profile", "level", "resolution", "frameRate", "channels", "audioCodec", "timescale"] as const

export type Field = (typeof FIELDS)[number]
export type Facts = Readonly<Record<Field, string | null>>

export interface UpstreamRendition {
  readonly name: string
  readonly kind: Kind
  readonly height: number | null
  readonly codecs: string | null
  /** What its segments are, since a clip spliced into it has to be the same: a decoder cannot change container at a break. */
  readonly container: "cmaf" | "ts"
  readonly facts: Facts
  readonly extinfs: ReadonlyArray<number>
  readonly target: number
}

/**
 * Where a generated clip's media is, as stitching reads it. Its naming conventions are its owner's: `beeframe/studio/livesim`'s
 * `bundleAsset` states a bundle's, and an asset another packager wrote states its own.
 */
export interface AdAsset {
  /** The ad's own top-level manifest, for the format being stitched. */
  readonly manifest: (format: Format) => string
  /** A document the manifest refers to, by the name it used. */
  readonly textAt: (name: string) => string
  /** How this asset names a rendition, given the URI its master listed. Ours parses the filename. */
  readonly idOf: (uri: string) => string
  /** A rendition's initialisation segment, for comparing decoder facts with upstream; `null` when absent. */
  readonly initOf: (id: string) => Uint8Array | null
}

export interface ClipPlaylist {
  /** Index of the clip stream, among the stitch's, whose bundle holds this playlist. */
  readonly stream: number
  readonly codec: ClipCodec
  readonly id: string
  readonly resolution: { readonly width: number; readonly height: number } | null
  readonly codecs: string | null
  readonly durations: ReadonlyArray<number>
}

export interface ClipPlaylists {
  readonly video: ReadonlyArray<ClipPlaylist>
  readonly audio: ClipPlaylist | null
}

const AVC_PROFILES = new Map([[66, "Baseline"], [77, "Main"], [88, "Extended"], [100, "High"], [110, "High 10"], [122, "High 4:2:2"], [244, "High 4:4:4"]])

const profileLevelOf = (codec: string) => {
  const [name = "", first = "", second = "", third = ""] = codec.split(".")
  if (/^avc[13]$/.test(name) && /^[0-9a-f]{6}$/i.test(first)) {
    const byte = (at: number) => parseInt(first.slice(at, at + 2), 16)
    const named = byte(0) === 66 && (byte(2) & 0x40) !== 0 ? "Constrained Baseline" : AVC_PROFILES.get(byte(0)) ?? String(byte(0))
    const level: string | null = (byte(4) / 10).toFixed(1)
    return { profile: `avc ${named}`, level }
  }
  if (name === "hvc1" || name === "hev1") {
    return { profile: `hevc ${first}`, level: /^[LH]\d+$/.test(third) ? (Number(third.slice(1)) / 30).toFixed(1) : null }
  }
  if (name === "av01") {
    const index = parseInt(second, 10)
    return { profile: `av01 ${first}`, level: Number.isNaN(index) ? null : `${2 + (index >> 2)}.${index & 3}` }
  }
  if (name === "vp09") return { profile: `vp09 ${Number(first)}`, level: second === "" ? null : (Number(second) / 10).toFixed(1) }
  return { profile: name, level: null }
}

const frameRateOf = (rate: FrameRate | number | null): string | null => {
  if (rate === null || rate === "vfr") return rate
  const [numerator, denominator = "1"] = String(rate).split(":")
  return String(round3(Number(numerator) / Number(denominator)))
}

/** What a player's decoder sees in one rendition: CODECS, RESOLUTION and FRAME-RATE from the master, timescale and channels from the init. */
export const factsOf = ({ codecs, frameRate, init, kind, resolution }: {
  readonly kind: Kind
  readonly codecs: string | null
  readonly resolution: { readonly width: number; readonly height: number } | null
  readonly frameRate: FrameRate | number | null
  readonly init: Uint8Array | null
}) => {
  const listed = listedOf(codecs)
  const video = kind === "audio" ? undefined : listed.find((codec) => codecKindOf(codec) === "video")
  const tracks = init === null ? [] : getInitSegmentTracks(init)
  const timescales = tracks.filter(({ handler }) => kind === "muxed" || handler === (kind === "video" ? "vide" : "soun"))
  const channels = tracks.find(({ handler }) => handler === "soun")?.channels ?? null
  const profile = video === undefined ? null : profileLevelOf(video)
  return {
    profile: profile?.profile ?? null,
    level: profile?.level ?? null,
    resolution: kind === "audio" || resolution === null ? null : `${resolution.width}x${resolution.height}`,
    frameRate: kind === "audio" ? null : frameRateOf(frameRate),
    channels: kind === "video" || channels === null ? null : String(channels),
    audioCodec: (kind === "video" ? undefined : listed.find((codec) => codecKindOf(codec) === "audio"))?.toLowerCase() ?? null,
    timescale: timescales.length === 0 ? null : timescales.map(({ timescale }) => timescale).join("/")
  } satisfies Facts
}

const FIELDS_OF = {
  video: ["profile", "level", "resolution", "frameRate", "timescale"],
  audio: ["channels", "audioCodec", "timescale"],
  muxed: FIELDS
} satisfies Record<Kind, ReadonlyArray<Field>>

export const mismatchesOf = (
  renditions: ReadonlyArray<UpstreamRendition>,
  clipFacts: (rendition: UpstreamRendition) => Facts
): ReadonlyArray<{ readonly rendition: string; readonly field: Field; readonly upstream: string; readonly clip: string | null }> =>
  renditions.flatMap((rendition) => {
    const clip = clipFacts(rendition)
    return FIELDS_OF[rendition.kind].flatMap((field) => {
      const upstream = rendition.facts[field]
      return upstream === null || upstream === clip[field] ? [] : [{ rendition: rendition.name, field, upstream, clip: clip[field] }]
    })
  })

const UNKNOWN_HEIGHT = 720

const CLIP_CODECS: ReadonlySet<string> = new Set<ClipCodec>(["avc1", "hvc1", "av01"])

const isClipCodec = (family: string): family is ClipCodec => CLIP_CODECS.has(family)

/** The generated codec a rendition's ad plays in: its video codec's family, avc1 when CODECS names no video, `null` when none is generated. */
export const clipCodecOf = (codecs: string | null): ClipCodec | null => {
  const video = listedOf(codecs).find((codec) => codecKindOf(codec) === "video")
  if (video === undefined) return "avc1"
  const family = codecFamilyOf(video)
  return isClipCodec(family) ? family : null
}

/** Why a break with a generated clip leaves this rendition as upstream sent it; `null` when it plays one. */
export const unmatchedOf = (kind: Kind, codecs: string | null): string | null => {
  const listed = listedOf(codecs)
  const video = listed.find((codec) => codecKindOf(codec) === "video")
  const audio = listed.find((codec) => codecKindOf(codec) === "audio")
  if (kind !== "audio" && video !== undefined && clipCodecOf(video) === null) return `${video} has no generated clip in its codec family`
  if (kind !== "video" && audio !== undefined && codecFamilyOf(audio) !== "aac") return `${audio} is not AAC, the clip's audio`
  return null
}

type Parsed = Omit<ClipPlaylist, "stream" | "codec">

const parsedOf = (asset: AdAsset) => {
  const master = parseHlsPlaylist(asset.manifest("hls"))
  const playlistOf = (uri: string, resolution: ClipPlaylist["resolution"], codecs: string | null): Parsed =>
    ({ id: asset.idOf(uri), resolution, codecs, durations: segmentsIn(asset.textAt(uri)).map(({ extinf }) => extinf) })
  const renditions = master.kind === "master" ? renditionsOf(master) : []
  const audio = renditions.find(({ kind }) => kind === "audio")
  return {
    video: renditions.filter(({ kind }) => kind !== "audio").map(({ codecs, resolution, uri }) => playlistOf(uri, resolution, codecs)),
    audio: audio === undefined ? null : playlistOf(audio.uri, null, audio.codecs)
  }
}

/** A stitch's clip playlists across its streams' assets, `assets[i]` for `streams[i]`; audio from the first. */
export const clipPlaylistsOf = (streams: ReadonlyArray<ClipStream>, assets: ReadonlyArray<AdAsset>): ClipPlaylists => {
  const parsed = assets.map(parsedOf)
  const audio = parsed[0]?.audio ?? null
  return {
    video: parsed.flatMap(({ video }, stream) => video.map((playlist) => ({ ...playlist, stream, codec: streams[stream]!.codec }))),
    audio: audio === null ? null : { ...audio, stream: 0, codec: streams[0]!.codec }
  }
}

/**
 * The clip an upstream rendition plays: audio for audio, else the nearest height in its codec, any codec when none matches.
 * A rendition or a clip that states no height is taken as `UNKNOWN_HEIGHT`.
 */
export const clipFor = (clips: ClipPlaylists, kind: Kind, height: number | null, codec: ClipCodec | null): ClipPlaylist | null => {
  if (kind === "audio") return clips.audio
  const same = clips.video.filter((option) => option.codec === codec)
  const wanted = height ?? UNKNOWN_HEIGHT
  const distance = (option: ClipPlaylist) => Math.abs((option.resolution?.height ?? UNKNOWN_HEIGHT) - wanted)
  return (same.length > 0 ? same : clips.video).reduce<ClipPlaylist | null>((best, option) => (best === null || distance(option) < distance(best) ? option : best), null)
}

export const clipFactsOf = (
  streams: ReadonlyArray<ClipStream>,
  assets: ReadonlyArray<AdAsset>,
  clips: ClipPlaylists,
  rendition: UpstreamRendition
): Facts => {
  const playlist = clipFor(clips, rendition.kind, rendition.height, clipCodecOf(rendition.codecs))
  const init = playlist === null ? null : assets[playlist.stream]!.initOf(playlist.id)
  const frameRate = playlist === null ? null : streams[playlist.stream]!.frameRate
  return factsOf({ kind: rendition.kind, codecs: playlist?.codecs ?? null, resolution: playlist?.resolution ?? null, frameRate, init })
}

/**
 * RFC 8216bis 4.4.6.2: CODECS lists every format in a variant's segments, so it gains each clip codec in a family it already
 * lists. Another family is never added: Shaka then gives the rendition's own segments that codec's SourceBuffer.
 */
export const withClipCodecs = (master: string, clips: ReadonlyArray<ClipPlaylists>): string =>
  master.split("\n").map((line) => {
    const listed = line.startsWith("#EXT-X-STREAM-INF:") ? /CODECS="([^"]*)"/.exec(line) : null
    if (listed === null) return line
    const codecs = listedOf(listed[1]!)
    const families = new Set(codecs.map(codecFamilyOf))
    const height = /RESOLUTION=\d+x(\d+)/.exec(line)?.[1]
    const known = new Set(codecs.map((codec) => codec.toLowerCase()))
    const added = clips
      .flatMap((each) => listedOf(clipFor(each, "video", height === undefined ? null : Number(height), clipCodecOf(listed[1]!))?.codecs ?? null))
      .filter((codec) => {
        if (!families.has(codecFamilyOf(codec)) || known.has(codec.toLowerCase())) return false
        known.add(codec.toLowerCase())
        return true
      })
    return added.length === 0 ? line : line.replace(listed[0], `CODECS="${[...codecs, ...added].join(",")}"`)
  }).join("\n")
