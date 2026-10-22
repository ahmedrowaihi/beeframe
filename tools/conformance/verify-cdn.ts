/**
 * Every caching claim the origin makes, held against real shared caches: the official Varnish image with its stock
 * VCL, and the official nginx image with the `proxy_cache` block `docs/cdn.md` gives, each in Docker in front of an
 * origin and ingest receiver of its own mounted in this process. Each cache fills from a port only it reaches, so a
 * hit is a request the origin never saw. Needs Docker.
 */
import { pathToFileURL } from "node:url"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { until } from "beeframe/gen/Testing"
import { INGEST_DEFAULTS, receiverOf } from "beeframe/ingest/Ingest"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { memoryStore } from "beeframe/store/Store"
import { fileFetch, uriLines } from "beeframe/packager/fixtures/Served"
import { check } from "./harness.ts"
import { partsIn } from "./Readings.ts"
import { launched } from "./launched.ts"
import { originAt, receiverAt, routed } from "./mounted.ts"
import { publisherAt } from "./publisher.ts"
import { exit, onExit, tempDir } from "./teardown.ts"

/** A finished stream's manifest age, short so revalidation happens inside a run. */
const MANIFEST_SECONDS = 2
const LL_CHUNKS = 2
const SLACK_MS = 300
/** Longer than any held reload or growing segment a claim waits on. */
const REQUEST_MS = 15_000
/** Long enough for the background revalidation a stale response set off to land before the next request. */
const REVALIDATED_MS = 300
/** Long enough for requests just sent to reach the origin and be held there, or a push to reach them, before the next push. */
const IN_FLIGHT_MS = 700

const fixture = (name: string) => pathToFileURL(new URL(`../../src/stream/packager/fixtures/${name}`, import.meta.url).pathname).href
/** 90p and 180p of one picture, so a filter has a rung to drop. */
const LADDER: Stream = { source: { files: [fixture("cmaf-video-sidx.mp4"), fixture("cmaf-video-180-sidx.mp4"), fixture("cmaf-audio-sidx.mp4")] } }
const ASSET: Stream = { source: { files: [pathToFileURL(new URL("../../assets/long.mp4", import.meta.url).pathname).href] } }

interface Cache {
  readonly name: string
  readonly image: string
  readonly run: (backend: string) => ReadonlyArray<string>
  readonly hit: (headers: Headers) => boolean
  readonly state: (headers: Headers) => string
  /** Served past its freshness while the cache refetches. */
  readonly stale: (headers: Headers) => boolean
  /** How long past `max-age` it may serve an object it holds fresh: nginx keeps time in whole seconds and expires an object only once that second has passed. */
  readonly freshnessSlackMs: number
  /** Whether a waiter on an object being filled, and a byte range of it, is sent bytes as they arrive, or only once the fill completes. */
  readonly servesWhileFilling: boolean
}

/** `docs/cdn.md`'s nginx block, with the live channels (every `live-*` stream) at their own location. */
const NGINX_CONF = `proxy_cache_path /var/cache/nginx/beeframe keys_zone=beeframe:10m;
server {
  listen 80;
  proxy_http_version 1.1;
  proxy_cache beeframe;
  proxy_cache_revalidate on;
  proxy_cache_lock on;
  add_header X-Cache-Status $upstream_cache_status always;
  location / {
    proxy_pass BACKEND;
  }
  location /v/live- {
    proxy_pass BACKEND;
    proxy_cache_bypass $http_range;
    proxy_no_cache $http_range;
    proxy_set_header Range $http_range;
    proxy_set_header If-Range $http_if_range;
  }
}
`

const nginxState = (headers: Headers) => String(headers.get("x-cache-status"))

const CACHES: ReadonlyArray<Cache> = [
  {
    name: "varnish",
    image: "varnish:9.0.3",
    run: (backend) => ["-e", `VARNISH_BACKEND_HOST=${backend}`],
    hit: (headers) => String(headers.get("x-varnish")).split(" ").length === 2,
    state: (headers) => String(headers.get("x-cache")),
    stale: (headers) => String(headers.get("x-cache")).includes("graced"),
    freshnessSlackMs: 0,
    servesWhileFilling: true
  },
  {
    name: "nginx",
    image: "nginx:1.29.3",
    run: (backend) => {
      const conf = join(tempDir("verify-cdn-nginx-"), "default.conf")
      writeFileSync(conf, NGINX_CONF.replaceAll("BACKEND", backend))
      return ["-v", `${conf}:/etc/nginx/conf.d/default.conf:ro`]
    },
    hit: (headers) => ["HIT", "STALE", "UPDATING"].includes(nginxState(headers)),
    state: nginxState,
    stale: (headers) => ["STALE", "UPDATING"].includes(nginxState(headers)),
    freshnessSlackMs: 1000,
    servesWhileFilling: false
  }
]

interface Reached {
  readonly path: string
  readonly status: number
  readonly range: string | null
  readonly ifNoneMatch: string | null
}

interface Seen {
  readonly status: number
  readonly headers: Headers
  readonly bytes: Uint8Array
  readonly text: string
  readonly xCache: string
  readonly age: number
  readonly hit: boolean
}

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 12)
const maxAgeOf = (headers: Headers) => Number(/max-age=(\d+)/.exec(String(headers.get("cache-control")))?.[1])
const targetOf = (playlist: string) => Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(playlist)?.[1])
const docker = (...args: ReadonlyArray<string>) => execFileSync("docker", args, { encoding: "utf8" }).trim()

/** Every claim's outcome, by claim and then by cache. */
const table = new Map<string, Map<string, boolean>>()

/** Every claim, through `cache` in front of an origin and receiver of its own. */
const verifyBehind = async (cache: Cache) => {
  const ingest = receiverOf({ ...INGEST_DEFAULTS, windowSeconds: 30, store: memoryStore() })
  /** `vod-query*` is the two-rung fixture ladder, any other `vod-*` the real asset; `live-plain-*` a channel offering no parts, any other name a low-latency channel. */
  const originOf = () => serve({
    ...SERVE_DEFAULTS,
    manifestMaxAgeSeconds: MANIFEST_SECONDS,
    fetch: fileFetch,
    streamOf: ({ name }) => {
      if (name.startsWith("vod-query")) return LADDER
      if (name.startsWith("vod-")) return ASSET
      return { source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, lowLatency: !name.startsWith("live-plain-") } } }
    }
  })
  const instances = [originOf(), originOf()] as const
  let filling = instances[0]
  const reached: Array<Reached> = []
  const reachedAt = (path: string) => reached.filter((each) => each.path === path)
  const counted = async (request: Request) => {
    const response = await filling.fetch(request)
    const url = new URL(request.url)
    reached.push({ path: `${url.pathname}${url.search}`, status: response.status, range: request.headers.get("range"), ifNoneMatch: request.headers.get("if-none-match") })
    return response
  }
  const fill = launched(routed([{ path: "/v/", methods: ["GET", "HEAD"], fetch: counted }]))
  const own = launched(routed([receiverAt("/ingest/", ingest), originAt("/v/", instances[0])]))
  const direct = await own.base
  const container = `beeframe-verify-cdn-${cache.name}`
  const stopCache = () => {
    try {
      docker("rm", "-f", container)
    } catch {
      return
    }
  }
  stopCache()
  onExit(stopCache)
  docker(
    "run", "-d", "--name", container, "--add-host", "host.docker.internal:host-gateway", "-p", "127.0.0.1::80",
    ...cache.run(`http://host.docker.internal:${new URL(await fill.base).port}`),
    cache.image
  )
  const base = `http://${docker("port", container, "80").split("\n")[0]}`
  if (!(await until(() => fetch(`${base}/v/vod-up/master.m3u8`).then((r) => r.ok, () => false), { timeoutMs: 10_000, everyMs: 100 }))) {
    throw new Error(`${cache.name} never reached the origin`)
  }

  const seen = async (at: string, path: string, headers: Record<string, string> = {}): Promise<Seen> => {
    const response = await fetch(`${at}/v${path}`, { headers, signal: AbortSignal.timeout(REQUEST_MS) })
    const bytes = new Uint8Array(await response.arrayBuffer())
    return {
      status: response.status,
      headers: response.headers,
      bytes,
      text: new TextDecoder().decode(bytes),
      xCache: cache.state(response.headers),
      age: Number(response.headers.get("age")),
      hit: cache.hit(response.headers)
    }
  }
  const through = (path: string, headers?: Record<string, string>) => seen(base, path, headers)
  const directly = (path: string, headers?: Record<string, string>) => seen(direct, path, headers)

  /** A claim and what was wrong with it: evidence when nothing was, and the evidence with every wrong thing when something was. */
  const claim = async (name: string, run: (wrong: Array<string>) => Promise<string>) => {
    const ok = await check(`[${cache.name}] ${name}`, async () => {
      const wrong: Array<string> = []
      const evidence = await run(wrong)
      return [wrong.length === 0, `${evidence}${wrong.length === 0 ? "" : `\n      | ${wrong.join("; ")}`}`]
    })
    table.set(name, (table.get(name) ?? new Map<string, boolean>()).set(cache.name, ok))
  }

  const publisher = publisherAt(`${direct}/ingest`)

  await claim("a segment and an init marked immutable are filled once and then served by the cache", async (wrong) => {
    const lines: Array<string> = []
    for (const path of ["/vod-immutable/v0/1.m4s", "/vod-immutable/v0/init.mp4", "/vod-immutable/a0/1.m4s"]) {
      const first = await through(path)
      const again = await Promise.all(Array.from({ length: 5 }, () => through(path)))
      const origin = await directly(path)
      if (!String(first.headers.get("cache-control")).includes("immutable")) wrong.push(`${path} states ${first.headers.get("cache-control")}`)
      if (first.hit) wrong.push(`${path}'s first request was a hit`)
      if (again.some((each) => !each.hit)) wrong.push(`${path} repeated: ${again.map((each) => each.xCache).join(", ")}`)
      if (reachedAt(path).length !== 1) wrong.push(`${path} reached the origin ${reachedAt(path).length} times`)
      if (again.some((each) => digest(each.bytes) !== digest(origin.bytes))) wrong.push(`${path} from the cache is not the origin's bytes`)
      lines.push(`${path}: ${first.headers.get("cache-control")}, ${first.xCache} then ${again.filter((each) => each.hit).length}/5 hits, origin reached ${reachedAt(path).length}x, sha ${digest(origin.bytes)}`)
    }
    return lines.join("\n      ")
  })

  await claim("a finished manifest is held for its max-age, then revalidated by ETag into a 304 from another origin instance", async (wrong) => {
    const paths = ["/vod-revalidate/master.m3u8", "/vod-revalidate/manifest.mpd"]
    const etagsOf = (index: 0 | 1) => Promise.all(["master.m3u8", "manifest.mpd", "v0/index.m3u8", "v0/init.mp4", "v0/1.m4s"].map((file) =>
      instances[index].fetch(new Request(`http://origin/vod-revalidate/${file}`)).then((response) => String(response.headers.get("etag")))))
    const [one, two] = await Promise.all([etagsOf(0), etagsOf(1)])
    if (one.join() !== two.join()) wrong.push(`two instances state different ETags: ${one.join(", ")} / ${two.join(", ")}`)
    const firsts = await Promise.all(paths.map((path) => through(path)))
    const held = await Promise.all(paths.map((path) => through(path)))
    await sleep((MANIFEST_SECONDS + 1) * 1000)
    filling = instances[1]
    const stale = await Promise.all(paths.map((path) => through(path)))
    await sleep(REVALIDATED_MS)
    const after = await Promise.all(paths.map((path) => through(path)))
    filling = instances[0]
    return paths.map((path, k) => {
      const first = firsts[k]!
      const etag = first.headers.get("etag")
      const revalidations = reachedAt(path).filter((each) => each.ifNoneMatch !== null)
      if (maxAgeOf(first.headers) !== MANIFEST_SECONDS) wrong.push(`${path} states ${first.headers.get("cache-control")}`)
      if (!held[k]!.hit) wrong.push(`${path} within its age was ${held[k]!.xCache}`)
      if (revalidations.length !== 1 || revalidations[0]!.ifNoneMatch !== etag || revalidations[0]!.status !== 304) {
        wrong.push(`past its age the origin saw ${JSON.stringify(reachedAt(path).slice(1))}, not one If-None-Match: ${etag} answered 304`)
      }
      if (!after[k]!.hit || after[k]!.age >= MANIFEST_SECONDS || after[k]!.text !== first.text) wrong.push(`${path} after revalidating was ${after[k]!.xCache} at Age ${after[k]!.age}`)
      return `${path}: ${first.headers.get("cache-control")}, etag ${etag?.slice(0, 13)}…": ${first.xCache}, ${held[k]!.xCache}; past its age ${stale[k]!.xCache} and the second instance saw If-None-Match ${revalidations.map((each) => `-> ${each.status}`).join(", ")}; then ${after[k]!.xCache}; origin reached ${reachedAt(path).length}x`
    }).concat(`ETags of master, MPD, media playlist, init and segment equal on both instances: ${one.join() === two.join()}`).join("\n      ")
  })

  await claim("a client's If-None-Match is a 304 from the cache, and a different one is the object", async (wrong) => {
    const path = "/vod-conditional/v0/2.m4s"
    const first = await through(path)
    const etag = String(first.headers.get("etag"))
    const matched = await through(path, { "if-none-match": etag })
    const other = await through(path, { "if-none-match": `"not-${etag.slice(1)}` })
    if (matched.status !== 304 || matched.bytes.length !== 0) wrong.push(`a matching If-None-Match was ${matched.status} with ${matched.bytes.length} bytes, ${matched.xCache}`)
    if (matched.headers.get("etag") !== etag) wrong.push(`the 304 states etag ${matched.headers.get("etag")}`)
    if (other.status !== 200 || other.bytes.length !== first.bytes.length) wrong.push(`another etag was ${other.status} with ${other.bytes.length} bytes`)
    if (reachedAt(path).length !== 1) wrong.push(`the origin was reached ${reachedAt(path).length} times`)
    return `${etag.slice(0, 13)}…": matching ${matched.status} (${matched.xCache}, ${matched.bytes.length} bytes), other ${other.status} (${other.bytes.length} bytes); origin reached ${reachedAt(path).length}x`
  })

  await claim("a refusal marked no-store is never kept", async (wrong) => {
    const path = "/vod-refused/v9/index.m3u8"
    const all = await Promise.all([through(path), through(path)]).then(async (two) => [...two, await through(path)])
    if (all.some((each) => each.status !== 404 || each.headers.get("cache-control") !== "no-store")) wrong.push(`responded ${all.map((each) => `${each.status} ${each.headers.get("cache-control")}`).join(", ")}`)
    if (reachedAt(path).length !== all.length) wrong.push(`${all.length} requests reached the origin ${reachedAt(path).length} times`)
    if (all.some((each) => each.hit)) wrong.push("a refusal was a hit")
    return `${all.map((each) => `${each.status} ${each.headers.get("cache-control")} ${each.xCache}`).join("; ")}; origin reached ${reachedAt(path).length}x for ${all.length}`
  })

  await claim("byte ranges are 206 and 416 from one cached object, the origin's bytes", async (wrong) => {
    const path = "/vod-range/v0/3.m4s"
    const whole = await directly(path)
    const size = whole.bytes.length
    const head = await through(path, { range: "bytes=0-99" })
    const middle = await through(path, { range: "bytes=1000-1999" })
    const tail = await through(path, { range: "bytes=-50" })
    const past = await through(path, { range: `bytes=${size}-` })
    const all = await through(path)
    const matches = (got: Seen, from: number, to: number) => digest(got.bytes) === digest(whole.bytes.subarray(from, to))
    if (head.status !== 206 || head.headers.get("content-range") !== `bytes 0-99/${size}` || !matches(head, 0, 100)) wrong.push(`bytes=0-99 was ${head.status} ${head.headers.get("content-range")}`)
    if (middle.status !== 206 || middle.headers.get("content-range") !== `bytes 1000-1999/${size}` || !matches(middle, 1000, 2000)) wrong.push(`bytes=1000-1999 was ${middle.status} ${middle.headers.get("content-range")}`)
    if (tail.status !== 206 || tail.headers.get("content-range") !== `bytes ${size - 50}-${size - 1}/${size}` || !matches(tail, size - 50, size)) wrong.push(`bytes=-50 was ${tail.status} ${tail.headers.get("content-range")}`)
    if (past.status !== 416 || past.headers.get("content-range") !== `bytes */${size}`) wrong.push(`bytes=${size}- was ${past.status} ${past.headers.get("content-range")}`)
    if (all.status !== 200 || !all.hit || !matches(all, 0, size)) wrong.push(`the whole object after the ranges was ${all.status} ${all.xCache}`)
    if (reachedAt(path).length !== 1) wrong.push(`the origin was reached ${reachedAt(path).length} times`)
    return `${size} bytes: ${head.status} ${head.headers.get("content-range")} (${head.xCache}), ${middle.status} ${middle.headers.get("content-range")}, ${tail.status} ${tail.headers.get("content-range")}, ${past.status} ${past.headers.get("content-range")}, whole ${all.status} ${all.xCache}, each byte for byte the origin's; origin reached ${reachedAt(path).length}x with range ${reachedAt(path).map((each) => String(each.range)).join(", ")}`
  })

  await claim("a query-selected manifest (filter, ad session) is its own cache object, and the links under it are shared", async (wrong) => {
    const selected = ["/vod-query/master.m3u8", "/vod-query/master.m3u8?aws.manifestfilter=video_height:0-90", "/vod-query/manifest.mpd", "/vod-query/manifest.mpd?aws.manifestfilter=video_height:0-90", "/vod-query/master.m3u8?sessionId=a", "/vod-query/master.m3u8?sessionId=b"]
    const cached = await Promise.all(selected.map((path) => through(path)))
    const again = await Promise.all(selected.map((path) => through(path)))
    const origin = await Promise.all(selected.map((path) => directly(path)))
    if (new Set(origin.map((each) => each.text)).size !== selected.length) wrong.push("two selections are the same manifest, so this proves nothing")
    selected.forEach((path, k) => {
      if (cached[k]!.text !== origin[k]!.text || again[k]!.text !== origin[k]!.text) wrong.push(`${path} through the cache is not the origin's`)
      if (!again[k]!.hit || reachedAt(path).length !== 1) wrong.push(`${path} was ${again[k]!.xCache} on repeat, filled ${reachedAt(path).length}x`)
    })
    const varying = [...cached, ...origin].map((each) => each.headers.get("vary")).filter((vary) => vary !== null)
    if (varying.length > 0) wrong.push(`the origin states Vary: ${varying.join(", ")}`)
    const media = [...new Set(cached.slice(0, 2).flatMap((each) => [...each.text.matchAll(/(?:^|URI=")([^"#\n][^"\n]*\.m3u8[^"\n]*)/gm)].map(([, uri]) => String(uri))))]
    if (media.some((uri) => uri.includes("?"))) wrong.push(`the masters link ${media.filter((uri) => uri.includes("?")).join(", ")}`)
    const linked = [...new Set((await Promise.all(media.map(async (uri) => uriLines((await through(`/vod-query/${uri}`)).text).map((segment) => `${uri.slice(0, uri.lastIndexOf("/") + 1)}${segment}`)))).flat())]
    for (const uri of [...linked, ...linked]) await through(`/vod-query/${uri}`)
    const twice = [...media, ...linked].filter((uri) => reachedAt(`/vod-query/${uri}`).length !== 1)
    if (twice.length > 0) wrong.push(`${twice.join(", ")} reached the origin other than once`)
    const sessions = cached.slice(4).map((each, k) => uriLines(each.text).every((uri) => uri.includes(`sessionId=${"ab"[k]}`)))
    if (sessions.some((carried) => !carried)) wrong.push("a session's master links another session's playlists")
    const cmcd = await through(`/vod-query/${linked[0]}?CMCD=${encodeURIComponent('br=200,sid="a"')}`)
    return `${selected.length} selections, each filled once and the origin's on repeat (${again.map((each) => each.xCache).join(", ")}), no Vary; each session's master links its own session; the plain and filtered masters link ${media.join(", ")} and ${linked.length} segments, each filled once for both; a player's own query (CMCD) on ${linked[0]} is ${cmcd.xCache}, which only the host's cache key folds`
  })

  await claim("CMSD-Static and the other response headers are replayed unchanged from the cache, and no CMSD-Dynamic is written", async (wrong) => {
    const lines: Array<string> = []
    for (const path of ["/vod-cmsd/master.m3u8", "/vod-cmsd/manifest.mpd", "/vod-cmsd/v0/index.m3u8", "/vod-cmsd/v0/init.mp4", "/vod-cmsd/v0/1.m4s"]) {
      await through(path)
      const hit = await through(path)
      const origin = await directly(path)
      const differ = ["cmsd-static", "etag", "cache-control", "content-type", "content-length"].filter((name) => hit.headers.get(name) !== origin.headers.get(name))
      if (origin.headers.get("cmsd-static") === null || differ.length > 0 || !hit.hit) wrong.push(`${path}: ${differ.map((name) => `${name} ${origin.headers.get(name)} -> ${hit.headers.get(name)}`).join(", ")} (${hit.xCache})`)
      if (hit.headers.get("cmsd-dynamic") !== null) wrong.push(`${path} carries CMSD-Dynamic`)
      lines.push(`${path.split("/").at(-1)} ${origin.headers.get("cmsd-static")}`)
    }
    return `${lines.join(", ")}; CMSD-Static, ETag, Cache-Control, Content-Type and Content-Length equal on every hit`
  })

  /** How long after a push, made just after the cache filled `path`, until the cache serves what the origin then serves. */
  const servedAfter = async (path: string, push: () => Promise<void>) => {
    if (!(await until(async () => !(await through(path)).hit, { timeoutMs: 10_000, everyMs: 20 }))) {
      throw new Error(`${path} was a hit for 10 s: the cache never refetched it`)
    }
    const before = (await directly(path)).text
    await push()
    const pushed = Date.now()
    const now = (await directly(path)).text
    const older: Array<Seen> = []
    const caught = await until(async () => {
      const got = await through(path)
      if (got.text === now) return true
      older.push(got)
      return false
    }, { timeoutMs: 10_000, everyMs: 50 })
    if (!caught) throw new Error(`${path} never caught up with the origin`)
    return { ms: Date.now() - pushed, older, changed: now !== before }
  }

  /** Every round's delay within `boundMs`, nothing served stale or at an Age past it, and each push a change. */
  const caughtUp = async (wrong: Array<string>, path: string, boundMs: number, pushes: ReadonlyArray<() => Promise<void>>) => {
    const rounds = []
    for (const push of pushes) rounds.push(await servedAfter(path, push))
    const older = rounds.flatMap((round) => round.older)
    const stale = older.filter((each) => cache.stale(each.headers) || each.age * 1000 >= boundMs)
    if (rounds.some((round) => !round.changed)) wrong.push(`a push changed nothing ${path} says, so this proves nothing`)
    const heldMs = boundMs + cache.freshnessSlackMs
    if (rounds.some((round) => round.ms > heldMs + SLACK_MS)) wrong.push(`the cache served the old ${path} ${rounds.map((round) => round.ms).join("/")}ms after a push, past ${heldMs}ms`)
    if (stale.length > 0) wrong.push(`stale responses: ${stale.map((each) => `${each.xCache} Age ${each.age}`).join(", ")}`)
    return `${path.split("/").at(-1)} caught up ${rounds.map((round) => round.ms).join("/")}ms after each push (max-age ${boundMs}ms${cache.freshnessSlackMs === 0 ? "" : ` + the cache's ${cache.freshnessSlackMs}ms clock`}), ${older.length} older copies served meanwhile, none stale`
  }

  await claim("a live playlist and MPD, held for half a target, are refetched once that max-age has passed and never served stale", async (wrong) => {
    const channel = "live-plain-ttl"
    const path = `/${channel}/v0/index.m3u8`
    const mpd = `/${channel}/manifest.mpd`
    await publisher.init(channel)
    for (let n = 0; n < 3; n++) await publisher.chunked(channel, n, LL_CHUNKS, LL_CHUNKS)
    const media = await through(path)
    const master = await through(`/${channel}/master.m3u8`)
    const dash = await through(mpd)
    const target = targetOf(media.text)
    const ages = [media, master, dash].map((each) => each.headers.get("cache-control"))
    if ([media, master, dash].some((each) => maxAgeOf(each.headers) * 2 > target)) wrong.push(`a ${target}s target is held for ${ages.join(" / ")}`)
    const hls = await caughtUp(wrong, path, (target / 2) * 1000, [3, 4, 5].map((n) => () => publisher.chunked(channel, n, LL_CHUNKS, LL_CHUNKS)))
    const mpdRounds = await caughtUp(wrong, mpd, (target / 2) * 1000, [6, 7, 8].map((n) => () => publisher.chunked(channel, n, LL_CHUNKS, LL_CHUNKS)))
    return `target ${target}s, media / master / MPD ${ages.join(" / ")}: ${hls}; ${mpdRounds}; origin reached ${reachedAt(path).length}x and ${reachedAt(mpd).length}x`
  })

  const ll = "live-ll"
  const llPath = (file: string) => `/${ll}/v0/${file}`

  await claim("a low-latency playlist is held for one second and refetched once it has passed", async (wrong) => {
    const channel = "live-ll-ttl"
    const path = `/${channel}/v0/index.m3u8`
    await publisher.init(channel)
    for (let n = 0; n < 3; n++) await publisher.chunked(channel, n, LL_CHUNKS, LL_CHUNKS)
    await publisher.chunked(channel, 3, 1, LL_CHUNKS)
    const media = await through(path)
    if (partsIn(media.text).length === 0 || maxAgeOf(media.headers) !== 1) wrong.push(`a playlist listing ${partsIn(media.text).length} parts states ${media.headers.get("cache-control")}`)
    const evidence = await caughtUp(wrong, path, 1000, [
      () => publisher.chunked(channel, 3, LL_CHUNKS, LL_CHUNKS),
      () => publisher.chunked(channel, 4, 1, LL_CHUNKS),
      () => publisher.chunked(channel, 4, LL_CHUNKS, LL_CHUNKS)
    ])
    return `target ${targetOf(media.text)}s, ${media.headers.get("cache-control")}: ${evidence}; origin reached ${reachedAt(path).length}x`
  })

  await claim("concurrent blocking reloads on one _HLS_msn/_HLS_part are one held origin request, and another _HLS_msn/_HLS_part is another object", async (wrong) => {
    await publisher.init(ll)
    for (let n = 0; n < 3; n++) await publisher.chunked(ll, n, LL_CHUNKS, LL_CHUNKS)
    await publisher.chunked(ll, 3, 1, LL_CHUNKS)
    const path = llPath("index.m3u8?_HLS_msn=3&_HLS_part=0")
    const started = Date.now()
    const waiting = Promise.all(Array.from({ length: 6 }, () => through(path)))
    await sleep(IN_FLIGHT_MS)
    const pushed = Date.now() - started
    await publisher.chunked(ll, 3, LL_CHUNKS, LL_CHUNKS)
    const players = await waiting
    const elapsed = Date.now() - started
    const fills = reachedAt(path).length
    const next = llPath("index.m3u8?_HLS_msn=2&_HLS_part=1")
    const later = await through(next)
    const nextOrigin = await directly(next)
    if (players.some((each) => each.status !== 200 || !partsIn(each.text).some((part) => part.uri === "3.m4s"))) wrong.push(`the reloads responded ${players.map((each) => each.status).join(", ")}, not all listing a part of segment 3`)
    if (elapsed < pushed) wrong.push(`the reloads responded at ${elapsed}ms, before the part was pushed at ${pushed}ms`)
    if (fills !== 1) wrong.push(`6 players waiting on one reload reached the origin ${fills} times`)
    if (maxAgeOf(players[0]!.headers) !== 1) wrong.push(`a blocking reload's response states ${players[0]!.headers.get("cache-control")}, not one second`)
    if (new Set(players.map((each) => each.text)).size !== 1) wrong.push("the players were given different playlists")
    if (later.hit || reachedAt(next).length !== 1 || later.text !== nextOrigin.text) wrong.push(`_HLS_msn=2&_HLS_part=1 was ${later.xCache}, filled ${reachedAt(next).length}x, ${later.text === nextOrigin.text ? "the origin's" : "not the origin's"} playlist`)
    return `${players[0]!.headers.get("cache-control")}: 6 players held ${elapsed}ms (part pushed at ${pushed}ms), cache said ${players.map((each) => each.xCache).join(", ")}; origin reached ${fills}x; _HLS_msn=2&_HLS_part=1 then ${later.xCache}, its own fill, the origin's playlist`
  })

  await claim("a segment's parts are 206 with its bytes through the cache, while it is written and once it completes, and the whole segment is one fill", async (wrong) => {
    const live = partsIn((await directly(llPath("index.m3u8"))).text).filter((part) => part.uri === "3.m4s")[0]!
    const started = Date.now()
    let answeredMs = 0
    const answering = through(llPath("3.m4s"), { range: `bytes=${live.offset}-${live.offset + live.size - 1}` }).then((got) => {
      answeredMs = Date.now() - started
      return got
    })
    await sleep(IN_FLIGHT_MS)
    const pushedMs = Date.now() - started
    await publisher.chunked(ll, 4, LL_CHUNKS, LL_CHUNKS)
    const writing = await answering
    const expected = digest((await directly(llPath("3.m4s"))).bytes.subarray(live.offset, live.offset + live.size))
    const writingState = `${writing.status} ${writing.headers.get("content-range")} at ${answeredMs}ms, the segment completed at ${pushedMs}ms (${writing.headers.get("cache-control")}, ${writing.xCache})`
    if (writing.status !== 206 || digest(writing.bytes) !== expected) wrong.push(`a listed part of the segment being written was ${writingState}, not its bytes ${expected}`)
    if (cache.servesWhileFilling && answeredMs >= pushedMs) wrong.push("the part was answered only once the segment completed")
    const done = partsIn((await through(llPath("index.m3u8?_HLS_msn=4&_HLS_part=0"))).text).filter((part) => part.uri === "3.m4s")
    const pieces = await Promise.all(done.map((part) => through(llPath("3.m4s"), { range: `bytes=${part.offset}-${part.offset + part.size - 1}` })))
    const whole = await through(llPath("3.m4s"))
    const fills = reachedAt(llPath("3.m4s")).filter((each) => each.range === null).length
    const rebuilt = digest(new Uint8Array(pieces.flatMap((each) => [...each.bytes])))
    if (done.length !== LL_CHUNKS) wrong.push(`the playlist retains ${done.length} parts of the completed segment, not ${LL_CHUNKS}`)
    if (pieces.some((each) => each.status !== 206) || rebuilt !== digest(whole.bytes)) wrong.push(`the parts were ${pieces.map((each) => each.status).join(", ")} and rebuilt ${rebuilt}, not the segment's ${digest(whole.bytes)}`)
    if (!String(whole.headers.get("cache-control")).includes("immutable") || fills !== 1) wrong.push(`the completed segment states ${whole.headers.get("cache-control")} and was filled ${fills}x`)
    return `writing: part 0 ${writingState}, origin saw ranges ${reachedAt(llPath("3.m4s")).map((each) => String(each.range)).join(", ")}; complete: ${done.length} parts ${pieces.map((each) => `${each.status} ${each.xCache}`).join(", ")} rebuild ${rebuilt} = whole ${digest(whole.bytes)} (${whole.headers.get("cache-control")}), filled ${fills}x`
  })

  const streamed = async (path: string) => {
    const response = await fetch(`${base}/v${path}`, { signal: AbortSignal.timeout(REQUEST_MS) })
    const reader = response.body!.getReader()
    const pieces: Array<Uint8Array> = []
    let firstAt = 0
    for (let piece = await reader.read(); piece.done !== true; piece = await reader.read()) {
      if (firstAt === 0) firstAt = Date.now()
      pieces.push(piece.value)
    }
    return { response, firstAt, bytes: new Uint8Array(pieces.flatMap((each) => [...each])) }
  }

  await claim("viewers of the segment being written, requested whole, share one origin transfer that arrives as it grows", async (wrong) => {
    await publisher.chunked(ll, 5, 1, LL_CHUNKS)
    const path = llPath("5.m4s")
    const viewers = Promise.all(Array.from({ length: 4 }, () => streamed(path)))
    await sleep(IN_FLIGHT_MS)
    await publisher.chunked(ll, 5, LL_CHUNKS, LL_CHUNKS)
    await sleep(IN_FLIGHT_MS)
    const completedAt = Date.now()
    await publisher.chunked(ll, 6, 1, LL_CHUNKS)
    const got = await viewers
    const finished = await directly(path)
    const early = got.filter(({ firstAt }) => firstAt < completedAt).length
    if (got.some(({ bytes }) => digest(bytes) !== digest(finished.bytes))) wrong.push(`a viewer's body is not the finished segment ${digest(finished.bytes)}: ${got.map(({ bytes }) => digest(bytes)).join(", ")}`)
    if (early < (cache.servesWhileFilling ? got.length : 1)) wrong.push(`${early} of ${got.length} viewers received bytes before the segment completed`)
    if (reachedAt(path).length !== 1) wrong.push(`4 viewers reached the origin ${reachedAt(path).length} times`)
    return `${got[0]!.response.headers.get("cache-control")}, no length stated: 4 viewers ${got.map(({ response }) => cache.state(response.headers)).join(", ")}, ${early} given bytes before it completed (${cache.servesWhileFilling ? "every waiter streamed" : "the cache streams only the filling request"}), each ${digest(got[0]!.bytes)} = finished ${digest(finished.bytes)}; origin reached ${reachedAt(path).length}x`
  })

  stopCache()
  await Promise.all([fill.stop(), own.stop(), ...instances.map((instance) => instance.close())])
}

for (const cache of CACHES) await verifyBehind(cache)

const names = CACHES.map((cache) => cache.name)
const rows = [...table].map(([name, by]) => [...names.map((each) => (by.get(each) === true ? "PASS" : "FAIL").padEnd(each.length)), name].join("  "))
console.log(`\n${names.join("  ")}  claim\n${rows.join("\n")}`)
const failed = [...table.values()].flatMap((by) => [...by.values()]).filter((ok) => !ok).length
console.log(failed === 0 ? `\nverify-cdn passed behind ${CACHES.map((cache) => cache.image).join(" and ")}` : `\nverify-cdn FAILED: ${failed} of ${table.size * names.length}`)
await exit(failed === 0 ? 0 : 1)
