import { concat } from "beeframe/base/Bytes"
import { key, kid } from "beeframe/packager/fixtures/Ts"
import { assert, describe, it } from "vitest"
import { IMMUTABLE } from "beeframe/http/Cache"
import { rebaseSegmentDecodeTime } from "mediabunny"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { ingestFixture, VIDEO_TIMESCALE } from "../publisher.ts"
import { advance, settle } from "beeframe/gen/Testing"
import { fetched, isGrowing, type LiveOrigin, liveOriginOf, served } from "./Served.ts"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"

/** Every ingest fixture here is two seconds, so a window of N segments is 2N seconds. */
const SEGMENT_SECONDS = 2

/** Found through the dependency rather than by counting directories, so moving either package cannot break it. */

const INIT = ingestFixture("v0-init.cmfv")

/** Four-second segments a publisher writes in two two-second chunks: `A B` then `C D`. */
const A = ingestFixture("v0-1.cmfv")
const B = ingestFixture("v0-2.cmfv")
const C = rebaseSegmentDecodeTime(A, 4 * VIDEO_TIMESCALE)
const D = rebaseSegmentDecodeTime(B, 4 * VIDEO_TIMESCALE)
const LATER = rebaseSegmentDecodeTime(A, 8 * VIDEO_TIMESCALE)

const protection = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey", "widevine"] })

const protect = (tracks: ReadonlyArray<number>) => ({ ...protection, keys: tracks.map((trackId) => ({ trackId, kid, key })) })

const serve = (protectLive: boolean) =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, windowSeconds: 10 * SEGMENT_SECONDS },
    streamOf: (name, { ingest }) => {
      const source = { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } }
      return protectLive ? { source, protection: protect } : { source }
    }
  })

/** One complete segment written in two chunks, and the next segment's first chunk: the edge. */
const pushing = async ({ receiver }: LiveOrigin) => {
  await receiver.put("ch1/v0/init.cmfv", INIT, null)
  await receiver.put("ch1/v0/0.cmfv", concat(A, B), null)
  await receiver.put("ch1/v0/1.cmfv", C, null)
}

/** The response to a whole request for the segment being written: a growing body, with nothing stated about its length. */
const growingBody = async ({ origin }: LiveOrigin, n: number) => {
  const response = await fetched(origin, "ch1", `v0/${n}.m4s`)
  assert.strictEqual(response.status, 200)
  assert(isGrowing(response), "the segment being written responds with a body that grows, its length unstated")
  assert.strictEqual(response.headers.get("cache-control"), IMMUTABLE, "it ends as the finished segment, so a cache may hold it")
  assert.isNull(response.headers.get("etag"), "a body still being written has no validator to give")
  return response.body!
}

const collecting = async (body: ReadableStream<Uint8Array>, into: Array<Uint8Array>) => {
  for await (const piece of body) into.push(piece)
}

/** What reading `body` to its end failed with. */
const failureOf = async (body: ReadableStream<Uint8Array>) => {
  try {
    await collecting(body, [])
  } catch (cause) {
    return cause
  }
  return undefined
}

const isSegmentIncomplete = (cause: unknown) => cause instanceof Error && "_tag" in cause && cause._tag === "SegmentIncomplete"

describe("the segment being written, requested whole", () => {
  it("is delivered in pieces as its chunks land, and the pieces are exactly the finished segment", async () => {
    await using live = serve(false)
    await pushing(live)
    const body = await growingBody(live, 1)
    const pieces: Array<Uint8Array> = []
    const collected = collecting(body, pieces)
    await settle()
    assert.strictEqual(pieces.length, 1, "the chunk that already landed is delivered at once")
    assert.deepStrictEqual(pieces[0], C)

    await live.receiver.put("ch1/v0/1.cmfv", concat(C, D), null)
    await advance(live.receiver.clock, 300, 100)
    assert.strictEqual(pieces.length, 2, "the next chunk is delivered as it is stored, not once the segment is whole")
    assert.deepStrictEqual(pieces[1], D)

    await live.receiver.put("ch1/v0/2.cmfv", LATER, null)
    await advance(live.receiver.clock, 300, 100)
    await collected
    assert.deepStrictEqual(concat(...pieces), concat(C, D))
    assert.deepStrictEqual(concat(...pieces), (await served(live.origin, "ch1", "v0/1.m4s")).body, "what was streamed is what a whole request gets")
  })

  it("is encrypted as it is emitted, and concatenates into the whole encrypted segment byte for byte", async () => {
    await using live = serve(true)
    await pushing(live)
    const body = await growingBody(live, 1)
    const pieces: Array<Uint8Array> = []
    const collected = collecting(body, pieces)
    await settle()

    await live.receiver.put("ch1/v0/1.cmfv", concat(C, D), null)
    await advance(live.receiver.clock, 300, 100)
    await live.receiver.put("ch1/v0/2.cmfv", LATER, null)
    await advance(live.receiver.clock, 300, 100)
    await collected

    const whole = await served(live.origin, "ch1", "v0/1.m4s")
    assert.isAbove(pieces.length, 1, "it arrived in pieces, not in one")
    assert.deepStrictEqual(concat(...pieces), whole.body, "the pieces are prefixes of the encrypted segment")
    assert.notDeepEqual(whole.body, concat(C, D), "the bytes served are not the bytes pushed")
  })

  it("lets go of everything when its consumer goes away, and delivers it nothing more", async () => {
    await using live = serve(false)
    await pushing(live)
    const reader = (await growingBody(live, 1)).getReader()
    const pieces: Array<Uint8Array> = []
    let released = false
    const collected = (async () => {
      for (let read = await reader.read(); read.done !== true; read = await reader.read()) pieces.push(read.value)
      released = true
    })()
    await settle()
    assert.strictEqual(pieces.length, 1)
    assert.isFalse(released, "it is still following the segment")

    await reader.cancel()
    await collected
    assert.isTrue(released, "the disconnected stream released what it held")

    await live.receiver.put("ch1/v0/1.cmfv", concat(C, D), null)
    await advance(live.receiver.clock, 300, 100)
    assert.strictEqual(pieces.length, 1, "nothing is delivered to a consumer that has gone")
  })

  it("fails at three target durations rather than following a segment that never completes", async () => {
    await using live = serve(false)
    await pushing(live)
    const body = await growingBody(live, 1)
    let done = false
    const ended = failureOf(body).finally(() => {
      done = true
    })
    await settle()
    await advance(live.receiver.clock, 11_000, 100)
    assert.isFalse(done, "three target durations of four seconds have not passed")

    await advance(live.receiver.clock, 2_000, 100)
    assert.isTrue(isSegmentIncomplete(await ended))
  })

  it("fails rather than ending cleanly when the segment it is following goes away", async () => {
    await using live = serve(false)
    await pushing(live)
    const ended = failureOf(await growingBody(live, 1))
    await settle()

    await live.receiver.remove("ch1/v0/1.cmfv")
    await advance(live.receiver.clock, 300, 100)
    const failure = await ended
    assert.isDefined(failure, "status 200 was already sent, so a prefix must never be presented as the whole segment")
    assert.isTrue(isSegmentIncomplete(failure))
  })

  it("leaves a segment that is already whole exactly as it was: bytes, validator and range", async () => {
    await using live = serve(false)
    await pushing(live)

    const whole = await served(live.origin, "ch1", "v0/0.m4s")
    assert.strictEqual(whole.headers["content-length"], String(whole.body.length), "a complete segment is served whole, its length stated")
    assert.deepStrictEqual(whole.body, concat(A, B))
    assert.include(whole.headers["cache-control"]!, "immutable")
    assert.strictEqual(whole.headers["accept-ranges"], "bytes")
    assert.isDefined(whole.headers.etag)

    const part = await served(live.origin, "ch1", "v0/0.m4s")
    assert.deepStrictEqual(part.body, whole.body)
    const ranged = await served(live.origin, "ch1", "v0/0.m4s", { range: "bytes=0-99" })
    assert.strictEqual(ranged.status, 206)
    assert.strictEqual(ranged.headers["content-length"], String(ranged.body.length))
    assert.deepStrictEqual(ranged.body, whole.body.subarray(0, 100))
  })
})
