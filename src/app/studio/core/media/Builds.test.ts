import { type Json } from "beeframe/base/Json"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { assert, describe, it } from "vitest"
import { all, NEVER, run, SYSTEM_CLOCK, wait } from "beeframe/gen/Gen"
import { ran } from "beeframe/gen/Testing"
import type { Bundle } from "beeframe/studio/livesim/Bundle"
import { coreOptionsAt } from "../platform/Options.ts"
import { buildsOf } from "./Builds.ts"
import type { Encoder } from "./Encoder.ts"
import { INLINE_MEDIA_WORKER, type MediaWorker } from "./MediaWorker.ts"
import { StreamSpec } from "beeframe/spec/media/Spec"
import { asset } from "../playback/Testing.testing.ts"


const stream = (input: Json) => decodeOrThrow(StreamSpec, input)
const MEDIA = coreOptionsAt({ dataDir: "./data", assetsDir: "./assets", cacheDir: "./cache" }).media

const notGenerating = () => {
  throw new Error("not generating")
}

const encoderOf = (mezzanine: Encoder["mezzanine"]): Encoder => ({ mezzanine, source: notGenerating })

const bundleOf = (bytes: number): Bundle => ({
  files: new Map([["a", { bytes: new Uint8Array(bytes), etag: "" }]]),
  parts: new Map(),
  clearKeys: {},
  cadence: { segmentSeconds: 2, partSeconds: null },
  index: { stream: "bundle", renditions: [] },
  protection: undefined,
  subtitles: undefined
})

const workerOf = (bundle: MediaWorker["bundle"]): MediaWorker => ({ *transcode() {}, generate: notGenerating, bundle })

const counting = () => {
  const calls = { count: 0 }
  const builds = buildsOf(MEDIA, encoderOf(function*() {
    calls.count++
    yield* SYSTEM_CLOCK.sleep(20)
    return asset("long.mp4")
  }), INLINE_MEDIA_WORKER)
  return { calls, builds }
}

describe("Builds", () => {
  it("two concurrent builds of one stream run one encode", async () => {
    const { builds, calls } = counting()
    const [first, second] = await ran(all([builds.build(stream({})), builds.build(stream({}))], { concurrency: 2 }))
    assert.strictEqual(calls.count, 1)
    assert.strictEqual(first, second)
    await ran(builds.build(stream({ audio: "muxed" })))
    assert.strictEqual(calls.count, 2)
  }, 60_000)

  it("over its byte budget, the bundle cache evicts the least recently used bundle", async () => {
    const packaged: Array<string> = []
    const builds = buildsOf({ ...MEDIA, cacheBytes: 25 }, encoderOf(function*() {
      return ""
    }), workerOf(function*(built) {
      packaged.push(built.renditions.join())
      return bundleOf(10)
    }))
    for (const renditions of [["360p"], ["720p"], ["360p"], ["1080p"], ["360p"], ["720p"]]) await ran(builds.build(stream({ renditions })))
    assert.deepStrictEqual(packaged, ["360p", "720p", "1080p", "720p"])
  })

  it("one bundle serves every live window and duration, and every part length without low latency", async () => {
    const packaged: Array<unknown> = []
    const builds = buildsOf(MEDIA, encoderOf(function*() {
      return ""
    }), workerOf(function*(built) {
      packaged.push([built.segmentSeconds, built.live])
      return bundleOf(1)
    }))
    const inputs = [
      { live: {} },
      { live: { window: 12, duration: 60 } },
      { live: { partSeconds: 1 } },
      { live: { lowLatency: true } },
      { live: { lowLatency: true, window: 3 } },
      { live: { lowLatency: true, partSeconds: 1 } },
      { segmentSeconds: 4, live: {} }
    ]
    for (const input of inputs) await ran(builds.build(stream(input)))
    assert.deepStrictEqual(packaged, [
      [2, { lowLatency: false, partSeconds: 0.5, window: 6, duration: null }],
      [2, { lowLatency: true, partSeconds: 0.5, window: 6, duration: null }],
      [2, { lowLatency: true, partSeconds: 1, window: 6, duration: null }],
      [4, { lowLatency: false, partSeconds: 0.5, window: 6, duration: null }]
    ])
  })

  it("with CONCURRENT_BUILDS=1 a second build waits for the first", async () => {
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const packaged: Array<string> = []
    const builds = buildsOf({ ...MEDIA, concurrentBuilds: 1 }, encoderOf(function*() {
      return ""
    }), workerOf(function*(built) {
      packaged.push(built.renditions.join())
      yield* wait(released)
      return bundleOf(1)
    }))
    const both = ran(all([builds.build(stream({ renditions: ["360p"] })), builds.build(stream({ renditions: ["720p"] }))], { concurrency: 2 }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.strictEqual(packaged.length, 1)
    release()
    await both
    assert.strictEqual(packaged.length, 2)
  })

  it("an unsupported stream fails before any encode", async () => {
    const { builds, calls } = counting()
    const result = await run(builds.build(stream({ drm: { system: "fairplay" } })), NEVER)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(calls.count, 0)
  })
})
