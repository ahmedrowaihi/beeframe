import { assert, it } from "vitest"
import { streamsOf } from "./Stream.ts"

const requestOf = (name: string, variant: string) => ({ name, variant, request: new Request(`http://origin.test/${name}/master.m3u8`) })

/**
 * A listed stream has no variant sub-paths, so a non-empty variant is not held rather than silently
 * resolved to the neutral bytes: `Origin` then serves the sub-path from the neutral content and says
 * in the log that it did.
 */
it("holds a listed stream under no variant", () => {
  const stream = { source: { files: [] } }
  const listed = streamsOf({ t1: stream })
  assert.strictEqual(listed(requestOf("t1", "")), stream)
  assert.isUndefined(listed(requestOf("t1", "A")))
  assert.isUndefined(listed(requestOf("t2", "")))
})

/** A catalogue is a record, so a name that names a property every object has must still be no stream. */
it("lists no stream under a name an object inherits", () => {
  const listed = streamsOf({ t1: { source: { files: [] } } })
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) assert.isUndefined(listed(requestOf(name, "")), name)
})
