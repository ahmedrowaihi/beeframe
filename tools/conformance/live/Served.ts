import { ran, type TestClock, testClock } from "beeframe/gen/Testing"
import { getInitSegmentTimescales, parseISODuration, rebaseSegmentDecodeTime } from "mediabunny"
import { ingestFixture, VIDEO_INIT, VIDEO_TIMESCALE } from "../publisher.ts"
import { type IngestOptions, type PushOutcome, receiverOf } from "beeframe/ingest/Ingest"
import { type Origin, serve, SERVE_DEFAULTS, type ServeOptions } from "beeframe/packager/Serve"
import type { RequestHeaders } from "beeframe/packager/serve/Request"
import type { Stream } from "beeframe/packager/Stream"
import { memoryStore, type Store } from "beeframe/store/Store"
import { type LiveChannel, WHOLE_WINDOW } from "beeframe/ingest/Live"

/** The ingest receiver on a virtual clock at 0. */
export interface Receiver {
  readonly ingest: ReturnType<typeof receiverOf>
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

/** The channel as its log stands now, every segment the window retains listed. */
export const listedOf = async ({ ingest }: Receiver, channel: string): Promise<LiveChannel> =>
  (await ingest.liveSourceOf(channel).latestWindow()).listed(WHOLE_WINDOW)!

/** The store key of every listed segment of `rendition`, oldest first. */
export const keysOf = (live: LiveChannel, rendition: string): ReadonlyArray<string> =>
  live.index.renditions.find(({ id }) => id === rendition)!.segments.map(({ n }) => live.keyOf(rendition, n)!)

/** The timescale an init's first track states. */
export const timescaleIn = (init: Uint8Array): number => [...getInitSegmentTimescales(init).values()][0]!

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

/** The recorded video and audio: an init, one two-second segment decoded from zero, and the ticks a second it is timed in. */
export const RECORDED_MEDIA = {
  v0: { init: VIDEO_INIT, segment: ingestFixture("v0-1.cmfv"), extension: "cmfv", timescale: VIDEO_TIMESCALE },
  a0: { init: ingestFixture("a0-init.cmfa"), segment: ingestFixture("a0-1.cmfa"), extension: "cmfa", timescale: 22_050 }
}

export const RECORDED_TRACKS = ["v0", "a0"] as const

/** Each recorded track's init, pushed to `<prefix>/<track>/init.<extension>`. */
export const pushedInits = async (receiver: Receiver, prefix: string) => {
  for (const track of RECORDED_TRACKS) await receiver.put(`${prefix}/${track}/init.${RECORDED_MEDIA[track].extension}`, RECORDED_MEDIA[track].init, null)
}

/** `track`'s recorded segment moved to `seconds` into its timeline, pushed to `<prefix>/<track>/<name>.<extension>`. */
export const pushedSegment = (receiver: Receiver, prefix: string, track: (typeof RECORDED_TRACKS)[number], name: string, seconds: number) => {
  const { extension, segment, timescale } = RECORDED_MEDIA[track]
  return receiver.put(`${prefix}/${track}/${name}.${extension}`, rebaseSegmentDecodeTime(segment, Math.round(seconds * timescale)), null)
}

/** `pushedSegment` on every recorded track. */
export const pushedSegments = async (receiver: Receiver, prefix: string, name: string, seconds: number) => {
  for (const track of RECORDED_TRACKS) await pushedSegment(receiver, prefix, track, name, seconds)
}

/** Each Period of `mpd`: its `@id` (`""` when it states none), its `@start` in seconds, and its body. */
export const periodsIn = (mpd: string) =>
  [...mpd.matchAll(/<Period\b([^>]*)>([\s\S]*?)<\/Period>/g)].map(([, attributes, body]) => ({
    id: /\bid="([^"]*)"/.exec(attributes!)?.[1] ?? "",
    start: parseISODuration(/\bstart="([^"]*)"/.exec(attributes!)?.[1] ?? null) ?? 0,
    body: body!
  }))

/** The receiver's clock moved `ms` on, every sleep it woke run. */
export const adjust = (receiver: Receiver, ms: number) => ran(receiver.clock.adjust(ms))
