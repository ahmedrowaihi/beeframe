import { round3, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { hexOf, sameBytes } from "beeframe/base/Bytes"
import { defaultKidOf, fairplayKeyUriOf, keyForTrack, type Protection, protectionFor, type SegmentKeyPeriod, signalsFairPlay } from "beeframe/packager/drm/Domain"
import { LATENCY_TARGET_SEGMENTS, latencyTargetMs, PLAYBACK_RATE, partHoldBack, serviceLatencyOf } from "beeframe/http/Reload"
import type { LiveEdge as SourceEdge, LivePart, LivePartial } from "./LiveSource.ts"
import {
  type DashRational,
  doviCodecString,
  doviCompatibleBrand,
  drm,
  hlsContentSteering,
  hlsDateRange,
  hlsImageStream,
  hlsKey,
  hlsIFrameStream,
  hlsMap,
  hlsMasterPlaylist,
  hlsMediaPlaylist,
  hlsMediaRendition,
  hlsPart,
  hlsSegment,
  hlsTiles,
  hlsVariant,
  hlsVersionOf,
  type Manifest,
  type ContentProtection,
  type MpdBaseURL,
  type MpdRepresentation,
  mpd,
  mpdAdaptationSet,
  mpdBaseURL,
  mpdContentSteering,
  mpdPeriod,
  mpdRepresentation,
  mpdSegmentList,
  mpdSegmentTemplate,
  mpdServiceDescription,
  mpdThumbnailTile,
  pipeManifest,
  type SegmentTemplate,
  type VexuProjection
} from "mediabunny"
import { ID3_SCHEME } from "beeframe/scte35/Emsg"
import { type Colour, id3CarrierOf, type IndexedRendition, type IndexedSegment, type IndexedText, ONE_PERIOD, type TimedEvent, type SegmentIndex, type Window } from "./Engine.ts"
import { CAPTION_CHARACTERISTICS, SUBTITLE_TIMESCALE, type SubtitleTrack, ttmlCodecsOf } from "./Subtitles.ts"
import { type Pathway, type Steering, underPathway } from "./Steering.ts"
import { sheetSecondsOf, type SheetWindow, type ThumbnailSpec } from "./Thumbnails.ts"
import { type AdPeriod, adSecondsOf, cueAvailsOf, leadOf, listedAdSegmentsOf, type PeriodAd } from "./Breaks.ts"
import { CREATIVE_SIGNALING_CLASS, fourccOf, SNAP_SECONDS } from "beeframe/breaks/Domain"
import { AD_MARKERS, type AdMarkers, dateRangeAttributesOf, enhancedTagsOf, type Marked, markedOf, spliceInfoXmlOf } from "./Markers.ts"
import { SCTE35_SCHEMES } from "beeframe/scte35"

/**
 * What makes a stream live rather than finished: when its timeline began, how often a player
 * should come back, and how far back the window still reaches. Seconds, and epoch milliseconds.
 *
 * The source's edge, plus what only a manifest writer needs.
 */
export interface LiveEdge extends SourceEdge {
  /**
   * Seconds between the wall-clock times an HLS playlist states, and what a DASH player is advised to stay
   * behind the edge. Both `null` leaves the manifest as it was: the first segment dated, no delay advised.
   */
  readonly programDateTimeInterval?: number | null
  readonly presentationDelay?: number | null
  /** Where an ended stream's MPD ends; `null` or absent ends it where its longest rendition does. */
  readonly mediaPresentationDuration?: number | null
  /** The clock a live MPD's player reads; `null` or absent states none. */
  readonly utcTiming?: UtcTiming | null
  /** `event` states `EXT-X-PLAYLIST-TYPE:EVENT` on a live media playlist, one that only ever grows (RFC 8216bis 4.4.3.5). */
  readonly playlistType?: "event" | null
}

const drmOptionsOf = (protection: Protection) => {
  const options: Parameters<typeof drm>[0] = {
    scheme: protection.scheme,
    defaultKid: defaultKidOf(protection),
    systems: [...protection.systems]
  }
  if (signalsFairPlay(protection)) options.fairplayKeyUri = fairplayKeyUriOf(protection, defaultKidOf(protection))
  return options
}

const signalled = (manifest: Manifest, protection: Protection | undefined) =>
  protection === undefined ? manifest : pipeManifest(manifest, [drm(drmOptionsOf(protection))])

/** An MPD's audio AdaptationSets signalled under a separate audio key, and every other one under the stream's. */
const signalledByKind = (manifest: Manifest, protection: Protection | undefined): Manifest => {
  const video = signalled(manifest, protection)
  const audio = protection?.audio === undefined ? undefined : signalled(manifest, protection.audio)
  if (audio === undefined || audio.format !== "dash" || video.format !== "dash") return video
  return {
    ...video,
    mpd: {
      ...video.mpd,
      periods: video.mpd.periods.map((period, at) => ({
        ...period,
        adaptationSets: period.adaptationSets.map((set, each) => (set.contentType === "audio" ? audio.mpd.periods[at]!.adaptationSets[each]! : set))
      }))
    }
  }
}

/** An ad Period's `@id`: its break's millisecond and its place among breaks at that second. */
const adPeriodIdOf = (at: number, ordinal: number) => `${Math.round(at * 1000)}-ad${ordinal}`

/** An MPD as `mpdOf` writes it, which of its Periods, by position, play an ad, and the first segment each content Period lists. */
interface WrittenMpd {
  readonly manifest: Manifest
  readonly ads: ReadonlySet<number>
  readonly firsts: ReadonlyMap<number, number>
}

/**
 * Each Period states its own protection (ISO/IEC 23009-1 5.8.4.1: no ContentProtection is unprotected content), so the
 * content Periods are signalled and an ad Period, playing the conformed ad in the clear, is not: the platform DASH-IF
 * IOP Part 5 5.3 assumes plays encrypted and clear content in sequence (CTA-5003 8.14).
 */
const signalledMpd = ({ ads, firsts, manifest }: WrittenMpd, protection: Protection | undefined, byPeriod: boolean): Manifest => {
  if (byPeriod && protection?.rotation !== undefined && manifest.format === "dash") return keyedPeriodsOf(manifest, ads, firsts, protection)
  const protectedOne = signalledByKind(manifest, protection)
  if (protectedOne.format !== "dash" || manifest.format !== "dash") return protectedOne
  const clear = manifest.mpd.periods
  return { ...protectedOne, mpd: { ...protectedOne.mpd, periods: protectedOne.mpd.periods.map((period, at) => (ads.has(at) ? clear[at]! : period)) } }
}

/** The protection the Period opening at segment `n` is signalled under: each kind's crypto period's key and systems. */
const periodSignalledOf = (protection: Protection, n: number): Protection => {
  const own = periodProtectionOf(protection, protection.keys[0]!.trackId, n)
  return protection.audio === undefined ? own : { ...own, audio: periodProtectionOf(protection.audio, protection.audio.keys[0]!.trackId, n) }
}

/** MediaPackage's `DRM_KEY_ROTATION`: every content Period signalled under the key its first segment is encrypted under, each ad Period clear. */
const keyedPeriodsOf = (manifest: Manifest & { readonly format: "dash" }, ads: ReadonlySet<number>, firsts: ReadonlyMap<number, number>, protection: Protection): Manifest => ({
  ...manifest,
  mpd: {
    ...manifest.mpd,
    periods: manifest.mpd.periods.map((period, at) => {
      if (ads.has(at)) return period
      const one = signalledByKind({ ...manifest, mpd: { ...manifest.mpd, periods: [period] } }, periodSignalledOf(protection, firsts.get(at)!))
      return one.format === "dash" ? one.mpd.periods[0]! : period
    })
  }
})

/**
 * Each segment restated in the Period its key opens, as `DRM_KEY_ROTATION` splits an MPD: a key's Period starts where its
 * crypto period does, or where the source's own Period does when that is later, so a refresh never moves its `@id` or
 * `@start`. A key changes at a segment's start, so the trigger needs segments that open on the crypto period's grid.
 */
const keyPeriodsIn = (index: SegmentIndex, protection: Protection): SegmentIndex => {
  const stated: ReadonlyArray<object> = protection.keys[0]?.periods ?? []
  const periods = stated.filter((period): period is SegmentKeyPeriod => "segment" in period)
  return {
    ...index,
    renditions: index.renditions.map((rendition) => ({
      ...rendition,
      segments: rendition.segments.map((segment) => {
        const opened = periods.findLast(({ segment: opens }) => opens <= segment.n)?.opensAt
        const source = segment.period ?? ONE_PERIOD
        return opened === undefined || opened <= source.start ? segment : { ...segment, period: { ...source, start: opened } }
      })
    }))
  }
}

/**
 * MediaPackage's `AVAILS` period trigger: an MPD Period opens where each SCTE-35 avail the markers signal starts and
 * where it ends, each at the first segment of the leading rendition starting there, with no ad inserted. A source's own
 * Period that starts later keeps its start, so a refresh never moves a Period's `@id` or `@start`.
 */
const availPeriodsIn = (index: SegmentIndex, markers: AdMarkers): SegmentIndex => {
  const starts = leadOf(index)?.segments.map(({ start }) => start) ?? []
  const signalled = cueAvailsOf(markedOf(index.events ?? [], markers).map(({ event }) => event), 0)
  const opens = signalled
    .flatMap(({ at, duration }) => (duration === null ? [at] : [at, at + duration]))
    .flatMap((at) => starts.find((start) => start >= at - SNAP_SECONDS) ?? [])
    .sort((a, b) => a - b)
  if (opens.length === 0) return index
  return {
    ...index,
    renditions: index.renditions.map((rendition) => ({
      ...rendition,
      segments: rendition.segments.map((segment) => {
        const opened = opens.findLast((at) => at <= segment.start + SNAP_SECONDS)
        const source = segment.period ?? ONE_PERIOD
        return opened === undefined || opened <= source.start ? segment : { ...segment, period: { ...source, start: opened } }
      })
    }))
  }
}

/**
 * How long a finished stream runs: its longest rendition's last segment's end, and no time at all when it lists none.
 */
export const durationOf = (index: SegmentIndex) =>
  Math.max(0, ...index.renditions.flatMap(({ segments }) => segments.slice(-1).map(({ duration, start }) => start + duration)))

/**
 * Where a stream's video starts and ends, which trick play spans; `null` for a stream with no video segment.
 *
 * @internal
 */
export const videoSpanOf = (index: SegmentIndex): { readonly start: number; readonly end: number } | null => {
  const video = index.renditions.filter(({ kind, segments }) => kind === "video" && segments.length > 0)
  if (video.length === 0) return null
  return { start: Math.min(...video.map(({ segments }) => segments[0]!.start)), end: durationOf({ ...index, renditions: video }) }
}

/** The segments of the first video rendition, or of the first rendition when none is video: what a subtitle track is cut on. */
export const leadingSegmentsOf = (index: SegmentIndex) => {
  const lead = leadOf(index)
  return lead === undefined ? [] : lead.segments
}

/**
 * RFC 8216bis 4.4.3.1: every `EXTINF`, rounded to the nearest integer, is at most `EXT-X-TARGETDURATION`,
 * so the target is the longest segment rounded to the nearest integer, never below 1.
 */
export const targetOf = (rendition: { readonly segments: ReadonlyArray<{ readonly duration: number }> }) =>
  Math.max(1, Math.round(rendition.segments.reduce((longest, { duration }) => Math.max(longest, duration), 0)))

const AUDIO_GROUP = "audio"

interface AudioGroup {
  readonly id: string
  readonly renditions: ReadonlyArray<IndexedRendition>
}

/**
 * Audio renditions grouped by codec (`mp4a`, `ac-3`, `ec-3`, `opus`) in the order each first appears, the first group
 * named `audio` and each other `audio-<codec>`: an HLS group and a DASH AdaptationSet hold renditions a player switches
 * between seamlessly, which a change of codec is not (RFC 8216bis 4.4.6.1.1, DASH-IF IOP 3.2.13).
 */
const audioGroupsOf = (audio: ReadonlyArray<IndexedRendition>): ReadonlyArray<AudioGroup> =>
  [...Map.groupBy(audio, ({ codecs }) => (codecs === null ? undefined : fourccOf(codecs)))].map(([family, renditions], at) => ({ id: at === 0 ? AUDIO_GROUP : `${AUDIO_GROUP}-${family}`, renditions }))
const SUBTITLES_GROUP = "subtitles"

const isStpp = (codecs: string | null): codecs is string => codecs?.startsWith("stpp") === true

/**
 * A text track as HLS lists it beside `container` media: a `stpp` one beside MPEG-TS as the WebVTT of its cues, whose
 * `X-TIMESTAMP-MAP` puts them on the TS remux's clock, since an IMSC segment states no such offset.
 *
 * @internal
 */
export const textListedIn = (text: IndexedText, container: "cmaf" | "ts"): IndexedText =>
  container === "ts" && isStpp(text.codecs) ? { ...text, codecs: "wvtt" } : text

/** What a source states of its renditions beyond their media: the CEA-608 channels its video carries. */
export interface Accessibility {
  readonly closedCaptions: ReadonlyArray<ClosedCaptions>
}

export interface ClosedCaptions {
  readonly channel: "CC1" | "CC2" | "CC3" | "CC4"
  readonly language: string | null
  readonly name: string
}

export const NO_ACCESSIBILITY: Accessibility = { closedCaptions: [] }
const CAPTIONS_GROUP = "cc"

/**
 * Where each file of a stream is, from the stream's root: what every manifest links. A media playlist
 * links its init and segments relative to its own directory.
 */
export interface Naming {
  readonly playlist: (rendition: string) => string
  /** A video rendition's `EXT-X-I-FRAMES-ONLY` playlist. */
  readonly iFrames: (rendition: string) => string
  /** `period` is the segment a Period with an init of its own opens at; `undefined` is the rendition's one init. */
  readonly init: (rendition: string, period: number | undefined) => string
  /** A segment by its number, or `$Number$` or `$Time$` for a DASH template. */
  readonly segment: (rendition: string, n: number | SegmentAddressing, extension: "m4s" | "ts" | "vtt") => string
  /** Part `part` of MPEG-TS segment `n`, a resource of its own since a TS part is remuxed rather than cut. */
  readonly part: (rendition: string, n: number, part: number) => string
  /** A trick-play sheet by its number, or `$Number$` for a DASH template. */
  readonly sheet: (track: string, n: number | "$Number$") => string
}

/** The manifest the origin serves at the top of a stream, by format. */
export const MANIFESTS = { hls: "master.m3u8", dash: "manifest.mpd" } as const

/**
 * A rendition's files by name inside its directory, each beside the pattern `serve/Route`'s `requestedFileOf` reads it back by.
 * @internal
 */
export const FILE = {
  playlist: "index.m3u8",
  iFrames: "iframes.m3u8",
  init: (period: number | undefined) => (period === undefined ? "init.mp4" : `init.${period}.mp4`),
  periodInit: /^init\.(\d+)\.mp4$/,
  segment: (n: number | SegmentAddressing, extension: string) => (n === "$Time$" ? `t${n}.${extension}` : `${n}.${extension}`),
  segmentOf: (extension: string) => new RegExp(`^(\\d+)\\.${extension}$`),
  timedOf: /^t(\d+)\.m4s$/,
  part: (n: number, part: number) => `${n}.${part}.ts`,
  partOf: /^(\d+)\.(\d+)\.ts$/,
  sheet: (n: number | "$Number$") => `${n}.jpg`,
  sheetOf: /^(\d+)\.jpg$/
}


/** `master.m3u8`, `manifest.mpd`, and per rendition `<id>/<file>` as `FILE` names it: the origin's own paths. */
export const SERVE_NAMING: Naming = {
  playlist: (rendition) => `${rendition}/${FILE.playlist}`,
  iFrames: (rendition) => `${rendition}/${FILE.iFrames}`,
  init: (rendition, period) => `${rendition}/${FILE.init(period)}`,
  segment: (rendition, n, extension) => `${rendition}/${FILE.segment(n, extension)}`,
  part: (rendition, n, part) => `${rendition}/${FILE.part(n, part)}`,
  sheet: (track, n) => `${track}/${FILE.sheet(n)}`
}

/** A byte range, `[offset, offset + size)`. */
export interface Span {
  readonly offset: number
  readonly size: number
}

/**
 * A rendition written as one file: its init, its `sidx` when it carries one, and every segment, each a
 * byte range of `uri`. HLS lists the ranges; DASH lists them, or reads them from the `sidx`.
 */
export interface SingleFile {
  readonly uri: string
  readonly init: Span
  readonly index: Span | null
  readonly segments: ReadonlyArray<Span>
}

const relativeTo = (playlist: string, path: string) => {
  const directory = playlist.slice(0, playlist.lastIndexOf("/") + 1)
  return path.startsWith(directory) ? path.slice(directory.length) : path
}

const rangeOf = ({ offset, size }: Span) => ({ start: offset, end: offset + size - 1 })

/** ISO/IEC 23091-2 code points for what mediabunny names a colour description by. */
const CICP = {
  primaries: { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 },
  transfer: { bt709: 1, smpte170m: 6, linear: 8, "iec61966-2-1": 13, pq: 16, hlg: 18 },
  matrix: { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, "bt2020-ncl": 9 }
} as const

const valueIn = <A>(table: Readonly<Record<string, A>>, name: string) => table[name]

const STEREO_VIEWS = 2

/**
 * RFC 8216bis 4.4.6.2 `REQ-VIDEO-LAYOUT`'s Projection Specifier for each `vexu` projection, slash-joined to `CH-STEREO`
 * in one View Presentation Entry. Rectilinear is the default, which a specifier SHOULD NOT restate; fisheye has none.
 */
const PROJECTION_SPECIFIERS = { rect: null, equi: "PROJ-EQUI", hequ: "PROJ-HEQU", fish: null, prim: "PROJ-PRIM" } as const satisfies Record<VexuProjection, string | null>

const stereoLayoutOf = (rendition: IndexedRendition) => {
  const projection = rendition.projection === undefined ? null : PROJECTION_SPECIFIERS[rendition.projection]
  return projection === null ? "CH-STEREO" : `CH-STEREO/${projection}`
}

/** RFC 8216bis 4.4.6.2 `VIDEO-RANGE`, which a transfer function decides. */
const videoRangeOf = (colour: Colour): "SDR" | "PQ" | "HLG" => {
  if (colour.transfer === "pq") return "PQ"
  return colour.transfer === "hlg" ? "HLG" : "SDR"
}

/** The Dolby sample entry of each base entry: what a Dolby Vision layer over that base is named by. */
const DOLBY_ENTRY = { hvc1: "dvh1", hev1: "dvhe", avc1: "dva1", avc3: "dvav" } as const

/**
 * Dolby Vision over a base layer a player without it decodes, as HLS's `SUPPLEMENTAL-CODECS` and DASH's
 * `scte214:supplementalCodecs` state it: the Dolby entry's codec string and the compatible brand. A profile with no
 * compatible base names the Dolby codec in its own codecs instead.
 */
const supplementalOf = (rendition: IndexedRendition) => {
  const { codecs, colour, dolbyVision } = rendition
  if (dolbyVision === undefined || dolbyVision.blSignalCompatibilityId === 0 || codecs === null || colour === undefined) return undefined
  const entry = valueIn(DOLBY_ENTRY, fourccOf(codecs))
  const transfer = valueIn(CICP.transfer, colour.transfer)
  if (entry === undefined || transfer === undefined) return undefined
  const brand = doviCompatibleBrand(dolbyVision, transfer)
  return brand === null ? undefined : { codecs: doviCodecString(entry, dolbyVision), brand }
}

const colourPropertiesOf = (colour: Colour | undefined) => {
  if (colour === undefined) return []
  const stated = [
    ["MatrixCoefficients", valueIn(CICP.matrix, colour.matrix)],
    ["ColourPrimaries", valueIn(CICP.primaries, colour.primaries)],
    ["TransferCharacteristics", valueIn(CICP.transfer, colour.transfer)]
  ] as const
  return stated.flatMap(([name, value]) => (value === undefined ? [] : [{ schemeIdUri: `urn:mpeg:mpegB:cicp:${name}`, value: String(value), id: null }]))
}

const CHANNEL_CONFIGURATION = "urn:mpeg:dash:23003:3:audio_channel_configuration:2011"

const DOLBY_CHANNEL_CONFIGURATION = "tag:dolby.com,2014:dash:audio_channel_configuration:2011"

/** Dolby's 16-bit channel masks, L C R Ls Rs … LFE from the top bit, for the layouts an AC-3 encoder writes at 1, 2 and 6 channels. */
const DOLBY_MASKS = new Map([[1, "4000"], [2, "A000"], [6, "F801"]])

/** DASH-IF IOP 9.2.1.2: AC-3 and E-AC-3 state their channels in Dolby's scheme, as a mask, where the count tells the layout. */
const channelConfigurationOf = (codecs: string, channels: number) => {
  const mask = /^(ac-3|ec-3)$/.test(codecs) ? DOLBY_MASKS.get(channels) : undefined
  return mask === undefined ? { schemeIdUri: CHANNEL_CONFIGURATION, value: String(channels) } : { schemeIdUri: DOLBY_CHANNEL_CONFIGURATION, value: mask }
}

const averageOf = (rendition: IndexedRendition, audio: IndexedRendition | undefined) => {
  if (rendition.averageBandwidth === undefined || audio === undefined) return rendition.averageBandwidth
  return audio.averageBandwidth === undefined ? undefined : rendition.averageBandwidth + audio.averageBandwidth
}

/** ISO/IEC 23009-1 `FrameRateType` is an integer or a ratio of two, so NTSC's rates are written exactly, as `30000/1001`. */
const dashFrameRateOf = (perSecond: number): DashRational => {
  const whole = Math.round(perSecond)
  if (Math.abs(perSecond - whole) < 0.001) return { numerator: whole, denominator: 1 }
  const ntsc = Math.round(perSecond * 1.001)
  return Math.abs(perSecond - ntsc / 1.001) < 0.001
    ? { numerator: ntsc * 1000, denominator: 1001 }
    : { numerator: Math.round(perSecond * 1000), denominator: 1000 }
}

const ownCodecsOf = (rendition: IndexedRendition) => [rendition.codecs, rendition.audio?.codecs ?? null].filter((each) => each !== null)

/**
 * RFC 8216bis 4.4.6.2: a variant's `CODECS` lists every format in any of its segments, so a live rendition whose
 * publisher changed codec lists its earlier identities' while the window holds them. One variant carries the change,
 * a discontinuity and an `EXT-X-MAP` in its media playlist, since a player stays on the variant it is playing.
 */
const listedCodecsOf = (rendition: IndexedRendition) =>
  [...new Set([...ownCodecsOf(rendition), ...(rendition.earlier ?? []).flatMap(({ codecs }) => (codecs === null ? [] : [codecs]))])]

/** A live rendition as the identity its first listed segment decodes under states it: a Period is one identity's, as its codecs are. */
const asListed = (rendition: IndexedRendition): IndexedRendition => {
  const [first] = rendition.segments
  const facts = first === undefined ? undefined : rendition.earlier?.find(({ until }) => first.n < until)
  return facts === undefined ? rendition : { ...rendition, ...facts }
}

/**
 * One `EXT-X-STREAM-INF` per pathway per rendition, since a variant's URI is what a pathway changes, tied by
 * `STABLE-VARIANT-ID` so a client switching pathway keeps its ABR state. An image stream's `RESOLUTION` is
 * one tile, not the sheet.
 */
const masterOf = (index: SegmentIndex, options: ManifestOptions): Manifest => {
  const { accessibility, iFrames, naming, steering, subtitles, thumbnails, under } = options
  const audio = index.renditions.filter(({ kind }) => kind === "audio")
  const video = index.renditions.filter(({ kind }) => kind === "video")
  const groups = audioGroupsOf(audio)
  const media = groups.flatMap((group) => group.renditions.map((rendition) => {
    const options: Parameters<typeof hlsMediaRendition>[0] = {
      type: "AUDIO",
      groupId: group.id,
      name: rendition.id,
      uri: naming.playlist(rendition.id),
      autoselect: true,
      default: rendition === group.renditions.find(({ describesVideo }) => describesVideo !== true)
    }
    if (rendition.describesVideo === true) options.characteristics = DESCRIBES_VIDEO
    if (rendition.language !== null) options.language = rendition.language
    if (rendition.channels !== undefined) options.channels = String(rendition.channels)
    return hlsMediaRendition(options)
  }))
  for (const track of subtitles) {
    const options: Parameters<typeof hlsMediaRendition>[0] = {
      type: "SUBTITLES",
      groupId: SUBTITLES_GROUP,
      name: track.name,
      language: track.language,
      uri: naming.playlist(track.id),
      autoselect: true,
      default: false
    }
    if (track.kind === "captions") options.characteristics = CAPTION_CHARACTERISTICS
    media.push(hlsMediaRendition(options))
  }
  for (const { channel, language, name } of accessibility.closedCaptions) {
    const options: Parameters<typeof hlsMediaRendition>[0] = { type: "CLOSED-CAPTIONS", groupId: CAPTIONS_GROUP, name, instreamId: channel, autoselect: true, default: false }
    if (language !== null) options.language = language
    media.push(hlsMediaRendition(options))
  }
  const text = index.text ?? []
  for (const track of text) {
    const options: Parameters<typeof hlsMediaRendition>[0] = { type: "SUBTITLES", groupId: SUBTITLES_GROUP, name: track.id, uri: naming.playlist(track.id), autoselect: true, default: false }
    if (track.language !== null) options.language = track.language
    media.push(hlsMediaRendition(options))
  }
  const subtitleCodecs = [...new Set([...subtitles.filter(({ format }) => format === "ttml").map(ttmlCodecsOf), ...text.flatMap(({ codecs }) => (isStpp(codecs) ? [codecs] : []))])]
  const variantOf = (rendition: IndexedRendition, pathway: Pathway | undefined, group: AudioGroup | undefined) => {
    const muxed = rendition.kind === "video"
    const at = naming.playlist(rendition.id)
    const firstAudio = muxed ? group?.renditions[0] : undefined
    const options: Parameters<typeof hlsVariant>[0] = {
      uri: pathway === undefined ? at : underPathway(pathway, under, at),
      bandwidth: rendition.bandwidth + (firstAudio === undefined ? 0 : firstAudio.bandwidth)
    }
    if (pathway !== undefined) {
      options.pathwayId = pathway.id
      options.stableVariantId = group === undefined || group.id === AUDIO_GROUP ? rendition.id : `${rendition.id}-${group.id}`
    }
    const grouped = rendition.audio === undefined && firstAudio !== undefined ? listedCodecsOf(firstAudio) : []
    const codecs = [...listedCodecsOf(rendition), ...subtitleCodecs, ...grouped].join(",")
    if (codecs !== "") options.codecs = codecs
    const average = averageOf(rendition, firstAudio)
    if (average !== undefined) options.averageBandwidth = average
    if (rendition.width !== null && rendition.height !== null) {
      options.resolution = { width: rendition.width, height: rendition.height }
    }
    if (rendition.frameRate !== undefined) options.frameRate = round3(rendition.frameRate)
    if (rendition.colour !== undefined) options.videoRange = videoRangeOf(rendition.colour)
    const supplemental = supplementalOf(rendition)
    if (supplemental !== undefined) options.supplementalCodecs = `${supplemental.codecs}/${supplemental.brand}`
    if (rendition.views === STEREO_VIEWS) options.reqVideoLayout = stereoLayoutOf(rendition)
    if (muxed && group !== undefined) options.audioGroup = group.id
    if (subtitles.length > 0 || text.length > 0) options.subtitlesGroup = SUBTITLES_GROUP
    if (muxed && accessibility.closedCaptions.length > 0) options.closedCaptionsGroup = CAPTIONS_GROUP
    return hlsVariant(options)
  }
  const offeredOn = (pathway: Pathway | undefined) => {
    if (video.length === 0) return audio.map((rendition) => variantOf(rendition, pathway, undefined))
    if (groups.length === 0) return video.map((rendition) => variantOf(rendition, pathway, undefined))
    return video.flatMap((rendition) => groups.map((group) => variantOf(rendition, pathway, group)))
  }
  const variants = steering === undefined ? offeredOn(undefined) : steering.pathways.flatMap(offeredOn)
  const iFrameStreamOf = (rendition: IndexedRendition, bandwidth: number, pathway: Pathway | undefined) => {
    const at = naming.iFrames(rendition.id)
    const options: Parameters<typeof hlsIFrameStream>[0] = { uri: pathway === undefined ? at : underPathway(pathway, under, at), bandwidth }
    if (rendition.codecs !== null) options.codecs = rendition.codecs
    if (rendition.width !== null && rendition.height !== null) options.resolution = { width: rendition.width, height: rendition.height }
    if (rendition.colour !== undefined) options.videoRange = videoRangeOf(rendition.colour)
    const supplemental = supplementalOf(rendition)
    if (supplemental !== undefined) options.supplementalCodecs = `${supplemental.codecs}/${supplemental.brand}`
    if (rendition.views === STEREO_VIEWS) options.reqVideoLayout = stereoLayoutOf(rendition)
    if (pathway !== undefined) {
      options.pathwayId = pathway.id
      options.stableVariantId = `${rendition.id}-iframes`
    }
    return hlsIFrameStream(options)
  }
  const iFramesOn = (pathway: Pathway | undefined) =>
    video.flatMap((rendition) => {
      const bandwidth = iFrames.get(rendition.id)
      return bandwidth === undefined ? [] : [iFrameStreamOf(rendition, bandwidth, pathway)]
    })
  const playlist: Parameters<typeof hlsMasterPlaylist>[0] = {
    variants,
    media,
    independentSegments: true,
    iFrameStreams: steering === undefined ? iFramesOn(undefined) : steering.pathways.flatMap(iFramesOn)
  }
  if (thumbnails.length > 0) {
    playlist.imageStreams = thumbnails.map(({ spec }) => hlsImageStream({
      uri: naming.playlist(spec.id),
      bandwidth: spec.bandwidth,
      codecs: "jpeg",
      resolution: spec.tile
    }))
  }
  if (steering !== undefined) {
    playlist.contentSteering = hlsContentSteering({ serverUri: steering.serverUri, pathwayId: steering.pathways[0]!.id })
  }
  if (options.start !== null) playlist.start = options.start
  if (options.sessionKeys.length > 0) playlist.sessionKeys = [...options.sessionKeys]
  return { format: "hls", playlist: hlsMasterPlaylist(playlist) }
}

/** A rendition listing no segment states no `@startNumber`, so it numbers nothing it does not list. */
const startNumberOf = ({ segments: [first] }: { readonly segments: ReadonlyArray<{ readonly n: number }> }) => (first === undefined ? {} : { startNumber: first.n })

/**
 * DASH-IF Timing Model 9.1: `S@t` is on the segment's own sample timeline, and `@presentationTimeOffset` is the sample
 * time the Period starts at, so `MpdTime = Period@start + (t - @presentationTimeOffset) / @timescale`. `startsAt` is
 * where on the stream's timeline the Period begins presenting.
 */
const sampleTimesOf = (rendition: Pick<IndexedRendition, "segments" | "timescale">, startsAt: number) => {
  const { offset } = rendition.segments[0]?.period ?? ONE_PERIOD
  const ticks = (seconds: number) => Math.round(seconds * rendition.timescale)
  return {
    timeline: rendition.segments.map(({ duration, start }) => ({ t: ticks(start - offset), d: ticks(duration), r: 0 })),
    presentationTimeOffset: ticks(startsAt - offset),
    ticks,
    offset
  }
}

/**
 * A live source's Periods, oldest first, each with what every rendition presents in it: ISO/IEC 23009-1 5.3.2.1 orders
 * Periods by `@start`, and a rendition with nothing left in one is not offered in it.
 */
const periodsOf = (index: SegmentIndex) => {
  const text = index.text ?? []
  const starts = [...new Set(index.renditions.flatMap(({ segments }) => segments.map(({ period }) => (period ?? ONE_PERIOD).start)))].sort((a, b) => a - b)
  if (starts.length <= 1) return [{ start: starts[0] ?? ONE_PERIOD.start, renditions: index.renditions.map(asListed), text }]
  const presentedIn = <R extends Pick<IndexedRendition, "segments">>(start: number, listed: ReadonlyArray<R>) =>
    listed
      .map((rendition) => ({ ...rendition, segments: rendition.segments.filter(({ period }) => (period ?? ONE_PERIOD).start === start) }))
      .filter(({ segments }) => segments.length > 0)
  return starts.map((start) => ({ start, renditions: presentedIn(start, index.renditions).map(asListed), text: presentedIn(start, text) }))
}

type TemplateOptions = Parameters<typeof mpdSegmentTemplate>[0]

/** The one `$Number$` `SegmentTemplate` every Representation is templated by; `initialization` absent for a track with no init. */
const templateOf = (
  media: string,
  initialization: string | undefined,
  numbered: ReadonlyArray<{ readonly n: number }>,
  timing: Pick<TemplateOptions, "timescale" | "presentationTimeOffset" | "timeline">,
  early: Pick<TemplateOptions, "availabilityTimeOffset" | "availabilityTimeComplete"> = {}
): SegmentTemplate => {
  const options: TemplateOptions = { media, ...startNumberOf({ segments: numbered }), ...timing, ...early }
  if (initialization !== undefined) options.initialization = initialization
  return mpdSegmentTemplate(options)
}

const renditionTemplateOf = (rendition: Pick<IndexedRendition, "id" | "segments" | "timescale">, startsAt: number, naming: Naming, by: SegmentAddressing, early: Parameters<typeof templateOf>[4] = {}) => {
  const { presentationTimeOffset, timeline } = sampleTimesOf(rendition, startsAt)
  return templateOf(naming.segment(rendition.id, by, "m4s"), naming.init(rendition.id, rendition.segments[0]?.period?.init), rendition.segments, { timescale: rendition.timescale, presentationTimeOffset, timeline }, early)
}

/**
 * DASH-IF IOP 6.4.4 and Part 9: a live source's text track is a `text` AdaptationSet in the `subtitle` role, its pushed
 * fragments served as they are under their own `codecs` (`wvtt`, or `stpp` with its TTML profile) and a `$Number$`
 * template on their own sample times.
 */
const pushedTextOf = (text: ReadonlyArray<IndexedText>, startsAt: number, naming: Naming) =>
  text.filter((track): track is IndexedText & { readonly codecs: string } => track.codecs !== null && track.segments.length > 0).map((track) => {
    const options: Parameters<typeof mpdAdaptationSet>[0] = {
      contentType: "text",
      mimeType: "application/mp4",
      id: `text-${track.id}`,
      roles: [{ schemeIdUri: ROLE_SCHEME, value: "subtitle" }],
      representations: [{
        ...mpdRepresentation({ id: track.id, bandwidth: track.bandwidth, codecs: track.codecs }),
        segmentList: null,
        segmentTemplate: renditionTemplateOf(track, startsAt, naming, "$Number$")
      }]
    }
    if (track.language !== null) options.lang = track.language
    return mpdAdaptationSet(options)
  })

/**
 * What a low-latency MPD states: the part target, and the seconds a rendition's segment being written will last, by
 * rendition, where the source knows it.
 */
export interface LowLatency {
  readonly partTarget: number
  readonly coming?: ReadonlyMap<string, number>
}

/**
 * The segment being written after the last `whole` lists, as long as `coming` says or else as its last: a piece of a
 * low-latency MPD from `from` to `until` lists it when it overlaps the piece, as it keeps any segment that does, so the
 * content beside a break is listed as far as the edge of any piece.
 */
const comingOf = (whole: IndexedRendition, from: number, until: number, coming: LowLatency["coming"]): IndexedRendition["segments"] => {
  const last = whole.segments.at(-1)
  if (last === undefined) return []
  const start = last.start + last.duration
  const duration = coming?.get(whole.id) ?? last.duration
  return start < until - SNAP_SECONDS && start + duration > from + SNAP_SECONDS ? [{ ...last, n: last.n + 1, start, duration }] : []
}

/** How early a chunked Representation's segment may be fetched: once its first part is written. */
const availabilityTimeOffsetOf = ({ segments }: IndexedRendition, partTarget: number) => {
  const last = segments.at(-1)
  return last === undefined ? 0 : round3(Math.max(0, last.duration - partTarget))
}

/**
 * DASH-IF IOP Low-Latency 4.X.3.2: a chunked Representation states how early a segment may be fetched; its last
 * segment may be the one still being written (`comingOf`).
 */
const templatedOf = (rendition: IndexedRendition, partTarget: number, startsAt: number, naming: Naming, by: SegmentAddressing): SegmentTemplate =>
  renditionTemplateOf(rendition, startsAt, naming, by, { availabilityTimeOffset: availabilityTimeOffsetOf(rendition, partTarget), availabilityTimeComplete: false })


/** An event as an MPD carries it: its own scheme and base64 payload, or under `dash: "xml"` an SCTE-35 section as XML; `undefined` for a section XML cannot state. */
const mpdEventOf = ({ bytes, decoded, event }: Marked, dash: AdMarkers["dash"]) => {
  if (dash === "binary" || bytes === null) return { scheme: event.scheme, event, payload: { contentEncoding: "base64", messageData: event.message, foreignXml: [] } }
  const xml = decoded === null ? null : spliceInfoXmlOf(decoded)
  return xml === null ? undefined : { scheme: SCTE35_SCHEMES.xml, event, payload: { contentEncoding: null, messageData: null, foreignXml: [xml] } }
}

/**
 * SCTE 214-1 7.7.2: one `EventStream` per scheme a publisher signalled under, each payload base64 as it arrived, and
 * each `@presentationTime` from the start of the Period it falls in (ISO/IEC 23009-1 5.10.2). Under `dash: "xml"` a
 * signal is a `<scte35:SpliceInfoSection>` instead, under SCTE 214-1's XML scheme.
 */
const eventStreamsOf = (events: ReadonlyArray<Marked>, periodStart: number, dash: AdMarkers["dash"]): NonNullable<Parameters<typeof mpdPeriod>[0]["eventStreams"]> => {
  const written = events.flatMap((marked) => mpdEventOf(marked, dash) ?? [])
  return [...new Set(written.map(({ scheme }) => scheme))].map((scheme) => ({
    schemeIdUri: scheme,
    value: null,
    timescale: TICKS_PER_SECOND,
    presentationTimeOffset: null,
    events: written.filter((each) => each.scheme === scheme).map(({ event, payload }) => ({
      presentationTime: Math.round((event.start - periodStart) * TICKS_PER_SECOND),
      duration: Math.round(event.duration * TICKS_PER_SECOND),
      id: event.id,
      ...payload,
      value: null,
      scte35Binary: null
    }))
  }))
}

/** An ad Period's SVTA2053-2 Ad Creative Signaling: one Event over the whole ad, its message the signaling as given. */
const creativeSignalingOf = (message: string, seconds: number) => ({
  schemeIdUri: CREATIVE_SIGNALING_CLASS,
  value: null,
  timescale: TICKS_PER_SECOND,
  presentationTimeOffset: null,
  events: [{ presentationTime: 0, duration: Math.round(seconds * TICKS_PER_SECOND), id: 0, contentEncoding: "base64" as const, messageData: message, foreignXml: [], value: null, scte35Binary: null }]
})

/** A Representation addressed by its `sidx`, by a `$Number$` template, or by the segment list it was built with. */
const addressedOf = (
  built: MpdRepresentation,
  rendition: IndexedRendition,
  file: SingleFile | undefined,
  templating: Naming | null,
  startsAt: number,
  presentationTimeOffset: number,
  by: SegmentAddressing
): MpdRepresentation => {
  if (file?.index != null) {
    return {
      ...built,
      segmentList: null,
      segmentBase: {
        timescale: rendition.timescale,
        presentationTimeOffset,
        indexRange: rangeOf(file.index),
        initialization: { sourceURL: null, range: rangeOf(file.init) },
        representationIndex: null,
        bitstreamSwitching: null,
        failoverContent: null
      }
    }
  }
  if (templating === null || file !== undefined) return built
  return { ...built, segmentList: null, segmentTemplate: renditionTemplateOf(rendition, startsAt, templating, by) }
}

/** Milliseconds, so a sheet of fractional seconds is still a whole `S@d`. */
const IMAGE_TIMESCALE = 1000

const describedOf = (rendition: IndexedRendition, codecs: string): Parameters<typeof mpdRepresentation>[0] => {
  const options: Parameters<typeof mpdRepresentation>[0] = { id: rendition.id, bandwidth: rendition.bandwidth }
  if (codecs !== "") options.codecs = codecs
  const supplemental = supplementalOf(rendition)
  if (supplemental !== undefined) {
    options.supplementalCodecs = supplemental.codecs
    options.supplementalProfiles = supplemental.brand
  }
  if (rendition.width !== null) options.width = rendition.width
  if (rendition.height !== null) options.height = rendition.height
  if (rendition.frameRate !== undefined) options.frameRate = dashFrameRateOf(rendition.frameRate)
  if (rendition.interlaced) options.scanType = "interlaced"
  if (rendition.sampleRate !== undefined) options.audioSamplingRate = rendition.sampleRate
  if (rendition.channels !== undefined) {
    options.audioChannelConfigurations = [channelConfigurationOf(codecs, rendition.channels)]
  }
  return options
}

/**
 * One AdaptationSet per kind, and for audio one per codec group as `audioGroupsOf` names it, so a player follows a track
 * from Period to Period (DASH-IF IOP 4.3 3.2.12). `representations` are the renditions', in their order.
 */
const adaptationSetsOf = (kind: "video" | "audio", renditions: ReadonlyArray<IndexedRendition>, representations: ReadonlyArray<MpdRepresentation>, accessibility: Accessibility) => {
  if (renditions.length === 0) return []
  const groups = kind === "video" ? [{ id: kind, renditions }] : audioGroupsOf(renditions).flatMap(describedApart)
  return groups.map((group) => {
    const options: Parameters<typeof mpdAdaptationSet>[0] = {
      representations: group.renditions.map((rendition) => representations[renditions.indexOf(rendition)]!),
      contentType: kind,
      mimeType: `${kind}/mp4`,
      id: group.id
    }
    const language = group.renditions[0]!.language
    if (language !== null) options.lang = language
    const colour = colourPropertiesOf(group.renditions[0]!.colour)
    if (colour.length > 0) options.supplementalProperties = colour
    const captions = kind === "video" ? accessibility.closedCaptions : []
    if (captions.length > 0) {
      options.accessibility = [{ schemeIdUri: CEA_608_SCHEME, value: captions.map(({ channel, language }) => (language === null ? channel : `${channel}=${language}`)).join(";"), id: null }]
    }
    if (kind === "audio" && group.renditions[0]!.describesVideo === true) {
      options.roles = [{ schemeIdUri: ROLE_SCHEME, value: "description" }]
      options.accessibility = [{ schemeIdUri: AUDIO_PURPOSE_SCHEME, value: "1", id: null }]
    }
    return mpdAdaptationSet(options)
  })
}

/** An index carrying ID3: beside its media, or in it as a publisher pushed it. */
const signalsId3 = (index: SegmentIndex) => index.id3 !== undefined || (index.events ?? []).some(({ scheme }) => scheme === ID3_SCHEME)

/** MediaPackage's signalling of ID3 in an AdaptationSet: an `InbandEventStream` of AOM's scheme, `@value` `0`. */
const withId3Stream = (set: ReturnType<typeof mpdAdaptationSet>): ReturnType<typeof mpdAdaptationSet> =>
  ({ ...set, baseChildren: { ...set.baseChildren, inbandEventStreams: [...set.baseChildren.inbandEventStreams, { schemeIdUri: ID3_SCHEME, value: "0", timescale: null, presentationTimeOffset: null, events: [] }] } })

/** An audio description is an AdaptationSet of its own, since a player selects it rather than switching to it (DASH-IF IOP 3.9). */
const describedApart = (group: AudioGroup): ReadonlyArray<AudioGroup> => {
  const described = group.renditions.filter(({ describesVideo }) => describesVideo === true)
  if (described.length === 0) return [group]
  const main = group.renditions.filter(({ describesVideo }) => describesVideo !== true)
  return [...(main.length === 0 ? [] : [{ ...group, renditions: main }]), { id: `${group.id}-description`, renditions: described }]
}

/**
 * A break placed on the MPD: where on the index's timeline the content stops (`out`), the seconds its Period lasts, and
 * its place among breaks at the same second, which its Period's id carries.
 */
interface Placed {
  readonly period: AdPeriod
  readonly out: number
  readonly seconds: number
  readonly ordinal: number
}

/**
 * Each break at the segment it starts: a finished stream's at the first one starting at or after `at` (the end, for a
 * post-roll), as an HLS insertion places it; a live one's at `at` itself, which never moves while the window slides off
 * the segment it fell on. A finished stream's break outside a trim is not placed.
 */
const placedOf = (breaks: ReadonlyArray<AdPeriod>, index: SegmentIndex, live: boolean): ReadonlyArray<Placed> => {
  const lead = leadOf(index)
  if (lead === undefined) return []
  const end = durationOf(index)
  const first = lead.segments[0]?.start ?? end
  return breaks.flatMap((period, at): ReadonlyArray<Placed> => {
    const seconds = period.replaces > 0 ? period.replaces : round3(adSecondsOf(period.ads.get(lead.id)!))
    const ordinal = breaks.slice(0, at).filter((each) => each.at === period.at).length
    if (live) return [{ period, out: period.at, seconds, ordinal }]
    if (period.at < first - SNAP_SECONDS || period.at > end + SNAP_SECONDS) return []
    return [{ period, out: lead.segments.find(({ start }) => start >= period.at - SNAP_SECONDS)?.start ?? end, seconds, ordinal }]
  }).sort((a, b) => a.out - b.out)
}

const NUMBERED = /^([^$]*\/)(\d+)(\.[^/?$]*(?:\?[^$]*)?)$/

/** The `$Number$` template every URL of `uris` is, numbered on from the first; `undefined` when they are not one. */
const numberedOf = (uris: ReadonlyArray<string>) => {
  const first = uris[0] === undefined ? null : NUMBERED.exec(uris[0])
  if (first === null) return undefined
  const [, head, number, tail] = first
  const startNumber = Number(number)
  return uris.every((uri, at) => uri === `${head}${startNumber + at}${tail}`) ? { media: `${head}$Number$${tail}`, startNumber } : undefined
}

/**
 * An ad Period's Representation: the rendition's own, playing its ad from the ad's absolute URLs, which carry the
 * viewer's session as an HLS splice lists them; `@presentationTimeOffset` is the ad's first sample time, so its
 * segments stay on their own timeline (DASH-IF Timing Model 9.1). Lists the segments that start inside the Period and
 * are available by `available` seconds into it, as far as the content is listed; `undefined` when none is yet.
 *
 * In a low-latency MPD, `early` is the content's `@availabilityTimeOffset`, which the ad states too, so a player's
 * availability holds across the Period (ISO/IEC 23009-1 5.3.9.2), with `@availabilityTimeComplete` absent, since its
 * segments are whole files (DASH-IF Low-latency Modes 9.X.4.4 3). Only a `SegmentTemplate` states it, so an ad whose
 * URLs are one numbered pattern is addressed by one; any other is listed, available once each segment ends.
 */
const adRepresentationOf = (rendition: IndexedRendition, ad: PeriodAd, seconds: number, available: number, early: number | null) => {
  const { start, timescale } = ad.timeline
  const ticks = (at: number) => Math.round(at * timescale)
  const numbered = early === null || ad.map.includes("$") ? undefined : numberedOf(ad.segments.map(({ uri }) => uri))
  const offset = early === null || numbered === undefined ? 0 : early
  const listed = listedAdSegmentsOf(ad.segments, seconds, available + offset)
  if (listed.length === 0) return undefined
  const timeline = listed.map(({ segment, start: at }) => ({ t: ticks(start) + ticks(at), d: ticks(segment.seconds), r: 0 }))
  if (early !== null && numbered !== undefined) {
    return mpdRepresentation({
      ...describedOf(rendition, ad.codecs),
      segmentTemplate: templateOf(numbered.media, ad.map, [{ n: numbered.startNumber }], { timescale, presentationTimeOffset: ticks(start), timeline }, { availabilityTimeOffset: early })
    })
  }
  return mpdRepresentation({
    ...describedOf(rendition, ad.codecs),
    segmentList: {
      ...mpdSegmentList({ segments: listed.map(({ segment }) => segment.uri), initializationUri: ad.map, timescale, startNumber: 1 }),
      presentationTimeOffset: ticks(start),
      timeline
    }
  })
}

/**
 * DASH-IF IOP 6.4: subtitles are a `text` AdaptationSet in the `subtitle` role, WebVTT as text and TTML as `stpp`.
 * Thumbnails are an `image` AdaptationSet whose grid is an `<EssentialProperty>`, sized as the whole sheet where
 * HLS states one tile, and addressed by a `$Number$` `SegmentTemplate` (IOP 4.3 6.2.6) whose every `S@d` is the whole
 * grid: a thumbnail lasts a tile's duration over its cells, and the last tile in a Period may hold thumbnails past
 * its end, so a partial last sheet keeps its full duration and the Period end cuts it. ISO/IEC 23009-1 5.6.4: one Period `<BaseURL>` per pathway resolves every relative reference
 * under the CDN a client was steered to; a pathway with an empty base serves this origin's own URLs.
 *
 * DASH-IF IOP Part 5: each break is an ad Period, the content split around it, every piece on its own sample times —
 * a piece's `@presentationTimeOffset` is the content's sample time where it resumes, its `@start` that plus the seconds
 * inserted before it — and a Period's `@id` and `@start` are its break's and its content's, so a refresh never moves one
 * it listed (DASH-IF Timing Model 13.6). A piece some rendition lists nothing of, as the sliver of a slate an ad rounded
 * to whole segments leaves, is not a Period: shaka joins Periods by their tracks. A live ad Period lists the ad's
 * segments as far as the content lists its own — to its edge, and in a low-latency MPD to the end of the segment being
 * written — is listed once it has one, and nothing after it until then; a signalled event goes in whichever Period its
 * second falls in.
 */
const mpdOf = (index: SegmentIndex, options: ManifestOptions): WrittenMpd => {
  const { accessibility, breaks, files, live, lowLatency, markers, naming, slate, steering, subtitles, thumbnails, under, window } = options
  const dvb = options.dashProfile !== undefined
  const templated = options.templated || dvb
  const addressing = options.segmentAddressing
  const presentsFrom = window === undefined ? 0 : Math.min(...index.renditions.map(({ segments }) => segments[0]!.start))
  const setOf = (presented: ReadonlyArray<IndexedRendition>, startsAt: number) => (kind: "video" | "audio") => {
    const renditions = presented.filter((rendition) => rendition.kind === kind)
    if (renditions.length === 0) return []
    const representations = renditions.map((rendition) => {
      const file = files?.get(rendition.id)
      const { presentationTimeOffset, timeline } = sampleTimesOf(rendition, startsAt)
      const listed = {
        ...mpdSegmentList({
          segments: rendition.segments.map(({ n }) => naming.segment(rendition.id, n, "m4s")),
          initializationUri: naming.init(rendition.id, rendition.segments[0]?.period?.init),
          timescale: rendition.timescale,
          ...startNumberOf(rendition)
        }),
        presentationTimeOffset
      }
      const options: Parameters<typeof mpdRepresentation>[0] = {
        ...describedOf(rendition, ownCodecsOf(rendition).join(",")),
        segmentList: file === undefined ? { ...listed, timeline } : {
          ...listed,
          initialization: { sourceURL: null, range: rangeOf(file.init) },
          segments: file.segments.map((span) => ({ media: file.uri, mediaRange: rangeOf(span), index: null, indexRange: null })),
          timeline
        }
      }
      if (file !== undefined) options.baseURLs = [mpdBaseURL({ value: file.uri })]
      const built = addressedOf(mpdRepresentation(options), rendition, file, templated ? naming : null, startsAt, presentationTimeOffset, addressing)
      return lowLatency === undefined ? built : { ...built, segmentList: null, segmentTemplate: templatedOf(rendition, lowLatency.partTarget, startsAt, naming, addressing) }
    })
    const sets = adaptationSetsOf(kind, renditions, representations, accessibility)
    return kind === id3CarrierOf(index) && signalsId3(index) ? sets.map(withId3Stream) : sets
  }
  const textOf = (startsAt: number, inPiece: (segment: Pick<IndexedSegment, "start" | "duration">) => boolean) => subtitles.flatMap((subtitles, at) => {
    const segments = subtitles.segments.filter(inPiece)
    const [first] = segments
    if (first === undefined) return []
    const webvtt = subtitles.format === "webvtt"
    const offset = Math.round(startsAt * SUBTITLE_TIMESCALE)
    const listOptions: Parameters<typeof mpdSegmentList>[0] = {
      segments: segments.map(({ n }) => naming.segment(subtitles.id, n, webvtt ? "vtt" : "m4s")),
      timescale: SUBTITLE_TIMESCALE,
      startNumber: first.n
    }
    if (!webvtt) listOptions.initializationUri = naming.init(subtitles.id, undefined)
    const timeline = segments.map(({ duration, start }) => ({ t: Math.round(start * SUBTITLE_TIMESCALE), d: Math.round(duration * SUBTITLE_TIMESCALE), r: 0 }))
    const representation: Parameters<typeof mpdRepresentation>[0] = {
      id: subtitles.id,
      bandwidth: subtitles.bandwidth,
      mimeType: webvtt ? "text/vtt" : "application/mp4",
      segmentList: { ...mpdSegmentList(listOptions), presentationTimeOffset: offset, timeline }
    }
    if (!webvtt) representation.codecs = ttmlCodecsOf(subtitles)
    const built = mpdRepresentation(representation)
    const template = () =>
      templateOf(naming.segment(subtitles.id, "$Number$", webvtt ? "vtt" : "m4s"), webvtt ? undefined : naming.init(subtitles.id, undefined), segments, { timescale: SUBTITLE_TIMESCALE, presentationTimeOffset: offset, timeline })
    const set: Parameters<typeof mpdAdaptationSet>[0] = {
      contentType: "text",
      mimeType: webvtt ? "text/vtt" : "application/mp4",
      id: at === 0 ? "text" : `text-${subtitles.id}`,
      lang: subtitles.language,
      roles: [{ schemeIdUri: ROLE_SCHEME, value: subtitles.kind === "captions" ? "caption" : "subtitle" }],
      representations: [templated ? { ...built, segmentList: null, segmentTemplate: template() } : built]
    }
    if (subtitles.kind === "captions") set.accessibility = [{ schemeIdUri: AUDIO_PURPOSE_SCHEME, value: "2", id: null }]
    return [mpdAdaptationSet(set)]
  })
  const imageOf = (startsAt: number, { spec, window }: (typeof thumbnails)[number]) => {
    const { bandwidth, id, layout, tile } = spec
    const sheet = sheetSecondsOf(spec)
    return {
      ...mpdRepresentation({
        id,
        bandwidth,
        width: tile.width * layout.columns,
        height: tile.height * layout.rows,
        essentialProperties: [mpdThumbnailTile({ columns: layout.columns, rows: layout.rows })]
      }),
      segmentList: null,
      segmentTemplate: templateOf(naming.sheet(id, "$Number$"), undefined, [{ n: window.first }], {
        timescale: IMAGE_TIMESCALE,
        presentationTimeOffset: Math.round(startsAt * IMAGE_TIMESCALE),
        timeline: [{
          t: Math.round((window.start + (window.first - 1) * sheet) * IMAGE_TIMESCALE),
          d: Math.round(sheet * IMAGE_TIMESCALE),
          r: window.last - window.first
        }]
      })
    }
  }
  const imagesOf = (startsAt: number) =>
    [...new Set(thumbnails.map(({ spec }) => spec.contentType))].map((contentType, at) => mpdAdaptationSet({
      contentType: "image",
      mimeType: contentType,
      id: at === 0 ? "image" : `image-${at}`,
      representations: thumbnails.filter(({ spec }) => spec.contentType === contentType).map((each) => imageOf(startsAt, each))
    }))
  const baseURLs = steering?.pathways
    .filter(({ baseUrl }) => baseUrl !== "")
    .map((pathway) => mpdBaseURL({ value: `${pathway.baseUrl}${under}`, serviceLocation: pathway.id }))
  const events = markedOf([...(index.events ?? [])].sort((a, b) => a.start - b.start), markers)
  let taken = 0
  const eventsBefore = (to: number) => {
    const from = taken
    while (taken < events.length && events[taken]!.event.start < to) taken++
    return events.slice(from, taken)
  }
  const periods: Array<ReturnType<typeof mpdPeriod>> = []
  const ads = new Set<number>()
  const firsts = new Map<number, number>()
  const written =(options: Parameters<typeof mpdPeriod>[0], to: number, startsAt: number) => {
    const signalled = eventsBefore(to)
    if (signalled.length > 0) options.eventStreams = [...(options.eventStreams ?? []), ...eventStreamsOf(signalled, startsAt, markers.dash)]
    periods.push(mpdPeriod(options))
  }
  const placed = placedOf([...breaks, ...slate], index, live !== undefined)
  const slated = new Set(slate)
  const listedFrom = Math.min(...index.renditions.flatMap(({ segments }) => segments.slice(0, 1).map(({ start }) => start)))
  const listedTo = Math.max(...(leadOf(index)?.segments.slice(-1).map(({ duration, start }) => start + duration * (lowLatency === undefined ? 1 : 2)) ?? []))
  const presenting = periodsOf(index)
  let shift = -presentsFrom
  let cursor = presentsFrom
  let pending = false
  presenting.forEach(({ renditions, start, text }, at) => {
    if (pending) return
    const end = presenting[at + 1]?.start ?? Number.POSITIVE_INFINITY
    const last = at === presenting.length - 1
    const opens = Math.max(start, presentsFrom)
    let from = Math.max(opens, cursor)
    const piece = (to: number) => {
      const inPiece = (each: Pick<IndexedSegment, "start" | "duration">) => each.start < to - SNAP_SECONDS && each.start + each.duration > from + SNAP_SECONDS
      const kept = renditions.map((rendition) => ({
        ...rendition,
        segments: [
          ...rendition.segments.filter(inPiece),
          ...(last && lowLatency !== undefined ? comingOf(rendition, from, to, lowLatency.coming) : [])
        ]
      }))
      if (placed.length > 0 && kept.some(({ segments }) => segments.length === 0)) return
      const sets = setOf(kept, from)
      const pushed = pushedTextOf(text.map((track) => ({ ...track, segments: track.segments.filter(inPiece) })), from, naming)
      const period: Parameters<typeof mpdPeriod>[0] = {
        adaptationSets: [...sets("video"), ...sets("audio"), ...pushed, ...textOf(from, inPiece), ...(last ? imagesOf(from) : [])],
        id: from === opens ? String(Math.round(start * 1000)) : `${Math.round(start * 1000)}-${Math.round(from * 1000)}`,
        start: from + shift
      }
      if (baseURLs !== undefined) period.baseURLs = baseURLs
      const first = Math.min(...kept.flatMap(({ segments }) => segments.slice(0, 1).map(({ n }) => n)))
      if (Number.isFinite(first)) firsts.set(periods.length, first)
      written(period, to, from)
    }
    const owned = placed.filter(({ out }) => (at === 0 || out >= start - SNAP_SECONDS) && (last || out < end - SNAP_SECONDS))
    for (const { ordinal, out, period, seconds } of owned) {
      if (out > from + SNAP_SECONDS) piece(out)
      if (out + seconds > listedFrom + SNAP_SECONDS) {
        const sets = (["video", "audio"] as const).flatMap((kind) => {
          const hosted = renditions.filter((rendition) => rendition.kind === kind && period.ads.has(rendition.id))
          const representations = hosted.map((rendition) => adRepresentationOf(
            rendition,
            period.ads.get(rendition.id)!,
            seconds,
            live === undefined || slated.has(period) ? Number.POSITIVE_INFINITY : listedTo - out,
            lowLatency === undefined ? null : availabilityTimeOffsetOf(rendition, lowLatency.partTarget)
          ))
          if (representations.includes(undefined)) {
            pending = true
            return []
          }
          return adaptationSetsOf(kind, hosted, representations.flatMap((each) => (each === undefined ? [] : [each])), accessibility)
        })
        if (pending) return
        ads.add(periods.length)
        const signaling = period.signaling === null ? {} : { eventStreams: [creativeSignalingOf(period.signaling, seconds)] }
        written({ adaptationSets: sets, id: adPeriodIdOf(period.at, ordinal), start: out + shift, ...signaling }, out + period.replaces, out)
      }
      if (period.replaces === 0) shift += seconds
      from = Math.max(from, out + period.replaces)
    }
    piece(end)
    cursor = from
  })

  const minBufferTime = options.mpd?.minBufferTime ?? Math.max(...index.renditions.map(targetOf))
  const profiles = options.dashProfile === undefined ? undefined : profilesOf(options.dashProfile, files === undefined)
  const built = live === undefined
    ? mpd(steered({
      type: "static",
      profiles: profiles ?? ["urn:mpeg:dash:profile:isoff-main:2011"],
      mediaPresentationDuration: durationOf(index) + shift,
      minBufferTime,
      periods
    }, steering))
    : dynamicMpd(updatedEvery(live, options.mpd), durationOf(index), minBufferTime, periods, steering, lowLatency, Math.max(0, ...index.renditions.flatMap(({ segments }) => segments.map(({ duration }) => duration))), profiles)
  const settled = settledMpd(built, options.mpd)
  const constrained = dvb ? dvbConstrained(settled) : settled
  return { manifest: { format: "dash", mpd: options.compactness === "standard" ? compacted(constrained) : constrained }, ads, firsts }
}

const REPRESENTATION_ID = "$RepresentationID$"

/** A Representation's template as its AdaptationSet would state it, its id written as `$RepresentationID$` (ISO/IEC 23009-1 5.3.9.4.4). */
const sharedTemplateOf = ({ id, segmentTemplate }: MpdRepresentation): SegmentTemplate | undefined => {
  if (segmentTemplate == null || id.includes("$")) return undefined
  return { ...segmentTemplate, media: idOf(segmentTemplate.media, id), initialization: idOf(segmentTemplate.initialization, id) }
}

const idOf = (text: string | null, id: string) => (text === null ? null : text.split(id).join(REPRESENTATION_ID))

/**
 * MediaPackage's `Compactness` `STANDARD`: an AdaptationSet whose Representations' templates agree once each names its
 * own id as `$RepresentationID$` states that one template, and its Representations none (ISO/IEC 23009-1 5.3.9.1).
 */
const compacted = (written: ReturnType<typeof mpd>): ReturnType<typeof mpd> => ({
  ...written,
  periods: written.periods.map((period) => ({
    ...period,
    adaptationSets: period.adaptationSets.map((set) => {
      const shared = set.representations.map(sharedTemplateOf)
      const [first] = shared
      if (first === undefined || shared.some((each) => each === undefined || JSON.stringify(each) !== JSON.stringify(first))) return set
      return { ...set, segmentTemplate: first, representations: set.representations.map((representation) => ({ ...representation, segmentTemplate: null })) }
    })
  }))
})

const updatedEvery = (live: LiveEdge, settings: MpdSettings | undefined): LiveEdge =>
  live.minimumUpdatePeriod === null || settings?.minimumUpdatePeriod == null ? live : { ...live, minimumUpdatePeriod: settings.minimumUpdatePeriod }

const DVB_DASH = "urn:dvb:dash:profile:dvb-dash:2014"
const DVB_DASH_LIVE = "urn:dvb:dash:profile:dvb-dash:isoff-ext-live:2014"
const DVB_DASH_ON_DEMAND = "urn:dvb:dash:profile:dvb-dash:isoff-ext-on-demand:2014"
/** ETSI TS 102 796 (HbbTV 1.5) E.2.1: the HbbTV ISO BMFF live profile. */
const HBBTV_LIVE = "urn:hbbtv:dash:profile:isoff-live:2012"

/** A broadcast profile's `@profiles`: HbbTV 1.5 its live profile, DVB-DASH its own beside the addressing its segments take. */
const profilesOf = (profile: DashProfile, templated: boolean) => {
  if (profile === "hbbtv-1.5") return [HBBTV_LIVE]
  return [DVB_DASH, templated ? DVB_DASH_LIVE : DVB_DASH_ON_DEMAND]
}
const ROLE_SCHEME = "urn:mpeg:dash:role:2011"
/** TV-Anytime's AudioPurposeCS, which DVB-DASH states accessibility in: 1 for the visually impaired, 2 for the hard of hearing. */
const AUDIO_PURPOSE_SCHEME = "urn:tva:metadata:cs:AudioPurposeCS:2007"
/** DASH-IF IOP 6.4.3: the CEA-608 channels a video AdaptationSet carries, `CC1=eng;CC3=spa`. */
const CEA_608_SCHEME = "urn:scte:dash:cc:cea-608:2015"
/** Apple's media characteristic tag of an audio description. */
const DESCRIBES_VIDEO = "public.accessibility.describes-video"

/**
 * ETSI TS 103 285 4.5 and 6.1.2 over an MPD whose segments are templated: a video or audio AdaptationSet states
 * `@segmentAlignment` and `@startWithSAP`, a video one its `@maxWidth` and `@maxHeight`, and each a `Role`, the first
 * of its kind in a Period `main` and any other `alternate`, so a DVB player picks the one the publisher meant. An audio
 * description is a broadcast-mix one, `alternate` beside its AudioPurposeCS 1 (6.1.2, table 4), in place of its `description`.
 */
const dvbConstrained = (written: ReturnType<typeof mpd>): ReturnType<typeof mpd> => ({
  ...written,
  periods: written.periods.map((period) => ({
    ...period,
    adaptationSets: period.adaptationSets.map((set, at) => {
      if (set.contentType !== "video" && set.contentType !== "audio") return set
      const first = period.adaptationSets.findIndex(({ contentType }) => contentType === set.contentType) === at
      const described = set.accessibility.some(({ schemeIdUri, value }) => schemeIdUri === AUDIO_PURPOSE_SCHEME && value === "1")
      const role = first && !described ? "main" : "alternate"
      const roles = set.roles.length > 0 && !described ? set.roles : [{ schemeIdUri: ROLE_SCHEME, value: role, id: null }]
      const sized = set.contentType === "video"
        ? { maxWidth: Math.max(...set.representations.map(({ width }) => width ?? 0)), maxHeight: Math.max(...set.representations.map(({ height }) => height ?? 0)) }
        : {}
      return { ...set, ...sized, segmentAlignment: true, startWithSAP: 1, roles }
    })
  }))
})

/**
 * `<ContentSteering>` names the server and the pathway to use until it responds. `queryBeforeStart` is
 * deliberately not set: requesting the steering server before any media would put one more network round
 * trip in front of the first frame, and a deployment that wants that trade states it on its own server.
 */
const steered = (options: Parameters<typeof mpd>[0], steering: Steering | undefined): Parameters<typeof mpd>[0] => {
  if (steering === undefined) return options
  return {
    ...options,
    contentSteering: mpdContentSteering({ value: steering.serverUri, defaultServiceLocation: steering.pathways[0]!.id })
  }
}

/**
 * An ended stream keeps its window and stops updating: `@mediaPresentationDuration` set, `@minimumUpdatePeriod` gone (DASH-IF IOP 4.4.3.1).
 * A low-latency one states its ServiceDescription (DASH-IF IOP Low-Latency 4.X.3.2) from its part target and longest segment.
 */
const dynamicMpd = (
  live: LiveEdge,
  duration: number,
  minBufferTime: number,
  periods: Parameters<typeof mpd>[0]["periods"],
  steering: Steering | undefined,
  lowLatency: LowLatency | undefined,
  segmentSeconds: number,
  profiles: Array<string> | undefined
) => {
  const options: Parameters<typeof mpd>[0] = {
    type: "dynamic",
    minBufferTime,
    periods,
    availabilityStartTime: live.availabilityStartTime,
    timeShiftBufferDepth: live.timeShiftBufferDepth
  }
  if (profiles !== undefined) options.profiles = profiles
  if (live.minimumUpdatePeriod === null) options.mediaPresentationDuration = live.mediaPresentationDuration ?? duration
  else options.minimumUpdatePeriod = live.minimumUpdatePeriod
  if (live.presentationDelay != null) options.suggestedPresentationDelay = live.presentationDelay
  if (lowLatency !== undefined) {
    options.serviceDescriptions = [mpdServiceDescription({
      id: 0,
      ...serviceLatencyOf(lowLatency.partTarget, latencyTargetMs(segmentSeconds, lowLatency.partTarget, LATENCY_TARGET_SEGMENTS), PLAYBACK_RATE)
    })]
  }
  const written = mpd(steered(options, steering))
  return live.utcTiming == null ? written : { ...written, utcTiming: [{ schemeIdUri: UTC_TIMING_SCHEME[live.utcTiming.method], value: live.utcTiming.uri }] }
}

/** ISO/IEC 23009-1 5.8.5.7: the schemes a player reads the server's clock by. */
const UTC_TIMING_SCHEME = {
  "http-head": "urn:mpeg:dash:utc:http-head:2014",
  "http-iso": "urn:mpeg:dash:utc:http-iso:2014",
  "http-xsdate": "urn:mpeg:dash:utc:http-xsdate:2014"
} as const

/**
 * Where a live MPD's player reads the time, as MediaPackage's `UtcTiming` states it: `http-head` the `Date` header of a
 * `HEAD` to `uri`, `http-iso` and `http-xsdate` its body as an ISO 8601 or `xs:dateTime` time.
 */
export interface UtcTiming {
  readonly method: keyof typeof UTC_TIMING_SCHEME
  readonly uri: string
}

/** What a top-level manifest states besides the index: protection, live edge, steering, trick play, naming. */
export interface ManifestOptions {
  readonly protection: Protection | undefined
  readonly live: LiveEdge | undefined
  readonly lowLatency: LowLatency | undefined
  /** The CDNs a player may be steered between; `undefined` publishes one set of URLs. */
  readonly steering: Steering | undefined
  /** The trick-play tracks this stream publishes, with the window the origin derived for it. */
  readonly thumbnails: ReadonlyArray<{ readonly spec: ThumbnailSpec; readonly window: SheetWindow }>
  /**
   * The directory this manifest is served from, with a trailing slash and no leading one: `movie-7/`.
   * Only steering needs it — a pathway's base is the root of another CDN, so the path between that root
   * and the manifest's own references has to be put back.
   */
  readonly under: string
  readonly naming: Naming
  /** Renditions written as one file each, by id, whose segments the manifests list as byte ranges. */
  readonly files: ReadonlyMap<string, SingleFile> | undefined
  readonly subtitles: ReadonlyArray<SubtitleTrack>
  readonly accessibility: Accessibility
  /** Each video rendition's I-frame playlist `BANDWIDTH`, by id, which an HLS master lists as an `EXT-X-I-FRAME-STREAM-INF`; an MPD lists none. */
  readonly iFrames: ReadonlyMap<string, number>
  /** DASH addresses segments by a `SegmentTemplate` rather than listing each. */
  readonly templated: boolean
  /** What a video or audio Representation's `SegmentTemplate` names each segment by, its `SegmentTimeline` stated either way. */
  readonly segmentAddressing: SegmentAddressing
  /** The trim window `index` was cut to: the MPD presents from its first segment, on the stream's own media times. */
  readonly window: Window | undefined
  /** The breaks an MPD carries as ad Periods, as `servableMpdOf` accepts them; an HLS master carries none. */
  readonly breaks: ReadonlyArray<AdPeriod>
  /** The Periods a live MPD plays its slate in, as `slatedOf` lists them, each segment already available. */
  readonly slate: ReadonlyArray<AdPeriod>
  /** How SCTE-35 signals are marked and which. */
  readonly markers: AdMarkers
  /** An MPD under a broadcast profile, its segments templated and its AdaptationSets aligned. */
  readonly dashProfile: DashProfile | undefined
  /** `standard` states one `SegmentTemplate` per AdaptationSet whose Representations' agree, MediaPackage's `Compactness`. */
  readonly compactness: "standard" | "none"
  /** How the MPD states each protection system's `<ContentProtection>`: whole in every AdaptationSet, or once and referenced. */
  readonly drmSignaling: DrmSignaling
  /**
   * What opens an MPD Period beyond the source's own and its ads: `drm-key-rotation`, each key change of a rotating
   * protection, and `avails`, each signalled SCTE-35 avail's start and end.
   */
  readonly periodTriggers: ReadonlyArray<PeriodTrigger>
  /** An HLS master's `EXT-X-START`; `null` states none. */
  readonly start: StartTag | null
  /** An HLS master's `EXT-X-SESSION-KEY`s (RFC 8216bis 4.4.6.5), each an `EXT-X-KEY` a media playlist opens under; an MPD states none. */
  readonly sessionKeys: ReadonlyArray<HlsKey>
  readonly mpd: MpdSettings | undefined
}

/** ISO/IEC 23009-1 5.7: what a presentation is, each field `null` where it states none. */
export interface ProgramInformation {
  readonly title: string | null
  readonly source: string | null
  readonly copyright: string | null
  readonly moreInformationUrl: string | null
  readonly lang: string | null
}

/**
 * An MPD's settings beside its index (MediaPackage's `MinBufferTimeSeconds`, `MinUpdatePeriodSeconds` and
 * `ProgramInformation`): `minBufferTime` `null` is the longest segment, `minimumUpdatePeriod` `null` the live source's
 * own, which an ended stream drops either way.
 */
export interface MpdSettings {
  readonly minBufferTime: number | null
  readonly minimumUpdatePeriod: number | null
  readonly programInformation: ProgramInformation | null
  /** MediaPackage's `BaseUrls`: the MPD-level `<BaseURL>`s every relative reference resolves under, in order; empty states none. */
  readonly baseUrls: ReadonlyArray<DashBaseUrl>
  readonly dvb: DvbSettings | null
}

/**
 * A `<BaseURL>`, as MediaPackage's `DashBaseUrl`: `dvbPriority` (lower first) and `dvbWeight` (a share among equal
 * priorities) are how a DVB player chooses between several (ETSI TS 103 285 10.8.2.1, `dvb:priority` and `dvb:weight`).
 * `null` states none.
 */
export interface DashBaseUrl {
  readonly url: string
  readonly serviceLocation: string | null
  readonly dvbPriority: number | null
  readonly dvbWeight: number | null
}

/** MediaPackage's `DvbSettings`: the font a DVB player downloads for subtitles, and where it reports its errors. */
export interface DvbSettings {
  readonly fontDownload: DvbFontDownload | null
  readonly errorMetrics: ReadonlyArray<DvbErrorMetric>
}

/**
 * ETSI TS 103 285 7.2.1: a `<SupplementalProperty schemeIdUri="urn:dvb:dash:fontdownload:2014" value="1">` on every
 * subtitle AdaptationSet with its `dvb:url`, `dvb:fontFamily` and `dvb:mimeType`, so a player that cannot fetch the font
 * still presents the subtitles.
 */
export interface DvbFontDownload {
  readonly url: string
  readonly fontFamily: string
  readonly mimeType: "application/font-sfnt" | "application/font-woff"
}

/**
 * ETSI TS 103 285 10.12.3: a `<Reporting schemeIdUri="urn:dvb:dash:reporting:2014" value="1">` under `<Metrics
 * metrics="DVBErrors">`, where a player reports its errors; `probability` the thousandths of players that report, `null`
 * stating none, which is every one.
 */
export interface DvbErrorMetric {
  readonly reportingUrl: string
  readonly probability: number | null
}

const DVB_FONT_DOWNLOAD = "urn:dvb:dash:fontdownload:2014"
const DVB_REPORTING = "urn:dvb:dash:reporting:2014"
const DVB_ERRORS = "DVBErrors"

const settledMpd = (written: ReturnType<typeof mpd>, settings: MpdSettings | undefined): ReturnType<typeof mpd> => {
  if (settings === undefined) return written
  const { baseUrls, dvb, programInformation } = settings
  const settled = dvb === null ? written : dvbStated(written, dvb)
  return {
    ...settled,
    baseURLs: [...settled.baseURLs, ...baseUrls.map(baseUrlOf)],
    programInformations: programInformation === null ? settled.programInformations : [programInformationOf(programInformation)]
  }
}

const programInformationOf = ({ copyright, lang, moreInformationUrl, source, title }: ProgramInformation) => ({ title, source, copyright, lang, moreInformationURL: moreInformationUrl })

const baseUrlOf = ({ dvbPriority, dvbWeight, serviceLocation, url }: DashBaseUrl): MpdBaseURL => {
  const base: MpdBaseURL = mpdBaseURL(serviceLocation === null ? { value: url } : { value: url, serviceLocation })
  if (dvbPriority !== null) base.dvbPriority = dvbPriority
  if (dvbWeight !== null) base.dvbWeight = dvbWeight
  return base
}

const dvbStated = (written: ReturnType<typeof mpd>, { errorMetrics, fontDownload }: DvbSettings): ReturnType<typeof mpd> => ({
  ...written,
  metrics: errorMetrics.length === 0 ? written.metrics : [...written.metrics, { metrics: DVB_ERRORS, reporting: errorMetrics.map(reportingOf), ranges: [] }],
  periods: fontDownload === null ? written.periods : written.periods.map((period) => ({
    ...period,
    adaptationSets: period.adaptationSets.map((set) => (set.contentType === "text" ? { ...set, supplementalProperties: [...set.supplementalProperties, fontDownloadOf(fontDownload)] } : set))
  }))
})

const reportingOf = ({ probability, reportingUrl }: DvbErrorMetric) => ({
  schemeIdUri: DVB_REPORTING,
  value: "1",
  id: null,
  foreignAttributes: probability === null ? { "dvb:reportingUrl": reportingUrl } : { "dvb:reportingUrl": reportingUrl, "dvb:probability": String(probability) }
})

const fontDownloadOf = ({ fontFamily, mimeType, url }: DvbFontDownload) => ({
  schemeIdUri: DVB_FONT_DOWNLOAD,
  value: "1",
  id: null,
  foreignAttributes: { "dvb:url": url, "dvb:fontFamily": fontFamily, "dvb:mimeType": mimeType }
})

/**
 * MediaPackage's `SegmentTemplateFormat` with a timeline: `$Number$` (`NUMBER_WITH_TIMELINE`) or `$Time$`
 * (`TIME_WITH_TIMELINE`), each segment then named by its `S@t`, the sample time it starts at in its own timescale.
 */
export type SegmentAddressing = "$Number$" | "$Time$"

/** MediaPackage's `DashProfile`: DVB-DASH (ETSI TS 103 285) or `HBBTV_1_5` (ETSI TS 102 796). */
export type DashProfile = "dvb-dash" | "hbbtv-1.5"

/** MediaPackage's DASH period triggers `DRM_KEY_ROTATION` and `AVAILS`. */
export type PeriodTrigger = "drm-key-rotation" | "avails"

/** A finished stream's manifest with nothing stated beside its index: clear, VOD, every signal marked as it arrived. */
export const PLAIN_MANIFEST: Omit<ManifestOptions, "naming"> = {
  protection: undefined,
  live: undefined,
  lowLatency: undefined,
  steering: undefined,
  thumbnails: [],
  under: "",
  files: undefined,
  subtitles: [],
  accessibility: NO_ACCESSIBILITY,
  iFrames: new Map(),
  templated: false,
  segmentAddressing: "$Number$",
  window: undefined,
  breaks: [],
  slate: [],
  markers: AD_MARKERS,
  dashProfile: undefined,
  compactness: "none",
  drmSignaling: "individual",
  periodTriggers: [],
  start: null,
  sessionKeys: [],
  mpd: undefined
}

/**
 * The `EXT-X-IMAGES-ONLY` playlist a trick-play track publishes: one sheet per segment, numbered by the sheet so a
 * reload sees the window move, each covering `columns * rows * secondsPerTile` seconds and stating its own
 * `EXT-X-TILES`. Image Media Playlist for HLS 0.4: the last `EXTINF` runs to the end of the presentation, and each
 * tile shows for `DURATION` or the time remaining, so a partial last sheet keeps the grid's `LAYOUT` and `DURATION`
 * and lists only the seconds it covers, and a trim's first sheet only the seconds from `from`, where the trim's media
 * playlists begin.
 *
 * @internal
 */
export const thumbnailPlaylistOf = (spec: ThumbnailSpec, window: SheetWindow, live: boolean, naming: Naming): Manifest => {
  const seconds = sheetSecondsOf(spec)
  const tiles = hlsTiles({ resolution: spec.tile, layout: spec.layout, duration: spec.secondsPerTile })
  const own = (path: string) => relativeTo(naming.playlist(spec.id), path)
  const numbers = Array.from({ length: window.last - window.first + 1 }, (_, at) => ({ n: window.first + at }))
  const segments = numbers.map(({ n }) =>
    hlsSegment({ uri: own(naming.sheet(spec.id, n)), duration: round3(Math.min(window.start + n * seconds, window.end) - Math.max(window.start + (n - 1) * seconds, window.from)), tiles }))
  const playlist = scaffoldOf(numbers, segments, targetOf({ segments: [{ duration: seconds }] }), undefined, live ? "open" : "vod", false)
  return { format: "hls", playlist: hlsMediaPlaylist({ ...playlist, imagesOnly: true }) }
}

type MediaPlaylist = Parameters<typeof hlsMediaPlaylist>[0]

/**
 * What every media playlist states around its segments: its target, its first segment's number, the discontinuities
 * before it, and how it ends — `vod` a whole presentation, `ended` a live one that stopped, `open` one still growing.
 */
const scaffoldOf = (
  listed: ReadonlyArray<{ readonly n: number }>,
  segments: MediaPlaylist["segments"],
  targetDuration: number,
  discontinuitySequence: number | undefined,
  end: "vod" | "ended" | "open",
  event: boolean
): MediaPlaylist => {
  const options: MediaPlaylist = { segments, targetDuration, independentSegments: true }
  const [first] = listed
  if (first !== undefined) options.mediaSequence = first.n
  if (discontinuitySequence !== undefined) options.discontinuitySequence = discontinuitySequence
  if (end === "vod") options.playlistType = "VOD"
  else if (event) options.playlistType = "EVENT"
  if (end !== "open") options.endlist = true
  return options
}

const endOf = (live: Pick<LiveEdge, "minimumUpdatePeriod"> | undefined) => {
  if (live === undefined) return "vod"
  return live.minimumUpdatePeriod === null ? "ended" : "open"
}

/**
 * RFC 8216bis 6.2.1: `EXT-X-VERSION` SHOULD NOT exceed what the playlist's tags require, since a client
 * MUST NOT play a version it does not support. Stated last, over what a ladder filter left.
 */
export const versioned = (manifest: Manifest): Manifest =>
  manifest.format === "hls" ? { ...manifest, playlist: { ...manifest.playlist, version: hlsVersionOf(manifest.playlist) } } : manifest

/**
 * The stream's top document: an HLS master playlist or the MPD. A master ignores `protection` — HLS keys live per rendition.
 */
export const manifestOf = (index: SegmentIndex, format: "hls" | "dash", options: ManifestOptions): Manifest => {
  if (format === "hls") return signalled(masterOf(index, options), options.protection)
  const { periodTriggers, protection } = options
  const byPeriod = periodTriggers.includes("drm-key-rotation") && protection?.rotation !== undefined
  const byAvail = periodTriggers.includes("avails") ? availPeriodsIn(index, options.markers) : index
  const written = signalledMpd(mpdOf(byPeriod ? keyPeriodsIn(byAvail, protection) : byAvail, options), protection, byPeriod)
  return options.drmSignaling === "referenced" ? referencedOf(written) : written
}

/**
 * MediaPackage's DASH `DrmSignaling` `REFERENCED`: each Period declares a system's `<ContentProtection>`, its `pssh` and
 * other data, once under an `@refId`, and every AdaptationSet and Representation in it names that by `@ref` alone
 * (ISO/IEC 23009-1 5th edition 5.8.4.1, DASH-IF IOP v5 Part 6), so a key-rotation Period declares its own. The
 * `mp4protection` descriptor carries no system data and is stated as it is.
 */
const referencedOf = (manifest: Manifest): Manifest => {
  if (manifest.format !== "dash") return manifest
  let declaredCount = 0
  return {
    ...manifest,
    mpd: {
      ...manifest.mpd,
      periods: manifest.mpd.periods.map((period) => {
        const declared = new Map<string, ContentProtection>()
        const referenced = (protections: ReadonlyArray<ContentProtection>) => protections.map((protection): ContentProtection => {
          const { foreignXml, psshBoxes, schemeIdUri, value } = protection
          if (psshBoxes.length === 0 && foreignXml.length === 0) return protection
          const data = JSON.stringify([schemeIdUri, value, psshBoxes.map(hexOf), foreignXml])
          const known = declared.get(data) ?? { ...protection, refId: `${REF_ID_PREFIX}${declaredCount++}` }
          declared.set(data, known)
          return { schemeIdUri, value, keyId: null, refId: null, ref: known.refId, psshBoxes: [], foreignXml: [] }
        })
        const adaptationSets = period.adaptationSets.map((set) => ({
          ...set,
          contentProtections: referenced(set.contentProtections),
          representations: set.representations.map((representation) => ({ ...representation, contentProtections: referenced(representation.contentProtections) }))
        }))
        return { ...period, contentProtections: [...period.contentProtections, ...declared.values()], adaptationSets }
      })
    }
  }
}

const REF_ID_PREFIX = "cp"

/** MediaPackage's DASH `DrmSignaling`: `individual` states every `<ContentProtection>` whole, `referenced` each system's data once. */
export type DrmSignaling = "individual" | "referenced"

/** Which segments state a wall-clock time: `epoch` is presentation time zero, so a segment's `start` places it. */
const datesFor = (segments: ReadonlyArray<Pick<IndexedSegment, "n" | "start" | "discontinuity">>, epoch: number, every: number | null | undefined): ReadonlyMap<number, number> => {
  const dated = new Map<number, number>()
  let last: number | null = null
  for (const segment of segments) {
    const at = epoch + segment.start * 1000
    if (last === null || segment.discontinuity === true || (every != null && at - last >= every * 1000)) {
      dated.set(segment.n, at)
      last = at
    }
  }
  return dated
}

/**
 * RFC 8216bis 4.4.5.1: one `EXT-X-DATERANGE` per SCTE-35 signal, dated by where it falls on the stream's timeline, and
 * `CUE=OUT` for one that states a duration — an opportunity to leave the stream rather than a bare marker.
 */
const dateRangesOf = (signals: ReadonlyArray<Marked & { readonly bytes: Uint8Array }>, epoch: number) =>
  signals.map(({ bytes, event }) => {
    const options: Parameters<typeof hlsDateRange>[0] = {
      id: String(event.id),
      startDate: new Date(epoch + event.start * 1000).toISOString(),
      scte35Out: `0x${hexOf(bytes).toUpperCase()}`,
      clientAttributes: dateRangeAttributesOf(event)
    }
    if (event.duration > 0) {
      options.plannedDuration = event.duration
      options.cue = "OUT"
    }
    return hlsDateRange(options)
  })

/**
 * The epoch an undated finished playlist is dated from so its signals' `EXT-X-DATERANGE`s have a program date time to
 * fall on (RFC 8216bis 4.4.5.1): `1970-01-01T00:00:00Z` at the stream's second 0, as an interstitial's `START-DATE` is
 * written; none for a playlist that carries no date range.
 */
const undatedEpochOf = (markers: AdMarkers, signals: ReadonlyArray<unknown>) => (markers.hls === "daterange" && signals.length > 0 ? 0 : undefined)

const signalsIn = (events: ReadonlyArray<TimedEvent>, markers: AdMarkers) =>
  markedOf(events, markers).flatMap(({ bytes, decoded, event }) => (bytes === null ? [] : [{ bytes, decoded, event }]))

export type HlsKey = ReturnType<typeof hlsKey>

/**
 * Each key once, as RFC 8216bis 4.4.6.5 allows no two `EXT-X-SESSION-KEY`s with the same attributes.
 *
 * @internal
 */
export const distinctKeys = (keys: ReadonlyArray<HlsKey>) => {
  const stated = keys.map((key) => JSON.stringify(key))
  return keys.filter((_, at) => stated.indexOf(stated[at]!) === at)
}

/**
 * The `EXT-X-KEY`s a CMAF stream's media playlists open under, one per system and `KEYFORMAT`, an audio rendition's
 * under a separate audio key, a rotating rendition's those of its first listed segment's crypto period.
 *
 * @internal
 */
export const cmafSessionKeysOf = (index: SegmentIndex, protection: Protection): ReadonlyArray<HlsKey> =>
  distinctKeys(index.renditions.flatMap(({ kind, segments: [first], trackId }) => {
    const own = protectionFor(protection, kind)
    return own.rotation === undefined || first === undefined ? cmafKeysOf(own) : rotatedKeysOf(own, trackId)(first.n).keys
  }))

/**
 * A protected rendition over MPEG-TS: by its number, the `EXT-X-KEY` each segment is encrypted under,
 * stated on every segment since a rotation may change it.
 */
export type KeyedTs = ReadonlyMap<number, HlsKey>

/**
 * RFC 8216bis 5.2: with no `IV` a player uses the media sequence number of the segment, and of a part's
 * parent segment, which is the IV each is sealed under.
 *
 * @internal
 */
export const aes128KeyOf = (uri: string): HlsKey => hlsKey({ method: "AES-128", uri })

const FAIRPLAY_KEY_FORMAT = "com.apple.streamingkeydelivery"

/**
 * A SAMPLE-AES key with the `IV` stated: SAMPLE-AES restarts at the protection's constant IV, which no
 * media sequence number is. With no `KEYFORMAT` it is `identity`, a key the player fetches from `uri`.
 *
 * @internal
 */
export const sampleAesKeyOf = (uri: string, iv: Uint8Array): HlsKey => hlsKey({ method: "SAMPLE-AES", uri, iv: `0x${hexOf(iv)}` })

/**
 * FairPlay's SAMPLE-AES key as `drm` signals it over CMAF.
 *
 * @internal
 */
export const fairplayKeyOf = (uri: string, iv: Uint8Array): HlsKey =>
  hlsKey({ method: "SAMPLE-AES", uri, iv: `0x${hexOf(iv)}`, keyFormat: FAIRPLAY_KEY_FORMAT, keyFormatVersions: [1] })

/** Trailing parts follow the last segment's `EXT-X-KEY`, so they are listed only when it is their segment's key. */
const trailingKeyed = (keyOf: ((n: number) => string) | undefined, listed: ReadonlyArray<{ readonly n: number }>, writing: number) => {
  if (keyOf === undefined) return true
  const last = listed.at(-1)
  return last !== undefined && keyOf(last.n) === keyOf(writing)
}

/**
 * The protection segment `n` of a rotating track is signalled under: its crypto period's key and systems, the
 * protection's own FairPlay URI kept only for the kid it names.
 */
const periodProtectionOf = (protection: Protection, trackId: number, n: number): Protection => {
  const stated: ReadonlyArray<object> = keyForTrack(protection, trackId)?.periods ?? []
  const periods = stated.filter((period): period is SegmentKeyPeriod => "segment" in period)
  const current = periods.findLast(({ segment }) => segment <= n) ?? periods[0]
  if (current === undefined) return protection
  const { fairplayKeyUri, ...rest } = protection
  const own: Protection = { ...rest, keys: [{ trackId, kid: current.kid, key: current.key }], systems: current.systems ?? protection.systems }
  return fairplayKeyUri !== undefined && sameBytes(current.kid, defaultKidOf(protection)) ? { ...own, fairplayKeyUri } : own
}

/** The `EXT-X-KEY`s `drm` signals a CMAF protection by, one per system with its `KEYFORMAT`. */
const cmafKeysOf = (protection: Protection): ReadonlyArray<HlsKey> => {
  const one = pipeManifest({ format: "hls", playlist: hlsMediaPlaylist({ targetDuration: 1, segments: [hlsSegment({ uri: "", duration: 1 })] }) }, [drm(drmOptionsOf(protection))])
  return one.format === "hls" && one.playlist.kind === "media" ? one.playlist.segments[0]?.keys ?? [] : []
}

/**
 * A rotating CMAF rendition's `EXT-X-KEY`s by segment: each segment's crypto period's, written where they change, so a
 * sliding window opens with the key of its first segment (RFC 8216bis 4.4.4.4).
 */
const rotatedKeysOf = (protection: Protection, trackId: number) => {
  const signalled = new Map<string, ReadonlyArray<HlsKey>>()
  return (n: number) => {
    const own = periodProtectionOf(protection, trackId, n)
    const kid = hexOf(defaultKidOf(own))
    const keys = signalled.get(kid) ?? cmafKeysOf(own)
    signalled.set(kid, keys)
    return { kid, keys }
  }
}


/** How one rendition's media playlist is written: every field is the caller's to state. */
export interface MediaPlaylistOptions {
  /** CMAF, clear MPEG-TS, or protected MPEG-TS with each segment's `EXT-X-KEY`. */
  readonly segments: "cmaf" | "ts" | KeyedTs
  readonly protection: Protection | undefined
  /** A sliding window; `undefined` writes the whole presentation as VOD. */
  readonly live: LiveEdge | undefined
  /** The segment being written and the parts each listed segment retains; `undefined` offers no parts. */
  readonly partial: LivePartial | undefined
  readonly naming: Naming
  /** The rendition written as one file, its segments byte ranges of it. */
  readonly file: SingleFile | undefined
  /** Epoch milliseconds a VOD playlist's presentation time zero falls on, which dates it; `undefined` dates none. */
  readonly epoch: number | undefined
  /** A window's target kept from the whole rendition's; `undefined` is the listed segments' own. */
  readonly targetDuration: number | undefined
  readonly markers: AdMarkers
  /** Every other rendition's newest segment and part, stated as `EXT-X-RENDITION-REPORT` where the playlist offers parts (RFC 8216bis 4.4.5.4). */
  readonly reports: ReadonlyArray<RenditionReport>
  /** Where a player starts playing, `EXT-X-START` (RFC 8216bis 4.4.2.2); `null` states none. */
  readonly start: StartTag | null
}

/**
 * MediaPackage's `StartTag`: `timeOffset` seconds from the playlist's start, or before its end when negative, and
 * whether a player starts `precise`ly there rather than at the segment holding it.
 */
export interface StartTag {
  readonly timeOffset: number
  readonly precise: boolean
}

export interface RenditionReport {
  readonly rendition: string
  readonly lastMsn: number
  readonly lastPart: number | null
}

/**
 * One rendition's HLS media playlist; given a live edge a sliding window instead, with no `ENDLIST` until the stream ends, dated
 * (RFC 8216bis 4.4.4.6) on the first segment, after every discontinuity, and once the interval has passed. A VOD playlist
 * written with an `epoch` is dated the same way.
 * MPEG-TS segments carry their own codec setup, so they list no `EXT-X-MAP`; a protected rendition over
 * MPEG-TS states its `EXT-X-KEY` on each. A part (4.4.4.9) is a byte range of its parent segment in CMAF, and
 * in MPEG-TS a resource of its own, since a TS part is remuxed rather than cut.
 */
export const hlsMediaOf = (index: SegmentIndex, rendition: IndexedRendition, written: MediaPlaylistOptions): Manifest => {
  const { file, live, markers, naming, partial, segments } = written
  const { id } = rendition
  const signals = index.events === undefined ? [] : signalsIn(index.events, markers)
  const cues = markers.hls === "scte35-enhanced" ? enhancedTagsOf(signals, rendition.segments, SNAP_SECONDS) : new Map<number, ReadonlyArray<string>>()
  const own = (path: string) => relativeTo(naming.playlist(id), path)
  const extension = segments === "cmaf" ? "m4s" : "ts"
  const partOf = (n: number, part: LivePart, at: number) =>
    segments === "cmaf"
      ? hlsPart({ uri: own(naming.segment(id, n, "m4s")), duration: part.duration, byteRange: { length: part.size, offset: part.offset }, independent: part.independent })
      : hlsPart({ uri: own(naming.part(id, n, at)), duration: part.duration, independent: part.independent })
  const epoch = live === undefined ? written.epoch ?? undatedEpochOf(markers, signals) : live.availabilityStartTime
  const dating = epoch === undefined ? undefined : datesFor(rendition.segments, epoch, live?.programDateTimeInterval)
  const rotated = segments === "cmaf" && written.protection?.rotation !== undefined ? rotatedKeysOf(written.protection, rendition.trackId) : undefined
  const listed = rendition.segments.map(({ discontinuity, duration, n, period }) => {
    const span = file?.segments[rendition.segments.findIndex((each) => each.n === n)]
    const made: Parameters<typeof hlsSegment>[0] = { uri: own(naming.segment(id, n, extension)), duration, discontinuityBefore: discontinuity ?? false }
    if (segments === "cmaf") made.map = file === undefined ? own(naming.init(id, period?.init)) : hlsMap({ uri: own(file.uri), byteRange: { length: file.init.size, offset: file.init.offset } })
    if (file !== undefined && span !== undefined) {
      made.uri = own(file.uri)
      made.byteRange = { length: span.size, offset: span.offset }
    }
    const keyed = segments === "cmaf" || segments === "ts" ? undefined : segments.get(n)
    if (keyed !== undefined) made.keys = [keyed]
    if (rotated !== undefined) made.keys = [...rotated(n).keys]
    const dated = dating?.get(n)
    if (dated !== undefined) made.programDateTime = dated
    const retained = partial?.retained.get(n)
    if (retained !== undefined) made.parts = retained.map((part, at) => partOf(n, part, at))
    const cued = cues.get(n)
    if (cued !== undefined) made.unknownTags = [...cued]
    return hlsSegment(made)
  })
  const options = scaffoldOf(rendition.segments, listed, written.targetDuration ?? targetOf(rendition), rendition.discontinuitySequence, endOf(live), live?.playlistType === "event")
  if (epoch !== undefined && markers.hls === "daterange" && signals.length > 0) options.dateRanges = dateRangesOf(signals, epoch)
  if (written.start !== null) options.start = written.start
  if (partial !== undefined && partial.partTarget > 0) {
    options.partTarget = partial.partTarget
    options.serverControl = { canBlockReload: true, partHoldBack: partHoldBack(partial.partTarget) }
    const tsKeyOf = segments === "cmaf" || segments === "ts" ? undefined : (n: number) => segments.get(n)?.uri ?? ""
    const keyOf = rotated === undefined ? tsKeyOf : (n: number) => rotated(n).kid
    const keyed = trailingKeyed(keyOf, rendition.segments, partial.n)
    options.trailingParts = keyed ? partial.parts.map((part, at) => partOf(partial.n, part, at)) : []
    if (keyed && partial.hint !== null) {
      options.preloadHints = [
        segments === "cmaf"
          ? { type: "PART", uri: own(naming.segment(id, partial.n, "m4s")), byteRangeStart: partial.hint }
          : { type: "PART", uri: own(naming.part(id, partial.n, partial.parts.length)) }
      ]
    }
    const up = "../".repeat(naming.playlist(id).split("/").length - 1)
    options.renditionReports = written.reports.map(({ lastMsn, lastPart, rendition: other }) => ({ uri: up + naming.playlist(other), lastMsn, lastPart }))
  }
  const playlist: Manifest = { format: "hls", playlist: hlsMediaPlaylist(options) }
  return segments === "cmaf" && rotated === undefined ? signalled(playlist, written.protection) : playlist
}

/**
 * A live source's text track as an HLS media playlist: each pushed fragment a segment of the same number, dated,
 * sequenced and broken where its own timeline is — a `wvtt` fragment as a WebVTT segment, a `stpp` one served as it is,
 * an IMSC segment after the `EXT-X-MAP` of its init (RFC 8216bis 3.1.5, Apple's HLS authoring 5.4). A channel whose
 * media playlists block their reload states that this one does too (RFC 8216bis 6.2.5.2), with no parts of its own,
 * since a text fragment is pushed whole.
 */
export const textPlaylistOf = (text: IndexedText, naming: Naming, live: LiveEdge, canBlockReload: boolean): Manifest => {
  const own = (path: string) => relativeTo(naming.playlist(text.id), path)
  const dating = datesFor(text.segments, live.availabilityStartTime, live.programDateTimeInterval)
  const imsc = isStpp(text.codecs)
  const segments = text.segments.map(({ discontinuity, duration, n, period }) => {
    const made: Parameters<typeof hlsSegment>[0] = { uri: own(naming.segment(text.id, n, imsc ? "m4s" : "vtt")), duration, discontinuityBefore: discontinuity ?? false }
    if (imsc) made.map = own(naming.init(text.id, period?.init))
    const dated = dating.get(n)
    if (dated !== undefined) made.programDateTime = dated
    return hlsSegment(made)
  })
  const options = scaffoldOf(text.segments, segments, targetOf(text), text.discontinuitySequence, live.minimumUpdatePeriod === null ? "ended" : "open", live.playlistType === "event")
  if (canBlockReload) options.serverControl = { canBlockReload: true }
  return { format: "hls", playlist: hlsMediaPlaylist(options) }
}

/**
 * The subtitle track's VOD media playlist: one WebVTT or TTML segment per media segment length. Given a live edge, the
 * track is a window instead, every segment dated as the edge says, under the whole track's `targetDuration`.
 */
export const subtitlePlaylistOf = (subtitles: SubtitleTrack, naming: Naming, live: { readonly edge: LiveEdge; readonly targetDuration: number } | null): Manifest => {
  const own = (path: string) => relativeTo(naming.playlist(subtitles.id), path)
  const webvtt = subtitles.format === "webvtt"
  const map = webvtt ? {} : { map: own(naming.init(subtitles.id, undefined)) }
  const dating = live === null ? undefined : datesFor(subtitles.segments, live.edge.availabilityStartTime, live.edge.programDateTimeInterval)
  const segments = subtitles.segments.map(({ duration, n }) => {
    const made: Parameters<typeof hlsSegment>[0] = { uri: own(naming.segment(subtitles.id, n, webvtt ? "vtt" : "m4s")), duration, ...map }
    const dated = dating?.get(n)
    if (dated !== undefined) made.programDateTime = dated
    return hlsSegment(made)
  })
  return { format: "hls", playlist: hlsMediaPlaylist(scaffoldOf(subtitles.segments, segments, live === null ? targetOf(subtitles) : live.targetDuration, undefined, endOf(live?.edge), live?.edge.playlistType === "event")) }
}
