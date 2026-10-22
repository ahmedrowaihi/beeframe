import { transcode as transcodeTo } from "beeframe/encoder/Encoder"
import { extname } from "node:path"
import { Worker } from "node:worker_threads"
import { type Gen, fail, semaphore, signal, tryWait, wait } from "beeframe/gen/Gen"
import { type Source, writeSource as writeSourceTo } from "beeframe/encoder/Sources"
import type { MediaOptions } from "../platform/Options.ts"
import type { Bundle } from "beeframe/studio/livesim/Bundle"
import { EncodeError, PackageError } from "beeframe/spec/media/Errors"
import { bundleOf } from "beeframe/studio/livesim/Package"
import { protectionOf } from "beeframe/studio/livesim/Encrypt"
import type { Codec, DynamicRange, FrameRate, Rendition, SegmentSeconds, StreamSpec } from "beeframe/spec/media/Spec"
import type { Infer } from "beeframe/schema/Schema"

/** One rendition's encode from a named source video. */
export interface Mezzanine {
  readonly codec: Infer<typeof Codec>
  readonly frameRate: Infer<typeof FrameRate>
  readonly dynamicRange: Infer<typeof DynamicRange>
  readonly rendition: Infer<typeof Rendition>
  readonly keyFrameInterval: Infer<typeof SegmentSeconds>
  readonly source: string
}

const CODEC = { avc1: "avc", hvc1: "hevc", av01: "av1" } as const

const encodedOf = ({ codec, frameRate, keyFrameInterval, rendition }: Mezzanine) => {
  const [numerator, denominator = "1"] = frameRate.split(":")
  return { codec: CODEC[codec], height: parseInt(rendition), frameRate: frameRate === "vfr" ? undefined : Number(numerator) / Number(denominator), keyFrameInterval }
}

/** A transfer list may name each buffer once, and only a whole one detaches cleanly. */
const owned = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength ? new Uint8Array(bytes.buffer) : bytes.slice()

/** @internal What the main thread asks of a worker; a `cancel` aborts the request of its `id`. */
export type MediaRequest =
  | { readonly id: number; readonly kind: "transcode"; readonly mezzanine: Mezzanine; readonly from: string; readonly to: string }
  | { readonly id: number; readonly kind: "generate"; readonly source: Source; readonly to: string }
  | { readonly id: number; readonly kind: "package"; readonly stream: StreamSpec; readonly sources: ReadonlyArray<string> }
  | { readonly id: number; readonly kind: "cancel" }

/** @internal */
export type MediaReply = { readonly id: number; readonly ok: true; readonly value: unknown } | { readonly id: number; readonly ok: false; readonly reason: string }

const encoding = (cause: unknown) => new EncodeError({ reason: String(cause) })
const packaging = (cause: unknown) => new PackageError({ reason: String(cause) })

/** Packaging on this thread, as a worker does it; the protection is rebuilt on the main thread, since it is not data. */
const bundled = async (stream: StreamSpec, sources: ReadonlyArray<string>, signal: AbortSignal) => {
  const { protection: _, ...bundle } = await bundleOf(stream, sources, signal)
  return bundle
}

const withProtection = (stream: StreamSpec, bundle: Omit<Bundle, "protection">): Bundle =>
  ({ ...bundle, protection: stream.drm === null ? undefined : protectionOf(stream.drm, bundle.index) })

const NOTHING = { value: undefined, transfer: [] }

const transcode = (mezzanine: Mezzanine, from: string, to: string, signal: AbortSignal) => transcodeTo(encodedOf(mezzanine), from, to, signal)

const writeSource = (source: Source, to: string, signal: AbortSignal) =>
  writeSourceTo(source, to, signal).catch((cause: unknown) => Promise.reject(`cannot generate ${source}: ${String(cause)}`))

/** @internal The work a request names, on the thread it runs on, failing with the reason a reply carries. */
export const work = async (request: Exclude<MediaRequest, { kind: "cancel" }>, signal: AbortSignal): Promise<{ readonly value: unknown; readonly transfer: ReadonlyArray<ArrayBuffer> }> => {
  if (request.kind === "transcode") {
    await transcode(request.mezzanine, request.from, request.to, signal)
    return NOTHING
  }
  if (request.kind === "generate") {
    await writeSource(request.source, request.to, signal)
    return NOTHING
  }
  const bundle = await bundled(request.stream, request.sources, signal)
  const files = new Map([...bundle.files].map(([name, file]) => [name, { etag: file.etag, bytes: owned(file.bytes) }]))
  return { value: { ...bundle, files }, transfer: [...files.values()].map(({ bytes }) => bytes.buffer) }
}

/** Encoding, generating source videos and packaging, on worker threads so the main event loop keeps serving. */
export interface MediaWorker {
  transcode(mezzanine: Mezzanine, from: string, to: string): Gen<void, EncodeError>
  generate(source: Source, to: string): Gen<void, EncodeError>
  bundle(stream: StreamSpec, sources: ReadonlyArray<string>): Gen<Bundle, PackageError>
}

/**
 * Runs the same work on the calling thread, for a host that cannot spawn worker threads (not a test double). It
 * blocks that thread, so a process serving requests at the same time wants `mediaWorkersOf`.
 */
export const INLINE_MEDIA_WORKER: MediaWorker = {
  transcode: (mezzanine, from, to) => tryWait((signal) => transcode(mezzanine, from, to, signal), encoding),
  generate: (source, to) => tryWait((signal) => writeSource(source, to, signal), encoding),
  *bundle(stream, sources) {
    return withProtection(stream, yield* tryWait((signal) => bundled(stream, sources, signal), packaging))
  }
}

interface Pooled {
  readonly worker: Worker
  /** What settles each request in flight on this thread, by id. */
  readonly pending: Map<number, (reply: MediaReply) => void>
}

/**
 * `mediaWorkers` threads, each started now loading mediabunny without holding up the caller, each taking up to
 * `requestsPerWorker` requests at once; a request aborted by its run is cancelled on its thread. A thread holds the
 * process open only while it has work; `close` stops them all.
 */
export const mediaWorkersOf = ({ mediaWorkers, requestsPerWorker }: Pick<MediaOptions, "mediaWorkers" | "requestsPerWorker">): MediaWorker & { close(): Promise<void> } => {
  const pool: Array<Pooled> = Array.from({ length: mediaWorkers }, () => {
    const worker = new Worker(new URL(`./MediaWorkerRunner${extname(import.meta.url)}`, import.meta.url))
    const pending = new Map<number, (reply: MediaReply) => void>()
    worker.unref()
    worker.on("message", (reply: MediaReply) => pending.get(reply.id)?.(reply))
    worker.on("error", (cause: Error) => {
      for (const [id, settle] of pending) settle({ id, ok: false, reason: `the media worker failed: ${cause.message}` })
    })
    return { worker, pending }
  })
  const permits = semaphore(mediaWorkers * requestsPerWorker)
  let ids = 0

  const sent = (request: Exclude<MediaRequest, { kind: "cancel" }>, aborted: AbortSignal) => {
    const { pending, worker } = pool.reduce((least, each) => (each.pending.size < least.pending.size ? each : least))
    return new Promise<MediaReply>((resolve) => {
      const done = () => {
        pending.delete(request.id)
        aborted.removeEventListener("abort", cancel)
        if (pending.size === 0) worker.unref()
      }
      const cancel = () => {
        done()
        worker.postMessage({ id: request.id, kind: "cancel" } satisfies MediaRequest)
      }
      if (pending.size === 0) worker.ref()
      pending.set(request.id, (reply) => {
        done()
        resolve(reply)
      })
      aborted.addEventListener("abort", cancel, { once: true })
      worker.postMessage(request)
    })
  }

  function* ask(request: Exclude<MediaRequest, { kind: "cancel" }>): Gen<MediaReply> {
    return yield* permits.withPermit((function*() {
      return yield* wait(sent(request, yield* signal()))
    })())
  }

  return {
    *transcode(mezzanine, from, to) {
      const reply = yield* ask({ id: ids++, kind: "transcode", mezzanine, from, to })
      if (!reply.ok) return yield* fail(new EncodeError({ reason: reply.reason }))
    },
    *generate(source, to) {
      const reply = yield* ask({ id: ids++, kind: "generate", source, to })
      if (!reply.ok) return yield* fail(new EncodeError({ reason: reply.reason }))
    },
    *bundle(stream, sources) {
      const reply = yield* ask({ id: ids++, kind: "package", stream, sources })
      if (!reply.ok) return yield* fail(new PackageError({ reason: reply.reason }))
      // SAFETY: a package request's reply is the bundle `work` packaged, less its protection
      return withProtection(stream, reply.value as Omit<Bundle, "protection">)
    },
    close: async () => void (await Promise.all(pool.map(({ worker }) => worker.terminate())))
  }
}

