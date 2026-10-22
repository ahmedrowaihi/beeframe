import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { join } from "node:path"
import { afterAll, assert, beforeAll, describe, it } from "vitest"
import { FilePathSource } from "mediabunny"
import { card, LOSSLESS, noisy, VMAF_TEST_THREADS, writeVideo } from "./fixtures/Media.ts"
import { type QualityFrame, type QualityMetric, qualityFramesOf, scorerOf, vmafFramesOf } from "./Vmaf.ts"
import { sum } from "beeframe/base/Numbers"
import { execFileSync } from "node:child_process"

describe("Vmaf", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-vmaf-test-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const [reference, distorted, short] = ["reference", "distorted", "short"].map((name) => join(dir, `${name}.mp4`))
  const clip = { ...LOSSLESS, width: 320, height: 180, frameRate: 25 }
  beforeAll(async () => {
    await writeVideo(reference!, { ...clip, frames: 30, paint: card(1) })
    await writeVideo(distorted!, { ...clip, frames: 30, paint: noisy(card(1), 40, 2) })
    await writeVideo(short!, { ...clip, frames: 20, paint: card(1) })
  }, 60_000)

  it("scores a picture against itself at the top of the scale and noise well under it", async () => {
    const [same, noised] = await scorerOf({ model: "vmaf_v0.6.1", threads: VMAF_TEST_THREADS, subsample: 1 })({ reference: reference!, distorted: [reference!, distorted!], width: 320, height: 180, signal: AbortSignal.timeout(60_000) })
    assert.isAbove(same!, 99)
    assert.isBelow(noised!, same! - 10)
  })

  it("scores each frame, as many as the shorter file has, scaled to the size asked", async () => {
    const frames = await vmafFramesOf({ reference: new FilePathSource(reference!), distorted: new FilePathSource(short!), width: 640, height: 360, model: "vmaf_4k_v0.6.1", threads: VMAF_TEST_THREADS, subsample: 1, signal: AbortSignal.timeout(60_000) })
    assert.strictEqual(frames.length, 20)
  })

  it("scores every subsample-th frame as libvmaf's own CLI does with --subsample, motion included", async () => {
    const [ref, dis] = [reference!, distorted!].map((file) => {
      execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", "-i", file, "-pix_fmt", "yuv420p", `${file}.y4m`])
      return `${file}.y4m`
    })
    for (const subsample of [1, 2, 5]) {
      const output = join(dir, `libvmaf-${subsample}.json`)
      execFileSync("vmaf", ["-q", "-r", ref!, "-d", dis!, "--model", "version=vmaf_v0.6.1", "--subsample", String(subsample), "--json", "-o", output])
      // SAFETY: libvmaf's `--json` writes `frames`, one per scored frame in order, each with `metrics.vmaf`.
      const { frames: cli } = JSON.parse(readFileSync(output, "utf8")) as { frames: ReadonlyArray<{ metrics: { vmaf: number } }> }
      const ours = await vmafFramesOf({ reference: new FilePathSource(reference!), distorted: new FilePathSource(distorted!), width: 320, height: 180, model: "vmaf_v0.6.1", threads: VMAF_TEST_THREADS, subsample, signal: AbortSignal.timeout(60_000) })
      assert.strictEqual(ours.length, cli.length, `subsample ${subsample}: as many frames scored`)
      for (const [at, score] of ours.entries()) assert.closeTo(score, cli[at]!.metrics.vmaf, 0.1, `subsample ${subsample}, frame ${at * subsample}`)
    }
  })

  /**
   * libvmaf's push and flush hold their thread until its own threads finish, and held on the event loop they stopped every
   * encode beside them: an encode test sharing a process with scoring took 120 s for what takes 1 s alone.
   */
  it("leaves the event loop free while it scores", async () => {
    const delay = monitorEventLoopDelay({ resolution: 10 })
    delay.enable()
    await vmafFramesOf({ reference: new FilePathSource(reference!), distorted: new FilePathSource(distorted!), width: 1920, height: 1080, model: "vmaf_v0.6.1", threads: VMAF_TEST_THREADS, subsample: 1, signal: AbortSignal.timeout(60_000) })
    delay.disable()
    assert.isBelow(delay.max / 1e6, 400, "the longest the event loop waited, in ms")
  })

  it("rejects on an aborted signal", async () => {
    const failure = await vmafFramesOf({ reference: new FilePathSource(reference!), distorted: new FilePathSource(distorted!), width: 320, height: 180, model: "vmaf_v0.6.1", threads: VMAF_TEST_THREADS, subsample: 1, signal: AbortSignal.abort() }).catch(String)
    assert.match(String(failure), /abort/i)
  })

  it("measures PSNR, SSIM and MS-SSIM beside VMAF in the same pass, PSNR as FFmpeg's own psnr filter measures the luma", async () => {
    const measured = (file: string) => qualityFramesOf({ reference: new FilePathSource(reference!), distorted: new FilePathSource(file), width: 320, height: 180, model: "vmaf_v0.6.1", threads: VMAF_TEST_THREADS, subsample: 1, metrics: ["psnr", "ssim", "ms-ssim"], signal: AbortSignal.timeout(60_000) })
    const [same, noised] = [await measured(reference!), await measured(distorted!)]
    const mean = (frames: ReadonlyArray<QualityFrame>, metric: QualityMetric) => sum(frames.map((frame) => frame[metric]!)) / frames.length
    assert.strictEqual(noised.length, 30)
    assert.isAbove(mean(same, "ssim"), 0.999)
    assert.isAbove(mean(same, "ms-ssim"), 0.999)
    assert.isBelow(mean(noised, "ssim"), 0.9)
    assert.isBelow(mean(noised, "ms-ssim"), 0.95)
    assert.isAbove(mean(same, "psnr"), 59)
    const ffmpeg = /psnr_y:([\d.]+)/.exec(execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-i", distorted!, "-i", reference!, "-lavfi", "psnr=stats_file=-", "-f", "null", "-"]).toString().split("\n").find((line) => line.startsWith("n:1 "))!)
    assert.closeTo(noised[0]!.psnr!, Number(ffmpeg![1]), 0.05, "the first frame's luma PSNR, as FFmpeg measures it")
  })
})
