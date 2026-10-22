import { isNumber, isRecord, isText, type Json } from "beeframe/base/Json"
import { err, ok, type Result } from "beeframe/base/Result"

export type JsonSchema = { readonly [keyword: string]: Json }

export interface SchemaIssue {
  readonly path: ReadonlyArray<string | number>
  readonly message: string
}

type Path = ReadonlyArray<string | number>

/**
 * Decodes JSON into its value and states the JSON Schema it accepts. Encoding is the identity: a decode-side change (a
 * filled default, a normalised value of the same type) leaves a value the schema still decodes, so `Infer<S>` is
 * assignable to `Encoded<S>` and a decoded value is sent as it is.
 */
export interface Schema<A, I = A> {
  readonly parse: (input: Json | undefined, path: Path) => Result<A, SchemaIssue>
  readonly json: JsonSchema
  readonly "~encoded"?: I
}

type Any = Schema<any, any>

export type Infer<S> = S extends Schema<infer A, any> ? A : never

export type Encoded<S> = S extends { readonly "~encoded"?: infer I } ? I : never

/** A field that may be absent, in the decoded value too. */
export interface Optional<S extends Any> {
  readonly "~field": "optional"
  readonly schema: S
}

/** A field that may be absent from the input, decoded as `value` when it is. */
export interface Defaulted<S extends Any> {
  readonly "~field": "default"
  readonly schema: S
  readonly value: Infer<S>
}

type Field = Any | Optional<Any> | Defaulted<Any>

export type Fields = { readonly [key: string]: Field }

type Simplify<T> = { [K in keyof T]: T[K] } & {}

type InferStruct<F extends Fields> = Simplify<
  & { readonly [K in keyof F as F[K] extends Optional<Any> ? never : K]: F[K] extends Defaulted<infer S> ? Infer<S> : Infer<F[K]> }
  & { readonly [K in keyof F as F[K] extends Optional<Any> ? K : never]?: F[K] extends Optional<infer S> ? Infer<S> : never }
>

type EncodedStruct<F extends Fields> = Simplify<
  & { readonly [K in keyof F as F[K] extends Any ? K : never]: Encoded<F[K]> }
  & { readonly [K in keyof F as F[K] extends Any ? never : K]?: F[K] extends Optional<infer S> | Defaulted<infer S> ? Encoded<S> : never }
>

const issue = (path: Path, message: string): Result<never, SchemaIssue> => err({ path, message })

const isArray = (input: Json | undefined): input is ReadonlyArray<Json> => Array.isArray(input)

const primitive = <A extends Json>(is: (input: Json | undefined) => input is A, expected: string, json: JsonSchema): Schema<A> => ({
  parse: (input, path) => (is(input) ? ok(input) : issue(path, `Expected ${expected}`)),
  json
})

export const string = primitive(isText, "a string", { type: "string" })
export const number = primitive(isNumber, "a number", { type: "number" })
export const int = primitive((input): input is number => isNumber(input) && Number.isInteger(input), "an integer", { type: "integer" })
export const boolean = primitive((input): input is boolean => input === true || input === false, "a boolean", { type: "boolean" })

const isJson = (input: Json | undefined): input is Json => {
  if (input === null || isText(input) || isNumber(input) || input === true || input === false) return true
  if (isArray(input)) return input.every(isJson)
  return isRecord(input) && Object.values(input).every(isJson)
}

/** Any JSON value. */
export const json = primitive(isJson, "a JSON value", {})

const shown = (values: ReadonlyArray<Json>) => values.map((each) => JSON.stringify(each)).join(", ")

export interface Literal<L extends string | number | boolean, T extends ReadonlyArray<L> = ReadonlyArray<L>> extends Schema<L> {
  readonly literals: T
}

const typeOf = (value: string | number | boolean) => {
  if (isText(value)) return "string"
  return isNumber(value) ? "number" : "boolean"
}

const isLiteral = (schema: Field): schema is Literal<string | number | boolean> => "literals" in schema

export const literal = <const L extends ReadonlyArray<string | number | boolean>>(...literals: L): Literal<L[number], L> => ({
  literals,
  parse: (input, path) => {
    const found = literals.find((each) => each === input)
    const expected = literals.length === 1 ? shown(literals) : `one of ${shown(literals)}`
    return found === undefined ? issue(path, `Expected ${expected}`) : ok(found)
  },
  json: { type: typeOf(literals[0]!), enum: literals }
})

export const nullOr = <S extends Any>(schema: S): Schema<Infer<S> | null, Encoded<S> | null> => ({
  parse: (input, path) => (input === null ? ok(null) : schema.parse(input, path)),
  json: { anyOf: [schema.json, { type: "null" }] }
})

const items = <A>(schema: Schema<A, any>, input: ReadonlyArray<Json>, path: Path): Result<Array<A>, SchemaIssue> => {
  const values: Array<A> = []
  for (const [n, each] of input.entries()) {
    const item = schema.parse(each, [...path, n])
    if (!item.ok) return item
    values.push(item.value)
  }
  return ok(values)
}

export const array = <S extends Any>(schema: S): Schema<ReadonlyArray<Infer<S>>, ReadonlyArray<Encoded<S>>> => ({
  parse: (input, path) => (isArray(input) ? items(schema, input, path) : issue(path, "Expected an array")),
  json: { type: "array", items: schema.json }
})

export const nonEmptyArray = <S extends Any>(schema: S): Schema<readonly [Infer<S>, ...Array<Infer<S>>], readonly [Encoded<S>, ...Array<Encoded<S>>]> => ({
  parse: (input, path) => {
    if (!isArray(input)) return issue(path, "Expected an array")
    if (input.length === 0) return issue(path, "Expected at least one item")
    // SAFETY: input has at least one item, so the items decoded from it do too
    return items(schema, input, path) as Result<readonly [Infer<S>, ...Array<Infer<S>>], SchemaIssue>
  },
  json: { type: "array", items: schema.json, minItems: 1 }
})

type RecordOf<K extends string, V> = string extends K ? { readonly [key: string]: V } : { readonly [P in K]?: V }

/** Keyed by any string, or by the literals of `key`, each of which may be absent. */
export const record = <K extends Schema<string>, V extends Any>(key: K, value: V): Schema<RecordOf<Infer<K>, Infer<V>>, RecordOf<Infer<K>, Encoded<V>>> => {
  const named = isLiteral(key) ? key.literals : null
  return {
    parse: (input, path) => {
      if (!isRecord(input)) return issue(path, "Expected an object")
      const entries: Array<readonly [string, Infer<V>]> = []
      for (const [name, each] of Object.entries(input)) {
        const keyed = key.parse(name, [...path, name])
        if (!keyed.ok) return keyed
        const decoded = value.parse(each, [...path, name])
        if (!decoded.ok) return decoded
        entries.push([name, decoded.value])
      }
      // SAFETY: every key was decoded by `key` and every value by `value`
      return ok(Object.fromEntries(entries) as RecordOf<Infer<K>, Infer<V>>)
    },
    json: named === null
      ? { type: "object", additionalProperties: value.json }
      : { type: "object", properties: Object.fromEntries(named.map((name) => [name, value.json])), additionalProperties: false }
  }
}

export interface Struct<F extends Fields> extends Schema<InferStruct<F>, EncodedStruct<F>> {
  readonly fields: F
}

const fieldSchema = (field: Field): Any => ("~field" in field ? field.schema : field)

const structOf = <const F extends Fields>(fields: F, excess: "reject" | "drop"): Struct<F> => ({
  fields,
  parse: (input, path) => {
    if (!isRecord(input)) return issue(path, "Expected an object")
    const decoded: { [key: string]: Json } = {}
    for (const [name, field] of Object.entries(fields)) {
      const each = Object.hasOwn(input, name) ? input[name] : undefined
      if (each === undefined && "~field" in field) {
        if (field["~field"] === "default") decoded[name] = field.value
        continue
      }
      if (each === undefined) return issue([...path, name], "Missing key")
      const value = fieldSchema(field).parse(each, [...path, name])
      if (!value.ok) return value
      decoded[name] = value.value
    }
    const unnamed = excess === "drop" ? undefined : Object.keys(input).find((name) => !Object.hasOwn(fields, name))
    // SAFETY: each field was decoded by its own schema, or filled with its default, which is what InferStruct states
    return unnamed === undefined ? ok(decoded as InferStruct<F>) : issue([...path, unnamed], "Unexpected key")
  },
  json: {
    type: "object",
    properties: Object.fromEntries(Object.entries(fields).map(([name, field]) => [
      name,
      "~field" in field && field["~field"] === "default" ? { ...field.schema.json, default: field.value } : fieldSchema(field).json
    ])),
    required: Object.entries(fields).flatMap(([name, field]) => ("~field" in field ? [] : [name])),
    additionalProperties: excess === "drop"
  }
})

/** An object with exactly these fields: a key it does not name is rejected. */
export const struct = <const F extends Fields>(fields: F): Struct<F> => structOf(fields, "reject")

/** An object with these fields, decoded without any key it does not name: a record a newer writer may have added to. */
export const strippedStruct = <const F extends Fields>(fields: F): Struct<F> => structOf(fields, "drop")

export const optional = <S extends Any>(schema: S): Optional<S> => ({ "~field": "optional", schema })

export const withDefault = <S extends Any>(schema: S, value: Infer<S>): Defaulted<S> => ({ "~field": "default", schema, value })

const isStruct = (schema: Any): schema is Struct<Fields> => "fields" in schema

const discriminatorsOf = (member: Any): ReadonlyArray<readonly [string, Json]> =>
  isStruct(member)
    ? Object.entries(member.fields).flatMap(([name, field]) =>
      isLiteral(field) && field.literals.length === 1 ? [[name, field.literals[0]!] as const] : [])
    : []

/**
 * The first member that decodes the input. Members whose single-literal fields the input does not match are
 * skipped, so a tagged union reports the issue of the member its tag names; otherwise the deepest issue wins.
 */
export const union = <const M extends ReadonlyArray<Any>>(members: M): Schema<Infer<M[number]>, Encoded<M[number]>> => {
  const tagged = members.map((member) => ({ member, discriminators: discriminatorsOf(member) }))
  const tags = [...new Set(tagged.flatMap(({ discriminators }) => discriminators.map(([name]) => name)))]
  return {
    parse: (input, path) => {
      const candidates = tagged.filter(({ discriminators }) =>
        discriminators.every(([name, value]) => isRecord(input) && input[name] === value))
      if (candidates.length === 0 && tags.length === 1 && isRecord(input)) {
        return issue([...path, tags[0]!], `Expected one of ${shown(tagged.flatMap(({ discriminators }) => discriminators.map(([, value]) => value)))}`)
      }
      let deepest: SchemaIssue | null = null
      for (const { member } of candidates) {
        const decoded = member.parse(input, path)
        if (decoded.ok) return decoded
        if (deepest === null || decoded.error.path.length > deepest.path.length) deepest = decoded.error
      }
      return { ok: false, error: deepest ?? { path, message: "Expected a member of the union" } }
    },
    json: { anyOf: members.map((member) => member.json) }
  }
}

/** A rule a decoded value must also satisfy, and the JSON Schema keywords that state it. */
export interface Check<in A> {
  readonly test: (value: A) => true | string | SchemaIssue
  readonly json: (base: JsonSchema) => JsonSchema
}

/** `schema` with `checks` run, in order, on what it decodes. */
export const check = <S extends Any>(schema: S, ...checks: ReadonlyArray<Check<Infer<S>>>): S => ({
  ...schema,
  parse: (input: Json | undefined, path: Path) => {
    const decoded = schema.parse(input, path)
    if (!decoded.ok) return decoded
    for (const { test } of checks) {
      const passed = test(decoded.value)
      if (passed === true) continue
      return isText(passed) ? issue(path, passed) : issue([...path, ...passed.path], passed.message)
    }
    return decoded
  },
  json: checks.reduce((json, each) => ({ ...json, ...each.json(json) }), schema.json)
})

/** A rule stated as a function: `true`, or why not, optionally at a path under the value. */
export const refine = <A>(test: (value: A) => true | string | SchemaIssue): Check<A> => ({ test, json: () => ({}) })

export const between = (minimum: number, maximum: number): Check<number> => ({
  test: (value) => (value >= minimum && value <= maximum) || `Expected a value between ${minimum} and ${maximum}`,
  json: () => ({ minimum, maximum })
})

export const atLeast = (minimum: number): Check<number> => ({
  test: (value) => value >= minimum || `Expected a value of at least ${minimum}`,
  json: () => ({ minimum })
})

/** At most `maximum` characters of a string or items of an array. */
export const maxLength = (maximum: number): Check<string | ReadonlyArray<Json>> => ({
  test: (value) => value.length <= maximum || `Expected at most ${maximum} ${isText(value) ? "characters" : "items"}`,
  json: (base) => (base.type === "array" ? { maxItems: maximum } : { maxLength: maximum })
})

export const maxProperties = (maximum: number): Check<{ readonly [key: string]: Json }> => ({
  test: (value) => Object.keys(value).length <= maximum || `Expected at most ${maximum} properties`,
  json: () => ({ maxProperties: maximum })
})

/** Items that are pairwise distinct primitives. */
export const unique = (): Check<ReadonlyArray<Json>> => ({
  test: (value) => new Set(value).size === value.length || "Expected unique items",
  json: () => ({ uniqueItems: true })
})

/** `schema` with each decoded value replaced by `decode` of it, which must decode again as it is. */
export const normalize = <S extends Any>(schema: S, decode: (value: Infer<S>) => Infer<S>): S => ({
  ...schema,
  parse: (input: Json | undefined, path: Path) => {
    const decoded = schema.parse(input, path)
    return decoded.ok ? ok(decode(decoded.value)) : decoded
  }
})

export const describe = <S extends Any>(schema: S, description: string): S => ({ ...schema, json: { ...schema.json, description } })

export const decode = <S extends Any>(schema: S, input: Json): Result<Infer<S>, SchemaIssue> => schema.parse(input, [])

/** The value `input` decodes to; an input that does not decode throws, naming where and why. */
export const decodeOrThrow = <S extends Any>(schema: S, input: Json): Infer<S> => {
  const decoded = schema.parse(input, [])
  if (decoded.ok) return decoded.value
  throw new Error(`${decoded.error.path.join(".")}: ${decoded.error.message}`)
}

export const jsonSchemaOf = (schema: Any): JsonSchema => schema.json
