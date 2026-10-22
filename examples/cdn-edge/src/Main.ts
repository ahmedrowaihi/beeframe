import { readFileSync } from "node:fs"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { receiverOf } from "beeframe/ingest/Receiver"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { memoryStore } from "beeframe/store/Store"
import { type Claims, decide, type EdgeRequest, type EdgeRules, keeps, listedIn, TOP_DOCUMENTS } from "./Edge.ts"

export const RULES: EdgeRules = { issuer: "https://backend.example", audience: "cdn.example", topDocuments: TOP_DOCUMENTS }

export const NOW = 1_800_000_000

/** What a backend mints for one viewer of channel ch1, as the edge's crypto hands it over once verified. */
export const CLAIMS: Claims = {
  iss: RULES.issuer,
  aud: RULES.audience,
  exp: NOW + 3600,
  catu: { host: { exact: "cdn.example" }, path: { prefix: "/streams/ch1/" } },
  catm: ["GET", "HEAD"],
  catgeoiso3166: ["SA"],
  filter: "video_height:0-720"
}

const PUSHES = ["v0/init.cmfv", "v0/1.cmfv", "v0/2.cmfv", "v0/3.cmfv", "a0/init.cmfa", "a0/1.cmfa", "a0/2.cmfa", "a0/3.cmfa"]

const pushedBytes = (push: string) => new Uint8Array(readFileSync(new URL(`../pushed/${push.replace("/", "-")}`, import.meta.url)))

interface Fetched {
  readonly line: string
  readonly body: string
}

/** This deployment serves streams under `/streams/`, and the origin serves `/<stream name>/<file>`: its router strips the prefix. */
const underStreams = (fetch: (request: Request) => Promise<Response>) => (request: Request) => {
  const url = new URL(request.url)
  if (!url.pathname.startsWith("/streams/")) return Promise.resolve(new Response(null, { status: 404 }))
  url.pathname = url.pathname.slice("/streams".length)
  return fetch(new Request(url, request))
}

/** A CDN in front of the deployment: the edge decides, then the origin serves what it lets through. */
const cdnOf = (origin: (request: Request) => Promise<Response>) => {
  const fetched = async (url: string, forward: string): Promise<Fetched> => {
    const response = await origin(new Request(new URL(forward, url)))
    return { line: `${new URL(url).pathname}  origin ${forward} ${response.status}`, body: await response.text() }
  }
  return async (url: string, claims: Claims = CLAIMS, overrides: Partial<EdgeRequest> = {}): Promise<Fetched> => {
    const path = new URL(url).pathname
    const decision = decide(claims, { method: "GET", url, country: "SA", now: NOW, ...overrides }, RULES)
    if (decision._tag === "Refused") return { line: `${path}  ${decision.status} ${decision.reason}`, body: "" }
    const { held } = decision
    if (held !== undefined && !keeps((await fetched(url, held.master)).body, held)) {
      return { line: `${path}  403 the token's filter does not keep ${held.rendition}`, body: "" }
    }
    return fetched(url, decision.forward)
  }
}

/**
 * Push a channel, then play it through the edge: every playlist and segment a player requests. Every
 * stream name is the channel pushed under it.
 */
export const played = async () => {
  const receiver = receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })
  const origin = serve({
    ...SERVE_DEFAULTS,
    fetch,
    streamOf: ({ name }) => ({ source: { live: receiver.liveSourceOf(name), manifests: LIVE_MANIFESTS } })
  })
  try {
    for (const push of PUSHES) {
      const body = pushedBytes(push)
      await receiver.fetch(new Request(`https://ingest.example/ch1/${push}`, { method: "PUT", body, headers: { "content-length": String(body.length) } }))
    }
    const cdn = cdnOf(underStreams(origin.fetch))
    const master = "https://cdn.example/streams/ch1/master.m3u8"
    const top = await cdn(master)
    const lines = [top.line]
    for (const child of listedIn(top.body).map((uri) => new URL(uri, master).href)) {
      const playlist = await cdn(child)
      lines.push(playlist.line)
      for (const media of listedIn(playlist.body)) lines.push((await cdn(new URL(media, child).href)).line)
    }
    lines.push(
      (await cdn("https://cdn.example/streams/ch2/master.m3u8")).line,
      (await cdn(`${master}?aws.manifestfilter=video_height:1080-2160`)).line,
      (await cdn(master, { ...CLAIMS, exp: NOW - 1 })).line,
      (await cdn(master, CLAIMS, { country: "US" })).line,
      (await cdn("https://cdn.example/streams/ch1/v0/0.m4s", { ...CLAIMS, filter: "video_height:360-720" })).line,
      (await cdn("https://cdn.example/streams/ch1/a0/0.m4s", { ...CLAIMS, filter: "video_height:360-720" })).line
    )
    return lines
  } finally {
    await origin.close()
  }
}

if (import.meta.main) console.log((await played()).join("\n"))
