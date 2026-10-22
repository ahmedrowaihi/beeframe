import { mkdtempSync, rmSync } from "node:fs"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, it } from "vitest"
import { NEVER, run } from "beeframe/gen/Gen"
import { coreOptionsAt } from "../platform/Options.ts"
import { buildsOf } from "./Builds.ts"
import { testEncoderOf } from "./Encoder.ts"
import { PackageError } from "beeframe/spec/media/Errors"
import { INLINE_MEDIA_WORKER, type MediaWorker, mediaWorkersOf } from "./MediaWorker.ts"
import { StreamSpec } from "beeframe/spec/media/Spec"
import { asset } from "../playback/Testing.testing.ts"


const MEDIA = coreOptionsAt({ dataDir: "./data", assetsDir: "./assets", cacheDir: "./cache" }).media

const mainThreadBusyDuringBuild = async (worker: MediaWorker) => {
  const builds = buildsOf(MEDIA, testEncoderOf(MEDIA), worker)
  const before = performance.eventLoopUtilization()
  const built = await run(builds.build(decodeOrThrow(StreamSpec, { renditions: ["360p", "720p"], drm: { system: "clearkey" } })), NEVER)
  assert.isTrue(built.ok)
  const bundle = built.ok ? built.value : undefined
  assert.isAbove(bundle!.files.size, 0)
  assert.strictEqual(bundle!.protection?.systems.length, 1)
  assert.lengthOf(bundle!.index.renditions, 3)
  return performance.eventLoopUtilization(before).utilization
}

/** The share of the build the main event loop spent working rather than waiting, which other processes taking the CPU do not change. */
it("a build runs on the media worker: the main thread is busy far less than building in-process", async () => {
  const inProcess = await mainThreadBusyDuringBuild(INLINE_MEDIA_WORKER)
  const workers = mediaWorkersOf(MEDIA)
  try {
    const onWorker = await mainThreadBusyDuringBuild(workers)
    assert.isBelow(onWorker, inProcess / 2, `main thread busy ${(onWorker * 100).toFixed(1)}% on the worker vs ${(inProcess * 100).toFixed(1)}% in-process`)
  } finally {
    await workers.close()
  }
}, 120_000)

it("a packaging failure on the media worker arrives as a typed PackageError", async () => {
  const workers = mediaWorkersOf(MEDIA)
  try {
    const builds = buildsOf(MEDIA, {
      *mezzanine() {
        return "package.json"
      },
      source: () => {
        throw new Error("not generating")
      }
    }, workers)
    const built = await run(builds.build(decodeOrThrow(StreamSpec, {})), NEVER)
    assert.isFalse(built.ok)
    assert.instanceOf(built.ok ? undefined : built.error, PackageError)
  } finally {
    await workers.close()
  }
}, 60_000)

const cpuMillisOver = async (millis: number) => {
  const start = process.cpuUsage()
  await new Promise((resolve) => setTimeout(resolve, millis))
  const { system, user } = process.cpuUsage(start)
  return (system + user) / 1000
}

// process.cpuUsage counts the whole fork, so the file's other tests must not run beside this one.
it("interrupting a transcode stops the conversion", { concurrent: false, timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "app-cancel-"))
  try {
    const mezzanine = { codec: "avc1", frameRate: "25", dynamicRange: "sdr", rendition: "1080p", keyFrameInterval: 2, source: "long.mp4" } as const
    const controller = new AbortController()
    const transcoding = run(INLINE_MEDIA_WORKER.transcode(mezzanine, asset("long.mp4"), join(dir, "out.mp4")), controller.signal).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const encoding = await cpuMillisOver(500)
    controller.abort()
    await transcoding
    let cancelled = Infinity
    for (let window = 0; window < 8 && cancelled >= encoding / 4; window++) cancelled = await cpuMillisOver(500)
    assert.isBelow(cancelled, encoding / 4, `${Math.round(cancelled)} ms of CPU per 500 ms after interrupt vs ${Math.round(encoding)} ms while encoding`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
