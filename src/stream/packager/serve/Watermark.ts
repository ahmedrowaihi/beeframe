import type { Protection } from "beeframe/packager/drm/Domain"
import { NO_STORE } from "beeframe/http/Cache"
import { MEDIA_TYPES } from "beeframe/http/MediaType"
import { attempt, type Gen, tryWait } from "beeframe/gen/Gen"
import {
  checkSliceHeaders,
  layoutsAligned,
  neutralizeWatermarking,
  parseManifest,
  readSegmentWmPaceInfo,
  serializeManifest,
  serializeWmSidecar,
  type Source,
  type VariantLayout,
  variantLayoutOf,
  type WmPaceInfo
} from "mediabunny"
import { Bounded } from "beeframe/base/Bounded"
import {
  type Demuxed,
  demuxedOf,
  initOf,
  PACE_PREAMBLE,
  pacedSegmentOf,
  protectedSegment,
  type RenditionBytes,
  sampleAesOf,
  type SegmentIndex,
  segmentOf,
  servedSegmentOf,
  tsOfDemuxed,
  tsSealedOf,
  unknownRenditionOf
} from "../Engine.ts"
import { UnknownStream } from "../Errors.ts"
import { FILE } from "../Manifest.ts"
import { type FoundStream, type Pinned, sourceFor, type StreamRequest, type Streams } from "../Stream.ts"
import { type Cacheable, encode } from "./Respond.ts"
import { type MediaFile, type RequestedFile, WM_PACE_INFO } from "./Route.ts"

/**
 * One A/B watermarking variant an origin publishes, as ETSI TS 104 002 addresses it. Delivery is the edge's, which
 * picks A or B; the origin decides only whether a variant may stand in for the neutral content.
 */
export interface Variant {
  /** The bit a watermark encodes, which an edge rewrites a request by. Stated, never positional. */
  readonly variant: number
  /** The sub-path the variant's bytes are addressed under: `/pathname/<subPath>/filename`. */
  readonly subPath: string
}

/**
 * Why a variant list cannot be published, or `undefined`. The bit is stated rather than taken from the
 * list's order, because it is what a watermark encodes and what an edge rewrites a request by: a
 * positional value would let reordering the list silently remap a forensic trail.
 *
 * @internal
 */
export const variantsRefusal = (variants: ReadonlyArray<Variant>): string | undefined => {
  if (variants.some(({ subPath }) => !/^[A-Za-z0-9_-]+$/.test(subPath))) return "a sub-path is letters, digits, _ or -"
  if (new Set(variants.map(({ variant }) => variant)).size !== variants.length) return "one bit per variant: two variants state the same bit"
  if (new Set(variants.map(({ subPath }) => subPath)).size !== variants.length) return "one sub-path per variant: two variants state the same sub-path"
  if (variants.some(({ subPath }) => subPath === WM_PACE_INFO)) return `${WM_PACE_INFO} addresses the sidecar and cannot name a variant`
  return undefined
}

/**
 * Disposing it lets go of the variant's sources.
 *
 * @internal
 */
export interface VariantCheck extends Disposable {
  readonly found: FoundStream
  /** `undefined` when the variant stands; otherwise why the neutral content was served instead. */
  readonly instead: string | undefined
  /** The neutral content stands in for a read that failed, not for a verdict, so it is not cacheable as the variant's. */
  readonly unread?: true
}

/** The NAL length-prefix size an `avcC` or `hvcC` record states, or `undefined` for a codec framed otherwise. */
const lengthSizeOf = ({ codec, decoderConfig }: Demuxed) => {
  const description = decoderConfig?.description
  if (!(description instanceof Uint8Array)) return undefined
  if (codec === "avc" && description.length > 4) return (description[4]! & 0x03) + 1
  if (codec === "hevc" && description.length > 21) return (description[21]! & 0x03) + 1
  return undefined
}

/** Where a sample's NAL length prefixes stop tiling it exactly, or `undefined` when they tile it. */
const misframedAt = (data: Uint8Array, size: number) => {
  let at = 0
  while (at + size <= data.length) {
    let length = 0
    for (let i = 0; i < size; i++) length = length * 256 + data[at + i]!
    at += size + length
  }
  return at === data.length ? undefined : at
}

const framed = (demuxed: Demuxed) => {
  const size = lengthSizeOf(demuxed)
  if (size === undefined) return
  for (const { data } of demuxed.packets) {
    const at = misframedAt(data, size)
    if (at !== undefined) throw new Error(`a NAL length prefix runs past its ${data.length}-byte sample at byte ${at}`)
  }
}


/**
 * Whether a variant's segment decodes as a bitstream, which no layout can say: a patch that zeroes slice
 * headers or NAL lengths keeps every range. Fails with why it does not; succeeds with its packets, so a
 * remux reads them rather than demuxing again.
 *
 * Every sample's NAL length prefixes must tile it exactly, and every slice header must parse. A segment that is
 * `sealedAfter` (a protected CMAF response's) skips `checkSliceHeaders`, since the encryptor reads the same headers next.
 *
 * @internal
 */
const decodable = (kind: "video" | "audio", init: Uint8Array, bytes: Uint8Array, sealedAfter: boolean) =>
  tryWait(async () => {
    if (!sealedAfter) checkSliceHeaders(bytes, init)
    const demuxed = await demuxedOf(kind, init, bytes)
    framed(demuxed)
    return demuxed
  }, (cause) => `does not decode (${String(cause)})`)

/**
 * Whether a variant's bytes are byte-range aligned with the neutral content's, so one manifest and one
 * `sidx` address either (ETSI TS 104 002); whether they decode is `decodable`'s. The first rendition decides
 * it, since every rendition of a variant is patched from the neutral one it mirrors; an upstream's
 * segments are each a resource of their own, so it has no layout to align and stands.
 */
export const variantCheckOf = (streams: Streams, indexes: number) => {
  const layouts = new Bounded<string, VariantLayout>({ capacity: indexes })
  function* layoutFor(key: string, source: Source): Gen<VariantLayout | undefined> {
    if (!layouts.has(key)) {
      const read = yield* attempt(tryWait(() => variantLayoutOf(source), String))
      if (!read.ok) return undefined
      layouts.set(key, read.value)
    }
    return layouts.get(key)
  }
  function* heldOf(requested: StreamRequest) {
    const stream = yield* streams.streamOf(requested)
    return yield* streams.sourcesOf(requested.name, requested.variant, stream)
  }
  function* checked(requested: StreamRequest, fallback: FoundStream, held: Pinned): Gen<Omit<VariantCheck, typeof Symbol.dispose>> {
    const instead = (why: string) => ({ found: fallback, instead: why })
    const neutral = sourceFor(fallback, 0)
    const own = sourceFor(held.found, 0)
    if (neutral === undefined || own === undefined) return instead("names no rendition to compare")
    if (neutral._tag === "Upstream" || own._tag === "Upstream") return { found: held.found, instead: undefined }
    const mine = yield* layoutFor(`${requested.variant}/${held.found.key}`, own.source)
    const theirs = yield* layoutFor(`/${fallback.key}`, neutral.source)
    if (mine === undefined || theirs === undefined) return { ...instead("could not be read"), unread: true }
    const verdict = layoutsAligned(theirs, mine)
    return verdict.aligned ? { found: held.found, instead: undefined } : instead(`is not byte-range aligned (${verdict.reason})`)
  }
  return function*(requested: StreamRequest, fallback: FoundStream) {
    const held = yield* attempt(heldOf(requested))
    if (!held.ok) {
      if (held.error._tag !== "UnknownStream") return yield* held.error
      return { found: fallback, instead: "is not held", [Symbol.dispose]: () => {} }
    }
    const pin = held.value
    let kept = false
    try {
      const result = yield* checked(requested, fallback, pin)
      kept = result.found === pin.found
      return { ...result, [Symbol.dispose]: () => (kept ? pin[Symbol.dispose]() : undefined) }
    } finally {
      if (!kept) pin[Symbol.dispose]()
    }
  }
}

/**
 * The `WMPaceInfo` sidecar for one segment, in the discrete form: a regex naming the segment and the
 * pace info read out of its own bytes (ETSI TS 104 002 5.5.4.1).
 *
 * Only the discrete form, since this origin addresses segments as files. The byterange form lists a
 * whole track at once and belongs to a deployment serving each variant as one file.
 */
const sidecarFor = (variants: ReadonlyArray<Variant>, segment: number, info: WmPaceInfo): string =>
  serializeWmSidecar({
    segmentType: "discrete",
    variantSubPaths: [...variants],
    segments: [{ segmentRegex: `^${FILE.segment(segment, "m4s").replaceAll(".", "\\.")}$`, wmPaceInfo: info }]
  })

/**
 * The `WMPaceInfo` sidecar an edge reads to learn which bit a segment carries, so it can rewrite the device's request to
 * the variant that encodes it (ETSI TS 104 002 5.5.4.1). Read from the media rather than held beside it: the embedder
 * writes the pace info into the segments, and a value this origin invented would send an edge to the wrong variant.
 *
 * @internal
 */
export function* sidecarOf(
  variants: ReadonlyArray<Variant>,
  name: string,
  requested: Extract<RequestedFile, { readonly kind: "segment" }>,
  index: SegmentIndex,
  source: RenditionBytes
) {
  const bytes = yield* pacedSegmentOf(index, requested.rendition, requested.n, source)
  const info = readSegmentWmPaceInfo(bytes)
  if (info === null) {
    return yield* new UnknownStream({
      error: `${name} segment ${requested.n} of ${requested.rendition} carries no pace info in the ${PACE_PREAMBLE} bytes before it.`
    })
  }
  const sidecar = encode(sidecarFor(variants, requested.n, info))
  const cacheable: Cacheable<never> = {
    type: MEDIA_TYPES.json,
    cacheControl: NO_STORE,
    ranges: false,
    parts: null,
    *body() {
      return sidecar
    }
  }
  return cacheable
}

const plainSegmentOf = (whole: SegmentIndex, requested: MediaFile, source: RenditionBytes, guard: Protection | undefined) =>
  servedSegmentOf(requested.kind === "ts" ? "ts" : "cmaf", whole, requested.rendition, requested.n, source, guard, undefined)

/**
 * A variant's segment, served only if it `decodable`, from the init and segment the check read; one that does not decode
 * or does not stand is served from the neutral content and logged (5.5.4.1), and one that cannot be read fails.
 *
 * @internal
 */
export function* variantSegmentOf(
  name: string,
  variant: string,
  found: FoundStream,
  file: number | undefined,
  whole: SegmentIndex,
  requested: MediaFile,
  own: RenditionBytes,
  guard: Protection | undefined
) {
  function* neutrally(why: string) {
    console.warn(`origin ${name}: variant ${variant} segment ${requested.n} of ${requested.rendition} ${why}, serving the neutral content`)
    const neutral = sourceFor(found, file)
    if (neutral === undefined) return yield* unknownRenditionOf(whole, requested.rendition)
    return yield* plainSegmentOf(whole, requested, neutral, guard)
  }
  const rendition = whole.renditions.find(({ id }) => id === requested.rendition)
  const segment = rendition?.segments.find(({ n }) => n === requested.n)
  if (rendition === undefined || segment === undefined) return yield* plainSegmentOf(whole, requested, own, guard)
  const init = yield* initOf(whole, rendition.id, segment.period?.init, own, undefined)
  const bytes = yield* segmentOf(whole, rendition.id, requested.n, own, undefined)
  const checked = yield* attempt(decodable(rendition.kind, init, bytes, requested.kind === "segment" && guard !== undefined))
  if (!checked.ok) return yield* neutrally(checked.error)
  if (requested.kind === "ts") {
    const encryption = yield* sampleAesOf(whole, rendition.id, requested.n, guard)
    return yield* tsSealedOf(whole, rendition.id, requested.n, yield* tsOfDemuxed(rendition.id, requested.n, checked.value, encryption), guard)
  }
  if (guard === undefined) return bytes
  const sealed = yield* attempt(protectedSegment(whole, rendition.id, requested.n, init, bytes, guard))
  if (sealed.ok) return sealed.value
  if (sealed.error._tag === "SourceMalformed" || sealed.error._tag === "SourceUnreadable") return yield* neutrally(`does not decode (${sealed.error.error})`)
  return yield* sealed.error
}

/**
 * A publisher's own playlist with any variant signalling removed, or `undefined` when it carried none.
 *
 * An ingested manifest served as pushed is the only egress document that can disclose the variant
 * layout — one this origin builds is neutral by construction. `neutralizeWatermarking` returns its input
 * by reference when there is nothing to strip, which is what lets the ordinary case stay byte-exact
 * rather than being reserialised.
 */
export const neutralised = (pushed: Uint8Array): Uint8Array | undefined => {
  const parsed = parseManifest(new TextDecoder().decode(pushed))
  const stripped = neutralizeWatermarking()(parsed)
  return stripped === parsed ? undefined : new TextEncoder().encode(serializeManifest(stripped))
}
