import { decodedUri } from "beeframe/base/Uri"
import { fileOf } from "beeframe/breaks/Url"
import { MEDIA_TYPES } from "beeframe/http/MediaType"
import { FILE, MANIFESTS } from "../Manifest.ts"

/** A request for a stream: its name, and the path under it. */
export interface Route {
  readonly name: string
  readonly path: string
}

export const NAME_MAX = 255

/** @internal */
export const hasControl = (text: string) =>
  text.split("").some((character) => {
    const code = character.charCodeAt(0)
    return code < 0x20 || (code >= 0x7f && code < 0xa0)
  })


/** The name reaches the host's own lookup, so a part that is empty, a traversal or carries a separator is no name. */
const inside = (part: string) =>
  part !== "" && part !== "." && part !== ".." && part.length <= NAME_MAX && !/[/\\]/.test(part) && !hasControl(part)

/**
 * The stream a request path names as `/<name>/<path>`, and the path under it, query and all. The path
 * starts at the stream name: a host serving streams under a prefix strips it in its own router.
 */
export const routeOf = (url: string): Route | undefined => {
  const addressed = url.split(/[?#]/)[0]!
  const at = addressed.indexOf("/", 1)
  if (!addressed.startsWith("/") || at === -1) return undefined
  const name = decodedUri(addressed.slice(1, at))
  return name !== undefined && inside(name) ? { name, path: url.slice(at + 1) } : undefined
}

/**
 * The extensions a streaming file may carry: manifests, inits, segments, keys, captions and sheets this
 * origin writes, and what a publisher or an upstream packages itself. Anything else is refused before a
 * stream is looked up, so a guessed path never costs the host's catalogue a lookup.
 */
const STREAMING = new Set(["m3u8", "mpd", "mp4", "m4s", "m4a", "m4v", "cmfv", "cmfa", "cmft", "ts", "aac", "ac3", "ec3", "mp3", "vtt", "webvtt", "ttml", "key", "jpg", "jpeg", "png"])

/** @internal */
export const isStreamingFile = (path: string): boolean => {
  if (smoothFileOf(path) !== undefined) return true
  const file = fileOf(path)
  const name = file.slice(file.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 && STREAMING.has(name.slice(dot + 1).toLowerCase())
}

/** @internal */
export type RequestedFile =
  | { readonly kind: "master" }
  | { readonly kind: "mpd" }
  | { readonly kind: "media"; readonly rendition: string }
  /** A video rendition's `EXT-X-I-FRAMES-ONLY` playlist, which only a stream stating `iFrames` lists. */
  | { readonly kind: "iframes"; readonly rendition: string }
  /** `period` is the segment a Period with an init of its own opens at, `init.<n>.mp4`; `undefined` is `init.mp4`. */
  | { readonly kind: "init"; readonly rendition: string; readonly period: number | undefined }
  | { readonly kind: "segment"; readonly rendition: string; readonly n: number }
  /** The CMAF segment a `$Time$` template names by `time`, its `S@t`: the sample time it starts at, in its own timescale. */
  | { readonly kind: "timed"; readonly rendition: string; readonly time: number }
  /** Segment `n` remuxed into MPEG-TS, which only a stream stating `segments: "ts"` lists. */
  | { readonly kind: "ts"; readonly rendition: string; readonly n: number }
  /** Part `part` of segment `n` remuxed into MPEG-TS, counted from 0: what a TS playlist's `EXT-X-PART` names. */
  | { readonly kind: "tsPart"; readonly rendition: string; readonly n: number; readonly part: number }
  /** WebVTT segment `n` of the subtitle track. */
  | { readonly kind: "vtt"; readonly rendition: string; readonly n: number }
  /** One trick-play sheet, numbered from 1. `track` is the thumbnail id, not a rendition. */
  | { readonly kind: "sheet"; readonly track: string; readonly n: number }

/** @internal */
export type MediaFile = Extract<RequestedFile, { readonly kind: "segment" | "ts" }>

/**
 * The watermarking entry point an edge reads to learn which variant a segment carries, and the sub-path
 * each variant's media sits under: ETSI TS 104 002 5.5.4.1 gives an A/B origin three entry points,
 * `/pathname/WMPaceInfo/filename` and one `/pathname/<subPath>/filename` per variant, so a variant is a path
 * dimension, not a rendition and not a stream.
 * @internal
 */
export const WM_PACE_INFO = "WMPaceInfo"

/** @internal */
export interface UnderVariant {
  /** The variant's sub-path; `""` when the request named none and so requests the neutral content. */
  readonly variant: string
  /** Whether the request is for the `WMPaceInfo` entry point rather than a variant's media. */
  readonly pace: boolean
  readonly path: string
}

/**
 * A variant sub-path off the front of a path, read before the rendition. An
 * unknown head is left in place, so a deployment that publishes no variants addresses exactly the paths
 * it did before.
 * @internal
 */
export const underVariant = (path: string, known: ReadonlySet<string>): UnderVariant => {
  const at = path.indexOf("/")
  if (at <= 0) return { variant: "", pace: false, path }
  const head = path.slice(0, at)
  if (head === WM_PACE_INFO) return { variant: "", pace: true, path: path.slice(at + 1) }
  return known.has(head) ? { variant: head, pace: false, path: path.slice(at + 1) } : { variant: "", pace: false, path }
}

const TS = FILE.segmentOf("ts")
const VTT = FILE.segmentOf("vtt")
const CMAF = FILE.segmentOf("m4s")

/**
 * What a path under a stream requests, as `SERVE_NAMING` writes it. `.ts` segments and parts exist only where
 * the stream's HLS lists MPEG-TS.
 *
 * @internal
 */
export const requestedFileOf = (path: string, ts: boolean): RequestedFile | undefined => {
  const parts = fileOf(path).split("/")
  if (parts.length === 1) {
    if (parts[0] === MANIFESTS.hls) return { kind: "master" }
    return parts[0] === MANIFESTS.dash ? { kind: "mpd" } : undefined
  }
  if (parts.length !== 2) return undefined
  const [rendition, file] = parts
  if (rendition === undefined || rendition === "" || file === undefined) return undefined
  if (file === FILE.playlist) return { kind: "media", rendition }
  if (file === FILE.iFrames) return { kind: "iframes", rendition }
  if (file === FILE.init(undefined)) return { kind: "init", rendition, period: undefined }
  const periodInit = FILE.periodInit.exec(file)
  if (periodInit !== null) return { kind: "init", rendition, period: Number(periodInit[1]) }
  const sheet = FILE.sheetOf.exec(file)
  if (sheet !== null) return { kind: "sheet", track: rendition, n: Number(sheet[1]) }
  const part = ts ? FILE.partOf.exec(file) : null
  if (part !== null) return { kind: "tsPart", rendition, n: Number(part[1]), part: Number(part[2]) }
  const segment = ts ? TS.exec(file) : null
  if (segment !== null) return { kind: "ts", rendition, n: Number(segment[1]) }
  const vtt = VTT.exec(file)
  if (vtt !== null) return { kind: "vtt", rendition, n: Number(vtt[1]) }
  const timed = FILE.timedOf.exec(file)
  if (timed !== null) return { kind: "timed", rendition, time: Number(timed[1]) }
  const cmaf = CMAF.exec(file)
  return cmaf === null ? undefined : { kind: "segment", rendition, n: Number(cmaf[1]) }
}

/**
 * Which manifest a document request names. `media` requests one rendition's playlist, not a document.
 *
 * @internal
 */
export const MANIFEST_FORMAT = {
  master: "hls",
  mpd: "dash"
} as const

/** @internal */
export const CONTENT_TYPE = {
  master: MEDIA_TYPES.m3u8,
  media: MEDIA_TYPES.m3u8,
  iframes: MEDIA_TYPES.m3u8,
  mpd: MEDIA_TYPES.mpd,
  init: MEDIA_TYPES.mp4,
  segment: MEDIA_TYPES.m4s,
  timed: MEDIA_TYPES.m4s,
  ts: MEDIA_TYPES.ts,
  tsPart: MEDIA_TYPES.ts,
  vtt: MEDIA_TYPES.vtt
} as const

/** Where a stream's MSS presentation sits, as MediaPackage names it: `<stream>/index.ism/Manifest`. */
const SMOOTH_PRESENTATION = "index.ism"

/** @internal */
export type SmoothFile =
  | { readonly kind: "manifest" }
  | { readonly kind: "fragment"; readonly name: string; readonly bitrate: number; readonly time: number }

/**
 * What a path under `index.ism/` requests: the client `Manifest`, or `QualityLevels(<bitrate>)/Fragments(<name>=<time>)`.
 *
 * @internal
 */
export const smoothFileOf = (path: string): SmoothFile | undefined => {
  const parts = fileOf(path).split("/")
  if (parts[0] !== SMOOTH_PRESENTATION) return undefined
  if (parts.length === 2 && parts[1] === "Manifest") return { kind: "manifest" }
  const level = parts.length === 3 ? /^QualityLevels\((\d+)\)$/.exec(parts[1]!) : null
  const fragment = level === null ? null : /^Fragments\(([A-Za-z0-9_-]+)=(\d+)\)$/.exec(parts[2]!)
  if (level === null || fragment === null) return undefined
  return { kind: "fragment", name: fragment[1]!, bitrate: Number(level[1]), time: Number(fragment[2]) }
}

/** @internal */
export const SMOOTH_CONTENT_TYPE = { manifest: "application/vnd.ms-sstr+xml", fragment: "video/mp4" } as const
