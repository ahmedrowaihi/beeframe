import { afterEach, expect, it, vi } from "vitest"
import { BRAND } from "./Brand.ts"
import { otlpTracerOf } from "./Otlp.ts"

afterEach(() => vi.restoreAllMocks())

it("posts a run's spans once the last one ends, each child under its root's trace", async () => {
  const posted = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }))
  const tracer = otlpTracerOf("http://collector:4318", BRAND)
  const root = tracer.span({ name: "run", parent: undefined, startTime: 1n })
  root.attribute("beeframe.run_id", "run_1")
  const child = tracer.span({ name: "GET seg.m4s", parent: root, startTime: 2n })
  child.attribute("http.status", 200)
  child.event("playbackStart", 3n, { ratio: 0.5, tags: ["a"] })
  child.end(4n)
  expect(posted).not.toHaveBeenCalled()
  root.end(5n)
  expect(posted).toHaveBeenCalledTimes(1)
  const [url, init] = posted.mock.calls[0]!
  expect(String(url)).toBe("http://collector:4318/v1/traces")
  const [spanOfChild, spanOfRoot] = JSON.parse(String(init!.body)).resourceSpans[0].scopeSpans[0].spans
  expect(spanOfRoot).toMatchObject({ name: "run", startTimeUnixNano: "1", endTimeUnixNano: "5", attributes: [{ key: "beeframe.run_id", value: { stringValue: "run_1" } }] })
  expect(spanOfRoot.parentSpanId).toBeUndefined()
  expect(spanOfChild).toMatchObject({ traceId: spanOfRoot.traceId, parentSpanId: spanOfRoot.spanId, attributes: [{ key: "http.status", value: { intValue: "200" } }] })
  expect(spanOfChild.events[0].attributes).toEqual([{ key: "ratio", value: { doubleValue: 0.5 } }, { key: "tags", value: { arrayValue: { values: [{ stringValue: "a" }] } } }])
})
