import { sum } from "beeframe/base/Numbers"
import { breakKeyOf } from "beeframe/spec/sessions/Domain"
import { type Result } from "beeframe/base/Result"
import { type Gen, all, attempt, fail, forEach, isClosing } from "beeframe/gen/Gen"
import { getInitSegmentTimescales, type HlsPlaylist, MalformedInputError } from "mediabunny"
import type { Builds } from "../media/Builds.ts"
import type { CoreOptions } from "../platform/Options.ts"
import { bundleAsset, type Bundle, BUNDLE_NAMING, bundleFileOf, Manifests } from "beeframe/studio/livesim/Bundle"
import type { EncodeError, Overloaded, PackageError, UnsupportedStream } from "beeframe/spec/media/Errors"
import { liveAt, type LiveEnd, liveEndOf, segmentStartOf } from "beeframe/studio/livesim/Live"
import { cueFlawsOf, flawedMediaPlaylist, isScte35Fault } from "beeframe/studio/manifest/Scte35"
import type { Fault, GeneratedSource, ProxySource, Source, Stitch, StreamSpec } from "beeframe/spec/media/Spec"
import { MASTERS, playPathOf } from "beeframe/spec/scenarios/Domain"
import { clipSlotBytes } from "./ClipSlots.ts"
import { AD_PATH, type BreakDates, emptyStitchTrack, noteStitches } from "beeframe/breaks/Domain"
import { anchorOf, type Marker } from "beeframe/studio/manifest/StitchClock"
import { clipCodecOf, clipFactsOf, clipFor, type ClipPlaylists, clipPlaylistsOf, factsOf, mismatchesOf, planRefusalOf, unmatchedOf, type UpstreamRendition } from "beeframe/breaks/Clips"
import { clipStreamOf, defaultClips, generatedClipOf } from "beeframe/studio/manifest/GeneratedClips"
import { UnsupportedUpstream, type UpstreamError, UpstreamInvalid, UpstreamUnreachable } from "beeframe/spec/proxy/Errors"
import { bodyOf as lineBodyOf, containerOf, type Group, kindOf, mapOf, mapTagAt, parsedOf, type Rendition, renditionsOf, segmentsIn, targetDurationOf, type TrackName, tracksOf, trimmedTo, variantsOf } from "beeframe/breaks/Hls"
import { faultPlaylist } from "beeframe/studio/manifest/HlsFaults"
import { ASSET_LIST, assetListOf, INTERSTITIAL_PATH, type Placed, stitchRefusalsOf, withClipCodecs } from "beeframe/breaks/HlsStitch"
import { mpdInitOf, mpdRenditionsOf, mpdStitchRefusals } from "beeframe/studio/manifest/MpdWalk"
import { type Noted, noteSegments, type RunSegments, segmentTimeOf, withSegments } from "beeframe/studio/manifest/Segments"
import { faultMpd } from "beeframe/studio/manifest/MpdFaults"
import { type DashBreak, dashAdPathOf, emptyDashStitch, LOOKAHEAD_SEGMENTS, markedTrackOf, markerOf, markersOf, type MpdStitching } from "beeframe/studio/manifest/MpdStitch"
import { type Fetched, type Remote, timedOut, unreachableWith } from "beeframe/studio/proxy/Remote"
import { hlsOf } from "beeframe/studio/proxy/Upstream"
import { type AdEntry, type Located, type LoadedRun, type Run, type RunDelta, type Runs, runsOf, type SpliceAnchor } from "./Runs.ts"
import { type Links, linksOf } from "beeframe/studio/manifest/Links"
import { fileOf, resolved, withoutQuery } from "beeframe/breaks/Url"
import { isDirective, type Local, unshifted } from "beeframe/studio/manifest/Links"
import { isNonEmpty } from "beeframe/base/Arrays"

const GENERATED = "http://generated.invalid/"

const encoder = new TextEncoder()

type BuildError = UnsupportedStream | EncodeError | PackageError | Overloaded

/** Per stitch, its clip streams. */
type Clips = ReadonlyArray<ReadonlyArray<StreamSpec>>

export interface Playlist {
  readonly status: number
  readonly text: string
  readonly upstreamMs: number | null
  readonly faults: ReadonlyArray<Fault>
  readonly targetDuration: number | null
  /** `null` for an upstream's failure passed through, whose body is neither. */
  readonly format: "hls" | "dash" | null
  /** The latest ad break the served playlist listed. */
  readonly stitch: Marker | null
  /** Break plan entries this load numbered or changed, per break and track. */
  readonly breaks: ReadonlyArray<Marker>
  /** A generated live stream past its end served its final copy. */
  readonly ended: boolean
}

interface PlaylistRequest {
  readonly runId: string
  readonly source: Source
  readonly faults: ReadonlyArray<Fault>
  readonly stitches: ReadonlyArray<Stitch>
  readonly clips: Clips
  readonly url: URL
  /** Refuses the other kind, for the run's `master.m3u8` and `master.mpd`. */
  readonly format: "hls" | "dash" | null
  /** Epoch seconds a generated live stream ends at; `null` otherwise. */
  readonly endsAt: number | null
}

interface ClipPlan {
  readonly streams: ReadonlyArray<StreamSpec>
  readonly mismatches: ReturnType<typeof mismatchesOf>
  readonly skipped: ReadonlyArray<{ readonly rendition: string; readonly reason: string }>
}

interface Planned {
  readonly clips: ReadonlyArray<ClipPlan>
  /** The format runs play: a proxied upstream's, or the only one a generated stream's stitches fit; `null` when a generated stream plays both. */
  readonly format: "hls" | "dash" | null
  /** Why a generated stream's other format cannot carry the stitches; `null` when `format` is not a generated stream's only one. */
  readonly refused: readonly [string, ...Array<string>] | null
}

interface AdMedia {
  /** The listed path, as a segment's identity for faults. */
  readonly path: string
  readonly marker: Marker
  /** `null` when the clip has no such file. */
  readonly body: { readonly bytes: Uint8Array; readonly etag: string } | null
}

interface Stitching {
  readonly stitches: ReadonlyArray<Stitch>
  readonly clips: ReadonlyArray<ClipPlaylists>
  readonly mpds: MpdStitching["clips"]
}

interface Ad {
  readonly stitch: number
  /** Index of the clip stream, among the stitch's. */
  readonly stream: number
  readonly clip: string
  readonly path: string
  /** One clip bundle file served as built, or pieces in order, each re-timed to `seconds` with its `mfhd` sequence number. */
  readonly files: { readonly built: string } | { readonly pieces: ReadonlyArray<{ readonly file: string; readonly seconds: number; readonly sequence: number }> }
  readonly marker: Marker
}

interface Deps {
  readonly origin: Remote
  readonly runs: Runs
  readonly builds: Builds
  readonly config: CoreOptions
}

/** One playlist load of a run: what upstream sent, and the listing and mappings the served copy adds. */
interface Load {
  readonly run: Run
  readonly request: PlaylistRequest
  readonly stitching: Stitching | null
  readonly ending: LiveEnd | null
  /** The requested URL without query. */
  readonly key: string
  readonly from: URL
  readonly text: string
  readonly started: number
  readonly prefix: string
  readonly links: Links
  readonly localOf: (url: URL, playlist: boolean) => Local
  /** The bounds every transform below is held to, from `CoreOptions`, which documents each. */
  readonly horizon: number
  readonly listedMax: number
  readonly templatesKept: number
  readonly datesKept: number
}

interface Loading {
  readonly request: PlaylistRequest
  /** The run, loaded once by `Playlists.playlist` and read and written through here by every step. */
  readonly loaded: LoadedRun
  readonly stitching: Stitching | null
  readonly ending: LiveEnd | null
  /** The upstream's playlist, parsed once per load; `null` for an MPD. */
  readonly hls: HlsPlaylist | null
  readonly status: number
  readonly fetched: Pick<Load, "key" | "from" | "text" | "started">
}

interface Served {
  readonly text: string
  readonly faults: ReadonlyArray<Fault>
  readonly stitch: Marker | null
  readonly targetDuration: number | null
  readonly delta: RunDelta
}

type Listed = Omit<Rendition, "uri"> & { readonly url: URL }

interface Read extends Fetched {
  readonly ended: boolean
  readonly ending: LiveEnd | null
}

/** Where manifests and init segments come from: upstream over HTTP, or a generated stream's bundle, never fetched from ourselves. */
interface Reader {
  playlist(url: URL): Gen<Read, UpstreamError | BuildError>
  init(url: URL, range: string | null): Gen<Uint8Array, UpstreamError | BuildError>
}

/** A generated stream's file as the URL its manifests are read under. */
export const generatedUrl = (file: string): URL => new URL(file, GENERATED)

const fileIn = (url: URL) => url.href.slice(GENERATED.length)

const topOf = (source: Source, format: "hls" | "dash"): URL => {
  if (source.kind === "proxy") return new URL(source.url)
  return generatedUrl(format === "dash" ? Manifests.dash : Manifests.hls)
}

const generatedLocal = (url: URL, playlist: boolean) => ({ key: "generated", base: GENERATED, playlist, path: fileIn(url) })

const readerOf = ({ builds, config, origin }: Deps, source: Source, endsAt: number | null): Reader =>
  source.kind === "proxy"
    ? {
      *playlist(url) {
        return { ...yield* origin.playlist(source, url), ended: false, ending: null }
      },
      init: (url, range) => origin.init(source, url, range)
    }
    : {
      *playlist(url) {
        const bundle = yield* builds.build(source)
        const now = config.clock.now()
        const live = source.live === null ? null : liveAt(bundle, now / 1000, { ...source.live, endsAt })
        const vod = live === null ? bundle.files.get(fileIn(url)) : undefined
        const vodText = vod === undefined ? undefined : new TextDecoder().decode(vod.bytes)
        const text = live === null ? vodText : live.manifests.get(fileIn(url))
        const ending = source.live === null || endsAt === null ? null : liveEndOf(bundle, endsAt, source.live.window)
        return { status: text === undefined ? 404 : 200, text: text ?? "", upstreamMs: 0, url, fetchedAt: now, ended: live?.ended ?? false, ending }
      },
      *init(url) {
        const found = (yield* builds.build(source)).files.get(fileIn(url))
        return found === undefined ? yield* fail(new UpstreamUnreachable({ error: `No file '${fileIn(url)}' in this stream.` })) : found.bytes
      }
    }

/** Each media playlist a master lists, once per URL without query; a media playlist given as the source is video. */
const playlistsListed = (top: Fetched, master: HlsPlaylist, listedMax: number): Result<ReadonlyArray<Listed>, string> => {
  if (master.kind !== "master") return { ok: true, value: [{ url: top.url, kind: "video", codecs: null, resolution: null, frameRate: null }] }
  const listed: Array<Listed> = []
  const seen = new Set<string>()
  for (const { uri, ...entry } of renditionsOf(master)) {
    const at = resolved(uri, top.url)
    if (at === null || seen.has(withoutQuery(at))) continue
    if (listed.length === listedMax) return { ok: false, error: `lists more than ${listedMax} media playlists` }
    seen.add(withoutQuery(at))
    listed.push({ ...entry, url: at })
  }
  return { ok: true, value: listed }
}

const servedMaster = ({ from, links, stitching, text }: Load): Served => ({
  text: links.hls(stitching === null ? text : withClipCodecs(text, stitching.clips), from),
  faults: [],
  stitch: null,
  targetDuration: null,
  delta: { tracks: tracksOf(text, from), variants: variantsOf(text, from) }
})

const servedMpd = (load: Load): Result<Served, string> => {
  const { ending, from, horizon, key, links, listedMax, prefix, request, run, started, stitching, templatesKept, text } = load
  const { faults } = request
  const dash = stitching === null ? undefined : {
    state: run.dash ?? emptyDashStitch(stitching.stitches.length),
    clock: run.clock,
    stitches: stitching.stitches,
    flaws: cueFlawsOf(faults),
    clips: stitching.mpds,
    baseOf: (id: string, stream: number) => `${prefix}${dashAdPathOf(id, stream)}`,
    ends: ending?.mpd,
    inband: stitching.stitches.some(({ signal }) => signal === "scte35"),
    listedMax,
    lookahead: LOOKAHEAD_SEGMENTS
  }
  const faulted = faultMpd({
    text,
    faults,
    run: run.segments,
    held: run.held,
    now: started,
    from,
    prefix,
    local: links.local,
    key,
    listing: links.listing,
    stitching: dash,
    horizon,
    listedMax,
    templatesKept
  })
  if (!faulted.ok) return { ok: false, error: faulted.error }
  const served = faulted.value
  return {
    ok: true,
    value: {
      text: served.text,
      faults: served.signalled ? [...served.faults, ...faults.filter(isScte35Fault)] : served.faults,
      stitch: served.spliced === null ? null : markerOf(served.spliced, markedTrackOf(served.spliced)),
      targetDuration: null,
      delta: {
        segments: served.segments,
        held: served.held,
        dash: served.stitch?.state,
        clock: served.stitch === null ? undefined : { ...run.clock, origin: served.stitch.origin }
      }
    }
  }
}

const hlsAdPathOf = (breakId: string, playlistKey: string, tail: string) => `${AD_PATH}${breakId}/${playlistKey}/${tail}`

/** The key of the media playlist a path under `hlsAdPathOf` was spliced into. */
const hlsAdPlaylistKeyOf = (path: string) => path.slice(AD_PATH.length).split("/")[1]

/** The clip each stitch plays on this rendition; `null` when the rendition plays none. */
const clipsFor = ({ key, run }: Load, stitching: Stitching, tracks: ReadonlyArray<TrackName>) => {
  const oneTrack = tracks.includes("video") ? "video" : "audio"
  const kind = tracks.length > 1 ? "muxed" : oneTrack
  const variant = run.variants.get(key)
  if (stitching.stitches.some(({ clip }) => clip === null) && unmatchedOf(kind, variant?.codecs ?? null) !== null) return null
  const codec = clipCodecOf(variant?.codecs ?? null)
  const clips = stitching.clips.map((clip) => clipFor(clip, kind, variant?.height ?? null, codec))
  return clips.every((clip) => clip !== null) ? clips : null
}

/** The run's breaks pinned on this media playlist's track, as this load would pin them. */
const pinnedFor = ({ datesKept, ending, horizon, key, run, started, text }: Load, stitching: Stitching, tracks: ReadonlyArray<TrackName>, endlist: boolean) => {
  const track: TrackName = tracks.includes("video") ? "video" : "audio"
  const state = run.stitched[track] ?? emptyStitchTrack(stitching.stitches.length)
  const segments = segmentsIn(text)
  const others = Object.values(run.stitched).filter((other) => other !== run.stitched[track])
  const anchored = state.starts.size === 0 && segments.length > 0 ? anchorOf({ clock: run.clock, others, segments, endlist, now: started }) : null
  const pinned = noteStitches({
    track: state,
    stitches: stitching.stitches,
    segments,
    endlist,
    anchor: anchored?.anchor,
    horizon,
    datesKept,
    dates: run.clock.dates,
    ending: ending?.playlists.get(key.slice(GENERATED.length))
  })
  return { track, anchored, pinned }
}

const tracksFor = ({ key, request, run }: Pick<Load, "key" | "request" | "run">): ReadonlyArray<TrackName> =>
  run.tracks.get(key) ?? (request.source.kind === "proxy" && request.url.href === request.source.url ? ["video"] : [])

/** Pins the run's breaks on this media playlist and lists its ad files; `null` when the rendition plays no clip. */
const stitchInto = (load: Load, { endlist, noted, rewritten, stitching, tracks }: {
  readonly tracks: ReadonlyArray<TrackName>
  readonly rewritten: string
  readonly stitching: Stitching
  readonly endlist: boolean
  readonly noted: RunSegments
}) => {
  const { from, links, request: { faults, runId }, run } = load
  const clips = clipsFor(load, stitching, tracks)
  if (clips === null) return null
  const { anchored, pinned, track } = pinnedFor(load, stitching, tracks, endlist)
  const playlistKey = load.localOf(from, true).key
  const result = flawedMediaPlaylist(parsedOf(rewritten), {
    track: pinned.track,
    dates: pinned.dates,
    stitches: stitching.stitches,
    splice: { clipOf: (index) => clips[index]!, uriOf: ({ break: each, tail }) => playPathOf(runId, hlsAdPathOf(each.id, playlistKey, tail)) },
    assetOf: (stitch, want) => assetUriOf(runId, stitch, want)
  }, cueFlawsOf(faults))
  const nOf = (msn: number, each: TrackName = track) => msn - noted.msn0[each]! + 1
  const listedTo = result.listed?.to ?? null
  const to = listedTo === null ? null : nOf(listedTo)
  const marker = result.listed === null
    ? null
    : { break: result.listed.break.id, track, from: nOf(result.listed.from), to }
  const ads = new Map<string, AdEntry>()
  const files: Array<Noted> = []
  for (const placed of result.placed) {
    const path = hlsAdPathOf(placed.break.id, playlistKey, placed.tail)
    links.list(path)
    const to = marker !== null && marker.break === placed.break.id ? marker.to : null
    ads.set(path, { placed, marker: { break: placed.break.id, track, from: nOf(placed.break.first), to } })
    if (placed.msn !== null) for (const each of tracks) files.push({ track: each, n: nOf(placed.msn, each), file: path })
  }
  const stitched = track === "video" ? { video: result.track } : { audio: result.track }
  const clock = { origin: anchored?.origin ?? run.clock.origin, dates: result.dates }
  return { text: result.text, marker, signalled: result.signalled, segments: withSegments(noted, { noted: files }, load.horizon), delta: { stitched, clock, ads } }
}

const servedMedia = (load: Load, playlist: HlsPlaylist): Served => {
  const { from, key, links, request, run, started, stitching, text } = load
  const tracks = tracksFor(load)
  const media = playlist.kind === "media" ? playlist : null
  const noted = noteSegments(run.segments, { tracks, text, from, pathOf: (url) => load.localOf(url, false).path, playlist, horizon: load.horizon })
  const rewritten = links.hls(text, from)
  const stitched = stitching === null || tracks.length === 0 ? null : stitchInto(load, { tracks, rewritten, stitching, endlist: media?.endlist ?? false, noted })
  const segments = stitched?.segments ?? noted
  const faulted = faultPlaylist({ text: stitched?.text ?? rewritten, faults: request.faults, tracks, msn0: segments.msn0, held: run.held, now: started, key })
  return {
    text: faulted.text,
    faults: stitched?.signalled === true ? [...faulted.faults, ...request.faults.filter(isScte35Fault)] : faulted.faults,
    stitch: stitched?.marker ?? null,
    targetDuration: media?.targetDuration ?? null,
    delta: { ...stitched?.delta, segments, held: faulted.held, shift: faulted.shift === undefined ? undefined : { key, by: faulted.shift } }
  }
}

/** An HLS load is a master or a media playlist; only its own first lines say which. */
const servedHls = (load: Load, playlist: HlsPlaylist): Served => (playlist.kind === "master" ? servedMaster(load) : servedMedia(load, playlist))

const servedOf = (load: Load, hls: HlsPlaylist | null): Result<Served, string> => {
  try {
    return hls === null ? servedMpd(load) : { ok: true, value: servedHls(load, hls) }
  } catch (cause) {
    if (cause instanceof MalformedInputError) return { ok: false, error: cause.message }
    throw cause
  }
}

const cannotCarry = (reasons: readonly [string, ...Array<string>]) => new UnsupportedUpstream({ error: "This upstream cannot carry the stitches.", reasons })

function* playlistOk(reader: Reader, url: URL): Gen<Read, UpstreamError | BuildError> {
  const response = yield* reader.playlist(url)
  return response.status === 200 ? response : yield* fail(unreachableWith(url, response.status))
}

/** An MPD addresses fragmented MP4 or WebM, neither a transport stream, so every rendition is CMAF. */
function* dashRenditions(reader: Reader, top: Fetched, stitches: ReadonlyArray<Stitch>, breaksInBuffer: number, listedMax: number) {
  const refused = mpdStitchRefusals(top.text, stitches, breaksInBuffer)
  if (isNonEmpty(refused)) return yield* fail(cannotCarry(refused))
  return yield* forEach(mpdRenditionsOf(top.text, top.url, listedMax), function*(rendition) {
    const { codecs, frameRate, kind, resolution } = rendition
    const init = rendition.init === null ? null : yield* reader.init(rendition.init, null)
    return { name: rendition.name, kind, height: resolution?.height ?? null, codecs, container: "cmaf" as const, facts: factsOf({ kind, codecs, resolution, frameRate, init }), extinfs: rendition.durations, target: Infinity }
  }, { concurrency: 4 })
}

const sessionEncrypted = (master: HlsPlaylist) =>
  master.kind === "master" && master.sessionKeys.some(({ method }) => method !== "NONE")

function* hlsRenditions(reader: Reader, top: Fetched, stitches: ReadonlyArray<Stitch>, breaksInBuffer: number, listedMax: number) {
  const master = yield* hlsOf(top.url, 200, top.text)
  const playlists = playlistsListed(top, master, listedMax)
  if (!playlists.ok) return yield* fail(cannotCarry([playlists.error]))
  const listed = playlists.value
  const texts = yield* forEach(listed, function*(entry) {
    const fetched = yield* playlistOk(reader, entry.url)
    yield* hlsOf(fetched.url, 200, fetched.text)
    return fetched
  }, { concurrency: 4 })
  const refusals = [...new Set([
    ...(sessionEncrypted(master) ? ["encrypted (EXT-X-SESSION-KEY): the clip would play in the clear"] : []),
    ...texts.flatMap(({ text }) => stitchRefusalsOf(parsedOf(text), stitches, breaksInBuffer))
  ])]
  if (isNonEmpty(refusals)) return yield* fail(cannotCarry(refusals))
  return yield* forEach(listed, function*({ codecs, frameRate, kind, resolution, url }, index) {
    const { text, url: at } = texts[index]!
    const invalid = (reason: string) => fail(cannotCarry([`${withoutQuery(at)}: ${reason}`]))
    const target = targetDurationOf(text)
    if (target === null) return yield* invalid("a media playlist with no EXT-X-TARGETDURATION, which RFC 8216bis 4.4.3.1 requires")
    const parsed = parsedOf(text)
    const tag = mapTagAt(parsed.lines, parsed.groups[0]?.uriAt ?? parsed.lines.length)
    const map = tag === undefined ? { ok: true as const, value: null } : mapOf(tag)
    if (!map.ok) return yield* invalid(map.error)
    const init = map.value === null ? null : yield* reader.init(new URL(map.value.uri, at), map.value.range)
    return {
      name: withoutQuery(url).split("/").at(-1)!,
      kind,
      height: resolution?.height ?? null,
      codecs,
      container: containerOf(parsed),
      facts: factsOf({ kind, codecs, resolution, frameRate, init }),
      extinfs: parsed.groups.map(({ extinf }) => extinf),
      target
    }
  }, { concurrency: 4 })
}

function* inspect({ breaksInBuffer, clock, proxy: { listedMax }, stitchInspectTimeoutMs }: CoreOptions, reader: Reader, top: URL, format: "hls" | "dash", stitches: ReadonlyArray<Stitch>) {
  return yield* timedOut((function*() {
    const fetched = yield* playlistOk(reader, top)
    return format === "dash"
      ? yield* dashRenditions(reader, fetched, stitches, breaksInBuffer, listedMax)
      : yield* hlsRenditions(reader, fetched, stitches, breaksInBuffer, listedMax)
  })(), stitchInspectTimeoutMs, clock, "Upstream media playlists and init segments did not all arrive")
}

function* stitchPlan({ builds }: Deps, stitch: Stitch, { format, own, renditions, skipped }: {
  readonly renditions: ReadonlyArray<UpstreamRendition>
  readonly skipped: ClipPlan["skipped"]
  readonly format: "hls" | "dash"
  /** A generated stream's own clip, played when the stitch names none. */
  readonly own: StreamSpec | null
}) {
  const named = stitch.clip === null ? defaultClips(renditions) : [stitch.clip]
  const streams = stitch.clip === null && own !== null ? [own] : named.map((clip) => clipStreamOf(clip, renditions))
  const bundles = yield* forEach(streams, (stream) => builds.build(stream), { concurrency: Math.max(1, streams.length) })
  const playlists = clipPlaylistsOf(streams, bundles.map(bundleAsset))
  const refusals = [...new Set(renditions.flatMap((rendition) => {
    const clip = clipFor(playlists, rendition.kind, rendition.height, clipCodecOf(rendition.codecs))
    const refused = clip === null ? null : planRefusalOf({ extinfs: rendition.extinfs, target: rendition.target, seconds: stitch.duration, clip: clip.durations, format })
    return refused === null ? [] : [refused]
  }))]
  if (isNonEmpty(refusals)) return yield* fail(cannotCarry(refusals))
  return { streams, mismatches: mismatchesOf(renditions, (rendition) => clipFactsOf(streams, bundles.map(bundleAsset), playlists, rendition)), skipped }
}

function* planFormat(deps: Deps, source: Source, stitches: ReadonlyArray<Stitch>, format: "hls" | "dash") {
  const inspected = yield* inspect(deps.config, readerOf(deps, source, null), topOf(source, format), format, stitches)
  const skipped = stitches.some(({ clip }) => clip === null)
    ? inspected.flatMap(({ codecs, kind, name }) => {
      const reason = unmatchedOf(kind, codecs)
      return reason === null ? [] : [{ rendition: name, reason }]
    })
    : []
  const renditions = inspected.filter(({ name }) => !skipped.some(({ rendition }) => rendition === name))
  const unplayable = skipped.map(({ reason }) => reason)
  if (renditions.length === 0) {
    return yield* fail(new UnsupportedUpstream({
      error: "No rendition of this upstream can play a generated clip.",
      reasons: isNonEmpty(unplayable) ? unplayable : ["the upstream lists no rendition"]
    }))
  }
  const own = source.kind === "generated" ? generatedClipOf(source) : null
  return yield* forEach(stitches, (stitch) => stitchPlan(deps, stitch, { renditions, skipped, format, own }), { concurrency: 1 })
}

const NO_MPD_IN_TS = ["DASH carries fragmented MP4, so an MPEG-TS stream offers no MPD"] as const

type PlanError = UpstreamError | UnsupportedUpstream | UpstreamInvalid | BuildError

/** A generated stream plays in both formats: the stitches are kept in each that can carry them, and refused only when neither can. */
const planWith = (deps: Deps) =>
  function*(source: Source, stitches: ReadonlyArray<Stitch>, format: "hls" | "dash" | null): Gen<Planned, PlanError> {
    if (format !== null) {
      const refused = source.kind === "generated" ? NO_MPD_IN_TS : null
      return { clips: yield* planFormat(deps, source, stitches, format), format, refused }
    }
    function* refusedOr(each: "hls" | "dash") {
      const planned = yield* attempt(planFormat(deps, source, stitches, each))
      if (planned.ok) return planned.value
      return planned.error._tag === "UnsupportedUpstream" ? planned.error : yield* fail(planned.error)
    }
    const [hls, dash] = yield* all([refusedOr("hls"), refusedOr("dash")], { concurrency: 2 })
    if (!(dash instanceof UnsupportedUpstream)) {
      return hls instanceof UnsupportedUpstream
        ? { clips: dash, format: "dash" as const, refused: hls.reasons }
        : { clips: hls.map((plan, index) => ({ ...plan, mismatches: [...plan.mismatches, ...dash[index]!.mismatches] })), format: null, refused: null }
    }
    if (!(hls instanceof UnsupportedUpstream)) return { clips: hls, format: "hls" as const, refused: dash.reasons }
    const [first, ...rest] = [...new Set([...hls.reasons, ...dash.reasons])]
    return yield* fail(new UnsupportedUpstream({ error: "Neither HLS nor DASH can carry the stitches.", reasons: [first!, ...rest] }))
  }

/** A scenario's stitching, kept while its clips' bundles are the ones it was made from. */
const stitchings = new WeakMap<ReadonlyArray<Stitch>, { readonly bundles: ReadonlyArray<Bundle>; readonly stitching: Stitching }>()

function* stitchingOf({ builds }: Deps, stitches: ReadonlyArray<Stitch>, clips: Clips): Gen<Stitching | null, BuildError> {
  if (stitches.length === 0) return null
  const built = yield* forEach(clips, (streams) => forEach(streams, (stream) => builds.build(stream), { concurrency: 1 }), { concurrency: 1 })
  const bundles = built.flat()
  const known = stitchings.get(stitches)
  if (known !== undefined && known.bundles.length === bundles.length && bundles.every((bundle, index) => bundle === known.bundles[index])) return known.stitching
  const stitching: Stitching = {
    stitches,
    clips: built.map((clip, index) => clipPlaylistsOf(clips[index]!, clip.map(bundleAsset))),
    mpds: built.map((clip, index) => clip.map((bundle, stream) => ({ codec: clips[index]![stream]!.codec, asset: bundleAsset(bundle) })))
  }
  stitchings.set(stitches, { bundles, stitching })
  return stitching
}

const loadOf = ({ config, runs }: Deps, { ending, fetched, loaded, request, stitching }: Loading): Load => {
  const run = loaded.state()
  const prefix = playPathOf(request.runId, "")
  const localOf = request.source.kind === "proxy" ? runs.localOf(request.runId) : generatedLocal
  const links = linksOf({ prefix, localOf, known: (key) => run.mappings.has(key) })
  const { datesKept, horizon, proxy: { listedMax }, templatesKept } = config
  return { run, request, stitching, ending, ...fetched, prefix, links, localOf, horizon, listedMax, templatesKept, datesKept }
}

/** Reads, computes and applies in one synchronous step, so a concurrent load of the run never works from a stale copy. */
function* loadedOf(deps: Deps, loading: Loading) {
  const { hls, loaded, status } = loading
  const load = loadOf(deps, loading)
  const run = load.run
  const served = servedOf(load, hls)
  if (!served.ok) return yield* fail(new UpstreamInvalid({ error: `Upstream ${withoutQuery(load.from)} could not be read: ${served.error}`, upstreamStatus: status }))
  const { value } = served
  const stitched = value.stitch === null ? [] : [value.stitch]
  const markers = hls === null ? markersOf(value.delta.dash ?? run.dash) : stitched
  const breaks = markers.filter((marker) => run.planned.get(breakKeyOf(marker)) !== `${marker.from} ${marker.to}`)
  const { listing } = load.links
  const listed = listing.paths.size > 0 || listing.patterns.length > 0
  loaded.apply({ ...value.delta, mappings: load.links.mappings, listing: listed ? { key: load.key, listing } : undefined, planned: breaks })
  return { ...value, breaks }
}

/** @internal */
export function* orWarned<A>(body: Gen<A, unknown>, warning: string): Gen<A | null> {
  try {
    const result = yield* attempt(body)
    if (result.ok) return result.value
    console.warn(warning, result.error)
  } catch (cause) {
    if (isClosing(cause)) throw cause
    console.warn(warning, cause)
  }
  return null
}

/**
 * A break's SCTE-35 pts_time is its first replaced segment's `tfdt`, settled before the first load that lists the break: read
 * once per break for the run within `stitchSpliceTimeoutMs`, else splice_immediate, as USP sends, so its tags never change.
 */
function* splicePtsFor(deps: Deps, loading: Loading): Gen<void> {
  const { hls, loaded, request, stitching } = loading
  if (hls === null || hls.kind === "master" || stitching === null || !stitching.stitches.some(({ signal }) => signal === "scte35")) return
  const load = loadOf(deps, loading)
  const tracks = tracksFor(load)
  if (tracks.length === 0) return
  const { pinned } = pinnedFor(load, stitching, tracks, hls.endlist)
  const { groups, lines } = parsedOf(load.text)
  const wanted = pinned.track.breaks.filter((each) => stitching.stitches[each.stitch]!.signal === "scte35" && (pinned.dates.get(each.id)?.pts ?? null) === null)
  const found = yield* forEach(wanted, function*(each) {
    const group = groups.find(({ msn }) => msn >= each.first && msn < each.first + Math.max(1, each.durations.length))
    if (group === undefined) return null
    const offset = sum(each.durations.slice(0, group.msn - each.first))
    const read: Gen<number | null, UpstreamError | UnsupportedUpstream | BuildError> = request.source.kind === "generated"
      ? generatedStart(deps, request.source, load.key, each.first)
      : proxiedStart(deps, request.source, load.from, lines, group, offset)
    const pts = yield* orWarned(
      timedOut(read, deps.config.stitchSpliceTimeoutMs, deps.config.clock, "The upstream segment a SCTE-35 break replaces did not respond"),
      "Reading a break's splice time failed; its SCTE-35 sections are splice_immediate"
    )
    return [each.id, pts ?? "immediate"] as const
  }, { concurrency: 4 })
  const { clock } = loaded.state()
  const dates = new Map<string, BreakDates>(clock.dates)
  for (const [id, pts] of found.filter((each) => each !== null)) {
    const known = dates.get(id) ?? { startDate: null, duration: null, pts: null }
    if (known.pts === null) dates.set(id, { ...known, pts })
  }
  if (found.some((each) => each !== null)) loaded.apply({ clock: { ...clock, dates } })
}

const playlistWith = (deps: Deps) =>
  function*(request: PlaylistRequest): Gen<Playlist, PlanError> {
    const started = deps.config.clock.now()
    const loaded = yield* deps.runs.loaded(request.runId)
    const key = withoutQuery(request.url)
    const url = isDirective(request.url) ? unshifted(request.url, loaded.state().shifts.get(key) ?? 0) : request.url
    const { ended, ending, fetchedAt, status, text, upstreamMs, url: final } = yield* readerOf(deps, request.source, request.endsAt).playlist(url)
    const measured = fetchedAt >= started ? upstreamMs : null
    const kind = kindOf(text)
    if (status !== 200) return { status, text, upstreamMs: measured, faults: [], targetDuration: null, format: request.format ?? kind, stitch: null, breaks: [], ended }
    if (kind === null) {
      return yield* fail(new UpstreamInvalid({ error: `Upstream ${withoutQuery(final)} is neither an HLS playlist nor an MPD.`, upstreamStatus: status }))
    }
    if (request.format !== null && kind !== request.format) {
      return yield* fail(new UnsupportedUpstream({
        error: `This run proxies ${kind === "dash" ? "an MPD" : "HLS"}; play run.playback.${kind}.`,
        reasons: [kind === "dash" ? "the upstream is an MPD" : "the upstream is HLS"]
      }))
    }
    const stitching = yield* stitchingOf(deps, request.stitches, request.clips)
    const hls = kind === "hls" ? yield* hlsOf(final, status, text) : null
    const loading: Loading = { request, loaded, stitching, hls, status, ending, fetched: { key, from: final, text, started } }
    yield* splicePtsFor(deps, loading)
    const served = yield* loadedOf(deps, loading)
    return { status, text: served.text, upstreamMs: measured, faults: served.faults, targetDuration: served.targetDuration, format: kind, stitch: served.stitch, breaks: served.breaks, ended }
  }

const anchorFor = (loaded: LoadedRun, runId: string, placed: Placed): SpliceAnchor | null => {
  const prefix = playPathOf(runId, "")
  const read = placed.map === null ? null : mapOf(placed.map)
  const map = read?.ok === true ? read.value : null
  const segment = placed.replaced === null ? null : loaded.mapped(placed.replaced.slice(prefix.length))
  const init = map === null ? null : loaded.mapped(map.uri.slice(prefix.length))
  if (map === null || segment === null || init === null) return null
  return { segment: segment.url, init: init.url, range: map.range, offset: placed.upstreamOffset }
}

function* generatedStart({ builds }: Deps, source: GeneratedSource, key: string, first: number): Gen<number | null, BuildError> {
  const bundle = yield* builds.build(source)
  const id = renditionOf(key, "playlist")
  return id === undefined ? null : segmentStartOf(bundle, id, first, source.live !== null)
}

/** Where the break starts on upstream's timeline: the start of the segment `group` lists, less what of the break precedes it. */
function* proxiedStart(
  { origin }: Deps,
  source: ProxySource,
  from: URL,
  lines: ReadonlyArray<string>,
  group: Group,
  offset: number
): Gen<number | null, UpstreamError | UnsupportedUpstream> {
  const tag = mapTagAt(lines, group.uriAt)
  const segment = resolved(lineBodyOf(lines[group.uriAt]!).trim(), from)
  if (tag === undefined || segment === null) return null
  const map = mapOf(tag)
  if (!map.ok) return yield* fail(new UnsupportedUpstream({ error: "The break's upstream segment cannot be read.", reasons: [map.error] }))
  const init = resolved(map.value.uri, from)
  if (init === null) return null
  return (yield* origin.segmentStart(source, segment, init, map.value.range)) - offset
}

const renditionOf = (path: string, kind: "playlist" | "segment") => {
  const file = bundleFileOf(path.slice(path.lastIndexOf("/") + 1))
  return file?.kind === kind ? file.rendition : undefined
}

/** A generated break starts exactly where its first replaced segment does, so no slot needs to fix it. */
function* generatedSplice({ builds }: Deps, source: GeneratedSource, placed: Placed): Gen<number, BuildError | UpstreamUnreachable> {
  const id = placed.replaced === null ? undefined : renditionOf(placed.replaced, "segment")
  const start = id === undefined ? null : segmentStartOf(yield* builds.build(source), id, placed.break.first, source.live !== null)
  return start ?? (yield* fail(new UpstreamUnreachable({ error: "The segment this ad slot replaces is not in this stream." })))
}

/** The first slot requested fixes where its break starts, so every slot of the break continues from one upstream segment. */
function* spliceOf(deps: Deps, loaded: LoadedRun, runId: string, source: Source, path: string, placed: Placed): Gen<number, UpstreamError | BuildError> {
  if (source.kind === "generated") return yield* generatedSplice(deps, source, placed)
  const key = `${hlsAdPlaylistKeyOf(path)} ${placed.break.id}`
  const known = loaded.state().splices.get(key)
  const anchor = known ?? anchorFor(loaded, runId, placed)
  if (anchor === null) {
    return yield* fail(new UpstreamUnreachable({ error: "The upstream segment this ad slot replaces is no longer mapped; reload the playlist." }))
  }
  if (known === undefined) loaded.apply({ splice: [key, anchor] })
  let read = false
  try {
    const start = yield* deps.origin.segmentStart(source, anchor.segment, anchor.init, anchor.range)
    read = true
    return Math.max(0, start - anchor.offset)
  } finally {
    if (!read) loaded.apply({ splice: [key, null] })
  }
}

function* listedAd(deps: Deps, runId: string, source: Source, path: string, stitches: ReadonlyArray<Stitch>): Gen<Ad | null, UpstreamError | BuildError> {
  const loaded = yield* deps.runs.loaded(runId)
  const found = loaded.ad(path)
  if (found === null) return null
  if (found.kind === "dash") {
    const { clip, file, marker, path: listed, stitch, stream } = found
    return { stitch, stream, clip, path: listed, marker, files: { built: file } }
  }
  const { marker, path: listed, placed } = found
  const common = { stitch: placed.break.stitch, stream: placed.stream, clip: placed.clip, path: listed, marker }
  if (placed.msn === null) return { ...common, files: { built: BUNDLE_NAMING.init(placed.clip, undefined) } }
  const base = stitches[placed.break.stitch]?.timestamps !== "continuous"
    ? 0
    : yield* timedOut(spliceOf(deps, loaded, runId, source, listed, placed), deps.config.stitchSpliceTimeoutMs, deps.config.clock, "The upstream segment this ad slot replaces did not respond")
  const pieces = placed.pieces.map((piece, index) => ({ file: BUNDLE_NAMING.segment(placed.clip, piece + 1, "m4s"), seconds: base + placed.offsets[index]!, sequence: piece + 1 }))
  return { ...common, files: { pieces } }
}

/** A slot keeps the sequence number of the upstream segment it replaces; re-timed pieces are one `moof`/`mdat` run. */
const bodyOf = (bundle: Bundle, { clip, files }: Ad): AdMedia["body"] => {
  if ("built" in files) {
    const built = bundle.files.get(files.built)
    return built === undefined ? null : { bytes: built.bytes, etag: built.etag }
  }
  const held = files.pieces.flatMap(({ file, seconds, sequence }) => {
    const found = bundle.files.get(file)
    return found === undefined ? [] : [{ found, seconds, sequence }]
  })
  const init = bundle.files.get(BUNDLE_NAMING.init(clip, undefined))
  if (init === undefined || held.length !== files.pieces.length) return null
  const scales = getInitSegmentTimescales(init.bytes)
  return {
    bytes: clipSlotBytes(held.map(({ found, seconds, sequence }) => ({ bytes: found.bytes, seconds, sequence })), (id) => scales.get(id)),
    etag: held.map(({ found, seconds }) => `${found.etag}@${Math.round(seconds * 1000)}`).join("+")
  }
}

const assetUriOf = (runId: string, stitch: number, want: "asset" | "list") =>
  playPathOf(runId, `${INTERSTITIAL_PATH}${stitch}/${want === "list" ? ASSET_LIST : Manifests.hls}`)

type AdFile = { readonly bytes: Uint8Array; readonly etag: string }

/**
 * A stitch's ad as a complete HLS asset of its own, for an interstitial's `X-ASSET-URI`, the same bytes for every run.
 * A playlist cut to the break is a different document under the same name, so it gets its own etag.
 */
const interstitialWith = (deps: Deps) =>
  function*(runId: string, stitch: number, file: string, clips: Clips, stitches: ReadonlyArray<Stitch>): Gen<AdFile | null, BuildError> {
    const stream = clips[stitch]?.[0]
    const seconds = stitches[stitch]?.duration
    if (stream === undefined || seconds === undefined) return null
    if (file === ASSET_LIST) {
      if (stitches[stitch]!.delivery !== "interstitial-list") return null
      const listed = assetListOf([{ uri: assetUriOf(runId, stitch, "asset"), seconds }], stitches[stitch]!.assetList.duration)
      return { bytes: encoder.encode(listed), etag: `list-${stitch}-${seconds}` }
    }
    const bundle = yield* deps.builds.build(stream)
    const held = bundle.files.get(file)
    if (held === undefined || !file.endsWith(".m3u8")) return held ?? null
    const whole = new TextDecoder().decode(held.bytes)
    const cut = trimmedTo(whole, seconds)
    return cut === whole ? held : { bytes: encoder.encode(cut), etag: `${held.etag}@${seconds}` }
  }

/** Each run's copy of its playlists from any source, through its faults and stitches; the ads they list; the stitch plan made at create. */
export interface Playlists {
  /** Each stitch's clips, built for the source's renditions; refused unless every media playlist, or the MPD, can carry them. With `format` null, a generated stream is planned in both. */
  plan(source: Source, stitches: ReadonlyArray<Stitch>, format: "hls" | "dash" | null): Gen<Planned, PlanError>
  /** `path` follows `/play/<runId>/`; `null` unless one of the run's served playlists listed it. The URL keeps the listing's query bytes. */
  locate(runId: string, source: ProxySource, path: string): Gen<Located | null>
  /** The run's copy of a playlist or MPD with its playlist faults, every URI under `/play/<runId>/`; upstream failures pass through uncached. */
  playlist(request: PlaylistRequest): Gen<Playlist, PlanError>
  /** An ad init or slot one of the run's stitched playlists listed, as served; `null` otherwise. */
  ad(runId: string, source: Source, path: string, stitches: ReadonlyArray<Stitch>, clips: Clips): Gen<AdMedia | null, UpstreamError | BuildError>
  /**
   * One file of a stitch's ad asset, served as the player's own fetch of an interstitial; `null` when the
   * stitch or the file is not there. Its playlists are cut to the break's own duration, since the asset
   * built for a stitch is the whole clip and a break is only as long as it says.
   */
  interstitial(runId: string, stitch: number, file: string, clips: Clips, stitches: ReadonlyArray<Stitch>): Gen<AdFile | null, BuildError>
  /** The run's DASH breaks as its MPDs last pinned them. */
  dashBreaks(runId: string): Gen<ReadonlyArray<DashBreak>>
  /** A DASH segment path's track and start on the MPD timeline, in seconds; `null` unless the run's MPDs numbered it. */
  segmentTime(runId: string, path: string): Gen<{ readonly track: TrackName; readonly start: number } | null>
  /** The media timescales by track id of the init segment a proxied MPD names for `segment`; `null` when it names none. */
  timescales(source: ProxySource, segment: URL): Gen<ReadonlyMap<number, number> | null, UpstreamError>
  /** The break an ad path one of the run's stitched playlists listed belongs to; `null` otherwise. */
  marker(runId: string, path: string): Gen<Marker | null>
  /** Notes `file` among the run's segments when it numbers one, then returns them by track and number. */
  noteSegment(runId: string, file: string): Gen<RunSegments["segments"]>
  /** Saves the run state that changed and stops saving. */
  close(): Promise<void>
}

export const playlistsOf = (config: CoreOptions, origin: Remote, builds: Builds): Playlists => {
  const runs = runsOf(config)
  const deps: Deps = { origin, runs, builds, config }
  return {
    plan: planWith(deps),
    *locate(runId, source, path) {
      const run = yield* runs.loaded(runId)
      const file = fileOf(path)
      return file === MASTERS.hls || file === MASTERS.dash ? { url: new URL(source.url), playlist: true, path: file } : run.locate(path)
    },
    playlist: playlistWith(deps),
    *ad(runId, source, path, stitches, clips) {
      const ad = yield* listedAd(deps, runId, source, path, stitches)
      if (ad === null) return null
      const bundle = yield* builds.build(clips[ad.stitch]![ad.stream]!)
      return { path: ad.path, marker: ad.marker, body: bodyOf(bundle, ad) }
    },
    interstitial: interstitialWith(deps),
    *marker(runId, path) {
      return (yield* runs.loaded(runId)).ad(path)?.marker ?? null
    },
    *dashBreaks(runId) {
      return (yield* runs.loaded(runId)).state().dash?.breaks ?? []
    },
    *segmentTime(runId, path) {
      return segmentTimeOf((yield* runs.loaded(runId)).state().segments, path)
    },
    *timescales(source, segment) {
      const mpd = yield* origin.playlist(source, new URL(source.url))
      const init = mpdInitOf(mpd.text, mpd.url, segment)
      return init === null ? null : yield* origin.timescales(source, init, null)
    },
    *noteSegment(runId, file) {
      const run = yield* runs.loaded(runId)
      run.record(file)
      return run.segments()
    },
    close: () => runs.close()
  }
}

