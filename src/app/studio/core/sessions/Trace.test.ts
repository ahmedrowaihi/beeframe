
import { assert, describe, it } from "vitest"
import type { Detail, ServedRequest, TimelineEntry } from "beeframe/spec/sessions/Domain"
import { traceOf, type Tracer, type TraceSpan } from "./Trace.ts"

interface Captured {
  readonly name: string
  readonly startTime: bigint
  readonly parent: string | undefined
  readonly attributes: Map<string, unknown>
  readonly events: Array<[string, bigint, Map<string, unknown>]>
  endTime: bigint | undefined
}

/** A tracer that keeps what it was given, which is what an OTLP exporter would be handed. */
const capturing = () => {
  const spans: Array<Captured> = []
  const ids = new Map<TraceSpan, string>()
  const tracer: Tracer = {
    span({ name, parent, startTime }) {
      const captured: Captured = { name, startTime, parent: parent === undefined ? undefined : ids.get(parent), attributes: new Map(), events: [], endTime: undefined }
      spans.push(captured)
      const span: TraceSpan = {
        attribute(key, value) {
          captured.attributes.set(key, value)
        },
        end(endTime) {
          captured.endTime = endTime
        },
        event(eventName, eventTime, attributes) {
          captured.events.push([eventName, eventTime, new Map(Object.entries(attributes))])
        }
      }
      ids.set(span, String(ids.size))
      return span
    }
  }
  return { spans, tracer }
}

const request = (at: number, file: string, fields: Partial<ServedRequest> = {}): ServedRequest => ({
  at,
  handledMs: 10,
  method: "GET",
  file,
  status: 200,
  bytes: 1024,
  range: null,
  faults: [],
  segment: {},
  cmcd: null,
  upstreamMs: null,
  upstreamStatus: null,
  targetDuration: null,
  blocking: false,
  ended: false,
  cut: null,
  stitch: null,
  ...fields
})

const detailOf = (requests: ReadonlyArray<ServedRequest>, timeline: ReadonlyArray<TimelineEntry>): Detail => ({
  requests,
  reports: [],
  breaks: [],
  timeline,
  metrics: {
    initialStartupTime: 900,
    startupFrom: "playbackRequest",
    playbackStallCount: 1,
    playbackStallDuration: 300,
    playingDuration: 5000,
    rebufferRatio: 0.0566,
    failure: null,
    renditionSwitches: 2,
    faultsStalledOn: 0,
    errors: []
  },
  findings: [{ rule: "playing-without-segments", at: 1_700_000_002_000, claimed: "playing", observed: "no segment served" }]
})

const RUN = "run_abc"

describe("a run exported as a trace", () => {
  it("is one root span per run, one child span per request, stamped with the run's own clock", () => {
    const { spans, tracer } = capturing()
    const detail = detailOf(
      [request(1_700_000_000_000, "master.m3u8"), request(1_700_000_001_000, "segment-1.m4s", { handledMs: 40 })],
      [{ kind: "player", at: 1_700_000_000_500, cmcd: { sta: "p", pt: 0 } }]
    )

    const emitted = traceOf(RUN, "scn_1", detail, tracer)

    assert.strictEqual(emitted, 3, "a root and one span per request")
    const [root, ...children] = spans
    assert.strictEqual(root!.name, `run ${RUN}`)
    assert.isUndefined(root!.parent, "the run is the root of its own trace")
    assert.deepStrictEqual(children.map((span) => span.parent), ["0", "0"], "every request hangs off the run, so one view holds the whole run")
    assert.strictEqual(root!.startTime, 1_700_000_000_000_000_000n, "stamped in nanoseconds from what the run recorded, not from now")
    assert.strictEqual(children[1]!.endTime, 1_700_000_001_040_000_000n, "a request's span ends when its response did")
    assert.strictEqual(root!.endTime, 1_700_000_001_040_000_000n, "the run ends at the last thing it recorded")
    assert.deepStrictEqual(children.map((span) => span.name), ["GET master.m3u8", "GET segment-1.m4s"])
  })

  it("carries the CTA-2066 metrics on the run, so a collector reads them without knowing beeframe", () => {
    const { spans, tracer } = capturing()
    traceOf(RUN, "scn_1", detailOf([request(1_700_000_000_000, "master.m3u8")], []), tracer)

    const { attributes } = spans[0]!
    assert.strictEqual(attributes.get("cta2066.initialStartupTime"), 900)
    assert.strictEqual(attributes.get("cta2066.playbackStallCount"), 1)
    assert.strictEqual(attributes.get("cta2066.playbackStallDuration"), 300)
    assert.strictEqual(attributes.get("beeframe.run_id"), RUN)
    assert.strictEqual(attributes.get("beeframe.scenario_id"), "scn_1")
  })

  it("names the player's states as the CTA-2066 events they are, and keeps the CMCD they came from", () => {
    const { spans, tracer } = capturing()
    const timeline: Array<TimelineEntry> = [
      { kind: "player", at: 1_700_000_000_100, cmcd: { sta: "s" } },
      { kind: "player", at: 1_700_000_001_000, cmcd: { sta: "p", pt: 0 } },
      { kind: "player", at: 1_700_000_002_000, cmcd: { sta: "r", pt: 900 } },
      { kind: "player", at: 1_700_000_002_500, cmcd: { br: [1500] } },
      { kind: "player", at: 1_700_000_003_000, cmcd: { e: "e", ec: ["3016"], pt: 900 } }
    ]
    traceOf(RUN, "scn_1", detailOf([], timeline), tracer)

    const events = spans[0]!.events
    assert.deepStrictEqual(events.map(([name]) => name), [
      "playbackRequest",
      "playbackStart",
      "playbackStall",
      "renditionUpdate",
      "playbackFail",
      "finding.playing-without-segments"
    ])
    assert.strictEqual(events[1]![1], 1_700_000_001_000_000_000n, "an event is stamped when the player said it, not when it was exported")
    assert.deepStrictEqual(events[2]![2], new Map<string, unknown>([["cmcd.sta", "r"], ["cmcd.pt", 900]]), "the CMCD that produced it travels with it, as CMCD spells it")
    assert.deepStrictEqual(events[3]![2], new Map<string, unknown>([["cmcd.br", "[1500]"]]))
  })

  it("puts the faults that shaped a response on that response's span", () => {
    const { spans, tracer } = capturing()
    // SAFETY: Fault is a union over every fault kind; this is the status one, spelled as the schema has it.
    const faulted = request(1_700_000_000_000, "segment-2.m4s", {
      status: 404,
      faults: [{ kind: "status", status: 404, segment: 2, track: "video" }] as ServedRequest["faults"],
      cmcd: { bl: 3200, sta: "r" }
    })
    traceOf(RUN, "scn_1", detailOf([faulted], []), tracer)

    const { attributes } = spans[1]!
    assert.deepStrictEqual(attributes.get("beeframe.faults"), ["status"])
    assert.strictEqual(attributes.get("http.response.status_code"), 404)
    assert.strictEqual(attributes.get("cmcd.bl"), 3200, "the request's own CMCD is on the request, not on the run")
  })

  it("emits nothing for a run that recorded nothing, which has no time to stamp a span with", () => {
    const { spans, tracer } = capturing()
    const emitted = traceOf(RUN, "scn_1", { ...detailOf([], []), findings: [] }, tracer)
    assert.strictEqual(emitted, 0)
    assert.strictEqual(spans.length, 0)
  })
})
