import { round3, sum } from "beeframe/base/Numbers"
import { getInitSegmentTracks, parseHlsPlaylist } from "mediabunny"
import { codecFamilyOf, medianFilledOf, planBreak } from "./Domain.ts"
import { codecKindOf, type Kind, listedOf, renditionsOf, segmentsIn } from "./Hls.ts"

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
 * Where an ad's media is, as the splicing code reads it. Its naming conventions are its owner's: `beeframe/packager`'s
 * `bundleAsset` states ours, and a service splicing its own pre-packaged ads states its own.
 */
export interface AdAsset {
  /** The ad's own top-level manifest, for the format being stitched. */
  readonly manifest: (format: "hls" | "dash") => string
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

/** What splicing reads of a clip playlist: which stream's asset holds it, how that asset names it, and its segment durations. */
export type StitchedClip = Pick<ClipPlaylist, "stream" | "id" | "durations">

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

const parsedByAsset = new WeakMap<AdAsset, { readonly video: ReadonlyArray<Parsed>; readonly audio: Parsed | null }>()

const parsedOf = (asset: AdAsset) => {
  const cached = parsedByAsset.get(asset)
  if (cached !== undefined) return cached
  const master = parseHlsPlaylist(asset.manifest("hls"))
  const playlistOf = (uri: string, resolution: ClipPlaylist["resolution"], codecs: string | null): Parsed =>
    ({ id: asset.idOf(uri), resolution, codecs, durations: segmentsIn(asset.textAt(uri)).map(({ extinf }) => extinf) })
  const renditions = master.kind === "master" ? renditionsOf(master) : []
  const audio = renditions.find(({ kind }) => kind === "audio")
  const parsed = {
    video: renditions.filter(({ kind }) => kind !== "audio").map(({ codecs, resolution, uri }) => playlistOf(uri, resolution, codecs)),
    audio: audio === undefined ? null : playlistOf(audio.uri, null, audio.codecs)
  }
  parsedByAsset.set(asset, parsed)
  return parsed
}

/** A stitch's clip playlists across its streams' assets, `assets[i]` for `streams[i]`; audio from the first. */
export const clipPlaylistsOf = (streams: ReadonlyArray<ClipStream>, assets: ReadonlyArray<AdAsset>): ClipPlaylists => {
  const [first] = assets
  const audio = first === undefined ? null : parsedOf(first).audio
  return {
    video: assets.flatMap((asset, stream) => parsedOf(asset).video.map((playlist) => ({ ...playlist, stream, codec: streams[stream]!.codec }))),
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
 * Why a break of `seconds` over segments of this media playlist's median EXTINF cannot play this clip; `null` when it can.
 * DASH ends the ad Period where upstream resumes, so a clip running past it overlaps nothing.
 */
export const planRefusalOf = ({ clip, extinfs, format, seconds, target }: {
  readonly extinfs: ReadonlyArray<number>
  readonly target: number
  readonly seconds: number
  readonly clip: ReadonlyArray<number>
  readonly format: "hls" | "dash"
}): string | null => {
  if (extinfs.length === 0 || clip.length === 0) return null
  const longest = Math.max(...clip)
  if (Math.round(longest) > target) return `EXT-X-TARGETDURATION ${target} is shorter than the clip's ${round3(longest)} s segments`
  const upstream = medianFilledOf(extinfs, seconds)
  const plan = planBreak(upstream, seconds, clip, target)
  if (!plan.fits) return `a ${seconds} s break replaces ${plan.slotSeconds} s of upstream, more than the ${round3(sum(clip))} s clip can fill without repeating`
  if (format === "hls" && plan.returnShift > longest / 2) {
    return `a ${seconds} s break over ${round3(upstream[0]!)} s segments plays ${plan.returnShift} s more clip than the upstream it replaces, so dates would overlap at the return; use a shorter duration`
  }
  return null
}
