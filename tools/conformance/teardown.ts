import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { type Browser, chromium, type LaunchOptions } from "playwright"

// A tool's browsers and temp folders outlive it unless it tears them down: Chrome deletes its profile only on a
// clean `browser.close()`, and Playwright's own signal handlers kill the browser yet leave the tool running. So a
// tool ends through `exit`, and SIGINT, SIGTERM, SIGHUP and an uncaught error all end through it too.

const teardowns: Array<() => void | Promise<void>> = []

/** Longest one teardown may take, so a browser that never answers cannot hold the exit. */
const TEARDOWN_MS = 10_000

const tornDown = async (code: number): Promise<never> => {
  for (const teardown of teardowns.splice(0).reverse()) {
    await Promise.race([Promise.resolve().then(teardown).catch((error: Error) => console.error(error)), sleep(TEARDOWN_MS)])
  }
  process.exit(code)
}

let exiting: Promise<never> | undefined

/**
 * Runs every registered teardown, newest first, then exits with `code`. Only the first call's code counts: what
 * fails while the browser closes under a running case must not cut the teardown short.
 */
export const exit = (code: number): Promise<never> => {
  if (exiting === undefined) exiting = tornDown(code)
  return exiting
}

/** Fails `tool` after `minutes`, so a server, page or hook that never responds cannot hold the run and its browser open; `why` adds to the line. */
export const watchdog = (tool: string, minutes: number, why: () => string) => {
  setTimeout(() => {
    console.log(`\n${tool} FAILED: did not finish within ${minutes} minutes${why()}`)
    void exit(1)
  }, minutes * 60_000).unref()
}

/** Runs `teardown` when the tool ends through `exit`, a signal or an uncaught error. */
export const onExit = (teardown: () => void | Promise<void>) => {
  teardowns.push(teardown)
}

/** A fresh folder in the system temp folder, removed when the tool ends. */
export const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onExit(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Chromium, closed when the tool ends unless its caller closed it first; the signals are this module's, so Playwright does not kill it uncleanly. */
const browserOf = async (options: LaunchOptions): Promise<Browser> => {
  const browser = await chromium.launch({ ...options, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  onExit(() => browser.isConnected() ? browser.close() : undefined)
  return browser
}

/** `HEADED=1`: every tool's browser is headed, so a person can watch it. */
export const HEADED = process.env.HEADED === "1"

/** Chrome that plays without a gesture, headed under `HEADED`; `extra` overrides any of it. */
export const playerBrowser = (extra: LaunchOptions = {}) =>
  browserOf({ channel: "chrome", headless: !HEADED, args: ["--autoplay-policy=no-user-gesture-required"], ...extra })

process.once("SIGINT", () => void exit(130))
process.once("SIGTERM", () => void exit(143))
process.once("SIGHUP", () => void exit(129))
process.on("uncaughtException", (error) => {
  console.error(error)
  void exit(1)
})
