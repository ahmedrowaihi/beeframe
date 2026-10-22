import { NEVER } from "beeframe/gen/Gen"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, expect, it } from "vitest"
import { ALL_FORMATS, FilePathSource, Input, Logging } from "mediabunny"
import { writeSource } from "./Sources.ts"

describe("writeSource", () => {
  /**
   * A source is generated on whichever machine first needs it, and every mezzanine key assumes its bytes are the same everywhere.
   * `Logging.on` is process-wide, so the neighbour's encode would land here when run concurrently.
   */
  it("writes the same bytes every time, on a software encoder", { concurrent: false, timeout: 300_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "app-sources-"))
    const chosen: Array<string> = []
    const stop = Logging.on("info", (args) => {
      const line = args.join(" ")
      if (line.startsWith("Encoding ")) chosen.push(line)
    })
    try {
      const digest = async (name: string) => {
        const file = join(dir, name)
        await writeSource("long.mp4", file, NEVER)
        return createHash("sha256").update(readFileSync(file)).digest("hex")
      }
      assert.strictEqual(await digest("a.mp4"), await digest("b.mp4"))
      assert.match(readFileSync(join(dir, "a.mp4")).toString("latin1"), / threads=1 /, "x264 on the one thread REPRODUCIBLE fixes, not the machine's cores")
      using input = new Input({ source: new FilePathSource(join(dir, "a.mp4")), formats: ALL_FORMATS })
      assert.closeTo(await input.computeDuration(), 60, 0.1)
      assert.isNotEmpty(chosen, "the fork states which encoder it chose; a reworded line would disarm this silently")
      assert.isTrue(chosen.every((line) => line.includes(" with lib")), chosen.join("; "))
    } finally {
      stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("stops when its signal aborts", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "app-sources-"))
    try {
      const controller = new AbortController()
      controller.abort(new Error("stopped"))
      await expect(writeSource("long.mp4", join(dir, "a.mp4"), controller.signal)).rejects.toThrow("stopped")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
