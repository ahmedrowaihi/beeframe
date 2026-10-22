import { setTimeout as sleep } from "node:timers/promises"
import { studio, type StudioOptions } from "beeframe/studio/platform/Http"
import { IDLE_TIMEOUT_MS, listen } from "beeframe/studio/platform/Node"
import type { Fetch } from "./mounted.ts"

/** Closing waits for idle keep-alive sockets; the process is exiting anyway. */
const SHUTDOWN_GRACE_MS = 1_000

/** Larger than any push or page a verifier sends. */
const BODY_BYTES = 1024 * 1024 * 1024

/** `fetch` on the studio's Node adapter at a loopback port of its own until `stop`, at the URL `base` resolves to once it listens. */
export const launched = (fetch: Fetch) => {
  const listening = listen(fetch, { port: 0, host: "127.0.0.1", bodyBytes: BODY_BYTES, idleTimeoutMs: IDLE_TIMEOUT_MS })
  return {
    base: listening.then(({ port }) => `http://127.0.0.1:${port}`),
    stop: () => Promise.race([listening.then(({ close }) => close()), sleep(SHUTDOWN_GRACE_MS)])
  }
}

/** `launched` for the studio: built, then listening on a free port, whatever `PORT` its `env` names. */
export const launchedStudio = (options: StudioOptions) => {
  const started = studio({ ...options, env: { ...options.env, PORT: "0" } })
  return {
    base: started.then((running) => running.listen()).then(({ port }) => `http://127.0.0.1:${port}`),
    stop: () => Promise.race([started.then((running) => running.close()), sleep(SHUTDOWN_GRACE_MS)])
  }
}
