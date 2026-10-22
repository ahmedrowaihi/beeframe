import type { Result } from "./Result.ts"

export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json }

export const isText = <V>(value: V): value is Extract<V, string> => Object(value) instanceof String

/** A finite number: what JSON can hold. */
export const isNumber = <V>(value: V): value is Extract<V, number> => Object(value) instanceof Number && Number.isFinite(value)

/** An object that is not an array. */
export const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } =>
  value !== null && value !== undefined && !Array.isArray(value) && value === Object(value)

/** `text` as JSON, or the parser's message. */
export const parseJson = (text: string): Result<Json, string> => {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (cause) {
    if (cause instanceof SyntaxError) return { ok: false, error: cause.message }
    throw cause
  }
}
