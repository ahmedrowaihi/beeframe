import { attempt, type Gen, isClosing } from "beeframe/gen/Gen"

/** `body`'s value, or `null` once its failure or defect is warned with `warning`: for work a response never waits on the outcome of. */
export function* orWarned<A>(body: Gen<A, unknown>, warning: string): Gen<A | null> {
  try {
    const result = yield* attempt(body)
    if (result.ok) return result.value
    console.warn(warning, result.error)
  } catch (cause) {
    if (isClosing(cause)) throw cause
    console.warn(warning, cause)
  }
  return null
}
