import { type Result } from "beeframe/base/Result"
import { assert, describe, it } from "vitest"
import { attempt, type Gen, NEVER, run } from "beeframe/gen/Gen"
import { ran, type TestClock, testClock } from "beeframe/gen/Testing"
import { type GrowingSegment, directedOf, growingBody, heldPart, heldReload, type BlockingReload, type PartWait } from "./Hold.ts"

const POLL = 100

/** Four seconds, so three target durations is twelve. */
const TARGET = 4

/** A reader a test drives by hand: what the next poll finds, and how many polls there were. */
const reading = <W>(next: () => BlockingReload<W>) => {
  let reads = 0
  function* read(): Gen<BlockingReload<W>> {
    reads += 1
    return next()
  }
  return { read, reads: () => reads }
}

const playlist = (
  mediaSequence: number,
  segments: number,
  writing?: { readonly at: number; readonly parts: number }
) => ({
  edge: {
    mediaSequence,
    segments,
    trailingParts: writing?.parts ?? 0,
    partTarget: writing === undefined ? null : 1
  },
  writingAt: writing?.at ?? null,
  target: TARGET
})

/** Time moved on, and every wait it woke given the turn of the event loop it takes to act on it. */
const adjusted = async (clock: TestClock, ms: number) => {
  await ran(clock.adjust(ms))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** A promise that says whether it has settled. */
const watched = <A>(promise: Promise<A>) => {
  let settled = false
  void promise.finally(() => {
    settled = true
  })
  return { promise, settled: () => settled }
}

const held = <W, E>(path: string, read: () => Gen<BlockingReload<W>, E>, clock: TestClock) => ran(attempt(heldReload(directedOf(path), read, POLL, clock)))

/** What a refusal said, or a success as one that refused nothing, so an assertion reads the same either way. */
const refusal = <A, E extends { readonly _tag: string; readonly error: string }>(result: Result<A, E>) =>
  result.ok ? { _tag: "Success", error: "" } : result.error

describe("a held reload", () => {
  it("is not held at all by a request that names no directive, and reads nothing", async () => {
    const reader = reading(() => ({ window: "w", playlist: playlist(1, 5) }))
    assert.isUndefined(await ran(heldReload(directedOf("v0/index.m3u8"), reader.read, POLL, testClock(0))))
    assert.strictEqual(reader.reads(), 0, "a request with no directive must not cost a read")
  })

  it("refuses a query that is not a delivery directive, without reading the window", async () => {
    const reader = reading(() => ({ window: "w", playlist: playlist(1, 5) }))
    for (const query of ["?_HLS_part=0", "?_HLS_msn=x", "?_HLS_msn=1&_HLS_part=y"]) {
      const result = await held(`v0/index.m3u8${query}`, reader.read, testClock(0))
      assert.strictEqual(refusal(result)._tag, "BadQuery", query)
      assert.include(refusal(result).error, "is not a delivery directive", query)
    }
    assert.strictEqual(reader.reads(), 0)
  })

  it("responds from the first poll when the playlist already reaches what was named", async () => {
    const reader = reading(() => ({ window: "first", playlist: playlist(1, 5) }))
    assert.strictEqual(await ran(heldReload(directedOf("v0/index.m3u8?_HLS_msn=3"), reader.read, POLL, testClock(0))), "first")
    assert.strictEqual(reader.reads(), 1, "a reload that is ready reads once and hands that window on")
  })

  it("hands over the window of the poll that became ready, so the response after it reads nothing", async () => {
    const clock = testClock(0)
    let current: BlockingReload<string> = { window: "before", playlist: playlist(1, 2, { at: 2, parts: 0 }) }
    const reader = reading(() => current)
    const holding = run(heldReload(directedOf("v0/index.m3u8?_HLS_msn=2&_HLS_part=0"), reader.read, POLL, clock), NEVER)
    await adjusted(clock, 300)
    assert.isAbove(reader.reads(), 1, "it is polling for the part it was told to wait for")

    current = { window: "after", playlist: playlist(1, 2, { at: 2, parts: 1 }) }
    await adjusted(clock, 100)
    assert.deepStrictEqual(await holding, { ok: true, value: "after" }, "the window it waited on is the one the response is built from")
  })

  it("responds at once when the channel holds no such rendition, since there is nothing to wait for", async () => {
    const reader = reading(() => ({ window: "evicted", playlist: undefined }))
    assert.strictEqual(await ran(heldReload(directedOf("v0/index.m3u8?_HLS_msn=9"), reader.read, POLL, testClock(0))), "evicted")
    assert.strictEqual(reader.reads(), 1)
  })

  it("refuses a directive further ahead than the playlist can reach", async () => {
    const reader = reading(() => ({ window: "w", playlist: playlist(1, 5) }))
    const result = await held("v0/index.m3u8?_HLS_msn=9", reader.read, testClock(0))
    assert.strictEqual(refusal(result)._tag, "BadQuery")
    assert.include(refusal(result).error, "further ahead than this playlist can reach")
  })

  it("RFC 8216bis 6.2.5.2: gives up on a reload that never becomes servable, after three target durations", async () => {
    const clock = testClock(0)
    const reader = reading(() => ({ window: "w", playlist: playlist(1, 2, { at: 2, parts: 0 }) }))
    const holding = watched(held("v0/index.m3u8?_HLS_msn=3", reader.read, clock))
    await adjusted(clock, 11_000)
    assert.isFalse(holding.settled(), "three target durations of four seconds have not passed")

    await adjusted(clock, 2_000)
    const result = await holding.promise
    assert.strictEqual(refusal(result)._tag, "ReloadUnavailable")
    assert.include(refusal(result).error, "did not become available within 3 target durations")
  })

  it("carries the whole query it was given into what it tells the player", async () => {
    const reader = reading(() => ({ window: "w", playlist: playlist(1, 5) }))
    const result = await held("v0/index.m3u8?_HLS_msn=9&_HLS_part=2", reader.read, testClock(0))
    assert.include(refusal(result).error, "_HLS_msn=9&_HLS_part=2")
  })
})

describe("a request for a hinted part", () => {
  const waiting = (next: () => PartWait<string>) =>
    function*(): Gen<PartWait<string>> {
      return next()
    }

  it("is held until the part lands, and answered with it", async () => {
    const clock = testClock(0)
    let current: PartWait<string> = { target: TARGET }
    const holding = watched(ran(attempt(heldPart("ch1/v0 part 2.0", waiting(() => current), POLL, clock))))
    await adjusted(clock, 300)
    assert.isFalse(holding.settled(), "a part that has not landed is waited for")

    current = { landed: "part" }
    await adjusted(clock, 100)
    assert.deepStrictEqual(await holding.promise, { ok: true, value: "part" })
  })

  it("answers undefined once the part stops being hinted without landing", async () => {
    const clock = testClock(0)
    let current: PartWait<string> = { target: TARGET }
    const holding = watched(ran(attempt(heldPart("ch1/v0 part 2.0", waiting(() => current), POLL, clock))))
    await adjusted(clock, 100)
    current = undefined
    await adjusted(clock, 100)
    assert.deepStrictEqual(await holding.promise, { ok: true, value: undefined })
  })

  it("refuses a part that does not land within three target durations", async () => {
    const clock = testClock(0)
    const holding = watched(ran(attempt(heldPart("ch1/v0 part 2.0", waiting(() => ({ target: TARGET })), POLL, clock))))
    await adjusted(clock, 11_000)
    assert.isFalse(holding.settled(), "three target durations of four seconds have not passed")

    await adjusted(clock, 2_000)
    const result = await holding.promise
    assert.strictEqual(refusal(result)._tag, "PartIncomplete")
    assert.include(refusal(result).error, "ch1/v0 part 2.0 did not land within 3 target durations")
  })
})

const growth = (bytes: ReadonlyArray<number>, writing: boolean): GrowingSegment => ({
  bytes: Uint8Array.from(bytes),
  writing,
  target: TARGET
})

/** Every piece a body sends, and how it ended: the error it broke with as a refusal, or a success. */
const drained = (body: ReadableStream<Uint8Array>, pieces: Array<Uint8Array>) =>
  watched((async (): Promise<Result<void, { readonly _tag: string; readonly error: string }>> => {
    try {
      for await (const piece of body) pieces.push(piece)
      return { ok: true, value: undefined }
    } catch (error) {
      if (!(error instanceof Error && "_tag" in error)) throw error
      return { ok: false, error: { _tag: String(error._tag), error: error.message } }
    }
  })())

describe("the body of a segment still being written", () => {
  it("sends what is stored, then each addition as it lands, and ends once it stops growing", async () => {
    const clock = testClock(0)
    let current: GrowingSegment | undefined = growth([1, 2], true)
    const body = growingBody("ch1/v0 segment 1", function*() {
      return current
    }, 0, POLL, clock)
    const pieces: Array<Uint8Array> = []
    const sending = drained(body, pieces)
    await adjusted(clock, 100)
    assert.deepStrictEqual(pieces, [Uint8Array.from([1, 2])], "the bytes that already exist go out at once")

    current = growth([1, 2, 3], true)
    await adjusted(clock, 100)
    assert.deepStrictEqual(pieces[1], Uint8Array.from([3]), "only what landed since is sent again")

    current = growth([1, 2, 3], false)
    await adjusted(clock, 100)
    await sending.promise
    assert.strictEqual(pieces.length, 2, "a segment that is whole and has nothing left to send ends the body")
  })

  it("fails rather than ending cleanly when the segment stops being held", async () => {
    const clock = testClock(0)
    let current: GrowingSegment | undefined = growth([1, 2], true)
    const body = growingBody("ch1/v0 segment 1", function*() {
      return current
    }, 0, POLL, clock)
    const sending = drained(body, [])
    await adjusted(clock, 100)

    current = undefined
    await adjusted(clock, 100)
    const result = await sending.promise
    assert.strictEqual(refusal(result)._tag, "SegmentIncomplete", "status 200 was sent, so a prefix must never be presented as the whole segment")
    assert.include(refusal(result).error, "stopped being held")
  })

  it("fails at three target durations rather than following a segment that never completes", async () => {
    const clock = testClock(0)
    const body = growingBody("ch1/v0 segment 1", function*() {
      return growth([1, 2], true)
    }, 0, POLL, clock)
    const sending = drained(body, [])
    await adjusted(clock, 11_000)
    assert.isFalse(sending.settled(), "three target durations of four seconds have not passed")

    await adjusted(clock, 2_000)
    const result = await sending.promise
    assert.strictEqual(refusal(result)._tag, "SegmentIncomplete")
    assert.include(refusal(result).error, "did not complete within 3 target durations")
  })
})
