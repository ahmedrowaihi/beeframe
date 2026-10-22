import { type Result } from "beeframe/base/Result"
import { base64Of, hexOf } from "beeframe/base/Bytes"
import { type Protection, SYSTEM_ID } from "beeframe/packager/drm/Domain"
import { buildTfrfBox, buildTfxdBox, insertBoxesIntoTraf, parsePsshBoxContents, psshContentsOffset, removeIsobmffBoxes, type SmoothFragmentTiming } from "mediabunny"
import type { IndexedRendition, IndexedSegment, SegmentIndex } from "./Engine.ts"

/** MS-SSTR 2.2.2.1: the TimeScale a manifest states when it states none, 100 ns ticks. */
const SMOOTH_TIMESCALE = 10_000_000

const PLAYREADY_GUID = SYSTEM_ID.playready.toUpperCase()

const START_CODE = "00000001"

/** MS-SSTR 2.2.2.5: an audio QualityLevel's AudioTag, the WAVEFORMATEX format tag of its codec. */
const AUDIO = [
  { prefix: "mp4a.40", fourCC: "AACL", tag: 255 },
  { prefix: "ec-3", fourCC: "EC-3", tag: 65_534 },
  { prefix: "ac-3", fourCC: "AC-3", tag: 8192 }
] as const

const VIDEO = [
  { prefix: "avc1", fourCC: "H264" },
  { prefix: "avc3", fourCC: "AVC1" },
  { prefix: "hvc1", fourCC: "HVC1" },
  { prefix: "hev1", fourCC: "HEV1" }
] as const

/** One StreamIndex: a kind, or one audio language, under the name its fragment URLs carry. */
interface SmoothTrack {
  readonly name: string
  readonly kind: "video" | "audio"
  readonly renditions: ReadonlyArray<IndexedRendition>
}

/** The fragment a `QualityLevels(<bitrate>)/Fragments(<name>=<time>)` path asks for, `time` in `SMOOTH_TIMESCALE` ticks. */
export interface SmoothFragment {
  readonly name: string
  readonly bitrate: number
  readonly time: number
}

export interface SmoothLive {
  /** Seconds of the window a player may seek back through. */
  readonly dvrWindow: number
}

/**
 * How many fragments ahead a live fragment's `tfrf` names, as IIS's default. A live fragment is listed and
 * served only once those after it are written, so its bytes never change.
 */
export const LOOKAHEAD_FRAGMENTS = 2

const lookaheadOf = (live: boolean) => (live ? LOOKAHEAD_FRAGMENTS : 0)

/** Where a stream's MSS presentation sits, as MediaPackage names it: `<stream>/index.ism/Manifest`. */
export const SMOOTH_PRESENTATION = "index.ism"

/**
 * The paths of an MSS presentation under `SMOOTH_PRESENTATION`: its client manifest, and each fragment as the manifest's
 * `Url` template names it and the origin reads it back.
 */
export const SMOOTH_FILE = {
  manifest: "Manifest",
  url: (name: string) => `QualityLevels({bitrate})/Fragments(${name}={start time})`,
  qualityLevelOf: /^QualityLevels\((\d+)\)$/,
  fragmentOf: /^Fragments\(([A-Za-z0-9_-]+)=(\d+)\)$/
} as const

export const SMOOTH_MANIFEST = `${SMOOTH_PRESENTATION}/${SMOOTH_FILE.manifest}`

/** MSS's manifest layout where a stream states none. */
export const SMOOTH_LAYOUT: SmoothLayout = "compact"

/** What an MSS fragment carries of a CMAF segment: its `moof` and `mdat`, these boxes dropped. */
export const NOT_IN_FRAGMENT = ["styp", "sidx", "emsg", "prft"]

const ticksOf = (seconds: number) => Math.round(seconds * SMOOTH_TIMESCALE)

const escaped = (value: string) => value.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`)

const element = (name: string, attributes: ReadonlyArray<readonly [string, string | number | null | undefined]>, children: ReadonlyArray<string>) => {
  const stated = attributes.flatMap(([key, value]) => (value === null || value === undefined ? [] : [` ${key}="${escaped(String(value))}"`])).join("")
  return children.length === 0 ? `<${name}${stated}/>` : `<${name}${stated}>${children.join("")}</${name}>`
}

const smoothTracksOf = (index: SegmentIndex): ReadonlyArray<SmoothTrack> => {
  const video = index.renditions.filter(({ kind }) => kind === "video")
  const audio = index.renditions.filter(({ kind }) => kind === "audio")
  const languages = [...new Set(audio.map(({ language }) => language))]
  return [
    ...(video.length === 0 ? [] : [{ name: "video", kind: "video" as const, renditions: video }]),
    ...languages.map((language) => ({
      name: languages.length === 1 || language === null ? "audio" : `audio_${language}`,
      kind: "audio" as const,
      renditions: audio.filter((rendition) => rendition.language === language)
    }))
  ]
}

const timingOf = ({ start, duration }: IndexedSegment): SmoothFragmentTiming => ({ time: ticksOf(start), duration: ticksOf(start + duration) - ticksOf(start) })

const withheld = (index: SegmentIndex, lookahead: number): SegmentIndex => ({
  ...index,
  renditions: index.renditions.map((rendition) => ({ ...rendition, segments: rendition.segments.slice(0, rendition.segments.length - lookahead) }))
})

const startsOf = ({ segments }: IndexedRendition) => [...segments.map(({ start }) => ticksOf(start)), ticksOf(segments.at(-1)!.start + segments.at(-1)!.duration)]

/**
 * MediaPackage's MSS `ManifestLayout`: `compact` joins each run of equal durations into one `c` with an `r`, the first
 * stating its `t`; `full` states every chunk's `t` and `d` (MS-SSTR 2.2.2.6).
 */
export type SmoothLayout = "full" | "compact"

const chunksOf = (edges: ReadonlyArray<number>, layout: SmoothLayout) => {
  const durations = edges.slice(1).map((edge, at) => edge - edges[at]!)
  if (layout === "full") return durations.map((d, at) => element("c", [["t", edges[at]!], ["d", d]], []))
  const runs: Array<{ readonly d: number; r: number }> = []
  for (const d of durations) {
    const last = runs.at(-1)
    if (last?.d === d) last.r += 1
    else runs.push({ d, r: 1 })
  }
  return runs.map(({ d, r }, at) => element("c", [...(at === 0 ? [["t", edges[0]!] as const] : []), ["d", d], ...(r > 1 ? [["r", r] as const] : [])], []))
}

const fourCCOf = (rendition: IndexedRendition) => {
  const codecs = rendition.codecs === null ? "" : rendition.codecs
  const table: ReadonlyArray<{ readonly prefix: string; readonly fourCC: string }> = rendition.kind === "video" ? VIDEO : AUDIO
  return table.find(({ prefix }) => codecs.startsWith(prefix))?.fourCC
}

/** Each SPS, then each PPS, from an `avcC` (ISO/IEC 14496-15 5.3.3.1), behind Annex B start codes. */
const avcParameterSetsOf = (record: Uint8Array) => {
  const sets: Array<string> = []
  let at = 5
  const take = (count: number) => {
    for (let n = 0; n < count; n++) {
      const size = (record[at]! << 8) | record[at + 1]!
      sets.push(hexOf(record.subarray(at + 2, at + 2 + size)))
      at += 2 + size
    }
  }
  take(record[at++]! & 0x1f)
  take(record[at++]!)
  return sets
}

/** Every VPS, SPS and PPS array of an `hvcC` (ISO/IEC 14496-15 8.3.3.1), in its order. */
const hevcParameterSetsOf = (record: Uint8Array) => {
  const sets: Array<string> = []
  let at = 23
  for (let array = 0; array < record[22]!; array++) {
    const count = (record[at + 1]! << 8) | record[at + 2]!
    at += 3
    for (let n = 0; n < count; n++) {
      const size = (record[at]! << 8) | record[at + 1]!
      sets.push(hexOf(record.subarray(at + 2, at + 2 + size)))
      at += 2 + size
    }
  }
  return sets
}

/**
 * MS-SSTR 2.2.2.5: CodecPrivateData from the init's decoder description — a video rendition's parameter sets
 * behind start codes, an audio rendition's own record (AudioSpecificConfig for AAC) in hex.
 */
export const codecPrivateDataOf = (rendition: IndexedRendition, description: Uint8Array | null) => {
  if (description === null) return ""
  if (rendition.kind === "audio") return hexOf(description)
  const hevc = rendition.codecs !== null && /^(hvc1|hev1)/.test(rendition.codecs)
  const sets = hevc ? hevcParameterSetsOf(description) : avcParameterSetsOf(description)
  return sets.map((set) => `${START_CODE}${set}`).join("").toUpperCase()
}

/** The PlayReady Object a PlayReady PSSH carries, which MSS states as its ProtectionHeader. */
const playReadyObjectOf = (protection: Protection) => {
  const system = protection.systems.find(({ uuid }) => uuid === SYSTEM_ID.playready)
  if (system?.pssh === undefined) return undefined
  return base64Of(parsePsshBoxContents(system.pssh.subarray(psshContentsOffset(system.pssh))).data)
}

const refusalsOf = (tracks: ReadonlyArray<SmoothTrack>, protection: Protection | undefined) => {
  const refusals: Array<string> = []
  if (protection !== undefined && protection.scheme !== "cenc") refusals.push(`MSS is encrypted under cenc only, not ${protection.scheme}`)
  if (protection?.audio !== undefined) refusals.push("MSS states one ProtectionHeader for every track, so its audio cannot be under a key of its own")
  if (protection?.rotation !== undefined) refusals.push("MSS states one ProtectionHeader for the whole presentation, so its key cannot rotate")
  if (protection !== undefined && playReadyObjectOf(protection) === undefined) refusals.push("MSS signals only PlayReady, and the stream's protection carries no PlayReady PSSH")
  for (const { name, renditions } of tracks) {
    for (const rendition of renditions) {
      if (rendition.audio !== undefined) refusals.push(`${rendition.id} carries its audio in its video segments, which a StreamIndex cannot state`)
      if (fourCCOf(rendition) === undefined) refusals.push(`${rendition.id}'s codec ${rendition.codecs} has no MSS FourCC`)
      if (rendition.segments.length === 0) refusals.push(`${rendition.id} lists no segment`)
    }
    const bitrates = renditions.map(({ bandwidth }) => bandwidth)
    if (new Set(bitrates).size !== bitrates.length) refusals.push(`${name}'s renditions share a bitrate, which is what a fragment URL names one by`)
    const [first, ...rest] = renditions.filter(({ segments }) => segments.length > 0)
    const edges = first === undefined ? "" : startsOf(first).join(",")
    if (rest.some((rendition) => startsOf(rendition).join(",") !== edges)) refusals.push(`${name}'s renditions are cut at different times, and a StreamIndex states one timeline`)
  }
  return refusals
}

const qualityLevelOf = (rendition: IndexedRendition, at: number, privates: ReadonlyMap<string, string>) => {
  const common = [["Index", at], ["Bitrate", rendition.bandwidth], ["FourCC", fourCCOf(rendition)!], ["CodecPrivateData", privates.get(rendition.id)!]] as const
  if (rendition.kind === "video") return element("QualityLevel", [...common, ["MaxWidth", rendition.width], ["MaxHeight", rendition.height]], [])
  return element("QualityLevel", [
    ...common,
    ["SamplingRate", rendition.sampleRate],
    ["Channels", rendition.channels],
    ["BitsPerSample", 16],
    ["PacketSize", 4],
    ["AudioTag", AUDIO.find(({ fourCC }) => fourCC === fourCCOf(rendition))!.tag]
  ], [])
}

const largestOf = (values: ReadonlyArray<number | null>) => {
  const known = values.filter((value) => value !== null)
  return known.length === 0 ? null : Math.max(...known)
}

const streamIndexOf = ({ kind, name, renditions }: SmoothTrack, privates: ReadonlyMap<string, string>, layout: SmoothLayout) => {
  const edges = startsOf(renditions[0]!)
  const sized = kind === "video"
    ? [["MaxWidth", largestOf(renditions.map(({ width }) => width))], ["MaxHeight", largestOf(renditions.map(({ height }) => height))]] as const
    : []
  const language = renditions[0]!.language
  return element("StreamIndex", [
    ["Type", kind],
    ["Name", name],
    ...(language === null ? [] : [["Language", language] as const]),
    ["Chunks", edges.length - 1],
    ["QualityLevels", renditions.length],
    ["Url", SMOOTH_FILE.url(name)],
    ...sized
  ], [...renditions.map((rendition, at) => qualityLevelOf(rendition, at, privates)), ...chunksOf(edges, layout)])
}

/**
 * An MSS client manifest (MS-SSTR 2.2.2) of the index: one StreamIndex per kind and audio language, each
 * rendition a QualityLevel, every timeline in `SMOOTH_TIMESCALE` ticks. `privates` is each rendition's
 * CodecPrivateData. Refused with every reason when MSS cannot state the stream.
 */
export const smoothManifestOf = (
  index: SegmentIndex,
  privates: ReadonlyMap<string, string>,
  protection: Protection | undefined,
  live: SmoothLive | undefined,
  layout: SmoothLayout
): Result<string, ReadonlyArray<string>> => {
  const tracks = smoothTracksOf(withheld(index, lookaheadOf(live !== undefined)))
  const refusals = refusalsOf(tracks, protection)
  if (refusals.length > 0) return { ok: false, error: refusals }
  const ends = tracks.map(({ renditions }) => startsOf(renditions[0]!).at(-1)!)
  const timing = live === undefined
    ? [["Duration", Math.max(0, ...ends)]] as const
    : [["Duration", 0], ["IsLive", "TRUE"], ["LookAheadFragmentCount", LOOKAHEAD_FRAGMENTS], ["DVRWindowLength", ticksOf(live.dvrWindow)]] as const
  const header = protection === undefined
    ? []
    : [element("Protection", [], [`<ProtectionHeader SystemID="${PLAYREADY_GUID}">${playReadyObjectOf(protection)!}</ProtectionHeader>`])]
  return { ok: true, value: `<?xml version="1.0" encoding="UTF-8"?>\n${element("SmoothStreamingMedia", [
    ["MajorVersion", 2],
    ["MinorVersion", 2],
    ["TimeScale", SMOOTH_TIMESCALE],
    ...timing
  ], [...tracks.map((track) => streamIndexOf(track, privates, layout)), ...header])}\n` }
}

/**
 * The rendition and segment a fragment URL names, with its timing and, live, the `LOOKAHEAD_FRAGMENTS` after it, or
 * `undefined` when no QualityLevel or chunk is at it or fewer than those follow it.
 */
export const smoothSegmentOf = (index: SegmentIndex, { bitrate, name, time }: SmoothFragment, live: boolean) => {
  const lookahead = lookaheadOf(live)
  const rendition = smoothTracksOf(index).find((track) => track.name === name)?.renditions.find(({ bandwidth }) => bandwidth === bitrate)
  const at = rendition === undefined ? -1 : rendition.segments.findIndex(({ start }) => ticksOf(start) === time)
  if (rendition === undefined || at === -1 || at + lookahead >= rendition.segments.length) return undefined
  const segment = rendition.segments[at]!
  return {
    rendition: rendition.id,
    n: segment.n,
    trackId: rendition.trackId,
    timing: timingOf(segment),
    following: rendition.segments.slice(at + 1, at + 1 + lookahead).map(timingOf)
  }
}

/**
 * A segment as an MSS fragment: its `moof` and `mdat` and none of `NOT_IN_FRAGMENT`, and in the `traf`
 * of `trackId` a `tfxd` of `timing` and, when `following` names any, a `tfrf` of them.
 */
export const smoothFragmentOf = (segment: Uint8Array, trackId: number, timing: SmoothFragmentTiming, following: ReadonlyArray<SmoothFragmentTiming>): Uint8Array =>
  insertBoxesIntoTraf(removeIsobmffBoxes(segment, NOT_IN_FRAGMENT), trackId, [buildTfxdBox(timing), ...(following.length === 0 ? [] : [buildTfrfBox([...following])])])
