import { sum } from "beeframe/base/Numbers"
import { type Gen, attempt, fail, forEach, memo, semaphore } from "beeframe/gen/Gen"
import type { MediaOptions } from "../platform/Options.ts"
import type { Bundle } from "beeframe/studio/livesim/Bundle"
import { check } from "../platform/Check.ts"
import { encoderOf, type Encoder, testEncoderOf } from "./Encoder.ts"
import { type EncodeError, Overloaded, type PackageError, UnsupportedStream } from "beeframe/spec/media/Errors"
import { INLINE_MEDIA_WORKER, type MediaWorker, mediaWorkersOf } from "./MediaWorker.ts"
import type { StreamSpec } from "beeframe/spec/media/Spec"
import { isNonEmpty } from "beeframe/base/Arrays"

const checks = new WeakMap<StreamSpec, { readonly reasons: ReturnType<typeof check>; readonly key: string }>()

const checkedOf = (stream: StreamSpec) => {
  let checked = checks.get(stream)
  if (checked === undefined) {
    const { live } = stream
    const parts = live?.lowLatency === true ? { lowLatency: true, partSeconds: live.partSeconds } : { lowLatency: false }
    checked = { reasons: check(stream), key: JSON.stringify(live === null ? stream : { ...stream, live: parts }) }
    checks.set(stream, checked)
  }
  return checked
}

type BuildError = UnsupportedStream | EncodeError | PackageError | Overloaded

/**
 * Bundles kept under `cacheBytes`, least recently used evicted first; one over the whole budget is not kept. Two
 * streams share a bundle unless they differ in what the bundle itself holds, which is parts or not.
 */
export interface Builds {
  build(stream: StreamSpec): Gen<Bundle, BuildError>
}

export const buildsOf = ({ cacheBytes, concurrentBuilds, queuedBuilds }: MediaOptions, encoder: Encoder, worker: MediaWorker): Builds => {
  const admitted = semaphore(concurrentBuilds + queuedBuilds)
  const running = semaphore(concurrentBuilds)

  function* produce(stream: StreamSpec): Gen<Bundle, EncodeError | PackageError | Overloaded> {
    const produced = yield* attempt(admitted.tryWithPermit(running.withPermit((function*() {
      const sources = yield* forEach(stream.renditions, (rendition) => encoder.mezzanine(stream, rendition), { concurrency: Math.max(1, stream.renditions.length) })
      return yield* worker.bundle(stream, sources)
    })())))
    if (produced.ok) return produced.value
    return yield* fail(produced.error._tag === "NoPermit" ? new Overloaded() : produced.error)
  }

  const bundles = memo<Bundle, EncodeError | PackageError | Overloaded>({
    capacity: Infinity,
    weight: { of: (bundle) => sum([...bundle.files.values()].map((file) => file.bytes.byteLength)), limit: cacheBytes }
  })

  return {
    *build(stream) {
      const checked = checkedOf(stream)
      if (isNonEmpty(checked.reasons)) return yield* fail(new UnsupportedStream({ reasons: checked.reasons }))
      const { key } = checked
      return yield* bundles.get(key, () => produce(stream))
    }
  }
}

/** Builds over a pool of `mediaWorkers` threads and the encode cache under `cacheDir`; `close` stops the threads. */
export const mediaBuildsOf = (media: MediaOptions) => {
  const workers = mediaWorkersOf(media)
  return { builds: buildsOf(media, encoderOf(media, workers), workers), close: () => workers.close() }
}

/** `long.mp4` packaged on the calling thread for every rendition: building without encoding. */
export const testBuildsOf = (media: MediaOptions): Builds => buildsOf(media, testEncoderOf(media), INLINE_MEDIA_WORKER)
