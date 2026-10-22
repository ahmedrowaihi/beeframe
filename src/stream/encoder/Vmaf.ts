import { sum } from "beeframe/base/Numbers"
import { availableParallelism } from "node:os"
import { extname } from "node:path"
import { Worker } from "node:worker_threads"
import { ALL_FORMATS, FilePathSource, Input, type Source, VideoSampleSink } from "mediabunny"
import { FilterAPI, type Frame } from "node-av"
import type { VmafScorer } from "./PerTitle.ts"
import { avFrameOf, packedPlane } from "./Conversions.ts"
import type { VmafReply, VmafRequest } from "./VmafWorker.ts"

/**
 * libvmaf's built-in models: `vmaf_v0.6.1` for a 1080p screen, `vmaf_4k_v0.6.1` for a 2160p one, and each one's `neg`
 * (no enhancement gain), which does not credit sharpening or contrast enhancement as detail.
 */
export type VmafModel = "vmaf_v0.6.1" | "vmaf_4k_v0.6.1" | "vmaf_v0.6.1neg" | "vmaf_4k_v0.6.1neg"

/** The threads a scoring uses by default: the machine's, past 16 of which libvmaf gains nothing. */
export const VMAF_THREADS = Math.min(availableParallelism(), 16)

export interface VmafOptions {
  readonly reference: Source
  readonly distorted: Source
  /** Both pictures are scaled bicubically to this size, 4:2:0 8-bit, before scoring. */
  readonly width: number
  readonly height: number
  readonly model: VmafModel
  readonly threads: number
  /**
   * Score every this-many-th frame pair, from the first, as libvmaf's `--subsample`: every frame is decoded, and the
   * reference frame either side of a scored one scaled for its motion, but no other frame is scaled or scored. 1 scores
   * every frame.
   */
  readonly subsample: number
  readonly signal: AbortSignal
}

/** The `subsample` probes are scored at: on probe clips 0.3 VMAF from every frame on average, 0.8 at worst, for 2.5× less CPU. */
export const VMAF_PROBE_SUBSAMPLE = 5

let worker: Worker | undefined
let turn: Promise<unknown> = Promise.resolve()

/**
 * libvmaf's push and flush hold the thread they run on until its own threads are done, seconds at a time, so they run
 * on a worker of their own, never on the host's event loop.
 */
const asked = (request: VmafRequest, transfer: ReadonlyArray<ArrayBuffer> = []) =>
  new Promise<VmafReply>((resolve, reject) => {
    worker ??= new Worker(new URL(`./VmafWorker${extname(import.meta.url)}`, import.meta.url))
    const scorer = worker
    const failed = (error: Error) => {
      worker = undefined
      reject(error)
    }
    scorer.ref()
    scorer.once("error", failed)
    scorer.once("message", (reply: VmafReply) => {
      scorer.off("error", failed)
      scorer.unref()
      if (reply.error === undefined) resolve(reply)
      else reject(new Error(reply.error))
    })
    scorer.postMessage(request, [...transfer])
  })

/** One scoring at a time: a second context's threads would wait on workers the blocked scoring thread never hands out. */
const inTurn = <A>(score: () => Promise<A>) => {
  const scored = turn.then(score)
  turn = scored.catch(() => undefined)
  return scored
}

async function* picturesOf(source: Source, width: number, height: number, wanted: (index: number) => boolean) {
  using input = new Input({ source, formats: ALL_FORMATS })
  const track = await input.getPrimaryVideoTrack()
  if (track === null) throw new Error("no video track to score")
  using filter = FilterAPI.create(`scale=${width}:${height}:flags=bicubic,format=yuv420p`, {})
  let index = 0
  for await (const sample of new VideoSampleSink(track).samples()) {
    using held = sample
    if (!wanted(index++)) {
      yield undefined
      continue
    }
    using frame = await avFrameOf(held)
    yield* await filter.processAll(frame)
  }
  yield* await filter.processAll(null)
}

const PLANES = [0, 1, 1] as const

const planesOf = (frame: Frame) => {
  const planes = PLANES.map((shift, plane) => packedPlane(frame, plane, (frame.width + shift) >> shift, (frame.height + shift) >> shift))
  const packed = new Uint8Array(sum(planes.map(({ length }) => length)))
  let to = 0
  for (const plane of planes) {
    packed.set(plane, to)
    to += plane.length
  }
  return packed
}

/**
 * Whether libvmaf, scoring every `subsample`-th frame, reads reference frame `index`: its motion feature compares a
 * scored frame with the one after it and the one before the next scored frame, so at 3 or fewer it reads them all.
 */
const readsReference = (index: number, subsample: number) => subsample <= 3 || [0, 1, subsample - 1].includes(index % subsample)

/**
 * VMAF of each scored frame of `distorted` (every `subsample`-th) against the same frame of `reference`, in order, over
 * as many frames as the shorter has: libvmaf compiled to WebAssembly on a worker thread, both decoded by mediabunny and scaled by node-av, in this process.
 */
export const vmafFramesOf = async (options: VmafOptions): Promise<ReadonlyArray<number>> => (await qualityFramesOf({ ...options, metrics: [] })).map(({ vmaf }) => vmaf)

/** A quality metric libvmaf measures beside VMAF, as MediaConvert's: PSNR of the luma in dB, SSIM, and MS-SSIM. */
export type QualityMetric = "psnr" | "ssim" | "ms-ssim"

/** libvmaf's feature extractor of each metric, by its bit in the shim's `features`, and the feature it reports it as. */
const METRICS = { psnr: [1, "psnr_y"], ssim: [2, "float_ssim"], "ms-ssim": [4, "float_ms_ssim"] } as const satisfies Record<QualityMetric, readonly [number, string]>

/** One scored frame: its VMAF and each metric asked for. */
export type QualityFrame = { readonly vmaf: number } & Partial<Record<QualityMetric, number>>

/** Each scored frame's VMAF and `metrics`, as `vmafFramesOf` scores it, the metrics measured in the same pass by libvmaf's own extractors. */
export const qualityFramesOf = (options: VmafOptions & { readonly metrics: ReadonlyArray<QualityMetric> }): Promise<ReadonlyArray<QualityFrame>> =>
  inTurn(async () => {
    options.signal.throwIfAborted()
    const { metrics, subsample } = options
    const extractors = sum(metrics.map((metric) => METRICS[metric][0]))
    await asked({ type: "open", width: options.width, height: options.height, model: options.model, threads: options.threads, subsample, extractors, features: metrics.map((metric) => METRICS[metric][1]) })
    await using _opened = { [Symbol.asyncDispose]: async () => void (await asked({ type: "close" })) }
    const scored = (index: number) => index % subsample === 0
    const references = picturesOf(options.reference, options.width, options.height, (index) => readsReference(index, subsample))
    const distorted = picturesOf(options.distorted, options.width, options.height, scored)
    try {
      for (;;) {
        options.signal.throwIfAborted()
        const [reference, picture] = await Promise.all([references.next(), distorted.next()])
        if (reference.done === true || picture.done === true) break
        using r = reference.value
        using d = picture.value
        const planes = [r, d].map((frame) => (frame === undefined ? undefined : planesOf(frame)))
        await asked({ type: "push", reference: planes[0], distorted: planes[1] }, planes.filter((plane) => plane !== undefined).map((plane) => plane.buffer))
      }
      const { features, scores } = await asked({ type: "flush" })
      return scores!.map((vmaf, at) => ({ vmaf, ...Object.fromEntries(metrics.map((metric) => [metric, features![METRICS[metric][1]]![at]!])) }))
    } finally {
      await Promise.all([references.return(undefined), distorted.return(undefined)])
    }
  })

/**
 * A `VmafScorer` for `ladderOf`: each distorted file's mean VMAF against the reference, scored in this process.
 *
 * @example
 * const vmafOf = scorerOf({ model: "vmaf_v0.6.1", threads: VMAF_THREADS, subsample: VMAF_PROBE_SUBSAMPLE })
 */
export const scorerOf = ({ model, subsample, threads }: Pick<VmafOptions, "model" | "subsample" | "threads">): VmafScorer => async ({ distorted, height, reference, signal, width }) => {
  const scores: Array<number> = []
  for (const file of distorted) {
    const frames = await vmafFramesOf({ reference: new FilePathSource(reference), distorted: new FilePathSource(file), width, height, model, threads, subsample, signal })
    scores.push(sum(frames) / frames.length)
  }
  return scores
}
