import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { dirname, join, relative, resolve } from "node:path"
import { assert, expect, it } from "vitest"
import { LIBRARY_ROWS, RUNTIME_ROWS, TEST_ROWS } from "./reach.ts"

type Edge = readonly [unit: string, file: string, specifier: string]

type Deps = { readonly [name: string]: string }
interface Published {
  readonly name: string
  readonly dependencies?: Deps
  readonly peerDependencies?: Deps
  readonly devDependencies?: Deps
  readonly peerDependenciesMeta?: { readonly [name: string]: { readonly optional: boolean } }
  readonly exports: Deps
  readonly publishConfig: { readonly exports: Deps }
  readonly sideEffects?: ReadonlyArray<string>
  readonly engines?: Deps
}

/**
 * What the rules below are about: a folder of `beeframe`, named by its import path
 * (`beeframe/packager/drm`), or a folder that ships to nobody — an example, or this tool.
 */
interface Unit {
  readonly name: string
  readonly dir: string
  readonly group: (typeof GROUPS)[number]
  /** What a folder ships with: `beeframe`'s dependencies and peers; an example's or this tool's, everything the repository installs. */
  readonly runtime: ReadonlySet<string>
}

const ROOT = join(import.meta.dirname, "..", "..")
const NAME = "beeframe"

/**
 * Groups name what is inside them: `protocol` is wire and format knowledge, `stream` makes and shapes the
 * stream, `runtime` holds shared state and live ingest, `app` holds the studio, the one folder a caller runs
 * rather than calls, with the testing tool's own folders under it, and `tools` ships to nobody. `protocol`
 * is also a claim the suite holds its folders to — see below.
 */
const GROUPS = ["protocol", "stream", "runtime", "app", "examples", "tools"] as const

const published: Published = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
const runtimeOf = (manifest: Published) =>
  new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})])
const installed = new Set([...runtimeOf(published), ...Object.keys(published.devDependencies ?? {})])

/** Keys that name a part of a folder rather than a folder: `packager/serve` is the packager's own request handling. */
const PARTS = new Set(["./packager/serve/*"])

/** A folder is what one `exports` entry exposes: `./packager/drm/*` is the folder at `./src/stream/packager/drm`. */
const folders: ReadonlyArray<Unit> = Object.entries(published.exports).flatMap(([key, target]): Array<Unit> => {
  if (!key.endsWith("/*") || PARTS.has(key)) return []
  const dir = join(ROOT, dirname(target))
  const group = GROUPS.find((each) => relative(join(ROOT, "src"), dir).startsWith(`${each}/`))!
  return [{ name: `${NAME}/${key.slice(2, -2)}`, dir, group, runtime: runtimeOf(published) }]
})

/**
 * Every folder under `examples/` is an example and `tools/conformance` is this tool; every other group is
 * under `src`. Neither has a manifest: each imports `beeframe` by its own name, as a file anywhere in
 * the package may, and installs what the repository installs. An example is scanned for the same
 * import-direction rules as a folder, because it is what a reader copies — but it is also where a
 * transport may finally appear, since an example is an assembly and a folder is not. Neither ships to
 * anybody, so the published-package rules below hold `beeframe` alone.
 */
const units = new Map<string, Unit>([
  ...folders,
  ...readdirSync(join(ROOT, "examples"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry): Unit =>
    ({ name: `${NAME}-example-${entry.name}`, dir: join(ROOT, "examples", entry.name), group: "examples", runtime: installed })),
  { name: `${NAME}-conformance`, dir: join(ROOT, "tools", "conformance"), group: "tools", runtime: installed } satisfies Unit
].map((unit) => [unit.name, unit]))

/** The deepest unit holding a path, so a file under `packager/drm` is drm's and not the packager's. */
const unitAt = (path: string) =>
  [...units.values()].filter((unit) => path === unit.dir || path.startsWith(`${unit.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0]

const packageOf = (specifier: string) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/")

/** The file a self-reference resolves to through the `exports` map, as Node resolves it: the longest matching key wins. */
const resolvedOf = (specifier: string): string | null => {
  const subpath = `.${specifier.slice(NAME.length)}`
  const matches = Object.entries(published.exports).flatMap(([key, target]): Array<readonly [number, string]> => {
    if (!key.includes("*")) return key === subpath ? [[key.length, target]] : []
    const [prefix = "", suffix = ""] = key.split("*")
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix) || subpath.length <= prefix.length + suffix.length) return []
    return [[prefix.length, target.replace("*", subpath.slice(prefix.length, subpath.length - suffix.length))]]
  }).sort(([a], [b]) => b - a)
  const file = matches[0] === undefined ? null : join(ROOT, matches[0][1])
  return file !== null && existsSync(file) ? file : null
}

/** The folder a specifier of ours lands in, and the module within it: the file's path there without `.ts`. */
const targetOf = (specifier: string) => {
  const file = packageOf(specifier) === NAME ? resolvedOf(specifier) : null
  const unit = file === null ? undefined : unitAt(file)
  return file === null || unit === undefined ? null : { unit: unit.name, module: relative(unit.dir, file).replace(/\.ts$/, "") }
}

/**
 * What each folder imports from the others, as the table in CLAUDE.md states it. A folder imports another
 * only through its public path (`beeframe/packager/drm/Keys`), so a row is the whole of what it
 * stands on.
 */
const rowsOf = (prefix: string, rows: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) =>
  new Map(rows.map(([name, row]) => [`${prefix}${name}`, row.map((each) => `${NAME}/${each}`)]))

const RUNTIME = rowsOf(`${NAME}/`, RUNTIME_ROWS)

const TESTS = new Set(TEST_ROWS.map(([from, to]) => `${NAME}/${from} -> ${NAME}/${to}`))

/** What each example assembles: a reader copies one, so it says which folders it needs. */
const EXAMPLES = rowsOf(`${NAME}-example-`, [
  ["ad-stitcher", ["breaks"]],
  ["cdn-edge", ["base", "ingest", "ladder", "packager", "schema", "store"]],
  ["ingest-receiver", ["ingest", "store"]],
  ["live", ["encoder", "ingest", "packager", "relay", "store"]],
  ["origin-in-your-backend", ["http", "packager"]],
  ["vod", ["encoder", "http", "packager"]]
])

const LIBRARIES = new Map(LIBRARY_ROWS.map(([name, row]) => [`${NAME}/${name}`, row]))

const reasonOf = ([name, file, specifier]: Edge): string | null => {
  const unit = units.get(name)!
  const test = TESTING.test(file)
  if (specifier.startsWith(".")) {
    return unitAt(resolve(dirname(join(unit.dir, file)), specifier))?.name === name ? null : "a relative import leaves its folder"
  }
  const dependency = packageOf(specifier)
  if (specifier.startsWith("node:") || builtinModules.includes(dependency)) return null
  if (dependency === NAME) {
    if (resolvedOf(specifier) === join(ROOT, "package.json")) return null
    const target = targetOf(specifier)
    if (target === null) return `${specifier} is not exported by ${NAME}`
    if (target.unit === name || unit.group === "tools") return null
    const row = (unit.group === "examples" ? EXAMPLES : RUNTIME).get(name)
    if (row === undefined) return `${name} has no row`
    return row.includes(target.unit) || (test && TESTS.has(`${name} -> ${target.unit}`)) ? null : `${target.unit} is not in ${name}'s row`
  }
  if (test) return null
  if (!unit.runtime.has(dependency)) return `${dependency} is not declared in package.json`
  return !folders.includes(unit) || LIBRARIES.get(name)!.includes(dependency) ? null : `${dependency} is not in ${name}'s libraries`
}

const violationsOf = (edges: ReadonlyArray<Edge>) =>
  edges.flatMap((edge) => {
    const reason = reasonOf(edge)
    return reason === null ? [] : [`${edge[0]} ${edge[1]} -> ${edge[2]}: ${reason}`]
  })

/**
 * Prunes `node_modules`, `dist` and dot-folders while walking: installed links chain out of the
 * repository, and `Readmes.test.ts` writes its examples into `.readme/` while
 * this file runs beside it. A folder nested in another (`packager/drm`) is its own unit, so its parent's
 * walk stops at it.
 */
const sourcesOf = (unit: Unit, within = ""): ReadonlyArray<string> =>
  readdirSync(join(unit.dir, within), { withFileTypes: true }).flatMap((entry) => {
    const file = within === "" ? entry.name : `${within}/${entry.name}`
    if (entry.isDirectory()) {
      const skipped = entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".") || unitAt(join(unit.dir, file)) !== unit
      return skipped ? [] : sourcesOf(unit, file)
    }
    return entry.name.endsWith(".ts") ? [file] : []
  })

const edges: ReadonlyArray<Edge> = [...units.values()].flatMap((unit) =>
  sourcesOf(unit).flatMap((file) =>
    [...readFileSync(join(unit.dir, file), "utf8").matchAll(/(?:from|import)\s*\(?"([^"]+)"/g)].flatMap(([, specifier]): Array<Edge> => /^[\w@.][\w@./:-]*$/.test(specifier!) ? [[unit.name, file, specifier!]] : [])
  )
)

type Import = readonly [unit: string, file: string, specifier: string, names: ReadonlyArray<string>]

const imports: ReadonlyArray<Import> = [...units.values()].flatMap((unit) =>
  sourcesOf(unit).flatMap((file) =>
    [...readFileSync(join(unit.dir, file), "utf8").matchAll(/import\s+(?:type\s+)?([\w*\s{},]*?)\s*from\s*"([^"]+)"/g)].map(([, clause, specifier]): Import => [
      unit.name,
      file,
      specifier!,
      [...clause!.matchAll(/(?:type\s+)?(\w+)(?:\s+as\s+\w+)?/g)].map(([, name]) => name!)
    ])
  )
)

/** A module that listens: a library speaks the fetch contract, and a host's own server is the point. */
const SERVER_MODULE = /^node:(http|https|http2|net)$/
const SERVER_NAME = /^(createServer|createSecureServer|Server)$/

/** The studio's own modules (its Node adapter), this tool and an example, which shows the contract on Node's server. */
const isTransport = (name: string) => name === `${NAME}/studio` || name === `${NAME}-conformance` || units.get(name)?.group === "examples"

const transportsOf = (imports: ReadonlyArray<Import>) =>
  imports.flatMap(([name, file, specifier, names]) => {
    const servers = SERVER_MODULE.test(specifier) && !isTransport(name) && !file.endsWith(".test.ts") ? names.filter((each) => SERVER_NAME.test(each)) : []
    return servers.length === 0 ? [] : [`${name} ${file} -> ${specifier}: a library imports a transport (${servers.join(", ")})`]
  })

const STUDIO = `${NAME}/studio`
const isStudios = (unit: string) => unit === STUDIO || unit.startsWith(`${STUDIO}/`)

/** Core never imports the server, and nothing outside the studio but this tool imports one of its folders. */
const apart = (name: string, target: string) =>
  name === `${STUDIO}/core` ? target === STUDIO : !isStudios(name) && name !== `${NAME}-conformance` && isStudios(target)

const togetherOf = (edges: ReadonlyArray<Edge>) =>
  edges.flatMap(([name, file, specifier]) => {
    const target = targetOf(specifier)
    return target !== null && apart(name, target.unit) ? [`${name} ${file} -> ${specifier}: kept apart`] : []
  })

const PURE =
  /^beeframe\/studio\/livesim (Live|Clock|Bundle|Encrypt)\.ts$|^beeframe\/packager (Captions|Cues|serve\/Route|Errors|LiveSource|Manifest|Smooth|serve\/Request)\.ts$|^beeframe\/packager\/drm (Domain|Errors|Iv|KeyWrap)\.ts$|^beeframe\/ingest (Path|Hls|Window|Live|Errors|Objects)\.ts$|^beeframe\/relay (Ts|Rtp|Tr101290)\.ts$|^beeframe\/gen (Gen|Testing)\.ts$|^beeframe\/(breaks|studio\/findings|studio\/manifest) [^.]*\.ts$/
const IO = /^node:|^@mediabunny\/server/

/** A module's path as its unit exposes it: a folder's file without `.ts`, a package's without `src/` too. */
const moduleOf = (unit: Unit, file: string) => (folders.includes(unit) ? file : file.replace(/^src\//, "")).replace(/\.ts$/, "")

const impureOf = (edges: ReadonlyArray<Edge>) =>
  edges.flatMap(([name, file, specifier]) =>
    PURE.test(`${name} ${file}`) && IO.test(specifier) ? [`${name} ${file} -> ${specifier}: a pure module does I/O`] : [])

/** Reading the environment is a program's job: studio, the conformance scripts and an example. A library takes arguments. */
const PROGRAMS = new Set([`${NAME}/studio`, `${NAME}-conformance`])
const isProgram = (name: string) => PROGRAMS.has(name) || units.get(name)?.group === "examples"

const ENV = "process.env"

/** Each source that reads `process.env`, as an import of it. */
const envReads: ReadonlyArray<Import> = [...units.values()].flatMap((unit) =>
  sourcesOf(unit).flatMap((file) => (readFileSync(join(unit.dir, file), "utf8").includes(ENV) ? [[unit.name, file, ENV, []] as const] : [])))

const configReadsOf = (imports: ReadonlyArray<Import>) =>
  imports.flatMap(([name, file, specifier]) =>
    !isProgram(name) && !file.endsWith(".test.ts") && specifier === ENV
      ? [`${name} ${file} -> ${specifier}: a library reads the environment; take the value as an argument`]
      : []
  )

it("every import of ours is exported and in its folder's row, every library is in its folder's libraries, and no relative import leaves its folder", () => {
  expect(edges).toContainEqual(["beeframe/studio/core", "scenarios/Scenarios.ts", "beeframe/spec/media/Spec"])
  expect(edges).toContainEqual(["beeframe-conformance", "verify.ts", "./awake.ts"])
  expect(edges).toContainEqual(["beeframe/packager", "Engine.ts", "beeframe/packager/drm/Domain"])
  expect(edges).toContainEqual(["beeframe/packager", "Serve.ts", "./Engine.ts"])
  expect(edges).toContainEqual(["beeframe/packager", "serve/Ads.ts", "beeframe/ladder"])
  expect(edges).toContainEqual(["beeframe/packager", "Breaks.ts", "beeframe/breaks/HlsStitch"])
  expect(edges).toContainEqual(["beeframe-example-origin-in-your-backend", "src/Main.ts", "beeframe/packager/Serve"])
  expect(edges).toContainEqual(["beeframe/packager/cpix", "Cpix.ts", "cpixts/client"])
  expect(edges).toContainEqual(["beeframe/packager/cpix", "Cpix.ts", "beeframe/packager/drm/Keys"])
  expect(edges).toContainEqual(["beeframe/packager", "Serve.ts", "./LiveSource.ts"])
  expect(edges).toContainEqual(["beeframe/store", "BucketStore.ts", "./Store.ts"])
  /** A live stream reaches the packager as a `LiveSource` from any backend, so the receiver is never one of its imports. */
  expect(edges.filter(([name, , specifier]) => name === "beeframe/packager" && targetOf(specifier)?.unit === "beeframe/ingest")).toEqual([])
  expect(edges).toContainEqual(["beeframe-example-cdn-edge", "src/Main.ts", "beeframe/ingest/Receiver"])
  expect(edges).toContainEqual(["beeframe/studio/core", "playback/Playback.ts", "beeframe/http/Reload"])
  expect(edges).toContainEqual(["beeframe/ingest", "Ingest.ts", "./Objects.ts"])
  expect([...RUNTIME.keys()].sort()).toEqual(folders.map((folder) => folder.name).sort())
  expect([...LIBRARIES.keys()].sort()).toEqual(folders.map((folder) => folder.name).sort())
  expect([...LIBRARIES.values()].flat().filter((library) => !runtimeOf(published).has(library))).toEqual([])
  expect(violationsOf(edges)).toEqual([])
  expect(violationsOf([
    ["beeframe/spec", "media/Spec.ts", "mediabunny"],
    ["beeframe/spec", "Api.ts", "beeframe/studio/platform/Http"],
    ["beeframe/spec", "media/Spec.test.ts", "beeframe/studio/core/playback/Playback"],
    ["beeframe-conformance", "verify.ts", "beeframe/spec/src/media/Spec"],
    ["beeframe/studio", "platform/Http.ts", "../../../protocol/spec/Api.ts"],
    ["beeframe/packager/cpix", "Cpix.ts", "libxml2-wasm"],
    ["beeframe/ingest", "Ingest.ts", "beeframe/packager/Engine"],
    ["beeframe/packager", "Serve.ts", "./drm/Keys.ts"],
    ["beeframe/packager/drm", "Keys.ts", "../Engine.ts"],
    ["beeframe/packager", "Engine.ts", "cpixts/client"],
    ["beeframe/studio/core", "media/Encoder.ts", "@mediabunny/server"],
    ["beeframe/scte35", "Scte35.ts", "mediabunny"],
    ["beeframe/packager", "Serve.ts", "beeframe"],
    ["beeframe-example-ad-stitcher", "src/Main.ts", "beeframe/packager/Serve"],
    ["beeframe-example-ad-stitcher", "src/Main.ts", "../../../src/stream/breaks/HlsStitch.ts"],
    ["beeframe-conformance", "verify.ts", "../../src/stream/packager/Serve.ts"]
  ])).toHaveLength(16)
})

/** What each edge spends: a row's folder, a test row's folder, or a library, as the tables name it. */
const allowancesOf = ([name, file, specifier]: Edge): ReadonlyArray<string> => {
  const test = TESTING.test(file)
  const dependency = packageOf(specifier)
  if (specifier.startsWith(".") || specifier.startsWith("node:") || builtinModules.includes(dependency)) return []
  if (dependency !== NAME) return test ? [] : [`LIBRARIES ${name} -> ${dependency}`]
  const target = targetOf(specifier)?.unit
  if (target === undefined || target === name) return []
  if (EXAMPLES.has(name)) return [`EXAMPLES ${name} -> ${target}`]
  return [test ? `TESTS ${name} -> ${target}` : `RUNTIME ${name} -> ${target}`]
}

/** Every allowance no import spends: a table that allows more than the code reaches is no longer the reach. */
const unusedAllowancesOf = (edges: ReadonlyArray<Edge>) => {
  const spent = new Set(edges.flatMap(allowancesOf))
  return [
    ...[...RUNTIME].flatMap(([name, row]) => row.map((each) => `RUNTIME ${name} -> ${each}`)),
    ...[...EXAMPLES].flatMap(([name, row]) => row.map((each) => `EXAMPLES ${name} -> ${each}`)),
    ...[...TESTS].map((each) => `TESTS ${each}`),
    ...[...LIBRARIES].flatMap(([name, row]) => row.map((each) => `LIBRARIES ${name} -> ${each}`))
  ].filter((allowance) => !spent.has(allowance))
}

it("allows nothing no import uses: every RUNTIME, EXAMPLES, TESTS and LIBRARIES entry is spent by some edge", () => {
  expect(unusedAllowancesOf(edges)).toEqual([])
  expect(unusedAllowancesOf(edges.filter(([name, file]) => !(name === `${NAME}/relay` && !file.endsWith(".test.ts"))))).toContain(`RUNTIME ${NAME}/relay -> ${NAME}/ts`)
  expect(unusedAllowancesOf(edges.filter(([name, file]) => !(name === `${NAME}/relay` && file.endsWith(".test.ts"))))).toContain(`TESTS ${NAME}/relay -> ${NAME}/scte35`)
})

/**
 * The ad half is what a production origin installs, so it stands on the manifest formats alone: no
 * packager naming our own files, and no scenario contract. Named by folder rather than by file, so a
 * module added later is held to it too. Its tests may decode a `ScenarioSpec` stitch, which is what holds
 * `BreakPlan` to that shape.
 */
const detachedOf = (edges: ReadonlyArray<Edge>) =>
  edges.flatMap(([name, file, specifier]) =>
    name === `${NAME}/breaks` && !file.endsWith(".test.ts") && /^beeframe\/(packager|spec)(\/|$)/.test(specifier)
      ? [`${name} ${file} -> ${specifier}: it stands on its own, on the manifest formats alone`]
      : []
  )

it("link rewriting, segment numbering, boxes, break plans and stitching stand on the manifest formats alone: no packager or spec", () => {
  expect(edges).toContainEqual(["beeframe/breaks", "Cues.ts", "beeframe/scte35"])
  expect(edges).toContainEqual(["beeframe/breaks", "HlsStitch.ts", "./Plan.ts"])
  expect(detachedOf(edges)).toEqual([])
  expect(detachedOf([
    ["beeframe/breaks", "Hls.ts", "beeframe/packager/Engine"],
    ["beeframe/breaks", "Breaks.ts", "beeframe/spec/media/Spec"],
    ["beeframe/breaks", "Cues.ts", "beeframe/packager/Manifest"],
    ["beeframe/breaks", "Url.ts", "beeframe/spec"],
    ["beeframe/breaks", "HlsStitch.ts", "beeframe/spec/media/Spec"],
    ["beeframe/breaks", "Clips.ts", "beeframe/packager/drm/Domain"],
    ["beeframe/breaks", "Xml.ts", "beeframe/packager/Engine"]
  ])).toHaveLength(7)
  expect(detachedOf([
    ["beeframe/breaks", "Breaks.test.ts", "beeframe/spec/media/Spec"],
    ["beeframe/studio/manifest", "HlsFaults.ts", "beeframe/spec/media/Spec"]
  ])).toEqual([])
})

it("live's Live, Clock, Bundle and Encrypt, packager's Captions and Cues, and all of findings, breaks and manifest, do no I/O", () => {
  expect(edges).toContainEqual(["beeframe/studio/livesim", "Bundle.ts", "mediabunny"])
  expect(edges).toContainEqual(["beeframe/breaks", "Scte35.ts", "beeframe/scte35"])
  expect(impureOf(edges)).toEqual([])
  expect(impureOf([
    ["beeframe/studio/livesim", "Clock.ts", "node:fs"],
    ["beeframe/studio/livesim", "Bundle.ts", "@mediabunny/server"],
    ["beeframe/studio/livesim", "Encrypt.ts", "node:crypto"],
    ["beeframe/breaks", "Scte35.ts", "node:http"],
    ["beeframe/studio/findings", "Findings.ts", "node:sqlite"],
    ["beeframe/breaks", "Mpd.ts", "node:dns"]
  ])).toHaveLength(6)
  expect(impureOf([
    ["beeframe/packager/drm", "Iv.ts", "node:crypto"],
    ["beeframe/packager/drm", "Domain.ts", "node:https"],
    ["beeframe/packager", "serve/Route.ts", "node:fs"],
    ["beeframe/packager", "Errors.ts", "node:http"],
    ["beeframe/ingest", "Live.ts", "node:fs"],
    ["beeframe/ingest", "Path.ts", "node:path"],
    ["beeframe/ingest", "Window.ts", "node:fs/promises"],
    ["beeframe/ingest", "Objects.ts", "node:fs"]
  ])).toHaveLength(8)
  expect(impureOf([
    ["beeframe/packager", "Serve.ts", "node:crypto"],
    ["beeframe/packager", "Engine.ts", "node:crypto"],
    ["beeframe/packager/drm", "Keys.ts", "node:crypto"],
    ["beeframe/packager/cpix", "Cpix.ts", "node:crypto"],
    ["beeframe/ingest", "Ingest.ts", "node:fs"]
  ])).toEqual([])
})

it("no library reads the environment: only a program (studio, a tool script, an example) reads process.env", () => {
  expect(envReads).toContainEqual(["beeframe/studio", "platform/Http.ts", ENV, []])
  expect(configReadsOf([...imports, ...envReads])).toEqual([])
  expect(configReadsOf([
    ["beeframe/breaks", "Breaks.ts", ENV, []],
    ["beeframe/studio/core", "platform/Options.ts", ENV, []],
    ["beeframe/packager", "Serve.ts", ENV, []]
  ])).toHaveLength(3)
  expect(configReadsOf([["beeframe/breaks", "Mpd.test.ts", ENV, []]])).toEqual([])
  expect(configReadsOf([["beeframe/studio", "platform/ServerConfig.ts", ENV, []], ["beeframe-conformance", "verify.ts", ENV, []]])).toEqual([])
})

it("no library imports a transport: only the studio, conformance and an example start a server, and a library's tests may; an HTTP client is fine", () => {
  expect(imports).toContainEqual(["beeframe/studio", "platform/Node.ts", "node:http", ["createServer", "IncomingMessage", "ServerResponse"]])
  expect(transportsOf(imports)).toEqual([])
  expect(transportsOf([
    ["beeframe/studio/core", "playback/Playback.ts", "node:http", ["createServer"]],
    ["beeframe/studio/proxy", "Serve.ts", "node:https", ["createServer"]],
    ["beeframe/studio/core", "scenarios/Scenarios.ts", "node:http2", ["createSecureServer"]],
    ["beeframe/packager", "Serve.ts", "node:net", ["Server"]],
    ["beeframe/ingest", "Receiver.ts", "node:http", ["createServer", "IncomingMessage"]]
  ])).toHaveLength(5)
  expect(transportsOf([
    ["beeframe/studio", "platform/Node.ts", "node:http", ["createServer"]],
    ["beeframe/studio/proxy", "Remote.ts", "node:http", ["request", "IncomingMessage"]],
    ["beeframe-conformance", "launched.ts", "node:http", ["createServer"]],
    ["beeframe-example-origin-in-your-backend", "src/Main.ts", "node:http", ["createServer"]],
    ["beeframe/store", "BucketStore.test.ts", "node:http", ["createServer"]]
  ])).toEqual([])
})

it("core never imports the server, and nothing outside the studio imports one of its folders", () => {
  expect(edges).toContainEqual(["beeframe-conformance", "verify.ts", "beeframe/studio/platform/Http"])
  expect(edges).toContainEqual(["beeframe/studio/core", "playlists/Playlists.ts", "beeframe/studio/manifest/HlsFaults"])
  expect(togetherOf(edges)).toEqual([])
  expect([...RUNTIME].flatMap(([name, row]) => row.filter((each) => apart(name, each)))).toEqual([])
  expect([...TESTS].filter((edge) => {
    const [name = "", each = ""] = edge.split(" -> ")
    return apart(name, each)
  })).toEqual([])
  expect(togetherOf([
    ["beeframe/studio/core", "playback/Playback.ts", "beeframe/studio/harness/Page"],
    ["beeframe/packager", "Serve.ts", "beeframe/studio/core/playback/Playback"],
    ["beeframe/packager", "Http.ts", "beeframe/studio/platform/Http"],
    ["beeframe/packager", "Serve.ts", "beeframe/studio/manifest/Held"],
    ["beeframe/breaks", "Hls.ts", "beeframe/studio/findings/Findings"],
    ["beeframe-example-cdn-edge", "src/Main.ts", "beeframe/studio/livesim/Live"]
  ])).toHaveLength(6)
  expect(togetherOf([
    ["beeframe/studio/core", "playlists/Playlists.ts", "beeframe/studio/manifest/Held"],
    ["beeframe/studio", "platform/Http.ts", "beeframe/studio/core/platform/Options"]
  ])).toEqual([])
})

/** Every peer is optional, since only some folders import it, and each is a devDependency so that this repository installs it. */
it("every peer is optional and installed here, and every dependency is a library some folder imports", () => {
  const peers = Object.keys(published.peerDependencies ?? {})
  assert.deepStrictEqual(peers.filter((name) => published.peerDependenciesMeta?.[name]?.optional !== true), [], "a peer only some folders import is optional")
  assert.deepStrictEqual(peers.filter((name) => published.devDependencies?.[name] === undefined), [], "every peer is installed here")
  assert.deepStrictEqual(
    Object.keys(published.dependencies ?? {}).filter((name) => ![...LIBRARIES.values()].flat().includes(name)),
    [],
    "every dependency is a library some folder imports"
  )
})

/**
 * `protocol/` is a promise, not a label: a folder filed there is format and wire knowledge, so it does no
 * I/O at all. Putting something that opens a socket or reads a file in there fails here rather than
 * quietly widening what the group means.
 */
const protocolImpureOf = (edges: ReadonlyArray<Edge>) =>
  edges.flatMap((edge) => units.get(edge[0])?.group === "protocol" && IO.test(edge[2]) ? [`${edge[0]} ${edge[1]} -> ${edge[2]}`] : [])

it("every folder in protocol/ is pure, which is what filing it there claims", () => {
  assert.deepStrictEqual(protocolImpureOf(edges), [], "a folder in protocol/ does I/O")
  assert.isAbove(folders.filter((folder) => folder.group === "protocol").length, 1, "the group was found and read")
  assert.deepStrictEqual(protocolImpureOf([["beeframe/spec", "Api.ts", "node:fs"]]), ["beeframe/spec Api.ts -> node:fs"], "and the check can fail")
})

/** Every folder a folder reaches through its own code's imports, itself excluded. */
const reachedFrom = (from: ReadonlyArray<string>, through: ReadonlyArray<Edge>) => {
  const reached = new Set<string>()
  const pending = [...from]
  while (pending.length > 0) {
    const name = pending.pop()!
    for (const [importer, file, specifier] of through) {
      const target = importer === name && !file.endsWith(".test.ts") ? targetOf(specifier)?.unit : undefined
      if (target !== undefined && target !== name && !reached.has(target)) {
        reached.add(target)
        pending.push(target)
      }
    }
  }
  return reached
}

const CORE_USERS = new Set([STUDIO, `${NAME}-conformance`])

const directionOf = (edges: ReadonlyArray<Edge>) =>
  edges.flatMap(([name, file, specifier]) => {
    const target = targetOf(specifier)?.unit
    if (target === undefined || target === name) return []
    if (target === `${STUDIO}/core` && !CORE_USERS.has(name)) return [`${name} ${file} -> ${specifier}: only studio and conformance use core`]
    const allowed = RUNTIME.get(name)
    if (allowed === undefined) return []
    const tested = file.endsWith(".test.ts") && TESTS.has(`${name} -> ${target}`)
    return allowed.includes(target) || tested ? [] : [`${name} ${file} -> ${specifier}: against the folder direction`]
  })

it("folders import only down the table in CLAUDE.md, and only studio and conformance use core", () => {
  expect(edges).toContainEqual(["beeframe/studio/livesim", "Live.ts", "beeframe/packager/Manifest"])
  expect(edges).toContainEqual(["beeframe/studio", "platform/Http.ts", "beeframe/studio/core/playback/Playback"])
  expect(directionOf(edges)).toEqual([])
  expect([...RUNTIME].filter(([name, row]) => name !== STUDIO && row.includes(`${STUDIO}/core`))).toEqual([])
  expect(edges).toContainEqual(["beeframe/packager", "Engine.ts", "beeframe/packager/drm/Domain"])
  expect(edges).toContainEqual(["beeframe/packager", "serve/Respond.ts", "beeframe/http/Range"])
  expect(edges).toContainEqual(["beeframe/packager", "Breaks.ts", "beeframe/breaks/HlsStitch"])
  /** Serving keeps no responses, so it needs no `Store`; its tests reach one only through drm's minted keys. */
  expect(RUNTIME.get(`${NAME}/packager`)).not.toContain(`${NAME}/store`)
  expect(edges).toContainEqual(["beeframe-example-cdn-edge", "src/Main.ts", "beeframe/packager/Serve"])
  expect(edges.filter(([name, , specifier]) => name === `${NAME}-conformance` && specifier.startsWith(`${NAME}-example-`))).toEqual([])
  /**
   * The origin and the testing tool are two products sharing `packager`, `http`, `drm`, `scte35` and
   * `breaks`. Injecting faults into a scenario's playlists belongs to the tool alone, so the origin never
   * reaches `manifest`, nor the `spec` the testing wire is: an origin that could reach `manifest` could
   * misbehave on purpose, and one that reached `spec` would be addressing a scenario rather than a
   * deployment's own streams. Nor does it reach the ingest receiver, which hands it a `LiveSource`.
   */
  const origin = reachedFrom([`${NAME}/packager`], edges)
  expect(origin.has(`${NAME}/breaks`) && origin.has(`${NAME}/packager/drm`), "the reach was computed").toBe(true)
  for (const ours of [`${NAME}/packager`, `${NAME}-example-cdn-edge`, `${NAME}-example-origin-in-your-backend`]) {
    const reached = reachedFrom([ours], edges)
    for (const theirs of ["studio/manifest", "spec", ...(ours === `${NAME}/packager` ? ["ingest"] : [])]) {
      expect(reached.has(`${NAME}/${theirs}`), `${ours} reaches ${theirs}`).toBe(false)
    }
  }
  expect(reachedFrom([`${NAME}/packager`], [...edges, ["beeframe/breaks", "Hls.ts", "beeframe/studio/manifest/Held"]]).has(`${STUDIO}/manifest`)).toBe(true)
  expect(directionOf([
    ["beeframe/breaks", "Hls.ts", "beeframe/studio/manifest/Held"],
    ["beeframe/encoder", "Encoder.ts", "beeframe/packager/Engine"],
    ["beeframe/packager", "Engine.ts", "beeframe/encoder/Encoder"],
    ["beeframe/studio/livesim", "Live.ts", "beeframe/studio/manifest/Held"],
    ["beeframe/studio/manifest", "Held.ts", "beeframe/studio/proxy/Remote"],
    ["beeframe/studio/proxy", "Remote.ts", "beeframe/studio/core/playback/Playback"],
    ["beeframe/cmcd", "Cmcd.ts", "beeframe/spec/media/Spec"],
    ["beeframe/packager/drm", "Keys.ts", "beeframe/packager/Engine"],
    ["beeframe/packager/drm", "Domain.ts", "beeframe/spec/media/Spec"],
    ["beeframe/packager", "Serve.ts", "beeframe/studio/core/playback/Playback"],
    ["beeframe/packager", "Serve.ts", "beeframe/ingest/Live"],
    ["beeframe/ingest", "Ingest.ts", "beeframe/packager/Engine"],
    ["beeframe/ingest", "Ingest.ts", "beeframe/studio/core/platform/Options"],
    ["beeframe/packager", "Serve.ts", "beeframe/spec/media/Spec"],
    ["beeframe/packager", "Serve.ts", "beeframe/store/Store"],
    ["beeframe/packager/cpix", "Cpix.ts", "beeframe/packager/Serve"],
    ["beeframe-example-cdn-edge", "src/Main.ts", "beeframe/studio/core/playback/Playback"],
    ["beeframe/packager", "Serve.test.ts", "beeframe/spec/media/Spec"],
    ["beeframe/packager", "Serve.ts", "beeframe/packager/cpix/Cpix"]
  ])).toHaveLength(19)
  expect(directionOf([
    ["beeframe/packager", "Serve.test.ts", "beeframe/store/Store"],
    ["beeframe/packager", "Serve.ts", "beeframe/packager/drm/Keys"]
  ])).toEqual([])
})

/**
 * A service that already serves its own media embeds `breaks` to splice its own pre-packaged ads. It
 * should not reach our packager, encoder or DRM to do it, so the ad asset's naming sits behind `AdAsset`
 * and ours is stated by `bundleAsset` in the packager, and the break it splices is a `BreakPlan` rather
 * than a scenario's `Stitch`. The packager stands on breaks, so breaks never reaches back, not even from a
 * test; its tests do decode a scenario, which is why the test row names spec.
 */
it("lets a service import the ad half without the packager that writes our own names, or the testing contract", () => {
  expect([...reachedFrom([`${NAME}/breaks`], edges)].sort()).toEqual([`${NAME}/base`, `${NAME}/gen`, `${NAME}/scte35`])
  expect(edges.filter(([name, , specifier]) => name === `${NAME}/breaks` && targetOf(specifier)?.unit.startsWith(`${NAME}/packager`))).toEqual([])
  expect([...TESTS].filter((edge) => edge.startsWith(`${NAME}/breaks -> `)), "its tests hold BreakPlan to the wire stitch, so spec and the schema it decodes with are in its test row").toEqual([`${NAME}/breaks -> ${NAME}/spec`, `${NAME}/breaks -> ${NAME}/schema`])

  /** And the fault half is the other way round: it is the testing tool's, and stands on the ad half. */
  expect(RUNTIME.get(`${STUDIO}/manifest`)).toEqual([`${NAME}/breaks`, `${NAME}/scte35`, `${NAME}/spec`, `${NAME}/schema`, `${NAME}/base`])
})

/**
 * Every name a folder exports, and whether its own documentation calls it internal. A tag on the
 * declaration itself or on the JSDoc block immediately above it counts.
 */
const EXPORTED = /^export (?:declare )?(?:const|function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/

const surfaceOf = (unit: Unit) => {
  const surface = new Map<string, { readonly module: string; readonly internal: boolean }>()
  for (const file of sourcesOf(unit)) {
    if (file.endsWith(".test.ts")) continue
    const lines = readFileSync(join(unit.dir, file), "utf8").split("\n")
    const module = moduleOf(unit, file)
    for (const [at, line] of lines.entries()) {
      const name = EXPORTED.exec(line)?.[1]
      if (name === undefined) continue
      /** Walk back over the block above the declaration: a tag anywhere in it marks the name. */
      let above = at - 1
      let internal = false
      while (above >= 0 && /^\s*(\/\*\*|\*|\*\/)/.test(lines[above]!)) {
        internal ||= lines[above]!.includes("@internal")
        if (lines[above]!.trimStart().startsWith("/**")) break
        above -= 1
      }
      surface.set(`${module}/${name}`, { module, internal })
    }
  }
  return surface
}

/**
 * A declaration's signature: what a caller must name, without the body, which may use whatever it likes.
 *
 * For a value or function that is the text up to `=>` or the opening brace, whichever comes first at
 * depth zero; for an interface, type or class it is the declaration including its members, since those
 * are the contract. An inferred return type states nothing here, so it is simply not checked.
 */
const signatureAt = (text: string, from: number) => {
  /** An interface, type, class or enum carries its members as the contract; a value or function does not. */
  const declaresMembers = /^export (?:declare )?(?:interface|type|class|enum)\b/.test(text.slice(from, from + 40))
  let depth = 0
  for (let at = from; at < text.length; at++) {
    const char = text[at]!
    if (char === "(" || char === "[") depth += 1
    else if (char === ")" || char === "]") depth -= 1
    else if (char === "{") {
      if (!declaresMembers) return text.slice(from, at)
      depth += 1
    } else if (char === "}") {
      depth -= 1
      if (declaresMembers && depth === 0) return text.slice(from, at + 1)
    } else if (!declaresMembers && depth === 0 && char === "=") {
      /**
       * A value's contract is its type annotation, not what it was built from. Without stopping here a
       * `const` whose initialiser holds no brace ran to the end of the file, and every capitalised word
       * inside it — the tag strings of a status map, for one — was read as a type it states.
       */
      if (text[at + 1] === ">") return text.slice(from, at)
      if (text[at + 1] !== "=" && text[at - 1] !== "=" && text[at - 1] !== "!" && text[at - 1] !== "<" && text[at - 1] !== ">") {
        return text.slice(from, at)
      }
    }
    else if (depth === 0 && char === "\n" && /^\s*(?:export|\/\*\*|$)/.test(text.slice(at + 1, at + 12))) return text.slice(from, at)
    /**
     * A brace-less `type X = Y<Z>` never meets the `}` above, so without this the scan runs past it and
     * reads the following declarations as part of its signature — which attributed another module's type
     * to `Served` until a reader moved the alias to appease it. A statement ends at a newline unless one
     * side of it continues: `=`, `|`, `&`, `,`, `<` before, or `|`, `&`, `extends` after.
     */
    else if (declaresMembers && depth === 0 && char === "\n" && !text.slice(from, at).includes("{")) {
      const before = text.slice(from, at).trimEnd()
      const after = text.slice(at + 1).trimStart()
      const continues = /[=|&,<]$/.test(before) || /^(?:\||&|extends\b)/.test(after)
      if (!continues) return text.slice(from, at)
    }
  }
  return text.slice(from)
}

/** Type names a signature states: the right-hand side of `:` and the arguments of a generic, by identifier. */
const namesIn = (signature: string): ReadonlyArray<string> =>
  [...signature.matchAll(/[A-Z][\w$]*/g)].map(([name]) => name)

/**
 * The headers of a class's static members. A class built from a call (`TaggedError(tag)<{ … }>`) closes its type
 * argument before its body, so the balanced scan above stops there; a static's header is interface all the same,
 * its body is not, which is why this takes each one only as far as its `=>`.
 */
const staticsIn = (text: string, from: number): ReadonlyArray<string> =>
  [...text.slice(from, text.indexOf("\nexport ", from + 1) + 1 || undefined)
    .matchAll(/static readonly [A-Za-z_$][\w$]*\s*=\s*([^=]*?)=>/gs)].map(([, header]) => header!)

/**
 * A type a public export names in its signature is public too, whatever its own tag says. A consumer who
 * cannot name what they pass can still pass an object literal, but cannot declare a variable for it, write
 * a function that returns one, or catch the error by name — and their editor tells them it may disappear in
 * a patch release. That is the difference between a folder being importable and being usable.
 */
it("keeps every name a public signature states out of the internal half", () => {
  const leaked = [...units.values()].flatMap((unit) => {
    const surface = surfaceOf(unit)
    /** By bare name across the folder: internal only when every export of that name is, so a shared name is not blamed. */
    const nameOf = (key: string) => key.slice(key.lastIndexOf("/") + 1)
    const internal = new Set(
      [...surface].filter(([key, each]) => each.internal && [...surface].every(([other, one]) => nameOf(other) !== nameOf(key) || one.internal))
        .map(([key]) => nameOf(key))
    )
    return sourcesOf(unit).flatMap((file) => {
      if (file.endsWith(".test.ts")) return []
      const module = moduleOf(unit, file)
      const text = readFileSync(join(unit.dir, file), "utf8")
      return [...text.matchAll(/^export (?:declare )?(?:const|function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm)].flatMap((found) => {
        const name = found[1]!
        if (surface.get(`${module}/${name}`)?.internal !== false) return []
        const stated = new Set([
          ...namesIn(signatureAt(text, found.index)),
          ...staticsIn(text, found.index).flatMap(namesIn)
        ])
        return [...stated].filter((each) => each !== name && internal.has(each))
          .map((each) => `${unit.name}/${module}: ${name} states internal ${each}`)
      })
    })
  })
  expect(leaked.sort()).toEqual([])
})

/** The root README teaches the package as a whole: it belongs to no folder. */
const WHOLE = [join(ROOT, "README.md")]

/**
 * A folder's public surface is what it does not call internal, and that is only a boundary if reaching
 * past it fails. Without this most of what a folder exports is public by accident, and nothing in it can
 * be changed without searching every other folder first.
 *
 * A README teaches by example, so one importing an internal name is the same violation in prose.
 */
const readmeImports: ReadonlyArray<Import> = [
  ...[...units.values()].map((unit) => [unit.name, join(unit.dir, "README.md")] as const),
  ...WHOLE.map((at) => [NAME, at] as const)
].flatMap(([name, at]) => {
  if (!existsSync(at)) return []
  return [...readFileSync(at, "utf8").matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/g)].map(
    ([, clause, specifier]): Import => [
      name,
      "README.md",
      specifier!,
      [...clause!.matchAll(/(?:type\s+)?(\w+)(?:\s+as\s+\w+)?/g)].map(([, each]) => each!)
    ]
  )
})

/**
 * `manifest` is the fault half, and its line with `breaks` is drawn for the origin's sake rather than
 * along a public boundary: its MPD walk and stitch read the MPD through `breaks/Mpd`'s internal readers,
 * and its flawed sections go through the framing `stitchMediaPlaylist` keeps to itself. So it reaches past
 * the ad half's internal line, and only it does — every other pair is still held, and `breaks` keeps a
 * surface a service can read.
 *
 * `ingest` reads a host's `Store` through store's one adapter to the Gen it is written in, and `packager` and
 * `packager/cpix` a host's `Hashing` through drm's, each internal so that no host takes it for the port.
 */
const ONE_MODULE = new Set([
  `${NAME}/studio/manifest -> ${NAME}/breaks`,
  `${NAME}/ingest -> ${NAME}/store`,
  `${NAME}/packager -> ${NAME}/packager/drm`,
  `${NAME}/packager/cpix -> ${NAME}/packager/drm`
])

const surfaces = new Map([...units.values()].map((unit) => [unit.name, surfaceOf(unit)]))

const internalReachesOf = (imports: ReadonlyArray<Import>) =>
  imports.flatMap(([name, file, specifier, names]) => {
    const target = targetOf(specifier)
    if (target === null) return []
    /**
     * A folder's own source may use its own internals; its README may not, since a README is the
     * public face and an example is what a reader copies.
     */
    const ownSource = target.unit === name && file !== "README.md"
    /**
     * `live/` holds the origin's own tests of a stream an ingest receiver feeds, which sit here only
     * because the origin may not import the receiver; they reach its internals as they would beside it.
     */
    const originsOwnTest = name === `${NAME}-conformance` && file.startsWith("live/") && target.unit === `${NAME}/packager`
    if (ownSource || originsOwnTest || ONE_MODULE.has(`${name} -> ${target.unit}`)) return []
    return names.flatMap((each) => surfaces.get(target.unit)!.get(`${target.module}/${each}`)?.internal === true ? [`${name}/${file} imports ${each} from ${specifier}`] : [])
  })

it("lets no folder import a name another one documents as internal", () => {
  expect(internalReachesOf([...imports, ...readmeImports])).toEqual([])
  const internal = [...surfaces.get(`${NAME}/packager`)!].find(([, each]) => each.internal)
  assert.isDefined(internal, "the packager marks something internal")
  const [module, name] = [internal![0].slice(0, internal![0].lastIndexOf("/")), internal![0].slice(internal![0].lastIndexOf("/") + 1)]
  expect(internalReachesOf([
    ["beeframe/studio/core", "playback/Playback.ts", `${NAME}/packager/${module}`, [name]],
    ["beeframe/packager/drm", "Keys.ts", `${NAME}/packager/${module}`, [name]],
    ["beeframe", "README.md", `${NAME}/packager/${module}`, [name]]
  ])).toHaveLength(3)
  expect(internalReachesOf([["beeframe/packager", "Serve.ts", `${NAME}/packager/${module}`, [name]]])).toEqual([])
})

/**
 * A doc comment must sit against what it documents.
 *
 * Two doc blocks with nothing between them is always a mistake: only the second attaches, so the
 * first is prose nobody reads at the declaration it describes. They also hide a tag: a stranded
 * `@internal` block marks nothing.
 */
it("leaves no doc comment stranded above another", () => {
  const stranded = [...units.values()].flatMap((unit) =>
    sourcesOf(unit).flatMap((file) => {
      const lines = readFileSync(join(unit.dir, file), "utf8").split("\n")
      return lines.flatMap((line, at) =>
        line.trim().endsWith("*/") && (lines[at + 1]?.trim().startsWith("/**") ?? false)
          ? [`${unit.name}/${file}:${at + 1}`]
          : []
      )
    })
  )
  expect(stranded).toEqual([])
})

/**
 * A module exports what it declares, and nothing else.
 *
 * A re-export gives one name two import paths, so "which module owns this" has no single module. Both
 * spellings count: `export { X } from "…"`, and a bare `export { X }` of a name imported above.
 */
it("re-exports nothing: every module exports only what it declares", () => {
  const found = [...units.values()].flatMap((unit) =>
    sourcesOf(unit).filter((file) => !file.endsWith(".test.ts")).flatMap((file) =>
      [...readFileSync(join(unit.dir, file), "utf8").matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}(?:\s+from\s+"[^"]*")?\s*$/gm)]
        .flatMap(([, named]) => named!.split(",").map((each) => each.trim()).filter((each) => each !== ""))
        .map((name) => `${unit.name} ${file} ${name}`)
    )
  )
  expect(found).toEqual([])
})

const TESTING = /\.test(?:ing)?\.ts$/
const DECLARED = /^export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|function\*?|class|abstract class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm

/** Every name each module's non-test importers take from it, by file; `*` for a namespace or dynamic import. */
const importedNames = () => {
  const taken = new Map<string, Set<string>>()
  for (const unit of units.values()) {
    for (const file of sourcesOf(unit)) {
      if (TESTING.test(file)) continue
      const at = join(unit.dir, file)
      const text = readFileSync(at, "utf8")
      const fileOf = (specifier: string) => {
        if (specifier.startsWith(".")) return resolve(dirname(at), specifier)
        return packageOf(specifier) === NAME ? resolvedOf(specifier) : null
      }
      const take = (specifier: string, names: ReadonlyArray<string>) => {
        const target = fileOf(specifier)
        if (target === null || target === at) return
        const set = taken.get(target) ?? new Set()
        for (const name of names) set.add(name)
        taken.set(target, set)
      }
      for (const [, clause, specifier] of text.matchAll(/(?:import|export)\s+(?:type\s+)?([\w$*\s{},]*?)\s*from\s*"([^"]+)"/g)) {
        const braced = /\{([^}]*)\}/.exec(clause!)?.[1]
        take(specifier!, /\*\s*as\s/.test(clause!) || braced === undefined && clause!.trim() === "*" ? ["*"] : (braced ?? "").split(",").map((each) => each.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!).filter((each) => each !== ""))
      }
      for (const [, specifier] of text.matchAll(/import\(\s*"([^"]+)"\s*\)/g)) take(specifier!, ["*"])
    }
  }
  return taken
}

const DOCS = readdirSync(join(ROOT, "docs"), { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".md")).map((file) => readFileSync(join(ROOT, "docs", file), "utf8")).join("\n")

/** Exported for a test alone, each `@internal`, because the public path cannot produce the behaviour or needs a harness its test would drown in: why, beside each. */
const TESTED_ALONE = new Map([
  ["src/app/studio/proxy/Remote.ts pinnedLookup", "the layer resolves names with the system's DNS, which a test cannot make rebind"],
  ["src/app/studio/core/media/Encoder.ts encodeKey", "the encoders in the key are the installed packages' versions, which a test cannot change"],
  ["src/stream/encoder/PerTitle.ts hullOf", "ladderOf reaches the hull only through real probe encodes scored by VMAF"],
  ["src/stream/encoder/PerTitle.ts rungsOf", "ladderOf reaches the rungs only through real probe encodes scored by VMAF"],
  ["src/stream/ads/Decision.ts unsuppressedOf", "vastBreaks applies suppression only to a live session joined on the wall clock, its creatives conformed by real encodes"],
  ["src/stream/ads/Decision.ts personalizedOf", "vastBreaks reaches the threshold only through creatives conformed by real encodes"],
  ["src/stream/ads/Decision.ts beaconsBySession", "evicting a session's beacons through vastBreaks takes decisionsKept more sessions of real conformed ads"],
  ["src/app/studio/platform/Http.ts studioFetchOf", "the studio's tests serve it over a core each wires itself, where studio builds one from the environment"]
])

const deadExportsOf = (taken: ReadonlyMap<string, ReadonlySet<string>>) =>
  folders.flatMap((unit) => {
    const readme = existsSync(join(unit.dir, "README.md")) ? readFileSync(join(unit.dir, "README.md"), "utf8") : ""
    return sourcesOf(unit).filter((file) => !TESTING.test(file) && !file.includes("fixtures/")).flatMap((file) => {
      const at = join(unit.dir, file)
      const names = taken.get(at) ?? new Set()
      if (names.has("*")) return []
      const text = readFileSync(at, "utf8")
      return [...text.matchAll(DECLARED)].filter(([declared, name]) => {
        const named = new RegExp(`\\b${name!.replaceAll("$", "\\$")}\\b`, "g")
        const statedByItsModule = (/\b(?:interface|type)\s/.test(declared) || /\bconst\s/.test(declared) && /^[A-Z][A-Z\d_]*$/.test(name!)) &&
          text.match(named)!.length > 1
        return !statedByItsModule && !names.has(name!) && !named.test(readme) && !named.test(DOCS)
      }).map(([, name]) => name!).map((name) => `${relative(ROOT, at)} ${name}`).filter((each) => !TESTED_ALONE.has(each))
    })
  })

/**
 * An export nothing imports is a name a reader must assume something outside depends on; a type the module's own
 * declarations use is part of what they state, which a host names, as is a SCREAMING_CASE limit its defaults or bounds use. A module's own tests do
 * not count, nor do the `.testing.ts` helpers tests share: they test what the export serves. A host's API is the exception, which its
 * folder's README or `docs/` names.
 */
it("exports only what another module imports, or what a folder's README or docs/ names for a host", () => {
  const taken = importedNames()
  expect(deadExportsOf(taken)).toEqual([])
  const unread = new Map(taken)
  unread.delete(join(ROOT, "src/app/studio/platform/Router.ts"))
  expect(deadExportsOf(unread)).toContain("src/app/studio/platform/Router.ts declaredResponseOf")
})

it("lists every folder in the README table, and gives each a README titled with its import path", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8")
  expect(folders.filter((folder) => !readme.includes(`[\`${folder.name}\`]`)).map((folder) => folder.name)).toEqual([])
  expect(folders.filter((folder) => !existsSync(join(folder.dir, "README.md")) ||
    !readFileSync(join(folder.dir, "README.md"), "utf8").startsWith(`# ${folder.name}\n`)).map((folder) => folder.name)).toEqual([])
})

/**
 * One `exports` entry per folder, plus the barrel a folder had for its main module, and the published map is
 * the same one over `dist`: a subpath that resolves in this repository and not from the tarball would pass
 * every test here and fail every consumer.
 */
it("exports every folder once, from source here and from dist once published", () => {
  const exportsMap = published.exports
  const keysOf = Object.keys(exportsMap).filter((key) => key !== "./package.json")
  expect(keysOf.filter((key) => !key.endsWith("/*") && !exportsMap[`${key}/*`])).toEqual([])
  expect(new Set(folders.map((folder) => folder.dir)).size).toBe(folders.length)
  expect(published.publishConfig.exports).toEqual(
    Object.fromEntries(Object.entries(exportsMap).map(([key, target]) => [key, target.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, ".js")]))
  )
  const tree = (within: string): ReadonlyArray<string> =>
    readdirSync(within, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() && !entry.name.startsWith(".") ? [join(within, entry.name), ...tree(join(within, entry.name))] : [])
  const unexported = tree(join(ROOT, "src")).filter((dir) => existsSync(join(dir, "README.md")) && !folders.some((folder) => folder.dir === dir))
  expect(unexported, "a folder with a README is exported").toEqual([])
})

/**
 * The package's build reaches Node's types, so it states the Node it was built for; and it claims
 * `sideEffects: []`, since no module mutates a global at import.
 */
it("declares sideEffects and the Node it was built for", () => {
  expect(published.sideEffects).toEqual([])
  expect(published.engines?.node).toBe(">=24")
})

/**
 * What runs in a browser too: these reach no Node global, so a bundler may drop them unread and a page may
 * import them. Held by type-checking them with no ambient types at all, which is what a browser offers.
 * scte35 and ts need nothing of the DOM either, so it is checked against the language alone.
 */
const BROWSER_SAFE = new Map<ReadonlyArray<string>, ReadonlyArray<string>>([
  [["ES2024"], ["protocol/base", "protocol/scte35", "protocol/ts"]],
  [["ES2024", "DOM"], ["protocol/cmcd", "protocol/http", "protocol/ladder", "protocol/schema", "runtime/store/Store.ts", "runtime/gen/Gen.ts", "runtime/gen/Testing.ts"]]
])

const browserErrorsOf = (lib: ReadonlyArray<string>, files: ReadonlyArray<string>) => {
  const project = join(ROOT, ".browser-safe")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({
    extends: join(ROOT, "tsconfig.base.json"),
    compilerOptions: { lib, types: [], noEmit: true, composite: false, declaration: false, rootDir: ROOT },
    include: [],
    files
  }))
  try {
    execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", join(project, "tsconfig.json")], { cwd: ROOT, encoding: "utf8" })
    return ""
  } catch (failure) {
    return failure instanceof Error && "stdout" in failure ? String(failure.stdout) : String(failure)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
}

const sourcesUnder = (at: string): ReadonlyArray<string> =>
  at.endsWith(".ts")
    ? [at]
    : readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
      if (entry.isDirectory()) return entry.name.startsWith(".") || entry.name === "fixtures" ? [] : sourcesUnder(join(at, entry.name))
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [join(at, entry.name)] : []
    })

it("base, scte35, ts, cmcd, http, ladder, schema, gen and the Store port compile with no Node types", { timeout: 60_000 }, () => {
  for (const [lib, paths] of BROWSER_SAFE) {
    const files = paths.flatMap((each) => sourcesUnder(join(ROOT, "src", each)))
    assert.isAbove(files.length, 1, "the files were found")
    assert.strictEqual(browserErrorsOf(lib, files), "", lib.join(", "))
  }
  const src = join(ROOT, "src")
  assert.include(browserErrorsOf(["ES2024"], [join(src, "protocol", "cmcd", "Cmcd.ts")]), "URLSearchParams", "and the check can fail")
  const probe = join(ROOT, ".browser-safe", "Probe.ts")
  mkdirSync(dirname(probe), { recursive: true })
  writeFileSync(probe, "export const bytes = Buffer.from(process.argv[0] ?? \"\")\n")
  assert.include(browserErrorsOf(["ES2024", "DOM"], [probe]), "Buffer", "for a Node global too")
})
