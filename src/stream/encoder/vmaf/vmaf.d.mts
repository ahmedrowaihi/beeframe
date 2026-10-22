export interface VmafModule {
  readonly wasmMemory: WebAssembly.Memory
  readonly stringToNewUTF8: (text: string) => number
  readonly _free: (pointer: number) => void
  readonly _scorer_open: (width: number, height: number, model: number, threads: number, subsample: number, features: number) => number
  readonly _scorer_ref: (scorer: number) => number
  readonly _scorer_dist: (scorer: number) => number
  readonly _scorer_push: (scorer: number) => number
  readonly _scorer_flush: (scorer: number) => number
  readonly _scorer_at: (scorer: number, index: number) => number
  readonly _scorer_feature_at: (scorer: number, name: number, index: number) => number
  readonly _scorer_close: (scorer: number) => void
}

export default function init(options: { readonly threads: number }): Promise<VmafModule>
