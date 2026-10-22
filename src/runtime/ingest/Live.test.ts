import { assert, describe, it } from "vitest"
import { liveWindowOf, WHOLE_WINDOW } from "./Live.ts"
import { type ChannelWindow, emptyTrack, type IngestTrack, TRACK_BEHIND_BY } from "./Window.ts"

const TIMESCALE = 90_000
const SEGMENT = 2 * TIMESCALE

interface Piece {
  readonly offset: number
  readonly size: number
  readonly decodeTime: number
  readonly independent: boolean
}

const chunked = (decodeTime: number, pieces: number): ReadonlyArray<Piece> =>
  Array.from({ length: pieces }, (_, at) => ({
    offset: at * 1000,
    size: 1000,
    decodeTime: decodeTime + (at * SEGMENT) / pieces,
    independent: at === 0
  }))

const track = (
  id: string,
  kind: IngestTrack["kind"],
  count: number,
  { evicted = 0, from = 0, pieces = 1 } = {}
): IngestTrack => ({
  ...emptyTrack(id, kind, ""),
  initKey: `ch1/${id}/init.cmfv`,
  timescale: TIMESCALE,
  codecs: "avc1.64000b",
  evicted,
  segments: Array.from({ length: count }, (_, at) => ({
    key: `ch1/${id}/${evicted + at}.cmfv`,
    decodeTime: from + at * SEGMENT,
    presents: 0,
    measured: null,
    size: 50_000,
    chunks: chunked(from + at * SEGMENT, at === count - 1 ? pieces : 1),
    quality: null, pushedAt: evicted + at + 1,
    discontinuity: false, gap: false,
    timescale: TIMESCALE,
    events: [], last: false, period: 0, shift: 0
  }))
})

const windowOf = (...tracks: ReadonlyArray<IngestTrack>): ChannelWindow => ({
  channel: "ch1",
  pushes: tracks.reduce((total, each) => total + each.segments.length, 0),
  startedAt: 1_000_000,
  passedThrough: false,
  standby: [],
  tracks
})

describe("a live channel over the window", () => {
  it("carries an earlier identity's views, projection and scan, which alone can open the next identity", () => {
    const stereo = { ...track("v0", "video", 2), views: 2, projection: "equi" as const, interlaced: true }
    const flat = { ...track("v0", "video", 2, { evicted: 2, from: 2 * SEGMENT }), identity: 2, opensAt: 2 }
    const [rendition] = liveWindowOf(windowOf(stereo, flat), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!.index.renditions
    assert.deepInclude(rendition!.earlier![0], { views: 2, projection: "equi", interlaced: true, until: 2 })
    assert.include(rendition, { views: undefined, projection: undefined, interlaced: false })
  })

  it("lists nothing of a window that holds segments but no zero to place them on", () => {
    assert.isUndefined(liveWindowOf({ ...windowOf(track("v0", "video", 3)), startedAt: null }, TRACK_BEHIND_BY).listed(WHOLE_WINDOW))
  })

  it("offers the playable tracks only, numbered from what the window has evicted", () => {
    const live = liveWindowOf(windowOf(track("v0", "video", 3, { evicted: 4 }), track("m0", "other", 3)), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!
    assert.deepStrictEqual(live.index.renditions.map(({ id }) => id), ["v0"])
    assert.deepStrictEqual(live.index.renditions[0]!.segments.map(({ n }) => n), [4, 5, 6])
    assert.strictEqual(live.target, 2)
    assert.strictEqual(live.edge.availabilityStartTime, 1_000_000)
    assert.strictEqual(live.edge.timeShiftBufferDepth, 6)
  })

  it("states the window's peak segment rate as its bandwidth and its bytes over its seconds as its average", () => {
    const pushed = track("v0", "video", 3)
    const sized = { ...pushed, segments: pushed.segments.map((segment, at) => ({ ...segment, size: at === 0 ? 50_000 : 25_000 })) }
    const [rendition] = liveWindowOf(windowOf(sized), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!.index.renditions
    assert.strictEqual(rendition!.bandwidth, 200_000)
    assert.strictEqual(rendition!.averageBandwidth, Math.round((100_000 * 8) / 6))
  })

  it("has nothing to offer while every track is still being written", () => {
    assert.isUndefined(liveWindowOf(windowOf(track("v0", "video", 1, { pieces: 2 })), TRACK_BEHIND_BY).listed(WHOLE_WINDOW))
  })

  it("lists the seconds requested, back from the live edge the longest track reaches", () => {
    const live = liveWindowOf(windowOf(track("v0", "video", 5)), TRACK_BEHIND_BY).listed({ seconds: 4, within: null })!
    assert.deepStrictEqual(live.index.renditions[0]!.segments.map(({ n }) => n), [3, 4])
  })

  it("keeps the segment being written out of the listing and reports it as the partial", () => {
    const live = liveWindowOf(windowOf(track("v0", "video", 3, { pieces: 4 })), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!
    assert.deepStrictEqual(live.index.renditions[0]!.segments.map(({ n }) => n), [0, 1])
    const partial = live.partialOf("v0")!
    assert.strictEqual(partial.n, 2)
    assert.strictEqual(partial.parts.length, 3)
    assert.strictEqual(partial.hint, 3000)
    assert.strictEqual(partial.partTarget, 0.5)
    assert.isUndefined(live.partialOf("nobody"))
  })

  it("measures a whole segment's parts after its playlist stops listing them", () => {
    const written = track("v0", "video", 10, { evicted: 2 })
    const first = { ...written.segments[0]!, chunks: chunked(0, 4) }
    const live = liveWindowOf(windowOf({ ...written, segments: [first, ...written.segments.slice(1)] }), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!
    assert.isFalse(live.partialOf("v0")!.retained.has(2), "it is past part retention")
    assert.deepStrictEqual(live.partsOf("v0", 2).map(({ offset, duration }) => [offset, duration]), [[0, 0.5], [1000, 0.5], [2000, 0.5], [3000, 0.5]])
    assert.deepStrictEqual(live.partsOf("v0", 3), [], "a segment pushed in one piece has no parts")
    assert.deepStrictEqual(live.partsOf("v0", 1), [], "the window let it go")
  })

  it("ends the channel once every playable track's newest segment is its publisher's last", () => {
    const ending = (written: IngestTrack) => ({ ...written, segments: written.segments.map((segment, at) => ({ ...segment, last: at === written.segments.length - 1 })) })
    const audio = track("a0", "audio", 3)
    assert.isNull(liveWindowOf(windowOf(ending(track("v0", "video", 3)), ending(audio)), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!.edge.minimumUpdatePeriod)
    assert.strictEqual(liveWindowOf(windowOf(ending(track("v0", "video", 3)), audio), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!.edge.minimumUpdatePeriod, 2)
  })

  it("was last heard when the media track silent longest last delivered, whatever its text track says", () => {
    const live = liveWindowOf(windowOf({ ...track("v0", "video", 3), heardAt: 5000 }, { ...track("a0", "audio", 3), heardAt: 3000 }, { ...track("t0", "text", 3), heardAt: 1000 }), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!
    assert.strictEqual(live.heardAt, 3000)
  })

  it("addresses a segment's bytes by the number the whole window gives it", () => {
    const live = liveWindowOf(windowOf(track("v0", "video", 3, { evicted: 2 })), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!
    assert.strictEqual(live.keyOf("v0", 3), "ch1/v0/3.cmfv")
    assert.isUndefined(live.keyOf("v0", 1))
    assert.strictEqual(live.initKeyOf("v0", undefined), "ch1/v0/init.cmfv")
    assert.strictEqual(live.initKeyOf("v0", 3), "ch1/v0/init.cmfv", "segment 3 decodes under the one init")
    assert.isUndefined(live.initKeyOf("v0", 1), "an evicted segment names no init")
    assert.isNumber(live.initPushedAtOf("v0", 3))
    assert.isUndefined(live.initPushedAtOf("v0", 1))
    assert.strictEqual(live.pushedAtOf("v0", 3), 4)
  })

  it("states a repeated signal once, on the manifest whose window reaches where it falls", () => {
    const signalled = track("v0", "video", 3)
    const carried = {
      ...signalled,
      segments: signalled.segments.map((segment) => ({
        ...segment,
        events: [{ scheme: "urn:scte:scte35:2013:bin", id: 7, presentation: 0, duration: SEGMENT, message: "aGk=" }]
      }))
    }
    assert.deepStrictEqual(liveWindowOf(windowOf(carried), TRACK_BEHIND_BY).listed(WHOLE_WINDOW)!.index.events, [
      { scheme: "urn:scte:scte35:2013:bin", id: 7, start: 0, duration: 2, message: "aGk=" }
    ])
    assert.deepStrictEqual(liveWindowOf(windowOf(carried), TRACK_BEHIND_BY).listed({ seconds: 2, within: null })!.index.events, [])
  })
})
