import { TaggedError } from "beeframe/gen/Gen"
import { nonEmptyArray, string } from "beeframe/schema/Schema"
import { bodyOf } from "../media/Errors.ts"
import { type Reason, Reason as ReasonSchema } from "../media/Spec.ts"

export class ScenarioNotFound extends TaggedError("ScenarioNotFound")<{ readonly error: string; readonly id: string }> {
  static readonly status = 404
  static readonly body = bodyOf("ScenarioNotFound", { id: string })
  constructor({ id }: { readonly id: string }) {
    super({ error: `No scenario ${id}.`, id })
  }
}

export class RunNotFound extends TaggedError("RunNotFound")<{ readonly error: string; readonly id: string }> {
  static readonly status = 404
  static readonly body = bodyOf("RunNotFound", { id: string })
  constructor({ id }: { readonly id: string }) {
    super({ error: `No run ${id}.`, id })
  }
}

/** A stitch's clip could not be encoded or packaged. */
export class ClipNotBuilt extends TaggedError("ClipNotBuilt")<{ readonly error: string; readonly reason: string }> {
  static readonly status = 500
  static readonly body = bodyOf("ClipNotBuilt", { reason: string })
}

export class InvalidStream extends TaggedError("InvalidStream")<{ readonly error: string; readonly reasons: readonly [Reason, ...Array<Reason>] }> {
  static readonly status = 422
  static readonly body = bodyOf("InvalidStream", { reasons: nonEmptyArray(ReasonSchema) })
}
