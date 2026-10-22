import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { testClock } from "beeframe/gen/Testing"
import { memoryStore } from "beeframe/store/Store"
import { rebaseSegmentDecodeTime } from "mediabunny"
import { INGEST_DEFAULTS } from "./Ingest.ts"
import { WHOLE_WINDOW } from "./Live.ts"
import { receiverOf } from "./Receiver.ts"

const bytesOf = (file: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", file)))
const INIT = bytesOf("v0-init.cmfv")
/** Decoded from zero, so `rebaseSegmentDecodeTime` moving it by an amount places it at that amount. */
const SEGMENT = bytesOf("v0-1.cmfv")
const TICKS = 12_800
/** Every push arrives at this instant: the receiver's clock never moves, so the sender is as fast as a sender can be. */
const ARRIVED_AT = Date.UTC(2026, 0, 1)

/**
 * A sender that pushed segments at 1000 s, 1002 s, … then reconnected as a new session: the init again,
 * then four segments under new names, starting at `restartsAt` seconds on its new timeline.
 */
const reconnected = async (restartsAt: number) => {
  const clock = testClock(ARRIVED_AT)
  const receiver = receiverOf({ ...INGEST_DEFAULTS, clock, store: memoryStore() })
  const put = async (file: string, body: Uint8Array) => (await receiver.fetch(new Request(`http://ingest.example/ch1/v0/${file}`, { method: "PUT", body }))).status
  const statuses = [await put("init.cmfv", INIT)]
  for (let at = 0; at < 6; at++) statuses.push(await put(`1-${at}.cmfv`, rebaseSegmentDecodeTime(SEGMENT, (1000 + 2 * at) * TICKS)))
  statuses.push(await put("init.cmfv", INIT))
  for (let at = 0; at < 4; at++) statuses.push(await put(`2-${at}.cmfv`, rebaseSegmentDecodeTime(SEGMENT, (restartsAt + 2 * at) * TICKS)))
  const channel = (await receiver.liveSourceOf("ch1").window()).listed(WHOLE_WINDOW)!
  const segments = channel.index.renditions[0]!.segments
  return {
    statuses,
    segments,
    /** Seconds between the receiver's clock and the wall-clock time the window places the newest segment's end at. */
    newestOff: Math.abs(channel.edge.availabilityStartTime / 1000 + segments.at(-1)!.start + segments.at(-1)!.duration - clock.now() / 1000)
  }
}

/**
 * What the receiver makes of a sender that reconnects with a timeline of its own, which `beeframe/encoder/Live`
 * produces whenever it is called again on a channel: the new timeline follows the old one behind a discontinuity,
 * placed on the wall clock it arrived on or where the old one ends, whichever is later. Every push arrives at one
 * instant, so the old session ends 12 s past the clock and the newest segment is dated 20 s ahead.
 */
describe("a sender reconnecting with a new timeline", () => {
  it("is taken under new names, and refused under the names it used before", async () => {
    assert.deepStrictEqual((await reconnected(0)).statuses, Array(12).fill(204))
    const receiver = receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })
    const put = async (body: Uint8Array) => (await receiver.fetch(new Request("http://ingest.example/ch1/v0/0.cmfv", { method: "PUT", body }))).status
    await receiver.fetch(new Request("http://ingest.example/ch1/v0/init.cmfv", { method: "PUT", body: INIT }))
    assert.strictEqual(await put(rebaseSegmentDecodeTime(SEGMENT, 1000 * TICKS)), 204)
    assert.strictEqual(await put(rebaseSegmentDecodeTime(SEGMENT, 0)), 400, "PartialSegmentRewritten")
  })

  it("breaks the timeline where it restarts from zero", async () => {
    const { segments } = await reconnected(0)
    assert.deepStrictEqual(segments.map(({ discontinuity }) => discontinuity), [...Array(6).fill(false), true, false, false, false], "the first segment of the new session opens a discontinuity, after all six of the old one")
  })

  it("places a timeline restarted from zero at the wall clock it arrived on", async () => {
    assert.strictEqual((await reconnected(0)).newestOff, 20, "the newest segment is dated where the new timeline arrived, not 1000 s in the past")
  })

  it("places a timeline that jumped forward at the wall clock it arrived on", async () => {
    assert.strictEqual((await reconnected(1012 + 500)).newestOff, 20, "the newest segment is dated where the new timeline arrived, not 500 s ahead")
  })

  it("keeps the sessions apart when the new timeline lands inside the window", async () => {
    const starts = (await reconnected(1004)).segments.map(({ start }) => start)
    assert.deepStrictEqual(starts, [...new Set(starts)].sort((a, b) => a - b), "the two sessions' segments never interleave")
  })
})
