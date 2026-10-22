import { type Clock, type Gen, fail } from "beeframe/gen/Gen"
import { type HlsPlaylist, MalformedInputError, parseHlsPlaylist } from "mediabunny"
import { kindOf, playlistsIn, type TrackName } from "beeframe/breaks/Hls"
import { hlsRefusals } from "beeframe/studio/manifest/HlsFaults"
import { mpdRefusals } from "beeframe/studio/manifest/MpdFaults"
import { resolved, withoutQuery } from "beeframe/breaks/Url"
import type { Fault, ProxySource } from "beeframe/spec/media/Spec"
import { UnsupportedUpstream, type UpstreamError, UpstreamInvalid } from "beeframe/spec/proxy/Errors"
import { forwardedHeaders } from "./Domain.ts"
import { type Media, type Remote, timedOut, unreachableWith } from "./Remote.ts"
import { isNonEmpty } from "beeframe/base/Arrays"

const malformed = (url: URL, status: number, error: MalformedInputError) =>
  new UpstreamInvalid({ error: `Upstream ${withoutQuery(url)} does not parse: ${error.message}`, upstreamStatus: status })

/** An upstream playlist's text, parsed; `UpstreamInvalid` where it does not parse. */
export function* hlsOf(url: URL, status: number, text: string): Gen<HlsPlaylist, UpstreamInvalid> {
  try {
    return parseHlsPlaylist(text)
  } catch (error) {
    if (error instanceof MalformedInputError) return yield* fail(malformed(url, status, error))
    throw error
  }
}


const classifyWith = (origin: Remote, classifyTimeoutMs: number, clock: Clock) =>
  function*(source: ProxySource, faults: ReadonlyArray<Fault>): Gen<"hls" | "dash", UpstreamError | UnsupportedUpstream | UpstreamInvalid> {
    const url = new URL(source.url)
    if (url.username !== "" || url.password !== "") {
      return yield* fail(new UnsupportedUpstream({ error: "The proxy URL carries credentials; send them in stream.headers instead.", reasons: ["the URL carries credentials"] }))
    }
    const within = (at: URL) => timedOut(origin.playlist(source, at), classifyTimeoutMs, clock, `Upstream ${withoutQuery(at)} did not respond`)
    function* mediaOf(variant: URL) {
      const child = yield* within(variant)
      if (child.status !== 200) return yield* fail(unreachableWith(variant, child.status))
      return yield* hlsOf(variant, child.status, child.text)
    }
    const { status, text, url: final } = yield* within(url)
    if (status !== 200) return yield* fail(unreachableWith(url, status))
    const kind = kindOf(text)
    if (kind === null) {
      return yield* fail(new UnsupportedUpstream({ error: `Upstream ${withoutQuery(url)} is neither an HLS playlist nor an MPD.`, reasons: ["neither an HLS playlist nor an MPD"] }))
    }
    if (kind === "dash") {
      const refusals = mpdRefusals(text, faults)
      if (!refusals.ok) return yield* fail(malformed(url, status, refusals.error))
      if (isNonEmpty(refusals.value)) return yield* fail(new UnsupportedUpstream({ error: "This MPD cannot carry the faults.", reasons: refusals.value }))
      return kind
    }
    const reloaded = new Set(faults.flatMap((fault) => (fault.kind === "stale-playlist" ? [fault.track] : [])))
    const media: Partial<Record<TrackName, HlsPlaylist>> = {}
    if (reloaded.size > 0) {
      const playlist = yield* hlsOf(url, status, text)
      if (playlist.kind === "master" && playlist.variants.length === 0) {
        return yield* fail(new UpstreamInvalid({ error: `Upstream ${withoutQuery(url)} lists no variant to reload.`, upstreamStatus: status }))
      }
      for (const track of reloaded) {
        if (playlist.kind === "media") {
          media[track] = playlist
          continue
        }
        const uri = playlistsIn(text, track)[0]
        const variant = uri === undefined ? null : resolved(uri, final)
        if (variant !== null) media[track] = yield* mediaOf(variant)
      }
    }
    const refusals = hlsRefusals(media, faults)
    if (isNonEmpty(refusals)) return yield* fail(new UnsupportedUpstream({ error: "This playlist cannot carry the faults.", reasons: refusals }))
    return kind
  }

/** A real HLS or DASH stream relayed: checked once at create, then its media bytes passed through with only the player's Range and conditional headers. */
export interface Upstream {
  /** Refused unless allowed, reachable, free of URL credentials and an HLS playlist or an MPD that can express every playlist fault. */
  classify(source: ProxySource, faults: ReadonlyArray<Fault>): Gen<"hls" | "dash", UpstreamError | UnsupportedUpstream | UpstreamInvalid>
  /** Only the player's Range and conditional headers go upstream, Range not at all with `ignoreRange`. */
  media(source: ProxySource, url: URL, method: string, headers: Readonly<Record<string, string | undefined>>, ignoreRange: boolean): Gen<Media, UpstreamError>
}

export const upstreamOf = (origin: Remote, classifyTimeoutMs: number, clock: Clock): Upstream => ({
  classify: classifyWith(origin, classifyTimeoutMs, clock),
  media: (source, url, method, headers, ignoreRange) => origin.media(source, url, method, forwardedHeaders(headers, ignoreRange))
})
