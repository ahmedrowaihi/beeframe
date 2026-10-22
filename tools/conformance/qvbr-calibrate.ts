/**
 * Fits each QVBR codec's `qvbr.crf` in `CODECS`: its CRF for each QVBR level, the one whose encodes reach the level's `QVBR_VMAF` on the
 * mean of three 10-second 1080p clips, easy, medium and hard. Every clip is encoded through `encode` over a CRF grid,
 * as a QVBR rung is but with a ceiling that never binds, and scored in-process by `beeframe/encoder/Vmaf` (vmaf_v0.6.1) against its lossless
 * source. Prints the rows to paste into `Coding.ts`. `docs/qvbr.md` has how to run it and what it measured.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encode } from "beeframe/encoder/Encode"
import { cappedCrfOf, QVBR_VMAF, REPRODUCIBLE, UNCAPPED } from "beeframe/encoder/Coding"
import { card, moving, noisy, type Painter, type Planes, writeVideo, LOSSLESS } from "beeframe/encoder/fixtures/Media"
import { VMAF_THREADS, vmafFramesOf } from "beeframe/encoder/Vmaf"
import { ALL_FORMATS, Conversion, FilePathSource, FilePathTarget, Input, Mp4OutputFormat, Output } from "mediabunny"

const SECONDS = 10
const FPS = 25

/** A slow gradient with a 480x270 moving picture swaying over it: a talking head's statistics. */
const easy = (): Painter => {
  const inset = moving(7)
  let small: Planes | undefined
  return (planes, frame) => {
    const { height, u, v, width, y } = planes
    for (let row = 0; row < height; row++) for (let col = 0; col < width; col++) y[row * width + col] = 40 + Math.floor(((col + row) * 150) / (width + height) + frame / 10) % 160
    u.fill(120)
    v.fill(136)
    small ??= { y: new Uint8Array(480 * 270), u: new Uint8Array(240 * 135), v: new Uint8Array(240 * 135), width: 480, height: 270, shift: 0 }
    inset(small, frame)
    const left = 2 * Math.round((720 + 40 * Math.sin(frame / FPS)) / 2)
    for (let row = 0; row < 270; row++) y.set(small.y.subarray(row * 480, (row + 1) * 480), (404 + row) * width + left)
    for (let row = 0; row < 135; row++) {
      u.set(small.u.subarray(row * 240, (row + 1) * 240), (202 + row) * (width / 2) + left / 2)
      v.set(small.v.subarray(row * 240, (row + 1) * 240), (202 + row) * (width / 2) + left / 2)
    }
  }
}

const painted = (paint: Painter) => (file: string) => writeVideo(file, { ...LOSSLESS, width: 1920, height: 1080, frames: SECONDS * FPS, frameRate: FPS, paint })

/** `assets/uhd-2160p.mp4`'s first seconds scaled to 1080p, written losslessly. */
const mandelbrot = async (file: string) => {
  using input = new Input({ source: new FilePathSource("assets/uhd-2160p.mp4"), formats: ALL_FORMATS })
  const conversion = await Conversion.init({
    input,
    output: new Output({ format: new Mp4OutputFormat(), target: new FilePathTarget(file) }),
    video: { codec: "avc", height: 1080, quality: LOSSLESS.quality, forceTranscode: true, hardwareAcceleration: REPRODUCIBLE },
    audio: { discard: true },
    trim: { start: 0, end: SECONDS }
  })
  await conversion.execute()
}

const CLIPS = {
  easy: painted(easy()),
  medium: mandelbrot,
  hard: painted(noisy(card(1), 8, 11))
}
const GRID = {
  avc: [14, 18, 22, 26, 30, 34, 38, 42, 46, 51],
  hevc: [14, 18, 22, 26, 30, 34, 38, 42, 46, 51],
  av1: [16, 22, 28, 34, 40, 46, 52, 58, 63]
}

const dir = mkdtempSync(join(tmpdir(), "beeframe-qvbr-"))
const vmafOf = async (reference: string, file: string) => {
  const scores = await vmafFramesOf({ reference: new FilePathSource(reference), distorted: new FilePathSource(file), width: 1920, height: 1080, model: "vmaf_v0.6.1", threads: VMAF_THREADS, subsample: 1, signal: AbortSignal.timeout(10 * 60_000) })
  return scores.reduce((sum, score) => sum + score, 0) / scores.length
}

/** The integer CRF at which `points`' VMAF, falling with CRF, crosses `target`, interpolated, and the VMAF there. */
const crfFor = (points: ReadonlyArray<{ readonly crf: number; readonly vmaf: number }>, target: number) => {
  const at = (crf: number) => {
    const after = points.findIndex((point) => point.crf >= crf)
    if (after <= 0) return points[Math.max(after, 0)]!.vmaf
    const [a, b] = [points[after - 1]!, points[after]!]
    return a.vmaf + ((crf - a.crf) / (b.crf - a.crf)) * (b.vmaf - a.vmaf)
  }
  const crfs = Array.from({ length: points.at(-1)!.crf - points[0]!.crf + 1 }, (_, step) => points[0]!.crf + step)
  const crf = crfs.reduce((best, each) => (Math.abs(at(each) - target) < Math.abs(at(best) - target) ? each : best))
  return { crf, vmaf: at(crf) }
}

try {
  const scores = new Map<string, { readonly vmaf: number; readonly bitrate: number }>()
  for (const [clip, write] of Object.entries(CLIPS)) {
    const source = join(dir, `${clip}.mp4`)
    await write(source)
    for (const codec of ["avc", "hevc", "av1"] as const) {
      const fileOf = (crf: number) => join(dir, `${clip}-${codec}-${crf}.mp4`)
      const started = performance.now()
      await encode({
        source: new FilePathSource(source),
        renditions: GRID[codec].map((crf) => ({
          type: "video" as const,
          codec,
          height: 1080,
          ...cappedCrfOf(codec, crf, UNCAPPED),
          crf
        })),
        keyFrameInterval: 2,
        targetOf: ({ crf }) => new FilePathTarget(fileOf(crf)),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        signal: AbortSignal.timeout(30 * 60_000)
      })
      for (const crf of GRID[codec]) {
        const score = { vmaf: await vmafOf(source, fileOf(crf)), bitrate: (statSync(fileOf(crf)).size * 8) / SECONDS }
        scores.set(`${clip} ${codec} ${crf}`, score)
        console.log(`${clip.padEnd(6)} ${codec.padEnd(4)} crf ${String(crf).padStart(2)}  vmaf ${score.vmaf.toFixed(2).padStart(6)}  ${(score.bitrate / 1e6).toFixed(2).padStart(6)} Mb/s`)
      }
      console.log(`${clip} ${codec}: ${((performance.now() - started) / 1000).toFixed(0)} s`)
      for (const crf of GRID[codec]) rmSync(fileOf(crf))
    }
  }
  const clips = Object.keys(CLIPS)
  const meanOf = (codec: string, crf: number) => clips.reduce((sum, clip) => sum + scores.get(`${clip} ${codec} ${crf}`)!.vmaf, 0) / clips.length
  console.log("\nlevel  target  " + Object.keys(GRID).map((codec) => `${codec}: crf  vmaf`.padStart(18)).join(""))
  const table: Record<string, Array<number>> = {}
  QVBR_VMAF.forEach((target, at) => {
    const cells = Object.entries(GRID).map(([codec, grid]) => {
      const { crf, vmaf } = crfFor(grid.map((each) => ({ crf: each, vmaf: meanOf(codec, each) })), target)
      ;(table[codec] ??= []).push(crf)
      return `${String(crf).padStart(12)} ${vmaf.toFixed(1).padStart(5)}`
    })
    console.log(`${String(at + 1).padStart(5)}  ${String(target).padStart(6)}  ${cells.join("")}`)
  })
  console.log("\nEach codec's qvbr.crf in CODECS:")
  console.log(Object.entries(table).map(([codec, crfs]) => `  ${codec}: crf: [${crfs.join(", ")}]`).join("\n"))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
