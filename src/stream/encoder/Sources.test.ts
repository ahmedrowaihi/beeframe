import { NEVER } from "beeframe/gen/Gen"
import { join } from "node:path"
import { assert, describe, expect, it } from "vitest"
import { withDir, writesSameBytes } from "./fixtures/Media.ts"
import { ALL_FORMATS, FilePathSource, Input } from "mediabunny"
import { writeSource } from "./Sources.ts"

describe("writeSource", () => {
  /** A source is generated on whichever machine first needs it, and every mezzanine key assumes its bytes are the same everywhere. */
  it("writes the same bytes every time, on a software encoder", { concurrent: false, timeout: 300_000 }, () =>
    writesSameBytes((file) => writeSource("long.mp4", file, NEVER), async (file) => {
      using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
      assert.closeTo(await input.computeDuration(), 60, 0.1)
    }))

  it("stops partway through when its signal aborts", { timeout: 60_000 }, () =>
    withDir(async (dir) => {
      await expect(writeSource("long.mp4", join(dir, "a.mp4"), AbortSignal.timeout(1000))).rejects.toThrow(/timed out|timeout/i)
    }))
})
