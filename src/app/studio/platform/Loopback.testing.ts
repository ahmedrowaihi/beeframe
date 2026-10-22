import { afterAll, beforeAll } from "vitest"
import type { Core } from "beeframe/studio/core/playback/Playback"
import type { Tracer } from "beeframe/studio/core/sessions/Trace"
import { BRAND } from "./Brand.ts"
import { studioFetchOf } from "./Http.ts"
import { IDLE_TIMEOUT_MS, listen } from "./Node.ts"
import { NO_TRACER } from "./Otlp.ts"
import { type Handled, routerOf } from "./Router.ts"
import { BODY_BYTES } from "./ServerConfig.ts"

export interface Loopback {
  readonly url: string
  readonly port: number
  /** `fetch` of a path on the loopback server. */
  readonly fetch: (path: string, init?: RequestInit) => Promise<Response>
  readonly close: () => Promise<void>
}

export interface LoopbackOptions {
  /** Routes answered before the studio's own. */
  readonly extra: ReadonlyArray<Handled>
  readonly tracer: Tracer
}

export const PLAIN: LoopbackOptions = { extra: [], tracer: NO_TRACER }

/**
 * The studio over `core`, with `extra` routes in front of it, on the Node adapter at 127.0.0.1. Listening on every
 * interface would let another process holding 127.0.0.1 on the same port take the test's requests.
 */
const loopbackOf = async (core: Core, { extra, tracer }: LoopbackOptions): Promise<Loopback> => {
  const { port, close } = await listen(routerOf(extra, studioFetchOf(core, BRAND, null, tracer)), { port: 0, host: "127.0.0.1", bodyBytes: BODY_BYTES, idleTimeoutMs: IDLE_TIMEOUT_MS })
  const url = `http://127.0.0.1:${port}`
  return { url, port, fetch: (path, init) => fetch(`${url}${path}`, { keepalive: false, ...init }), close }
}

export interface Served {
  readonly core: Core
  readonly loopback: Loopback
}

const started = <A>(value: A | undefined): A => {
  if (value === undefined) throw new Error("the server is read before beforeAll started it")
  return value
}

/** The studio over `make()`'s core on a loopback server for the tests of one `describe`, closed after them. */
export const served = (make: () => Core, options: LoopbackOptions): Served => {
  let core: Core | undefined
  let loopback: Loopback | undefined
  beforeAll(async () => {
    core = make()
    loopback = await loopbackOf(core, options)
  })
  afterAll(async () => {
    await loopback?.close()
    await core?.close()
  })
  return {
    get core() {
      return started(core)
    },
    get loopback() {
      return started(loopback)
    }
  }
}
