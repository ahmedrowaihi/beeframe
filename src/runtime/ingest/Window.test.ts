import { decode } from "beeframe/schema/Schema"
import { assert, describe, it } from "vitest"
import { appended, ChannelWindow, JUMP_SECONDS, placementOf, folded, durationsOf, emptyTrack, emptyWindow, GAP_RATIO, type IngestTrack, partTargetOf, playableIn, removed, targetOf, TRACK_BEHIND_BY, trackIn, type WindowChange, type WindowRecord } from "./Window.ts"

const holding = (...tracks: ReadonlyArray<IngestTrack>): ChannelWindow => ({ ...emptyWindow("ch1"), tracks })

/** Each fixture segment is two seconds and 50 kB, so a window of N segments is 2N seconds. */
const SEGMENT_SECONDS = 2
const BYTES = 1_073_741_824

const TIMESCALE = 90_000

const video = (): IngestTrack => ({ ...emptyTrack("v0", "video", ""), initKey: "ch1/v0/init.cmfv", timescale: TIMESCALE, codecs: "avc1.64000b" })

const pushed = (track: IngestTrack, decodeTimes: ReadonlyArray<number>, depth: number, bytes = BYTES) => {
  const dropped: Array<string> = []
  let held = track
  for (const [index, decodeTime] of decodeTimes.entries()) {
    const next = appended(
      held,
      { key: `ch1/v0/${index}.cmfv`, decodeTime, presents: 0, measured: null, events: [], last: false, period: 0, shift: 0, size: 50_000, chunks: [{ offset: 0, size: 50_000, decodeTime, independent: true }], quality: null, pushedAt: index + 1 },
      { seconds: depth * SEGMENT_SECONDS, bytes, gapRatio: GAP_RATIO }
    )
    held = next.track
    dropped.push(...next.dropped)
  }
  return { track: held, dropped }
}

describe("the sliding window", () => {
  it("evicts the oldest past the depth, and the count of what left is the media sequence of what is left", () => {
    const { dropped, track } = pushed(video(), [0, 180_000, 360_000, 540_000, 720_000], 3)
    assert.strictEqual(track.segments.length, 3)
    assert.strictEqual(track.evicted, 2)
    assert.deepStrictEqual(dropped, ["ch1/v0/0.cmfv", "ch1/v0/1.cmfv"])
    assert.strictEqual(track.segments[0]!.key, "ch1/v0/2.cmfv")
  })

  it("holds the whole window while it is still filling", () => {
    const { dropped, track } = pushed(video(), [0, 180_000], 3)
    assert.strictEqual(track.evicted, 0)
    assert.deepStrictEqual(dropped, [])
  })

  it("takes each duration from consecutive decode-time deltas, and repeats the last for the open segment", () => {
    const { track } = pushed(video(), [0, 180_000, 360_000], 10)
    assert.deepStrictEqual(durationsOf(track), [2, 2, 2])
    assert.strictEqual(targetOf(durationsOf(track)), 2)
  })

  it("measures an uneven push by its own deltas rather than one representative length", () => {
    const { track } = pushed(video(), [0, 90_000, 360_000], 10)
    assert.deepStrictEqual(durationsOf(track), [1, 3, 3])
  })

  it("marks the segment after a missed push, and one pushed on top of its predecessor", () => {
    const { track } = pushed(video(), [0, 180_000, 360_000, 900_000], 10)
    assert.deepStrictEqual(track.segments.map((each) => each.discontinuity), [false, false, false, true])
    const twice = pushed(video(), [0, 180_000, 180_000], 10)
    assert.deepStrictEqual(twice.track.segments.map((each) => each.discontinuity), [false, false, true])
  })

  it("calls a missed push a gap, and a segment pushed on top of its predecessor none", () => {
    assert.deepStrictEqual(pushed(video(), [0, 180_000, 360_000, 900_000], 10).track.segments.map((each) => each.gap), [false, false, false, true])
    assert.deepStrictEqual(pushed(video(), [0, 180_000, 180_000], 10).track.segments.map((each) => each.gap), [false, false, false])
  })

  it("keeps a break it has announced when the segment is pushed again", () => {
    const { track } = pushed(video(), [0, 180_000, 360_000, 900_000], 10)
    const again = appended(
      track,
      { key: "ch1/v0/3.cmfv", decodeTime: 900_000, presents: 0, measured: null, events: [], last: false, period: 0, shift: 0, size: 50_000, chunks: [{ offset: 0, size: 50_000, decodeTime: 900_000, independent: true }], quality: null, pushedAt: 5 },
      { seconds: 10 * SEGMENT_SECONDS, bytes: BYTES, gapRatio: GAP_RATIO }
    ).track
    assert.isTrue(again.segments.at(-1)!.discontinuity)
  })

  it("sorts a push that arrived out of order back onto the timeline", () => {
    const { track } = pushed(video(), [0, 360_000, 180_000], 10)
    assert.deepStrictEqual(track.segments.map((each) => each.decodeTime), [0, 180_000, 360_000])
  })

  /**
   * A restarted encoder's decode times land on the old timeline's, so sorting them in would interleave two
   * sessions, two segments claiming one presentation time. `placementOf` gives the new timeline a Period.
   */
  describe("a publisher that restarted its timeline", () => {
    const NOW = 1_000_000
    const windowOf = (...tracks: ReadonlyArray<IngestTrack>): ChannelWindow => ({ ...holding(...tracks), startedAt: NOW - 10_000 })
    const restarting = (track: IngestTrack, decodeTime: number, window = windowOf(track)) => {
      const placement = placementOf(window, { ...track, heardAt: NOW }, { key: "ch1/v0/again.cmfv", decodeTime, presents: 0, timescale: TIMESCALE }, NOW, JUMP_SECONDS)
      return appended(
        track,
        { key: "ch1/v0/again.cmfv", decodeTime, presents: 0, measured: null, events: [], last: false, ...placement, size: 50_000, chunks: [{ offset: 0, size: 50_000, decodeTime, independent: true }], quality: null, pushedAt: 9 },
        { seconds: 10 * SEGMENT_SECONDS, bytes: BYTES, gapRatio: GAP_RATIO }
      )
    }

    it("follows the old timeline in a Period of its own, behind a discontinuity, and lets nothing go", () => {
      const held = pushed(video(), [0, 180_000, 360_000, 540_000], 10).track
      const after = restarting(held, 0)
      assert.deepStrictEqual(after.track.segments.map((each) => each.key), [...held.segments.map((each) => each.key), "ch1/v0/again.cmfv"])
      assert.deepStrictEqual(after.track.segments.map((each) => each.discontinuity), [false, false, false, false, true])
      assert.deepStrictEqual([...after.dropped], [])
      assert.strictEqual(after.added.period, 10, "opened at the wall clock, past the old timeline's 8 s")
      assert.strictEqual(after.added.shift, 10)
    })

    it("opens no Period where the old one ends later than the wall clock", () => {
      const held = pushed(video(), [0, 180_000, 360_000, 540_000, 720_000, 900_000], 10).track
      assert.strictEqual(restarting(held, 0).added.period, 12, "Periods never overlap")
    })

    it("is a gap only where the restarted timeline opens later than the old one ends", () => {
      const late = restarting(pushed(video(), [0, 180_000, 360_000, 540_000], 10).track, 0)
      assert.isTrue(late.added.gap, "the old timeline ends at 8 s and the new one opens at 10 s")
      const onTime = restarting(pushed(video(), [0, 180_000, 360_000, 540_000, 720_000, 900_000], 10).track, 0)
      assert.deepStrictEqual([onTime.added.discontinuity, onTime.added.gap], [true, false], "opened where the old one ends")
    })

    it("continues the timeline across a gap within the tolerance, and leaves one past it", () => {
      const held = pushed(video(), [0, 180_000], 10).track
      assert.strictEqual(restarting(held, 360_000 + JUMP_SECONDS * TIMESCALE).added.period, 0)
      assert.strictEqual(restarting(held, 360_000 + JUMP_SECONDS * TIMESCALE + 1).added.period, 10)
      assert.strictEqual(restarting(held, 180_000).added.period, 10, "a decode time at its predecessor's is a new timeline")
    })

    it("joins another track's jump into the Period that track opened, and a track's first segment the newest", () => {
      const jumped = restarting(pushed(video(), [0, 180_000], 10).track, 0).track
      const audio = { ...pushed({ ...video(), id: "a0", kind: "audio" }, [0, 180_000], 10).track, initKey: "ch1/a0/init.cmfa" }
      const window = windowOf(jumped, audio)
      const segment = { key: "ch1/a0/again.cmfa", decodeTime: 0, presents: 0, timescale: TIMESCALE }
      assert.deepStrictEqual(placementOf(window, audio, segment, NOW + 5000, JUMP_SECONDS), { period: 10, shift: 10 })
      assert.deepStrictEqual(placementOf(window, emptyTrack("t0", "video", ""), segment, NOW + 5000, JUMP_SECONDS), { period: 10, shift: 10 })
      assert.deepStrictEqual(placementOf(emptyWindow("ch1"), emptyTrack("t0", "video", ""), segment, NOW, JUMP_SECONDS), { period: 0, shift: 0 })
    })

    it("a reader folding the record reaches the same window the writer holds, discontinuity sequence and all", () => {
      const held = pushed(video(), [0, 180_000, 360_000, 540_000], 3).track
      const after = restarting(held, 0)
      const change: WindowChange = {
        kind: "appended",
        track: "v0",
        pipeline: "",
        at: 0,
        segment: after.added,
        dropped: after.dropped,
        startedAt: null,
        described: { ...after.track, segments: [] }
      }
      const got = trackIn(folded(holding(held), { n: 9, change }), "v0")!
      assert.deepStrictEqual(got.segments.map((each) => each.key), after.track.segments.map((each) => each.key))
      assert.strictEqual(got.evicted, after.track.evicted, "the media sequence must agree, or two instances number one segment differently")
      assert.strictEqual(got.evictedBreaks, after.track.evictedBreaks)
    })

    it("counts a discontinuity that leaves the window, so the HLS discontinuity sequence runs on", () => {
      const held = pushed(video(), [0, 180_000], 10).track
      let track = restarting(held, 0).track
      for (const [index, decodeTime] of [180_000, 360_000, 540_000, 720_000, 900_000, 1_080_000, 1_260_000, 1_440_000, 1_620_000, 1_800_000].entries()) {
        track = appended(
          track,
          { key: `ch1/v0/next-${index}.cmfv`, decodeTime, presents: 0, measured: null, events: [], last: false, period: 10, shift: 10, size: 50_000, chunks: [], quality: null, pushedAt: 10 + index },
          { seconds: 10 * SEGMENT_SECONDS, bytes: BYTES, gapRatio: GAP_RATIO }
        ).track
      }
      assert.isFalse(track.segments.some((each) => each.discontinuity))
      assert.strictEqual(track.evictedBreaks, 1)
    })
  })

  it("counts a removed segment as evicted, so a media sequence never goes backwards", () => {
    const { track } = pushed(video(), [0, 180_000, 360_000], 10)
    const after = removed(track, "ch1/v0/0.cmfv")
    assert.strictEqual(after.segments.length, 2)
    assert.strictEqual(after.evicted, 1)
    assert.strictEqual(removed(after, "ch1/v0/nothing.cmfv").evicted, 1)
  })

  /**
   * A deployment that would rather drop a dead encoder than serve a stale rendition states a number;
   * the default never withdraws one, because an MSE `SourceBuffer` is opened once from the master's
   * `CODECS` and taking a rendition away under a player is worse than offering it something old.
   */
  it("withdraws a track the channel has pushed past, and only when a deployment told it to", () => {
    const live = pushed(video(), [0, 180_000, 360_000], 10).track
    const stopped = { ...pushed({ ...video(), id: "a0", kind: "audio" }, [0], 10).track, initKey: "ch1/a0/init.cmfa" }
    const window = { ...holding(live, stopped), pushes: 9 }
    assert.deepStrictEqual(playableIn(window, TRACK_BEHIND_BY).map((each) => each.id), ["v0", "a0"], "the default keeps both")
    assert.deepStrictEqual(playableIn(window, 8).map((each) => each.id), ["v0", "a0"], "eight pushes behind is within the bound")
    assert.deepStrictEqual(playableIn(window, 7).map((each) => each.id), ["v0"], "past it, the stopped track is not offered")
  })

  it("offers only tracks a player can play: no timed metadata, nothing without an init or a segment", () => {
    const playing = pushed(video(), [0, 180_000], 10).track
    const metadata = { ...pushed({ ...video(), id: "m0", kind: "other" }, [0], 10).track, initKey: "ch1/m0/init.cmfm" }
    const audioless = { ...emptyTrack("a0", "audio", ""), initKey: "ch1/a0/init.cmfa" }
    const window = holding(playing, metadata, audioless)
    assert.deepStrictEqual(playableIn(window, TRACK_BEHIND_BY).map((each) => each.id), ["v0"])
  })
})

/**
 * What a publisher sends when something upstream has gone wrong. The receiver cannot refuse these — it
 * is handed bytes and a name, and only the timeline they land on says anything is amiss — so these pin
 * what it does with them rather than assert it declines.
 */
describe("a publisher misbehaving", () => {
  const at = (track: IngestTrack, key: string, decodeTime: number, depth = 10) =>
    appended(track, { key, decodeTime, presents: 0, measured: null, events: [], last: false, period: 0, shift: 0, size: 50_000, chunks: [{ offset: 0, size: 50_000, decodeTime, independent: true }], quality: null, pushedAt: 9 }, {
      seconds: depth * SEGMENT_SECONDS,
      bytes: BYTES,
      gapRatio: GAP_RATIO
    }).track

  it("sorts a segment whose decode time jumped backwards onto the timeline, and marks what follows it", () => {
    const forward = pushed(video(), [0, 180_000, 360_000], 10).track
    const back = at(forward, "ch1/v0/late.cmfv", 90_000)
    assert.deepStrictEqual(back.segments.map((each) => each.decodeTime), [0, 90_000, 180_000, 360_000], "it lands where its time says, not where it arrived")
    assert.deepStrictEqual(durationsOf(back), [1, 1, 2, 2], "and the segment it landed in front of now measures to it, not past it")
  })

  it("lets a segment that overlaps its predecessor shorten it, since a duration is the delta to the next", () => {
    const overlapping = at(pushed(video(), [0, 180_000], 10).track, "ch1/v0/mid.cmfv", 90_000)
    assert.deepStrictEqual(durationsOf(overlapping), [1, 1, 1], "two seconds of media is listed as one, because one is where the next begins")
  })

  it("marks a segment pushed at or before the one before it, whatever its name", () => {
    const same = at(pushed(video(), [0, 180_000], 10).track, "ch1/v0/again.cmfv", 180_000)
    assert.deepStrictEqual(same.segments.map((each) => each.discontinuity), [false, false, true], "a zero or negative delta is a discontinuity")
  })
})

describe("a window's byte ceiling", () => {
  /**
   * Seconds say how far back the window reaches; bytes say what reaching that far may cost. A
   * publisher raising its bitrate must not make a channel cost more to hold, so the ceiling evicts
   * ahead of the span — and the newest segment survives either way, since a track holding nothing
   * offers a player nothing.
   */
  it("evicts on bytes before the span runs out, and always keeps the newest segment", () => {
    const decodeTimes = [0, 2 * TIMESCALE, 4 * TIMESCALE, 6 * TIMESCALE]
    const spacious = pushed(video(), decodeTimes, 10)
    assert.strictEqual(spacious.track.segments.length, 4, "a ten-segment span holds all four")

    const tight = pushed(video(), decodeTimes, 10, 120_000)
    assert.deepStrictEqual(tight.track.segments.map(({ key }) => key), ["ch1/v0/2.cmfv", "ch1/v0/3.cmfv"])
    assert.deepStrictEqual(tight.dropped, ["ch1/v0/0.cmfv", "ch1/v0/1.cmfv"])

    const single = pushed(video(), decodeTimes, 10, 1)
    assert.deepStrictEqual(single.track.segments.map(({ key }) => key), ["ch1/v0/3.cmfv"], "one segment survives a ceiling it cannot fit")
  })
})

/**
 * A real startover window is hours, not the twenty seconds every other test here covers. These are the
 * properties that only break at depth: nothing in this file spreads a per-segment list into a call, the
 * two retention bounds are independent, and one push over a full window stays linear enough to keep up
 * with the cadence it is holding: six hours of four-second segments, each pushed in eight half-second
 * chunks, as low latency does.
 *
 * Each test is ten thousand synchronous pushes, so they run alone: a concurrent sibling's timer would run
 * out behind them under load.
 */
describe("a window at startover depth", { concurrent: false, timeout: 120_000 }, () => {
  const SIX_HOURS = 5400
  const deep = () => {
    let held = { ...video(), timescale: TIMESCALE }
    for (let index = 0; index < SIX_HOURS; index++) {
      const decodeTime = index * 4 * TIMESCALE
      const chunks = Array.from({ length: 8 }, (_, part) => ({
        offset: part * 90_000,
        size: 90_000,
        decodeTime: decodeTime + part * 0.5 * TIMESCALE,
        independent: part === 0
      }))
      held = appended(
        held,
        { key: `ch1/v0/${index}.cmfv`, decodeTime, presents: 0, measured: null, events: [], last: false, period: 0, shift: 0, size: 716_800, chunks, quality: null, pushedAt: index + 1 },
        { seconds: 6 * 60 * 60, bytes: 8 * 1024 * 1024 * 1024, gapRatio: GAP_RATIO }
      ).track
    }
    return held
  }

  it("holds six hours when both bounds allow it, and reads every per-segment aggregate without spreading", () => {
    const track = deep()
    assert.strictEqual(track.segments.length, SIX_HOURS, "both bounds admit six hours")
    assert.isAbove(track.segments.length * 7, 37_000)
    assert.strictEqual(targetOf(durationsOf(track)), 4)
    assert.lengthOf(durationsOf(track), SIX_HOURS)
  })

  /**
   * The trap this guards: the two bounds are independent, so raising seconds alone silently keeps far
   * less than requested. 256 MiB of 700 kB segments is 374 of them, a little under twenty-five minutes.
   */
  it("keeps whichever bound is tighter, so bytes alone can cut six hours to twenty-five minutes", () => {
    let held = { ...video(), timescale: TIMESCALE }
    for (let index = 0; index < 600; index++) {
      held = appended(
        held,
        {
          key: `ch1/v0/${index}.cmfv`,
          decodeTime: index * 4 * TIMESCALE,
          presents: 0,
          measured: null,
          events: [], last: false, period: 0, shift: 0,
          size: 716_800,
          chunks: [{ offset: 0, size: 716_800, decodeTime: index * 4 * TIMESCALE, independent: true }],
          quality: null, pushedAt: index + 1
        },
        { seconds: 6 * 60 * 60, bytes: 268_435_456, gapRatio: GAP_RATIO }
      ).track
    }
    assert.strictEqual(held.segments.length, 374, "the byte bound, not the six hours requested: 256 MiB / 700 kB")
  })
})

/**
 * The window is read, decoded, re-encoded and written whole on every push, so what it holds at startover
 * depth is what a push costs. A part is only listed while its segment is within `PART-HOLD-BACK` of the
 * edge, so chunk lists older than that address bytes no playlist can name.
 */
describe("what a deep window carries", () => {
  it("keeps chunks only while a playlist could still list their parts", () => {
    const parts = (n: number) =>
      Array.from({ length: 8 }, (_, p) => ({ offset: p * 89_600, size: 89_600, decodeTime: n * 4 * TIMESCALE + p * 0.5 * TIMESCALE, independent: p === 0 }))
    let held: IngestTrack = { ...video(), timescale: TIMESCALE }
    for (let n = 0; n < 60; n++) {
      held = appended(held, { key: `ch1/v0/${n}.cmfv`, decodeTime: n * 4 * TIMESCALE, presents: 0, measured: null, events: [], last: false, period: 0, shift: 0, size: 716_800, chunks: parts(n), quality: null, pushedAt: n + 1 }, {
        seconds: 6 * 60 * 60,
        bytes: 8 * 1024 * 1024 * 1024,
        gapRatio: GAP_RATIO
      }).track
    }
    const carrying = held.segments.filter((each) => each.chunks.length > 0).length
    assert.strictEqual(held.segments.length, 60, "the window holds four minutes")
    assert.isAtMost(carrying, 4, "but only the newest few carry their chunk lists")
    assert.isAbove(carrying, 0, "and the edge still does, or no part could be served")
    assert.deepStrictEqual(held.segments.slice(-2).map((each) => each.chunks.length), [8, 8], "the newest two are whole")
  })
})

/**
 * The window is written as a log of what each push decided, so a reader folds records rather than
 * reading the whole of it. These hold the fold to the writer: whatever `appended` produced, applying
 * its record to the window before it must produce exactly that, or two instances disagree about a
 * channel while each believes it is right.
 */
describe("folding a window's log", () => {
  const record = (n: number, change: WindowChange): WindowRecord => ({ n, change })

  it("applies an appended segment and the keys that push evicted", () => {
    const before = pushed(video(), [0, 180_000, 360_000], 3).track
    const after = appended(before, {
      key: "ch1/v0/next.cmfv", decodeTime: 540_000, presents: 0, measured: null, events: [], last: false, period: 0, shift: 0, size: 50_000, quality: null, pushedAt: 4,
      chunks: [{ offset: 0, size: 50_000, decodeTime: 540_000, independent: true }]
    }, { seconds: 3 * SEGMENT_SECONDS, bytes: BYTES, gapRatio: GAP_RATIO })

    const start = holding(before)
    const folded_ = folded(start, record(4, { kind: "appended", track: "v0", pipeline: "", at: 0, segment: after.track.segments.at(-1)!, dropped: after.dropped, startedAt: null, described: null }))
    const got = trackIn(folded_, "v0")!
    assert.deepStrictEqual(got.segments.map((each) => each.key), after.track.segments.map((each) => each.key), "the same segments survive")
    assert.strictEqual(got.evicted, after.track.evicted, "and the media sequence agrees, so no player sees it go backwards")
    assert.strictEqual(folded_.pushes, 4, "the record's own n is the push count")
  })

  it("keeps the segments a track already held when an init describes it again", () => {
    const held = pushed(video(), [0, 180_000], 10).track
    const start = holding(held)
    const described = folded(start, record(3, { kind: "described", track: { ...emptyTrack("v0", "video", ""), initKey: "ch1/v0/init2.cmfv", timescale: 57_600 } }))
    const got = trackIn(described, "v0")!
    assert.strictEqual(got.timescale, 57_600, "the newest init describes the track")
    assert.deepStrictEqual(got.segments.map((each) => each.key), held.segments.map((each) => each.key), "and takes nothing away from it")
  })

  it("opens a break at the first segment pushed under a new timescale", () => {
    const held = pushed(video(), [0, 180_000], 10).track
    const after = appended(
      { ...held, timescale: 57_600 },
      { key: "ch1/v0/2.cmfv", decodeTime: 1_620_000, presents: 0, measured: null, events: [], last: false, period: 0, shift: 0, size: 50_000, chunks: [{ offset: 0, size: 50_000, decodeTime: 1_620_000, independent: true }], quality: null, pushedAt: 4 },
      { seconds: 10 * SEGMENT_SECONDS, bytes: BYTES, gapRatio: GAP_RATIO }
    ).track
    assert.deepStrictEqual(after.segments.map((each) => each.discontinuity), [false, false, true], "a tick means nothing across a change of what a tick is")
  })

  it("applies a removal and a pass-through flag", () => {
    const start = holding(pushed(video(), [0, 180_000], 10).track)
    const gone = folded(start, record(3, { kind: "removed", key: "ch1/v0/0.cmfv" }))
    assert.deepStrictEqual(trackIn(gone, "v0")!.segments.map((each) => each.key), ["ch1/v0/1.cmfv"])
    assert.strictEqual(trackIn(gone, "v0")!.evicted, 1, "a removal counts as evicted, so the sequence never goes backwards")
    assert.isTrue(folded(start, record(4, { kind: "passed-through" })).passedThrough)
  })

  /** The property the design rests on: a reader that holds no Retention still lands where the writer did. */
  it("folds a whole log to what the writer produced, with no retention of its own", () => {
    const retention = { seconds: 3 * SEGMENT_SECONDS, bytes: BYTES, gapRatio: GAP_RATIO }
    let writer = video()
    const log: Array<WindowRecord> = []
    for (const [index, decodeTime] of [0, 180_000, 360_000, 540_000, 720_000].entries()) {
      const next = appended(writer, {
        key: `ch1/v0/${index}.cmfv`, decodeTime, presents: 0, measured: null, events: [], last: false, period: 0, shift: 0, size: 50_000, quality: null, pushedAt: index + 1,
        chunks: [{ offset: 0, size: 50_000, decodeTime, independent: true }]
      }, retention)
      writer = next.track
      log.push(record(index + 1, { kind: "appended", track: "v0", pipeline: "", at: 0, segment: next.track.segments.at(-1)!, dropped: next.dropped, startedAt: null, described: null }))
    }
    const reader = log.reduce(folded, holding(emptyTrack("v0", "video", "")))
    const got = trackIn(reader, "v0")!
    assert.deepStrictEqual(got.segments.map((each) => each.key), writer.segments.map((each) => each.key))
    assert.strictEqual(got.evicted, writer.evicted)
    assert.deepStrictEqual(durationsOf(got), durationsOf(writer), "and states the same durations, which is what a playlist is made of")
  })
})

/** A control for the fold above: `partTargetOf` over a deep window, which a spread cannot pass. */
describe("part target at depth", () => {
  it("reads the longest part of a six-hour window", () => {
    let held = { ...video(), timescale: TIMESCALE }
    for (let index = 0; index < 5400; index++) {
      const decodeTime = index * 4 * TIMESCALE
      held = appended(
        held,
        {
          key: `ch1/v0/${index}.cmfv`,
          decodeTime,
          presents: 0,
          measured: null,
          events: [], last: false, period: 0, shift: 0,
          size: 716_800,
          chunks: Array.from({ length: 8 }, (_, part) => ({
            offset: part * 89_600,
            size: 89_600,
            decodeTime: decodeTime + part * 0.5 * TIMESCALE,
            independent: part === 0
          })),
          quality: null, pushedAt: index + 1
        },
        { seconds: 6 * 60 * 60, bytes: 8 * 1024 * 1024 * 1024, gapRatio: GAP_RATIO }
      ).track
    }
    assert.strictEqual(partTargetOf(held), 0.5, "the longest part of a six-hour window")
  })
})

describe("a window stored before the pass-through flag", () => {
  it("decodes as one that holds nothing pushed as-is", () => {
    const stored = { channel: "ch1", pushes: 4, startedAt: null, tracks: [], standby: [] }
    assert.deepStrictEqual(decode(ChannelWindow, JSON.parse(JSON.stringify(stored))), { ok: true, value: { ...stored, passedThrough: false } })
  })

  it("drops a key it does not name, which a newer writer may have added", () => {
    const stored = { channel: "ch1", pushes: 4, startedAt: null, passedThrough: true, tracks: [], standby: [], newer: 1 }
    const { newer: _newer, ...known } = stored
    assert.deepStrictEqual(decode(ChannelWindow, stored), { ok: true, value: known })
  })
})
