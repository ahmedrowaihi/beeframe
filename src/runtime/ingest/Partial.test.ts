import { concat } from "beeframe/base/Bytes"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { memoryStore } from "beeframe/store/Store"
import { rebaseSegmentDecodeTime } from "mediabunny"
import { type Ingest, INGEST_DEFAULTS, ingestOf, type PushFailure } from "./Ingest.ts"
import { rejectionOf } from "beeframe/gen/Testing"
import { driftOf, durationsOf, edgeIndexOf, emptyTrack, partsOf, partTargetOf, trackIn } from "./Window.ts"

/** Every ingest fixture here is two seconds, so a window of N segments is 2N seconds. */
const SEGMENT_SECONDS = 2

const bytesOf = (file: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", file)))

const TICKS = 12_800
const INIT = bytesOf("v0-init.cmfv")
const ONE = bytesOf("v0-1.cmfv")
const TWO = bytesOf("v0-2.cmfv")

/** A 2 s segment written in 0.5 s parts: chunk 0 opens on a key frame, chunk 1 mid-GOP. */
const PARTS_TICKS = 57_600
const PARTS_INIT = bytesOf("v0-parts-init.cmfv")
const PARTS = bytesOf("v0-parts.cmfv")
const PARTS_NEXT = rebaseSegmentDecodeTime(PARTS, 2 * PARTS_TICKS)

/** A publisher pushing a 4 s segment in two 2 s chunks: the object grows, its name does not. */
const GROWING = [ONE, concat(ONE, TWO)]
const NEXT = rebaseSegmentDecodeTime(ONE, 4 * TICKS)

const windowed = (windowSegments: number) =>
  ingestOf({ ...INGEST_DEFAULTS, windowSeconds: windowSegments * SEGMENT_SECONDS, store: memoryStore() })

const videoIn = async (ingest: Ingest, track = "v0") => trackIn(await ingest.windowOf("ch1"), track)!

describe("a publisher's own timeline", () => {
  const trackOf = (segments: ReadonlyArray<{ readonly decodeTime: number; readonly measured: number | null }>) => ({
    ...emptyTrack("v0", "video", ""),
    timescale: TICKS,
    segments: segments.map(({ decodeTime, measured }, at) => ({
      key: `${at}.cmfv`,
      decodeTime,
      presents: 0,
      measured,
      size: 1,
      chunks: [{ offset: 0, size: 1, decodeTime, independent: true }],
      quality: null, pushedAt: at,
      discontinuity: false, gap: false,
      timescale: TICKS,
      events: [], last: false, period: 0, shift: 0
    }))
  })

  const spannedBy = (measured: number | null) => trackOf([{ decodeTime: 0, measured }, { decodeTime: 4 * TICKS, measured: 4 * TICKS }])

  it("says nothing of a segment whose samples fill the span to the one after it", () => {
    assert.isUndefined(driftOf(spannedBy(4 * TICKS), 0))
  })

  it("reports a segment whose samples leave a gap on the timeline", () => {
    assert.deepStrictEqual(driftOf(spannedBy(3 * TICKS), 0), { key: "0.cmfv", measured: 3 * TICKS, spanned: 4 * TICKS })
  })

  it("reports a segment whose samples overlap the one after it", () => {
    assert.deepStrictEqual(driftOf(spannedBy(5 * TICKS), 0), { key: "0.cmfv", measured: 5 * TICKS, spanned: 4 * TICKS })
  })

  it("judges no segment it cannot measure: the newest, and one that states no duration", () => {
    assert.isUndefined(driftOf(trackOf([{ decodeTime: 0, measured: 4 * TICKS }]), 0), "the newest has nothing after it to be spanned by")
    assert.isUndefined(driftOf(spannedBy(null), 0), "a segment holding a chunk that states nothing is not evidence of a gap")
  })

  it("finds no drift where the next segment starts exactly where the samples end", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v1/init.cmfv", PARTS_INIT, null)
    await ingest.put("ch1/v1/1.cmfv", PARTS, null)
    const written = await videoIn(ingest, "v1")
    const ticks = written.segments[0]!.measured!
    await ingest.put("ch1/v1/2.cmfv", rebaseSegmentDecodeTime(PARTS, ticks), null)
    assert.isUndefined(driftOf(await videoIn(ingest, "v1"), 0), "the samples fill exactly the span to the segment after them")
  })

  it("reports a publisher that spaces its segments further apart than its samples reach", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v1/init.cmfv", PARTS_INIT, null)
    await ingest.put("ch1/v1/1.cmfv", PARTS, null)
    await ingest.put("ch1/v1/2.cmfv", PARTS_NEXT, null)
    const drift = driftOf(await videoIn(ingest, "v1"), 0)
    assert.isDefined(drift, "2 * PARTS_TICKS apart is further than this media's samples reach")
    assert.strictEqual(drift!.spanned, 2 * PARTS_TICKS)
    assert.isBelow(drift!.measured, drift!.spanned, "the gap is silence the publisher never filled")
  })

  it("reports a segment left half-written when the publisher moved on, and says nothing once it is completed", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", INIT, null)
    await ingest.put("ch1/v0/1.cmfv", GROWING[0]!, null)
    await ingest.put("ch1/v0/2.cmfv", NEXT, null)
    assert.deepStrictEqual(
      driftOf(await videoIn(ingest), 0),
      { key: "ch1/v0/1.cmfv", measured: 2 * TICKS, spanned: 4 * TICKS },
      "the samples stop halfway through the span the publisher's own timeline gave them"
    )

    await ingest.put("ch1/v0/1.cmfv", GROWING[1]!, null)
    assert.isUndefined(driftOf(await videoIn(ingest), 0), "the push that finished it filled the span, so there is nothing to report")
  })
})

describe("a segment pushed in pieces", () => {
  it("is one chunk until it grows, and then holds a part per chunk", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", INIT, null)
    await ingest.put("ch1/v0/1.cmfv", GROWING[0]!, null)
    const whole = await videoIn(ingest)
    assert.isNull(edgeIndexOf(whole), "a publisher pushing whole segments has no parts and no edge")

    await ingest.put("ch1/v0/1.cmfv", GROWING[1]!, null)
    const grown = await videoIn(ingest)
    assert.strictEqual(edgeIndexOf(grown), 0, "the segment being written is the newest one")
    assert.strictEqual(grown.segments[0]!.chunks.length, 2)
    assert.deepStrictEqual(grown.segments[0]!.chunks.map((chunk) => chunk.offset), [0, ONE.length])
  })

  /**
   * The edge follows the parts still retained, so a publisher back on whole segments is not held a segment
   * behind once the chunked segment is past `PART-HOLD-BACK`.
   */
  it("stops withholding the newest segment once the chunked ones have aged out of part retention", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", INIT, null)
    await ingest.put("ch1/v0/1.cmfv", GROWING[0]!, null)
    await ingest.put("ch1/v0/1.cmfv", GROWING[1]!, null)
    assert.strictEqual(edgeIndexOf(await videoIn(ingest)), 0, "the segment in pieces is the edge while it is the newest")

    for (let n = 2; n <= 8; n++) {
      await ingest.put(`ch1/v0/${n}.cmfv`, rebaseSegmentDecodeTime(ONE, (n - 1) * 2 * TICKS), null)
    }
    const whole = await videoIn(ingest)
    assert.isNull(edgeIndexOf(whole), "a publisher back on whole segments withholds none of them")
    assert.strictEqual(whole.segments.at(-1)!.key, "ch1/v0/8.cmfv")
  })

  it("lists only the chunks whose length is known, and leaves the newest to a preload hint", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", INIT, null)
    await ingest.put("ch1/v0/1.cmfv", GROWING[1]!, null)
    const writing = await videoIn(ingest)
    assert.deepStrictEqual(partsOf(writing, 0).map((part) => part.duration), [2], "the last chunk has nothing after it to measure against")
    assert.deepStrictEqual(partsOf(writing, 0).map((part) => [part.offset, part.size]), [[0, ONE.length]])
    assert.isTrue(partsOf(writing, 0)[0]!.independent, "a segment opens on a key frame")

    await ingest.put("ch1/v0/2.cmfv", NEXT, null)
    const complete = await videoIn(ingest)
    assert.deepStrictEqual(partsOf(complete, 0).map((part) => part.duration), [2, 2], "the segment that follows measures the last chunk")
    assert.strictEqual(edgeIndexOf(complete), 1, "the edge moved on to the segment now being written")
  })

  it("states a part target no part exceeds, and each part is at least 85% of it", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", INIT, null)
    await ingest.put("ch1/v0/1.cmfv", GROWING[1]!, null)
    await ingest.put("ch1/v0/2.cmfv", NEXT, null)
    const track = await videoIn(ingest)
    const target = partTargetOf(track)
    const parts = track.segments.flatMap((_, index) => partsOf(track, index))
    assert.isAbove(parts.length, 0)
    for (const part of parts) {
      assert.isAtMost(part.duration, target, "RFC 8216bis 4.4.3.7: no part is longer than PART-TARGET")
    }
    for (const part of parts.slice(0, -1)) {
      if (part.independent) continue
      assert.isAtLeast(
        part.duration,
        0.85 * target,
        "RFC 8216bis 4.4.4.9: a part that is neither independent nor a segment's last is at least 85% of the target"
      )
    }
  })

  it("calls a part independent exactly when its chunk opens on a key frame, whichever chunk of the segment it is", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", INIT, null)
    await ingest.put("ch1/v0/1.cmfv", GROWING[1]!, null)
    await ingest.put("ch1/v0/2.cmfv", NEXT, null)
    assert.deepStrictEqual(
      partsOf(await videoIn(ingest), 0).map((part) => part.independent),
      [true, true],
      "a publisher pushing whole GOPs pushes chunks a player may all start on"
    )

    await ingest.put("ch1/v1/init.cmfv", PARTS_INIT, null)
    await ingest.put("ch1/v1/1.cmfv", PARTS, null)
    await ingest.put("ch1/v1/2.cmfv", PARTS_NEXT, null)
    assert.deepStrictEqual(
      partsOf(await videoIn(ingest, "v1"), 0).map((part) => part.independent),
      [true, false],
      "a 0.5 s part of a 2 s GOP opens mid-GOP, and a player may not start there"
    )
  })

  it("measures parts that add up to exactly the segment they belong to", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v1/init.cmfv", PARTS_INIT, null)
    await ingest.put("ch1/v1/1.cmfv", PARTS, null)
    await ingest.put("ch1/v1/2.cmfv", PARTS_NEXT, null)
    const track = await videoIn(ingest, "v1")
    const parts = partsOf(track, 0)
    assert.strictEqual(parts.length, 2)
    assert.closeTo(parts.reduce((total, part) => total + part.duration, 0), durationsOf(track)[0]!, 1e-9)
  })

  it("refuses bytes that do not continue what a player was already told to fetch, and keeps what it held", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", INIT, null)
    await ingest.put("ch1/v0/1.cmfv", GROWING[1]!, null)
    const failure = await rejectionOf<PushFailure>(ingest.put("ch1/v0/1.cmfv", concat(TWO, ONE), null))
    assert.strictEqual(failure._tag, "PartialSegmentRewritten")
    assert.deepStrictEqual(await ingest.bytesOf("ch1/v0/1.cmfv"), GROWING[1]!, "the refused push left the object alone")

    const shrunk = await rejectionOf<PushFailure>(ingest.put("ch1/v0/1.cmfv", ONE, null))
    assert.strictEqual(shrunk._tag, "PartialSegmentRewritten", "an object may not shrink under the parts it published")
    await ingest.put("ch1/v0/1.cmfv", GROWING[1]!, null)
    assert.strictEqual((await videoIn(ingest)).segments[0]!.chunks.length, 2, "an identical retry is an append of nothing")
  })
})
