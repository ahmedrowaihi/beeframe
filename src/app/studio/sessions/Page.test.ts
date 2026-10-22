import { describe, expect, it } from "vitest"
import { timelineOf } from "beeframe/studio/findings/Timeline"
import type { Recording, ServedRequest } from "beeframe/spec/sessions/Domain"
import { FINDINGS_FROZEN_MS, FINDINGS_TOLERANCE_MS, FINDINGS_WINDOW_MS, findingsOf } from "beeframe/studio/findings/Findings"
import { metricsOf } from "beeframe/studio/findings/Metrics"
import { renderNotFound } from "../platform/Html.ts"
import { renderRun } from "./Page.ts"

const SCRIPT = "<script>alert(1)</script>"

const request = (over: Partial<ServedRequest>): ServedRequest => ({
  at: 1_000,
  handledMs: 1,
  upstreamMs: null,
  upstreamStatus: null,
  targetDuration: null, blocking: false, ended: false, cut: null, stitch: null,
  method: "GET",
  file: "segment-0-1.m4s",
  status: 200,
  bytes: 10,
  range: null,
  faults: [], segment: {},
  cmcd: null,
  ...over
})

const detailOf = (recording: Recording) => {
  const timeline = timelineOf(recording)
  const findings = findingsOf(recording.requests, timeline, {
    windowMs: FINDINGS_WINDOW_MS,
    toleranceMs: FINDINGS_TOLERANCE_MS,
    frozenMs: FINDINGS_FROZEN_MS,
    format: null,
    faults: [],
    breaks: [],
    silenced: []
  })
  return { ...recording, timeline, metrics: metricsOf(recording.requests, timeline), findings }
}

describe("renderRun", () => {
  it("escapes a script payload in the ids, a CMCD value, a file name and an error code", () => {
    const html = renderRun(SCRIPT, SCRIPT, detailOf({
      breaks: [],
      requests: [request({ file: `${SCRIPT}.m4s`, cmcd: { br: SCRIPT, bl: 2000 } })],
      reports: [{ receivedAt: 1_500, data: { e: "e", ec: [SCRIPT] } }]
    }))
    expect(html).not.toContain("<script>")
    expect(html).toContain("run &lt;script&gt;alert(1)&lt;/script&gt;")
    expect(html).toContain(`href="/scenarios/${encodeURIComponent(SCRIPT)}"`)
    expect(html).toContain("br=&lt;script&gt;")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;.m4s")
  })

  it("refreshes, and interleaves requests and states on relative times", () => {
    const html = renderRun("run_a", "sc_a", detailOf({
      breaks: [],
      requests: [
        request({ at: 10_000 }),
        request({ at: 12_000, status: 404, faults: [{ kind: "status", status: 404, segment: 3, track: "video" }] })
      ],
      reports: [{ receivedAt: 11_000, data: { e: "ps", sta: "p" } }]
    }))
    expect(html).toContain(`<meta http-equiv="refresh" content="2">`)
    const at = (needle: string) => html.indexOf(needle, html.indexOf("<h2>Timeline"))
    const playing = at(`<span class="state">player</span></td><td>sta=p`)
    expect(at("+0.000s")).toBeLessThan(at("+1.000s"))
    expect(at("+1.000s")).toBeLessThan(playing)
    expect(playing).toBeLessThan(at("+2.000s"))
    expect(html).toContain("fault {&quot;kind&quot;:&quot;status&quot;")
    expect(html).toContain("<td>startup</td><td>1000ms (from first-request)</td>")
    expect(html).toContain("e=ps")
  })

  it("shows not measured rather than zero for a request-only run", () => {
    const html = renderRun("r", "s", detailOf({ breaks: [], requests: [request({})], reports: [] }))
    expect(html).toContain("<td>rebuffers</td><td>not measured</td>")
    expect(html).not.toContain("<td>0 (0ms)</td>")
  })
})

describe("renderNotFound", () => {
  it("escapes the id", () => {
    const html = renderNotFound("run", SCRIPT)
    expect(html).not.toContain("<script>")
    expect(html).toContain("run &lt;script&gt;")
  })
})
