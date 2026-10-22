import { parseHlsPlaylist, type SegmentPart } from "mediabunny"
import { type Directive, reloadStateOf } from "beeframe/http/Reload"
import type { Protection } from "beeframe/packager/drm/Domain"
import type { IndexedRendition, SegmentIndex } from "beeframe/packager/Engine"
import { hlsMediaOf, type MediaPlaylistOptions, type Naming } from "beeframe/packager/Manifest"
import { AD_MARKERS } from "beeframe/packager/Markers"
import type { SubtitleTrack } from "beeframe/packager/Subtitles"
import { playlistsIn } from "beeframe/breaks/Hls"

/** The wall-clock instant a bundle's timeline starts at, in epoch seconds: its VOD playlists date their first segment there. */
export const BUNDLE_EPOCH = Date.UTC(2024, 0, 1) / 1000

export const Manifests = { hls: "master.m3u8", dash: "master.mpd" } as const

/** The names a bundle's files are written under: one number per rendition, audio first. `bundleFileOf` reads one back. */
export const BUNDLE_NAMING: Naming = {
  playlist: (rendition) => `playlist-${rendition}.m3u8`,
  iFrames: (rendition) => `iframes-${rendition}.m3u8`,
  init: (rendition) => `init-${rendition}.m4s`,
  segment: (rendition, n, extension) => `segment-${rendition}-${n}.${extension}`,
  part: (rendition, n, part) => `segment-${rendition}-${n}.${part}.ts`,
  sheet: (track, n) => `sheet-${track}-${n}.jpg`
}

export type BundleFile =
  | { readonly kind: "playlist" | "init"; readonly rendition: string }
  | { readonly kind: "segment"; readonly rendition: string; readonly n: number; readonly extension: "m4s" | "ts" | "vtt" }

const BUNDLE_FILE = /^(?:playlist-(\d+)\.m3u8|init-(\d+)\.m4s|segment-(\d+)-(\d+)\.(m4s|ts|vtt))$/

/** A file name `BUNDLE_NAMING` writes, read back; `undefined` for any other name, a path among them. */
export const bundleFileOf = (name: string): BundleFile | undefined => {
  const match = BUNDLE_FILE.exec(name)
  if (match === null) return undefined
  const [, playlist, init, rendition, n, extension] = match
  if (playlist !== undefined) return { kind: "playlist", rendition: playlist }
  if (init !== undefined) return { kind: "init", rendition: init }
  return { kind: "segment", rendition: rendition!, n: Number(n), extension: extension === "ts" || extension === "vtt" ? extension : "m4s" }
}

export interface MediaFile {
  readonly bytes: Uint8Array
  readonly etag: string
}

export interface Bundle {
  readonly files: ReadonlyMap<string, MediaFile>
  /** The parts each segment file was written in, by file name; empty unless low latency. */
  readonly parts: ReadonlyMap<string, ReadonlyArray<SegmentPart>>
  /** ClearKey `kid -> key` in lowercase hex, as shaka's `drm.clearKeys` takes it; empty unless ClearKey. */
  readonly clearKeys: Readonly<Record<string, string>>
  /** The target segment duration, which is also the key-frame interval, and the part target; `partSeconds` is `null` unless low latency. */
  readonly cadence: Cadence
  /** What every file was written from: the engine's index of the sources, its protection and the subtitle track. */
  readonly index: SegmentIndex
  readonly protection: Protection | undefined
  readonly subtitles: SubtitleTrack | undefined
}

export interface Cadence {
  readonly segmentSeconds: number
  readonly partSeconds: number | null
}

/** What a bundle is packaged as: the fields of a scenario's stream `bundleOf` reads, which spec's `GeneratedSource` satisfies. */
export interface BundleSpec {
  readonly audio: "demuxed" | "muxed" | "video-only" | "audio-only"
  readonly container: "cmaf" | "ts"
  readonly addressing: "segmented" | "byterange-indexed" | "byterange-listed"
  readonly drm: BundleDrm | null
  readonly subtitles: "webvtt" | "ttml" | "cea608" | null
  readonly segmentSeconds: number
  readonly live: { readonly lowLatency: boolean; readonly partSeconds: number } | null
}

export interface BundleDrm {
  readonly system: "clearkey" | "widevine" | "playready" | "fairplay"
  readonly scheme: "cenc" | "cbcs"
  readonly keys: "single" | "per-track" | "rotating"
}

/** DASH carries fragmented MP4, so a transport-stream bundle has no MPD and plays in HLS alone. */
export const offersDash = (stream: Pick<BundleSpec, "container">): boolean => stream.container === "cmaf"

export const NO_DASH_REASON = "DASH carries fragmented MP4, so an MPEG-TS stream offers no MPD"

/** What of a stream's `live` its bundle is written from: whether it is cut in parts, and how long each is; the rest is the clock's. */
export const bundledLiveOf = (live: BundleSpec["live"]) => {
  if (live === null) return null
  return live.lowLatency ? { lowLatency: true, partSeconds: live.partSeconds } : { lowLatency: false }
}

export const cadenceOf = (stream: BundleSpec): Cadence => ({
  segmentSeconds: stream.segmentSeconds,
  partSeconds: stream.live?.lowLatency === true ? stream.live.partSeconds : null
})

/** A bundle rendition's media playlist, under `BUNDLE_NAMING` with the bundle's ad markers and no rendition reports. */
export const bundleMediaOf = (
  index: SegmentIndex,
  rendition: IndexedRendition,
  options: Omit<MediaPlaylistOptions, "naming" | "markers" | "reports" | "start">
) => hlsMediaOf(index, rendition, { ...options, naming: BUNDLE_NAMING, markers: AD_MARKERS, reports: [], start: null })

export const textOf = (bundle: Bundle, name: string): string => new TextDecoder().decode(bundle.files.get(name)?.bytes)

const assetByBundle = new WeakMap<Bundle, ReturnType<typeof assetOf>>()

const assetOf = (bundle: Bundle) => ({
  manifest: (format: "hls" | "dash") => textOf(bundle, format === "hls" ? Manifests.hls : Manifests.dash),
  textAt: (name: string) => textOf(bundle, name),
  idOf: (uri: string) => {
    const file = bundleFileOf(uri.slice(uri.lastIndexOf("/") + 1))
    if (file?.kind !== "playlist") throw new Error(`${uri} is not a playlist bundleOf names`)
    return file.rendition
  },
  initOf: (id: string) => bundle.files.get(BUNDLE_NAMING.init(id, undefined))?.bytes ?? null
})

/**
 * A bundle read as `beeframe/studio/manifest/Clips`' `AdAsset`, structurally, under the naming `bundleOf` writes; a
 * transport-stream bundle has no MPD, so its `dash` reads empty. One asset per bundle: readers memoise on its identity.
 */
export const bundleAsset = (bundle: Bundle) => {
  const known = assetByBundle.get(bundle)
  if (known !== undefined) return known
  const asset = assetOf(bundle)
  assetByBundle.set(bundle, asset)
  return asset
}

const mediaPlaylistOf = (text: string) => {
  const playlist = parseHlsPlaylist(text)
  return playlist.kind === "media" ? playlist : { mediaSequence: 0, segments: [], trailingParts: [], partTarget: null }
}

const segmentsByBundle = new WeakMap<Bundle, Readonly<Record<"video" | "audio", ReadonlyArray<ReadonlyArray<string>>>>>()

/** `[n - 1]` holds segment n of every rendition of the track. A single-file layout has one entry: the file. */
export const segmentsOf = (bundle: Bundle, track: "video" | "audio"): ReadonlyArray<ReadonlyArray<string>> => {
  let cached = segmentsByBundle.get(bundle)
  if (cached === undefined) {
    cached = { video: segmentsIn(bundle, "video"), audio: segmentsIn(bundle, "audio") }
    segmentsByBundle.set(bundle, cached)
  }
  return cached[track]
}

const segmentsIn = (bundle: Bundle, track: "video" | "audio") => {
  const byNumber: Array<Array<string>> = []
  for (const playlist of playlistsIn(textOf(bundle, Manifests.hls), track)) {
    const uris = [...new Set(mediaPlaylistOf(textOf(bundle, playlist)).segments.map((segment) => segment.uri))]
    uris.forEach((uri, index) => (byNumber[index] ??= []).push(uri))
  }
  return byNumber
}

/** RFC 8216bis 6.2.5.2 against a playlist already written, for a client reading one rather than a server holding its numbers. */
export const reloadState = (playlist: string, directive: Directive, partCount: number): "ready" | "wait" | "too-far" => {
  const { mediaSequence, partTarget, segments, trailingParts } = mediaPlaylistOf(playlist)
  return reloadStateOf({ mediaSequence, segments: segments.length, trailingParts: trailingParts.length, partTarget }, directive, partCount)
}
