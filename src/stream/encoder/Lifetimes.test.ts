import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { BufferTarget, FilePathSource, Quality } from "mediabunny"
import { FilterAPI } from "node-av"
import { encode } from "./Encode.ts"
import { REPRODUCIBLE } from "./Coding.ts"
import { pngOf, solid, writeVideo, LOSSLESS } from "./fixtures/Media.ts"

/** Tests here replace `FilterAPI.create`, which the config's concurrent tests would share, so they run in turn. */
const watched = (onOpen: (opened: number) => void = () => undefined) => {
  const real = FilterAPI.create.bind(FilterAPI)
  const closes: Array<number> = []
  FilterAPI.create = (...args: Parameters<typeof real>) => {
    const filter = real(...args)
    const at = closes.push(0) - 1
    const close = filter.close.bind(filter)
    filter.close = () => {
      closes[at]!++
      close()
    }
    onOpen(closes.length)
    return filter
  }
  return { closes, restore: () => void (FilterAPI.create = real) }
}

const redBug = () => pngOf(40, 20, [255, 0, 0])

const blackSource = (dir: string) => writeVideo(join(dir, "black.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 100, frameRate: 25, keyFrameInterval: 1, paint: solid([0, 0, 0]) })

const rungWith = (png: Uint8Array) =>
  ({ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 2_000_000 }), deinterlace: true, overlays: [{ png, x: 0, y: 0, scale: 1, opacity: 1, start: 0, end: 4 }] }) as const

const encoded = async (dir: string, png: Uint8Array, signal: AbortSignal) =>
  encode({
    source: new FilePathSource(await blackSource(dir)),
    renditions: [rungWith(png)],
    keyFrameInterval: 1,
    targetOf: () => new BufferTarget(),
    hardwareAcceleration: REPRODUCIBLE,
    wholeIntervals: false,
    signal
  }).then(() => undefined, (error: Error) => error)

describe("graph lifetimes", { concurrent: false, timeout: 120_000 }, () => {
  it("closes every graph of an encode aborted midway, a deinterlace and an overlay among them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-lifetimes-"))
    const controller = new AbortController()
    const { closes, restore } = watched((opened) => {
      if (opened === 2) controller.abort()
    })
    try {
      const failed = await encoded(dir, await redBug(), controller.signal)
      assert.isDefined(failed)
      assert.isAtLeast(closes.length, 2)
      assert.deepStrictEqual(closes.filter((count) => count === 0), [])
    } finally {
      restore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("closes the graph a deinterlacing rung opened when its overlay graph fails to build", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-lifetimes-"))
    const { closes, restore } = watched()
    try {
      const failed = await encoded(dir, new Uint8Array([1, 2, 3]), AbortSignal.timeout(60_000))
      assert.isDefined(failed)
      assert.isAtLeast(closes.length, 1)
      assert.deepStrictEqual(closes.filter((count) => count === 0), [])
    } finally {
      restore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("leaves nothing in the temporary directory when an encode through a LUT fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-lifetimes-"))
    const scratch = mkdtempSync(join(tmpdir(), "beeframe-lifetimes-tmp-"))
    const tmp = process.env.TMPDIR
    try {
      const source = await blackSource(dir)
      process.env.TMPDIR = scratch
      const failed = await encode({
        source: new FilePathSource(source),
        renditions: [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 2_000_000 }), lut: new TextEncoder().encode("not a cube") }],
        keyFrameInterval: 1,
        targetOf: () => new BufferTarget(),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        signal: AbortSignal.timeout(60_000)
      }).then(() => undefined, (error: Error) => error)
      assert.isDefined(failed)
      assert.deepStrictEqual(readdirSync(scratch), [])
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = tmp
      rmSync(dir, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
