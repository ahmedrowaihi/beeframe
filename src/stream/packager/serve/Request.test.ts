import { assert, describe, it } from "vitest"
import { requestedFileOf } from "./Route.ts"
import type { FilterSpec } from "beeframe/ladder/Ladder"
import { DRM_SETTINGS_PARAM, requestHeadersOf, PLAYER_PARAM_PREFIX, PLAYER_PARAMS_MAX, selectionOf, SESSION_MAX, SESSION_PARAM, sessionCarried, timeShiftQueryOf, WHOLE_STREAM } from "./Request.ts"

const HEIGHT: FilterSpec = { height: [[0, 360]] }

const selected = (path: string, filter?: FilterSpec, now: number | null = null) => selectionOf(path, requestedFileOf(path, false)!, filter, now)

describe("selectionOf", () => {
  it("carries the filter it is given and reads a window from the query", () => {
    assert.deepStrictEqual(selected("master.m3u8"), { selection: WHOLE_STREAM })
    assert.deepStrictEqual(selected("master.m3u8", HEIGHT), { selection: { filter: HEIGHT, window: null, manifestSeconds: null, delaySeconds: null, clipStart: null, session: null, playerParams: {}, excludeSessionKeys: false } })
    assert.deepStrictEqual(selected("manifest.mpd?start=10&end=40"), { selection: { filter: undefined, window: { start: 10, end: 40 } , manifestSeconds: null, delaySeconds: null, clipStart: null, session: null, playerParams: {}, excludeSessionKeys: false } })
    assert.deepStrictEqual(selected("v0/index.m3u8?start=10"), { selection: { filter: undefined, window: { start: 10, end: Number.POSITIVE_INFINITY } , manifestSeconds: null, delaySeconds: null, clipStart: null, session: null, playerParams: {}, excludeSessionKeys: false } })
    assert.include(selected("v0/7.m4s?start=10").error, "not on a segment request")
    assert.deepStrictEqual(selected("v0/7.m4s?token=abc"), { selection: WHOLE_STREAM })
  })

  it("reads the viewer's session off any request, and refuses it twice", () => {
    assert.strictEqual(selected(`v0/7.m4s?${SESSION_PARAM}=s-1`).selection?.session, "s-1")
    assert.strictEqual(selected(`master.m3u8?${SESSION_PARAM}=`).selection?.session, null)
    assert.include(selected(`master.m3u8?${SESSION_PARAM}=a&${SESSION_PARAM}=b`).error, "more than once")
  })

  it("reads aws.drmsettings's exclude_session_keys, bare or as true or false, and refuses any other setting or a second query", () => {
    const excluded = (query: string) => selected(`master.m3u8?${DRM_SETTINGS_PARAM}=${encodeURIComponent(query)}`).selection?.excludeSessionKeys
    assert.isTrue(excluded("exclude_session_keys"))
    assert.isTrue(excluded("EXCLUDE_SESSION_KEYS:true"))
    assert.isFalse(excluded("exclude_session_keys:false"))
    assert.isFalse(selected("master.m3u8").selection?.excludeSessionKeys)
    assert.include(selected(`master.m3u8?${DRM_SETTINGS_PARAM}=excludesessionkeys`).error, "exclude_session_keys")
    assert.include(selected(`master.m3u8?${DRM_SETTINGS_PARAM}=exclude_session_keys:yes`).error, "exclude_session_keys")
    assert.include(selected(`master.m3u8?${DRM_SETTINGS_PARAM}=exclude_session_keys&${DRM_SETTINGS_PARAM}=exclude_session_keys`).error, "more than once")
  })

  it("refuses a window that is not one", () => {
    for (const query of ["start=40&end=10", "start=-1", "start=abc", "end=0"]) {
      assert.include(selected(`manifest.mpd?${query}`).error, "0 <= start < end", query)
    }
  })

  it("reads a negative bound of a live stream as seconds before now, and a finished stream refuses it", () => {
    const now = 1_800_000_000
    assert.deepStrictEqual(selected("manifest.mpd?start=-3600", undefined, now).selection?.window, { start: now - 3600, end: Number.POSITIVE_INFINITY })
    assert.deepStrictEqual(selected("v0/index.m3u8?start=-3600&end=-1800", undefined, now).selection?.window, { start: now - 3600, end: now - 1800 })
    assert.deepStrictEqual(selected(`master.m3u8?aws.manifestsettings=start:-60`, undefined, now).selection?.window, { start: now - 60, end: Number.POSITIVE_INFINITY })
    assert.include(selected("manifest.mpd?start=-3600&end=-7200", undefined, now).error, "0 <= start < end")
    assert.include(selected("manifest.mpd?start=-3600").error, "0 <= start < end")
  })
})

describe("aws.manifestsettings", () => {
  const settings = (path: string) => {
    const { selection, error } = selected(path)
    return selection === undefined ? error : { window: selection.window, manifestSeconds: selection.manifestSeconds, delaySeconds: selection.delaySeconds, clipStart: selection.clipStart }
  }

  it("reads every MediaPackage time-shift setting, joined by ';', its name in any case", () => {
    assert.deepStrictEqual(settings("manifest.mpd?aws.manifestsettings=start:1732285823;end:1732300175"), { window: { start: 1732285823, end: 1732300175 }, manifestSeconds: null, delaySeconds: null, clipStart: null })
    assert.deepStrictEqual(settings("v0/index.m3u8?aws.manifestsettings=manifest_window_seconds%3A30%3BTIME_DELAY%3A10"), { window: null, manifestSeconds: 30, delaySeconds: 10, clipStart: null })
    assert.deepStrictEqual(settings("master.m3u8?aws.manifestsettings=clip_start_time:1720246778"), { window: null, manifestSeconds: null, delaySeconds: null, clipStart: 1720246778 })
  })

  it("takes ISO 8601 times wherever it takes epoch seconds, a '+' sent unencoded among them", () => {
    assert.deepStrictEqual(selected("v0/index.m3u8?start=2025-02-03T17:08:49Z&end=2025-02-03T17%3A09%3A49Z").selection?.window, { start: 1738602529, end: 1738602589 })
    assert.deepStrictEqual(selected("manifest.mpd?aws.manifestsettings=start:2017-08-18T21:18:54%2B08:00").selection?.window, { start: 1503062334, end: Number.POSITIVE_INFINITY })
    assert.deepStrictEqual(selected("manifest.mpd?start=2017-08-18T21:18:54+08:00").selection?.window, { start: 1503062334, end: Number.POSITIVE_INFINITY })
    assert.include(settings("manifest.mpd?start=2017-08-18"), "0 <= start < end")
  })

  it("refuses what MediaPackage refuses: a setting it does not name, a bound given twice, a clip beside a range, a negative delay", () => {
    assert.include(settings("manifest.mpd?aws.manifestsettings=bogus:2"), "takes")
    assert.include(settings("manifest.mpd?aws.manifestsettings=start:10&start=10"), "more than once")
    assert.include(settings("manifest.mpd?aws.manifestsettings=time_delay:1;time_delay:2"), "more than once")
    assert.include(settings("manifest.mpd?aws.manifestsettings=clip_start_time:10&end=40"), "clip_start_time")
    assert.include(settings("manifest.mpd?aws.manifestsettings=time_delay:-1"), "time_delay")
    assert.include(settings("manifest.mpd?aws.manifestsettings=manifest_window_seconds:0"), "manifest_window_seconds")
  })

  it("is carried onto the playlists a master lists, as it reads back", () => {
    for (const query of ["aws.manifestsettings=time_delay:10;manifest_window_seconds:30&start=20&end=50", "aws.manifestsettings=clip_start_time:2025-02-03T17:08:49Z", "start=20"]) {
      const { selection } = selected(`master.m3u8?${query}`)
      assert.deepStrictEqual(selected(`v0/index.m3u8?${timeShiftQueryOf(selection!)}`).selection, selection, query)
    }
    assert.strictEqual(timeShiftQueryOf(WHOLE_STREAM), "")
  })
})

describe("player params", () => {
  it("reads each playerParams.<name> off the query, bounded, and refuses a name or value that is not one", () => {
    assert.deepStrictEqual(selected(`master.m3u8?${PLAYER_PARAM_PREFIX}genre=drama&${PLAYER_PARAM_PREFIX}device=tv&other=1`).selection?.playerParams, { genre: "drama", device: "tv" })
    const many = Array.from({ length: PLAYER_PARAMS_MAX + 1 }, (_, at) => `${PLAYER_PARAM_PREFIX}p${at}=1`).join("&")
    assert.include(selected(`master.m3u8?${many}`).error, `at most ${PLAYER_PARAMS_MAX}`)
    assert.isDefined(selected(`master.m3u8?${PLAYER_PARAM_PREFIX}=x`).error)
    assert.isDefined(selected(`master.m3u8?${PLAYER_PARAM_PREFIX}a%20b=x`).error)
  })

  it("carries them with the session onto every URI a master lists", () => {
    assert.strictEqual(sessionCarried("#EXTM3U\nv0/index.m3u8", "s", { genre: "drama & news" }), `#EXTM3U\nv0/index.m3u8?${SESSION_PARAM}=s&${PLAYER_PARAM_PREFIX}genre=drama%20%26%20news`)
  })
})

describe("sessionCarried", () => {
  it("puts the session on every URI a master lists, as a line or an attribute, beside a query already there", () => {
    const master = [
      "#EXTM3U",
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a0",URI="a0/index.m3u8",DEFAULT=YES`,
      `#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="audio"`,
      "v0/index.m3u8?start=2",
      ""
    ].join("\r\n")
    assert.strictEqual(sessionCarried(master, "a b", {}), [
      "#EXTM3U",
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a0",URI="a0/index.m3u8?sessionId=a%20b",DEFAULT=YES`,
      `#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="audio"`,
      "v0/index.m3u8?start=2&sessionId=a%20b",
      ""
    ].join("\r\n"))
  })
})

describe("requestHeadersOf", () => {
  it("takes the conditional, the range and who the viewer is out of a request's headers", () => {
    const headers = {
      "if-none-match": `"abc"`,
      range: "bytes=0-9",
      "if-range": `"abc"`,
      origin: "https://player.example",
      cookie: "x",
      "user-agent": "Player/1",
      "x-forwarded-for": "203.0.113.7, 10.0.0.1",
      referer: "https://site.test/",
      "accept-language": "ar"
    }
    assert.deepStrictEqual(requestHeadersOf(headers), { ifNoneMatch: `"abc"`, range: "bytes=0-9", ifRange: `"abc"`, userAgent: "Player/1", forwardedFor: "203.0.113.7", referer: "https://site.test/", acceptLanguage: "ar" })
    assert.deepStrictEqual(requestHeadersOf({}), { ifNoneMatch: undefined, range: undefined, ifRange: undefined, userAgent: undefined, forwardedFor: undefined, referer: undefined, acceptLanguage: undefined })
  })
})

describe("selectionOf sessions", () => {
  const session = (value: string) => {
    const path = `master.m3u8?${SESSION_PARAM}=${encodeURIComponent(value)}`
    return selectionOf(path, requestedFileOf(path, false)!, undefined, null).selection?.session
  }

  it("treats a session past SESSION_MAX or with a control character as absent", () => {
    assert.strictEqual(session("a".repeat(SESSION_MAX)), "a".repeat(SESSION_MAX))
    assert.isNull(session("a".repeat(SESSION_MAX + 1)))
    assert.isNull(session("a\nb"))
    assert.isNull(session("a\u0085b"))
  })
})
