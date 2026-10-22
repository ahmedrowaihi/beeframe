import { describe, expect, it } from "vitest"
import type { Recording } from "beeframe/spec/sessions/Domain"
import { STATE } from "beeframe/spec/sessions/Domain"
import {
  bufferLengthMs,
  DROPPED_KEY,
  FRAMES_KEY,
  framesOf,
  entryStateOf,
  errorCodeOf,
  isError,
  objectDurationMs,
  reportsFromEventBody,
  stateOf,
  timelineOf
} from "./Timeline.ts"
import { parseCmcd } from "beeframe/cmcd"
import type { PlayerReport, ServedRequest } from "beeframe/spec/sessions/Domain"

const SPEC_BATCH = [
  "cid=\"content-id-123\",e=e,ec=(\"CODEC_NOT_SUPPORTED\"),sid=\"session-id-123\",ts=1764269150213,v=2",
  "cid=\"content-id-123\",e=ps,sid=\"session-id-123\",sta=r,ts=1764269150889,v=2",
  "bl=(0),cid=\"content-id-123\",e=ps,pt=30000,sid=\"session-id-123\",sta=k,ts=1764269150529,v=2"
].join("\n")

const served = (at: number, cmcd: ServedRequest["cmcd"] = null): ServedRequest => ({
  at,
  handledMs: 1,
  upstreamMs: null,
  upstreamStatus: null,
  targetDuration: null, blocking: false, ended: false, cut: null, stitch: null,
  method: "GET",
  file: "seg.m4s",
  status: 200,
  bytes: 1,
  range: null,
  faults: [], segment: {},
  cmcd
})

const report = (receivedAt: number, line: string): PlayerReport => {
  const [first] = reportsFromEventBody(line, receivedAt)
  if (first === undefined) throw new Error(`no report decoded from ${line}`)
  return first
}

describe("reportsFromEventBody", () => {
  it("splits a batched body into one report per LF-separated record", () => {
    const reports = reportsFromEventBody(`${SPEC_BATCH}\n`, 42)
    expect(reports.map((r) => [r.data.sid, r.receivedAt, r.data.e])).toEqual([
      ["session-id-123", 42, "e"],
      ["session-id-123", 42, "ps"],
      ["session-id-123", 42, "ps"]
    ])
    expect(reports[0]?.data.ec).toEqual(["CODEC_NOT_SUPPORTED"])
  })

  it("drops a record that fails to parse and keeps the rest", () => {
    expect(reportsFromEventBody("e=ps,sta=p\ne=ps,sta=\r\ne=t,ts=1\r\n", 0).map((r) => r.data))
      .toEqual([{ e: "ps", sta: "p" }, { e: "t", ts: 1 }])
  })
})

describe("stateOf", () => {
  it("accepts every token the spec defines, and keeps the spec's own spelling", () => {
    const tokens = ["s", "p", "k", "r", "a", "w", "e", "f", "q", "d"]
    expect(tokens.map((sta) => stateOf({ sta }))).toEqual(tokens)
  })

  it("refuses a token no version defines, a key inherited from Object, and a record that states none", () => {
    expect(stateOf({ sta: "x" })).toBeNull()
    expect(stateOf({ sta: "toString" })).toBeNull()
    expect(stateOf({ bl: 3000 })).toBeNull()
    expect(stateOf(undefined)).toBeNull()
  })
})

describe("bufferLengthMs", () => {
  it("reads a plain number", () => {
    expect(bufferLengthMs({ bl: 2000 })).toBe(2000)
  })

  it("takes the minimum of a list of plain numbers", () => {
    expect(bufferLengthMs({ bl: [2000, 1500, 3000] })).toBe(1500)
  })

  it("takes the minimum of items with params", () => {
    expect(bufferLengthMs({ bl: [{ value: 2000, params: { v: true } }, { value: 800, params: { a: true } }] }))
      .toBe(800)
  })

  it("decodes the spec example's inner list", () => {
    expect(bufferLengthMs(parseCmcd("bl=(2000),br=(3000;v),dl=1000,mtp=(15000)"))).toBe(2000)
  })

  it("is null for null data or a missing key", () => {
    expect(bufferLengthMs(null)).toBeNull()
    expect(bufferLengthMs({ d: 4000 })).toBeNull()
  })
})

describe("objectDurationMs", () => {
  it("reads a plain number", () => {
    expect(objectDurationMs({ d: 4000 })).toBe(4000)
  })

  it("takes the maximum of a list of plain numbers", () => {
    expect(objectDurationMs({ d: [2000, 4000, 3000] })).toBe(4000)
  })

  it("takes the maximum of items with params", () => {
    expect(objectDurationMs({ d: [{ value: 2000, params: { a: true } }, { value: 6000, params: { v: true } }] }))
      .toBe(6000)
  })

  it("is null for null data or a missing key", () => {
    expect(objectDurationMs(null)).toBeNull()
    expect(objectDurationMs({ bl: 2000 })).toBeNull()
  })
})

describe("timelineOf", () => {
  const HOURS = 3 * 60 * 60 * 1000

  it("aligns a device clock hours ahead onto the origin clock", () => {
    const origin = 1_000_000
    const reports = [
      report(origin + 100, `e=ps,sid="s",sta=s,ts=${origin + HOURS + 50}`),
      report(origin + 300, `e=ps,sid="s",sta=p,pt=0,ts=${origin + HOURS + 250}`),
      report(origin + 500, `e=ps,sid="s",sta=r,pt=1200,ts=${origin + HOURS + 450}`)
    ]
    const timeline = timelineOf({ breaks: [], requests: [served(origin + 200)], reports })
    expect(timeline.map((e) => [e.kind, e.at])).toEqual([
      ["player", origin + 100],
      ["request", origin + 200],
      ["player", origin + 300],
      ["player", origin + 500]
    ])
    expect(timeline[3]).toMatchObject({ cmcd: { sta: "r", pt: 1200 } })
  })

  it("a delayed report does not shift the rest", () => {
    const reports = [
      report(1_100, "e=ps,sid=\"s\",sta=s,ts=100"),
      report(1_200, "e=ps,sid=\"s\",sta=p,ts=200"),
      report(9_300, "e=ps,sid=\"s\",sta=a,ts=300")
    ]
    expect(timelineOf({ breaks: [], requests: [], reports }).map((e) => e.at)).toEqual([1_100, 1_200, 1_300])
  })

  it("batched reports keep their own times, and none lands after it was received", () => {
    const timeline = timelineOf({
      breaks: [],
      requests: [served(11_400)],
      reports: [report(11_900, "e=ps,sid=\"s\",sta=s,ts=1000"), report(11_900, "e=ps,sid=\"s\",sta=p,ts=1800")]
    })
    expect(timeline.map((e) => [e.kind, e.at])).toEqual([
      ["player", 11_100],
      ["request", 11_400],
      ["player", 11_900]
    ])
  })

  it("places a report without ts at its receivedAt", () => {
    const reports = [report(5_000, "e=ps,sid=\"s\",sta=p"), report(1_000, "e=ps,sid=\"s\",sta=s,ts=10")]
    expect(timelineOf({ breaks: [], requests: [], reports }).map((e) => [e.at, e.kind])).toEqual([
      [1_000, "player"],
      [5_000, "player"]
    ])
  })

  it("keeps every record the player sent, as it sent it, decoding nothing away", () => {
    const reports = [
      report(10, "cid=\"content-id-123\",e=e,ec=(\"CODEC_NOT_SUPPORTED\"),sid=\"s\",pt=500,ts=10,v=2"),
      report(20, "e=bc,br=(4200;v 256;a),sid=\"s\",ts=20"),
      report(30, "e=t,sid=\"s\",ts=30")
    ]
    expect(timelineOf({ breaks: [], requests: [], reports })).toEqual(
      reports.map((each) => ({ kind: "player", at: each.data.ts, cmcd: each.data }))
    )
  })

  it("reads what a record means rather than storing a reading of it", () => {
    const [entry] = timelineOf({ breaks: [], requests: [], reports: [report(10, "e=e,sid=\"s\",pt=700,ts=10")] })
    expect(entry?.kind).toBe("player")
    expect(entry?.kind === "player" && isError(entry.cmcd)).toBe(true)
    expect(entry?.kind === "player" && errorCodeOf(entry.cmcd)).toBeNull()
  })

  it("a request entry's requestIndex resolves to that request, whatever order they were recorded in", () => {
    const requests = [{ ...served(300), file: "late.m4s" }, { ...served(100), file: "early.m4s" }]
    expect(timelineOf({ breaks: [], requests, reports: [] }).map((e) => (e.kind === "request" ? [e.at, requests[e.requestIndex]?.file] : null))).toEqual([
      [100, "early.m4s"],
      [300, "late.m4s"]
    ])
  })

  it("puts requests before reports at an equal at", () => {
    const timeline = timelineOf({
      breaks: [],
      requests: [served(100)],
      reports: [report(100, "e=ps,sid=\"s\",sta=p,ts=100")]
    })
    expect(timeline.map((e) => e.kind)).toEqual(["request", "player"])
  })
})

describe("harness cue events", () => {
  it("an e=ce record the play page posts for an SCTE-35 event becomes a cue on the timeline; one without cen is dropped", () => {
    const body = `e=ce,cen="timelineregionadded",ts=900,com.beeframe-scheme="urn:scte:scte35:2014:xml+bin",com.beeframe-id="0"`
    expect(timelineOf({ requests: [], reports: reportsFromEventBody(body, 1000), breaks: [] })).toEqual([
      {
        kind: "player",
        at: 1000,
        cmcd: {
          e: "ce",
          cen: "timelineregionadded",
          ts: 900,
          "com.beeframe-scheme": "urn:scte:scte35:2014:xml+bin",
          "com.beeframe-id": "0"
        }
      }
    ])
  })
})

/**
 * The case that matters for a real player: CMCD on every request and no Event Mode at all, which is
 * what shaka's production bundle sends.
 */
describe("play states a player states on its requests", () => {
  const run = (states: ReadonlyArray<readonly [number, string]>) =>
    timelineOf({
      requests: states.map(([at, sta]) => served(at, parseCmcd(`sta=${sta}`))),
      reports: [],
      breaks: []
    })

  it("reads sta from request-mode CMCD, so a player that posts no events is still measured", () => {
    const timeline = run([[1000, "r"], [1500, "r"], [2000, "p"], [6000, "r"], [7000, "p"]])
    expect(timeline.flatMap((entry) => (entry.kind === "player" ? [[entry.at, stateOf(entry.cmcd)]] : [])))
      .toEqual([[1000, "r"], [2000, "p"], [6000, "r"], [7000, "p"]])
  })

  it("keeps one entry per change, not one per request, so forty requests in one state are one entry", () => {
    const steady = Array.from({ length: 40 }, (_, index) => [1000 + index * 100, "p"] as const)
    expect(run(steady).filter((entry) => entry.kind === "player")).toHaveLength(1)
  })

  it("prefers Event Mode where the player sends it, so one stall is never counted from both", () => {
    const timeline = timelineOf({
      requests: [served(1000, parseCmcd("sta=r")), served(2000, parseCmcd("sta=p"))],
      reports: [report(2000, "e=ps,sid=\"s\",sta=p,ts=2000")],
      breaks: []
    })
    expect(timeline.filter((entry) => entry.kind === "player")).toHaveLength(1)
  })

  // A state worked out from `su` is held apart from the record, which stays as the player sent it.
  it("derives starting and rebuffering from su for a player that sends it instead of sta", () => {
    const withSu = (at: number, su: boolean) => served(at, parseCmcd(su ? "su" : "bl=(9000)"))
    const timeline = timelineOf({
      requests: [withSu(1000, true), withSu(2000, false), withSu(5000, true), withSu(6000, false)],
      reports: [],
      breaks: []
    })
    expect(timeline.flatMap((entry) => (entry.kind === "player" ? [entry.inferred] : []))).toEqual(["s", "p", "r", "p"])
    expect(timeline.every((entry) => entry.kind !== "player" || entry.cmcd.sta === undefined)).toBe(true)
    expect(timeline.flatMap((entry) => (entry.kind === "player" ? [entryStateOf(entry)] : []))).toEqual(["s", "p", "r", "p"])
  })

  it("measures nothing from a run that never reached playing, rather than reporting zero", () => {
    expect(run([[1000, "r"], [2000, "r"]]).filter((entry) => entry.kind === "player")).toEqual([])
  })
})

/**
 * A run that never reached `playing` has no player states inferred from its requests by default — a
 * startup marker says a run began, not that anything was measured. That is defensible, and it is also
 * exactly the run an operator debugging a failed start is looking at, so the judgement is the caller's.
 */
describe("a run that never played", () => {
  const starting: Recording = {
    requests: [served(0, { sta: STATE.starting }), served(500, { sta: STATE.starting })],
    reports: [],
    breaks: []
  }

  it("infers no player state, leaving only what was recorded", () => {
    const entries = timelineOf(starting)
    expect(entries.filter((each) => each.kind === "player")).toEqual([])
    expect(entries.every((each) => each.kind === "request")).toBe(true)
  })
})

describe("frame counts", () => {
  const line = `e=t,${FRAMES_KEY}=1200,${DROPPED_KEY}=3,sta=p,ts=1000,v=2`

  it("arrive in a recorded report as the cumulative counters the player sent", () => {
    const { data } = report(5, line)
    expect(data[FRAMES_KEY]).toBe(1200)
    expect(data[DROPPED_KEY]).toBe(3)
    expect(framesOf(data)).toBe(1200)
  })

  it("are unknown, not zero, in a report that carries none", () => {
    expect(framesOf(report(5, "e=t,sta=p,ts=1000,v=2").data)).toBeNull()
    expect(framesOf(null)).toBeNull()
  })

  it("survive onto the timeline entry a report becomes", () => {
    const entries = timelineOf({ requests: [], reports: [report(5, line)], breaks: [] })
    expect(entries.map((entry) => (entry.kind === "player" ? framesOf(entry.cmcd) : null))).toEqual([1200])
  })
})
