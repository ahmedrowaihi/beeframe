import { INGEST_DEFAULTS, receiverOf } from "beeframe/ingest/Ingest"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { type R2Bucket, r2Store } from "./R2Store.ts"

export interface Env {
  readonly LIVE: R2Bucket
}

type Handler = (request: Request) => Promise<Response>

const handlerOf = (bucket: R2Bucket): Handler => {
  const receiver = receiverOf({ ...INGEST_DEFAULTS, store: r2Store(bucket) })
  const origin = serve({
    ...SERVE_DEFAULTS,
    fetch,
    streamOf: ({ name }) => ({ source: { live: receiver.liveSourceOf(name), manifests: LIVE_MANIFESTS } })
  })
  return (request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/ingest/")) return origin.fetch(request)
    url.pathname = url.pathname.slice("/ingest".length)
    return receiver.fetch(new Request(url, request))
  }
}

const handlers = new WeakMap<R2Bucket, Handler>()

/** Pushes under `/ingest/<channel>/<track>/<file>`, every other path the channel served as HLS and DASH. */
export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const handler = handlers.get(env.LIVE) ?? handlerOf(env.LIVE)
    handlers.set(env.LIVE, handler)
    return handler(request)
  }
}
