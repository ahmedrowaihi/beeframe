import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, assert, beforeAll, describe, it } from "vitest"
import { ALL_FORMATS, FilePathSource, Input } from "mediabunny"
import { COMPLEXITY_DEFAULTS, complexityCurveOf } from "./Complexity.ts"
import { bars, card, LOSSLESS, noisy, shots, writeVideo } from "./fixtures/Media.ts"

describe("complexityCurveOf", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-complexity-test-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, "scenes.mp4")
  beforeAll(async () => {
    await writeVideo(source, { ...LOSSLESS, keyFrameInterval: 1, width: 640, height: 360, frameRate: 25, frames: 150, paint: shots([[bars(), 50], [card(1), 50], [noisy(card(1), 8, 3), 50]]) })
  }, 60_000)
  const curveOf = async (concurrency: number) => {
    using input = new Input({ source: new FilePathSource(source), formats: ALL_FORMATS })
    const track = (await input.getPrimaryVideoTrack())!
    return await complexityCurveOf({ ...COMPLEXITY_DEFAULTS, concurrency, track, height: 1080, signal: AbortSignal.timeout(60_000) })
  }

  it("measures each key frame a second apart, a still picture at nearly nothing and noise redrawn every frame far above clean motion", async () => {
    const curve = await curveOf(COMPLEXITY_DEFAULTS.concurrency)
    assert.deepStrictEqual(curve.map(({ end, start }) => [start, end]), [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6]])
    const [still, moving, noise] = [0, 2, 4].map((at) => curve[at]!.bitrate)
    assert.isBelow(still!, moving! / 10)
    assert.isAbove(noise!, 5 * moving!)
  })

  it("measures the same curve one point at a time as eight at once", async () => {
    assert.deepStrictEqual(await curveOf(1), await curveOf(8))
  })
})
