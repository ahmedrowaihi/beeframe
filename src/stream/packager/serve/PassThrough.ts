import { utf8Of } from "beeframe/base/Bytes"
import { type Gen, tryWait } from "beeframe/gen/Gen"
import { type OriginFailure, SourceMalformed } from "../Errors.ts"
import { type CmsdObjectType, serializeCmsdStatic } from "beeframe/cmcd/Cmsd"
import { IMMUTABLE, NO_STORE } from "beeframe/http/Cache"
import { MEDIA_TYPES, UNKNOWN_MEDIA_TYPE } from "beeframe/http/MediaType"
import type { Growing } from "./Live.ts"
import type { Cacheable } from "./Respond.ts"
import { neutralised } from "./Watermark.ts"

/**
 * A pushed object's CMSD role, from the media type its name claimed. A `.ts` or `.m4s` may be muxed or
 * video alone and the receiver never parsed it, so those state no `ot` rather than guess one.
 */
const pushedTypeOf = (type: string): CmsdObjectType | undefined => {
  if (type === MEDIA_TYPES.m3u8) return "m"
  if (type.startsWith("audio/")) return "a"
  if (type === MEDIA_TYPES.vtt) return "c"
  return type === UNKNOWN_MEDIA_TYPE ? "k" : undefined
}

/** @internal */
export const pushedCmsdOf = (type: string) => serializeCmsdStatic({ objectType: pushedTypeOf(type), streamType: "l", mqcs: undefined })

const neutralisedOf = (file: string, bytes: Uint8Array) =>
  tryWait(() => neutralised(bytes) ?? bytes, (error) => new SourceMalformed({ error: `${file} as pushed is not a playlist its variant signalling can be read out of: ${String(error)}` }))

/**
 * Interface-2: a publisher that writes its own playlists is served what it pushed, unbuilt and unrewritten; `undefined`
 * where it pushed no such object.
 *
 * ETSI TS 104 002: an ingest manifest names both variants and the manifest a device receives must name neither — one
 * cacheable document for every viewer, because the edge is what picks A or B per request. This playlist is the
 * publisher's, so it is the only egress document that can leak the variant layout: one `neutralised` cannot read is
 * refused rather than served as pushed. A playlist is replaced on every segment it names, so it is `no-store`; the
 * segments never change.
 *
 * @internal
 */
export function* passedThroughOf(growing: Growing, file: string): Gen<Cacheable<never> | undefined, OriginFailure> {
  const held = yield* growing.live.objectOf(file)
  if (held === undefined) return undefined
  const { contentType: type } = held
  const isPlaylist = type === MEDIA_TYPES.m3u8
  const pushed = isPlaylist ? yield* neutralisedOf(file, held.bytes) : held.bytes
  return {
    type,
    cacheControl: isPlaylist ? NO_STORE : IMMUTABLE,
    ranges: true,
    parts: [growing.identity, file, isPlaylist ? utf8Of(pushed) : `${held.revision}:${pushed.length}`],
    *body() {
      return pushed
    }
  }
}
