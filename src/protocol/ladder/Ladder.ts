import { sum } from "beeframe/base/Numbers"
import { map, type Result } from "beeframe/base/Result"
import { TaggedError } from "beeframe/gen/Gen"
import {
  dropByColorRange,
  filterRenditions,
  keepCodecs,
  type Manifest,
  type ManifestTransform,
  parseManifest,
  pipeManifest,
  rebaseManifest,
  serializeManifest,
  type Rendition,
  type VideoRange
} from "mediabunny"

/**
 * A filter a grammar does not allow, or one that left nothing to play: then `offered` and `kept` count the
 * renditions the manifest held and those that survived.
 */
export class FilterError extends TaggedError("FilterError")<{ readonly error: string; readonly offered?: number; readonly kept?: number }> {}

export type Range = readonly [min: number, max: number]
/** Inclusive ranges a value is kept within any of, as MediaPackage's `240-360,720-1080`; a single value is `[v, v]`. */
export type Ranges = ReadonlyArray<Range>

export const VIDEO_CODECS = ["h264", "h265"] as const
export const AUDIO_CODECS = ["aacl", "aach", "ac-3", "ec-3"] as const
export const DYNAMIC_RANGES = ["sdr", "hlg", "hdr10"] as const
/** MediaPackage's trick-play track types: I-frame only playlists or AdaptationSets, image thumbnails, or neither. */
export const TRICKPLAY_TYPES = ["iframe", "image", "none"] as const

export type VideoCodec = (typeof VIDEO_CODECS)[number]
export type AudioCodec = (typeof AUDIO_CODECS)[number]
export type DynamicRange = (typeof DYNAMIC_RANGES)[number]
export type TrickplayType = (typeof TRICKPLAY_TYPES)[number]

/** Every axis a filter selects on; an axis left out is left alone. */
export interface FilterSpec {
  readonly height?: Ranges
  readonly bitrate?: Ranges
  readonly framerate?: Ranges
  readonly audioBitrate?: Ranges
  readonly channels?: Ranges
  readonly sampleRate?: Ranges
  readonly audioLanguages?: ReadonlyArray<string>
  readonly subtitleLanguages?: ReadonlyArray<string>
  readonly videoCodecs?: ReadonlyArray<VideoCodec>
  readonly audioCodecs?: ReadonlyArray<AudioCodec>
  readonly dynamicRanges?: ReadonlyArray<DynamicRange>
  /** The trick-play tracks kept: only `none` keeps none. */
  readonly trickplayTypes?: ReadonlyArray<TrickplayType>
  /** An I-frame track's picture height, an image track's one thumbnail's. */
  readonly trickplayHeight?: Ranges
}

const SIGNALLED_RANGES = ["SDR", "HLG", "PQ"] as const

const DYNAMIC_RANGE = { sdr: "SDR", hlg: "HLG", hdr10: "PQ" } as const satisfies Readonly<Record<DynamicRange, VideoRange>>

const VIDEO_FOURCCS = { h264: ["avc1", "avc3"], h265: ["hvc1", "hev1"] } as const satisfies Readonly<
  Record<VideoCodec, ReadonlyArray<string>>
>

/** A dotted value matches its whole entry, so `aacl` never takes HE-AAC with it; a bare one matches any profile. */
const AUDIO_CODEC_STRINGS = {
  aacl: ["mp4a.40.2"],
  aach: ["mp4a.40.5", "mp4a.40.29"],
  "ac-3": ["ac-3"],
  "ec-3": ["ec-3"]
} as const satisfies Readonly<Record<AudioCodec, ReadonlyArray<string>>>

/** MediaPackage matches a frame rate within this of a bound, since a query states at most three decimals. */
export const FRAMERATE_EPSILON = 0.0005

/** A rendition the manifest says nothing about on an axis is kept: nothing states it is out of range. */
const within = (ranges: Ranges, epsilon: number) => (value: number | null) =>
  value === null || ranges.some(([min, max]) => value >= min - epsilon && value <= max + epsilon)

const named = (languages: ReadonlyArray<string>) => {
  const wanted = new Set(languages.map((each) => each.toLowerCase()))
  return (language: string | null) => language === null || wanted.has(language.toLowerCase())
}

/** Scoped to one track kind, so a video bound never drops audio and an audio bound never drops video. */
const only = (kind: Rendition["kind"], keep: (rendition: Rendition) => boolean): ManifestTransform =>
  filterRenditions((rendition) => rendition.kind !== kind || keep(rendition))

const TRICKMODE_SCHEME = "http://dashif.org/guidelines/trickmode"
const THUMBNAIL_SCHEMES = ["http://dashif.org/thumbnail_tile", "http://dashif.org/guidelines/thumbnail_tile"]

type Mpd = Extract<Manifest, { readonly format: "dash" }>["mpd"]
type AdaptationSet = Mpd["periods"][number]["adaptationSets"][number]
type Representation = AdaptationSet["representations"][number]

/** DASH-IF IOP: an I-frame AdaptationSet names its main one under the trickmode scheme, a thumbnail one is of images. */
const trickplayTypeOf = (set: AdaptationSet): TrickplayType => {
  if (set.essentialProperties.some(({ schemeIdUri }) => schemeIdUri === TRICKMODE_SCHEME)) return "iframe"
  return set.contentType === "image" || set.mimeType?.startsWith("image/") === true ? "image" : "none"
}

/** A thumbnail's height is its sheet's over the grid's rows. */
const thumbnailHeightOf = (set: AdaptationSet, representation: Representation) => {
  const height = representation.height ?? set.height
  const grid = [...representation.essentialProperties, ...set.essentialProperties].find(({ schemeIdUri }) => THUMBNAIL_SCHEMES.includes(schemeIdUri))
  const rows = Number(/^\d+x(\d+)$/.exec(grid?.value ?? "")?.[1] ?? 1)
  return height === null ? null : height / rows
}

/**
 * Not the fork's renditions: an I-frame stream is a video rendition there and an image stream none at all, so the
 * trick-play tracks are kept or dropped on the manifest itself.
 */
const keepTrickplay = (keeps: (type: TrickplayType, height: number | null) => boolean): ManifestTransform => (manifest) => {
  if (manifest.format === "dash") {
    const periods = manifest.mpd.periods.map((period) => ({
      ...period,
      adaptationSets: period.adaptationSets.flatMap((set) => {
        const type = trickplayTypeOf(set)
        if (type === "none") return [set]
        const representations = set.representations.filter((representation) =>
          keeps(type, type === "image" ? thumbnailHeightOf(set, representation) : representation.height ?? set.height))
        return representations.length === 0 ? [] : [{ ...set, representations }]
      })
    }))
    return { ...manifest, mpd: { ...manifest.mpd, periods } }
  }
  if (manifest.playlist.kind !== "master") return manifest
  const { iFrameStreams, imageStreams } = manifest.playlist
  return {
    ...manifest,
    playlist: {
      ...manifest.playlist,
      iFrameStreams: iFrameStreams.filter(({ resolution }) => keeps("iframe", resolution?.height ?? null)),
      imageStreams: imageStreams.filter(({ resolution }) => keeps("image", resolution?.height ?? null))
    }
  }
}

/** The transforms a filter is, in the order they run: each is one of the fork's own manifest transforms but trick play's. */
export const filter = (spec: FilterSpec): ReadonlyArray<ManifestTransform> => {
  const transforms: Array<ManifestTransform> = []
  const { audioBitrate, audioCodecs, audioLanguages, bitrate, channels, dynamicRanges, framerate, height, sampleRate, subtitleLanguages, trickplayHeight, trickplayTypes, videoCodecs } = spec
  if (height !== undefined) transforms.push(only("video", (rendition) => within(height, 0)(rendition.height)))
  if (bitrate !== undefined) transforms.push(only("video", (rendition) => within(bitrate, 0)(rendition.bandwidth)))
  if (framerate !== undefined) transforms.push(only("video", (rendition) => within(framerate, FRAMERATE_EPSILON)(rendition.frameRate)))
  if (videoCodecs !== undefined) transforms.push(keepCodecs(videoCodecs.flatMap((each) => [...VIDEO_FOURCCS[each]]), "video"))
  if (dynamicRanges !== undefined) {
    const kept = new Set<VideoRange>(dynamicRanges.map((each) => DYNAMIC_RANGE[each]))
    transforms.push(dropByColorRange(SIGNALLED_RANGES.filter((each) => !kept.has(each))))
  }
  if (audioBitrate !== undefined) transforms.push(only("audio", (rendition) => within(audioBitrate, 0)(rendition.bandwidth)))
  if (channels !== undefined) transforms.push(only("audio", (rendition) => within(channels, 0)(rendition.channels)))
  if (sampleRate !== undefined) transforms.push(only("audio", (rendition) => within(sampleRate, 0)(rendition.sampleRate)))
  if (audioCodecs !== undefined) transforms.push(keepCodecs(audioCodecs.flatMap((each) => [...AUDIO_CODEC_STRINGS[each]]), "audio"))
  if (audioLanguages !== undefined) transforms.push(only("audio", (rendition) => named(audioLanguages)(rendition.language)))
  if (subtitleLanguages !== undefined) transforms.push(only("text", (rendition) => named(subtitleLanguages)(rendition.language)))
  if (trickplayTypes !== undefined) transforms.push(keepTrickplay((type) => trickplayTypes.includes(type)))
  if (trickplayHeight !== undefined) transforms.push(keepTrickplay((_, height) => within(trickplayHeight, 0)(height)))
  return transforms
}

const ranged = (x: Ranges | undefined, y: Ranges | undefined): Ranges | undefined | null => {
  if (x === undefined || y === undefined) return x ?? y
  const ranges = x.flatMap((one) => y.map((other): Range => [Math.max(one[0], other[0]), Math.min(one[1], other[1])])).filter(([min, max]) => min <= max)
  return ranges.length === 0 ? null : ranges
}

const listed = <A>(x: ReadonlyArray<A> | undefined, y: ReadonlyArray<A> | undefined): ReadonlyArray<A> | undefined | null => {
  if (x === undefined || y === undefined) return x ?? y
  const list = x.filter((each) => y.includes(each))
  return list.length === 0 ? null : list
}

/**
 * What both filters keep: each axis narrowed to where the two overlap, so a request's filter is held to
 * an entitlement's. `undefined` when an axis has no overlap, since then no rendition could satisfy both.
 */
export const intersectionOf = (a: FilterSpec, b: FilterSpec): FilterSpec | undefined => {
  const axes = {
    height: ranged(a.height, b.height),
    bitrate: ranged(a.bitrate, b.bitrate),
    framerate: ranged(a.framerate, b.framerate),
    audioBitrate: ranged(a.audioBitrate, b.audioBitrate),
    channels: ranged(a.channels, b.channels),
    sampleRate: ranged(a.sampleRate, b.sampleRate),
    audioLanguages: listed(a.audioLanguages, b.audioLanguages),
    subtitleLanguages: listed(a.subtitleLanguages, b.subtitleLanguages),
    videoCodecs: listed(a.videoCodecs, b.videoCodecs),
    audioCodecs: listed(a.audioCodecs, b.audioCodecs),
    dynamicRanges: listed(a.dynamicRanges, b.dynamicRanges),
    trickplayTypes: listed(a.trickplayTypes, b.trickplayTypes),
    trickplayHeight: ranged(a.trickplayHeight, b.trickplayHeight)
  }
  const stated = Object.entries(axes).filter(([, value]) => value !== undefined)
  // SAFETY: every key is a FilterSpec axis holding its own axis's type, and the undefined ones are dropped
  return stated.some(([, value]) => value === null) ? undefined : (Object.fromEntries(stated) as FilterSpec)
}

const renditionsIn = (manifest: Manifest): number => {
  if (manifest.format === "dash") {
    return sum(manifest.mpd.periods.flatMap(({ adaptationSets }) => adaptationSets.map(({ representations }) => representations.length)))
  }
  if (manifest.playlist.kind !== "master") return 1
  const { iFrameStreams, media, variants } = manifest.playlist
  return variants.length + media.length + iFrameStreams.length
}

/** Runs a filter; one that removed every rendition fails with the counts. */
export const filtered = (manifest: Manifest, transforms: ReadonlyArray<ManifestTransform>): Result<Manifest, FilterError> => {
  if (transforms.length === 0) return { ok: true, value: manifest }
  const out = pipeManifest(manifest, [...transforms])
  const offered = renditionsIn(manifest)
  const kept = renditionsIn(out)
  if (kept > 0 || offered === 0) return { ok: true, value: out }
  return { ok: false, error: new FilterError({ error: "The filter left no rendition to play", offered, kept }) }
}

/**
 * A manifest's text, filtered to the renditions a filter keeps, with relative links resolved against
 * `base` unless it is `null`.
 *
 * @example
 * ```ts
 * const filtered = ladderOf(masterText, { videoCodecs: ["h264"] }, "https://cdn.example/v/t/enc/cmaf/")
 * if (!filtered.ok) return reply(400, filtered.error.error)
 * return reply(200, filtered.value)
 * ```
 */
export const ladderOf = (manifest: string, spec: FilterSpec, base: string | null): Result<string, FilterError> => {
  const transforms = filter(spec)
  return map(filtered(parseManifest(manifest), base === null ? transforms : [...transforms, rebaseManifest(base)]), serializeManifest)
}
