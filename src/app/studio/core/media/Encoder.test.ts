import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { all, fail, NEVER, run, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { ran } from "beeframe/gen/Testing"
import { EncodeError } from "beeframe/spec/media/Errors"
import { coreOptionsAt } from "../platform/Options.ts"
import { encodeKey, encoderOf } from "./Encoder.ts"
import type { MediaWorker } from "./MediaWorker.ts"
import { StreamSpec } from "beeframe/spec/media/Spec"

const unused = (what: string) => () => {
  throw new Error(what)
}

const workerOf = (over: Partial<MediaWorker>): MediaWorker => ({
  transcode: unused("not transcoding"),
  generate: unused("not generating"),
  bundle: unused("not packaging"),
  ...over
})

describe("Encoder", () => {
  it("addresses an encode by the installed encoders too, so an upgrade never serves an older encode's bytes", () => {
    const mezzanine = { codec: "avc1", frameRate: "25", dynamicRange: "sdr", rendition: "720p", keyFrameInterval: 2, source: "long.mp4" } as const
    const at = (version: string) => encodeKey(mezzanine, [{ name: "mediabunny", version }, { name: "@mediabunny/server", version }])
    assert.strictEqual(at("1.0.0"), at("1.0.0"))
    assert.notStrictEqual(at("1.0.0"), at("1.0.1"))
  })

  it("encodes a mezzanine once, from the stream's source, into the cache through a partial file", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "app-encodes-"))
    try {
      const media = coreOptionsAt({ dataDir: "./data", assetsDir: "assets", cacheDir }).media
      const calls: Array<readonly [string, string]> = []
      const encoder = encoderOf(media, workerOf({
        *transcode(_mezzanine, from, to) {
          calls.push([from, to])
          writeFileSync(to, "")
        }
      }))
      const stream = decodeOrThrow(StreamSpec, { codec: "hvc1", dynamicRange: "hdr10", renditions: ["144p"] })
      const file = await ran(encoder.mezzanine(stream, "144p"))
      assert.isTrue(file.startsWith(join(cacheDir, "encodes")))
      assert.isTrue(existsSync(file))
      assert.deepStrictEqual(calls, [[join("assets", "hdr10-720p.mp4"), `${file}.${process.pid}.partial`]])
      assert.strictEqual(await ran(encoder.mezzanine(stream, "144p")), file)
      assert.strictEqual(calls.length, 1)
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it("the key-frame interval is the stream's segment length and part of the encode key; part length and window share one encode", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "app-encodes-"))
    try {
      const media = coreOptionsAt({ dataDir: "./data", assetsDir: "assets", cacheDir }).media
      const intervals: Array<number> = []
      const encoder = encoderOf(media, workerOf({
        *transcode(mezzanine, _from, to) {
          intervals.push(mezzanine.keyFrameInterval)
          writeFileSync(to, "")
        }
      }))
      const inputs = [{}, { segmentSeconds: 4 }, { live: { lowLatency: true, partSeconds: 1 } }, { live: { window: 12, duration: 60 } }, { segmentSeconds: 4, live: { window: 3 } }]
      for (const input of inputs) await ran(encoder.mezzanine(decodeOrThrow(StreamSpec, input), "144p"))
      assert.deepStrictEqual(intervals, [2, 4])
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  it("a source video absent from ASSETS_DIR is generated once for concurrent encodes, through a partial file, before either reaches the worker", async () => {
    const assetsDir = mkdtempSync(join(tmpdir(), "app-assets-"))
    try {
      const media = coreOptionsAt({ dataDir: "./data", assetsDir, cacheDir: assetsDir }).media
      const generated: Array<readonly [string, string]> = []
      const transcoded: Array<string> = []
      const encoder = encoderOf(media, workerOf({
        *generate(source, to) {
          generated.push([source, to])
          yield* SYSTEM_CLOCK.sleep(20)
          writeFileSync(to, "")
        },
        *transcode(_mezzanine, from, to) {
          assert.isTrue(existsSync(from))
          transcoded.push(from)
          writeFileSync(to, "")
        }
      }))
      const stream = decodeOrThrow(StreamSpec, { renditions: ["144p", "360p"] })
      await ran(all([encoder.mezzanine(stream, "144p"), encoder.mezzanine(stream, "360p")], { concurrency: 2 }))
      const source = join(assetsDir, "long.mp4")
      assert.deepStrictEqual(generated, [["long.mp4", `${source}.${process.pid}.partial`]])
      assert.deepStrictEqual(transcoded, [source, source])
      assert.strictEqual(await ran(encoder.source("long.mp4")), source)
      assert.strictEqual(generated.length, 1)
    } finally {
      rmSync(assetsDir, { recursive: true, force: true })
    }
  })

  it("a failed generation is an error that leaves no file behind, and the next request generates again", async () => {
    const assetsDir = mkdtempSync(join(tmpdir(), "app-assets-"))
    try {
      const media = coreOptionsAt({ dataDir: "./data", assetsDir, cacheDir: assetsDir }).media
      let attempts = 0
      const encoder = encoderOf(media, workerOf({
        *generate(_source, to) {
          attempts++
          writeFileSync(to, "half")
          return yield* fail(new EncodeError({ reason: "encoder gone" }))
        }
      }))
      for (const _ of [1, 2]) {
        const result = await run(encoder.mezzanine(decodeOrThrow(StreamSpec, { renditions: ["144p"] }), "144p"), NEVER)
        assert.isFalse(result.ok)
        const error = result.ok ? undefined : result.error
        assert.instanceOf(error, EncodeError)
        assert.strictEqual(error?.reason, "encoder gone")
        assert.deepStrictEqual(readdirSync(assetsDir).filter((name) => name.startsWith("long.mp4")), [])
      }
      assert.strictEqual(attempts, 2)
    } finally {
      rmSync(assetsDir, { recursive: true, force: true })
    }
  })
})
