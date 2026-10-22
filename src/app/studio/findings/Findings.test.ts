import { describe, expect, it } from "vitest"
import type { Fault } from "beeframe/spec/media/Spec"
import type { ServedRequest, TimelineEntry } from "beeframe/spec/sessions/Domain"
import { STATE } from "beeframe/spec/sessions/Domain"
import * as Findings from "./Findings.ts"
import { FRAMES_KEY } from "./Timeline.ts"

type Entry = TimelineEntry | { kind: "served"; at: number; request: ServedRequest }

/** What a deployment would supply, so each test below names only the option it is about. */
const RULES: Findings.RuleOptions = {
  windowMs: Findings.FINDINGS_WINDOW_MS,
  toleranceMs: Findings.FINDINGS_TOLERANCE_MS,
  frozenMs: Findings.FINDINGS_FROZEN_MS,
  format: null,
  faults: [],
  breaks: [],
  silenced: []
}

const findingsOf = (entries: ReadonlyArray<Entry>, options: Partial<Findings.RuleOptions> = {}) => {
  const requests: Array<ServedRequest> = []
  const timeline = entries.map((e): TimelineEntry =>
    e.kind === "served" ? { kind: "request", at: e.at, requestIndex: requests.push(e.request) - 1 } : e
  )
  return Findings.findingsOf(requests, timeline, { ...RULES, ...options })
}

const state = (at: number, s: keyof typeof STATE): TimelineEntry => ({ kind: "player", at, cmcd: { sta: STATE[s] } })
const error = (at: number, code: string): TimelineEntry => ({ kind: "player", at, cmcd: { e: "e", ec: [code] } })
const request = (at: number, file: string, over: Partial<ServedRequest> = {}): Entry => ({
  kind: "served",
  at,
  request: {
    at,
    handledMs: 1,
    upstreamMs: null,
    upstreamStatus: null,
    targetDuration: null, blocking: false, ended: false, cut: null, stitch: null,
    method: "GET",
    file,
    status: 200,
    bytes: 1000,
    range: null,
    faults: [], segment: /\.(m3u8|mpd)$|init/.test(file) ? {} : { video: 1 },
    cmcd: null,
    ...over
  }
})

const rules = (timeline: ReadonlyArray<Entry>) => findingsOf(timeline).map((f) => [f.rule, f.at])

describe("playing-without-segments", () => {
  const withBuffer = (bl: number, d?: number) => ({ cmcd: d === undefined ? { bl } : { bl, d } })

  it("fires when the gap exceeds reported buffer + duration + tolerance", () => {
    const findings = findingsOf([
      request(0, "seg1.m4s", withBuffer(4000, 4000)),
      state(0, "playing"),
      request(1000, "index.m3u8"),
      request(2000, "init-360p.mp4"),
      request(3000, "seg2.m4s", { status: 404 }),
      state(20_000, "ended")
    ])
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ rule: "playing-without-segments", at: 0 })
    expect(findings[0]?.claimed).toContain("4000ms of buffer")
    expect(findings[0]?.observed).toContain("20000ms")
  })

  it("fires at exactly the tolerance and not 1ms under it", () => {
    const timeline = (end: number) => [
      request(0, "seg1.m4s", withBuffer(6000, 2000)),
      state(0, "playing"),
      state(end, "ended")
    ]
    expect(rules(timeline(10_000))).toEqual([["playing-without-segments", 0]])
    expect(findingsOf(timeline(9999))).toEqual([])
    expect(findingsOf(timeline(10_000), { toleranceMs: 2001 })).toEqual([])
  })

  it("does not fire when a long gap is within the reported buffer", () => {
    expect(findingsOf([request(0, "seg1.m4s", withBuffer(50_000, 4000)), state(0, "playing"), state(40_000, "ended")]))
      .toEqual([])
  })

  it("does not fire when no request carried bl", () => {
    expect(
      findingsOf([
        request(0, "seg1.m4s", { cmcd: { d: 4000 } }),
        state(0, "playing"),
        request(5000, "seg2.m4s"),
        state(60_000, "ended")
      ])
    ).toEqual([])
    expect(findingsOf([state(0, "playing"), state(60_000, "ended")])).toEqual([])
  })

  it("uses the buffer from a request before the playing span started", () => {
    const timeline = (bl: number) => [
      request(0, "seg1.m4s", withBuffer(bl, 2000)),
      state(5000, "starting"),
      state(6000, "playing"),
      state(20_000, "ended")
    ]
    expect(rules(timeline(1000))).toEqual([["playing-without-segments", 6000]])
    expect(findingsOf(timeline(12_000))).toEqual([])
  })

  it("uses the most recent request at the gap start, not an earlier one", () => {
    expect(
      findingsOf([
        request(0, "seg1.m4s", withBuffer(2000, 2000)),
        state(0, "playing"),
        request(2000, "seg2.m4s", withBuffer(16_000, 2000)),
        state(20_000, "ended")
      ])
    ).toEqual([])
  })

  it("a failed request does not supply the buffer", () => {
    expect(
      rules([
        request(0, "seg1.m4s", withBuffer(1000)),
        state(0, "playing"),
        request(1000, "seg2.m4s", { status: 404, ...withBuffer(60_000) }),
        state(20_000, "ended")
      ])
    ).toEqual([["playing-without-segments", 0]])
  })
})

describe("fault-without-reaction", () => {
  it("fires when a faulted 404 is met with silence", () => {
    const findings = findingsOf([
      state(0, "playing"),
      request(1000, "seg3.m4s", { status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] }),
      request(3000, "seg4.m4s"),
      request(6000, "seg5.m4s"),
      request(11_000, "seg6.m4s")
    ])
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ rule: "fault-without-reaction", at: 1000 })
    expect(findings[0]?.observed).toContain("404")
    expect(findings[0]?.claimed).toBe("player reported no error, no state change and no retry within 10000ms")
  })

  it("judges every fault playback refuses with a status, an unavailable interstitial asset among them", () => {
    const asset = { kind: "interstitial-asset", status: 503 } as const
    expect(rules([
      state(0, "playing"),
      request(1000, "~interstitial/0/index.m3u8", { status: 503, faults: [asset], segment: {} }),
      request(11_000, "seg4.m4s")
    ])).toEqual([["fault-without-reaction", 1000]])
  })

  it("says only a retry could be seen when the player sent no event reports", () => {
    const findings = findingsOf([
      request(0, "seg2.m4s"),
      request(1000, "seg3.m4s", { status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] }),
      request(11_000, "seg4.m4s")
    ])
    expect(findings).toHaveLength(1)
    expect(findings[0]?.rule).toBe("fault-without-reaction")
    expect(findings[0]?.claimed).toContain("player sent no event reports (request-mode CMCD only)")
    expect(findings[0]?.claimed).not.toContain("reported no error")
  })

  it("does not fire when the player retries the same file", () => {
    expect(
      findingsOf([
        state(0, "playing"),
        request(1000, "seg3.m4s", { status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] }),
        request(1500, "seg3.m4s", { segment: { video: 3 } }),
        request(3000, "seg4.m4s")
      ])
    ).toEqual([])
  })

  it("does not fire when a request-mode player retries and then gives up", () => {
    const attempt = (at: number) => request(at, "segment-1-3.m4s", { status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] })
    expect(findingsOf([request(0, "segment-2-3.m4s"), attempt(100), attempt(200), attempt(1200), attempt(3200)]))
      .toEqual([])
  })

  it("with event reports, giving up silently after retries fires and counts the attempts", () => {
    const attempt = (at: number) => request(at, "seg3.m4s", { status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] })
    const findings = findingsOf([state(0, "playing"), attempt(1000), attempt(2000), attempt(4000), request(14_000, "seg4.m4s")])
    expect(findings.map((f) => [f.rule, f.at])).toEqual([["fault-without-reaction", 4000]])
    expect(findings[0]?.claimed).toContain("after 3 attempts")
  })

  it("does not fire when the player changes state or reports an error", () => {
    const faulted = request(1000, "seg3.m4s", { status: 500, faults: [{ kind: "status", status: 500, segment: 3, track: "video" }] })
    expect(findingsOf([state(0, "playing"), faulted, state(2000, "rebuffering"), request(3000, "seg4.m4s")]))
      .toEqual([])
    expect(findingsOf([state(0, "playing"), faulted, error(2000, "1001"), state(2001, "playing")])).toEqual([])
  })

  it("does not count a reaction that comes after the window", () => {
    expect(
      rules([
        state(0, "playing"),
        request(1000, "seg3.m4s", { status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] }),
        request(11_001, "seg3.m4s", { segment: { video: 3 } })
      ])
    ).toContainEqual(["fault-without-reaction", 1000])
  })

  it("does not judge a fault the recording ends within the window of", () => {
    const faulted = (at: number) => request(at, "seg3.m4s", { status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] })
    expect(findingsOf([state(0, "playing"), faulted(1000), request(10_999, "seg4.m4s")])).toEqual([])
    expect(rules([state(0, "playing"), faulted(1000), request(11_000, "seg4.m4s")])).toEqual([["fault-without-reaction", 1000]])
  })

  it("an error or fatal state after a fault's first hit is the reaction to its later retries", () => {
    const attempt = (at: number) => request(at, "seg3.m4s", { status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] })
    const after = (alarm: TimelineEntry) => findingsOf([state(0, "playing"), attempt(1000), alarm, attempt(20_000), request(40_000, "seg4.m4s")])
    expect(after(error(2000, "1001"))).toEqual([])
    expect(after(state(2000, "fatal"))).toEqual([])
    expect(findingsOf([state(0, "playing"), error(500, "1001"), attempt(1000), request(40_000, "seg4.m4s")]).map((f) => f.rule))
      .toEqual(["fault-without-reaction"])
  })

  const missing = (segment: number) => ({ kind: "status", status: 404, segment, track: "video" }) as const

  it("a retry of the segment on another rendition, or a later response for it there, is a reaction without CMCD", () => {
    const apple = findingsOf([
      request(0, "~6577875823/main.mp4", { range: "bytes=555371-837702", segment: { video: 3 } }),
      request(1000, "~6577875823/main.mp4", { range: "bytes=837703-1113059", status: 404, faults: [missing(4)], segment: { video: 4 } }),
      request(1006, "~c4f26d2af7/main.mp4", { range: "bytes=720-541201" }),
      request(1800, "~5f830f3adb/prog_index.m3u8"),
      request(2200, "~3877666da0/main.mp4", { range: "bytes=2485311-3313054", status: 404, faults: [missing(4)], segment: { video: 4 } }),
      request(20_000, "~f6238c1bc7/main.mp4", { range: "bytes=1437656-1725071" })
    ])
    const usp = findingsOf([
      request(0, "~2bc41d33ed/audio_eng=128000-video=1000000-931986147.ts", { status: 404, faults: [missing(316)], segment: { video: 316, audio: 316 } }),
      request(5, "~1498515070/audio_eng=64000-video=500000.m3u8"),
      request(1040, "~2bc41d33ed/audio_eng=64000-video=500000-931986147.ts", { status: 404, faults: [missing(316)], segment: { video: 316, audio: 316 } }),
      request(1049, "~1498515070/audio_eng=128000.m3u8"),
      request(1395, "~2bc41d33ed/audio_eng=128000-931986147.ts", { segment: { audio: 316 } }),
      request(20_000, "~2bc41d33ed/audio_eng=128000-931986160.ts", { segment: { audio: 329 } })
    ])
    const switched = findingsOf([
      request(0, "~hi/v-316.ts", { status: 404, faults: [missing(316)], segment: { video: 316, audio: 316 } }),
      request(1395, "~audio/a-316.ts", { segment: { audio: 316 } }),
      request(20_000, "~audio/a-329.ts", { segment: { audio: 329 } })
    ])
    expect([...apple, ...usp, ...switched]).toEqual([])
  })

  it("a fault no request for its segment follows is flagged once the recording passes its window", () => {
    expect(
      rules([
        request(0, "~hi/v-3.m4s", { segment: { video: 3 } }),
        request(1000, "~hi/v-4.m4s", { status: 404, faults: [missing(4)], segment: { video: 4 } }),
        request(3000, "~lo/v-5.m4s", { segment: { video: 5 } }),
        request(3100, "~audio/a-4.m4s", { segment: { audio: 4 } }),
        request(12_000, "~lo/v-6.m4s", { segment: { video: 6 } })
      ])
    ).toEqual([["fault-without-reaction", 1000]])
  })

  it("ignores errors that were not injected", () => {
    expect(findingsOf([state(0, "playing"), request(1000, "seg3.m4s", { status: 404 }), request(3000, "seg4.m4s")]))
      .toEqual([])
  })
})

describe("fault-never-fired", () => {
  const faults = [
    { kind: "status", status: 503, segment: 15, track: "video" },
    { kind: "delay", ms: 100, segment: 2, track: "audio" },
    { kind: "delay", ms: 100, track: "video" }
  ] as const

  it("names a segment fault no served request carried, at the end of the recording", () => {
    const findings = findingsOf([request(0, "seg1.m4s"), request(9000, "seg4.m4s")], { faults })
    expect(findings.map((f) => [f.rule, f.at, f.claimed])).toEqual([
      ["fault-never-fired", 9000, "scenario set a status fault on video segment 15"],
      ["fault-never-fired", 9000, "scenario set a delay fault on audio segment 2"],
      ["fault-never-fired", 9000, "scenario set a delay fault on video"]
    ])
  })

  it("names a playlist fault no served playlist carried", () => {
    const stale = { kind: "stale-playlist", segment: 238, seconds: 20, track: "video" } as const
    const loads = [request(0, "master.mpd"), request(166, "~k/v/465992916.m4s", { segment: { video: 1 } }), request(2233, "master.mpd")]
    expect(findingsOf(loads, { faults: [stale] }).map((f) => [f.rule, f.at, f.claimed])).toEqual([
      ["fault-never-fired", 2233, "scenario set a stale-playlist fault on video segment 238"]
    ])
  })

  it("sees every fault one playlist response carried as fired, whatever its key order", () => {
    const shift = { kind: "sequence-shift", segment: 1, by: 3, track: "video" } as const
    const extinf = { kind: "extinf", factor: 2, track: "video" } as const
    const missing = { kind: "missing-segment", segment: 2, track: "video" } as const
    const served = [request(0, "~k/index.m3u8", { faults: [shift, extinf] }), request(10, "s2.ts", { status: 404, faults: [{ track: "video", segment: 2, kind: "missing-segment" }] })]
    expect(findingsOf(served, { faults: [extinf, shift, missing] })).toEqual([])
  })

  it("is quiet once a request carried a fault on that segment, or before anything was played", () => {
    const hit = request(0, "a2.m4s", { faults: [{ kind: "delay", ms: 100, segment: 2, track: "audio" }] })
    const status = request(10, "v15.m4s", { status: 503, faults: [faults[0]!, faults[2]] })
    expect(findingsOf([hit, status, request(1, "v15.m4s")], { faults }).map((f) => f.rule)).toEqual([])
    expect(findingsOf([], { faults })).toEqual([])
  })
})

describe("error-without-delivery-cause", () => {
  it("fires when every recent request succeeded", () => {
    expect(
      rules([
        state(0, "playing"),
        request(1000, "seg1.m4s"),
        request(4000, "seg2.m4s", { status: 206 }),
        error(5000, "3016")
      ])
    ).toEqual([["error-without-delivery-cause", 5000]])
  })

  it("does not fire when a request in the window failed", () => {
    expect(
      findingsOf([
        state(0, "playing"),
        request(1000, "seg1.m4s"),
        request(4000, "seg2.m4s", { status: 503 }),
        error(5000, "1001"),
        state(5001, "fatal")
      ])
    ).toEqual([])
  })

  it("does not fire when a fault shaped a response in the window", () => {
    const extinf = { kind: "extinf", factor: 2, track: "video" } as const
    expect(rules([state(0, "playing"), request(1000, "~k/index.m3u8", { faults: [extinf] }), request(4000, "seg2.m4s"), error(5000, "unspecified")]))
      .toEqual([])
    const truncate = { kind: "truncate", segment: 1, track: "video" } as const
    expect(rules([state(0, "playing"), request(1000, "seg1.m4s", { faults: [truncate] }), error(5000, "3016")])).toEqual([])
  })

  it("blames the player for no playlist fault the origin served", () => {
    const shaping: ReadonlyArray<Fault> = [
      { kind: "extinf", factor: 2, track: "video" },
      { kind: "sequence-shift", segment: 2, by: 3, track: "video" },
      { kind: "drop-segment", segment: 2, track: "video" },
      { kind: "hide-discontinuity", track: "video" },
      { kind: "stale-playlist", segment: 1, seconds: 10, track: "video" },
      { kind: "endlist-early", segment: 3, track: "video" },
      { kind: "endlist-remove", track: "video" },
      { kind: "missing-segment", segment: 3, track: "video" },
      { kind: "gap", segment: 3, track: "video" }
    ]
    for (const fault of shaping) {
      const found = rules([state(0, "playing"), request(1000, "~k/index.m3u8", { faults: [fault] }), error(5000, "unspecified")])
      expect(found, fault.kind).not.toContainEqual(["error-without-delivery-cause", 5000])
    }
  })

  it("does not fire when no request preceded the error within the window", () => {
    expect(
      findingsOf([request(0, "seg1.m4s"), state(1, "starting"), error(20_000, "3016"), state(20_001, "fatal")])
    ).toEqual([])
  })
})

describe("playlist faults", () => {
  const drop = { kind: "drop-segment", segment: 2, track: "video" } as const
  const gap = { kind: "gap", segment: 3, track: "video" } as const
  const missing = { kind: "missing-segment", segment: 3, track: "video" } as const

  it("a requested dropped or EXT-X-GAP segment is one finding per file; a missing segment is only a fault", () => {
    const findings = findingsOf([
      request(0, "~k/index.m3u8", { faults: [drop] }),
      request(0, "s2.ts", { faults: [drop] }),
      request(500, "s2.ts", { faults: [drop] }),
      request(1000, "s3.ts", { status: 404, faults: [gap] }),
      request(1100, "s4.ts", { status: 404, faults: [missing] }),
      request(1200, "s4.ts", { status: 404, faults: [missing] })
    ])
    expect(findings.map((f) => [f.rule, f.at])).toEqual([["dropped-segment-requested", 0], ["gap-segment-requested", 1000]])
    expect(findings[0]?.claimed).toBe("player requested s2.ts 2 times")
  })

  it("a skipped gap is not a fault without reaction; a missing segment still is", () => {
    expect(rules([request(0, "s3.ts", { status: 404, faults: [gap] }), request(3000, "s4.ts")])).toEqual([["gap-segment-requested", 0]])
    expect(rules([request(0, "s3.ts", { status: 404, faults: [missing] }), request(10_000, "s4.ts")])).toEqual([["fault-without-reaction", 0]])
  })

  it("reloads of an unchanged playlist sooner than half a target duration or later than 1.5 are findings", () => {
    const stale = { kind: "stale-playlist", segment: 1, seconds: 10, track: "video" } as const
    const reload = (at: number, fault: typeof stale | null = stale) => request(at, "~k/index.m3u8", { faults: fault === null ? [] : [fault], targetDuration: 2 })
    expect(rules([reload(0, null), reload(100), reload(1100), reload(2000), reload(5001), reload(5500, null)]))
      .toEqual([["stale-playlist-reload", 2000], ["stale-playlist-reload", 5001]])
  })

  it("a stale reload after a variant switch, or a blocking one, is not a reload-timing finding", () => {
    const load = (at: number, file: string, over: Partial<ServedRequest> = {}) =>
      request(at, file, { faults: [{ kind: "stale-playlist", segment: 1, seconds: 10, track: "video" }], targetDuration: 2, ...over })
    expect(rules([load(0, "~k/hi.m3u8"), load(1000, "~k/lo.m3u8"), load(4000, "~k/hi.m3u8")])).toEqual([])
    expect(rules([load(0, "~k/hi.m3u8"), load(100, "~k/hi.m3u8", { blocking: true })])).toEqual([])
    expect(rules([load(0, "~k/hi.m3u8"), load(100, "~k/hi.m3u8")])).toEqual([["stale-playlist-reload", 100]])
  })

  it("reloading a playlist after it was served with an early EXT-X-ENDLIST is one finding", () => {
    const load = (at: number) => request(at, "~k/index.m3u8", { faults: [{ kind: "endlist-early", segment: 3, track: "video" }] })
    expect(rules([load(0), load(2000), load(4000)])).toEqual([["reload-after-endlist", 2000]])
    expect(findingsOf([load(0)])).toEqual([])
  })

  it("reloading an MPD ended early cites the DASH rule, not EXT-X-ENDLIST", () => {
    const ended = { kind: "endlist-early", segment: 3, track: "video" } as const
    const [finding] = findingsOf([request(0, "master.mpd", { faults: [ended] }), request(2000, "master.mpd", { faults: [ended] })])
    expect(finding).toMatchObject({ rule: "reload-after-endlist", at: 2000 })
    expect(finding?.observed).toContain("DASH-IF Timing Model 13.6.1")
    expect(finding?.claimed).not.toContain("EXT-X-ENDLIST")
  })

  it("reloading a generated live playlist after live.duration ended it is the same finding, citing the end", () => {
    const [finding] = findingsOf([request(0, "playlist-1.m3u8", { ended: true }), request(2000, "playlist-1.m3u8", { ended: true })])
    expect(finding).toMatchObject({ rule: "reload-after-endlist", at: 2000 })
    expect(finding?.observed).toContain("when live.duration ran out")
    expect(findingsOf([request(0, "playlist-1.m3u8"), request(2000, "playlist-1.m3u8")])).toEqual([])
  })

  it("a proxied DASH upstream's reloads cite the DASH rule whatever its file is called", () => {
    const ended = { kind: "endlist-early", segment: 3, track: "video" } as const
    const loads = [request(0, "~k/manifest", { faults: [ended] }), request(2000, "~k/manifest", { faults: [ended] })]
    expect(findingsOf(loads, { format: "dash" })[0]?.observed).toContain("DASH-IF Timing Model 13.6.1")
    expect(findingsOf(loads, { format: "hls" })[0]?.observed).toContain("RFC 8216bis")
  })
})

describe("stitched breaks", () => {
  const marker = (to: number | null) => ({ stitch: { break: "0.0", track: "video" as const, from: 5, to } })
  const playlist = (at: number, to: number | null) => request(at, "~k/v.m3u8", marker(to))
  const init = (at: number) => request(at, "~ad/0.0/k/init-2.m4s", marker(null))
  const slot = (at: number, n: number) => request(at, `~ad/0.0/k/segment-2-${n}.m4s`, { ...marker(null), segment: { video: n } })
  const upstream = (at: number, n: number) => request(at, `~k/v-${n}.m4s`, { segment: { video: n } })
  const planned = (entries: ReadonlyArray<Entry>) => {
    const to = entries.flatMap((e) => (e.kind === "served" && e.request.stitch?.to != null ? [e.request.stitch.to] : [])).at(-1) ?? null
    return { breaks: [{ break: "0.0", track: "video" as const, from: 5, to }] }
  }
  const stitchRules = (entries: ReadonlyArray<Entry>) => findingsOf(entries, planned(entries)).map((f) => [f.rule, f.at])

  it("is silent when the player fetched the init, every slot and the return", () => {
    expect(stitchRules([playlist(0, 7), init(100), slot(200, 5), slot(300, 6), upstream(2000, 7), state(20_000, "playing")])).toEqual([])
  })

  it("stitch-init-not-requested: slots without the clip's init", () => {
    expect(stitchRules([playlist(0, 7), slot(200, 5), slot(300, 6), upstream(2000, 7)])).toEqual([["stitch-init-not-requested", 200]])
  })

  it("stitch-slots-skipped: segments after the return without a slot", () => {
    expect(stitchRules([playlist(0, null), upstream(100, 4), playlist(1000, 7), upstream(2000, 7)])).toEqual([["stitch-slots-skipped", 2000]])
    expect(stitchRules([playlist(0, 7), upstream(100, 4)])).toEqual([])
  })

  it("a slot the origin failed was still requested: no stitch-slots-skipped", () => {
    const failed = (at: number, n: number) => request(at, `~ad/0.0/k/segment-0-2-${n}.m4s`, { ...marker(null), segment: { video: n }, status: 504 })
    expect(stitchRules([playlist(0, 7), init(100), failed(200, 5), failed(300, 6), upstream(2000, 7)])).toEqual([])
  })

  it("cites the DASH rules for a DASH upstream", () => {
    const observed = (entries: ReadonlyArray<Entry>, rule: string) => findingsOf(entries, { format: "dash", ...planned(entries) }).find((finding) => finding.rule === rule)?.observed
    expect(observed([playlist(0, 7), slot(200, 5), slot(300, 6), upstream(2000, 7)], "stitch-init-not-requested")).toContain("SegmentTemplate@initialization")
    expect(observed([playlist(0, 7), init(100), slot(200, 5), slot(300, 6), playlist(20_000, 7)], "stitch-return-not-requested")).toContain("@presentationTimeOffset")
    expect(observed([playlist(0, null), upstream(100, 4), playlist(1000, 7), upstream(2000, 7)], "stitch-slots-skipped")).toContain("as an ad Period in place of")
  })

  it("reads the return from the run's break plan when no request carries it, as for a DASH audio break", () => {
    const audio = { stitch: { break: "0.0", track: "audio" as const, from: 5, to: null } }
    const slot = (at: number, n: number) => request(at, `~ad/0.0/0/segment-1-${n}.m4s`, { ...audio, segment: { audio: n } })
    const entries = [request(0, "master.mpd", marker(null)), request(100, "~ad/0.0/0/init-1.m4s", audio), slot(200, 5), slot(300, 6), request(20_000, "master.mpd", marker(null))]
    const breaks = [{ break: "0.0", track: "audio" as const, from: 5, to: 7 }]
    expect(findingsOf(entries, { format: "dash", breaks }).map((finding) => finding.rule)).toEqual(["stitch-return-not-requested"])
  })

  it("a return segment the origin faulted was still requested: no stitch-return-not-requested", () => {
    const refused = (at: number, n: number) =>
      request(at, `~k/v-${n}.m4s`, { segment: { video: n }, status: 404, faults: [{ kind: "status", status: 404, segment: n, track: "video" }] })
    const found = stitchRules([playlist(0, 7), init(100), slot(200, 5), slot(300, 6), refused(2000, 7), state(20_000, "playing")])
    expect(found.filter(([rule]) => String(rule).startsWith("stitch-"))).toEqual([])
  })

  it("stitch-return-not-requested: nothing from the return on for a window after the last slot", () => {
    expect(stitchRules([playlist(0, 7), init(100), slot(200, 5), slot(300, 6), playlist(20_000, 7)])).toEqual([["stitch-return-not-requested", 300]])
    expect(stitchRules([playlist(0, 7), init(100), slot(200, 5), slot(300, 6), playlist(5000, 7)])).toEqual([])
  })
})

/**
 * Every rule rests on two questions — is this request a media segment, and did this status deliver it. The
 * first is the origin's own numbering of the request, never its file name; the second is the deployment's.
 */
describe("whose delivery conventions the rules use", () => {
  it("judges a proxied run's segments by the number the origin recorded, a 304 among them, whatever the names look like", () => {
    const starved = (over: Partial<ServedRequest>) =>
      findingsOf([request(0, "chunk-123.ts", { cmcd: { bl: 4000, d: 4000 }, ...over }), state(0, "playing"), state(20_000, "ended")]).map((each) => each.rule)

    expect(starved({ status: 304, segment: { video: 123 } })).toContain("playing-without-segments")
    expect(starved({ segment: {} })).toEqual([])
  })

  it("sees a starved player when an init segment follows the last media segment", () => {
    const entries = [
      request(1000, "video_000000001.cmfv", { cmcd: { bl: 4000, d: 4000 } }),
      state(0, "playing"),
      request(2000, "videoinit.cmfv"),
      state(20_000, "ended")
    ] as const

    expect(findingsOf(entries).map((each) => each.rule)).toContain("playing-without-segments")
  })

  it("silences a rule a deployment does not want, and only that rule", () => {
    const entries = [
      request(0, "seg1.m4s", { cmcd: { bl: 4000, d: 4000 } }),
      state(0, "playing"),
      request(3000, "seg2.m4s", { status: 404 }),
      state(20_000, "ended")
    ] as const
    expect(findingsOf(entries).map((each) => each.rule)).toContain("playing-without-segments")
    expect(findingsOf(entries, { silenced: ["playing-without-segments"] })).toEqual([])
  })
})

describe("frozen-picture", () => {
  const frames = (at: number, count: number): TimelineEntry => ({ kind: "player", at, cmcd: { [FRAMES_KEY]: count } })
  const frozen = (entries: ReadonlyArray<Entry>, options: Partial<Findings.RuleOptions> = {}) =>
    findingsOf(entries, options).filter((f) => f.rule === "frozen-picture")
  const flat = [frames(0, 100), request(2000, "seg-1.m4s"), frames(5000, 100), frames(10_000, 100)]

  it("fires when the count stays flat past the threshold while playing and segments were served", () => {
    const found = frozen([state(0, "playing"), ...flat])
    expect(found.map((f) => [f.rule, f.at])).toEqual([["frozen-picture", 0]])
  })

  it("is silent while the count advances", () => {
    expect(frozen([state(0, "playing"), frames(0, 100), request(2000, "seg-1.m4s"), frames(5000, 220), frames(10_000, 340), frames(15_000, 460)])).toEqual([])
  })

  it("is silent when no report carries a frame count: unknown, not frozen", () => {
    const entries = [state(0, "playing"), request(2000, "seg-1.m4s"), request(8000, "seg-2.m4s"), request(14_000, "seg-3.m4s"), state(20_000, "playing")]
    expect(frozen(entries)).toEqual([])
  })

  it("is silent during startup", () => {
    expect(frozen([state(0, "starting"), ...flat])).toEqual([])
  })

  it("is silent during a seek", () => {
    expect(frozen([state(0, "playing"), frames(0, 100), state(1000, "seeking"), request(2000, "seg-1.m4s"), frames(5000, 100), frames(10_000, 100), frames(15_000, 100)])).toEqual([])
  })

  it("is silent during a reported stall", () => {
    expect(frozen([state(0, "playing"), frames(0, 100), state(1000, "rebuffering"), request(2000, "seg-1.m4s"), frames(5000, 100), frames(10_000, 100), frames(15_000, 100)])).toEqual([])
  })

  it("is silent when the count is flat for less than the threshold", () => {
    expect(frozen([state(0, "playing"), frames(0, 100), request(2000, "seg-1.m4s"), frames(9000, 100)])).toEqual([])
  })

  it("is silent when no media segment was served while the count was flat", () => {
    expect(frozen([state(0, "playing"), frames(0, 100), frames(5000, 100), frames(10_000, 100)])).toEqual([])
  })

  it("treats a count that falls as a new baseline, not a freeze", () => {
    expect(frozen([state(0, "playing"), frames(0, 900), request(2000, "seg-1.m4s"), frames(5000, 10), frames(9000, 20), frames(14_000, 30)])).toEqual([])
  })

  it("takes its threshold as stated: the same recording is frozen at 10 s and not at 20 s", () => {
    expect(frozen([state(0, "playing"), ...flat], { frozenMs: 10_000 })).toHaveLength(1)
    expect(frozen([state(0, "playing"), ...flat], { frozenMs: 20_000 })).toEqual([])
  })
})
