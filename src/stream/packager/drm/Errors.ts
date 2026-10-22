import { TaggedError } from "beeframe/gen/Gen"

/** A key provider could not state protection for the content: a track it has no key for, or a provider that refused. */
export class KeyError extends TaggedError("KeyError")<{ readonly error: string }> {}
