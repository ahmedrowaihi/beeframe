import { TaggedError } from "beeframe/gen/Gen"
import { type Fields, literal, nonEmptyArray, string, struct } from "beeframe/schema/Schema"
import { type Reason, Reason as ReasonSchema } from "./Spec.ts"

/** @internal */
export const bodyOf = <const T extends string, const F extends Fields>(tag: T, fields: F) =>
  struct({ _tag: literal(tag), error: string, ...fields })

/** A stream the scenario states that cannot be built, and why: at create and during playback alike. */
export class UnsupportedStream extends TaggedError("UnsupportedStream")<{ readonly error: string; readonly reasons: readonly [Reason, ...Array<Reason>] }> {
  static readonly status = 422
  static readonly body = bodyOf("UnsupportedStream", { reasons: nonEmptyArray(ReasonSchema) })
  constructor({ reasons }: { readonly reasons: readonly [Reason, ...Array<Reason>] }) {
    super({ error: `This stream cannot be built: ${reasons.join(", ")}.`, reasons })
  }
}

export class EncodeError extends TaggedError("EncodeError")<{ readonly error: string; readonly reason: string }> {
  static readonly status = 500
  static readonly body = bodyOf("EncodeError", { reason: string })
  constructor({ reason }: { readonly reason: string }) {
    super({ error: reason, reason })
  }
}

export class PackageError extends TaggedError("PackageError")<{ readonly error: string; readonly reason: string }> {
  static readonly status = 500
  static readonly body = bodyOf("PackageError", { reason: string })
  constructor({ reason }: { readonly reason: string }) {
    super({ error: reason, reason })
  }
}

export class Overloaded extends TaggedError("Overloaded")<{ readonly error: string }> {
  static readonly status = 503
  static readonly body = bodyOf("Overloaded", {})
  static readonly headers = { "retry-after": "2" }
  constructor() {
    super({ error: "Too many builds in flight; retry shortly." })
  }
}
