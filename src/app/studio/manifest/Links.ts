import { decodedUri } from "beeframe/base/Uri"
import { fileOf, resolved } from "beeframe/breaks/Url"
import { isMaster } from "beeframe/breaks/Hls"

const KEY_TAG = /^#EXT-X-(SESSION-)?KEY:/
const URI_ATTRIBUTE = /([:,])URI="([^"]*)"/g
const UPSTREAM_ATTRIBUTE = /([:,])(SERVER-URI|X-ASSET-URI|X-ASSET-LIST)="([^"]*)"/g

/** What one served playlist or MPD lets the player fetch: local paths by `comparableOf`, and DASH templates as patterns. */
export interface Listing {
  readonly paths: ReadonlyMap<string, string>
  readonly patterns: ReadonlyArray<RegExp>
}

/** A listing the load that serves it is still filling. */
export interface ListingDraft extends Listing {
  readonly paths: Map<string, string>
  readonly patterns: Array<RegExp>
}

const MSN = "_HLS_msn"
const DIRECTIVES = [MSN, "_HLS_part", "_HLS_skip"].join("|")
const DIRECTIVE = new RegExp(`[?&](${DIRECTIVES})=`)
const DIRECTIVE_NAME = new RegExp(`^(${DIRECTIVES})$`)
const ADDED_NAME = new RegExp(`^(CMCD|${DIRECTIVES})$`)
const MSN_VALUE = new RegExp(`([?&]${MSN}=)(\\d+)`)
/** How many of a playlist's listings stay resolvable: a memory cap, so how far a paused player may lag is the deployment's. */
export const LISTINGS_KEPT = 3

export const isDirective = (url: URL): boolean => DIRECTIVE.test(url.search)

const without = (path: string, dropped: RegExp): string => {
  const at = path.indexOf("?")
  if (at === -1) return path
  const kept = path.slice(at + 1).split("&").filter((pair) => !dropped.test(pair.split("=")[0]!))
  return kept.length === 0 ? path.slice(0, at) : `${path.slice(0, at)}?${kept.join("&")}`
}

const decoded = (text: string) => decodedUri(text) ?? text

/** Form-decoded, order kept: a player may re-encode a query it was given (`==` as `%3D%3D`, `+` as `%20`). */
const comparableOf = (path: string): string => {
  const at = path.indexOf("?")
  return at === -1 ? decoded(path) : `${decoded(path.slice(0, at))}?${new URLSearchParams(path.slice(at + 1)).toString()}`
}

export const listPath = (listing: ListingDraft, path: string): void => {
  listing.paths.set(comparableOf(path), path)
}

/** The listed path as upstream wrote it, plus the request's delivery directives. */
export const withDirectives = (listed: string, path: string): string => {
  const at = path.indexOf("?")
  const pairs = at === -1 ? [] : path.slice(at + 1).split("&").filter((pair) => DIRECTIVE_NAME.test(pair.split("=")[0]!))
  if (pairs.length === 0) return listed
  return `${listed}${listed.includes("?") ? "&" : "?"}${pairs.join("&")}`
}

/** A playlist's latest listings, newest first. */
export const listingsWith = (kept: ReadonlyArray<Listing>, listing: Listing, limit: number): ReadonlyArray<Listing> =>
  [listing, ...kept].slice(0, limit)

/**
 * The path one of the run's listings names for a request, in the listing's own bytes; `null` when none does.
 * The request is matched without the CMCD and delivery directives the player adds to what it was given.
 */
export const listedAs = (listed: ReadonlyMap<string, ReadonlyArray<Listing>>, path: string): string | null => {
  const wanted = without(path, ADDED_NAME)
  const comparable = comparableOf(wanted)
  for (const listings of listed.values()) {
    for (const { paths, patterns } of listings) {
      const raw = paths.get(comparable)
      if (raw !== undefined) return raw
      if (patterns.some((pattern) => pattern.test(wanted))) return wanted
    }
  }
  return null
}

/** A tail that could name anything but what its key's directory holds: an absolute URL, a rooted path or a dot segment. */
export const escapes = (tail: string): boolean =>
  /^[a-zA-Z][\w+.-]*:\/\//.test(tail) || tail.startsWith("/") || tail.startsWith("\\") ||
  fileOf(tail).split(/[/\\]/).some((segment) =>
    decodedUri(segment)?.split(/[/\\]/).some((each) => /^\.{1,2}$/.test(each)) ?? true
  )

/** `_HLS_msn` names the sequence numbers the run served; upstream responds in its own. */
export const unshifted = (url: URL, shift: number): URL => {
  if (shift === 0) return url
  return new URL(url.href.replace(MSN_VALUE, (_, name: string, msn: string) => `${name}${Math.max(0, Number(msn) - shift)}`))
}

export interface Mapping {
  readonly base: string
  readonly playlist: boolean
}

export interface Local extends Mapping {
  readonly key: string
  readonly path: string
}

/** `~<key>/<file and query>`: `keyOf` hashes the directory and its kind; the directory stops before a DASH `$` identifier. */
export const localOf = (url: URL, playlist: boolean, keyOf: (named: string) => string): Local => {
  const href = url.href.split("#")[0]!
  const path = href.split("?")[0]!
  const head = path.includes("$") ? path.slice(0, path.indexOf("$")) : path
  const base = head.slice(0, head.lastIndexOf("/") + 1)
  const key = keyOf(`${playlist ? "playlist" : "media"} ${base}`)
  return { key, base, playlist, path: `~${key}/${href.slice(base.length)}` }
}

/** A path `localOf` wrote, as its key and what follows it; `null` for any other. */
export const localPartsOf = (path: string): { readonly key: string; readonly tail: string } | null => {
  const at = path.indexOf("/")
  return path.startsWith("~") && at !== -1 ? { key: path.slice(1, at), tail: path.slice(at + 1) } : null
}

/**
 * Rewrites every URI line and `URI="…"` attribute to its local path, resolved against the URL the playlist was retrieved
 * from (RFC 3986 5.1.3). Key, content steering and interstitial URIs go absolute to upstream instead.
 */
const rewriteHls = (text: string, from: URL, local: (url: URL, playlist: boolean) => string): string => {
  const master = isMaster(text)
  return text.split("\n").map((line) => {
    const end = line.endsWith("\r") ? "\r" : ""
    const body = line.slice(0, line.length - end.length)
    if (body.trim() === "") return line
    if (!body.startsWith("#")) {
      const url = resolved(body.trim(), from)
      return url === null ? line : local(url, master) + end
    }
    if (!body.includes(`URI="`) && !body.includes(`X-ASSET-LIST="`)) return line
    const key = KEY_TAG.test(body)
    const playlist = master ? !body.startsWith("#EXT-X-SESSION-DATA:") : body.startsWith("#EXT-X-RENDITION-REPORT:")
    return body
      .replace(UPSTREAM_ATTRIBUTE, (attribute: string, separator: string, name: string, uri: string) => {
        const url = URL.parse(uri, from)
        return url === null ? attribute : `${separator}${name}="${url.href}"`
      })
      .replace(URI_ATTRIBUTE, (attribute: string, separator: string, uri: string) => {
        const url = key ? URL.parse(uri, from) : resolved(uri, from)
        if (url === null) return attribute
        return `${separator}URI="${key ? url.href : local(url, playlist)}"`
      }) + end
  }).join("\n")
}


/**
 * One served copy's links: every upstream link becomes `<prefix>~<key>/<file and query>`, and what the copy
 * lets the player fetch is recorded as it is rewritten — `listing` so a later request resolves back to its
 * upstream URL, `mappings` for the upstream directory each key stands for.
 */
export interface Links {
  readonly listing: ListingDraft
  readonly mappings: Map<string, Mapping>
  /** A URL's local path as the served bytes name it: prefixed, listed and mapped. */
  readonly local: (url: URL, playlist: boolean) => string
  /** Lists a path this copy serves that no upstream link was rewritten to, such as a stitched ad slot. */
  readonly list: (path: string) => void
  /** Every URI line and `URI="…"` attribute of an HLS playlist, rewritten and recorded. */
  readonly hls: (text: string, from: URL) => string
}

/** `known` names the keys whose mapping the caller already holds, so this copy does not record them again. */
export const linksOf = ({ known, localOf, prefix }: {
  readonly prefix: string
  readonly localOf: (url: URL, playlist: boolean) => Local
  readonly known: (key: string) => boolean
}): Links => {
  const listing: ListingDraft = { paths: new Map(), patterns: [] }
  const mappings = new Map<string, Mapping>()
  const local = (url: URL, playlist: boolean) => {
    const { base, key, path } = localOf(url, playlist)
    if (!known(key)) mappings.set(key, { base, playlist })
    listPath(listing, path)
    return `${prefix}${path}`
  }
  return {
    listing,
    mappings,
    local,
    list: (path) => listPath(listing, path),
    hls: (text, from) => rewriteHls(text, from, local)
  }
}
