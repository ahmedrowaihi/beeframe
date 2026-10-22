import { parentPort } from "node:worker_threads"
import init, { type VmafModule } from "./vmaf/vmaf.mjs"

/** @internal */
export type VmafRequest =
  | { readonly type: "open"; readonly width: number; readonly height: number; readonly model: string; readonly threads: number; readonly subsample: number; readonly extractors: number; readonly features: ReadonlyArray<string> }
  | { readonly type: "push"; readonly reference: Uint8Array | undefined; readonly distorted: Uint8Array | undefined }
  | { readonly type: "flush" }
  | { readonly type: "close" }

/** @internal */
export type VmafReply = { readonly scores?: ReadonlyArray<number>; readonly features?: Readonly<Record<string, ReadonlyArray<number>>>; readonly error?: string }

const modules = new Map<number, Promise<VmafModule>>()
let open: { readonly vmaf: VmafModule; readonly scorer: number; readonly subsample: number; readonly features: ReadonlyArray<string>; frames: number } | undefined

const moduleOf = (threads: number) => {
  const loaded = modules.get(threads) ?? init({ threads })
  modules.set(threads, loaded)
  return loaded
}

const handled = async (request: VmafRequest): Promise<VmafReply> => {
  if (request.type === "open") {
    const vmaf = await moduleOf(request.threads)
    const model = vmaf.stringToNewUTF8(request.model)
    const scorer = vmaf._scorer_open(request.width, request.height, model, request.threads, request.subsample, request.extractors)
    vmaf._free(model)
    if (scorer === 0) return { error: `libvmaf could not open ${request.model} at ${request.width}x${request.height}` }
    open = { vmaf, scorer, subsample: request.subsample, features: request.features, frames: 0 }
    return {}
  }
  if (open === undefined) return { error: "no scorer open" }
  const { scorer, subsample, vmaf } = open
  if (request.type === "push") {
    const heap = new Uint8Array(vmaf.wasmMemory.buffer)
    if (request.reference !== undefined) heap.set(request.reference, vmaf._scorer_ref(scorer))
    if (request.distorted !== undefined) heap.set(request.distorted, vmaf._scorer_dist(scorer))
    if (vmaf._scorer_push(scorer) !== 0) return { error: `libvmaf refused frame ${open.frames}` }
    open.frames++
    return {}
  }
  if (request.type === "flush") {
    if (open.frames === 0) return { error: "no frames to score" }
    if (vmaf._scorer_flush(scorer) !== 0) return { error: "libvmaf could not finish scoring" }
    const scores = Array.from({ length: Math.ceil(open.frames / subsample) }, (_, at) => vmaf._scorer_at(scorer, at * subsample))
    if (scores.some((score) => score < 0)) return { error: "libvmaf scored no frame" }
    const features = Object.fromEntries(open.features.map((feature) => {
      const name = vmaf.stringToNewUTF8(feature)
      const values = scores.map((_, at) => vmaf._scorer_feature_at(scorer, name, at * subsample))
      vmaf._free(name)
      return [feature, values]
    }))
    if (Object.values(features).flat().some((score) => score < 0)) return { error: `libvmaf measured no ${open.features.join(", ")}` }
    return { scores, features }
  }
  vmaf._scorer_close(scorer)
  open = undefined
  return {}
}

parentPort?.on("message", (request: VmafRequest) => {
  handled(request).then((reply) => parentPort!.postMessage(reply), (error: Error) => parentPort!.postMessage({ error: error.message }))
})
