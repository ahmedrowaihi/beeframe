import { type Json } from "beeframe/base/Json"
import { assert, describe as group, expectTypeOf, it } from "vitest"
import { type Encoded, type Infer, type Schema, array, atLeast, between, boolean, check, decode, describe, int, json, jsonSchemaOf, literal, maxLength, maxProperties, nonEmptyArray, normalize, nullOr, number, optional, record, refine, string, strippedStruct, struct, union, unique, withDefault } from "./Schema.ts"

const Track = literal("video", "audio")
const Rendition = literal("360p", "720p")

const Fault = union([
  struct({ kind: literal("status"), status: check(int, between(400, 599)), track: withDefault(Track, "video") }),
  struct({ kind: literal("delay"), ms: check(int, atLeast(1)), segment: optional(int) })
])

const Url = normalize(
  check(string, refine((url: string) => /^https?:$/.test(URL.parse(url)?.protocol ?? "") || "an absolute http or https URL")),
  (url) => new URL(url).href
)

const Stitch = check(
  struct({ every: withDefault(nullOr(int), null), duration: int }),
  refine((stitch) => stitch.every === null || stitch.every > stitch.duration || { path: ["every"], message: "every must be more than duration" })
)

const issueOf = <S extends Schema<any, any>>(schema: S, input: Json) => {
  const decoded = decode(schema, input)
  assert.isFalse(decoded.ok)
  return decoded.ok ? null : decoded.error
}

const valueOf = <S extends Schema<any, any>>(schema: S, input: Json) => {
  const decoded = decode(schema, input)
  assert.isTrue(decoded.ok, decoded.ok ? "" : decoded.error.message)
  return decoded.ok ? decoded.value : null
}

group("inference", () => {
  it("states decoded and encoded types", () => {
    expectTypeOf<Infer<typeof Fault>>().toEqualTypeOf<
      | { readonly kind: "status"; readonly status: number; readonly track: "video" | "audio" }
      | { readonly kind: "delay"; readonly ms: number; readonly segment?: number }
    >()
    expectTypeOf<Encoded<typeof Fault>>().toEqualTypeOf<
      | { readonly kind: "status"; readonly status: number; readonly track?: "video" | "audio" }
      | { readonly kind: "delay"; readonly ms: number; readonly segment?: number }
    >()
    expectTypeOf<Infer<typeof Stitch>>().toEqualTypeOf<{ readonly every: number | null; readonly duration: number }>()
    expectTypeOf<Infer<typeof Url>>().toEqualTypeOf<string>()
    expectTypeOf<Infer<ReturnType<typeof nonEmptyArray<typeof Rendition>>>>().toEqualTypeOf<readonly ["360p" | "720p", ...Array<"360p" | "720p">]>()
    expectTypeOf<Infer<ReturnType<typeof record<typeof Track, typeof int>>>>().toEqualTypeOf<{ readonly video?: number; readonly audio?: number }>()
    expectTypeOf<Infer<ReturnType<typeof record<typeof string, typeof json>>>>().toEqualTypeOf<{ readonly [key: string]: Json }>()
    expectTypeOf<Infer<ReturnType<typeof array<typeof boolean>>>>().toEqualTypeOf<ReadonlyArray<boolean>>()
    expectTypeOf<Infer<typeof Fault>>().toExtend<Encoded<typeof Fault>>()
  })

  it("keeps a struct's fields and a literal's values", () => {
    const Live = struct({ window: int })
    expectTypeOf(struct({ ...Live.fields, at: number }).fields).toEqualTypeOf<{ readonly window: typeof int; readonly at: typeof number }>()
    assert.strictEqual(describe(Rendition, "a rung").literals.length, 2)
  })
})

group("decode", () => {
  it("primitives and their failures", () => {
    assert.strictEqual(valueOf(string, "a"), "a")
    assert.strictEqual(valueOf(number, 1.5), 1.5)
    assert.strictEqual(valueOf(int, 3), 3)
    assert.strictEqual(valueOf(boolean, false), false)
    assert.deepStrictEqual(valueOf(json, { a: [1, null, "x"] }), { a: [1, null, "x"] })
    assert.deepStrictEqual(issueOf(string, 1), { path: [], message: "Expected a string" })
    assert.deepStrictEqual(issueOf(number, "1"), { path: [], message: "Expected a number" })
    assert.deepStrictEqual(issueOf(int, 1.5), { path: [], message: "Expected an integer" })
    assert.deepStrictEqual(issueOf(boolean, null), { path: [], message: "Expected a boolean" })
  })

  it("literals", () => {
    assert.strictEqual(valueOf(literal(1), 1), 1)
    assert.deepStrictEqual(issueOf(Track, "text"), { path: [], message: "Expected one of \"video\", \"audio\"" })
    assert.deepStrictEqual(issueOf(literal(0.5), 1), { path: [], message: "Expected 0.5" })
  })

  it("nullOr, arrays and non-empty arrays", () => {
    assert.strictEqual(valueOf(nullOr(int), null), null)
    assert.deepStrictEqual(issueOf(nullOr(int), "1"), { path: [], message: "Expected an integer" })
    assert.deepStrictEqual(valueOf(array(int), [1, 2]), [1, 2])
    assert.deepStrictEqual(issueOf(array(int), [1, "2"]), { path: [1], message: "Expected an integer" })
    assert.deepStrictEqual(issueOf(array(int), {}), { path: [], message: "Expected an array" })
    assert.deepStrictEqual(valueOf(nonEmptyArray(Rendition), ["720p"]), ["720p"])
    assert.deepStrictEqual(issueOf(nonEmptyArray(Rendition), []), { path: [], message: "Expected at least one item" })
  })

  it("records keyed by any string or by literals", () => {
    const Headers = check(record(string, check(string, maxLength(3))), maxProperties(1))
    assert.deepStrictEqual(valueOf(Headers, { a: "abc" }), { a: "abc" })
    assert.deepStrictEqual(issueOf(Headers, { a: "abcd" }), { path: ["a"], message: "Expected at most 3 characters" })
    assert.deepStrictEqual(issueOf(Headers, { a: "", b: "" }), { path: [], message: "Expected at most 1 properties" })
    const Segment = record(Track, int)
    assert.deepStrictEqual(valueOf(Segment, { video: 4 }), { video: 4 })
    assert.deepStrictEqual(issueOf(Segment, { text: 4 }), { path: ["text"], message: "Expected one of \"video\", \"audio\"" })
    assert.deepStrictEqual(issueOf(Segment, []), { path: [], message: "Expected an object" })
  })

  it("structs fill defaults, keep optional keys absent and reject what they do not name", () => {
    assert.deepStrictEqual(valueOf(Fault, { kind: "status", status: 503 }), { kind: "status", status: 503, track: "video" })
    assert.deepStrictEqual(valueOf(Fault, { kind: "delay", ms: 5 }), { kind: "delay", ms: 5 })
    assert.deepStrictEqual(issueOf(Fault, { kind: "delay" }), { path: ["ms"], message: "Missing key" })
    assert.deepStrictEqual(issueOf(Fault, { kind: "delay", ms: 5, extra: 1 }), { path: ["extra"], message: "Unexpected key" })
    assert.deepStrictEqual(issueOf(Fault, { kind: "delay", ms: 5, segment: "1" }), { path: ["segment"], message: "Expected an integer" })
    assert.deepStrictEqual(issueOf(struct({}), "x"), { path: [], message: "Expected an object" })
  })

  it("a stripped struct drops what it does not name and checks what it does", () => {
    const Kept = strippedStruct({ n: int, at: withDefault(number, 0) })
    assert.deepStrictEqual(valueOf(Kept, { n: 1, newer: { x: 1 } }), { n: 1, at: 0 })
    assert.deepStrictEqual(issueOf(Kept, { n: "1", newer: 1 }), { path: ["n"], message: "Expected an integer" })
    assert.strictEqual(jsonSchemaOf(Kept).additionalProperties, true)
  })

  it("tagged unions report the issue of the member the tag names, or the tag", () => {
    assert.deepStrictEqual(issueOf(array(Fault), [{ kind: "status", status: 200 }]), {
      path: [0, "status"],
      message: "Expected a value between 400 and 599"
    })
    assert.deepStrictEqual(issueOf(Fault, { kind: "gap" }), { path: ["kind"], message: "Expected one of \"status\", \"delay\"" })
  })

  it("untagged unions report the member that got furthest", () => {
    const Payload = union([struct({ name: string, faults: array(Fault) }), struct({ share: string })])
    assert.deepStrictEqual(valueOf(Payload, { share: "cb1." }), { share: "cb1." })
    assert.deepStrictEqual(issueOf(Payload, { name: "", faults: [{ kind: "delay", ms: 0 }] }), {
      path: ["faults", 0, "ms"],
      message: "Expected a value of at least 1"
    })
  })

  it("refinements fail with their message, at their path", () => {
    assert.deepStrictEqual(valueOf(check(array(Track), unique()), ["video", "audio"]), ["video", "audio"])
    assert.deepStrictEqual(issueOf(check(array(Track), unique()), ["video", "video"]), { path: [], message: "Expected unique items" })
    assert.deepStrictEqual(issueOf(check(array(int), maxLength(1)), [1, 2]), { path: [], message: "Expected at most 1 items" })
    assert.deepStrictEqual(valueOf(Stitch, { duration: 4 }), { every: null, duration: 4 })
    assert.deepStrictEqual(issueOf(array(Stitch), [{ every: 4, duration: 4 }]), { path: [0, "every"], message: "every must be more than duration" })
    assert.deepStrictEqual(issueOf(Url, "ftp://x"), { path: [], message: "an absolute http or https URL" })
  })

  it("normalises a decoded value", () => {
    assert.strictEqual(valueOf(Url, "HTTPS://CDN.example/a/../b.m3u8"), "https://cdn.example/b.m3u8")
  })
})

it("jsonSchemaOf states what decode accepts", () => {
  assert.deepStrictEqual(jsonSchemaOf(Fault), {
    anyOf: [
      {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["status"] },
          status: { type: "integer", minimum: 400, maximum: 599 },
          track: { type: "string", enum: ["video", "audio"], default: "video" }
        },
        required: ["kind", "status"],
        additionalProperties: false
      },
      {
        type: "object",
        properties: { kind: { type: "string", enum: ["delay"] }, ms: { type: "integer", minimum: 1 }, segment: { type: "integer" } },
        required: ["kind", "ms"],
        additionalProperties: false
      }
    ]
  })
  assert.deepStrictEqual(jsonSchemaOf(describe(check(nonEmptyArray(Rendition), unique(), maxLength(2)), "the ladder")), {
    type: "array",
    items: { type: "string", enum: ["360p", "720p"] },
    minItems: 1,
    uniqueItems: true,
    maxItems: 2,
    description: "the ladder"
  })
  assert.deepStrictEqual(jsonSchemaOf(nullOr(check(string, maxLength(4)))), { anyOf: [{ type: "string", maxLength: 4 }, { type: "null" }] })
  assert.deepStrictEqual(jsonSchemaOf(check(record(string, json), maxProperties(2))), { type: "object", additionalProperties: {}, maxProperties: 2 })
  assert.deepStrictEqual(jsonSchemaOf(record(Track, int)), {
    type: "object",
    properties: { video: { type: "integer" }, audio: { type: "integer" } },
    additionalProperties: false
  })
  assert.deepStrictEqual(jsonSchemaOf(literal(0.5, 1)), { type: "number", enum: [0.5, 1] })
  assert.deepStrictEqual(jsonSchemaOf(Url), { type: "string" })
  assert.deepStrictEqual(jsonSchemaOf(struct({ on: boolean, n: number, at: array(string) })), {
    type: "object",
    properties: { on: { type: "boolean" }, n: { type: "number" }, at: { type: "array", items: { type: "string" } } },
    required: ["on", "n", "at"],
    additionalProperties: false
  })
})
