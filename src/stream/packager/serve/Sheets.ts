import { type Fetch, fetchedOf } from "../Fetch.ts"
import { IMMUTABLE, NO_STORE } from "beeframe/http/Cache"
import { type Gen, tryWait } from "beeframe/gen/Gen"
import { type SegmentIndex, type Window } from "../Engine.ts"
import { UnknownStream, sourceErrorOf, SourceMissing } from "../Errors.ts"
import type { Stream } from "../Stream.ts"
import { holds, type SheetWindow, type ThumbnailSpec, videoSpanOf, windowOfDuration, windowOfEdge, windowWithin } from "../Thumbnails.ts"
import type { Cacheable } from "./Respond.ts"
import type { RequestedFile } from "./Route.ts"

/** @internal */
export interface PublishedSheets {
  readonly spec: ThumbnailSpec
  readonly window: SheetWindow
}

/**
 * The trick-play tracks a stream publishes and the sheets each holds right now.
 *
 * The window is derived, never stated: a finished stream holds as many sheets as its duration covers,
 * and a live one the whole ones its clock has produced and its window still retains. Both are
 * arithmetic over what the origin already has, so two instances agree without sharing.
 *
 * @internal
 */
export const publishedSheetsOf = (stream: Stream, index: SegmentIndex, retains: number | undefined): ReadonlyArray<PublishedSheets> => {
  const video = videoSpanOf(index)
  if (video === null) return []
  return (stream.thumbnails ?? []).flatMap((spec) => {
    const window = retains === undefined ? windowOfDuration(spec, video) : windowOfEdge(spec, video.end, retains)
    return window === null ? [] : [{ spec, window }]
  })
}

/**
 * A finished stream's sheets as a trim presents them: those its video falls in, from its first frame, as its media does.
 *
 * @internal
 */
export const trimmedSheetsOf = (published: ReadonlyArray<PublishedSheets>, index: SegmentIndex, window: Window | null): ReadonlyArray<PublishedSheets> => {
  const video = videoSpanOf(index)
  if (window === null || video === null) return published
  return published.flatMap(({ spec, window: sheets }) => {
    const within = windowWithin(spec, sheets, video)
    return within === null ? [] : [{ spec, window: within }]
  })
}

/**
 * A trick-play sheet, read to at most `atMost` bytes; a live stream's newest is `no-store`, since the next refresh may
 * write it again. A sheet carries no key and is identical across watermarking variants, so it is addressed by the
 * stream's identity and its number alone.
 *
 * @internal
 */
export function* sheetResponseOf(
  fetch: Fetch,
  atMost: number,
  name: string,
  identity: string,
  tracks: ReadonlyArray<PublishedSheets>,
  requested: Extract<RequestedFile, { readonly kind: "sheet" }>,
  live: boolean
): Gen<Cacheable<ReturnType<typeof sourceErrorOf>>, UnknownStream | SourceMissing> {
  const published = tracks.find(({ spec }) => spec.id === requested.track)
  if (published === undefined) return yield* new UnknownStream({ error: `${name} has no trick-play track ${requested.track}.` })
  if (!holds(published.window, requested.n)) return yield* new SourceMissing({ error: `${name} publishes no sheet ${requested.n}.` })
  return {
    type: published.spec.contentType,
    cacheControl: live && requested.n >= published.window.last ? NO_STORE : IMMUTABLE,
    ranges: true,
    parts: [identity, requested.track, "sheet", String(requested.n)],
    *body() {
      const read = yield* tryWait(() => fetchedOf(fetch, published.spec.sheet(requested.n), { atMost }), (error) => sourceErrorOf(`Reading sheet ${requested.n} of ${name}`, error))
      return read.bytes
    }
  }
}
