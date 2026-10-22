import type { Protection } from "beeframe/packager/drm/Domain"
import type { Hashing } from "beeframe/packager/drm/Hash"
import type { Gen } from "beeframe/gen/Gen"
import { type IndexedRendition, type RenditionBytes, renditionOf, type SegmentIndex, servedChunksOf } from "../Engine.ts"
import { UnknownStream, SourceUnsupported } from "../Errors.ts"
import { iFrameBandwidthOf, iFrameTargetOf, type KeyFrame, keyFramesOf } from "../IFrames.ts"
import { targetOf } from "../Manifest.ts"
import { listedAs, type Stream } from "../Stream.ts"
import { guardOf } from "./Address.ts"

const refusedAsTs = (name: string) => new SourceUnsupported({ error: `${name} lists MPEG-TS, and I-frame playlists address CMAF segments only.` })

/**
 * The video rendition an I-frame playlist request names, refused where the stream lists none: MPEG-TS lists none, since
 * its key frames are cut from a remux.
 *
 * @internal
 */
export function* iFrameRenditionOf(name: string, stream: Stream, index: SegmentIndex, rendition: string) {
  const found = index.renditions.find(({ id, kind }) => id === rendition && kind === "video")
  if (stream.iFrames !== true || found === undefined) return yield* new UnknownStream({ error: `${name} lists no I-frame playlist for ${rendition}.` })
  return listedAs(stream) === "ts" ? yield* refusedAsTs(name) : found
}

/**
 * Each video rendition's I-frame `BANDWIDTH`, for an HLS master to list beside its variants.
 *
 * @internal
 */
export function* iFrameBandwidthsOf<E>(
  name: string,
  stream: Stream,
  index: SegmentIndex,
  framesOf: (rendition: IndexedRendition) => Gen<ReadonlyArray<KeyFrame>, E>
) {
  if (listedAs(stream) === "ts") return yield* refusedAsTs(name)
  const bandwidths = new Map<string, number>()
  for (const rendition of index.renditions) {
    if (rendition.kind !== "video") continue
    const frames = yield* framesOf(rendition)
    bandwidths.set(rendition.id, iFrameBandwidthOf(frames, iFrameTargetOf(targetOf(rendition), frames)))
  }
  return bandwidths
}

/**
 * A finished stream's key frames by rendition and protection, measured once per index the memo holds: every segment
 * is read, and a progressive one written, to measure them. A failure is never kept.
 *
 * @internal
 */
export const keyFramesOver = (hash: Hashing) => {
  const measured = new WeakMap<IndexedRendition, Map<string, ReadonlyArray<KeyFrame>>>()
  return function*(whole: SegmentIndex, id: string, source: RenditionBytes, protection: Protection | undefined) {
    const rendition = yield* renditionOf(whole, id)
    const guard = yield* guardOf(hash, protection)
    const held = measured.get(rendition)?.get(guard)
    if (held !== undefined) return held
    const frames = keyFramesOf(yield* servedChunksOf(whole, id, source, protection), rendition.timescale)
    if (frames.length === 0) return yield* new SourceUnsupported({ error: `${whole.stream}'s rendition ${id} opens no chunk on a key frame an I-frame playlist can address.` })
    const byGuard = measured.get(rendition) ?? new Map<string, ReadonlyArray<KeyFrame>>()
    measured.set(rendition, byGuard.set(guard, frames))
    return frames
  }
}
