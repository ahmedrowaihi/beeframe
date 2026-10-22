import { TaggedError } from "beeframe/gen/Gen"
import { array, string } from "beeframe/schema/Schema"
import { bodyOf } from "../media/Errors.ts"

export class UnsupportedContentType extends TaggedError("UnsupportedContentType")<{ readonly error: string; readonly accepted: ReadonlyArray<string> }> {
  static readonly status = 415
  static readonly body = bodyOf("UnsupportedContentType", { accepted: array(string) })
}

export class SessionsError extends TaggedError("SessionsError")<{ readonly error: string; readonly cause: unknown }> {
  constructor({ cause }: { readonly cause: unknown }) {
    super({ error: String(cause), cause })
  }
}
