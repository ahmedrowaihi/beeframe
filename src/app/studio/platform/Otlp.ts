import { hexOf } from "beeframe/base/Bytes"
import { isNumber } from "beeframe/base/Json"
import type { Brand } from "./Brand.ts"
import type { Attribute, Tracer, TraceSpan } from "beeframe/studio/core/sessions/Trace"

type Value = { readonly stringValue: string } | { readonly intValue: string } | { readonly doubleValue: number } | { readonly boolValue: boolean } | {
  readonly arrayValue: { readonly values: ReadonlyArray<Value> }
}

const valueOf = (value: Attribute): Value => {
  if (Array.isArray(value)) return { arrayValue: { values: value.map((each) => ({ stringValue: String(each) })) } }
  if (value === true || value === false) return { boolValue: value }
  if (!isNumber(value)) return { stringValue: String(value) }
  return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
}

const attributesOf = (attributes: Record<string, Attribute>) => Object.entries(attributes).map(([key, value]) => ({ key, value: valueOf(value) }))

const hex = (bytes: number) => hexOf(crypto.getRandomValues(new Uint8Array(bytes)))

const SERVER = 2

/** Discards every span: the tracer of a studio with no OTLP endpoint, which still counts a run's spans. */
export const NO_TRACER: Tracer = { span: () => ({ attribute: () => {}, event: () => {}, end: () => {} }) }

/**
 * OTLP/HTTP JSON (`<endpoint>/v1/traces`): each run's spans are posted once all of them have ended, a root span
 * starting a trace of its own. A failed export is logged, never thrown, as the trace endpoint has already answered.
 */
export const otlpTracerOf = (endpoint: string, brand: Brand): Tracer => {
  const resource = { attributes: attributesOf({ "service.name": brand.name, "service.version": brand.version }) }
  const ids = new WeakMap<TraceSpan, { readonly traceId: string; readonly spanId: string }>()
  let open = 0
  let ended: Array<object> = []
  const flush = () => {
    const spans = ended
    ended = []
    const body = { resourceSpans: [{ resource, scopeSpans: [{ scope: { name: brand.name }, spans }] }] }
    fetch(new URL("v1/traces", endpoint.endsWith("/") ? endpoint : `${endpoint}/`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }).then((response) => {
      if (!response.ok) console.warn(`OTLP export answered ${response.status}`)
    }, (cause) => console.warn("OTLP export failed", cause))
  }
  return {
    span: ({ name, parent, startTime }) => {
      const traceId = parent === undefined ? hex(16) : ids.get(parent)!.traceId
      const spanId = hex(8)
      const attributes: Record<string, Attribute> = {}
      const events: Array<object> = []
      open++
      const span: TraceSpan = {
        attribute: (key, value) => void (attributes[key] = value),
        event: (eventName, at, eventAttributes) => void events.push({ name: eventName, timeUnixNano: String(at), attributes: attributesOf(eventAttributes) }),
        end: (at) => {
          ended.push({
            traceId,
            spanId,
            parentSpanId: parent === undefined ? undefined : ids.get(parent)!.spanId,
            name,
            kind: SERVER,
            startTimeUnixNano: String(startTime),
            endTimeUnixNano: String(at),
            attributes: attributesOf(attributes),
            events
          })
          if (--open === 0) flush()
        }
      }
      ids.set(span, { traceId, spanId })
      return span
    }
  }
}
