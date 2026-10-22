import { describe, expect, it } from "vitest"
import type { ServedRequest, TimelineEntry } from "beeframe/spec/sessions/Domain"
import { STATE } from "beeframe/spec/sessions/Domain"
import { metricsOf, rebufferedDuring } from "./Metrics.ts"

const state = (at: number, s: keyof typeof STATE): TimelineEntry => ({ kind: "player", at, cmcd: { sta: STATE[s] } })
const error = (at: number, code: string): TimelineEntry => ({ kind: "player", at, cmcd: { e: "e", ec: [code] } })
const bitrate = (at: number, kbps: number): TimelineEntry => ({ kind: "player", at, cmcd: { br: [kbps] } })
const request = (at: number): TimelineEntry => ({ kind: "request", at, requestIndex: 0 })

describe("metricsOf", () => {
  it("clean startup measures from starting to playing", () => {
    const m = metricsOf([], [state(1000, "starting"), state(1800, "playing"), state(5800, "ended")])
    expect(m.initialStartupTime).toBe(800)
    expect(m.startupFrom).toBe("playbackRequest")
    expect(m.playingDuration).toBe(4000)
    expect(m.playbackStallCount).toBe(0)
    expect(m.playbackStallDuration).toBe(0)
    expect(m.rebufferRatio).toBe(0)
    expect(m.failure).toBeNull()
    expect(m.errors).toEqual([])
  })

  it("startup falls back to preloading when there is no starting", () => {
    expect(metricsOf([], [state(0, "preloading"), state(300, "playing"), state(400, "ended")]).initialStartupTime).toBe(300)
  })

  it("one mid-play rebuffer is counted with its exact duration", () => {
    const m = metricsOf([], [
      state(0, "starting"),
      state(500, "playing"),
      state(3500, "rebuffering"),
      state(4750, "playing"),
      state(6750, "ended")
    ])
    expect(m.playbackStallCount).toBe(1)
    expect(m.playbackStallDuration).toBe(1250)
    expect(m.playingDuration).toBe(5000)
    expect(m.rebufferRatio).toBe(1250 / 6250)
  })

  it("a final rebuffering state lasts until the last entry of any kind", () => {
    const m = metricsOf([], [state(0, "playing"), state(1000, "rebuffering"), bitrate(1600, 800)])
    expect(m.playbackStallDuration).toBe(600)
  })

  it("repeated rebuffering reports are one period", () => {
    const m = metricsOf([], [state(0, "playing"), state(100, "rebuffering"), state(200, "rebuffering"), state(300, "playing")])
    expect(m.playbackStallCount).toBe(1)
    expect(m.playbackStallDuration).toBe(200)
  })

  it("waiting and rebuffering during a seek do not count", () => {
    const m = metricsOf([], [
      state(0, "starting"),
      state(100, "playing"),
      state(1100, "seeking"),
      state(1200, "waiting"),
      state(1500, "rebuffering"),
      state(2500, "playing"),
      state(3000, "ended")
    ])
    expect(m.playbackStallCount).toBe(0)
    expect(m.playbackStallDuration).toBe(0)
    expect(m.playingDuration).toBe(1500)
  })

  it("a rebuffer after the seek has resumed does count", () => {
    const m = metricsOf([], [
      state(0, "playing"),
      state(100, "seeking"),
      state(200, "playing"),
      state(300, "rebuffering"),
      state(700, "playing")
    ])
    expect(m.playbackStallCount).toBe(1)
    expect(m.playbackStallDuration).toBe(400)
  })

  it("waiting outside a seek is not rebuffering", () => {
    const m = metricsOf([], [state(0, "playing"), state(1000, "waiting"), state(3000, "playing"), state(4000, "ended")])
    expect(m.playbackStallCount).toBe(0)
    expect(m.playbackStallDuration).toBe(0)
  })

  it("rebuffering before the first playing does not count", () => {
    const m = metricsOf([], [state(0, "starting"), state(100, "rebuffering"), state(900, "playing"), state(1000, "ended")])
    expect(m.playbackStallCount).toBe(0)
    expect(m.initialStartupTime).toBe(900)
  })

  it("rebuffering reported after fatal is not counted", () => {
    const m = metricsOf([], [
      state(0, "starting"),
      state(200, "playing"),
      state(5000, "fatal"),
      state(5100, "rebuffering"),
      state(26100, "paused")
    ])
    expect(m.playbackStallCount).toBe(0)
    expect(m.playbackStallDuration).toBe(0)
    expect(m.failure).toBe("playback")
  })

  it("a replay after ended reopens playback, so a later stall counts", () => {
    const m = metricsOf([], [
      state(0, "playing"),
      state(1000, "ended"),
      state(2000, "playing"),
      state(3000, "rebuffering"),
      state(3500, "playing"),
      state(4000, "ended")
    ])
    expect(m.playbackStallCount).toBe(1)
    expect(m.playbackStallDuration).toBe(500)
  })

  it("a fatal state before first play is a startup failure", () => {
    const m = metricsOf([], [state(0, "starting"), error(400, "4001"), state(450, "fatal")])
    expect(m.failure).toBe("startup")
    expect(m.initialStartupTime).toBeNull()
    expect(m.rebufferRatio).toBeNull()
    expect(m.errors).toEqual([{ at: 400, code: "4001" }])
  })

  it("an error after first play is a playback failure", () => {
    const m = metricsOf([], [state(0, "starting"), state(200, "playing"), error(5000, "3016"), state(5001, "fatal")])
    expect(m.failure).toBe("playback")
  })

  it("the earliest failure wins when both occur", () => {
    const m = metricsOf([], [state(0, "starting"), error(100, "1002"), state(200, "playing"), state(900, "fatal")])
    expect(m.failure).toBe("startup")
  })

  it("ratio is null when the session never played", () => {
    const m = metricsOf([], [state(0, "starting"), state(5000, "quit")])
    expect(m.playingDuration).toBe(0)
    expect(m.rebufferRatio).toBeNull()
    expect(m.failure).toBeNull()
  })

  it("bitrate switches ignore repeats of the same kbps", () => {
    const m = metricsOf([], [bitrate(0, 1500), bitrate(1, 1500), bitrate(2, 3000), bitrate(3, 3000), bitrate(4, 1500)])
    expect(m.renditionSwitches).toBe(2)
  })

  it("an empty timeline has no numbers", () => {
    expect(metricsOf([], [])).toEqual({
      initialStartupTime: null,
      startupFrom: null,
      playbackStallCount: null,
      playbackStallDuration: null,
      playingDuration: null,
      rebufferRatio: null,
      failure: null,
      renditionSwitches: null,
      faultsStalledOn: null,
      errors: []
    })
  })

  it("requests without play states are not measured, not zero", () => {
    const m = metricsOf([], [request(0), request(2000), request(4000)])
    expect(m.playbackStallCount).toBeNull()
    expect(m.playbackStallDuration).toBeNull()
    expect(m.playingDuration).toBeNull()
    expect(m.rebufferRatio).toBeNull()
    expect(m.initialStartupTime).toBeNull()
    expect(m.startupFrom).toBeNull()
  })

  it("bitrate switches are null without bitrate entries and a number with them", () => {
    expect(metricsOf([], [state(0, "playing"), state(100, "ended")]).renditionSwitches).toBeNull()
    expect(metricsOf([], [state(0, "playing"), bitrate(50, 1500), state(100, "ended")]).renditionSwitches).toBe(0)
  })

  it("startup prefers the player's starting state even when requests precede it", () => {
    const m = metricsOf([], [request(0), state(1000, "starting"), request(1200), state(1800, "playing"), state(2000, "ended")])
    expect(m.initialStartupTime).toBe(800)
    expect(m.startupFrom).toBe("playbackRequest")
  })

  it("startup falls back to the first request when the player reports no starting or preloading", () => {
    const m = metricsOf([], [request(500), state(700, "rebuffering"), request(900), state(2500, "playing"), state(3000, "ended")])
    expect(m.initialStartupTime).toBe(2000)
    expect(m.startupFrom).toBe("first-request")
  })

  it("startup is null when the player never reports playing", () => {
    const m = metricsOf([], [request(0), state(100, "starting"), state(900, "rebuffering")])
    expect(m.initialStartupTime).toBeNull()
    expect(m.startupFrom).toBeNull()
  })
})

describe("what counts as a stall", () => {
  const seeking = [
    state(0, "starting"),
    state(1000, "playing"),
    state(3000, "seeking"),
    state(3200, "rebuffering"),
    state(5200, "playing"),
    state(9000, "ended")
  ]

  it("excludes a rebuffer inside a seek: the player was told to refill", () => {
    const m = metricsOf([], seeking)
    expect(m.playbackStallCount).toBe(0)
    expect(m.playbackStallDuration).toBe(0)
  })

  it("ignores rebuffering before the first playing, which is startup", () => {
    const m = metricsOf([], [state(0, "starting"), state(500, "rebuffering"), state(2000, "playing"), state(5000, "ended")])
    expect(m.playbackStallCount).toBe(0)
  })
})

/** A stall and a fault that were the same moment answer a scenario's question: did my delay make this player rebuffer? */
describe("metricsOf's faultsStalledOn", () => {
  const served = (handledMs: number, faults: ServedRequest["faults"]) => [{ handledMs, faults }]

  it("counts a faulted response the player was rebuffering through", () => {
    const timeline = [request(1000), state(0, "playing"), state(1500, "rebuffering"), state(6000, "playing")]
    expect(metricsOf(served(8000, [{ kind: "delay" as const, ms: 8000, track: "video" as const }]), timeline).faultsStalledOn).toBe(1)
  })

  it("does not count a faulted response the player played straight through", () => {
    const timeline = [request(1000), state(0, "playing"), state(20_000, "rebuffering")]
    expect(metricsOf(served(500, [{ kind: "delay" as const, ms: 8000, track: "video" as const }]), timeline).faultsStalledOn).toBe(0)
  })

  it("does not count a stall that overlapped no fault at all", () => {
    const timeline = [request(1000), state(0, "playing"), state(1500, "rebuffering"), state(6000, "playing")]
    expect(metricsOf(served(8000, []), timeline).faultsStalledOn).toBe(0)
  })
})

describe("rebufferedDuring", () => {
  const timeline = [state(0, "playing"), state(3000, "rebuffering"), state(9000, "playing")]

  it("is true when a rebuffering span overlaps the window", () => {
    expect(rebufferedDuring(timeline, 2000, 4000)).toBe(true)
    expect(rebufferedDuring(timeline, 8000, 20_000)).toBe(true)
  })

  it("is false before it began and after the next stated state", () => {
    expect(rebufferedDuring(timeline, 0, 2900)).toBe(false)
    expect(rebufferedDuring(timeline, 9500, 12_000)).toBe(false)
  })

  it("leaves the last state open, and ignores non-state reports", () => {
    expect(rebufferedDuring([state(0, "playing"), state(3000, "rebuffering"), bitrate(4000, 800)], 50_000, 60_000)).toBe(true)
    expect(rebufferedDuring([], 0, 1)).toBe(false)
  })
})

