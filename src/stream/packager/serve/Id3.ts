import { bytesOfBase64, concat } from "beeframe/base/Bytes"
import { emsgOf, ID3_SCHEME } from "beeframe/scte35/Emsg"
import { getSegmentPresentationTime, insertBoxesBeforeMoof } from "mediabunny"
import { id3CarrierOf, type IndexedRendition, type TimedEvent, type TimedId3 } from "../Engine.ts"
import type { LiveChannel } from "../LiveSource.ts"
import type { AudioOnlyImage } from "../Stream.ts"

/**
 * The ID3 tags segment `n` of `rendition` carries: those its span covers, once the segment is whole, since a growing
 * segment's bytes are served as they are pushed.
 *
 * @internal
 */
export const id3In = (live: LiveChannel, rendition: string, n: number): ReadonlyArray<TimedEvent> => {
  const { id3, renditions } = live.index
  const indexed = renditions.find(({ id }) => id === rendition)
  const segment = indexed?.segments.find((each) => each.n === n)
  if (id3 === undefined || indexed === undefined || segment === undefined || indexed.kind !== id3CarrierOf(live.index) || live.partialOf(rendition)?.n === n) return []
  return id3.filter(({ start }) => start >= segment.start && start < segment.start + segment.duration)
}

/** Where each tag falls on the segment's own media timeline, in seconds, as its samples are presented. */
const timedOf = (rendition: IndexedRendition, n: number, init: Uint8Array, bytes: Uint8Array, tags: ReadonlyArray<TimedEvent>) => {
  const segment = rendition.segments.find((each) => each.n === n)!
  const opens = getSegmentPresentationTime(bytes, init) / rendition.timescale
  return tags.map((tag) => ({ tag, time: opens + tag.start - segment.start, data: bytesOfBase64(tag.message) ?? new Uint8Array() }))
}

/**
 * A CMAF segment with each tag as an `emsg` version 1 of `ID3_SCHEME` before its first `moof`, as AOM's Carriage of ID3
 * Timed Metadata in CMAF states it.
 *
 * @internal
 */
export const withId3 = (rendition: IndexedRendition, n: number, init: Uint8Array, bytes: Uint8Array, tags: ReadonlyArray<TimedEvent>) =>
  tags.length === 0
    ? bytes
    : insertBoxesBeforeMoof(bytes, timedOf(rendition, n, init, bytes, tags).map(({ data, tag, time }) =>
      emsgOf({ scheme: ID3_SCHEME, id: tag.id, presentation: time, duration: tag.duration, message: data }, rendition.timescale)))

/** @internal */
export const timedId3Of = (rendition: IndexedRendition, n: number, init: Uint8Array, bytes: Uint8Array, tags: ReadonlyArray<TimedEvent>): ReadonlyArray<TimedId3> =>
  tags.length === 0 ? [] : timedOf(rendition, n, init, bytes, tags).map(({ data, time }) => ({ time, data }))

const UTF8 = new TextEncoder()

const syncsafe = (size: number) => [(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]

/**
 * One ID3v2.4 tag holding `image` as an `APIC` front cover (ID3v2.4 4.14), its MIME type in ISO-8859-1 and no
 * description, as Apple's Timed Metadata for HTTP Live Streaming 4 carries an audio-only stream's picture.
 *
 * @internal
 */
export const id3PictureOf = ({ data, mimeType }: AudioOnlyImage): Uint8Array => {
  const body = concat(UTF8.encode(mimeType), Uint8Array.of(0, FRONT_COVER, 0), data)
  const frame = concat(UTF8.encode("APIC"), Uint8Array.from(syncsafe(body.length)), Uint8Array.of(0, 0), body)
  return concat(Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0), Uint8Array.from(syncsafe(frame.length)), frame)
}

const FRONT_COVER = 3

/** What a segment's validator follows of its tags: a tag that arrives after its segment changes the bytes served. @internal */
export const id3PartOf = (tags: ReadonlyArray<TimedEvent>) => tags.map(({ id, start }) => `${start}:${id}`).join(",")
