import { IMMUTABLE } from "beeframe/http/Cache"
import { tryWait, wait } from "beeframe/gen/Gen"
import { type Manifest, serializeManifest } from "mediabunny"
import { subtitlesBeside } from "../Breaks.ts"
import { TS_TIMESTAMP_OFFSET_TICKS } from "../Engine.ts"
import { type OriginFailure, SourceMalformed, UnknownStream } from "../Errors.ts"
import type { LiveChannel } from "../LiveSource.ts"
import { versioned } from "../Manifest.ts"
import { pushedCuesOf, type SubtitleTrack, ttmlInitOf, ttmlOf, webvttOf } from "../Subtitles.ts"
import { type Growing, pushedOf, textIn } from "./Live.ts"
import { type Cacheable, encode } from "./Respond.ts"
import { CONTENT_TYPE, type RequestedFile } from "./Route.ts"

/**
 * The 90 kHz time a WebVTT segment's `X-TIMESTAMP-MAP` maps cue zero to beside media listed as `container`: zero beside
 * CMAF, which states presentation time, and the offset a TS remux writes every timestamp at beside MPEG-TS.
 */
const mpegtsOf = (container: "cmaf" | "ts") => (container === "ts" ? TS_TIMESTAMP_OFFSET_TICKS : 0)

/**
 * A finished stream's subtitle track: its TTML init and each segment, written from the cues the stream states, a WebVTT
 * segment on the clock of the media its HLS lists, `container`. Its address is the stream's identity, the cues and that
 * clock, so a changed cue is a new document.
 *
 * @internal
 */
export function* subtitleFileOf(name: string, identity: string, subtitles: SubtitleTrack, requested: RequestedFile, container: "cmaf" | "ts") {
  const webvtt = subtitles.format === "webvtt"
  const segment = requested.kind === "vtt" || requested.kind === "segment" ? subtitles.segments.find(({ n }) => n === requested.n) : undefined
  const held = requested.kind === "init" ? !webvtt : segment !== undefined && (requested.kind === "vtt") === webvtt
  if (!held) return yield* new UnknownStream({ error: `${name} has no such file of its ${subtitles.format} track.` })
  const kind = requested.kind === "init" || requested.kind === "vtt" ? requested.kind : "segment"
  const cacheable: Cacheable<never> = {
    type: CONTENT_TYPE[kind],
    cacheControl: IMMUTABLE,
    ranges: true,
    parts: [identity, "subtitles", JSON.stringify(subtitles), container, `${kind} ${segment?.n}`],
    *body() {
      if (segment === undefined) return yield* wait(ttmlInitOf(subtitles))
      const end = segment.start + segment.duration
      if (!webvtt) return yield* wait(ttmlOf(subtitles, segment.start, end))
      return encode(webvttOf(subtitles.cues, segment.start, end, mpegtsOf(container)))
    }
  }
  return cacheable
}

/**
 * A subtitle playlist (`own`) listed beside the leading rendition's `spliced` one, which `built` was before its breaks;
 * `own` as it is when they changed nothing.
 *
 * @internal
 */
export const listedBeside = (spliced: string, built: Manifest, own: Manifest) => {
  const plain = serializeManifest(versioned(built))
  const subtitles = serializeManifest(versioned(own))
  return spliced === plain ? subtitles : subtitlesBeside(spliced, plain, subtitles)
}

/**
 * A pushed text fragment as the WebVTT segment its HLS playlist lists: the cues it carries over its own span, on the clock
 * of the media that playlist lists, `container`.
 *
 * @internal
 */
export function* pushedVttOf(name: string, growing: Growing, live: LiveChannel, requested: Extract<RequestedFile, { readonly kind: "vtt" }>, container: "cmaf" | "ts") {
  const { n, rendition } = requested
  const text = textIn(live.index, rendition)
  const segment = text?.segments.find((each) => each.n === n)
  const key = live.keyOf(rendition, n)
  const pushedAt = live.pushedAtOf(rendition, n)
  if (text === undefined || segment === undefined || key === undefined || pushedAt === undefined) {
    return yield* new UnknownStream({ error: `${name} lists no WebVTT segment ${n} of ${rendition}.` })
  }
  const mpegts = mpegtsOf(container)
  const cacheable: Cacheable<OriginFailure> = {
    type: CONTENT_TYPE.vtt,
    cacheControl: IMMUTABLE,
    ranges: true,
    parts: [growing.identity, key, String(pushedAt), "vtt", String(mpegts)],
    *body() {
      const pushed = yield* pushedOf(growing.live, live, rendition, n)
      if (pushed === undefined) return yield* new UnknownStream({ error: `${name} no longer holds ${key}.` })
      const cues = yield* tryWait(() => pushedCuesOf(pushed.init, pushed.bytes), (error) => new SourceMalformed({ error: `${key} holds no WebVTT cues: ${String(error)}` }))
      const start = segment.decodeTime / text.timescale
      return encode(webvttOf(cues, start, start + segment.duration, mpegts))
    }
  }
  return cacheable
}
