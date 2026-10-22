import { SourceUnreadable } from "./Errors.ts"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import { assert, describe, it } from "vitest"
import { type Origin, serve } from "./Serve.ts"
import { responseOf, FILE_DEFAULTS, fixture } from "./fixtures/Served.ts"
import type { Stream, StreamRule } from "./Stream.ts"

/**
 * A rule and the stream names it was called with: what a deployment writes, a stream name becoming a stream
 * by a rule, with nothing listing the streams in advance. One per test: a shared counter would be read while another
 * test was still writing it.
 *
 * `nothing-*` is a stream the deployment does not have; `broken-*` is one it cannot tell about.
 */
const tracking = () => {
  const requested: Array<string> = []
  const rule: StreamRule = ({ name }) => {
    requested.push(name)
    if (name.startsWith("broken")) return Promise.reject(new SourceUnreadable({ error: "the catalogue is unreachable" }))
    return name.startsWith("nothing") ? undefined : { source: { files: [fixture("cmaf-video-sidx.mp4"), fixture("cmaf-audio-sidx.mp4")] } }
  }
  return { requested, rule }
}

const servedOver = async (rule: StreamRule, read: (origin: Origin) => Promise<void>) => {
  const origin = serve({ ...FILE_DEFAULTS, streamOf: rule })
  try {
    await read(origin)
  } finally {
    await origin.close()
  }
}

describe("a stream nobody listed", () => {
  it("plays as soon as its bytes are in place, without the origin being told it exists", () =>
    servedOver(tracking().rule, async (origin) => {
      const master = await responseOf(origin, "movie-7.v3", "master.m3u8")
      assert.strictEqual(master.status, 200)
      const segment = await responseOf(origin, "movie-7.v3", "v0/1.m4s")
      assert.strictEqual(segment.status, 200)
      assert.isAbove(segment.body.length, 0)
    }))

  it("calls the rule on every request, so a host may decide by the request, and tells absent from unreadable", () => {
    const { requested, rule } = tracking()
    const paths = ["master.m3u8", "v0/index.m3u8", "v0/init.mp4", "v0/1.m4s"]
    return servedOver(rule, async (origin) => {
      for (const path of paths) assert.strictEqual((await responseOf(origin, "movie-8.v1", path)).status, 200, path)
      assert.deepStrictEqual(requested, paths.map(() => "movie-8.v1"))

      const absent = await responseOf(origin, "nothing-here", "master.m3u8")
      assert.strictEqual(absent.status, 404, "no such stream")
      const unreadable = await responseOf(origin, "broken-one", "master.m3u8")
      assert.strictEqual(unreadable.status, 502, "could not tell")
      assert.strictEqual(unreadable.headers["cache-control"], "no-store", "and never cached")
    })
  })

  /** A path that is no streaming file is refused before the rule: a guessed path costs the catalogue nothing. */
  it("refuses a path that names no streaming file without requesting the rule", () => {
    const { requested, rule } = tracking()
    return servedOver(rule, async (origin) => {
      for (const path of ["wp-login.php", ".env", "v0/", "admin"]) {
        assert.strictEqual((await responseOf(origin, "movie-9.v1", path)).status, 404, path)
      }
      assert.deepStrictEqual(requested, [], "the rule was requested for a path that is no streaming file")
    })
  })
})

/**
 * A rule derived from a path cannot say a stream name was never published — it states a stream for any, and
 * the probe is what discovers nothing is there. That has to read as 404 and not as a failing store, or
 * every guessed name is reported as a broken origin and nothing downstream may ever cache the response.
 */
describe("a stream name nobody published", () => {
  // `unwell` reads a directory: it is there and its read rejects with `EISDIR`, the shape of a store that is unwell.
  const missing = (at: string): Stream => ({ source: { files: [pathToFileURL(at).href] } })

  it("responds 404 when the bytes are not there, and 502 only when the store is unwell", () =>
    servedOver(({ name }) => missing(name === "gone" ? "/tmp/beeframe-no-such-file.mp4" : tmpdir()), async (origin) => {
      const gone = await responseOf(origin, "gone", "master.m3u8")
      assert.strictEqual(gone.status, 404, "a file that does not exist")

      const unwell = await responseOf(origin, "unwell", "master.m3u8")
      assert.strictEqual(unwell.status, 502, "a path that exists and cannot be read")
    }))
})
