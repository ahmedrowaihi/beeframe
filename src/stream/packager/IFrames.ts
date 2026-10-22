import { round3, sum } from "beeframe/base/Numbers"
import type { IsobmffChunkInfo, Manifest } from "mediabunny"

/** One key frame of a rendition: its `moof` and first sample in segment `n` as served, and the seconds until the next key frame. */
export interface KeyFrame {
  readonly n: number
  readonly offset: number
  readonly size: number
  readonly duration: number
}

/** A segment and its chunks as served, as `servedChunksOf` measures them. */
export interface ServedSegment {
  readonly segment: { readonly n: number; readonly duration: number }
  readonly chunks: ReadonlyArray<IsobmffChunkInfo>
}

/**
 * Each chunk that opens on a sync sample is a key frame (RFC 8216bis 4.4.3.6), lasting until the next one opens, so a
 * chunk that does not open on one lengthens the key frame before it; time before the first key frame is listed by none.
 * A segment whose chunks state no durations lasts its own duration, all of it its first chunk's.
 */
export const keyFramesOf = (served: ReadonlyArray<ServedSegment>, timescale: number): ReadonlyArray<KeyFrame> => {
  const frames: Array<{ n: number; offset: number; size: number; duration: number }> = []
  for (const { chunks, segment } of served) {
    const stated = chunks.every(({ duration }) => duration !== null)
    chunks.forEach((chunk, at) => {
      const seconds = stated ? chunk.duration! / timescale : Number(at === 0) * segment.duration
      const last = frames.at(-1)
      if (chunk.keyFrame !== null) frames.push({ n: segment.n, offset: chunk.keyFrame.offset, size: chunk.keyFrame.size, duration: seconds })
      else if (last !== undefined) last.duration += seconds
    })
  }
  return frames
}

/** The `EXT-X-TARGETDURATION` an I-frame playlist states: its media playlist's, or more where a key frame lasts longer. */
export const iFrameTargetOf = (mediaTarget: number, frames: ReadonlyArray<KeyFrame>) =>
  Math.max(mediaTarget, ...frames.map(({ duration }) => Math.round(duration)))

/**
 * RFC 8216bis 4.4.6.2's peak segment bit rate over the I-frame playlist, which 4.4.6.3 states as its `BANDWIDTH`: the
 * largest rate of any run of key frames lasting between half and one and a half target durations, or of the whole
 * playlist when it is shorter than that.
 */
export const iFrameBandwidthOf = (frames: ReadonlyArray<KeyFrame>, target: number) => {
  const rateOf = (run: ReadonlyArray<KeyFrame>) => (sum(run.map(({ size }) => size)) * 8) / sum(run.map(({ duration }) => duration))
  const runs = frames.flatMap((_, from) => {
    const lasting: Array<ReadonlyArray<KeyFrame>> = []
    let seconds = 0
    for (let to = from; to < frames.length && seconds + frames[to]!.duration <= 1.5 * target; to += 1) {
      seconds += frames[to]!.duration
      if (seconds >= 0.5 * target) lasting.push(frames.slice(from, to + 1))
    }
    return lasting
  })
  return Math.round(Math.max(0, ...(runs.length === 0 ? [frames] : runs).filter((run) => run.length > 0).map(rateOf)))
}

/**
 * A rendition's media playlist as its `EXT-X-I-FRAMES-ONLY` playlist (RFC 8216bis 4.4.3.6): each key frame an
 * `EXT-X-BYTERANGE` of the segment it opens in, its `EXTINF` the time to the next, under the same `EXT-X-MAP`, keys,
 * dates and discontinuities. `listed` is the number of each segment `media` lists, in order.
 */
export const iFramePlaylistOf = (media: Manifest, listed: ReadonlyArray<{ readonly n: number }>, frames: ReadonlyArray<KeyFrame>): Manifest => {
  if (media.format !== "hls" || media.playlist.kind !== "media") return media
  const byN = Map.groupBy(frames, ({ n }) => n)
  const segments = media.playlist.segments.flatMap((segment, at) =>
    (byN.get(listed[at]!.n) ?? []).map((frame, position) => ({
      ...segment,
      duration: round3(frame.duration),
      byteRange: { length: frame.size, offset: frame.offset },
      programDateTime: position === 0 ? segment.programDateTime : null,
      discontinuityBefore: position === 0 && segment.discontinuityBefore,
      discontinuitiesBefore: position === 0 ? segment.discontinuitiesBefore : 0,
      parts: [],
      unknownTags: position === 0 ? segment.unknownTags : []
    })))
  return {
    ...media,
    playlist: { ...media.playlist, segments, iFramesOnly: true, targetDuration: iFrameTargetOf(media.playlist.targetDuration ?? 1, frames) }
  }
}
