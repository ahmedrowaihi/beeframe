import { TaggedError } from "beeframe/gen/Gen"
import { nonEmptyArray, number, string } from "beeframe/schema/Schema"
import { bodyOf } from "../media/Errors.ts"

export class ProxyNotAllowed extends TaggedError("ProxyNotAllowed")<{ readonly error: string }> {
  static readonly status = 403
  static readonly body = bodyOf("ProxyNotAllowed", {})
}

/** Upstream did not resolve, connect, respond 200 or respond in time: a gateway failure, at create as during playback. */
export class UpstreamUnreachable extends TaggedError("UpstreamUnreachable")<{ readonly error: string }> {
  static readonly status = 504
  static readonly body = bodyOf("UpstreamUnreachable", {})
}

export class UnsupportedUpstream extends TaggedError("UnsupportedUpstream")<{ readonly error: string; readonly reasons: readonly [string, ...Array<string>] }> {
  static readonly status = 422
  static readonly body = bodyOf("UnsupportedUpstream", { reasons: nonEmptyArray(string) })
}

export class UpstreamTooLarge extends TaggedError("UpstreamTooLarge")<{ readonly error: string }> {
  static readonly status = 502
  static readonly body = bodyOf("UpstreamTooLarge", {})
}

/** Upstream responded with a playlist or MPD that does not parse. */
export class UpstreamInvalid extends TaggedError("UpstreamInvalid")<{ readonly error: string; readonly upstreamStatus: number }> {
  static readonly status = 502
  static readonly body = bodyOf("UpstreamInvalid", { upstreamStatus: number })
}

export type UpstreamError = ProxyNotAllowed | UpstreamUnreachable | UpstreamTooLarge

export type UpstreamFailure = UpstreamError | UnsupportedUpstream | UpstreamInvalid

const UPSTREAM_FAILURES = [ProxyNotAllowed, UpstreamUnreachable, UnsupportedUpstream, UpstreamTooLarge, UpstreamInvalid] as const

export const isUpstreamFailure = (error: Error): error is UpstreamFailure => UPSTREAM_FAILURES.some((failure) => error instanceof failure)

/** The status an upstream error declares, for a response written by hand. */
export const statusOf = (error: UpstreamFailure): number => UPSTREAM_FAILURES.find((failure) => error instanceof failure)!.status
