import { base64UrlOf, bytesOfBase64Url } from "beeframe/base/Bytes"
import { type Json, parseJson } from "beeframe/base/Json"
import { err, type Result } from "beeframe/base/Result"
import { decode } from "beeframe/schema/Schema"
import { ScenarioSpec } from "../media/Spec.ts"

/**
 * Keys in order and no incidental whitespace: two specs that mean the same thing read the same. A scenario's id is a
 * digest of this form, so sender and receiver reach it under one id.
 */
export const canonical = (value: Json): string => {
  if (value === null || Object(value) !== value) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`
}

/** What a share string starts with, so a later encoding can be told from this one. */
const PREFIX = "cb1."

/**
 * The spec as one line of Base64url, safe in a URL, a message and a shell argument. A scenario is its spec and nothing
 * else, so the spec itself travels and the receiver rebuilds the stream.
 */
export const shareOf = (spec: ScenarioSpec): string => `${PREFIX}${base64UrlOf(new TextEncoder().encode(canonical(spec)))}`

/** The spec a share string carries, or a failure: it is pasted by hand and arrives however it arrives. */
export const specOf = (share: string): Result<ScenarioSpec, string> => {
  if (!share.startsWith(PREFIX)) return err(`A shared scenario starts with \`${PREFIX}\`.`)
  const bytes = bytesOfBase64Url(share.slice(PREFIX.length))
  if (bytes === undefined) return err("A shared scenario is Base64url; this is not.")
  const json = parseJson(new TextDecoder().decode(bytes))
  const spec = json.ok ? decode(ScenarioSpec, json.value) : json
  return spec.ok ? spec : err("A shared scenario does not hold a scenario spec.")
}
