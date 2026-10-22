import { type ChildProcess, spawn } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, assert, it } from "vitest"
import { until } from "beeframe/gen/Testing"

const root = join(import.meta.dirname, "../..")
const { scripts }: { readonly scripts: { readonly dev: string } } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))

const dataDir = mkdtempSync(join(tmpdir(), "beeframe-dev-"))
const emptyAssets = mkdtempSync(join(tmpdir(), "beeframe-no-assets-"))
const emptyCache = mkdtempSync(join(tmpdir(), "beeframe-no-cache-"))
afterAll(() => {
  for (const dir of [dataDir, emptyAssets, emptyCache]) rmSync(dir, { recursive: true, force: true })
})

/** The root `dev` script as written, so the script and the entry point it names are both what is tested. */
const dev = (env: Record<string, string>) => {
  const entry = /^node (\S+)$/.exec(scripts.dev)?.[1]
  assert.isDefined(entry, `the dev script runs one entry point with node: ${scripts.dev}`)
  const child = spawn(process.execPath, [entry], { cwd: root, env: { ...process.env, DATA_DIR: dataDir, PORT: "0", ...env } })
  let stderr = ""
  child.stderr.on("data", (chunk) => stderr += String(chunk))
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve))
  /** `PORT=0` binds whatever is free, and the listen log is where the child says which. */
  const port = new Promise<number | null>((resolve) => {
    let stdout = ""
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk)
      const listening = /Listening on http:\/\/\S+:(\d+)/.exec(stdout)
      if (listening !== null) resolve(Number(listening[1]))
    })
    child.on("exit", () => resolve(null))
  })
  return { child, exited, port, stderr: () => stderr }
}

const healthOf = async (listening: Promise<number | null>, child: ChildProcess) => {
  const port = await listening
  assert.isNotNull(port, "the child exited before it said where it listens")
  let status: number | null = null
  await until(async () => {
    status = await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.status, () => null)
    return status !== null || child.exitCode !== null
  }, { timeoutMs: 25_000, everyMs: 250 })
  return status
}

it("pnpm dev serves the studio from source: /health returns 204", { timeout: 40_000 }, async () => {
  const { child, exited, port } = dev({})
  try {
    assert.strictEqual(await healthOf(port, child), 204)
  } finally {
    child.kill("SIGTERM")
    await exited
  }
})

it("pnpm dev with no source videos generates the one a generated stream needs, then serves its first segment", { timeout: 180_000 }, async () => {
  const { child, exited, port } = dev({ ASSETS_DIR: emptyAssets, CACHE_DIR: emptyCache })
  try {
    assert.strictEqual(await healthOf(port, child), 204)
    const created = await fetch(`http://127.0.0.1:${await port}/v1/scenarios`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "no assets", stream: { kind: "generated", renditions: ["144p"] } })
    })
    assert.strictEqual(created.status, 201)
    const { run }: { readonly run: { readonly playback: { readonly hls: string } } } = JSON.parse(await created.text())
    const uriIn = async (url: string) => {
      const response = await fetch(url)
      assert.strictEqual(response.status, 200, url)
      const uri = (await response.text()).split("\n").find((line) => line.length > 0 && !line.startsWith("#"))
      assert.isDefined(uri, url)
      return new URL(uri, url).href
    }
    const segment = await fetch(await uriIn(await uriIn(run.playback.hls)))
    assert.strictEqual(segment.status, 200)
    assert.isAbove((await segment.arrayBuffer()).byteLength, 0)
    assert.deepStrictEqual(readdirSync(emptyAssets), ["long.mp4"])
  } finally {
    child.kill("SIGTERM")
    await exited
  }
})

it("pnpm dev with a bad setting exits 1 with one line naming it", { timeout: 40_000 }, async () => {
  const { exited, stderr } = dev({ PORT: "abc" })
  assert.strictEqual(await exited, 1)
  assert.deepStrictEqual(stderr().trim().split("\n"), ["PORT=abc: Expected an integer"])
})
