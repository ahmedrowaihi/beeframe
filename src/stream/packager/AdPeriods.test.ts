import { bytesOfHex } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { BREAKS_IN_BUFFER } from "beeframe/breaks/Domain"
import { staticProtection } from "beeframe/packager/drm/Domain"
import type { ServedAd } from "beeframe/breaks/HlsSplice"
import { serializeManifest } from "mediabunny"
import { type MpdTraits, type PlannedBreak, servableMpdOf } from "./Breaks.ts"
import type { SegmentIndex } from "./Engine.ts"
import { type LiveEdge, manifestOf, PLAIN_MANIFEST, SERVE_NAMING } from "./Manifest.ts"

const VIDEO_TICKS = 90_000
const AUDIO_TICKS = 48_000

/** Two-second segments of v0 and a0 from `from` to `to` seconds, as a source's index lists them. */
const indexOf = (from: number, to: number): SegmentIndex => {
  const segments = (timescale: number) =>
    Array.from({ length: (to - from) / 2 }, (_, at) => ({
      n: from / 2 + at + 1,
      start: from + at * 2,
      duration: 2,
      decodeTime: (from + at * 2) * timescale,
      location: { _tag: "InFile" as const, begin: 0, end: 0 }
    }))
  const common = { init: { _tag: "InFile" as const, begin: 0, end: 99 }, language: null }
  return {
    stream: "movie",
    renditions: [
      { ...common, id: "v0", kind: "video", trackId: 1, timescale: VIDEO_TICKS, codecs: "avc1.64001f", bandwidth: 1_000_000, width: 1280, height: 720, segments: segments(VIDEO_TICKS) },
      { ...common, id: "a0", kind: "audio", trackId: 2, timescale: AUDIO_TICKS, codecs: "mp4a.40.2", bandwidth: 128_000, width: null, height: null, sampleRate: 48_000, channels: 2, segments: segments(AUDIO_TICKS) }
    ]
  }
}

/** A conformed ad of `count` two-second segments in `rendition`, at the ad's own absolute URLs, carrying the session. */
const adOf = (name: string, rendition: string, count: number, over: Partial<ServedAd> = {}): ServedAd => ({
  map: `https://origin.example/${name}/${rendition}/init.mp4`,
  segments: Array.from({ length: count }, (_, at) => ({ uri: `https://origin.example/${name}/${rendition}/${at + 1}.m4s?sessionId=viewer`, seconds: 2 })),
  codecs: rendition === "v0" ? "avc1.64001f" : "mp4a.40.2",
  timeline: { timescale: rendition === "v0" ? VIDEO_TICKS : AUDIO_TICKS, start: 0 },
  ...over
})

const plannedOf = (at: number, duration: number, spliced: ServedAd): PlannedBreak => ({
  asset: "https://origin.example/ad/master.m3u8",
  plan: {
    at,
    every: null,
    duration,
    clip: null,
    delivery: "spliced",
    assetList: { duration: "number" },
    timestamps: "continuous",
    signal: "none",
    scte35: { command: "time_signal", hls: [] }
  },
  spliced
})

/** Each rendition's decision, as a VAST-decided schedule hands it to every one of an MPD's renditions. */
const decided = (breaks: ReadonlyArray<{ readonly at: number; readonly duration: number; readonly name: string; readonly count: number }>) =>
  new Map(["v0", "a0"].map((rendition) => [rendition, breaks.map(({ at, count, duration, name }) => plannedOf(at, duration, adOf(name, rendition, count)))]))

const VOD: MpdTraits = { live: false, breaksInBuffer: BREAKS_IN_BUFFER }
const LIVE: MpdTraits = { ...VOD, live: true }

const AST = Date.UTC(2026, 0, 1, 12, 0, 0)
const edge: LiveEdge = { availabilityStartTime: AST, minimumUpdatePeriod: 2, timeShiftBufferDepth: 30 }

interface Listed {
  readonly id: string
  readonly start: number
  readonly sets: ReadonlyArray<{ readonly kind: string; readonly offset: number; readonly timescale: number; readonly ts: ReadonlyArray<number>; readonly media: ReadonlyArray<string> }>
}

const secondsOf = (duration: string) => Number(/^PT(?:(\d+)H)?(?:(\d+)M)?([\d.]+)S$/.exec(duration)!.slice(1).reduce((total, part, at) => total + Number(part ?? 0) * [3600, 60, 1][at]!, 0))

const periodsIn = (mpd: string): ReadonlyArray<Listed> =>
  [...mpd.matchAll(/<Period ([^>]*)>([\s\S]*?)<\/Period>/g)].map(([, attributes, body]) => ({
    id: /id="([^"]*)"/.exec(attributes!)![1]!,
    start: secondsOf(/start="([^"]*)"/.exec(attributes!)![1]!),
    sets: [...body!.matchAll(/<AdaptationSet [^>]*contentType="(video|audio)"[\s\S]*?<\/AdaptationSet>/g)].map(([set, kind]) => ({
      kind: kind!,
      offset: Number(/presentationTimeOffset="(\d+)"/.exec(set)?.[1] ?? 0),
      timescale: Number(/timescale="(\d+)"/.exec(set)![1]),
      ts: [...set.matchAll(/<S t="(\d+)"/g)].map(([, t]) => Number(t)),
      media: [...set.matchAll(/media="([^"]*)"/g)].map(([, media]) => media!.replaceAll("&amp;", "&"))
    }))
  }))

/** Each Period's own text, by its `@id`. */
const periodTextsOf = (mpd: string) => new Map([...mpd.matchAll(/<Period [^>]*id="([^"]*)"[\s\S]*?<\/Period>/g)].map(([text, id]) => [id!, text]))

const PROTECTION = staticProtection({ scheme: "cbcs", kid: bytesOfHex("0123456789abcdef0123456789abcdef")!, key: bytesOfHex("fedcba9876543210fedcba9876543210")!, systems: ["clearkey"] })

/** Why a protected MPD's ad Periods are not clear, or its content Periods not each protected; `null` when they are. */
const protectionAcross = (mpd: string) => {
  const texts = [...periodTextsOf(mpd)]
  if (texts.length === 0) return "no Period"
  const wrong = texts.filter(([id, text]) => /-ad\d+$/.test(id) === text.includes("<ContentProtection"))
  return wrong.length === 0 ? null : `wrongly signalled: ${wrong.map(([id]) => id).join(", ")}`
}

const lengthOf = (period: Listed) => {
  const video = period.sets.find(({ kind }) => kind === "video")!
  return video.ts.length * 2
}

describe("an MPD's ad Periods", () => {
  it("inserts a VMAP pre-roll, mid-roll and post-roll as ad Periods of a static MPD, the content split around them on its own sample times", () => {
    const index = indexOf(0, 30)
    const { refusals, served } = servableMpdOf(decided([
      { at: 0, duration: 0, name: "pre", count: 2 },
      { at: 10, duration: 0, name: "mid", count: 3 },
      { at: 30, duration: 0, name: "post", count: 1 }
    ]), index, 0, VOD)
    assert.deepStrictEqual(refusals, [])
    const mpd = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, breaks: served }))
    assert.include(mpd, 'type="static"')
    const periods = periodsIn(mpd)
    assert.deepStrictEqual(periods.map(({ id, start }) => [id, start]), [
      ["0-ad0", 0],
      ["0", 4],
      ["10000-ad0", 14],
      ["0-10000", 20],
      ["30000-ad0", 40]
    ])
    const [pre, first, mid, second, post] = periods
    for (const ad of [pre!, mid!, post!]) {
      for (const set of ad.sets) assert.strictEqual(set.offset, 0, `${ad.id} ${set.kind}: the ad's own first sample time`)
    }
    assert.isTrue(mid!.sets.every(({ media }) => media.every((url) => url.startsWith("https://origin.example/mid/") && url.endsWith("?sessionId=viewer"))), JSON.stringify(mid))
    for (const set of first!.sets) assert.deepStrictEqual([set.offset, set.ts[0], set.ts.length], [0, 0, 5], `${set.kind} before the mid-roll`)
    for (const set of second!.sets) {
      assert.deepStrictEqual([set.offset, set.ts[0], set.ts.length], [10 * set.timescale, 10 * set.timescale, 10], `${set.kind} resumes on its own sample time`)
    }
    assert.include(second!.sets[0]!.media.join(), "v0/6.m4s", "the content resumes at the segment the mid-roll was inserted before")
    const lengths = periods.map((period, at) => (periods[at + 1]?.start ?? secondsOf(/mediaPresentationDuration="([^"]*)"/.exec(mpd)![1]!)) - period.start)
    assert.deepStrictEqual(lengths, [4, 10, 6, 20, 2], "every Period lasts what it lists")
    assert.deepStrictEqual(periods.map(lengthOf), lengths)
    assert.strictEqual(lengths.reduce((total, each) => total + each), 30 + 4 + 6 + 2, "the content and every ad, end to end")
  })

  it("places a mid-roll stated between segments at the next one, as an HLS insertion does", () => {
    const index = indexOf(0, 30)
    const { served } = servableMpdOf(decided([{ at: 9.2, duration: 0, name: "mid", count: 1 }]), index, 0, VOD)
    assert.deepStrictEqual(periodsIn(serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, breaks: served }))).map(({ id, start }) => [id, start]), [
      ["0", 0],
      ["9200-ad0", 10],
      ["0-10000", 12]
    ])
  })

  it("replaces a live avail with an ad Period whose id and start never move across refreshes, listed once its first segment is as old as the edge", () => {
    const epoch = AST / 1000
    const plans = decided([{ at: epoch + 100, duration: 6, name: "spot", count: 3 }])
    const refreshed = (from: number, to: number) => {
      const index = indexOf(from, to)
      const { refusals, served } = servableMpdOf(plans, index, epoch, LIVE)
      assert.deepStrictEqual(refusals, [])
      const mpd = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, breaks: served }))
      assert.include(mpd, 'type="dynamic"')
      return periodsIn(mpd)
    }
    const before = refreshed(70, 98)
    assert.deepStrictEqual(before.map(({ id }) => id), ["0"], "nothing of the break is listed before its media is")
    const starting = refreshed(72, 102)
    assert.deepStrictEqual(starting.map(({ id, start }) => [id, start]), [["0", 0], ["100000-ad0", 100]])
    assert.deepStrictEqual(starting[0]!.sets[0]!.media.at(-1), "v0/50.m4s", "the content stops where the ad starts")
    assert.lengthOf(starting[1]!.sets[0]!.ts, 1, "one ad segment as old as the content edge")
    const during = refreshed(76, 106)
    assert.deepStrictEqual(during.map(({ id, start }) => [id, start]), [["0", 0], ["100000-ad0", 100]])
    assert.lengthOf(during[1]!.sets[0]!.ts, 3)
    const after = refreshed(80, 110)
    assert.deepStrictEqual(after.map(({ id, start }) => [id, start]), [["0", 0], ["100000-ad0", 100], ["0-106000", 106]])
    for (const set of after[2]!.sets) assert.deepStrictEqual([set.offset, set.ts[0]], [106 * set.timescale, 106 * set.timescale], `${set.kind} returns on its own sample time`)
    assert.deepStrictEqual(after[1]!.sets, during[1]!.sets, "a refresh never rewrites a listed Period")
    const aired = refreshed(110, 140)
    assert.deepStrictEqual(aired.map(({ id }) => id), ["0-106000"], "a break behind the window leaves with the content before it")
  })

  it("plays the content in place of a break the MPD cannot carry, and says why", () => {
    const index = indexOf(0, 30)
    const untimed = new Map(["v0", "a0"].map((rendition) => [rendition, [plannedOf(10, 0, adOf("mid", rendition, 1, { timeline: null }))]]))
    const cases: ReadonlyArray<readonly [ReturnType<typeof servableMpdOf>, string]> = [
      [servableMpdOf(untimed, index, 0, VOD), "states no sample timeline"],
      [servableMpdOf(new Map([["v0", decided([{ at: 10, duration: 0, name: "mid", count: 1 }]).get("v0")!]]), index, 0, VOD), "has no ad for a0"],
      [servableMpdOf(decided([{ at: 10, duration: 0, name: "mid", count: 1 }]), index, 0, LIVE), "inserts into a live stream"],
      [servableMpdOf(decided([{ at: 10, duration: 6, name: "short", count: 2 }]), index, 0, VOD), "short of the 6 s it replaces"]
    ]
    const plain = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
    for (const [{ refusals, served }, why] of cases) {
      assert.lengthOf(served, 0, why)
      assert.include(refusals.join("; "), why)
      assert.strictEqual(serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, breaks: served })), plain, why)
    }
  })

  it("plays an encrypted finished stream's ads in clear Periods between protected content, on the clear MPD's timings", () => {
    const index = indexOf(0, 30)
    const { refusals, served } = servableMpdOf(decided([
      { at: 0, duration: 0, name: "pre", count: 2 },
      { at: 10, duration: 0, name: "mid", count: 3 }
    ]), index, 0, VOD)
    assert.deepStrictEqual(refusals, [])
    const clear = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, breaks: served }))
    const encrypted = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, breaks: served, protection: PROTECTION }))
    assert.deepStrictEqual(periodsIn(encrypted), periodsIn(clear))
    assert.deepStrictEqual([...periodTextsOf(encrypted).keys()], ["0-ad0", "0", "10000-ad0", "0-10000"])
    assert.isNull(protectionAcross(encrypted), encrypted)
    assert.strictEqual(encrypted.match(/<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/g)?.length, 4, "video and audio of both content Periods")
  })

  it("plays an encrypted live stream's avail as a clear ad Period, every refresh signalling only the content", () => {
    const epoch = AST / 1000
    const plans = decided([{ at: epoch + 100, duration: 6, name: "spot", count: 3 }])
    for (const [from, to] of [[72, 102], [76, 106], [80, 110]] as const) {
      const index = indexOf(from, to)
      const { served } = servableMpdOf(plans, index, epoch, LIVE)
      const encrypted = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, breaks: served, protection: PROTECTION }))
      assert.deepStrictEqual(periodsIn(encrypted), periodsIn(serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, breaks: served }))), `${from}-${to}`)
      assert.include([...periodTextsOf(encrypted).keys()], "100000-ad0")
      assert.isNull(protectionAcross(encrypted), encrypted)
    }
  })

  it("splices an avail into a low-latency MPD as a complete ad Period, the content around it chunked", () => {
    const epoch = AST / 1000
    const plans = decided([{ at: epoch + 100, duration: 6, name: "spot", count: 3 }])
    const refreshed = (from: number, to: number) => {
      const index = indexOf(from, to)
      const { refusals, served } = servableMpdOf(plans, index, epoch, LIVE)
      assert.deepStrictEqual(refusals, [])
      return serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, lowLatency: { partTarget: 0.5 }, breaks: served }))
    }
    const lastOf = (mpd: string, id: string) => {
      const video = periodsIn(mpd).find((period) => period.id === id)!.sets.find(({ kind }) => kind === "video")!
      return video.ts.at(-1)! / video.timescale
    }
    const growing = refreshed(70, 98)
    assert.deepStrictEqual(periodsIn(growing).map(({ id }) => id), ["0"])
    assert.strictEqual(lastOf(growing, "0"), 98, "the segment being written before the ad is listed, as at any edge")
    const edged = refreshed(72, 100)
    assert.deepStrictEqual(periodsIn(edged).map(({ id }) => id), ["0", "100000-ad0"])
    assert.strictEqual(lastOf(edged, "0"), 98, "nothing of the avail's own seconds is listed as content")
    assert.strictEqual(lastOf(edged, "100000-ad0"), 0, "the ad lists the segment in the slot of the one being written, as the content would")
    const during = refreshed(76, 106)
    const after = refreshed(80, 110)
    const [duringAd, afterAd] = [during, after].map((mpd) => periodTextsOf(mpd).get("100000-ad0")!)
    assert.strictEqual(afterAd, duringAd, "a refresh never rewrites the ad Period")
    assert.match(duringAd!, /<SegmentTemplate media="https:\/\/origin\.example\/spot\/v0\/\$Number\$\.m4s\?sessionId=viewer"[^>]* availabilityTimeOffset="1\.5"/, "the content's offset, over the ad's own numbered URLs")
    assert.notInclude(duringAd!, "availabilityTimeComplete", "its segments are whole files")
    assert.lengthOf(periodsIn(during).find(({ id }) => id === "100000-ad0")!.sets[0]!.ts, 3)
    assert.deepStrictEqual(periodsIn(during).map(({ id }) => id), ["0", "100000-ad0", "0-106000"], "the content resumes listed by the segment being written")
    assert.strictEqual(lastOf(during, "0-106000"), 106)
    const resumed = periodTextsOf(after).get("0-106000")!
    assert.include(resumed, 'availabilityTimeComplete="false"')
    assert.match(resumed, /availabilityTimeOffset="1\.5"/)
    assert.strictEqual(lastOf(after, "0-106000"), 110, "the content resumed lists its growing segment again")
  })

  it("lists a low-latency MPD's ad whose URLs are no numbered pattern, available as each segment ends", () => {
    const epoch = AST / 1000
    const signed = (rendition: string) => adOf("spot", rendition, 3, {
      segments: ["a", "b", "c"].map((name) => ({ uri: `https://origin.example/spot/${rendition}/${name}.m4s?sessionId=viewer`, seconds: 2 }))
    })
    const plans = new Map(["v0", "a0"].map((rendition) => [rendition, [plannedOf(epoch + 100, 6, signed(rendition))]]))
    const index = indexOf(80, 110)
    const mpd = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, lowLatency: { partTarget: 0.5 }, breaks: servableMpdOf(plans, index, epoch, LIVE).served }))
    const ad = periodTextsOf(mpd).get("100000-ad0")!
    assert.include(ad, "<SegmentList")
    assert.notMatch(ad, /availabilityTime/)
  })

  it("lists the growing segment a splice-out cuts, as a piece keeps any segment it overlaps", () => {
    const epoch = AST / 1000
    const index = indexOf(72, 100)
    const { served } = servableMpdOf(decided([{ at: epoch + 101, duration: 5, name: "spot", count: 3 }]), index, epoch, LIVE)
    const mpd = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, lowLatency: { partTarget: 0.5 }, breaks: served }))
    const video = periodsIn(mpd).find(({ id }) => id === "0")!.sets.find(({ kind }) => kind === "video")!
    assert.strictEqual(video.ts.at(-1)! / video.timescale, 100, "the segment being written from 100 s, which the Period ends at 101 s")
  })

  it("carries the breaks it can and leaves out one overlapping a break before it", () => {
    const { refusals, served } = servableMpdOf(decided([
      { at: 10, duration: 6, name: "one", count: 3 },
      { at: 12, duration: 6, name: "two", count: 3 }
    ]), indexOf(0, 30), 0, VOD)
    assert.deepStrictEqual(served.map(({ at }) => at), [10])
    assert.include(refusals.join(), "the break at 12 s overlaps a break before it")
  })
})
