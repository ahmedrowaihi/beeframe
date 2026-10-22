import { assert, describe, it, vi } from "vitest"
import { text } from "./fixtures/Ts.ts"
import { ran, type TestClock, testClock } from "beeframe/gen/Testing"
import type { BreakPlan } from "beeframe/breaks/Plan"
import { BreaksUnavailable, NO_BREAKS, type PlannedBreak } from "./Breaks.ts"
import { readFileSync } from "node:fs"
import { serve, SERVE_DEFAULTS } from "./Serve.ts"
import { fixture, heldFetch, type Origin, responseOf, uriLines, within } from "./fixtures/Served.ts"
import type { Subtitles } from "./Subtitles.ts"
import { type Stream, streamsOf } from "./Stream.ts"

/** A fixed URL and validator, so the stream's identity — and the address pinned below — never moves with a checkout. */
const files = ["https://store.example/clear.mp4"]
const held = { bytes: new Uint8Array(readFileSync(new URL(fixture("cmaf-video-sidx.mp4")))), etag: `"clear"` }

/** `null` states no `breaks` at all, which is every stream that never had ads. */
const originWith = (breaks: NonNullable<Stream["breaks"]> | null) =>
  serve({
    ...SERVE_DEFAULTS,
    fetch: heldFetch(() => held),
    streamOf: streamsOf({ clear: breaks === null ? { source: { files } } : { source: { files }, breaks } })
  })

const media = (origin: Origin) => responseOf(origin, "clear", "v0/index.m3u8")

const mpdOf = (origin: Origin) => responseOf(origin, "clear", "manifest.mpd")

/** What the origin warns of while `read` runs. */
const warnedDuring = async <A>(read: () => Promise<A>) => {
  const logged: Array<string> = []
  const spied = vi.spyOn(console, "warn").mockImplementation((...parts: Array<unknown>) => void logged.push(parts.map(String).join(" ")))
  try {
    return { result: await read(), logged }
  } finally {
    spied.mockRestore()
  }
}

const planned = (
  at: number,
  asset: string,
  over: Partial<BreakPlan> = {}
): PlannedBreak => ({
  asset,
  plan: {
    at,
    every: null,
    duration: 0,
    delivery: "interstitial",
    signal: "none",
    scte35: { command: "time_signal", hls: [] },
    ...over
  }
})

const ONE = planned(4, "https://ads.example/one/index.m3u8")

describe("a finished stream's ad breaks", () => {
  // The etag is pinned rather than compared to itself: the digest of `content variant kind rendition window filter stated guard`
  // with nothing appended for the breaks, so a CDN holding an ad-free manifest goes on holding it.
  it("is byte-identical and addressed identically with no ad decision stated and with one that decides none", async () => {
    const bare = await within(originWith(null), media)
    const none = await within(originWith(() => NO_BREAKS), media)
    assert.deepStrictEqual(none.body, bare.body)
    assert.strictEqual(none.headers.etag, bare.headers.etag)
    assert.notInclude(text(bare.body), "EXT-X-DATERANGE")
    assert.strictEqual(none.headers.etag, '"13c056b45e7c5871d4da17f42ba3fe02cc0843d48ec799a30abe55215448cae8"')
  })

  // docs/findings.md: a DATERANGE above #EXTM3U cost 19 shaka HLS_PLAYLIST_HEADER_MISSING errors.
  it("announces one as an HLS Interstitial the player fetches itself, with no ad bytes served from here", () =>
    within(originWith(() => [ONE]), async (origin) => {
      const media = await responseOf(origin, "clear", "v0/index.m3u8")
      const playlist = text(media.body)
      assert.strictEqual(media.status, 200, playlist)
      const range = playlist.split("\n").find((line) => line.startsWith("#EXT-X-DATERANGE:"))
      assert.isDefined(range, playlist)
      assert.include(range!, 'CLASS="com.apple.hls.interstitial"')
      assert.include(range!, 'X-ASSET-URI="https://ads.example/one/index.m3u8"')
      assert.include(range!, "X-RESUME-OFFSET=0", "an inserted break replaces none of the content")
      assert.notInclude(range!, "X-PLAYOUT-LIMIT", "an inserted break has no replaced seconds to bound its asset to")
      assert.notInclude(range!, "X-ASSET-LIST")
      assert.notInclude(range!, "DURATION=", "a break replacing none of the primary timeline contradicts a zero resume offset with a DURATION")
      assert.isBelow(playlist.indexOf("#EXTM3U"), playlist.indexOf("#EXT-X-DATERANGE"))
      assert.include(playlist, "#EXT-X-PROGRAM-DATE-TIME:1970-01-01T00:00:00.000Z", "an undated VOD playlist is dated so START-DATE resolves")
      assert.notInclude(playlist, "~interstitial")
    }))

  it("names an asset list instead, never both", () =>
    within(originWith(() => [planned(4, "https://ads.example/list/assets.json", { delivery: "interstitial-list" })]), async (origin) => {
      const playlist = text((await media(origin)).body)
      assert.include(playlist, 'X-ASSET-LIST="https://ads.example/list/assets.json"')
      assert.notInclude(playlist, "X-ASSET-URI")
    }))

  it("addresses a changed plan as a new document, so a CDN never serves the old one for it", () => {
    let plans: ReadonlyArray<PlannedBreak> = [ONE]
    return within(originWith(() => plans), async (origin) => {
      const first = await media(origin)
      plans = [planned(4, "https://ads.example/two/index.m3u8")]
      const second = await media(origin)
      assert.include(text(first.body), "one/index.m3u8")
      assert.include(text(second.body), "two/index.m3u8")
      assert.notInclude(text(second.body), "one/index.m3u8")
      assert.notStrictEqual(second.headers.etag, first.headers.etag)
      const again = await responseOf(origin, "clear", "v0/index.m3u8", { "if-none-match": first.headers.etag! })
      assert.strictEqual(again.status, 200, "a conditional request carrying the old plan's etag gets the whole document")
      assert.include(text(again.body), "two/index.m3u8")
    })
  })

  it("serves the content without ads when the decision cannot be reached, and never a 502", async () => {
    const bare = await within(originWith(null), media)
    const down = await within(originWith(() => Promise.reject(new BreaksUnavailable({ error: "ad server timed out" }))), media)
    assert.strictEqual(down.status, 200)
    assert.deepStrictEqual(down.body, bare.body)
    const threw = await within(originWith(() => { throw new Error("the host's own client blew up") }), media)
    assert.strictEqual(threw.status, 200)
    assert.deepStrictEqual(threw.body, bare.body)
  })

  it("serves the content where a break cannot be honoured, logging why, and never a 5xx", async () => {
    const content = await within(originWith(null), media)
    for (const [refused, why] of [[planned(4, "ad", { delivery: "spliced" }), "spliced"], [planned(4, "ad", { every: 30 }), "repeats every 30 s"]] as const) {
      const { logged, result: served } = await warnedDuring(() => within(originWith(() => [refused]), media))
      assert.strictEqual(served.status, 200)
      assert.strictEqual(text(served.body), text(content.body))
      assert.isTrue(logged.some((line) => line.includes(why)), logged.join("\n"))
    }
  })

  it("announces the breaks it can beside one it cannot", async () => {
    const served = await within(originWith(() => [planned(1, "ad", { every: 30 }), ONE]), media)
    assert.strictEqual(served.status, 200)
    assert.strictEqual(text(served.body).match(/#EXT-X-DATERANGE/g)?.length, 1)
  })

  it("requests nothing of the ad decision for a master playlist, and an MPD asks once per rendition and carries no interstitial", () => {
    const requested: Array<string> = []
    return within(originWith(({ name, rendition }) => {
      requested.push(`${name} ${rendition}`)
      return [ONE]
    }), async (origin) => {
      const master = await responseOf(origin, "clear", "master.m3u8")
      assert.strictEqual(master.status, 200)
      assert.notInclude(text(master.body), "DATERANGE")
      assert.deepStrictEqual(requested, [])
      const mpd = await mpdOf(origin)
      assert.strictEqual(mpd.status, 200)
      assert.notInclude(text(mpd.body), "ads.example")
      assert.deepStrictEqual(requested, ["clear v0"])
      await media(origin)
      assert.deepStrictEqual(requested, ["clear v0", "clear v0"])
    })
  })
})

describe("an ad decision that is slow, fails or decides nothing", () => {
  const BOUND_MS = SERVE_DEFAULTS.decisionTimeoutSeconds * 1000
  const withDecision = (breaks: NonNullable<Stream["breaks"]>, clock: TestClock) =>
    serve({ ...SERVE_DEFAULTS, clock, fetch: heldFetch(() => held), streamOf: streamsOf({ clear: { source: { files }, breaks } }) })
  const bare = () => within(originWith(null), media)
  const SPLICED: PlannedBreak = {
    ...planned(2, "https://ads.example/one/index.m3u8", { delivery: "spliced", duration: 2 }),
    spliced: { map: "https://ads.example/one/init.mp4", segments: [{ uri: "https://ads.example/one/0.m4s", seconds: 2 }], codecs: null, timeline: null }
  }
  const failing = () => Promise.reject(new BreaksUnavailable({ error: "ad server responded 503" }))
  const never = () => new Promise<never>(() => {})
  const watchedClock = (): TestClock & { readonly nextSleep: () => Promise<void> } => {
    const clock = testClock(0)
    const asleep: Array<() => void> = []
    return {
      ...clock,
      *sleep(ms) {
        for (const each of asleep.splice(0)) each()
        yield* clock.sleep(ms)
      },
      nextSleep: () => new Promise((resolve) => asleep.push(resolve))
    }
  }
  const timedOut = async <A>(clock: ReturnType<typeof watchedClock>, served: Promise<A>) => {
    const sleeping = clock.nextSleep()
    let settled = false
    const done = served.finally(() => {
      settled = true
    })
    await sleeping
    await ran(clock.adjust(BOUND_MS - 1))
    assert.isFalse(settled, "the playlist was served before the bound passed")
    await ran(clock.adjust(1))
    return await done
  }
  const answering = (answers: Array<NonNullable<Stream["breaks"]>>, clock: TestClock) => withDecision((requested, signal) => answers.shift()!(requested, signal), clock)

  it("serves the content where a spliced break would have been once the decision outlasts the bound, and never later", async () => {
    const content = await bare()
    const stitched = await within(withDecision(() => [SPLICED], testClock(0)), media)
    assert.include(text(stitched.body), "https://ads.example/one/0.m4s", "the splice this case falls back from")
    let aborted = false
    const clock = watchedClock()
    const slow = await timedOut(clock, within(withDecision((_, signal) => {
      signal.addEventListener("abort", () => aborted = true)
      return never()
    }, clock), media))
    assert.isTrue(aborted, "the decision is told the origin stopped waiting")
    assert.strictEqual(slow.status, 200)
    assert.strictEqual(text(slow.body), text(content.body))
    assert.strictEqual(slow.headers.etag, content.headers.etag)
  })

  it("serves the content under an interstitial the decision is too slow to announce, so a refresh is never held past the bound", async () => {
    const content = await bare()
    const clock = watchedClock()
    const slow = await timedOut(clock, within(withDecision((_, signal) => new Promise((answered) => signal.addEventListener("abort", () => answered([ONE]))), clock), media))
    assert.strictEqual(text(slow.body), text(content.body))
  })

  it("logs a decision that fails and serves the content, never a 5xx", async () => {
    const content = await bare()
    const { logged, result: failed } = await warnedDuring(() => within(withDecision(failing, testClock(0)), media))
    assert.strictEqual(failed.status, 200)
    assert.deepStrictEqual(failed.body, content.body)
    assert.isTrue(logged.some((line) => line.includes("no ad decision")), logged.join("\n"))
  })

  it("serves the content and no break when the decision returns zero ads", async () => {
    const content = await bare()
    const none = await within(withDecision(() => [], testClock(0)), media)
    assert.deepStrictEqual(none.body, content.body)
    assert.strictEqual(none.headers.etag, content.headers.etag)
  })

  // RFC 8216bis 6.2.1: a refresh may not change a segment it already listed, so a break once listed stays listed.
  it("keeps serving the last decision for the same request when a later one fails or times out", () => {
    const clock = watchedClock()
    return within(answering([() => [SPLICED], failing, never, () => []], clock), async (origin) => {
      const first = await media(origin)
      const failed = await media(origin)
      const slow = await timedOut(clock, media(origin))
      const emptied = await media(origin)
      assert.include(text(first.body), "https://ads.example/one/0.m4s")
      assert.strictEqual(text(failed.body), text(first.body))
      assert.strictEqual(text(slow.body), text(first.body))
      assert.strictEqual(slow.headers.etag, first.headers.etag)
      assert.notInclude(text(emptied.body), "ads.example", "a decision that answers replaces the remembered one, zero ads included")
    })
  })

  it("serves a session's last decision after three hundred other sessions have been decided", () => {
    let down = false
    return within(withDecision(({ session }) => {
      if (down) return failing()
      return session === "first" ? [SPLICED] : NO_BREAKS
    }, testClock(0)), async (origin) => {
      const first = await responseOf(origin, "clear", "v0/index.m3u8?sessionId=first")
      for (let at = 0; at < 300; at++) await responseOf(origin, "clear", `v0/index.m3u8?sessionId=other-${at}`)
      down = true
      const failed = await responseOf(origin, "clear", "v0/index.m3u8?sessionId=first")
      assert.include(text(first.body), "https://ads.example/one/0.m4s")
      assert.strictEqual(text(failed.body), text(first.body))
    })
  })

  it("splices a break into an MPD as an ad Period, and serves the ad Periods it last carried when a later break cannot be", async () => {
    const plain = text((await within(originWith(null), mpdOf)).body)
    await within(answering([
      () => [{ ...SPLICED, spliced: { ...SPLICED.spliced!, codecs: "avc1.64000b", timeline: { timescale: 12_800, start: 0 } } }],
      () => [SPLICED]
    ], testClock(0)), async (origin) => {
      const first = text((await mpdOf(origin)).body)
      const untimed = text((await mpdOf(origin)).body)
      assert.include(first, '<Period id="2000-ad0"')
      assert.include(first, 'media="https://ads.example/one/0.m4s"')
      assert.strictEqual(untimed, first, "an ad stating no sample timeline is not carried, so the last ad Periods are")
      assert.notInclude(plain, "ads.example")
    })
  })

  it("remembers a decision per request, so another window is not served this one's breaks", () =>
    within(answering([() => [ONE], failing], testClock(0)), async (origin) => {
      assert.include(text((await media(origin)).body), "EXT-X-DATERANGE")
      assert.notInclude(text((await responseOf(origin, "clear", "v0/index.m3u8?start=0&end=4")).body), "EXT-X-DATERANGE")
    }))

  it("leaves every content segment listed under an interstitial, so a player whose asset list fails plays the content", async () => {
    const listed = (body: Uint8Array) => uriLines(text(body))
    const content = await bare()
    const announcedList = await within(withDecision(() => [planned(4, "https://ads.example/list/assets.json", { delivery: "interstitial-list" })], testClock(0)), media)
    assert.include(text(announcedList.body), "X-RESUME-OFFSET=0")
    assert.deepStrictEqual(listed(announcedList.body), listed(content.body))
  })

  it("serves an MPD the content beneath its breaks when the decision is too slow, held no longer than a media playlist", async () => {
    const plain = await within(originWith(null), mpdOf)
    const clock = watchedClock()
    const mpd = await timedOut(clock, within(withDecision(never, clock), mpdOf))
    assert.strictEqual(mpd.status, 200)
    assert.strictEqual(text(mpd.body), text(plain.body))
  })
})

describe("a finished stream's subtitles beside a spliced break", () => {
  const SPLICED: PlannedBreak = {
    ...planned(2, "https://ads.example/one/index.m3u8", { delivery: "spliced", duration: 2 }),
    spliced: { map: "https://ads.example/one/init.mp4", segments: [{ uri: "https://ads.example/one/0.m4s", seconds: 2 }], codecs: null, timeline: null }
  }
  const subtitles: Subtitles = { format: "webvtt", cues: [
    { identifier: "1", timestamp: 0.05, duration: 1.9, text: "before the break" },
    { identifier: "2", timestamp: 3.5, duration: 1, text: "across a boundary" },
    { identifier: "3", timestamp: 10.05, duration: 1.9, text: "after the break" },
    { identifier: "4", timestamp: 18.05, duration: 1.9, text: "near the end" }
  ], language: "eng", name: "English", kind: "subtitles" }
  const subtitled = (breaks: NonNullable<Stream["breaks"]> | null) =>
    serve({
      ...SERVE_DEFAULTS,
      fetch: heldFetch(() => held),
      streamOf: streamsOf({ clear: breaks === null ? { source: { files }, subtitles: [subtitles] } : { source: { files }, subtitles: [subtitles], breaks } })
    })
  const subtitlePlaylistOf = (origin: Origin) => responseOf(origin, "clear", "t0/index.m3u8")
  const segmentLinesOf = (playlist: string) =>
    playlist.split("\n").flatMap((line) => {
      if (/^#EXT(INF:|-X-DISCONTINUITY$|-X-GAP$)/.test(line)) return [line]
      if (line === "" || line.startsWith("#")) return []
      return [line.startsWith("https://") ? line : "own"]
    })

  it("lists the subtitle segments where the video's are, the ad's as gaps of its length, under the same discontinuities", () =>
    within(subtitled(() => [SPLICED]), async (origin) => {
      const video = text((await media(origin)).body)
      const subtitles = text((await subtitlePlaylistOf(origin)).body)
      assert.include(video, "https://ads.example/one/0.m4s", "the splice")
      assert.deepStrictEqual(segmentLinesOf(subtitles).filter((line) => line !== "#EXT-X-GAP"), segmentLinesOf(video))
      assert.include(subtitles, "#EXT-X-GAP\nhttps://ads.example/one/0.m4s")
      assert.notMatch(subtitles, /EXT-X-MAP|EXT-X-KEY/)
      for (const uri of subtitles.split("\n").filter((line) => line.endsWith(".vtt"))) {
        assert.strictEqual((await responseOf(origin, "clear", `t0/${uri}`)).status, 200, uri)
      }
    }))

  it("lists the subtitles in every content Period of an MPD split by an ad Period, each with the segments it presents", async () => {
    const mpd = text((await within(subtitled(() => [{ ...SPLICED, spliced: { ...SPLICED.spliced!, codecs: "avc1.64000b", timeline: { timescale: 12_800, start: 0 } } }]), mpdOf)).body)
    const periods = mpd.split("<Period ").slice(1)
    const content = periods.filter((period) => !/^id="[^"]*-ad/.test(period))
    assert.isAbove(periods.length, content.length, "an ad Period")
    assert.isAtLeast(content.length, 2, "content on both sides of it")
    const listed = content.map((period) => [...period.matchAll(/t0\/(\d+)\.vtt/g)].map(([, n]) => Number(n)))
    assert.isTrue(listed.every((each) => each.length > 0), "subtitles in every content Period")
    assert.deepStrictEqual(listed.flat(), [...new Set(listed.flat())], "each subtitle segment in one Period")
  })

  it("serves the subtitle playlist as it is when no break changes the video's", async () => {
    const bare = text((await within(subtitled(null), subtitlePlaylistOf)).body)
    const none = text((await within(subtitled(() => NO_BREAKS), subtitlePlaylistOf)).body)
    assert.strictEqual(none, bare)
    assert.notInclude(bare, "EXT-X-GAP")
  })
})
