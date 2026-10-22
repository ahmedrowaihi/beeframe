import { concat } from "beeframe/base/Bytes"
import { createHash } from "node:crypto"
import { openAsBlob } from "node:fs"
import type { Protection } from "beeframe/packager/drm/Domain"
import { promised, wait } from "beeframe/gen/Gen"
import { ALL_FORMATS, BlobSource, chunksOf, getInitSegmentTimescales, Input, removeIsobmffBoxes, type SegmentPart, serializeManifest, type Source } from "mediabunny"
import { type Bundle, BUNDLE_EPOCH, BUNDLE_NAMING, type BundleSpec, bundleMediaOf, cadenceOf, Manifests, offersDash } from "./Bundle.ts"
import { protectionOf, ringKeysOf } from "./Encrypt.ts"
import { cuesFor } from "./Cues.ts"
import { fileOf, indexOf, initOf, type RenditionSource, type SegmentIndex, segmentOf, TS_TIMESTAMP_OFFSET_TICKS, tsSegmentOf } from "beeframe/packager/Engine"
import { manifestOf, PLAIN_MANIFEST, type SingleFile, type Span, subtitlePlaylistOf } from "beeframe/packager/Manifest"
import { leadOf } from "beeframe/packager/Breaks"
import type { Writing } from "beeframe/packager/Progressive"
import { type SubtitleTrack, subtitleTrackOf, ttmlInitOf, ttmlOf, webvttOf } from "beeframe/packager/Subtitles"

/**
 * Which tracks of which source each rendition is, numbered as the bundle names them: the audio of the
 * first source, then a number for the subtitles, then every source's video, alone or with its audio
 * muxed in; or every source's audio alone.
 */
const renditionsOf = (stream: BundleSpec, sources: ReadonlyArray<Source>): ReadonlyArray<RenditionSource> => {
  if (stream.audio === "audio-only") return sources.map((source, at) => ({ id: String(at + 1), kind: "audio", source }))
  const audio: ReadonlyArray<RenditionSource> = stream.audio === "demuxed" ? [{ id: "1", kind: "audio", source: sources[0]! }] : []
  const first = audio.length + (textOf(stream) === null ? 0 : 1) + 1
  return [...audio, ...sources.map((source, at): RenditionSource => ({ id: String(first + at), kind: stream.audio === "muxed" ? "muxed" : "video", source }))]
}

const textOf = (stream: BundleSpec) => (stream.subtitles === "webvtt" || stream.subtitles === "ttml" ? stream.subtitles : null)

const SIDX_HEADER = 32
const SIDX_REFERENCE = 12

/** ISO/IEC 14496-12 8.16.3: a version 0 `sidx` for `segments`, each one subsegment that opens on a SAP of type 1, laid right after it. */
const sidxOf = (trackId: number, timescale: number, earliest: number, segments: ReadonlyArray<{ readonly size: number; readonly ticks: number }>) => {
  const bytes = new Uint8Array(SIDX_HEADER + SIDX_REFERENCE * segments.length)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, bytes.length)
  bytes.set([0x73, 0x69, 0x64, 0x78], 4)
  view.setUint32(12, trackId)
  view.setUint32(16, timescale)
  view.setUint32(20, earliest)
  view.setUint32(24, 0)
  view.setUint16(30, segments.length)
  segments.forEach(({ size, ticks }, at) => {
    const offset = SIDX_HEADER + SIDX_REFERENCE * at
    view.setUint32(offset, size)
    view.setUint32(offset + 4, ticks)
    view.setUint32(offset + 8, 0x90000000)
  })
  return bytes
}

const spanned = (pieces: ReadonlyArray<Uint8Array>) => {
  let offset = 0
  return pieces.map((piece) => {
    const span: Span = { offset, size: piece.length }
    offset += piece.length
    return span
  })
}

/** The parts a segment was written in, as ranges of its file as served: the first takes the boxes before its `moof`. */
const partsOf = (bytes: Uint8Array, timescales: ReadonlyMap<number, number>): ReadonlyArray<SegmentPart> => {
  const chunks = chunksOf(bytes)
  return chunks.map(({ duration, independent, offset: at, trackId }, position) => {
    const timescale = trackId === null ? undefined : timescales.get(trackId)
    if (duration === null || independent === null || timescale === undefined) throw new Error(`chunk ${position} states no duration, sync flag or timescale`)
    const offset = position === 0 ? 0 : at
    return { offset, size: (chunks[position + 1]?.offset ?? bytes.length) - offset, duration: duration / timescale, independent }
  })
}

interface Written {
  readonly files: Map<string, Uint8Array>
  readonly parts: Map<string, ReadonlyArray<SegmentPart>>
  readonly singles: Map<string, SingleFile>
}

function* writeRendition(
  stream: BundleSpec,
  index: SegmentIndex,
  source: RenditionSource,
  protection: Protection | undefined,
  written: Written
) {
  const { id } = source
  const read = fileOf(source.source)
  const rendition = index.renditions.find((each) => each.id === id)!
  if (stream.container === "ts") {
    for (const { n } of rendition.segments) written.files.set(BUNDLE_NAMING.segment(id, n, "ts"), yield* tsSegmentOf(index, id, n, read, undefined, undefined))
    return
  }
  const init = yield* initOf(index, id, undefined, read, protection)
  const segments: Array<Uint8Array> = []
  for (const { n } of rendition.segments) segments.push(yield* segmentOf(index, id, n, read, protection))
  if (stream.addressing === "segmented") {
    const timescales = new Map([...getInitSegmentTimescales(init)].flatMap(([track, timescale]) => (timescale === null ? [] : [[track, timescale] as const])))
    written.files.set(BUNDLE_NAMING.init(id, undefined), init)
    segments.forEach((bytes, at) => {
      const name = BUNDLE_NAMING.segment(id, rendition.segments[at]!.n, "m4s")
      written.files.set(name, bytes)
      if (stream.live?.lowLatency === true) written.parts.set(name, partsOf(bytes, timescales))
    })
    return
  }
  const bare = segments.map((bytes) => removeIsobmffBoxes(bytes, ["styp", "sidx"]))
  const sidx = stream.addressing === "byterange-indexed"
    ? sidxOf(rendition.trackId, rendition.timescale, Math.round(rendition.segments[0]!.start * rendition.timescale), bare.map((bytes, at) => ({
      size: bytes.length,
      ticks: Math.round(rendition.segments[at]!.duration * rendition.timescale)
    })))
    : null
  const pieces = [init, ...(sidx === null ? [] : [sidx]), ...bare]
  const spans = spanned(pieces)
  const uri = stream.addressing === "byterange-indexed" ? `segments-${id}.mp4` : `segments-${id}.m4s`
  written.files.set(uri, concat(...pieces))
  written.singles.set(id, { uri, init: spans[0]!, index: sidx === null ? null : spans[1]!, segments: spans.slice(sidx === null ? 1 : 2) })
}

function* writeSubtitles(stream: BundleSpec, track: SubtitleTrack, written: Written) {
  const mpegts = stream.container === "ts" ? TS_TIMESTAMP_OFFSET_TICKS : 0
  if (track.format === "ttml") written.files.set(BUNDLE_NAMING.init(track.id, undefined), yield* wait(ttmlInitOf(track)))
  for (const { duration, n, start } of track.segments) {
    const bytes = track.format === "webvtt"
      ? new TextEncoder().encode(webvttOf(track.cues, start, start + duration, mpegts))
      : yield* wait(ttmlOf(track, start, start + duration))
    written.files.set(BUNDLE_NAMING.segment(track.id, n, track.format === "webvtt" ? "vtt" : "m4s"), bytes)
  }
  written.files.set(BUNDLE_NAMING.playlist(track.id), new TextEncoder().encode(serializeManifest(subtitlePlaylistOf(track, BUNDLE_NAMING, null))))
}

/** The first source's shortest track: what synthetic cues are laid over, so none outlasts the media. */
const spanOf = async (source: Source) => {
  using input = new Input({ source, formats: ALL_FORMATS })
  return Math.min(...(await Promise.all((await input.getTracks()).map((track) => track.computeDuration()))))
}

function* packaged(stream: BundleSpec, sources: ReadonlyArray<Source>) {
  const renditions = renditionsOf(stream, sources)
  const cues = cuesFor(0, yield* wait(spanOf(sources[0]!)), stream.segmentSeconds)
  const writing: Writing = { captions: stream.subtitles === "cea608" ? cues : [], partSeconds: cadenceOf(stream).partSeconds }
  const index = yield* indexOf({ name: "bundle", renditions }, stream.segmentSeconds, writing)
  const protection = bundleProtectionOf(stream, index)
  const text = textOf(stream)
  const subtitles = text === null
    ? undefined
    : { ...subtitleTrackOf({ format: text, cues, language: "eng", name: "English", kind: "subtitles" }, leadOf(index)?.segments ?? [], 0), id: String(renditions.filter(({ kind }) => kind === "audio").length + 1) }
  const written: Written = { files: new Map(), parts: new Map(), singles: new Map() }
  for (const rendition of renditions) yield* writeRendition(stream, index, rendition, protection, written)
  if (subtitles !== undefined) yield* writeSubtitles(stream, subtitles, written)
  for (const rendition of index.renditions) {
    const media = bundleMediaOf(index, rendition, { segments: stream.container, protection, live: undefined, partial: undefined, file: written.singles.get(rendition.id), epoch: BUNDLE_EPOCH * 1000, targetDuration: undefined })
    written.files.set(BUNDLE_NAMING.playlist(rendition.id), new TextEncoder().encode(serializeManifest(media)))
  }
  const options = { ...PLAIN_MANIFEST, naming: BUNDLE_NAMING, protection, subtitles: subtitles === undefined ? [] : [subtitles], files: written.singles, templated: true }
  written.files.set(Manifests.hls, new TextEncoder().encode(serializeManifest(manifestOf(index, "hls", options))))
  if (offersDash(stream)) written.files.set(Manifests.dash, new TextEncoder().encode(serializeManifest(manifestOf(index, "dash", options))))
  return { ...written, index, protection, subtitles }
}

/** The protection a bundle of `stream` is written under, rebuilt from the same index wherever the bundle is read, since it is not data. */
export const bundleProtectionOf = (stream: BundleSpec, index: SegmentIndex): Protection | undefined =>
  stream.drm === null ? undefined : protectionOf(stream.drm, index)

const etagOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 24)

/**
 * Every file of the stream written up front, as a request for it would be served: the engine's index of
 * `sources` (one per rendition, a key frame every `stream.segmentSeconds`) and each manifest, init and
 * segment written from it. A transport-stream bundle has no MPD, since DASH carries fragmented MP4. Every
 * source holds a ref of its own until the last file is written, since each read takes and frees one.
 */
export const bundleOf = async (stream: BundleSpec, sources: ReadonlyArray<string>, signal: AbortSignal): Promise<Bundle> => {
  const opened = await Promise.all(sources.map(async (path) => new BlobSource(await openAsBlob(path))))
  const refs = opened.map((source) => source.ref())
  const { files, index, parts, protection, subtitles } = await promised(packaged(stream, opened), signal).finally(() => refs.forEach((ref) => ref.free()))
  return {
    files: new Map([...files].map(([name, bytes]) => [name, { bytes, etag: etagOf(bytes) }])),
    parts,
    clearKeys: stream.drm?.system === "clearkey" ? ringKeysOf(stream.drm) : {},
    cadence: cadenceOf(stream),
    index,
    protection,
    subtitles
  }
}
