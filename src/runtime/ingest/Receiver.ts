import { isText } from "beeframe/base/Json"
import { parseCmcd } from "beeframe/cmcd"
import { MQCS_KEY } from "beeframe/cmcd/Cmsd"
import { cappedBytesOf } from "beeframe/http/Body"
import { NO_STORE } from "beeframe/http/Cache"
import type { Store } from "beeframe/store/Store"
import { attempt, type Gen, run, tryWait } from "beeframe/gen/Gen"
import { MalformedPush, ObjectTooLarge } from "./Errors.ts"
import { type Deps, depsOf, type Ingest, ingestOver, type IngestOptions, type PushFailure, type PushOutcome, putObject, putTrack, removeObject } from "./Ingest.ts"
import { namesTrack } from "./Path.ts"

/**
 * The DASH-IF Live Media Ingest statuses a publisher reads to decide whether to resend: `412` sends the
 * init again, and any other `4xx` is not retried as it was.
 */
export const PUSH_STATUS = {
  BadIngestPath: 403,
  IngestFailed: 502,
  MalformedPush: 400,
  ObjectNotFound: 404,
  ObjectTooLarge: 413,
  PartialSegmentRewritten: 400,
  SegmentBeforeInit: 412,
  UnsupportedMedia: 415
} as const satisfies { readonly [Tag in PushFailure["_tag"]]: number }

const refused = (failure: PushFailure) =>
  Response.json({ _tag: failure._tag, error: failure._tag === "IngestFailed" ? "the window could not be written" : failure.error }, {
    status: PUSH_STATUS[failure._tag],
    headers: { "cache-control": NO_STORE }
  })

const bare = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers: { "cache-control": NO_STORE, ...headers } })

/** The 0 to 100 score a push's `CMSD-Static` header states under `MQCS_KEY`, as a string or an integer; `null` for none or any other value. */
export const qualityOf = (headers: Headers): number | null => {
  const stated = headers.get("cmsd-static")
  const score = stated === null ? undefined : parseCmcd(stated)?.[MQCS_KEY]
  const value = isText(score) && score.trim() !== "" ? Number(score) : score
  const number = Number(value)
  return value === number && Number.isInteger(number) && number >= 0 && number <= 100 ? number : null
}

function* bodyOf(request: Request, limit: number): Gen<Uint8Array, MalformedPush | ObjectTooLarge> {
  const { bytes, whole } = yield* tryWait(() => cappedBytesOf(request.body, limit), () => new MalformedPush({ error: "The body did not arrive whole." }))
  if (!whole) return yield* new ObjectTooLarge({ error: `The body is past the ${limit} bytes an object may hold.` })
  return bytes
}

/**
 * Interface-1 over the fetch contract, at `/<channel>/<track>/<file>`: a host taking pushes under a
 * prefix strips it in its own router. `PUT` and `POST` alike take an object (ffmpeg posts), and a push
 * to `<channel>/Streams(<track>)` is a whole track down one open request, each object published as it
 * completes; `DELETE` lets one go. Neither relies on `Content-Length`,
 * which a chunked request legally lacks. `204` on success (HLS ingest's `201` for a name not held before) and `PUSH_STATUS` otherwise. Who may push is the host's:
 * its router checks a credential, and strips a token from the path, before handing the request on. Reading the body
 * stops with the request's signal; a push's write, once its channel's lock is taken, does not.
 */
const receive = async (deps: Deps, request: Request): Promise<Response> => {
  const path = new URL(request.url).pathname.slice(1)
  try {
    const handled = await run(handle(deps, request, path), request.signal)
    if (handled.ok) return handled.value
    console.warn(`ingest ${path}: ${handled.error._tag}`, handled.error)
    return refused(handled.error)
  } catch (cause) {
    console.error(`ingest /${path}: defect`, cause)
    return bare(500)
  }
}

function* pushed(deps: Deps, request: Request, path: string): Gen<PushOutcome, PushFailure> {
  if (request.method === "DELETE") {
    yield* removeObject(deps, path)
    return "accepted"
  }
  if (request.body !== null && namesTrack(path)) {
    yield* putTrack(deps, path, request.body)
    return "accepted"
  }
  return yield* putObject(deps, path, yield* bodyOf(request, deps.config.objectBytes), qualityOf(request.headers))
}

function* handle(deps: Deps, request: Request, path: string): Gen<Response, PushFailure> {
  if (path === "") return bare(404)
  if (request.method !== "PUT" && request.method !== "POST" && request.method !== "DELETE") return bare(405, { allow: "PUT, POST, DELETE" })
  const result = yield* attempt(pushed(deps, request, path))
  if (result.ok) return bare(result.value === "created" ? 201 : 204)
  return yield* result.error
}

/** The ingest with Interface-1 over the fetch contract in front of it. */
export interface Receiver extends Ingest {
  /** Takes pushes to `/<channel>/<track>/<file>`. */
  readonly fetch: (request: Request) => Promise<Response>
}

/**
 * The receiver over the fetch contract: `fetch` takes pushes to `/<channel>/<track>/<file>`, `liveSourceOf` reads a
 * channel back as `beeframe/packager` serves it, and the rest is the same receiver called without HTTP. `store` holds
 * the windows and the pushed bytes: `memoryStore()` for one process, `bucketStore(options)` for several. The rest is
 * `IngestOptions` (`{ ...INGEST_DEFAULTS, store }` takes today's values). Build it once; it holds nothing that needs closing.
 */
export const receiverOf = (options: IngestOptions & { readonly store: Store }): Receiver => {
  const deps = depsOf(options)
  return { ...ingestOver(deps), fetch: (request) => receive(deps, request) }
}
