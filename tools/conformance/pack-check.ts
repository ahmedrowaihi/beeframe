import { execFileSync, spawn, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { findPackageJSON } from "node:module"
import { basename, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { card, LOSSLESS, noisy, writeVideo } from "beeframe/encoder/fixtures/Media"
import { closureOf } from "./reach.ts"
import { onExit, tempDir } from "./teardown.ts"
import { until } from "beeframe/gen/Testing"

const ROOT = join(import.meta.dirname, "../..")
const NAME = "beeframe"
const SHIPPED_NOT = /^src\/|^examples\/|^tools\/|^docs\/|\.test\.[jt]s$|(?<!\.d)\.ts$|\.tsbuildinfo$|^\.repos\/|^\.changeset\/|^assets\/|^cache\/|^data\/|fixtures\//
/** Files the tarball must hold: a module or two of every folder, so a build that drops one fails here. */
const SHIPPED = [
  "README.md",
  "LICENSE",
  ...[
    "protocol/spec/Api.js", "protocol/spec/Api.d.ts",
    "protocol/scte35/Scte35.js", "protocol/scte35/Scte35.d.ts", "protocol/scte35/Emsg.js",
    "protocol/ts/Ts.js", "protocol/ts/Ts.d.ts", "protocol/ts/Elementary.js",
    "protocol/http/Range.js", "protocol/http/Range.d.ts", "protocol/http/Cache.js", "protocol/http/Reload.js",
    "protocol/cmcd/Cmcd.js", "protocol/cmcd/Cmcd.d.ts",
    "protocol/ladder/Ladder.js", "protocol/ladder/Ladder.d.ts", "protocol/ladder/Aws.js", "protocol/ladder/Aws.d.ts",
    "protocol/schema/Schema.js", "protocol/schema/Schema.d.ts",
    "protocol/base/Bytes.js", "protocol/base/Bytes.d.ts", "protocol/base/Bounded.js", "protocol/base/Result.d.ts",
    "app/studio/findings/Findings.js", "app/studio/findings/Timeline.d.ts",
    "stream/encoder/Encoder.js", "stream/encoder/Encoder.d.ts", "stream/encoder/Encode.js", "stream/encoder/Encode.d.ts", "stream/encoder/Live.js", "stream/encoder/Live.d.ts",
    "stream/encoder/Thumbnails.js", "stream/encoder/Thumbnails.d.ts", "stream/encoder/Loudness.js", "stream/encoder/Normalise.js", "stream/encoder/Captions.js", "stream/encoder/Cea608.js",
    "stream/encoder/PerTitle.js", "stream/encoder/PerTitle.d.ts", "stream/encoder/Vmaf.js", "stream/encoder/Vmaf.d.ts", "stream/encoder/Complexity.js", "stream/encoder/Complexity.d.ts",
    "stream/encoder/vmaf/vmaf.mjs", "stream/encoder/vmaf/vmaf.wasm", "stream/encoder/vmaf/NOTICE",
    "stream/packager/Serve.js", "stream/packager/Serve.d.ts",
    "stream/packager/Breaks.d.ts", "stream/packager/Engine.js", "stream/packager/serve/Route.js", "stream/packager/serve/Route.d.ts",
    "stream/packager/Upstream.js", "stream/packager/Stream.d.ts",
    "app/studio/livesim/Live.js", "app/studio/livesim/Clock.d.ts", "app/studio/livesim/Package.js", "app/studio/livesim/Bundle.d.ts",
    "stream/breaks/Hls.js", "stream/breaks/Xml.d.ts", "stream/breaks/Plan.d.ts", "stream/breaks/Cues.js",
    "stream/ads/Decision.js", "stream/ads/Decision.d.ts", "stream/ads/Vast.js", "stream/ads/Vmap.d.ts",
    "stream/relay/Relay.js", "stream/relay/Relay.d.ts", "stream/relay/Ts.js", "stream/relay/RtpSource.js", "stream/relay/RtpTarget.d.ts", "stream/relay/Tr101290.js", "stream/relay/Remux.js", "stream/relay/Pace.js", "stream/relay/UdpTarget.js",
    "app/studio/manifest/MpdFaults.js", "app/studio/manifest/Held.d.ts", "app/studio/manifest/Scte35.js", "app/studio/manifest/MpdStitch.d.ts",
    "app/studio/proxy/Remote.js", "app/studio/proxy/Upstream.d.ts",
    "stream/packager/drm/Keys.js", "stream/packager/drm/Domain.d.ts", "stream/packager/drm/Iv.js", "stream/packager/drm/Minted.js",
    "stream/packager/cpix/Cpix.js", "stream/packager/cpix/Cpix.d.ts",
    "runtime/ingest/Ingest.js", "runtime/ingest/Ingest.d.ts", "runtime/ingest/Path.js", "runtime/ingest/Window.d.ts",
    "runtime/ingest/Live.js", "runtime/ingest/Live.d.ts", "runtime/ingest/Receiver.js",
    "runtime/store/Store.js", "runtime/store/Store.d.ts", "runtime/store/BucketStore.js", "runtime/store/BucketStore.d.ts",
    "runtime/gen/Gen.js", "runtime/gen/Gen.d.ts", "runtime/gen/Testing.js",
    "app/studio/core/media/MediaWorkerRunner.js", "app/studio/core/playback/Playback.js", "app/studio/core/playback/Playback.d.ts",
    "app/studio/core/sessions/Repository.js",
    "app/studio/platform/Http.js", "app/studio/platform/Http.d.ts", "app/studio/harness/Http.js"
  ].map((path) => `dist/${path}`)
]

const MANIFEST: { readonly devDependencies: { readonly [name: string]: string }; readonly peerDependencies: { readonly [name: string]: string } } =
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))

/**
 * Every peer is optional: only some folders and their hosts import it, so a consumer of those declares it. Taking the versions this
 * repository builds against is what makes an unsatisfiable published range fail here, and taking the peers and their
 * versions from the manifest rather than writing them out again is what stops this file drifting behind it.
 */
const PEERS = Object.fromEntries(Object.keys(MANIFEST.peerDependencies).map((name) => {
  const version = MANIFEST.devDependencies[name]
  if (version === undefined) throw new Error(`${name} is not a devDependency`)
  return [name, version]
}))
const OPTIONAL = Object.keys(PEERS)

/**
 * What a service embeds, one folder at a time, from beeframe installed with nothing beside it — and with no
 * optional peer, which is the claim each embed holds: a host that imports this folder never installs the testing
 * tool's FFmpeg or a CPIX client. `named` is a public export — an internal name is not a surface a consumer may rely on,
 * and `Packages.test.ts` holds this file to that too — and the script runs it, because a folder that
 * reaches an optional peer it never declared installs cleanly and fails only on a call.
 */
const EMBEDDABLE: ReadonlyArray<{
  readonly dir: string
  readonly from: string
  readonly named: string
  /** Further import lines. These may name the folder under test or anything its row in `reach.ts` reaches, and nothing else. */
  readonly also: ReadonlyArray<string>
  /** Files copied into the embed project, as an embedder supplies its own media: repo path -> name beside `embed.mjs`. */
  readonly files?: ReadonlyArray<readonly [from: string, to: string]> | undefined
  readonly body: string
  readonly prints: string
}> = [
  { dir: "scte35", from: "", named: "ticks", also: [], body: "process.stdout.write(String(ticks(1)))", prints: "90000" },
  { dir: "ts", from: "", named: "TS_PACKET_BYTES", also: [], body: "process.stdout.write(String(TS_PACKET_BYTES))", prints: "188" },
  /**
   * The data plane, assembled and run to serve: a backend that installs this package alone states what
   * a stream id is and gets manifests out of its own process, with no store, key provider or receiver to
   * bring. It is the only embed that runs the product rather than a function of it, so it is also where
   * the closure has to be real.
   */
  {
    dir: "packager",
    from: "/Serve",
    named: "SERVE_DEFAULTS, serve",
    also: ['import { streamsOf } from "beeframe/packager/Stream"', 'import { readFile } from "node:fs/promises"'],
    files: [["src/stream/packager/fixtures/cmaf-video-sidx.mp4", "video.mp4"]],
    body: '/** The origin logs a refusal as a warning; stdout carries only the response. */\n' +
      'console.log = console.error\n' +
      'const bytes = new Uint8Array(await readFile(new URL("video.mp4", import.meta.url)))\n' +
      '/** The embedder\'s own storage over HTTP\'s contract: one file, read by range. */\n' +
      'const fetch = async (request) => {\n' +
      '  const [, from, to] = /^bytes=(\\d+)-(\\d+)$/.exec(request.headers.get("range") ?? "") ?? []\n' +
      '  if (from === undefined) return new Response(bytes, { headers: { etag: `"v1"` } })\n' +
      '  const end = Math.min(Number(to), bytes.length - 1)\n' +
      '  return new Response(bytes.subarray(Number(from), end + 1), { status: 206, headers: { etag: `"v1"`, "content-range": `bytes ${from}-${end}/${bytes.length}` } })\n' +
      '}\n' +
      'const origin = serve({\n' +
      '  ...SERVE_DEFAULTS,\n' +
      '  fetch,\n' +
      '  streamOf: streamsOf({ movie: { source: { files: ["https://storage.example/movie/video.mp4"] } } })\n' +
      '})\n' +
      'const master = await origin.fetch(new Request("https://cdn.example/movie/master.m3u8"))\n' +
      'const missing = await origin.fetch(new Request("https://cdn.example/nope/master.m3u8"))\n' +
      'const text = await master.text()\n' +
      'await origin.close()\n' +
      '/** The status, that it is a playlist, the variant it offers, and that an unlisted stream is a 404. */\n' +
      'process.stdout.write(JSON.stringify([master.status, text.split("\\n")[0], (text.match(/EXT-X-STREAM-INF/g) ?? []).length, missing.status]))',
    prints: `[200,"#EXTM3U",1,404]`
  },
  {
    dir: "cmcd",
    from: "",
    named: "isEventContentType",
    also: [],
    body: 'process.stdout.write(String(isEventContentType("application/cmcd")))',
    prints: "true"
  },
  {
    dir: "http",
    from: "/Range",
    named: "rangeOf",
    also: [],
    body: 'process.stdout.write(JSON.stringify(rangeOf("bytes=0-9", 100)))',
    prints: `{"start":0,"end":9}`
  },
  {
    dir: "store",
    from: "/Store",
    named: "textIn",
    also: [],
    body: 'process.stdout.write(JSON.stringify(textIn({ bytes: new TextEncoder().encode("hi") })))',
    prints: `"hi"`
  },
  {
    /** The filtering a service does inside its own stack, without the origin. */
    dir: "ladder",
    from: "/Aws",
    named: "specOf",
    also: [],
    body: 'process.stdout.write(JSON.stringify(specOf("video_height:0-720;audio_channels:1-2").value))',
    prints: `{"height":[[0,720]],"channels":[[1,2]]}`
  },
  {
    dir: "studio/findings",
    from: "/Metrics",
    named: "metricsOf",
    also: [],
    body: "process.stdout.write(JSON.stringify(metricsOf([], [])))",
    prints:
      `{"initialStartupTime":null,"startupFrom":null,"playbackStallCount":null,"playbackStallDuration":null,` +
      `"playingDuration":null,"rebufferRatio":null,"failure":null,"renditionSwitches":null,"faultsStalledOn":null,"errors":[]}`
  },
  {
    /** The store is reached through it: minting a key once per stream is a write every instance must agree on. */
    dir: "packager/drm",
    from: "/Domain",
    named: "uuidOf",
    also: [],
    body: "process.stdout.write(uuidOf(new Uint8Array(16).fill(255)))",
    prints: "ffffffff-ffff-ffff-ffff-ffffffffffff"
  },
  {
    /** `liveChannelOf` is the whole receiver's read side, so a backend assembles a live origin from this folder alone. */
    dir: "ingest",
    from: "/Live",
    named: "liveChannelOf",
    also: [],
    body: 'const segment = (decodeTime) => ({ key: `v0/${decodeTime}`, decodeTime, presents: 0, measured: null, size: 2048, chunks: [], pushedAt: 1, discontinuity: false, events: [], timescale: 1000, period: 0, shift: 0 })\n' +
      'const window = { channel: "c", pushes: 2, startedAt: 0, tracks: [{ id: "v0", kind: "video", initKey: "v0/init", initPushedAt: 1, ' +
      'trackId: 1, timescale: 1000, codecs: "avc1.640028", width: 1280, height: 720, language: null, evicted: 0, evictedBreaks: 0, partial: false, ' +
      'segments: [segment(0), segment(2000)] }] }\n' +
      'process.stdout.write(JSON.stringify(liveChannelOf(window, { seconds: null, within: null }, Infinity)?.index.renditions.map((each) => [each.id, each.segments.length, each.bandwidth])))',
    prints: `[["v0",2,8192]]`
  },
  {
    /** Run from a packed install, since `GeneratedClips` must read nothing of packager's. */
    dir: "studio/manifest",
    from: "/GeneratedClips",
    named: "defaultClips",
    also: [],
    body:
      'process.stdout.write(JSON.stringify(defaultClips([{ name: "v720", kind: "video", height: 720, ' +
      'codecs: "avc1.64001f", facts: { frameRate: "25" }, extinfs: [], target: 6 }])))',
    prints: `[{"codec":"avc1","renditions":["720p"],"frameRate":"25"}]`
  },
  {
    /**
     * The ad half, imported by itself: reading the cues an upstream already carries is what a service
     * does before it splices anything, and it comes back with the SCTE-35 decoded — so `scte35` really
     * was reached, and no scenario contract was needed to name a break.
     */
    dir: "breaks",
    from: "/Cues",
    named: "cueBreaksOf",
    also: [],
    body: 'const playlist = ["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXTINF:2,", "s1.m4s", "#EXTINF:2,", "s2.m4s", ' +
      '"#EXT-OATCLS-SCTE35:/DAgAAAAAAAAAP/wDwUA4bsmf//+ADS8AMAAAAAAAORhJCQ=", "#EXT-X-CUE-OUT:38.4", "#EXTINF:2,", "s3.m4s", "#EXT-X-ENDLIST", ""].join("\\n")\n' +
      'process.stdout.write(JSON.stringify(cueBreaksOf(playlist).value))',
    prints: `[{"at":4,"duration":38.4,"id":14793510,"crcValid":false,"variables":{"scte.event_id":"14793510","scte.unique_program_id":"49152","scte.avail_num":"0","scte.avails_expected":"0"}}]`
  }
]

const RELATIVE_LINK = /\]\((?!https:\/\/|#)[^)]*\)|src="(?!https:\/\/)[^"]*"/g
const TRANSIENT = /npm error code (E5\d\d|ETIMEDOUT)\b/

interface Packed {
  readonly filename: string
  readonly files: ReadonlyArray<{ readonly path: string }>
}

interface Manifest {
  readonly name: string
  readonly repository: { readonly directory?: string }
  readonly exports: { readonly [path: string]: string }
}

const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

const install = (cwd: string, args: ReadonlyArray<string> = []) => {
  const once = () => run("npm", ["install", "--no-audit", "--no-fund", ...args], cwd)
  try {
    once()
  } catch (error) {
    if (!(error instanceof Error && "stderr" in error && TRANSIENT.test(String(error.stderr)))) throw error
    console.log("      registry 5xx or timeout, retrying once")
    once()
  }
}

const results: Array<readonly [string, boolean]> = []
const step = async (name: string, check: () => boolean | Promise<boolean>) => {
  let ok = false
  try {
    ok = await check()
  } catch (error) {
    console.error(`${name}:`, error)
  }
  results.push([name, ok])
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`)
  return ok
}

const scratch = tempDir(`${NAME}-pack-`)
const project = join(scratch, "project")
const home = join(scratch, "home")

try {
  await step("pnpm build", () => {
    run("pnpm", ["build"], ROOT)
    return SHIPPED.filter((path) => path.startsWith("dist/")).every((path) => existsSync(join(ROOT, path)))
  })

  let tarball = ""
  await step(`pnpm pack ${NAME}: contents and manifest`, () => {
    const printed = run("pnpm", ["pack", "--json", "--pack-destination", scratch], ROOT)
    const packed: Packed = JSON.parse(printed.slice(printed.indexOf("\n{") + 1))
    tarball = resolve(scratch, packed.filename)
    const paths = packed.files.map((file) => file.path)
    const unwanted = paths.filter((path) => SHIPPED_NOT.test(path))
    const missing = SHIPPED.filter((path) => !paths.includes(path))
    console.log(`      ${basename(tarball)}: ${(statSync(tarball).size / 1024).toFixed(0)} KB packed, ${paths.length} files`)
    if (unwanted.length > 0) console.log(`      unwanted: ${unwanted.join(", ")}`)
    if (missing.length > 0) console.log(`      missing: ${missing.join(", ")}`)
    const text = run("tar", ["-xzOf", tarball, "package/package.json"], scratch)
    const manifest: Manifest = JSON.parse(text)
    const relative = run("tar", ["-xzOf", tarball, "package/README.md"], scratch).match(RELATIVE_LINK) ?? []
    if (relative.length > 0) console.log(`      relative links in README.md: ${relative.join(", ")}`)
    const unserved = Object.values(manifest.exports).filter((target) => !paths.some((path) => `./${path}`.startsWith(target.split("*")[0]!)))
    if (unserved.length > 0) console.log(`      exports with nothing behind them: ${unserved.join(", ")}`)
    return manifest.name === NAME && unwanted.length === 0 && missing.length === 0 && !text.includes("workspace:") && !text.includes("catalog:") &&
      relative.length === 0 && manifest.repository.directory === undefined && unserved.length === 0
  })

  await step("npm install the tarball with every peer, as the testing tool's host does", () => {
    mkdirSync(project)
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "pack-check", private: true, dependencies: { ...PEERS, [NAME]: `file:${tarball}` } }))
    install(project)
    return [NAME, ...OPTIONAL].every((name) => existsSync(join(project, "node_modules", name, "package.json")))
  })

  await step("score a tiny pair in-process with the published libvmaf WebAssembly", async () => {
    const clip = { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25 }
    await writeVideo(join(project, "reference.mp4"), { ...clip, paint: card(1) })
    await writeVideo(join(project, "distorted.mp4"), { ...clip, paint: noisy(card(1), 40, 2) })
    writeFileSync(join(project, "vmaf.mjs"), [
      'import { scorerOf, VMAF_THREADS } from "beeframe/encoder/Vmaf"',
      'const scores = await scorerOf({ model: "vmaf_v0.6.1", threads: VMAF_THREADS, subsample: 1 })({ reference: "reference.mp4", distorted: ["reference.mp4", "distorted.mp4"], width: 320, height: 180, signal: AbortSignal.timeout(60_000) })',
      "console.log(scores.join(\" \"))",
      ""
    ].join("\n"))
    const [same, noised] = run("node", ["vmaf.mjs"], project).trim().split(" ").map(Number)
    console.log(`      reference against itself ${same}, against noise ${noised}`)
    return same! > 99 && noised! < same! - 10
  })

  const at = join(scratch, "embed")
  await step(`npm install ${NAME} with nothing beside it, as a service embedding a folder would`, () => {
    mkdirSync(at)
    writeFileSync(join(at, "package.json"), JSON.stringify({ name: basename(at), private: true, dependencies: { [NAME]: `file:${tarball}` } }))
    install(at)
    const extra = OPTIONAL.filter((name) => existsSync(join(at, "node_modules", name, "package.json")))
    if (extra.length > 0) console.log(`      installed unasked: ${extra.join(", ")}`)
    return extra.length === 0 && existsSync(join(at, "node_modules", NAME, "package.json"))
  })

  for (const { also, body, dir, files, from, named, prints } of EMBEDDABLE) {
    const closure = closureOf(dir)
    await step(`import ${NAME}/${dir} alone, and nothing optional`, () => {
      /** An `also` line reaching outside the closure would pass on a folder the embed only reached by accident. */
      const reached = also.flatMap((line) => [...line.matchAll(/"beeframe\/([a-z0-9/]+?)(?:\/[A-Z][A-Za-z0-9]*)?"/g)].map(([, each]) => each!))
      const outside = reached.filter((each) => each !== dir && !closure.includes(each))
      if (outside.length > 0) {
        console.log(`      an import reaches outside the closure: ${[...new Set(outside)].join(", ")}`)
        return false
      }
      for (const [source, name] of files ?? []) copyFileSync(join(ROOT, source), join(at, name))
      const file = `embed-${dir.replaceAll("/", "-")}.mjs`
      const call = [`import { ${named} } from "${NAME}/${dir}${from}"`, ...also, "", body, ""]
      writeFileSync(join(at, file), call.join("\n"))
      const printed = run("node", [file], at).trim()
      console.log(`      ${printed}`)
      return printed === prints
    })
  }

  /** A successful install says nothing about peer validity: an unsatisfiable range only shows here. */
  await step("every dependency satisfies the ranges declared for it", () => {
    const listed = spawnSync("npm", ["ls", "--all"], { cwd: project, encoding: "utf8" })
    if (listed.status === 0) return true
    const problems = `${listed.stdout}\n${listed.stderr}`.split("\n")
      .filter((line) => /invalid|missing|extraneous/i.test(line))
    console.log(problems.slice(0, 12).join("\n"))
    return problems.length === 0
  })

  await step(`mediabunny and @mediabunny/server resolve to the fork from ${NAME}, and from the host`, () => {
    const nameOf = (from: string, specifier: string) => {
      const found = findPackageJSON(specifier, pathToFileURL(from))
      if (found === undefined) return ""
      const { name }: { readonly name: string } = JSON.parse(readFileSync(found, "utf8"))
      return name
    }
    const forks = [join(project, "node_modules", NAME, "package.json"), join(project, "package.json")]
      .flatMap((from) => Object.entries({ mediabunny: "@ahmedrowaihi/mediabunny", "@mediabunny/server": "@ahmedrowaihi/mediabunny-server" }).map(([specifier, fork]) => [from, specifier, fork] as const))
    const names = forks.map(([from, specifier]) => nameOf(from, specifier))
    console.log(`      ${names.join(", ")}`)
    return forks.every(([, , fork], index) => names[index] === fork)
  })

  /** `PORT=0` binds whatever is free, and the listen log is where the server says which. */
  let base = ""
  /**
   * Started the way a host does: the published studio launched from the installed tarball, configured by
   * the environment. Nothing here is this repository's code — a package that cannot be launched from what
   * npm would hand a consumer fails at this step rather than after a release.
   */
  writeFileSync(
    join(project, "server.mjs"),
    [
      'import { STUDIO_DEFAULTS, studio } from "beeframe/studio/platform/Http"',
      "",
      "const { port } = await (await studio(STUDIO_DEFAULTS)).listen()",
      "console.log(`Listening on http://localhost:${port}`)",
      ""
    ].join("\n")
  )
  const server = spawn("node", ["server.mjs"], {
    cwd: project,
    env: { ...process.env, PORT: "0", DATA_DIR: home, ASSETS_DIR: join(project, "assets"), CACHE_DIR: join(project, "cache") },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  })
  onExit(() => {
    if (server.pid !== undefined) process.kill(-server.pid, "SIGTERM")
  })
  let said = ""
  server.stdout?.on("data", (chunk) => (said += String(chunk)))
  server.stderr?.on("data", (chunk) => (said += String(chunk)))
  try {
    await step("the published server responds to /health with 204", async () => {
      const healthy = await until(async () => {
        const listening = /Listening on http:\/\/\S+:(\d+)/.exec(said)
        if (listening !== null) base = `http://localhost:${listening[1]}`
        return base !== "" && await fetch(`${base}/health`).then((response) => response.status === 204, () => false)
      }, { timeoutMs: 30_000, everyMs: 100 })
      if (healthy) return true
      /** A server that never responded has usually said why: show its last words rather than only a timeout. */
      console.log(said.split("\n").filter((line) => line.trim() !== "").slice(-8).map((line) => `      ${line}`).join("\n"))
      return false
    })

    await step("scenario with no source videos prepared: master.m3u8 and a segment, after the one source it needs is generated", async () => {
      const created = await fetch(`${base}/v1/scenarios`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stream: { kind: "generated", renditions: ["360p"] } })
      })
      const { run: { playback: { hls } } }: { readonly run: { readonly playback: { readonly hls: string } } } = JSON.parse(await created.text())
      const uriIn = async (url: string) => {
        const response = await fetch(url)
        const text = await response.text()
        const uri = text.split("\n").find((line) => line.length > 0 && !line.startsWith("#"))
        return { ok: response.status === 200 && text.length > 0, next: new URL(uri ?? "", url).href }
      }
      const master = await uriIn(hls)
      const media = await uriIn(master.next)
      const segment = await fetch(media.next)
      const bytes = (await segment.arrayBuffer()).byteLength
      const generated = readdirSync(join(project, "assets"))
      console.log(`      ${media.next.slice(base.length)}: ${segment.status}, ${bytes} bytes; generated ${generated.join(", ")}`)
      return master.ok && media.ok && segment.status === 200 && bytes > 0 && generated.join() === "long.mp4"
    })

  } finally {
    if (server.pid !== undefined && server.exitCode === null) process.kill(-server.pid, "SIGTERM")
  }

  await step("stop server", async () => {
    return until(() => fetch(`${base}/health`).then(() => false, () => true), { timeoutMs: 5000, everyMs: 100 })
  })
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

await step("clean up", () => !existsSync(scratch))
const failed = results.filter(([, ok]) => !ok)
console.log(failed.length === 0 ? `\nPASS: ${results.length} steps` : `\nFAIL: ${failed.map(([name]) => name).join(", ")}`)
process.exitCode = failed.length === 0 ? 0 : 1
