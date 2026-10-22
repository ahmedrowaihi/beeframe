import { TaggedError } from "beeframe/gen/Gen"
import { string } from "beeframe/schema/Schema"
import { bodyOf } from "../media/Errors.ts"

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
