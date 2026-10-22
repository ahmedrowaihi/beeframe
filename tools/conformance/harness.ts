import { AsyncLocalStorage } from "node:async_hooks"
import { readFile } from "node:fs/promises"
import { format, inspect } from "node:util"
import type { BrowserContext, Page } from "playwright"

const scriptAt = (file: string) => async () => new Response(await readFile(file), { headers: { "content-type": "text/javascript; charset=utf-8" } })

export const SHAKA_BUNDLE = new URL(import.meta.resolve("shaka-player/dist/shaka-player.compiled.js")).pathname

/** shaka's compiled bundle, the response a page under test loads from `/shaka.js`. */
export const shakaJs = scriptAt(SHAKA_BUNDLE)

/** hls.js's bundle, the file a page under test loads from `/hls.js`. */
export const HLS_BUNDLE = new URL(import.meta.resolve("hls.js/dist/hls.js")).pathname

/** `HLS_BUNDLE` as a response. */
export const hlsJs = scriptAt(HLS_BUNDLE)

/** A playlist's URI lines. */
export const segmentsIn = (playlist: string) => playlist.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"))

/** Each `EXT-X-PART` with a BYTERANGE a low-latency playlist lists. */
export const partsIn = (playlist: string) =>
  [...playlist.matchAll(/#EXT-X-PART:DURATION=([\d.]+),URI="([^"]+)",BYTERANGE="(\d+)@(\d+)"/g)].map(([, duration, uri, size, offset]) => ({
    duration: Number(duration),
    uri: uri!,
    size: Number(size),
    offset: Number(offset)
  }))

const results: Array<boolean> = []

/** Runs one claim, prints PASS or FAIL with its evidence, and counts it towards `summary`; a throw is a FAIL. */
export const check = async (name: string, run: () => Promise<readonly [boolean, string]>) => {
  const [ok, detail] = await run().catch((error: Error) => [false, String(error)] as const)
  results.push(ok)
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `\n      ${detail}`}`)
  return ok
}

/** Prints the tool's last line over every `check` so far, and whether all of them passed. */
export const summary = (tool: string) => {
  const failed = results.filter((ok) => !ok).length
  const took = `${(performance.now() / 1000).toFixed(0)} s`
  console.log(failed === 0 ? `\n${tool} passed: ${results.length} checks in ${took}` : `\n${tool} FAILED: ${failed} of ${results.length} in ${took}`)
  return failed === 0
}

/** One unit of a pool: what it prints is held while it runs and printed together, with its wall time, when it ends. */
export interface Task {
  readonly name: string
  readonly run: () => Promise<boolean | void>
}

const grouped = new AsyncLocalStorage<Array<string>>()
const print = console.log
console.log = (...parts: Array<unknown>) => {
  const lines = grouped.getStore()
  if (lines === undefined) print(...parts)
  else lines.push(format(...parts))
}

const timed = (task: Task) => {
  const lines: Array<string> = []
  return grouped.run(lines, async () => {
    const started = performance.now()
    await task.run().catch((error: Error) => {
      results.push(false)
      console.log(`FAIL  ${task.name}: ${error.stack}${error.cause === undefined ? "" : `\n      caused by ${inspect(error.cause)}`}`)
    })
    print([...lines, `      ${((performance.now() - started) / 1000).toFixed(1)} s`].join("\n"))
  })
}

/** Runs `tasks` `at` a time, in order, every one to its end; what passed is what their `check`s counted. */
export const pooled = async (tasks: ReadonlyArray<Task>, at: number) => {
  const queue = [...tasks]
  await Promise.all(Array.from({ length: at }, async () => {
    for (let task = queue.shift(); task !== undefined; task = queue.shift()) await timed(task)
  }))
}

/** A player page that has presented frames and moved past half a second. */
export const PLAYED = "(() => { const v = document.querySelector('video'); return v && v.currentTime > 0.5 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()"

interface Watching {
  /** Evaluated in the page until true, or until the page sets `window.playback.error`; `PLAYED` unless stated. */
  readonly until?: string | undefined
  /** 30 s unless stated. */
  readonly ms?: number
  /** Before the page loads: listeners, init scripts, routes. */
  readonly opened?: (tab: Page) => void | Promise<void>
}

/** Opens `url` in a new tab, waits for `until`, hands `use` the tab and whether it got there, and closes the tab. */
export const watched = async <A>(
  browser: Pick<BrowserContext, "newPage">,
  url: string,
  use: (tab: Page, reached: boolean) => Promise<A>,
  { ms = 30_000, opened, until = PLAYED }: Watching = {}
) => {
  const tab = await browser.newPage()
  try {
    await opened?.(tab)
    await tab.goto(url)
    const reached = await tab.waitForFunction(`window.playback?.error || ${until}`, undefined, { timeout: ms, polling: 200 }).then(() => true, () => false)
    return await use(tab, reached)
  } finally {
    await tab.close()
  }
}
