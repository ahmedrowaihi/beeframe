import type { FilterError } from "beeframe/ladder/Ladder"
import type { KeyError } from "beeframe/packager/drm/Errors"
import { type Gen, TaggedError, tryWait } from "beeframe/gen/Gen"
import { MalformedInputError, UnsupportedMediaError } from "mediabunny"
import { messageOf } from "beeframe/base/Result"

export class UnknownStream extends TaggedError("UnknownStream")<{ readonly error: string }> {}

/** The query requests something the origin cannot serve, whatever the stream holds. */
export class BadQuery extends TaggedError("BadQuery")<{ readonly error: string }> {}

/** RFC 8216bis 6.2.5.2: a delivery directive still unanswerable after three target durations. */
export class ReloadUnavailable extends TaggedError("ReloadUnavailable")<{ readonly error: string }> {}

/** A segment still being written did not complete within three target durations, so its body ends short. */
export class SegmentIncomplete extends TaggedError("SegmentIncomplete")<{ readonly error: string }> {}

/** RFC 8216bis 6.2.5.2: a part a preload hint named did not land within three target durations. */
export class PartIncomplete extends TaggedError("PartIncomplete")<{ readonly error: string }> {}

/**
 * A protected stream whose HLS segments are MPEG-TS under AES-128, or under a SAMPLE-AES that is not
 * FairPlay, when it states no `keyUri` for a player to fetch its key from.
 * Refused rather than served clear.
 */
export class ProtectedTs extends TaggedError("ProtectedTs")<{ readonly error: string }> {}

/**
 * A live stream's input is stale or has a gap, under the conditions its `endpointErrors` states: its manifests are
 * refused rather than served frozen, so a CDN with origin failover switches to the redundant origin (MediaPackage's
 * force endpoint error).
 */
export class EndpointError extends TaggedError("EndpointError")<{ readonly error: string }> {}

/** Every failure a request to the origin can end in. */
export type OriginFailure =
  | UnknownStream | UnknownRendition | BadQuery | ReloadUnavailable | SegmentIncomplete | PartIncomplete | ProtectedTs | EndpointError
  | FilterError | WindowOutsideStream | SourceMissing | SourceUnreadable | SourceMalformed | SourceUnsupported | KeyError

/** The status each failure responds with by default: a deployment's own map starts here and changes a line. */
export const DEFAULT_STATUS = {
  ReloadUnavailable: 503,
  SegmentIncomplete: 503,
  PartIncomplete: 503,
  UnknownStream: 404,
  UnknownRendition: 404,
  BadQuery: 400,
  ProtectedTs: 501,
  EndpointError: 404,
  FilterError: 400,
  WindowOutsideStream: 400,
  SourceMissing: 404,
  SourceUnreadable: 502,
  SourceMalformed: 422,
  SourceUnsupported: 501,
  KeyError: 502
} as const satisfies { readonly [T in OriginFailure["_tag"]]: number }

/** Whether a failure is one the origin answers by name, rather than a host's own. */
const isOriginFailure = (cause: unknown): cause is OriginFailure => {
  const tag: unknown = Object(cause)._tag
  return tag === String(tag) && Object.hasOwn(DEFAULT_STATUS, String(tag))
}

/**
 * A host's callback, a plain value or a promise, awaited under the run's signal: a throw or a rejection that is one of
 * the origin's own failures fails as itself, anything else as `otherwise` of its message.
 *
 * @internal
 */
export const hostCall = <A, E>(call: (signal: AbortSignal) => A | PromiseLike<A>, otherwise: (message: string) => E): Gen<A, E | OriginFailure> =>
  tryWait(call, (cause): E | OriginFailure => {
    if (isOriginFailure(cause)) return cause
    return otherwise(messageOf(cause))
  })

/** How a failure becomes a status. A deployment supplies its own through `ServeOptions.status`; `statusOf` is the shipped map. */
export type Statuses = (error: OriginFailure) => number

export const statusOf: Statuses = (error) => DEFAULT_STATUS[error._tag]

/**
 * The bytes a stream names are not there at all, which is a 404 a CDN may keep rather than a failing
 * store it must not.
 */
export class SourceMissing extends TaggedError("SourceMissing")<{ readonly error: string }> {}

/**
 * A source read failed, was short, or held bytes the index does not describe. Never cache what raised
 * this: it says the store could not be read, not that the stream is absent.
 */
export class SourceUnreadable extends TaggedError("SourceUnreadable")<{ readonly error: string }> {}

/**
 * The source's bytes are not the media its init declares: a publisher's upload, which no retry and no
 * other instance reads differently. Never cached, so a replaced upload is served at once.
 */
export class SourceMalformed extends TaggedError("SourceMalformed")<{ readonly error: string }> {}

/** The source is media of a kind the library reads none of: a container or codec it does not implement. */
export class SourceUnsupported extends TaggedError("SourceUnsupported")<{ readonly error: string }> {}

/**
 * What a source raises for bytes its reader said were absent, and the only thing a read failure is told
 * apart from. Thrown rather than returned because it travels out of the library: a source is read by
 * `Input` and by `readRange` alike, and both carry an error through untouched.
 *
 * @internal
 */
export class BytesAbsent extends Error {
  constructor(what: string) {
    super(`${what} is not there.`)
  }
}

/**
 * A whole resource read through the deployment's fetch ran past the bytes it may come to: one the origin does not
 * serve, as an unsupported source, rather than one it could not read.
 *
 * @internal
 */
export class BodyTooLarge extends Error {
  override readonly name = "BodyTooLarge"
}

/** What reading a source raised, as a source error: absent bytes are missing, mediabunny's own kinds malformed or unsupported, anything else unreadable. */
export const sourceErrorOf = (what: string, cause: unknown): SourceMissing | SourceMalformed | SourceUnsupported | SourceUnreadable => {
  if (cause instanceof BytesAbsent) return new SourceMissing({ error: cause.message })
  if (cause instanceof MalformedInputError) return new SourceMalformed({ error: `${what} failed: ${cause.message}` })
  if (cause instanceof UnsupportedMediaError || cause instanceof BodyTooLarge) return new SourceUnsupported({ error: `${what} failed: ${cause.message}` })
  return new SourceUnreadable({ error: `${what} failed: ${String(cause)}` })
}

export class UnknownRendition extends TaggedError("UnknownRendition")<{ readonly error: string }> {}

/** The window requested is not a window, or holds no segment of some rendition. */
export class WindowOutsideStream extends TaggedError("WindowOutsideStream")<{ readonly error: string }> {}

