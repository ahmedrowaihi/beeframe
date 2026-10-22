import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { assert, describe, it } from "vitest"
import { WHOLE_WINDOW } from "beeframe/ingest/Live"
import { received } from "./Main.ts"

const run = promisify(execFile)

describe("a DASH-IF Interface-1 receiver with nothing but a store behind it", () => {
  it("takes the pushes over fetch and reads the window back as a live channel a manifest could be written from", async () => {
    const window = await received()
    const channel = window.listed(WHOLE_WINDOW)
    assert.isDefined(channel)
    assert.deepStrictEqual(channel!.index.renditions.map(({ id }) => id), ["v0", "a0"])
    const video = channel!.index.renditions[0]!
    assert.strictEqual(video.timescale, 12_800, "the timescale is read from the init's mdhd")
    assert.deepStrictEqual(video.segments.map(({ n }) => n), [0, 1, 2])
    assert.closeTo(video.segments.reduce((total, { duration }) => total + duration, 0), 6, 0.001)
    assert.match(channel!.initKeyOf("v0", undefined) ?? "", /^ch1\/v0\/init\.cmfv%/)
    assert.strictEqual(channel!.keyOf("v0", 0), "ch1/v0/1.cmfv")
    assert.strictEqual(window.revision, 8)
  })

  it("prints what the window holds when the example is run", async () => {
    const { stdout } = await run(process.execPath, [fileURLToPath(new URL("Main.ts", import.meta.url))])
    assert.include(stdout, "channel ch1: 2 renditions, target 2.043s, 8 pushes")
    assert.include(stdout, "v0 video avc1.64000b @12800: segments 0,1,2 covering 6.000s")
    assert.include(stdout, "a0 init bytes at ch1/a0/init.cmfa")
  })
})
