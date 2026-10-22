import { map, type Result } from "beeframe/base/Result"
import { AXES, type Axis, FilterError, type FilterSpec, type Range, type Ranges } from "./Ladder.ts"

/** The query parameter a client filters a manifest with, as AWS Elemental MediaPackage names it. */
export const AWS_FILTER_PARAM = "aws.manifestfilter"

/** Characters a whole filter query may hold. */
const QUERY_MAX = 1024

const rangeOf = (name: string, max: number, fractions: boolean, value: string): Result<Range, string> => {
  const number = fractions ? "\\d+(?:\\.\\d{1,3})?" : "\\d+"
  const found = new RegExp(`^(${number})(?:-(${number}))?$`).exec(value)
  if (found === null) return { ok: false, error: `${name} takes a${fractions ? "" : " whole-number"} value or range such as 0-${max}, not "${value}"` }
  const [min, top] = [Number(found[1]), Number(found[2] ?? found[1])]
  if (top > max) return { ok: false, error: `${name} reaches at most ${max}, not ${top}` }
  if (min > top) return { ok: false, error: `${name} states ${min}-${top}, whose minimum is above its maximum` }
  return { ok: true, value: [min, top] }
}

/** MediaPackage's `min1-max1,min2-max2,value1`: any of them keeps a rendition. */
const rangesOf = (name: string, max: number, fractions: boolean, value: string): Result<Ranges, string> => {
  const ranges: Array<Range> = []
  for (const each of value.split(",").map((part) => part.trim())) {
    const range = rangeOf(name, max, fractions, each)
    if (!range.ok) return range
    ranges.push(range.value)
  }
  return { ok: true, value: ranges }
}

const writtenRanges = (ranges: Ranges) =>
  [...new Set([...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([min, max]) => (min === max ? `${min}` : `${min}-${max}`)))].join(",")

const listOf = (name: string, value: string): Result<ReadonlyArray<string>, string> => {
  const values = value.split(",").map((each) => each.trim().toLowerCase())
  return values.some((each) => each === "") ? { ok: false, error: `${name} takes a comma-separated list, not "${value}"` } : { ok: true, value: values }
}

const parsed = (axis: Axis, value: string): Result<FilterSpec, string> => {
  if (axis.kind === "ranges") return map(rangesOf(axis.name, axis.max, axis.fractions, value), axis.set)
  const values = listOf(axis.name, value)
  if (!values.ok) return values
  const spec = axis.set(values.value)
  return spec.ok ? spec : { ok: false, error: `${axis.name} does not take "${spec.error}"; it takes ${axis.allowed?.join(", ")}` }
}

const written = (axis: Axis, spec: FilterSpec): ReadonlyArray<string> => {
  if (axis.kind === "ranges") {
    const ranges = axis.get(spec)
    return ranges === undefined ? [] : [`${axis.name}:${writtenRanges(ranges)}`]
  }
  const list = axis.get(spec)
  return list === undefined ? [] : [`${axis.name}:${[...list].sort().join(",")}`]
}

/**
 * The `aws.manifestfilter` grammar: `name:value` pairs joined by `;`, each value a comma-separated list of
 * inclusive `min-max` ranges and single values, or of names, nothing case-sensitive. An empty query filters nothing.
 */
export const specOf = (query: string): Result<FilterSpec, FilterError> => {
  const refuse = (error: string): Result<FilterSpec, FilterError> => ({ ok: false, error: new FilterError({ error }) })
  if (query.length > QUERY_MAX) return refuse(`A filter query holds at most ${QUERY_MAX} characters, not ${query.length}`)
  const trimmed = query.trim()
  if (trimmed === "") return { ok: true, value: {} }
  let spec: FilterSpec = {}
  const seen = new Set<string>()
  for (const pair of trimmed.split(";")) {
    const [named, value, ...rest] = pair.split(":").map((part) => part.trim())
    if (named === undefined || value === undefined || rest.length > 0 || named === "" || value === "") return refuse(`"${pair}" is not one name and one value`)
    const name = named.toLowerCase()
    if (seen.has(name)) return refuse(`${name} is given more than once`)
    seen.add(name)
    const axis = Object.values(AXES).find((each) => each.name === name)
    if (axis === undefined) return refuse(`${name} is not a filter parameter`)
    const read = parsed(axis, value)
    if (!read.ok) return refuse(read.error)
    spec = { ...spec, ...read.value }
  }
  return { ok: true, value: spec }
}

/**
 * A filter written back as an `aws.manifestfilter` query, in one fixed order: two specs that keep the same
 * renditions are one string, and so one cache entry.
 */
export const queryOf = (spec: FilterSpec): string => Object.values(AXES).flatMap((axis) => written(axis, spec)).join(";")

/**
 * The filter a request's `aws.manifestfilter` query states, as MediaPackage reads it: the origin's
 * `SERVE_DEFAULTS.filterOf`. `undefined` when it states none; a `FilterError` when the query is malformed
 * or given more than once.
 */
export const awsManifestFilter = (request: Request): FilterSpec | undefined | FilterError => {
  const values = new URL(request.url).searchParams.getAll(AWS_FILTER_PARAM)
  if (values.length > 1) return new FilterError({ error: `${AWS_FILTER_PARAM} is given more than once` })
  if (values[0] === undefined || values[0].trim() === "") return undefined
  const spec = specOf(values[0])
  return spec.ok ? spec.value : spec.error
}
