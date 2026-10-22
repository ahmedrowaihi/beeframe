import { type Result } from "beeframe/base/Result"
import { parseHlsPlaylist } from "mediabunny"
import { fileOf, resolved, withoutQuery } from "./Url.ts"

export type TrackName = "video" | "audio"

/** Segments per track a stitch keeps behind the oldest its window lists, unless its deployment says otherwise. */
export const HORIZON = 64

/** RFC 8216bis 4.4.3.3: the first segment's Discontinuity Sequence Number when no EXT-X-DISCONTINUITY-SEQUENCE states one. */
export const DISCONTINUITY_SEQUENCE_DEFAULT = 0

/** @internal */
export const TAG = {
  extinf: /^#EXTINF:([^,\s]*)/,
  pdt: /^#EXT-X-PROGRAM-DATE-TIME:(.+)$/m,
  map: /^#EXT-X-MAP:/m,
  byterange: /^#EXT-X-BYTERANGE:(\d+)(@\d+)?/m,
  sequence: /^#EXT-X-MEDIA-SEQUENCE:(\d+)/,
  discontinuitySequence: /^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/,
  skipped: /^#EXT-X-SKIP:(?:.*,)?SKIPPED-SEGMENTS=(\d+)/m,
  target: /^#EXT-X-TARGETDURATION:(\d+)/m,
  gap: /^#EXT-X-GAP\r?$/,
  discontinuity: /^#EXT-X-DISCONTINUITY\r?$/,
  endlist: /^#EXT-X-ENDLIST\r?$/m,
  segment: /^#(EXTINF:|EXT-X-PROGRAM-DATE-TIME:|EXT-X-BYTERANGE:|EXT-X-PART:|EXT-X-GAP\r?$)/,
  slot: /^#(EXTINF:|EXT-X-PROGRAM-DATE-TIME:|EXT-X-BYTERANGE:|EXT-X-GAP$|EXT-X-MAP:)/
}

/**
 * RFC 8216bis 4.4.4.4: the `EXT-X-KEY` lines in force at `line`, the last of each `KEYFORMAT`, as a clear ad restates
 * them when the content resumes; empty when every one is `METHOD=NONE`.
 *
 * @internal
 */
export const keysAt = (lines: ReadonlyArray<string>, line: number): ReadonlyArray<string> => {
  const keys = new Map<string, string>()
  for (const each of lines.slice(0, line).map(bodyOf)) {
    if (each.startsWith("#EXT-X-KEY:")) keys.set(/KEYFORMAT="([^"]*)"/.exec(each)?.[1] ?? "identity", each)
  }
  const stated = [...keys.values()]
  return stated.every((each) => each.includes("METHOD=NONE")) ? [] : stated
}

/** RFC 8216bis 4.4.4.4: a clear segment after encrypted ones, the method every `KEYFORMAT` falls back to. */
export const CLEAR_KEY_TAG = "#EXT-X-KEY:METHOD=NONE"

const MASTER_TAG = /^#EXT-X-(STREAM-INF|I-FRAME-STREAM-INF|MEDIA):/m
/** How long a master stays cached by default: it names renditions, which change far more rarely than a window does. */
export const MASTER_TTL_MS = 60_000

/** @internal */
export const isMaster = (text: string): boolean => MASTER_TAG.test(text)

const uriAttributeOf = (tag: string): string | undefined => /[:,]URI="([^"]*)"/.exec(tag)?.[1]

/** An `EXT-X-MAP` read: its URI, and the `Range` header its BYTERANGE states, `null` for the whole resource. */
export interface MapTag {
  readonly uri: string
  readonly range: string | null
}

/** RFC 8216bis 4.4.4.5: an `EXT-X-MAP` names a URI, and a BYTERANGE on one states its offset. */
export const mapOf = (tag: string): Result<MapTag, string> => {
  const uri = uriAttributeOf(tag)
  if (uri === undefined) return { ok: false, error: `${tag} states no URI, which RFC 8216bis 4.4.4.5 requires` }
  const found = /BYTERANGE="(\d+)(?:@(\d+))?"/.exec(tag)
  if (found === null) return { ok: true, value: { uri, range: null } }
  if (found[2] === undefined) return { ok: false, error: `${tag} states a BYTERANGE with no offset, which RFC 8216bis 4.4.4.5 requires` }
  const offset = Number(found[2])
  return { ok: true, value: { uri, range: `bytes=${offset}-${offset + Number(found[1]) - 1}` } }
}

/** The `EXT-X-MAP` tag in force at `line`, `undefined` before any. */
export const mapTagAt = (lines: ReadonlyArray<string>, line: number): string | undefined =>
  lines.slice(0, line).map(bodyOf).findLast((each) => TAG.map.test(each))

/** `\s` covers a UTF-8 BOM (U+FEFF is ECMAScript whitespace), so RFC 8216's optional BOM needs nothing of its own. */
export const kindOf = (text: string): "hls" | "dash" | null => {
  if (/^\s*#EXTM3U/.test(text)) return "hls"
  return /<([\w.-]+:)?MPD[\s>]/.test(text) ? "dash" : null
}

const CODEC_KINDS = [[/^(avc[13]|hvc1|hev1|av01|vp09)\b/i, "video"], [/^(mp4a|opus|ac-3|ec-3|flac)\b/i, "audio"]] as const

/** The codecs a `CODECS` attribute lists, trimmed; none for `null`. */
export const listedOf = (codecs: string | null): ReadonlyArray<string> =>
  (codecs ?? "").split(",").map((codec) => codec.trim()).filter((codec) => codec !== "")

/** Whether a codec string is video or audio, `null` when it is neither or unknown. */
export const codecKindOf = (codec: string): TrackName | null => CODEC_KINDS.find(([pattern]) => pattern.test(codec))?.[1] ?? null

const lists = (codecs: string | null, kind: TrackName) => listedOf(codecs).some((codec) => codecKindOf(codec) === kind)

/** The media playlists of a master that carry a track: an audio group when it has one, else the variants themselves. */
export const playlistsIn = (master: string, track: TrackName): ReadonlyArray<string> => {
  const playlist = parseHlsPlaylist(master)
  if (playlist.kind !== "master") return []
  if (track === "video") {
    return playlist.variants.filter(({ codecs }) => codecs === null || lists(codecs, "video")).map(({ uri }) => uri)
  }
  const groups = playlist.media.flatMap(({ type, uri }) => (type === "AUDIO" && uri !== null ? [uri] : []))
  return groups.length > 0 ? groups : playlist.variants.filter(({ codecs }) => lists(codecs, "audio")).map(({ uri }) => uri)
}

/** The tracks each media playlist of a master carries, by URL without query. */
export const tracksOf = (master: string, from: URL): ReadonlyMap<string, ReadonlyArray<TrackName>> => {
  const tracks = new Map<string, Array<TrackName>>()
  for (const track of ["video", "audio"] as const) {
    for (const uri of playlistsIn(master, track)) {
      const url = resolved(uri, from)
      if (url === null) continue
      const key = withoutQuery(url)
      tracks.set(key, [...(tracks.get(key) ?? []), track])
    }
  }
  return tracks
}

export type Kind = "video" | "audio" | "muxed"

export interface Rendition {
  readonly uri: string
  readonly kind: Kind
  readonly codecs: string | null
  readonly resolution: { readonly width: number; readonly height: number } | null
  readonly frameRate: number | null
}

/** Each variant, muxed when it lists audio and no audio group of its own, then each audio rendition with its group's first variant's CODECS. */
export const renditionsOf = (master: Extract<ReturnType<typeof parseHlsPlaylist>, { readonly kind: "master" }>): ReadonlyArray<Rendition> => [
  ...master.variants.map(({ audioGroup, codecs, frameRate, resolution, uri }): Rendition => {
    const separate = master.media.some((media) => media.type === "AUDIO" && media.groupId === audioGroup && media.uri !== null)
    return { uri, kind: !separate && lists(codecs, "audio") ? "muxed" : "video", codecs, resolution, frameRate }
  }),
  ...master.media.flatMap(({ groupId, type, uri }): Array<Rendition> =>
    type !== "AUDIO" || uri === null
      ? []
      : [{ uri, kind: "audio", codecs: master.variants.find(({ audioGroup }) => audioGroup === groupId)?.codecs ?? null, resolution: null, frameRate: null }]
  )
]

/** The RESOLUTION height and CODECS of each rendition's media playlist, by URL without query. */
export const variantsOf = (master: string, from: URL): ReadonlyMap<string, { readonly height: number | null; readonly codecs: string | null }> => {
  const playlist = parseHlsPlaylist(master)
  const variants = new Map<string, { readonly height: number | null; readonly codecs: string | null }>()
  if (playlist.kind !== "master") return variants
  for (const { codecs, resolution, uri } of renditionsOf(playlist)) {
    const url = resolved(uri, from)
    if (url !== null && !variants.has(withoutQuery(url))) variants.set(withoutQuery(url), { height: resolution?.height ?? null, codecs })
  }
  return variants
}

/**
 * RFC 8216bis 4.4.5.2: a delta update's first listed segment follows the skipped ones.
 * @internal
 */
export const skippedOf = (text: string) => Number(TAG.skipped.exec(text)?.[1] ?? 0)

export const targetDurationOf = (text: string): number | null => {
  const found = TAG.target.exec(text)
  return found === null ? null : Number(found[1])
}

/**
 * Milliseconds a fetched playlist stays cached: forever once it has ended, half a target duration while live (RFC 8216bis 6.2.1).
 * `null` for a live media playlist without the EXT-X-TARGETDURATION RFC 8216bis 4.4.3.1 requires.
 */
export const ttlMsOf = (text: string, masterTtlMs: number): number | null => {
  if (isMaster(text)) return masterTtlMs
  const playlist = parseHlsPlaylist(text)
  if (playlist.kind !== "media") return 0
  if (playlist.endlist) return Infinity
  return playlist.targetDuration === null ? null : (playlist.targetDuration * 1000) / 2
}

export interface Segment {
  readonly msn: number
  readonly extinf: number
  /** Epoch ms from its own EXT-X-PROGRAM-DATE-TIME tag. */
  readonly pdt: number | null
}

export interface Group {
  readonly msn: number
  readonly from: number
  readonly extinfAt: number
  readonly uriAt: number
  readonly extinf: number
  /** The segment states an EXTINF that is a non-negative decimal (RFC 8216bis 4.4.4.1); `extinf` is 0 when it does not. */
  readonly timed: boolean
  readonly pdt: number | null
  readonly mapAt: number
}

/** A media playlist's text read once: its lines, its segments and its target duration. */
export interface Playlist {
  readonly text: string
  readonly lines: ReadonlyArray<string>
  readonly groups: ReadonlyArray<Group>
  readonly target: number | null
}

const DECIMAL = /^\d+(?:\.\d*)?$/

export const bodyOf = (line: string) => (line.endsWith("\r") ? line.slice(0, -1) : line)

/** What a written line ends in before its `\n`, so it ends as the playlist's own do: `\r` for CRLF, else nothing. */
export const crOf = (text: string) => (text.includes("\r\n") ? "\r" : "")

/** @internal */
export const tagsOf = (lines: ReadonlyArray<string>, { from, uriAt }: Group) => lines.slice(from, uriAt).map(bodyOf)

export const groupsOf = (lines: ReadonlyArray<string>): Array<Group> => {
  const groups: Array<Group> = []
  let msn = 0
  let from = 0
  let extinfAt = -1
  let extinf = 0
  let timed = false
  let pdt: number | null = null
  let mapAt = -1
  for (let at = 0; at < lines.length; at++) {
    const body = bodyOf(lines[at]!)
    if (body.trim() === "") continue
    if (!body.startsWith("#")) {
      groups.push({ msn: msn++, from, extinfAt, uriAt: at, extinf, timed, pdt, mapAt })
      from = at + 1
      extinfAt = -1
      extinf = 0
      timed = false
      pdt = null
      mapAt = -1
      continue
    }
    const sequence = TAG.sequence.exec(body) ?? TAG.skipped.exec(body)
    if (sequence !== null) msn += Number(sequence[1])
    const found = TAG.extinf.exec(body)
    if (found !== null) {
      extinfAt = at
      timed = DECIMAL.test(found[1]!)
      extinf = timed ? Number(found[1]) : 0
    }
    const date = TAG.pdt.exec(body)
    if (date !== null) pdt = Date.parse(date[1]!)
    if (TAG.map.test(body)) mapAt = at
  }
  return groups
}

/** Tags written before line `at`, each ending as the playlist's lines do. @internal */
export const insertBefore = (before: Map<number, Array<string>>, at: number, tags: ReadonlyArray<string>, cr: string) =>
  before.set(at, [...(before.get(at) ?? []), ...tags.map((tag) => tag + cr)])

/** The lines with the tags `insertBefore` placed, a `null` line dropped. @internal */
export const withInserted = (lines: ReadonlyArray<string | null>, before: ReadonlyMap<number, ReadonlyArray<string>>) =>
  lines.flatMap((line, at) => [...(before.get(at) ?? []), ...(line === null ? [] : [line])]).join("\n")

export const parsedOf = (text: string): Playlist => {
  const lines = text.split("\n")
  return { text, lines, groups: groupsOf(lines), target: targetDurationOf(text) }
}

/**
 * What a media playlist's segments are. A transport stream states no `EXT-X-MAP`, since it carries its own setup — but
 * neither does packed audio or WebVTT, so absence alone says only "not CMAF": the segments have to name themselves.
 */
export const containerOf = ({ groups, lines, text }: Playlist): "cmaf" | "ts" => {
  if (TAG.map.test(text)) return "cmaf"
  const first = groups[0]
  return first !== undefined && fileOf(bodyOf(lines[first.uriAt]!).trim()).endsWith(".ts") ? "ts" : "cmaf"
}

const segmentsOfGroups = (groups: ReadonlyArray<Group>): ReadonlyArray<Segment> => groups.map(({ extinf, msn, pdt }) => ({ msn, extinf, pdt }))

export const segmentsOf = ({ groups }: Playlist) => segmentsOfGroups(groups)

export const segmentsIn = (text: string) => segmentsOfGroups(groupsOf(text.split("\n")))

export const untimedOf = ({ groups }: Playlist) => groups.find(({ timed }) => !timed)

/**
 * A media playlist cut to the fewest whole segments covering `seconds` (no epsilon: a float just under takes one more),
 * with `EXT-X-ENDLIST` at the cut; a master, or a playlist no longer than `seconds`, is returned unchanged.
 */
export const trimmedTo = (text: string, seconds: number): string => {
  if (isMaster(text)) return text
  const lines = text.split("\n")
  const groups = groupsOf(lines)
  let covered = 0
  const last = groups.find((group) => {
    covered += group.extinf
    return covered >= seconds
  })
  if (last === undefined || last === groups.at(-1)) return text
  return [...lines.slice(0, last.uriAt + 1), `#EXT-X-ENDLIST${crOf(text)}`, ""].join("\n")
}
