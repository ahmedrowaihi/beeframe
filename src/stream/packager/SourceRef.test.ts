import { SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { existsSync } from "node:fs"
import { assert, describe, it } from "vitest"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { ALL_FORMATS, FilePathSource, Input, Logging, type Source } from "mediabunny"
import { fileFetch } from "./fixtures/Served.ts"
import { ran } from "beeframe/gen/Testing"
import { SOURCE_CACHE_BYTES, STREAMS_CAPACITY, type StreamRule, type Streams, streamsOf, streamsOver } from "./Stream.ts"
import { PLAYLIST_BYTES } from "./Upstream.ts"

const heldOf = (streams: Streams, name: string) =>
  ran((function*() {
    const stream = yield* streams.streamOf({ name, variant: "", request: new Request(`http://origin.test/${name}/master.m3u8`) })
    return yield* streams.sourcesOf(name, "", stream)
  })())

/** The memo request handling holds behind a rule, closed when the test is done with it as the origin's `close` does. */
const withMemo = async <A>(rule: StreamRule, capacity: number, body: (streams: Streams) => Promise<A>) => {
  const streams = streamsOver(rule, fileFetch, capacity, SOURCE_CACHE_BYTES, PLAYLIST_BYTES, SYSTEM_CLOCK)
  try {
    return await body(streams)
  } finally {
    streams.close()
  }
}

/** The repository root found by its marker, not by a count of `..` that a move would silently re-point. */
const rootOf = (at: string): string => (existsSync(join(at, "pnpm-workspace.yaml")) ? at : rootOf(dirname(at)))
const asset = join(rootOf(import.meta.dirname), "assets/long.mp4")
const ASSET = pathToFileURL(asset).href

/**
 * Drops a ref to a source someone else holds, without freeing it. The source must be constructed by the caller:
 * built in here it would be collected alongside the ref, the registry would never run, and a quiet result would
 * say only that the probe was shaped wrong. The leak is a ref that dies while its source lives on.
 */
const orphanARefTo = (source: Source) => {
  source.ref()
}

/** A `FinalizationRegistry` callback runs on a later task after `gc()`, and nothing announces it, so each round yields to the loop. */
const collected = async () => {
  for (let round = 0; round < 5; round++) {
    globalThis.gc?.()
    await new Promise((resume) => setTimeout(resume, 5))
  }
}

/** What the dependency warned about while `run` ran, by the emit rather than its wording: a reword must not disarm this. */
const warnedDuring = async (run: () => Promise<void>) => {
  let warnings = 0
  const stop = Logging.on("warn", () => {
    warnings += 1
  })
  try {
    await run()
    await collected()
  } finally {
    stop()
  }
  return warnings
}

describe("a source's refs", () => {
  it("is exposed to collection, so a run that warns about nothing means something", () => {
    assert.isFunction(globalThis.gc, "the suite runs without --expose-gc: no leak could ever be observed, green or not")
  })

  /**
   * `Logging.on` subscribes process-wide, so a concurrent neighbour would count this one's warnings as its own.
   * The source is held across the collection, so the ref dies while the source lives, and the source then disposes itself.
   */
  it("warns when a ref is dropped unfreed, which is what makes the quiet runs below evidence", { concurrent: false }, async () => {
    const warnings = await warnedDuring(async () => {
      const source = new FilePathSource(asset)
      orphanARefTo(source)
      await collected()
      assert.isDefined(source, "the source must outlive the orphaned ref for the registry to have anything to report")
    })
    assert.isAbove(warnings, 0, "the detector never fired, so it cannot testify that the cases below are clean")
  })

  it("says nothing when a ref is freed", { concurrent: false }, async () => {
    const warnings = await warnedDuring(async () => {
      const source = new FilePathSource(asset)
      source.ref().free()
    })
    assert.strictEqual(warnings, 0, "freeing a ref still warned, so the previous test proves nothing about leaks")
  })

  it("holds one ref per source for as long as the catalogue lives, and frees it when the layer closes", () =>
    withMemo(streamsOf({ t1: { source: { files: [ASSET] } } }), STREAMS_CAPACITY, async (streams) => {
      using held = await heldOf(streams, "t1")
      const source = held.found.files[0]!.source
      await collected()
      const input = new Input({ source, formats: ALL_FORMATS })
      try {
        const track = await input.getPrimaryVideoTrack()
        assert.isNotNull(track, "the source disposed under the catalogue that owns it: its ref was not held")
      } finally {
        input.dispose()
      }
    }))

  it("keeps a source readable for the scope that requested it after the memo evicts it", () =>
    withMemo(streamsOf(Object.fromEntries(["t1", "t2"].map((name) => [name, { source: { files: [ASSET] } }]))), 1, async (streams) => {
      using held = await heldOf(streams, "t1")
      using _evicting = await heldOf(streams, "t2")
      await collected()
      const size = await held.found.files[0]!.source.getSize()
      assert.isAbove(size, 0)
    }))

  it("keeps a source readable after a per-request Input over it has taken and freed its ref", () =>
    withMemo(streamsOf({ t1: { source: { files: [ASSET] } } }), STREAMS_CAPACITY, async (streams) => {
      using held = await heldOf(streams, "t1")
      const source = held.found.files[0]!.source
      new Input({ source, formats: ALL_FORMATS }).dispose()
      await collected()
      assert.isAbove(await source.getSize(), 0)
      assert.isNotNull(await source.readRange(0, 8))
    }))

  /**
   * A listed rendition is built once and read by every layer over it, so what a close frees is the
   * handle and not the rendition: a source freed under the next layer's read fails with
   * `InputDisposedError`, which this origin reports as a 502 for media that is there.
   */
  it("reads a listed rendition again under a layer built after the first one closed", async () => {
    const rule = streamsOf({ t1: { source: { files: [ASSET] } } })
    const sized = () =>
      withMemo(rule, STREAMS_CAPACITY, async (streams) => {
        using held = await heldOf(streams, "t1")
        return await held.found.files[0]!.source.getSize()
      })
    const first = await sized()
    const second = await sized()
    assert.strictEqual(second, first, "the second layer read a source the first one had freed")
  })
})
