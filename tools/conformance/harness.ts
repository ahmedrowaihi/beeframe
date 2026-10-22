import { AsyncLocalStorage } from "node:async_hooks"
import { readFile } from "node:fs/promises"
import { format, inspect } from "node:util"
import type { BrowserContext, Page } from "playwright"

/** The script at `file`, as the response a page under test loads it from. */
export const scriptAt = (file: string) => async () => new Response(await readFile(file), { headers: { "content-type": "text/javascript; charset=utf-8" } })

/** shaka's production bundle: these pages prove decoding, not CMCD reporting, which only the studio's debug bundle sends. */
export const SHAKA_BUNDLE = new URL(import.meta.resolve("shaka-player/dist/shaka-player.compiled.js")).pathname

export const shakaJs = scriptAt(SHAKA_BUNDLE)

/** hls.js's bundle, the file a page under test loads from `/hls.js`. */
export const HLS_BUNDLE = new URL(import.meta.resolve("hls.js/dist/hls.js")).pathname

/**
 * A bare shaka attached to a video element, loading the `manifest` query, with `clearKeys` under `keys=1`;
 * `window.playback` reports its error, whether it loaded, and every stall after playback began.
 */
export const shakaPage = (title: string, clearKeys: Readonly<Record<string, string>>) => `<!doctype html>
<meta charset="utf-8">
<title>${title}</title>
<video controls muted autoplay playsinline style="width:640px;background:#000"></video>
<script src="/shaka.js"></script>
<script>
(async () => {
  const params = new URLSearchParams(location.search)
  const manifest = params.get("manifest")
  const withKeys = params.get("keys") === "1"
  window.playback = { error: null, ready: false, rebuffers: 0 }
  const video = document.querySelector("video")
  video.addEventListener("waiting", () => { if (video.currentTime > 0) window.playback.rebuffers += 1 })
  try {
    shaka.polyfill.installAll()
    const player = new shaka.Player()
    window.player = player
    await player.attach(video)
    if (withKeys) player.configure({ drm: { clearKeys: ${JSON.stringify(clearKeys)} } })
    player.addEventListener("error", (event) => { window.playback.error = String(event.detail.code) })
    await player.load(manifest)
    window.playback.ready = true
    await video.play().catch(() => undefined)
  } catch (error) {
    window.playback.error = String(error && error.code ? error.code : error)
  }
})()
</script>`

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
