import { sum } from "beeframe/base/Numbers"
import { mediaTypeOf, UNKNOWN_MEDIA_TYPE } from "beeframe/http/MediaType"
import { type ByteRange, contentRangeOf } from "beeframe/http/Range"
import type { SegmentPart } from "mediabunny"
import { BUNDLE_EPOCH } from "beeframe/studio/livesim/Bundle"
import { segmentIdOf } from "beeframe/studio/manifest/Segments"
import { ASSET_LIST, INTERSTITIAL_PATH } from "beeframe/studio/manifest/Paths"
import type { Infer } from "beeframe/schema/Schema"
import { FAULTS, type Fault, refusedWith, type Track, TRACKS } from "beeframe/spec/media/Spec"
import { formatOfFile } from "beeframe/spec/scenarios/Domain"

type TrackName = Infer<typeof Track>

export const contentTypeOf = (file: string): string => mediaTypeOf(file) ?? UNKNOWN_MEDIA_TYPE

/** @internal */
export const playlistTypeOf = (format: "hls" | "dash" | null): string => {
  if (format === null) return UNKNOWN_MEDIA_TYPE
  return contentTypeOf(format === "dash" ? ".mpd" : ".m3u8")
}

/** Segment n's files by track: a generated bundle lists them in order, a proxied run keys them by n. */
export type Segments = Readonly<Record<TrackName, ReadonlyArray<ReadonlyArray<string>> | ReadonlyMap<number, ReadonlyArray<string>>>>

const segmentAt = (segments: Segments[TrackName], n: number) => ("size" in segments ? segments.get(n) : segments[n - 1])

export const unknownSegment = (faults: ReadonlyArray<Fault>, segments: Segments): string | null => {
  for (const fault of faults) {
    if (!("segment" in fault) || fault.segment === undefined) continue
    const listed = segments[fault.track]
    const count = "size" in listed ? listed.size : listed.length
    if (fault.segment > count) {
      return `The ${fault.kind} fault names ${fault.track} segment ${fault.segment}, but this stream has ${count}` +
        (count === 1 ? " (a byterange stream is one file; use addressing: segmented)." : ".")
    }
  }
  return null
}

export interface Plan {
  readonly faults: ReadonlyArray<Fault>
  readonly segment: Partial<Record<TrackName, number>>
  readonly status: number | null
  readonly truncate: boolean
  /** The segment's samples are served stating their decode times as their presentation times. */
  readonly decodeOrder: boolean
  readonly delayMs: number
  readonly ignoreRange: boolean
  readonly omitLength: boolean
  /** An interstitial asset list served as this document instead. */
  readonly assetList: "malformed" | "empty" | null
  /** `init-mismatch`, which a generated video playlist applies from its `segment` on; `null` without one. */
  readonly initMismatch: Extract<Fault, { readonly kind: "init-mismatch" }> | null
}

const ASSET_LISTS = { "interstitial-list-malformed": "malformed", "interstitial-list-empty": "empty" } as const

const assetListOf = (applied: ReadonlyArray<Fault>): Plan["assetList"] => {
  const listed = applied.find((fault): fault is Extract<Fault, { readonly kind: keyof typeof ASSET_LISTS }> => fault.kind in ASSET_LISTS)
  return listed === undefined ? null : ASSET_LISTS[listed.kind]
}

const listedIn = (names: ReadonlyArray<string> | undefined, file: string, range: string | undefined) =>
  names !== undefined && (names.includes(file) || (range !== undefined && names.includes(segmentIdOf(file, range))))

type Listing = Segments[TrackName]

/** Each name's first segment and where in the listing it first appears, so a lookup keeps a scan's first match. */
const indexes = new WeakMap<Listing, ReadonlyMap<string, readonly [n: number, at: number]>>()

const indexOf = (listed: Listing) => {
  let index = indexes.get(listed)
  if (index === undefined) {
    const built = new Map<string, readonly [number, number]>()
    const entries = "size" in listed ? [...listed] : listed.map((names, at) => [at + 1, names] as const)
    entries.forEach(([n, names], at) => {
      for (const name of names) if (!built.has(name)) built.set(name, [n, at])
    })
    index = built
    indexes.set(listed, index)
  }
  return index
}

const segmentOf = (segments: Segments, file: string, range: string | undefined) => {
  const found: Partial<Record<TrackName, number>> = {}
  for (const track of TRACKS) {
    const index = indexOf(segments[track])
    const [whole, ranged] = [index.get(file), range === undefined ? undefined : index.get(segmentIdOf(file, range))]
    const first = whole === undefined || (ranged !== undefined && ranged[1] < whole[1]) ? ranged : whole
    if (first !== undefined) found[track] = first[0]
  }
  return found
}

/** An interstitial list fault responds 200 with a different document, so it hits the list itself and nothing else of the asset. */
const hits = (fault: Fault, file: string, segments: Segments, range: string | undefined): boolean => {
  const listed = (names: ReadonlyArray<string> | undefined) => listedIn(names, file, range)
  switch (fault.kind) {
    case "status":
    case "truncate":
    case "decode-order":
    case "drop-segment":
    case "gap":
    case "missing-segment":
      return listed(segmentAt(segments[fault.track], fault.segment))
    case "stale-playlist":
    case "sequence-shift":
    case "hide-discontinuity":
    case "extinf":
    case "endlist-early":
    case "endlist-remove":
    case "scte35-bad-crc":
    case "scte35-pts-wrap":
    case "init-mismatch":
      return false
    case "delay":
      return fault.segment === undefined
        ? [...segments[fault.track].values()].some(listed)
        : listed(segmentAt(segments[fault.track], fault.segment))
    case "interstitial-asset":
      return file.startsWith(INTERSTITIAL_PATH)
    case "interstitial-list-malformed":
    case "interstitial-list-empty":
      return file.startsWith(INTERSTITIAL_PATH) && file.endsWith(ASSET_LIST)
    case "ignore-range":
    case "omit-length":
      return formatOfFile(file) === null
  }
}

/**
 * Faults apply to the bundle file served, so a live window's renamed segments carry their source's fault. A segment listed
 * as a byte range of a file is hit by a request for exactly that range.
 */
export const planOf = (faults: ReadonlyArray<Fault>, file: string, segments: Segments, range: string | undefined): Plan => {
  const applied = faults.filter((fault) => hits(fault, file, segments, range) && (fault.kind !== "ignore-range" || range !== undefined))
  return {
    faults: applied,
    segment: segmentOf(segments, file, range),
    status: applied.map(refusedWith).find((status) => status !== null) ?? null,
    truncate: applied.some((fault) => fault.kind === "truncate"),
    decodeOrder: applied.some((fault) => fault.kind === "decode-order"),
    delayMs: sum(applied.map((fault) => (fault.kind === "delay" ? fault.ms : 0))),
    ignoreRange: applied.some((fault) => fault.kind === "ignore-range"),
    omitLength: applied.some((fault) => fault.kind === "omit-length"),
    assetList: assetListOf(applied),
    initMismatch: faults.find((fault) => fault.kind === "init-mismatch") ?? null
  }
}

/** RFC 8216bis 6.2.6: bytes `start..end` of a segment in production, one slice per part, each due at the epoch second its part is whole. */
export const releasesOf = (
  startsAt: number,
  parts: ReadonlyArray<SegmentPart>,
  { end, start }: ByteRange
): ReadonlyArray<ByteRange & { readonly at: number }> => {
  let seconds = BUNDLE_EPOCH + startsAt
  return parts.flatMap((part) => {
    seconds += part.duration
    return part.offset > end || part.offset + part.size <= start
      ? []
      : [{ at: seconds, start: Math.max(start, part.offset), end: Math.min(end, part.offset + part.size - 1) }]
  })
}

/** Halves the resource: a 206's total is halved and its range clipped; with an unknown total (`bytes 0-999/*`) the range is halved. */
export const truncated = (
  status: number,
  length: number,
  contentRange: string | undefined
): { readonly length: number; readonly contentRange: string | undefined } | { readonly unsatisfiable: string } => {
  const range = status === 206 ? contentRangeOf(contentRange) : null
  if (range === null) return { length: Math.floor(length / 2), contentRange: undefined }
  const { start, end } = range
  if (range.total === null) {
    const kept = Math.max(1, Math.floor((end + 1 - start) / 2))
    return { length: kept, contentRange: `bytes ${start}-${start + kept - 1}/*` }
  }
  const total = Math.floor(range.total / 2)
  if (start >= total) return { unsatisfiable: `bytes */${total}` }
  const last = Math.min(end, total - 1)
  return { length: last + 1 - start, contentRange: `bytes ${start}-${last}/${total}` }
}

const rewrites = (fault: Fault): boolean => FAULTS[fault.kind].rewritesBytes

/** @internal */
export const rewritten = (faults: ReadonlyArray<Fault>): boolean => faults.some(rewrites)

/** @internal */
export const opaqueTagOf = (etag: string) => etag.replace(/^W\//, "").replaceAll(`"`, "")

/** @internal */
export const emsgTagOf = (events: ReadonlyArray<{ readonly id: number | string }>) => `-emsg${events.map(({ id }) => id).join(".")}`

/** @internal */
export const servedEtagOf = (etag: string, faults: ReadonlyArray<Fault>): string => {
  const kinds = faults.filter(rewrites).map(({ kind }) => kind)
  if (kinds.length === 0) return etag
  return `${etag.startsWith("W/") ? "W/" : ""}"${[opaqueTagOf(etag), ...kinds].join("-")}"`
}
