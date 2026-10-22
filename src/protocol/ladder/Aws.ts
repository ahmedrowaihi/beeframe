import { map, type Result } from "beeframe/base/Result"
import { AUDIO_CODECS, DYNAMIC_RANGES, FilterError, type FilterSpec, type Range, type Ranges, TRICKPLAY_TYPES, VIDEO_CODECS } from "./Ladder.ts"

/** The query parameter a client filters a manifest with, as AWS Elemental MediaPackage names it. */
export const AWS_FILTER_PARAM = "aws.manifestfilter"

/** The largest value any range bound may hold. */
const INT_MAX = 2_147_483_647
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

/** Sorted, each once, a single value as itself, so two filters that keep the same renditions write one query. */
const writtenRanges = (ranges: Ranges) =>
  [...new Set([...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([min, max]) => (min === max ? `${min}` : `${min}-${max}`)))].join(",")

const listOf = (name: string, value: string): Result<ReadonlyArray<string>, string> => {
  const values = value.split(",").map((each) => each.trim().toLowerCase())
  return values.some((each) => each === "") ? { ok: false, error: `${name} takes a comma-separated list, not "${value}"` } : { ok: true, value: values }
}

const oneOfOf = <A extends string>(name: string, allowed: ReadonlyArray<A>, value: string): Result<ReadonlyArray<A>, string> => {
  const listed = listOf(name, value)
  if (!listed.ok) return listed
  const found = listed.value.map((each) => allowed.find((candidate) => candidate === each))
  const missing = listed.value.find((_, position) => found[position] === undefined)
  return missing === undefined
    ? { ok: true, value: found.filter((each): each is A => each !== undefined) }
    : { ok: false, error: `${name} does not take "${missing}"; it takes ${allowed.join(", ")}` }
}

/** One `name:value` pair of the grammar: how it reads and how it is written back. */
interface Axis {
  readonly name: string
  readonly parse: (value: string) => Result<FilterSpec, string>
  readonly write: (spec: FilterSpec) => ReadonlyArray<string>
}

const rangeAxis = (name: string, max: number, fractions: boolean, get: (spec: FilterSpec) => Ranges | undefined, set: (ranges: Ranges) => FilterSpec): Axis => ({
  name,
  parse: (value) => map(rangesOf(name, max, fractions, value), set),
  write: (spec) => {
    const ranges = get(spec)
    return ranges === undefined ? [] : [`${name}:${writtenRanges(ranges)}`]
  }
})

const listAxis = <A extends string>(
  name: string,
  parse: (value: string) => Result<ReadonlyArray<A>, string>,
  get: (spec: FilterSpec) => ReadonlyArray<A> | undefined,
  set: (list: ReadonlyArray<A>) => FilterSpec
): Axis => ({
  name,
  parse: (value) => map(parse(value), set),
  write: (spec) => {
    const list = get(spec)
    return list === undefined ? [] : [`${name}:${[...list].sort().join(",")}`]
  }
})

/** The grammar's parameters, in the order a query is written back. */
const AXES: ReadonlyArray<Axis> = [
  rangeAxis("video_height", 32_767, false, (spec) => spec.height, (height) => ({ height })),
  rangeAxis("video_bitrate", INT_MAX, false, (spec) => spec.bitrate, (bitrate) => ({ bitrate })),
  rangeAxis("video_framerate", 999.999, true, (spec) => spec.framerate, (framerate) => ({ framerate })),
  rangeAxis("audio_bitrate", INT_MAX, false, (spec) => spec.audioBitrate, (audioBitrate) => ({ audioBitrate })),
  rangeAxis("audio_channels", 32_767, false, (spec) => spec.channels, (channels) => ({ channels })),
  rangeAxis("audio_sample_rate", INT_MAX, false, (spec) => spec.sampleRate, (sampleRate) => ({ sampleRate })),
  listAxis("audio_language", (value) => listOf("audio_language", value), (spec) => spec.audioLanguages, (audioLanguages) => ({ audioLanguages })),
  listAxis("subtitle_language", (value) => listOf("subtitle_language", value), (spec) => spec.subtitleLanguages, (subtitleLanguages) => ({ subtitleLanguages })),
  listAxis("video_codec", (value) => oneOfOf("video_codec", VIDEO_CODECS, value), (spec) => spec.videoCodecs, (videoCodecs) => ({ videoCodecs })),
  listAxis("audio_codec", (value) => oneOfOf("audio_codec", AUDIO_CODECS, value), (spec) => spec.audioCodecs, (audioCodecs) => ({ audioCodecs })),
  listAxis(
    "video_dynamic_range",
    (value) => oneOfOf("video_dynamic_range", DYNAMIC_RANGES, value),
    (spec) => spec.dynamicRanges,
    (dynamicRanges) => ({ dynamicRanges })
  ),
  listAxis("trickplay_type", (value) => oneOfOf("trickplay_type", TRICKPLAY_TYPES, value), (spec) => spec.trickplayTypes, (trickplayTypes) => ({ trickplayTypes })),
  rangeAxis("trickplay_height", INT_MAX, false, (spec) => spec.trickplayHeight, (trickplayHeight) => ({ trickplayHeight }))
]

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
    const axis = AXES.find((each) => each.name === name)
    if (axis === undefined) return refuse(`${name} is not a filter parameter`)
    const parsed = axis.parse(value)
    if (!parsed.ok) return refuse(parsed.error)
    spec = { ...spec, ...parsed.value }
  }
  return { ok: true, value: spec }
}

/**
 * A filter written back as an `aws.manifestfilter` query, in one fixed order: two specs that keep the same
 * renditions are one string, and so one cache entry.
 */
export const queryOf = (spec: FilterSpec): string => AXES.flatMap((axis) => axis.write(spec)).join(";")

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
