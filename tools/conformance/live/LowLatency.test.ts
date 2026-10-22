import { key, kid } from "beeframe/packager/fixtures/Ts"
import { concat, hexOf } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { memoryStore } from "beeframe/store/Store"
import { iterateIsobmffBoxes, rebaseSegmentDecodeTime } from "mediabunny"
import { type Scheme, staticProtection } from "beeframe/packager/drm/Domain"
import { encryptSegment } from "beeframe/packager/drm/Encrypt"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import type { LiveSource, LiveWindow } from "beeframe/packager/LiveSource"
import { type Origin, serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { partsIn } from "../harness.ts"
import { ingestFixture, VIDEO_TIMESCALE } from "../publisher.ts"
import { advance, pending } from "beeframe/gen/Testing"
import { fetched, isGrowing, type Receiver, testReceiverOf, served } from "./Served.ts"
import { LIVE_MANIFESTS, type Stream as LiveStream } from "beeframe/packager/Stream"

/** The low-latency fixtures are four-second segments, so a window of N segments is 4N seconds. */
const SEGMENT_SECONDS = 4

/** Found through the dependency rather than by counting directories, so moving either package cannot break it. */

const INIT = ingestFixture("v0-init.cmfv")

/** Four-second segments a publisher writes in two two-second chunks: `A B` then `C D`. */
const A = ingestFixture("v0-1.cmfv")
const B = ingestFixture("v0-2.cmfv")
/** `rebaseSegmentDecodeTime` shifts a fragment by a delta, so B's own two seconds are already in D. */
const C = rebaseSegmentDecodeTime(A, 4 * VIDEO_TIMESCALE)
const D = rebaseSegmentDecodeTime(B, 4 * VIDEO_TIMESCALE)
const LATER = rebaseSegmentDecodeTime(A, 8 * VIDEO_TIMESCALE)
const LATEST = rebaseSegmentDecodeTime(A, 12 * VIDEO_TIMESCALE)

/** A 2 s segment a packager wrote in 0.5 s parts: chunk 0 opens on a key frame, chunk 1 mid-GOP. */
const PARTS_TICKS = 57_600
const PARTS_INIT = ingestFixture("v0-parts-init.cmfv")
const PARTS = ingestFixture("v0-parts.cmfv")
const PARTS_NEXT = rebaseSegmentDecodeTime(PARTS, 2 * PARTS_TICKS)

const protectionOf = (scheme: Scheme) => staticProtection({ scheme, kid, key, systems: ["clearkey", "widevine"] })
const protection = protectionOf("cbcs")

const MANIFESTS = { ...LIVE_MANIFESTS, programDateTimeInterval: null }

interface Reads {
  windows: number
}

const counted = (source: LiveSource, reads: Reads): LiveSource => {
  const count = (window: LiveWindow) => {
    reads.windows += 1
    return window
  }
  return { ...source, window: () => source.window().then(count), latestWindow: () => source.latestWindow().then(count) }
}

interface OriginUnderTest {
  readonly scheme: Scheme | null
  readonly windowSegments: number
  readonly counting: boolean
}

const streamOf = (source: LiveSource, scheme: Scheme | null): LiveStream => {
  const clear: LiveStream = { source: { live: source, manifests: MANIFESTS } }
  if (scheme === null) return clear
  return { ...clear, protection: (tracks) => ({ ...protectionOf(scheme), keys: tracks.map((trackId) => ({ trackId, kid, key })) }) }
}

interface Live extends AsyncDisposable {
  readonly receiver: Receiver
  readonly origin: Origin
  /** Every read of a live source's window, this origin's own, since the tests run concurrently. */
  readonly reads: Reads
}

const originUnder = ({ counting, scheme, windowSegments }: OriginUnderTest): Live => {
  const reads = { windows: 0 }
  const receiver = testReceiverOf({ ...INGEST_DEFAULTS, windowSeconds: windowSegments * SEGMENT_SECONDS, store: memoryStore() })
  const origin = serve({ ...SERVE_DEFAULTS, fetch, clock: receiver.clock, streamOf: ({ name }) => {
    const source = receiver.ingest.liveSourceOf(name)
    return streamOf(counting ? counted(source, reads) : source, scheme)
  } })
  return { receiver, origin, reads, [Symbol.asyncDispose]: origin.close }
}

const PLAIN: OriginUnderTest = { scheme: null, windowSegments: 10, counting: false }

const clear = () => originUnder(PLAIN)
const SCHEMES = ["cbcs", "cenc"] as const
const protectedUnder = (scheme: Scheme) => originUnder({ ...PLAIN, scheme })
/** Two segments of window, so a third push slides the front past what a held reload requested. */
const narrow = () => originUnder({ ...PLAIN, windowSegments: 2 })

/** A protected origin whose every read of the live source's window is counted. */
const holding = () => originUnder({ scheme: "cbcs", windowSegments: 10, counting: true })

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const push = (live: Live, path: string, bytes: Uint8Array) => live.receiver.put(path, bytes, null)

/** One complete segment written in two chunks, and the next segment's first chunk: the edge. */
const pushing = async (live: Live) => {
  await push(live, "ch1/v0/init.cmfv", INIT)
  await push(live, "ch1/v0/0.cmfv", concat(A, B))
  await push(live, "ch1/v0/1.cmfv", C)
}

/** Four seconds in two chunks, starting at `k * 4` seconds: the publisher's segment `k`, so `segment(1)` is `C D`. */
const segment = (k: number) => concat(rebaseSegmentDecodeTime(A, k * 4 * VIDEO_TIMESCALE), rebaseSegmentDecodeTime(B, k * 4 * VIDEO_TIMESCALE))

const pushSegments = async (live: Live, count: number) => {
  await push(live, "ch1/v0/init.cmfv", INIT)
  for (let k = 0; k < count; k++) await push(live, `ch1/v0/${k}.cmfv`, segment(k))
}

const playlistOf = (live: Live, query = "") => served(live.origin, "ch1", `v0/index.m3u8${query}`)


const partsOf = (playlist: string, n: number) => partsIn(playlist).filter((part) => part.uri === `${n}.m4s`)

const rangesOf = (playlist: string, n: number) => partsOf(playlist, n).map((part) => `${part.duration} ${part.size}@${part.offset}`)

/** Whether each `EXT-X-PART` the playlist lists under segment `n` claims `INDEPENDENT=YES`, in order. */
const independenceIn = (playlist: string, n: number) =>
  playlist.split("\n")
    .filter((line) => line.startsWith("#EXT-X-PART:") && line.includes(`URI="${n}.m4s"`))
    .map((line) => line.includes("INDEPENDENT=YES"))

const hintIn = (playlist: string) => {
  const found = /#EXT-X-PRELOAD-HINT:TYPE=PART,URI="([^"]+)",BYTERANGE-START=(\d+)/.exec(playlist)
  return found === null ? null : { uri: found[1]!, start: Number(found[2]) }
}




describe("a low-latency live playlist", () => {
  it("offers blocking reload, lists the parts that exist and hints the one being written", async () => {
    await using live = clear()
    await pushing(live)
    const playlist = text((await playlistOf(live)).body)
    const target = Number(/#EXT-X-PART-INF:PART-TARGET=([\d.]+)/.exec(playlist)![1])
    const holdBack = Number(/PART-HOLD-BACK=([\d.]+)/.exec(playlist)![1])
    assert.include(playlist, "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES")
    assert.isAtLeast(holdBack, 3 * target, "RFC 8216bis 4.4.3.8: PART-HOLD-BACK is at least three part targets")
    assert.strictEqual(hintIn(playlist)!.uri, "1.m4s", "the segment being written is the one hinted")
    assert.notInclude(playlist, "\n1.m4s", "a segment still being written is not listed as one")
    assert.include(playlist, "#EXT-X-VERSION:6", "RFC 8216bis 8: EXT-X-MAP needs 6, and parts raise nothing")
  })

  it("lists a part as soon as its length is known, and moves the hint along behind it", async () => {
    await using live = clear()
    await pushing(live)
    assert.deepStrictEqual(partsOf(text((await playlistOf(live)).body), 1), [], "the edge's only chunk has nothing after it yet")

    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const grown = text((await playlistOf(live)).body)
    assert.deepStrictEqual(partsOf(grown, 1).map((part) => [part.uri, part.duration, part.size, part.offset]), [["1.m4s", 2, C.length, 0]])
    assert.strictEqual(hintIn(grown)!.start, C.length, "the hint points at the chunk after the last listed part")
  })

  it("holds a blocking reload until its part lands, and responds at once when it does", async () => {
    await using live = clear()
    await pushing(live)
    const blocked = await pending(playlistOf(live, "?_HLS_msn=1&_HLS_part=0"))
    assert.isFalse(blocked.done(), "the part does not exist yet")

    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    await advance(live.receiver.clock, 300, 100)
    const response = await blocked.promise
    assert.strictEqual(response.status, 200)
    assert.strictEqual(partsOf(text(response.body), 1).length, 1, "the response carries the part that was waited for")
  })

  it("RFC 8216bis 6.2.5.2: a reload that never becomes servable is 503 after three target durations", async () => {
    await using live = clear()
    await pushing(live)
    const blocked = await pending(playlistOf(live, "?_HLS_msn=2"))
    assert.isFalse(blocked.done())
    await advance(live.receiver.clock, 11_000, 100)
    assert.isFalse(blocked.done(), "three target durations of four seconds have not passed")
    await advance(live.receiver.clock, 2_000, 100)
    const response = await blocked.promise
    assert.strictEqual(response.status, 503)
    assert.include(text(response.body), "ReloadUnavailable")
  })

  it("refuses a directive that is further ahead than the playlist can reach, and one that is not a directive", async () => {
    await using live = clear()
    await pushing(live)
    for (const query of ["?_HLS_msn=9", "?_HLS_part=0", "?_HLS_msn=x"]) {
      const response = await playlistOf(live, query)
      assert.strictEqual(response.status, 400, query)
      assert.include(text(response.body), "BadQuery", query)
    }
  })

  it("does not strand a blocking reload whose segment the window evicts while it waits", async () => {
    await using live = narrow()
    await pushing(live)
    const blocked = await pending(playlistOf(live, "?_HLS_msn=1"))
    assert.isFalse(blocked.done(), "segment 1 is still being written")

    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    await push(live, "ch1/v0/2.cmfv", LATER)
    await push(live, "ch1/v0/3.cmfv", LATEST)
    await advance(live.receiver.clock, 300, 100)
    const response = await blocked.promise
    assert.strictEqual(response.status, 200, "the segment it waited for fell off the front, and the reload got a response rather than being left hanging")
    assert.include(text(response.body), "#EXT-X-MEDIA-SEQUENCE:2")
  })

  it("RFC 8216bis 6.2.2: a completed segment keeps its parts until they are three target durations from the end", async () => {
    await using live = clear()
    await pushSegments(live, 5)
    const playlist = text((await playlistOf(live)).body)
    assert.deepStrictEqual(
      [...new Set(partsIn(playlist).map((part) => part.uri))],
      ["2.m4s", "3.m4s", "4.m4s"],
      "four-second segments, so parts survive twelve seconds behind the end of the playlist and no longer"
    )
    assert.include(playlist, "\n0.m4s", "the segment itself stays listed once its parts are gone")
  })

  it("a published part's byte range never moves, and none is retracted", async () => {
    await using live = clear()
    await pushSegments(live, 2)
    const before = text((await playlistOf(live)).body)
    assert.isAbove(rangesOf(before, 0).length, 0, "the complete segment lists parts to hold on to")

    await push(live, "ch1/v0/2.cmfv", segment(2))
    const after = text((await playlistOf(live)).body)
    for (const n of [0, 1]) {
      assert.deepStrictEqual(rangesOf(after, n).slice(0, rangesOf(before, n).length), rangesOf(before, n), `segment ${n} kept every range it published`)
    }
    assert.isAbove(rangesOf(after, 1).length, rangesOf(before, 1).length, "its successor measured the last chunk, which became a part")
  })

  it("encrypts a complete segment to the same bytes under the same etag for every viewer", async () => {
    await using live = holding()
    await pushSegments(live, 5)
    const first = await served(live.origin, "ch1", "v0/1.m4s")
    const again = await served(live.origin, "ch1", "v0/1.m4s")
    assert.include(first.headers["cache-control"]!, "immutable")
    assert.deepStrictEqual(again.body, first.body)
    assert.strictEqual(again.headers.etag, first.headers.etag)
  })

  /**
   * A media playlist is the highest-rate request a live stream takes, and a held reload reads the window
   * to decide readiness. The response that follows must not read it a second time: the reload hands over what
   * it waited on, so the pair costs one read between them.
   */
  it("reads a live stream's window once for a held reload and the playlist it responds with", async () => {
    await using live = holding()
    const { reads } = live
    await pushSegments(live, 5)
    const before = reads.windows
    await served(live.origin, "ch1", "v0/index.m3u8?_HLS_msn=1")
    assert.strictEqual(reads.windows - before, 1, `a held reload and its response read the window ${reads.windows - before} times`)
  })

  /** A CDN revalidating between two pushes is told `304`, so every request between them must agree on the etag. */
  it("gives a live playlist one etag between pushes, and a new one after a push", async () => {
    await using live = holding()
    await pushSegments(live, 5)
    const first = await playlistOf(live)
    const again = await playlistOf(live)
    assert.strictEqual(again.headers.etag, first.headers.etag)
    await push(live, "ch1/v0/5.cmfv", segment(5))
    assert.notStrictEqual((await playlistOf(live)).headers.etag, first.headers.etag)
  })

  it("delivers a growing protected segment byte-identical to encrypting it whole, to a viewer who was there from the start and to one who joined later", async () => {
    await using live = holding()
    await pushing(live)
    const viewer = async (into: Array<Uint8Array>) => {
      const response = await fetched(live.origin, "ch1", "v0/1.m4s")
      if (!isGrowing(response)) throw new Error("a growing segment streams")
      for await (const piece of response.body!) into.push(piece)
    }
    const early: Array<Uint8Array> = []
    const late: Array<Uint8Array> = []
    const first = viewer(early)
    await advance(live.receiver.clock, 300, 100)
    const second = viewer(late)
    await advance(live.receiver.clock, 300, 100)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    await advance(live.receiver.clock, 300, 100)
    /** Timed as the segment after `1.cmfv`: `concat(A, B)` is decode time zero, which is a timeline restarting. */
    await push(live, "ch1/v0/2.cmfv", segment(2))
    await advance(live.receiver.clock, 300, 100)
    await Promise.all([first, second])
    const expected = encryptSegment(INIT, concat(C, D), { ...protection, keys: [{ trackId: 1, kid, key }] }, 1, 0)
    assert.isAbove(early.length, 1, "it was delivered in more than one piece")
    assert.deepStrictEqual(concat(...early), expected)
    assert.deepStrictEqual(concat(...late), expected)
  })

  it("eviction takes a segment's parts with the segment", async () => {
    await using live = narrow()
    await pushSegments(live, 2)
    assert.isAbove(partsOf(text((await playlistOf(live)).body), 0).length, 0)

    await push(live, "ch1/v0/2.cmfv", segment(2))
    const playlist = text((await playlistOf(live)).body)
    assert.include(playlist, "#EXT-X-MEDIA-SEQUENCE:1")
    assert.deepStrictEqual(partsOf(playlist, 0), [], "the evicted segment left no part behind")
    assert.isAbove(partsOf(playlist, 1).length, 0)
  })

  it("RFC 8216bis 4.4.4.9: INDEPENDENT=YES marks exactly the parts whose chunk opens on a key frame", async () => {
    await using live = clear()
    await push(live, "ch1/v0/init.cmfv", INIT)
    await push(live, "ch1/v0/0.cmfv", concat(A, B))
    await push(live, "ch1/v0/1.cmfv", C)
    assert.deepStrictEqual(
      independenceIn(text((await playlistOf(live)).body), 0),
      [true, true],
      "a publisher pushing whole GOPs pushes chunks a player may all start on"
    )

    await push(live, "ch1/v1/init.cmfv", PARTS_INIT)
    await push(live, "ch1/v1/0.cmfv", PARTS)
    await push(live, "ch1/v1/1.cmfv", PARTS_NEXT)
    const written = text((await served(live.origin, "ch1", "v1/index.m3u8")).body)
    assert.deepStrictEqual(independenceIn(written, 0), [true, false], "a 0.5 s part of a 2 s GOP opens mid-GOP")
  })

  it("a playlist with no parts at all promises no low latency", async () => {
    await using live = clear()
    await push(live, "ch1/v0/init.cmfv", INIT)
    await push(live, "ch1/v0/0.cmfv", A)
    await push(live, "ch1/v0/1.cmfv", C)
    const playlist = text((await playlistOf(live)).body)
    assert.notInclude(playlist, "#EXT-X-PART")
    assert.notInclude(playlist, "#EXT-X-SERVER-CONTROL")
    assert.notInclude(playlist, "#EXT-X-PRELOAD-HINT")
    assert.notInclude(playlist, "#EXT-X-RENDITION-REPORT")
  })

  /** RFC 8216bis 4.4.5.4 and 6.2.2: a client switches at the edge on what a report says, without a blocking reload of the other playlist first. */
  it("reports every other rendition's newest segment and part, and never its own", async () => {
    await using live = clear()
    await pushing(live)
    await push(live, "ch1/v1/init.cmfv", INIT)
    await push(live, "ch1/v1/0.cmfv", concat(A, B))
    await push(live, "ch1/v1/1.cmfv", concat(C, D))
    await push(live, "ch1/v1/2.cmfv", LATER)
    const reports = (playlist: string) => playlist.split("\n").filter((line) => line.startsWith("#EXT-X-RENDITION-REPORT:"))
    const v1 = text((await served(live.origin, "ch1", "v1/index.m3u8")).body)
    assert.deepStrictEqual(reports(text((await playlistOf(live)).body)), ['#EXT-X-RENDITION-REPORT:URI="../v1/index.m3u8",LAST-MSN=1,LAST-PART=1'], "segment 2's one chunk is no part until its length is known")
    assert.deepStrictEqual(partsOf(v1, 1).length, 2, "the part reported is the newest v1 lists itself")
    assert.lengthOf(partsOf(v1, 2), 0)
    assert.deepStrictEqual(reports(v1), ['#EXT-X-RENDITION-REPORT:URI="../v0/index.m3u8",LAST-MSN=0,LAST-PART=1'])
  })

  it("reports a rendition that lists no part by its newest segment alone", async () => {
    await using live = clear()
    await pushing(live)
    await push(live, "ch1/v1/init.cmfv", INIT)
    await push(live, "ch1/v1/0.cmfv", A)
    await push(live, "ch1/v1/1.cmfv", C)
    const reports = text((await playlistOf(live)).body).split("\n").filter((line) => line.startsWith("#EXT-X-RENDITION-REPORT:"))
    assert.deepStrictEqual(reports, ['#EXT-X-RENDITION-REPORT:URI="../v1/index.m3u8",LAST-MSN=1'])
  })
})

describe("low-latency DASH", () => {
  it("states per Representation how early a segment may be fetched, and that it is not complete when it appears", async () => {
    await using live = clear()
    await pushing(live)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const mpd = text((await served(live.origin, "ch1", "manifest.mpd")).body)
    assert.include(mpd, "<SegmentTemplate")
    assert.include(mpd, `media="v0/$Number$.m4s"`)
    assert.include(mpd, `availabilityTimeComplete="false"`)
    const offset = Number(/availabilityTimeOffset="([\d.]+)"/.exec(mpd)![1])
    const target = Number(/PART-TARGET=([\d.]+)/.exec(text((await playlistOf(live)).body))![1])
    assert.strictEqual(offset, 4 - target, "DASH-IF IOP LL 4.X.3.2: the offset is the segment less the longest chunk")
    assert.strictEqual([...mpd.matchAll(/<S t=/g)].length, 2, "the segment being written is listed, or there is nothing to fetch early")
  })

  it("leaves the segment being written out of the depth it promises, since the playlist does not list it", async () => {
    await using live = clear()
    await pushing(live)
    const mpd = text((await served(live.origin, "ch1", "manifest.mpd")).body)
    assert.match(mpd, /timeShiftBufferDepth="PT4(\.\d+)?S"/, "one complete four-second segment, and a partial one no player may seek into")
  })

  it("keeps a live stream pushed whole on a segment list, with no offset at all", async () => {
    await using live = clear()
    await push(live, "ch1/v0/init.cmfv", INIT)
    await push(live, "ch1/v0/0.cmfv", A)
    await push(live, "ch1/v0/1.cmfv", C)
    const mpd = text((await served(live.origin, "ch1", "manifest.mpd")).body)
    assert.include(mpd, "<SegmentList")
    assert.notInclude(mpd, "availabilityTimeOffset")
  })
})

const mdatOf = (bytes: Uint8Array) => {
  for (const box of iterateIsobmffBoxes(bytes)) {
    if (box.type === "mdat") return bytes.subarray(box.start + box.headerSize, box.start + box.size)
  }
  return new Uint8Array()
}

/** The parts a playlist lists for segment `n`, fetched one byte range at a time and put back together. */
const reassembled = async (live: Live, n: number) => {
  const uri = `${n}.m4s`
  const playlist = text((await playlistOf(live)).body)
  const parts = partsOf(playlist, n)
  const hint = hintIn(playlist)
  const ranges = parts.map((part) => ({ from: part.offset, to: part.offset + part.size - 1 }))
  if (hint?.uri === uri) ranges.push({ from: hint.start, to: Number.MAX_SAFE_INTEGER })
  const fetched: Array<Uint8Array> = []
  for (const range of ranges) {
    const response = await served(live.origin, "ch1", `v0/${uri}`, {
      range: `bytes=${range.from}-${range.to === Number.MAX_SAFE_INTEGER ? "" : range.to}`
    })
    fetched.push(response.body)
  }
  /** The object as it stands, not as it will be: requested whole, a segment still being written is a growing body. */
  const whole = await served(live.origin, "ch1", `v0/${uri}`, { range: "bytes=0-" })
  return { parts: fetched, whole: whole.body, count: parts.length }
}

describe("a part of an encrypted live stream", () => {
  it("reassembles into exactly the segment's bytes, clear", async () => {
    await using live = clear()
    await pushing(live)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const got = await reassembled(live, 1)
    assert.isAbove(got.count, 0)
    assert.deepStrictEqual(concat(...got.parts), got.whole)
    assert.deepStrictEqual(got.whole, concat(C, D), "a clear live stream serves the bytes as they were pushed")
  })

  it("a completed segment's parts reassemble it, with no hint of its own", async () => {
    await using live = clear()
    await pushSegments(live, 2)
    const got = await reassembled(live, 0)
    assert.strictEqual(got.count, 2, "a complete segment has a successor, so every chunk of it is measured")
    assert.deepStrictEqual(concat(...got.parts), got.whole)
    assert.deepStrictEqual(got.whole, concat(A, B))
  })

  for (const scheme of SCHEMES) {
    it(`a completed segment's parts are ranges of its encrypted bytes, under ${scheme}`, async () => {
      await using live = protectedUnder(scheme)
      await pushSegments(live, 2)
      const got = await reassembled(live, 0)
      assert.strictEqual(got.count, 2)
      assert.deepStrictEqual(concat(...got.parts), got.whole, "the ranges are measured on the encrypted segment, not the pushed one")
      assert.notDeepEqual(got.whole, concat(A, B))
    })

    it(`reassembles into exactly the segment's bytes, encrypted, and each part is a fragment of its own, under ${scheme}`, async () => {
      await using live = protectedUnder(scheme)
      await pushing(live)
      await push(live, "ch1/v0/1.cmfv", concat(C, D))
      const got = await reassembled(live, 1)
      assert.deepStrictEqual(concat(...got.parts), got.whole, "the parts are ranges of the encrypted segment, not of the pushed one")
      assert.notDeepEqual(got.whole, concat(C, D), "the bytes served are not the bytes pushed")
      for (const part of got.parts) {
        assert.deepStrictEqual([...iterateIsobmffBoxes(part)].map((box) => box.type), ["moof", "mdat"], "a part is one whole fragment")
      }
    })

    it(`states a playlist's part ranges without encrypting a segment, under ${scheme}`, async () => {
      await using live = protectedUnder(scheme)
      await pushSegments(live, 2)
      await push(live, "ch1/v0/2.cmfv", rebaseSegmentDecodeTime(A, 8 * VIDEO_TIMESCALE))
      const playlist = text((await playlistOf(live)).body)
      assert.isAbove(partsOf(playlist, 1).length, 0)
      assert.isNotNull(hintIn(playlist))
      await reassembled(live, 2)
    })
  }

  it("decrypts under the same key its segment does, and not under another", async () => {
    await using live = protectedUnder("cbcs")
    await pushing(live)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const decrypted = { init: (await served(live.origin, "ch1", "v0/init.mp4")).body, parts: (await reassembled(live, 1)).parts }
    const scratch = mkdtempSync(join(tmpdir(), "origin-parts-"))
    try {
      const file = join(scratch, "parts.mp4")
      writeFileSync(file, Buffer.concat([decrypted.init, concat(...decrypted.parts)]))
      const decrypt = (hex: string, name: string) => {
        const out = join(scratch, name)
        execFileSync("mp4decrypt", ["--key", `1:${hex}`, file, out], { stdio: ["ignore", "ignore", "ignore"] })
        return mdatOf(new Uint8Array(readFileSync(out)))
      }
      assert.deepStrictEqual(decrypt(hexOf(key), "right.mp4"), mdatOf(concat(C, D)), "the parts carry the segment's own media")
      assert.notDeepEqual(decrypt("ff".repeat(16), "wrong.mp4"), mdatOf(concat(C, D)))
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
