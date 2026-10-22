import { Agent, request } from "node:http"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import type { GeneratedSource, ProxySource, Stitch } from "beeframe/spec/media/Spec"
import { STUDIO_DEFAULTS } from "beeframe/studio/platform/Http"
import { Created } from "beeframe/spec/scenarios/Domain"
import { launchedStudio } from "./launched.ts"
import { exit, tempDir } from "./teardown.ts"
import { until } from "beeframe/gen/Testing"

const SECONDS = Number(process.env.BENCH_SECONDS ?? 10)
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 32)
const ONLY = process.env.BENCH_ONLY
const MODE = process.env.BENCH_MODE

interface Case {
  readonly name: string
  readonly method: string
  readonly path: string
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: string | undefined
}

process.env.PROXY_ALLOW_HOSTS = "127.0.0.1"
process.env.DATA_DIR = tempDir("app-bench-")
if (MODE === "loop") process.env.CACHE_DIR = tempDir("app-bench-cache-")
const { stop, base } = launchedStudio(STUDIO_DEFAULTS)
const port = Number(new URL(await base).port)
const agent = new Agent({ keepAlive: true, maxSockets: CONCURRENCY })

const send = (method: string, path: string, headers: Record<string, string>, body: string | undefined, keep = true) =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers, agent }, (res) => {
      const chunks: Array<Buffer> = []
      res.on("data", (chunk: Buffer) => keep && chunks.push(chunk))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: keep ? Buffer.concat(chunks).toString() : "" }))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end(body)
  })

const text = async (path: string) => (await send("GET", path, {}, undefined)).text

const get = (name: string, path: string, status = 200, headers: Record<string, string> = {}): Case =>
  ({ name, method: "GET", path, status, headers, body: undefined })

const createdOf = async (stream: Encoded<typeof GeneratedSource> | Encoded<typeof ProxySource>, name = "", stitches: Array<Encoded<typeof Stitch>> = []) => {
  const { text: body } = await send("POST", "/v1/scenarios", { "content-type": "application/json" }, JSON.stringify({ name, stream, stitches }))
  return decodeOrThrow(Created, JSON.parse(body))
}
const runOf = async (stream: Encoded<typeof GeneratedSource> | Encoded<typeof ProxySource>) => (await createdOf(stream)).run.id
const recordRequests = async (run: string, count: number) => {
  for (let i = 0; i < count; i++) await send("GET", `/play/${run}/master.m3u8?CMCD=bl%3D${2000 + i}%2Cbr%3D1500`, {}, undefined)
}

const firstMatch = (source: string, pattern: RegExp) => {
  const found = pattern.exec(source)?.[1]
  if (found === undefined) throw new Error(`no ${pattern} in:\n${source}`)
  return found
}

const variantOf = async (run: string) => firstMatch(await text(`/play/${run}/master.m3u8`), /^(playlist-\d+\.m3u8)$/m)

const finish = async () => {
  agent.destroy()
  await stop()
  await exit(0)
}

const inParallel = <A>(total: number, concurrency: number, task: () => Promise<A>) => {
  let started = 0
  return Promise.all(Array.from({ length: concurrency }, async () => {
    while (started++ < total) await task()
  }))
}

const phase = async <A>(name: string, work: () => Promise<A>) => {
  const delay = monitorEventLoopDelay({ resolution: 5 })
  const pings: Array<number> = []
  let pinging = true
  delay.enable()
  const pinger = until(async () => {
    const started = performance.now()
    await send("GET", "/health", {}, undefined)
    pings.push(performance.now() - started)
    return !pinging
  }, { timeoutMs: Infinity, everyMs: 20 })
  const started = performance.now()
  await work()
  const ms = performance.now() - started
  pinging = false
  await pinger
  delay.disable()
  pings.sort((a, b) => a - b)
  const loop = (ns: number) => (ns / 1e6).toFixed(1)
  const health = (q: number) => pings[Math.min(pings.length - 1, Math.floor(pings.length * q))]!.toFixed(1)
  console.log(
    `| ${name} | ${Math.round(ms)} | ${loop(delay.percentile(50))} | ${loop(delay.percentile(99))} | ${loop(delay.max)} | ${health(0.5)} | ${health(1)} |`
  )
}

if (MODE === "loop") {
  console.log(`| phase | ms | loop p50 | loop p99 | loop max | /health p50 | /health max |\n|---|---|---|---|---|---|---|`)
  const coldRun = await runOf({ kind: "generated", renditions: ["360p"], live: { lowLatency: true } })
  await phase("1 cold build (encode + package)", () => text(`/play/${coldRun}/master.m3u8`))
  const played = await runOf({ kind: "generated", renditions: ["360p"] })
  await phase("1b package only (encode cached)", () => text(`/play/${played}/master.m3u8`))
  const segment = firstMatch(await text(`/play/${played}/${await variantOf(played)}`), /^(segment-\S+)$/m)
  const range = { range: "bytes=0-9999" }
  await phase("2 segment Range x2000 @16", () => inParallel(2000, 16, () => send("GET", `/play/${played}/${segment}`, range, undefined, false)))
  const detail = () => send("GET", `/v1/runs/${played}`, {}, undefined, false)
  await phase("3 run detail x300 @8", () => inParallel(300, 8, detail))
  let playing = true
  const player = until(async () => {
    await send("GET", `/play/${played}/${segment}`, range, undefined, false)
    return !playing
  }, { timeoutMs: Infinity, everyMs: 250 })
  await phase("3b run detail x300 @8, recording 4 req/s", () => inParallel(300, 8, detail))
  playing = false
  await player
  await finish()
}

const vod = await runOf({ kind: "generated", renditions: ["360p", "720p"] })
const live = await runOf({ kind: "generated", live: {} })
const lowLatency = await runOf({ kind: "generated", live: { lowLatency: true } })
const vodPlaylist = await variantOf(vod)
const vodSegment = firstMatch(await text(`/play/${vod}/${vodPlaylist}`), /^(segment-\S+)$/m)
const livePlaylist = await variantOf(live)
const lowPlaylist = await variantOf(lowLatency)
await text(`/play/${live}/master.mpd`)
const proxied = await runOf({ kind: "proxy", url: `http://127.0.0.1:${port}/play/${vod}/master.m3u8` })
const proxiedPlaylist = firstMatch(await text(`/play/${proxied}/master.m3u8`), /^(\/play\/\S+\.m3u8)$/m)
const proxiedSegment = firstMatch(await text(proxiedPlaylist), /^(\/play\/\S+\/segment-\S+)$/m)
const stitchedRun = (await createdOf({ kind: "proxy", url: `http://127.0.0.1:${port}/play/${vod}/master.m3u8` }, "bench stitch", [{ at: 2, duration: 4 }])).run.id
const stitchedPlaylist = firstMatch(await text(`/play/${stitchedRun}/master.m3u8`), /^(\/play\/\S+\.m3u8)$/m)
if (!(await text(stitchedPlaylist)).includes("/~ad/")) throw new Error("the stitched playlist lists no ad slot")
const proxiedMpd = await runOf({ kind: "proxy", url: `http://127.0.0.1:${port}/play/${live}/master.mpd` })
await text(`/play/${proxiedMpd}/master.mpd`)
const stitchedMpd = (await createdOf({ kind: "proxy", url: `http://127.0.0.1:${port}/play/${live}/master.mpd` }, "bench stitch dash", [{ at: 0, duration: 4, every: 10 }])).run.id
if (!(await until(async () => (await text(`/play/${stitchedMpd}/master.mpd`)).includes("/~ad/"), { timeoutMs: 20_000, everyMs: 500 }))) throw new Error("the stitched MPD lists no ad Period")

const generatedStitched = (await createdOf({ kind: "generated", live: {} }, "bench generated stitch", [{ at: 0, duration: 4, every: 10 }])).run.id
const generatedStitchedPlaylist = firstMatch(await text(`/play/${generatedStitched}/master.m3u8`), /^(\/play\/\S+\.m3u8)$/m)
if (!(await until(async () => (await text(generatedStitchedPlaylist)).includes("/~ad/"), { timeoutMs: 20_000, everyMs: 500 }))) throw new Error("the generated stitched playlist lists no ad slot")

const scte35Stitched = (await createdOf({ kind: "generated", live: {} }, "bench scte35 stitch", [{ at: 0, duration: 4, every: 10, signal: "scte35" }])).run.id
const scte35Playlist = firstMatch(await text(`/play/${scte35Stitched}/master.m3u8`), /^(\/play\/\S+\.m3u8)$/m)
if (!(await until(async () => (await text(scte35Playlist)).includes("SCTE35-OUT="), { timeoutMs: 20_000, everyMs: 500 }))) throw new Error("the scte35 stitched playlist lists no SCTE35-OUT")

const recorded = await runOf({ kind: "generated", renditions: ["360p", "720p"] })
await recordRequests(recorded, 500)
const listed = (await createdOf({ kind: "generated", renditions: ["360p", "720p"] }, "bench listing")).scenario.id
for (let i = 0; i < 20; i++) await recordRequests((await createdOf({ kind: "generated", renditions: ["360p", "720p"] }, "bench listing")).run.id, 200)
const events = await runOf({ kind: "generated", renditions: ["360p", "720p"] })
const eventBody = Array.from({ length: 10 }, (_, i) => `e=ps,sta=${i % 2 === 0 ? "p" : "r"},ts=${Date.now() + i * 100},pt=${i * 1000}`).join("\n")

const cases: ReadonlyArray<() => Promise<Case>> = [
  async () => get("vod master.m3u8", `/play/${vod}/master.m3u8`),
  async () => get("vod media playlist", `/play/${vod}/${vodPlaylist}`),
  async () => get("vod segment", `/play/${vod}/${vodSegment}`),
  async () => get("vod segment Range", `/play/${vod}/${vodSegment}`, 206, { range: "bytes=0-9999" }),
  async () => get("vod segment CMCD", `/play/${vod}/${vodSegment}?CMCD=${encodeURIComponent(`bl=2000,br=1265,d=2000,dl=0,nor="..%2Fseg.m4s",nrr="0-",ot=av,sf=h,sid="${vod}",st=v,su,tb=1265`)}`),
  async () => get("proxied media playlist", proxiedPlaylist),
  async () => get("proxied segment", proxiedSegment),
  async () => get("stitched media playlist", stitchedPlaylist),
  async () => get("proxied segment Range", proxiedSegment, 206, { range: "bytes=0-9999" }),
  async () => get("proxied live mpd", `/play/${proxiedMpd}/master.mpd`),
  async () => get("stitched live mpd", `/play/${stitchedMpd}/master.mpd`),
  async () => get("live media playlist", `/play/${live}/${livePlaylist}`),
  async () => get("generated stitched media playlist", generatedStitchedPlaylist),
  async () => get("generated scte35 stitched media playlist", scte35Playlist),
  async () => get("ll media playlist", `/play/${lowLatency}/${lowPlaylist}`),
  async () => get("live mpd", `/play/${live}/master.mpd`),
  async () => get("ll mpd", `/play/${lowLatency}/master.mpd`),
  async () => {
    const listedPart = async (): Promise<string> =>
      /^#EXT-X-PART:(.*)$/m.exec(await text(`/play/${lowLatency}/${lowPlaylist}`))?.[1] ??
        (await new Promise((resolve) => setTimeout(resolve, 100)).then(listedPart))
    const part = await listedPart()
    const [length, offset] = firstMatch(part, /BYTERANGE="(\d+@\d+)"/).split("@").map(Number)
    const range = `bytes=${offset}-${offset! + length! - 1}`
    return get("ll part Range", `/play/${lowLatency}/${firstMatch(part, /URI="([^"]+)"/)}`, 206, { range })
  },
  async () => get("GET /v1/runs/:id (500 req)", `/v1/runs/${recorded}`),
  async () => get("GET /v1/scenarios/:id/runs (21 runs, 20x200 req)", `/v1/scenarios/${listed}/runs`),
  async () => ({ name: "POST events (10 records)", method: "POST", path: `/v1/runs/${events}/events`, status: 204, headers: { "content-type": "application/cmcd" }, body: eventBody })
]

console.log(`| case | req/s | p50 ms | p99 ms | bytes | RSS MB | errors |\n|---|---|---|---|---|---|---|`)
for (const next of cases) {
  const c = await next()
  if (ONLY !== undefined && !c.name.includes(ONLY)) continue
  const bytes = Buffer.byteLength((await send(c.method, c.path, c.headers, c.body)).text)
  const latencies: Array<number> = []
  let errors = 0
  let rss = 0
  const sampler = setInterval(() => (rss = Math.max(rss, process.memoryUsage().rss)), 200)
  const deadline = performance.now() + SECONDS * 1000
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (performance.now() < deadline) {
      const started = performance.now()
      const { status } = await send(c.method, c.path, c.headers, c.body, false)
      latencies.push(performance.now() - started)
      if (status !== c.status) errors++
    }
  }))
  clearInterval(sampler)
  latencies.sort((a, b) => a - b)
  const at = (q: number) => latencies[Math.floor(latencies.length * q)]!.toFixed(2)
  console.log(`| ${c.name} | ${Math.round(latencies.length / SECONDS)} | ${at(0.5)} | ${at(0.99)} | ${bytes} | ${Math.round(rss / 1e6)} | ${errors} |`)
}

await finish()
