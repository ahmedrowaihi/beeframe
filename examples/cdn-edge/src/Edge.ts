import { type Json } from "beeframe/base/Json"
import { type Result } from "beeframe/base/Result"
import { intersectionOf, ladderOf } from "beeframe/ladder"
import { AWS_FILTER_PARAM, queryOf, specOf } from "beeframe/ladder/Aws"
import { MANIFESTS } from "beeframe/packager/Manifest"
import { array, decode, type Infer, optional, record, string, number, struct, union } from "beeframe/schema/Schema"

// An edge's decision on a token its own crypto has verified: a covered request is forwarded to the origin,
// whose responses the CDN caches by their cache-control. `filter` is the one claim that is not
// CAT's: what the viewer is entitled to, in the `aws.manifestfilter` grammar. It narrows a top document's
// filter, and holds every other request to a rendition the master beside it keeps under that filter.

/**
 * A verified token's claims by the names CTA-5007-B gives them, to decode what the edge's CAT library hands
 * over. `catu` is each URI component the token restricts, to a match type and its value: kept whole here,
 * so a restriction `decide` cannot read is refused there rather than dropped while decoding.
 */
export const Claims = struct({
  iss: string,
  aud: union([string, array(string)]),
  exp: number,
  nbf: optional(number),
  catu: optional(record(string, record(string, string))),
  catm: optional(array(string)),
  catgeoiso3166: optional(array(string)),
  filter: optional(string)
})

export type Claims = Infer<typeof Claims>

/** The claims this edge reads out of a verified claim set; one it does not enforce, such as `cti`, is left to whoever reads it. */
export const claimsOf = (verified: { readonly [claim: string]: Json }) =>
  decode(Claims, Object.fromEntries(Object.entries(verified).filter(([claim]) => Object.hasOwn(Claims.fields, claim))))

export interface EdgeRules {
  readonly issuer: string
  readonly audience: string
  /** The file names a filter applies to: the documents a player starts from, and no playlist they list. */
  readonly topDocuments: ReadonlyArray<string>
}

export const TOP_DOCUMENTS: ReadonlyArray<string> = [MANIFESTS.hls, MANIFESTS.dash]

export interface EdgeRequest {
  readonly method: string
  /** The absolute URL requested, with the token already taken off it. */
  readonly url: string
  /** ISO 3166 alpha-2, as the edge locates the viewer. */
  readonly country: string
  /** Seconds since the epoch. */
  readonly now: number
}

export type Decision =
  | { readonly _tag: "Refused"; readonly status: 401 | 403; readonly reason: string }
  | {
    readonly _tag: "Passed"
    /** The path and query to send the origin, with a top document's filter narrowed to the token's. */
    readonly forward: string
    /** The rendition the token's filter must keep before this is served, which `keeps` checks. */
    readonly held: Held | undefined
  }

/** A request below a top document, and the master that says whether the token's filter keeps it. */
export interface Held {
  /** The directory the request is under, which the master lists its playlist in. */
  readonly rendition: string
  readonly filter: string
  /** The path of the master beside that directory, read unfiltered. */
  readonly master: string
}

const refused = (status: 401 | 403, reason: string): Decision => ({ _tag: "Refused", status, reason })

const MATCHES = new Map<string, (value: string, pattern: string) => boolean>([
  ["exact", (value, pattern) => value === pattern],
  ["prefix", (value, pattern) => value.startsWith(pattern)],
  ["suffix", (value, pattern) => value.endsWith(pattern)],
  ["contains", (value, pattern) => value.includes(pattern)]
])

const componentsOf = (url: URL) => {
  const at = url.pathname.lastIndexOf("/")
  return new Map([
    ["scheme", url.protocol.slice(0, -1)],
    ["host", url.hostname],
    ["path", url.pathname],
    ["query", url.search.slice(1)],
    ["parentpath", url.pathname.slice(0, at + 1)],
    ["filename", url.pathname.slice(at + 1)]
  ])
}

/** The first `catu` component this URL fails, or one this edge cannot check; `undefined` when it is covered. */
const uncovered = (catu: NonNullable<Claims["catu"]>, url: URL) => {
  const components = componentsOf(url)
  return Object.entries(catu).find(([name, match]) => {
    const value = components.get(name)
    const restrictions = Object.entries(match)
    const test = restrictions.length === 1 ? MATCHES.get(restrictions[0]![0]) : undefined
    return value === undefined || test === undefined || !test(value, restrictions[0]![1])
  })?.[0]
}

/** The request's filter narrowed to the token's, or why nothing satisfies both. */
const heldFilter = (requested: string, entitled: string): Result<string, string> => {
  const request = specOf(requested)
  const entitlement = specOf(entitled)
  if (!request.ok) return { ok: false, error: request.error.error }
  if (!entitlement.ok) return { ok: false, error: `the token's filter: ${entitlement.error.error}` }
  const both = intersectionOf(request.value, entitlement.value)
  return both === undefined ? { ok: false, error: "the filter requests nothing the token is entitled to" } : { ok: true, value: queryOf(both) }
}

/** The directory a request is under and the master one level above it; a file beside a master has no such master, so nothing keeps it. */
const heldOf = (path: string, filter: string): Held => {
  const file = path.lastIndexOf("/")
  const dir = path.lastIndexOf("/", file - 1)
  return { rendition: path.slice(dir + 1, file), filter, master: `${path.slice(0, dir + 1)}${MANIFESTS.hls}` }
}

/** The URIs a playlist lists, on its own lines and in `URI` attributes. */
export const listedIn = (playlist: string): ReadonlyArray<string> =>
  playlist.split("\n").flatMap((line) => {
    const uri = line.startsWith("#") ? /URI="([^"]*)"/.exec(line)?.[1] : line.trim()
    return uri === undefined || uri === "" ? [] : [uri]
  })

/** Whether the unfiltered master, filtered to the token's filter, still lists the held rendition. */
export const keeps = (master: string, held: Held): boolean => {
  const entitled = specOf(held.filter)
  const kept = entitled.ok ? ladderOf(master, entitled.value, null) : entitled
  return kept.ok && listedIn(kept.value).some((uri) => uri.startsWith(`${held.rendition}/`))
}

/**
 * Whether a viewer's request goes through, and where to. A `catu` restriction this cannot check is a
 * refusal: one the edge does not understand is one it would otherwise not enforce.
 */
export const decide = (token: Claims, request: EdgeRequest, rules: EdgeRules): Decision => {
  if (token.iss !== rules.issuer) return refused(401, `the token is issued by ${token.iss}`)
  if (![token.aud].flat().includes(rules.audience)) return refused(401, "the token is for another audience")
  if (request.now >= token.exp) return refused(401, "the token has expired")
  if (token.nbf !== undefined && request.now < token.nbf) return refused(401, "the token is not valid yet")
  if (token.catm !== undefined && !token.catm.includes(request.method.toUpperCase())) return refused(403, `the token does not allow ${request.method}`)
  if (token.catgeoiso3166 !== undefined && !token.catgeoiso3166.includes(request.country.toUpperCase())) {
    return refused(403, `the token does not cover ${request.country}`)
  }
  const url = new URL(request.url)
  const missed = token.catu === undefined ? undefined : uncovered(token.catu, url)
  if (missed !== undefined) return refused(403, `the token does not cover this URL's ${missed}`)
  let forwarded = url.search.slice(1)
  const top = rules.topDocuments.includes(url.pathname.slice(url.pathname.lastIndexOf("/") + 1))
  if (top && token.filter !== undefined) {
    const query = new URLSearchParams(url.search)
    const narrowed = heldFilter(query.getAll(AWS_FILTER_PARAM).join(";"), token.filter)
    if (!narrowed.ok) return refused(403, narrowed.error)
    query.delete(AWS_FILTER_PARAM)
    if (narrowed.value !== "") query.set(AWS_FILTER_PARAM, narrowed.value)
    forwarded = query.toString()
  }
  return {
    _tag: "Passed",
    forward: forwarded === "" ? url.pathname : `${url.pathname}?${forwarded}`,
    held: top || token.filter === undefined ? undefined : heldOf(url.pathname, token.filter)
  }
}
