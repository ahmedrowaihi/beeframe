/**
 * Throughput of the just-in-time origin's own request handling, in process, with no HTTP in the way:
 * `bench.ts` measures the testing server and never touched this side.
 *
 * The origin keeps no responses, so every op packages and encrypts what it serves: a CDN in front is what
 * makes a second request cheap, and this measures what the origin behind it pays.
 *
 * The committed fixtures are a 160x90 three-segment ladder, so by default treat the per-op figures as a
 * floor and the KiB/op column as the scale they belong to: a real segment is two orders of magnitude
 * larger and its cost is dominated by per-byte encryption, not by the per-request work measured here.
 * `BENCH_VIDEO=<path>` swaps in a fragmented CMAF rendition of any size, which is the only way to see
 * per-byte encryption at all.
 *
 * `BENCH_SCHEME=cenc` measures common encryption instead of the `cbcs` default. The two exercise
 * different code: pattern mode makes no AES-CTR calls, so an optimisation to the CTR path shows up
 * under `cenc` and is invisible under `cbcs`. Measure both before concluding anything about either.
 *
 * The committed baseline is a PROFILE and not a speed: each case's ops/s over the geometric mean of the
 * run's cases, so how fast the machine is divides out and what is left is the cost of one kind of response
 * relative to the others. A run compares itself against it and exits non-zero when a case has moved
 * outside the band; `BENCH_BASELINE=write` records the current profile for this mode, and
 * `BENCH_BASELINE=off` skips the comparison. What this catches is a regression in SOME responses, which is
 * what a change to this origin does. What it cannot catch is every response slowing by the same factor —
 * deliberately, since that is also what a busy machine looks like, and the one failure mode worse than
 * no baseline is a gate nobody believes. A case outside the band is measured a second time before the
 * run fails, since about one run in ten loses a fifth of one case to the machine.
 *
 * Only the default mode has a committed profile: a band is honest only where the variance behind it was
 * measured, so every other mode says it has nothing to compare against and offers to record one.
 */
import { bytesOfHex } from "beeframe/base/Bytes"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { decodeOrThrow, number, record, string } from "beeframe/schema/Schema"
import { memoryStore } from "beeframe/store/Store"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { INGEST_DEFAULTS, ingestOf } from "beeframe/ingest/Ingest"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { fileFetch, fileUrl } from "./files.ts"
import { ingestFixture, RECORDED } from "./publisher.ts"

const fixtures = join(import.meta.dirname, "../../src/stream/packager/fixtures")
const scheme = process.env.BENCH_SCHEME === "cenc" ? "cenc" : "cbcs"
const video = process.env.BENCH_VIDEO ?? join(fixtures, "cmaf-video-sidx.mp4")
/** `BENCH_PROTECT=off` serves the same bytes clear, which is what tells you how much of a segment's cost is encryption. */
const protect = process.env.BENCH_PROTECT !== "off"

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const protection = staticProtection({ scheme, kid, key, systems: ["clearkey"] })

const encrypted = (stream: Stream): Stream =>
  protect ? { ...stream, protection: (tracks) => ({ ...protection, keys: tracks.map((trackId) => ({ trackId, kid, key })) }) } : stream

const finished = encrypted({ source: { files: [fileUrl(video), fileUrl(join(fixtures, "cmaf-audio-sidx.mp4"))] } })

/** `t1` is the finished stream; every other stream name is the live one over the ingested channel of that name. */
const ingest = ingestOf({ ...INGEST_DEFAULTS, store: memoryStore() })
const origin = serve({
  ...SERVE_DEFAULTS,
  fetch: fileFetch,
  streamOf: ({ name }) =>
    name === "t1" ? finished : encrypted({ source: { live: ingest.liveSourceOf(name), manifests: LIVE_MANIFESTS } })
})

/** The recorded channel ingest's tests push, pushed once here: the live rows are served from its window. */
for (const each of RECORDED) {
  await ingest.put(each.path, ingestFixture(each.file), null)
}

/**
 * Each case is measured this many times and the best round kept. The noise here is one-sided — load and
 * GC only ever make a round slower — so the best of several converges on what the machine can do, where
 * a mean converges on how busy it was.
 *
 * Twelve because the init segment is still warming up at five: its best of five is 6% under its best of
 * twelve.
 */
const ROUNDS = 12

/** ops/s per request path, which is the key a baseline is written against: a case's printed name carries the scheme. */
const measured = new Map<string, number>()

/** The finished stream or the live one: a case is keyed by which, since `v0/1.m4s` is a file of both. */
type Kind = "finished" | "live"
/** The status and the body read whole, as a transport sends it. */
const requested = async (how: Kind, path: string) => {
  const response = await origin.fetch(new Request(`http://origin.bench/${how === "finished" ? "t1" : "ch1"}/${path}`))
  return { status: response.status, length: (await response.arrayBuffer()).byteLength }
}
const keyOf = (how: Kind, path: string) => (how === "finished" ? path : `live/${path}`)

/** Refuses to time anything that is not a real response: a 404 measured as throughput is the classic lie. */
const timed = async (name: string, n: number, how: Kind, path: string) => {
  const first = await requested(how, path)
  if (first.status !== 200 || first.length === 0) {
    throw new Error(`${path} responded ${first.status} with ${first.length} bytes: nothing to measure`)
  }
  let best = 0
  let bytes = 0
  for (let round = 0; round < ROUNDS; round++) {
    bytes = 0
    const started = process.hrtime.bigint()
    for (let each = 0; each < n; each++) {
      const response = await requested(how, path)
      if (response.status !== 200 || response.length === 0) throw new Error(`${path} degraded to ${response.status} at op ${each}`)
      bytes += response.length
    }
    best = Math.max(best, n / (Number(process.hrtime.bigint() - started) / 1e9))
  }
  measured.set(keyOf(how, path), best)
  console.log(
    `${name.padEnd(26)} ${String(n).padStart(5)} ops  ${(1000 / best).toFixed(3)} ms/op  ${String(Math.round(best)).padStart(7)} ops/s  ${
      (bytes / n / 1024).toFixed(1)
    } KiB/op`
  )
}

const BASELINE = join(import.meta.dirname, "origin-bench.baseline.json")

/**
 * Derived, not guessed: ten runs of this bench on an idle laptop held every case's share within 3.0% of
 * the median profile, the widest being the DASH manifest. The band is a little over twice that, and the
 * tail past it is what the second pass below is for.
 */
const BAND = 0.07

const Profiles = record(string, record(string, number))

const profileOf = (ops: ReadonlyMap<string, number>) => {
  const mean = Math.exp([...ops.values()].reduce((total, each) => total + Math.log(each), 0) / ops.size)
  return Object.fromEntries([...ops].map(([path, each]) => [path, each / mean]))
}

const mode = protect ? scheme : "clear"

/** A rendition of another size has another profile, so a run over one compares against nothing. */
const ownVideo = process.env.BENCH_VIDEO !== undefined

const of = protect ? scheme : "clear"

const CASES: ReadonlyArray<readonly [name: string, ops: number, how: Kind, path: string]> = [
  ["HLS master", 10_000, "finished", "master.m3u8"],
  ["DASH manifest", 10_000, "finished", "manifest.mpd"],
  ["HLS media playlist", 10_000, "finished", "v0/index.m3u8"],
  [`init segment (${of})`, 3000, "finished", "v0/init.mp4"],
  [`segment (${of})`, 3000, "finished", "v0/1.m4s"],
  ["live HLS media playlist", 10_000, "live", "v0/index.m3u8"],
  [`live segment (${of})`, 3000, "live", "v0/1.m4s"]
]

const sweep = async () => {
  measured.clear()
  for (const [name, ops, how, path] of CASES) await timed(name, ops, how, path)
  return profileOf(measured)
}

/** A baseline is the median of this many sweeps, so the run that records it cannot bake its own noise into what every later run is held to. */
const WRITE_SWEEPS = 3

const medianOf = (profiles: ReadonlyArray<Record<string, number>>) =>
  Object.fromEntries(Object.keys(profiles[0]!).map((path) => {
    const sorted = profiles.map((profile) => profile[path]!).sort((a, b) => a - b)
    return [path, sorted[(sorted.length - 1) >> 1]!]
  }))

const driftIn = (profile: Record<string, number>, against: Record<string, number>) =>
  new Map(
    Object.entries(profile).flatMap(([path, each]) => {
      const was = against[path]
      return was === undefined ? [] : [[path, each / was - 1] as const]
    })
  )

const report = (drift: ReadonlyMap<string, number>, outside: ReadonlySet<string>) => {
  for (const [path, each] of drift) {
    console.log(`${path.padEnd(16)} ${each >= 0 ? "+" : ""}${(each * 100).toFixed(1)}%${outside.has(path) ? "  OUTSIDE" : ""}`)
  }
}

const outsideIn = (drift: ReadonlyMap<string, number>) => new Set([...drift].filter(([, each]) => Math.abs(each) > BAND).map(([path]) => path))

console.log(`origin responses, ${of}`)
console.log(`video: ${video}\n`)

const profile = await sweep()
const stored = existsSync(BASELINE) ? decodeOrThrow(Profiles, JSON.parse(readFileSync(BASELINE, "utf8"))) : {}
const baseline = stored[mode]

if (process.env.BENCH_BASELINE === "write") {
  const sweeps = [profile]
  while (sweeps.length < WRITE_SWEEPS) sweeps.push(await sweep())
  writeFileSync(BASELINE, `${JSON.stringify({ ...stored, [mode]: medianOf(sweeps) }, null, 2)}\n`)
  console.log(`\nwrote the ${mode} profile to ${BASELINE}`)
} else if (process.env.BENCH_BASELINE === "off") {
  console.log("\nno comparison (BENCH_BASELINE=off)")
} else if (ownVideo || baseline === undefined) {
  console.log(`\nnothing to compare ${ownVideo ? "a BENCH_VIDEO run" : mode} against: BENCH_BASELINE=write records this run's profile`)
} else {
  const drift = driftIn(profile, baseline)
  const missing = Object.keys(profile).filter((path) => !drift.has(path))
  let outside = outsideIn(drift)
  console.log(`\nprofile against the ${mode} baseline, band ${(BAND * 100).toFixed(0)}%:`)
  report(drift, outside)
  for (const path of missing) console.log(`${path.padEnd(16)} not in the baseline`)
  if (outside.size > 0) {
    console.log(`\n${outside.size} case(s) outside the band, which about one run in ten is for a reason the machine owns. Measuring again:\n`)
    const second = driftIn(await sweep(), baseline)
    const twice = outsideIn(second)
    report(second, twice)
    outside = new Set([...outside].filter((path) => twice.has(path)))
    if (outside.size === 0) console.log("\nnot in the second pass: a spike on this machine, not a regression")
  }
  if (outside.size > 0) {
    process.exitCode = 1
    console.log(`\n${[...outside].join(", ")} cost more relative to the other responses in both passes, which is a regression in this origin.`)
    console.log("Every response slowing together is invisible here, on purpose: that is also what a busy machine looks like, and the only numbers a baseline can carry across machines are relative ones.")
  }
}

await origin.close()
