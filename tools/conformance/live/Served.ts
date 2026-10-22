import { ran, type TestClock, testClock } from "beeframe/gen/Testing"
import type { Ingest, IngestOptions, PushOutcome } from "beeframe/ingest/Ingest"
import { receiverOf } from "beeframe/ingest/Receiver"
import { type Origin, serve, SERVE_DEFAULTS, type ServeOptions } from "beeframe/packager/Serve"
import type { RequestHeaders } from "beeframe/packager/serve/Request"
import type { Stream } from "beeframe/packager/Stream"
import { memoryStore, type Store } from "beeframe/store/Store"

/** The ingest receiver on a virtual clock at 0. */
export interface Receiver {
  readonly ingest: Ingest
  readonly clock: TestClock
  put(path: string, bytes: Uint8Array, quality: number | null): Promise<PushOutcome>
  remove(path: string): Promise<void>
  receive(request: Request): Promise<Response>
}

export const testReceiverOf = (options: Omit<IngestOptions, "clock"> & { readonly store: Store }): Receiver => {
  const clock = testClock(0)
  const ingest = receiverOf({ ...options, clock })
  return { ingest, clock, put: ingest.put, remove: ingest.remove, receive: ingest.fetch }
}

export interface LiveOrigin extends AsyncDisposable {
  readonly receiver: Receiver
  readonly origin: Origin
}

/** An origin over a receiver on one clock: each channel served as `streamOf` states it. */
export const liveOriginOf = ({ ingest, serve: options = { ...SERVE_DEFAULTS, fetch }, store = memoryStore(), streamOf }: {
  readonly ingest: Omit<IngestOptions, "clock">
  readonly streamOf: (name: string, receiver: Receiver) => Stream
  readonly serve?: Omit<ServeOptions, "streamOf" | "clock">
  readonly store?: Store
}): LiveOrigin => {
  const receiver = testReceiverOf({ ...ingest, store })
  const origin = serve({ ...options, clock: receiver.clock, streamOf: ({ name }) => streamOf(name, receiver) })
  return { receiver, origin, [Symbol.asyncDispose]: origin.close }
}

/** A response read whole, since a web `Response`'s body is read once and these tests read one several times. */
export interface Served {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
}

const headersOf = ({ ifNoneMatch, ifRange, range }: RequestHeaders) => {
  const headers = new Headers()
  for (const [name, value] of Object.entries({ "if-none-match": ifNoneMatch, "if-range": ifRange, range })) {
    if (value !== undefined) headers.set(name, value)
  }
  return headers
}

export const fetched = (origin: Origin, name: string, path: string, headers: RequestHeaders = {}) =>
  origin.fetch(new Request(`http://origin.test/${name}/${path}`, { headers: headersOf(headers) }))

export const served = async (origin: Origin, name: string, path: string, headers: RequestHeaders = {}): Promise<Served> => {
  const response = await fetched(origin, name, path, headers)
  return { status: response.status, headers: Object.fromEntries(response.headers), body: new Uint8Array(await response.arrayBuffer()) }
}

export const textOf = async ({ origin }: LiveOrigin, name: string, path: string) => new TextDecoder().decode((await served(origin, name, path)).body)

/** A body still being written: a stream, with no length stated beside it. */
export const isGrowing = (response: Response) => response.body !== null && !response.headers.has("content-length")

/** The receiver's clock moved `ms` on, every sleep it woke run. */
export const adjust = (receiver: Receiver, ms: number) => ran(receiver.clock.adjust(ms))
