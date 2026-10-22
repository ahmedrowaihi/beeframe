import { concat } from "beeframe/base/Bytes"
import { type Protection, sequenceIvOf, tsMethodOf } from "beeframe/packager/drm/Domain"
import { aes128PrefixOf } from "beeframe/packager/drm/Encrypt"
import type { Hashing } from "beeframe/packager/drm/Hash"
import { IMMUTABLE, NO_STORE } from "beeframe/http/Cache"
import { HOLD_POLL } from "beeframe/http/Reload"
import { all, type Clock, forEach, type Gen, wait } from "beeframe/gen/Gen"
import { chunksOf, type IsobmffChunkInfo } from "mediabunny"
import { type IndexedRendition, protectedLayout, protectedSegment, type SegmentIndex, sampleAesOf, tsKeysOf, tsOf, tsPiecesOf, tsSealedOf } from "../Engine.ts"
import { type OriginFailure, UnknownStream } from "../Errors.ts"
import { epochOf, type GrowingSource, type LiveChannel, type LivePart, type LiveWindow } from "../LiveSource.ts"
import type { LiveManifests, Stream } from "../Stream.ts"
import { mediaPartsOf } from "./Address.ts"
import { type BlockingReload, type GrowingSegment, heldPart, type PartWait } from "./Hold.ts"
import type { Cacheable } from "./Respond.ts"
import { id3In, timedId3Of, withId3 } from "./Id3.ts"
import { CONTENT_TYPE, type MediaFile, type RequestedFile } from "./Route.ts"

/**
 * A stream served live, and the identity its addresses are derived from.
 *
 * @internal
 */
export interface Growing {
  readonly live: GrowingSource<OriginFailure>
  /** `live` before the stream's `timeDelaySeconds`, which a request's longer `time_delay` delays instead. */
  readonly undelayed: GrowingSource<OriginFailure>
  readonly manifests: LiveManifests
  readonly identity: string
}

const NO_LISTING = { seconds: null, within: null } as const

/**
 * An index as a stream lists it: under the name the request spells, its `audioDescriptions` marked as audio descriptions.
 *
 * @internal
 */
export const listedIndexOf = (stream: Stream, name: string, index: SegmentIndex): SegmentIndex => {
  const named = index.stream === name ? index : { ...index, stream: name }
  const described = stream.audioDescriptions
  return described === undefined ? named : { ...named, renditions: named.renditions.map((rendition) => (described.includes(rendition.id) ? { ...rendition, describesVideo: true } : rendition)) }
}

/**
 * A live window as a stream lists it: its ID3 dropped under `timedMetadata: "none"`, and its index `listedIndexOf`'s.
 *
 * @internal
 */
export const listedChannelOf = (stream: Stream, name: string, listed: LiveChannel): LiveChannel => {
  const kept = stream.timedMetadata === "none" && listed.index.id3 !== undefined ? { ...listed.index, id3: undefined } : listed.index
  return { ...listed, index: listedIndexOf(stream, name, kept) }
}

/** @internal */
export const textIn = (index: SegmentIndex | undefined, rendition: string) => index?.text?.find(({ id }) => id === rendition)

/** @internal */
export function* pushedOf(source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: string, n: number) {
  const key = live.keyOf(rendition, n)
  const initKey = live.initKeyOf(rendition, n)
  if (key === undefined || initKey === undefined) return undefined
  const [bytes, init] = yield* all([source.bytesOf(key), source.bytesOf(initKey)], { concurrency: 2 })
  return bytes === undefined || init === undefined ? undefined : { bytes, init }
}

const renditionIn = (live: LiveChannel, rendition: string) => live.index.renditions.find(({ id }) => id === rendition)!

/**
 * A live segment as served: on a protected channel encrypted whole from what was pushed so far, since a
 * cenc counter restarts for each encryption and a prefix's ciphertext plus its extension's is not the
 * whole segment's; and with the ID3 tags it covers, once whole.
 *
 * @internal
 */
export function* liveSegmentOf(source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: string, n: number, protection: Protection | undefined) {
  const tags = id3In(live, rendition, n)
  if (protection === undefined && tags.length === 0) {
    const key = live.keyOf(rendition, n)
    return key === undefined ? undefined : yield* source.bytesOf(key)
  }
  const pushed = yield* pushedOf(source, live, rendition, n)
  if (pushed === undefined) return undefined
  const bytes = protection === undefined ? pushed.bytes : yield* protectedSegment(live.index, rendition, n, pushed.init, pushed.bytes, protection)
  return withId3(renditionIn(live, rendition), n, pushed.init, bytes, tags)
}

const tsId3Of = (live: LiveChannel, rendition: string, n: number, pushed: { readonly init: Uint8Array; readonly bytes: Uint8Array }) =>
  timedId3Of(renditionIn(live, rendition), n, pushed.init, pushed.bytes, id3In(live, rendition, n))

/**
 * The TS of a segment's first parts, remuxed from the segment's first chunk every time: a part's
 * continuity counters run on from the part before it, so muxing from where the segment opens is what
 * makes a part the same bytes on every request and every instance. On a SAMPLE-AES channel they are
 * muxed encrypted; clear and AES-128 parts are both the clear remux.
 */
function* tsPiecesFor(source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: string, n: number, parts: ReadonlyArray<LivePart>, protection: Protection | undefined) {
  const pushed = yield* pushedOf(source, live, rendition, n)
  if (pushed === undefined) return undefined
  const chunks = parts.map(({ offset, size }) => pushed.bytes.subarray(offset, offset + size))
  return yield* tsPiecesOf(live.index, rendition, n, pushed.init, chunks, yield* sampleAesOf(live.index, rendition, n, protection), tsId3Of(live, rendition, n, pushed))
}

/**
 * A complete segment remuxed into MPEG-TS and, on a protected channel, encrypted in the mux under
 * SAMPLE-AES or whole under AES-128. One pushed in pieces is its parts joined, so a segment a viewer
 * fetched part by part is the same bytes whole.
 */
function* tsMuxedOf(source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: string, n: number, protection: Protection | undefined) {
  const parts = live.partsOf(rendition, n)
  if (parts.length > 0) {
    const pieces = yield* tsPiecesFor(source, live, rendition, n, parts, protection)
    return pieces === undefined ? undefined : concat(...pieces)
  }
  const pushed = yield* pushedOf(source, live, rendition, n)
  if (pushed === undefined) return undefined
  return yield* tsOf(live.index, rendition, n, pushed.init, pushed.bytes, yield* sampleAesOf(live.index, rendition, n, protection), tsId3Of(live, rendition, n, pushed))
}

function* tsWholeOf(source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: string, n: number, protection: Protection | undefined) {
  const ts = yield* tsMuxedOf(source, live, rendition, n, protection)
  if (ts === undefined) return undefined
  return yield* tsSealedOf(live.index, rendition, n, ts, protection)
}

/**
 * A TS segment as its parts end to end: while it is written, the parts that exist; once it is whole,
 * `tsWholeOf`'s, so a body that went out part by part ends as one stream. The newest chunk is not yet a
 * part, so the body trails the CMAF one by a chunk. On an AES-128 channel it is the whole blocks of those
 * parts, the first bytes of the sealed segment; on a SAMPLE-AES one the parts themselves, encrypted as
 * they were muxed.
 *
 * @internal
 */
export function* tsGrown(source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: string, n: number, protection: Protection | undefined) {
  if (live.partialOf(rendition)?.n !== n) {
    const bytes = yield* tsWholeOf(source, live, rendition, n, protection)
    return bytes === undefined ? undefined : { bytes, writing: false, target: live.target }
  }
  const parts = live.partsOf(rendition, n)
  if (parts.length === 0) return { bytes: new Uint8Array(), writing: true, target: live.target }
  const pieces = yield* tsPiecesFor(source, live, rendition, n, parts, protection)
  if (pieces === undefined) return undefined
  const joined = concat(...pieces)
  const bytes = protection === undefined || tsMethodOf(protection) === "SAMPLE-AES"
    ? joined
    : yield* wait(aes128PrefixOf(joined, (yield* (yield* tsKeysOf(live.index, rendition, protection))(n)).key, sequenceIvOf(n)))
  return { bytes, writing: true, target: live.target }
}

/**
 * A live window whose segments carry no ID3: the layout a segment is pushed in, which a body that began while it was
 * written keeps to its end, since the tags a whole segment carries would move the bytes after them.
 */
const asPushedOf = (live: LiveChannel): LiveChannel => ({ ...live, index: { ...live.index, id3: undefined } })

/**
 * One poll of a segment being written: the bytes stored so far, or `undefined` once it is no longer held. A read that
 * fails is that failure, which breaks the body as a segment no longer held does. The body keeps the layout it began
 * in, as pushed, once the segment is whole.
 *
 * @internal
 */
export function* growthOf(stream: Stream, name: string, source: GrowingSource<OriginFailure>, requested: MediaFile, protection: Protection | undefined): Gen<GrowingSegment | undefined, OriginFailure> {
  const fresh = (yield* source.window()).listed(NO_LISTING)
  if (fresh === undefined) return undefined
  const live = asPushedOf(listedChannelOf(stream, name, fresh))
  if (requested.kind === "ts") return yield* tsGrown(source, live, requested.rendition, requested.n, protection)
  const bytes = yield* liveSegmentOf(source, live, requested.rendition, requested.n, protection)
  if (bytes === undefined) return undefined
  return { bytes, writing: live.partialOf(requested.rendition)?.n === requested.n, target: live.target }
}

/**
 * A part of a TS playlist. The one a preload hint names is held until it lands; any other is served
 * from the window already read, or refused when its segment has no such part. A player fetches and
 * decrypts a part alone: under AES-128 each is sealed alone under its segment's key and IV, and under
 * SAMPLE-AES each was muxed encrypted under its segment's key. A part's identity: a chunk never changes
 * while its object is held, and the segment's number and the channel's start tell a reused name's new
 * bytes from the old. RFC 8216bis 3.2 has a segment and its parts carry the same metadata, so a part muxes the ID3 its
 * segment does, which is known once the segment is whole: on a channel carrying ID3 a part is `no-store` until then.
 *
 * @internal
 */
export function* tsPartResponseOf(
  hash: Hashing,
  clock: Clock,
  name: string,
  stream: Stream,
  growing: Growing,
  read: LiveChannel,
  requested: Extract<RequestedFile, { readonly kind: "tsPart" }>,
  protection: Protection | undefined
): Gen<Cacheable<OriginFailure>, OriginFailure> {
  const { n, part, rendition } = requested
  const hinted = (live: LiveChannel) => {
    const partial = live.partialOf(rendition)
    return partial?.n === n && partial.hint !== null && partial.parts.length === part
  }
  const landed = (live: LiveChannel): PartWait<LiveChannel> => {
    if (live.partsOf(rendition, n).length > part) return { landed: live }
    return hinted(live) ? { target: live.target } : undefined
  }
  function* polled() {
    const fresh = (yield* growing.live.window()).listed(NO_LISTING)
    return fresh === undefined ? undefined : landed(listedChannelOf(stream, name, fresh))
  }
  const live = hinted(read) ? yield* heldPart(`${name}/${rendition} part ${n}.${part}`, polled, HOLD_POLL, clock) : read
  const parts = live === undefined ? [] : live.partsOf(rendition, n)
  const listed = parts[part]
  if (live === undefined || listed === undefined) {
    return yield* new UnknownStream({ error: `${name} holds no part ${part} of segment ${n} of ${rendition}.` })
  }
  return {
    type: CONTENT_TYPE.tsPart,
    cacheControl: live.index.id3 !== undefined && live.partialOf(rendition)?.n === n ? NO_STORE : IMMUTABLE,
    ranges: true,
    parts: [
      growing.identity,
      String(live.keyOf(rendition, n)),
      String(n),
      String(epochOf(live)),
      String(live.initPushedAtOf(rendition, n)),
      `${listed.offset}+${listed.size}`,
      ...(yield* mediaPartsOf(hash, "ts", protection, live.index, rendition, id3In(live, rendition, n)))
    ],
    *body() {
      const piece = (yield* tsPiecesFor(growing.live, live, rendition, n, parts.slice(0, part + 1), protection))?.[part]
      if (piece === undefined) return yield* new UnknownStream({ error: `${name} no longer holds segment ${n} of ${rendition}.` })
      return yield* tsSealedOf(live.index, rendition, n, piece, protection)
    }
  }
}

const remapped = (parts: ReadonlyArray<LivePart>, chunks: ReadonlyArray<IsobmffChunkInfo>) =>
  parts.map((part, at) => ({ ...part, offset: chunks[at]!.offset, size: chunks[at]!.size }))

/** A segment's chunks as served: as pushed, after the ID3 tags it carries, or on the encrypted layout under `protection`; none once it is no longer held. */
function* servedChunksIn(source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: string, n: number, protection: Protection | undefined) {
  const pushed = yield* pushedOf(source, live, rendition, n)
  if (pushed === undefined) return []
  if (id3In(live, rendition, n).length > 0) {
    const served = yield* liveSegmentOf(source, live, rendition, n, protection)
    return served === undefined ? [] : chunksOf(served, pushed.init)
  }
  return protection === undefined ? chunksOf(pushed.bytes, pushed.init) : yield* protectedLayout(live.index, rendition, n, pushed.init, pushed.bytes, protection)
}

/**
 * A part is a range of the segment *as served*, so on a protected channel it is measured on the encrypted layout,
 * without encrypting, and a whole one after the ID3 tags it carries. A segment no longer held lists no parts.
 *
 * @internal
 */
export function* partialFor(source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: string, protection: Protection | undefined) {
  const partial = live.partialOf(rendition)
  if (partial === undefined || (protection === undefined && live.index.id3 === undefined)) return partial
  const chunks = yield* servedChunksIn(source, live, rendition, partial.n, protection)
  if (chunks.length < partial.parts.length) return undefined
  const retained = new Map<number, ReadonlyArray<LivePart>>()
  for (const [n, parts] of partial.retained) {
    const held = yield* servedChunksIn(source, live, rendition, n, protection)
    if (held.length >= parts.length) retained.set(n, remapped(parts, held))
  }
  return {
    ...partial,
    parts: remapped(partial.parts, chunks),
    hint: partial.hint === null ? null : chunks[partial.parts.length]?.offset ?? null,
    retained
  }
}

/** How many segments an I-frame playlist reads at once to measure its key frames. */
const KEY_FRAME_READS = 16

/**
 * A live rendition's listed segments as served, each its chunks, which its key frames are measured on.
 *
 * @internal
 */
export const liveServedOf = (source: GrowingSource<OriginFailure>, live: LiveChannel, rendition: IndexedRendition, protection: Protection | undefined) =>
  forEach(rendition.segments, function*(segment) {
    return { segment, chunks: yield* servedChunksIn(source, live, rendition.id, segment.n, protection) }
  }, { concurrency: KEY_FRAME_READS })

/**
 * One poll of a held reload: the window, and the numbers the playlist would state, since readiness never needs it written.
 *
 * @internal
 */
export const blockingReloadFor = (source: GrowingSource<OriginFailure>, rendition: string, seconds: number | null) =>
  function*(): Gen<BlockingReload<LiveWindow>, OriginFailure> {
    const window = yield* source.latestWindow()
    const live = window.listed({ seconds, within: null })
    const segments = (live?.index.renditions.find(({ id }) => id === rendition) ?? textIn(live?.index, rendition))?.segments
    if (live === undefined || segments === undefined) return { window, playlist: undefined }
    const partial = live.partialOf(rendition)
    const [first] = segments
    const mediaSequence = first === undefined ? partial?.n : first.n
    if (mediaSequence === undefined) return { window, playlist: undefined }
    return {
      window,
      playlist: {
        edge: {
          mediaSequence,
          segments: segments.length,
          trailingParts: partial === undefined ? 0 : partial.parts.length,
          partTarget: partial !== undefined && partial.partTarget > 0 ? partial.partTarget : null
        },
        writingAt: partial?.n ?? null,
        target: live.target
      }
    }
  }
