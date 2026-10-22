import { spawn } from "node:child_process"

/** A one-second tick landing this late means the process was not running. */
const STALLED_MS = 10_000

/**
 * Holds macOS out of sleep while this process lives (`caffeinate -is`; a laptop closed on battery sleeps
 * anyway), and reports how long the process has not run, so a run the machine slept through says so rather
 * than reading as a player that stalled or a case that hung.
 */
export const awake = () => {
  if (process.platform === "darwin") spawn("caffeinate", ["-is", "-w", String(process.pid)], { stdio: "ignore" }).unref()
  let last = Date.now()
  let stalledMs = 0
  setInterval(() => {
    const now = Date.now()
    if (now - last > STALLED_MS) stalledMs += now - last
    last = now
  }, 1000).unref()
  return () => stalledMs
}

/** The line a run prints when it was not running for part of its time. */
export const stalledLine = (ms: number) =>
  `this process did not run for ${Math.round(ms / 1000)} s (the machine slept, or the event loop was held), so what was timed then is not the player's`
