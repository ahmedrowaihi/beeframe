import { bytesOfHex, concat, hexOf } from "beeframe/base/Bytes"
import { createDecipheriv } from "node:crypto"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, chunksOf, EncodedPacketSink, Input, MPEG_TS, rebaseSegmentDecodeTime } from "mediabunny"
import { type Protection, sequenceIvOf, staticProtection } from "beeframe/packager/drm/Domain"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { TS_TIMESTAMP_OFFSET } from "beeframe/packager/Engine"
import { ingestFixture, PARTS, PARTS_INIT, PARTS_NEXT, RECORDED, VIDEO_TIMESCALE } from "../publisher.ts"
import { advance, pending } from "beeframe/gen/Testing"
import { fetched, isGrowing, type LiveOrigin, liveOriginOf, type Served, served } from "./Served.ts"
import { LIVE_MANIFESTS, type Stream as OriginStream } from "beeframe/packager/Stream"
import { pesTimesOf, pidOf, startsUnit } from "beeframe/ts"
import { cmafStartOf, decodable, decrypted, key, KEY_SERVER, keysOf, kid, protection, rotated, sectionOf, text, transportOf, tsCodecOf } from "beeframe/packager/fixtures/Ts"
import { packetsOf, payloadOf } from "beeframe/ts/fixtures/Packets"

interface Options {
  /** The key a protected channel is sealed under, read at every lookup; absent serves it clear. */
  readonly stated?: () => Protection
  /** Whether the stream names its key under `KEY_SERVER`. */
  readonly keyed?: boolean
}

/**
 * A channel `<channel>` listing MPEG-TS, `<channel>-cmaf` listing CMAF, and either with `-plain` offering
 * no parts: one ingested channel, read as four streams.
 */
const NAMED = /^(.+?)(-cmaf)?(-plain)?$/

const liveOf = ({ keyed = false, stated }: Options = {}) =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, windowSeconds: 20 },
    streamOf: (name, { ingest }) => {
      const [, channel, cmaf, plain] = NAMED.exec(name)!
      const open: OriginStream = {
        source: { live: ingest.liveSourceOf(channel!), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null, lowLatency: plain === undefined } }
      }
      const muxed: OriginStream = cmaf === undefined ? { ...open, segments: "ts" } : open
      if (stated === undefined) return muxed
      const protect = (tracks: ReadonlyArray<number>) => {
        const current = stated()
        return { ...current, keys: tracks.map((trackId) => ({ ...current.keys[0]!, trackId })) }
      }
      const sealed: OriginStream = { ...muxed, protection: protect }
      return keyed ? { ...sealed, keyUri: (named: Uint8Array) => `${KEY_SERVER}${channel}/${hexOf(named)}` } : sealed
    }
  })

/** A clear channel; `protectedOf` seals it under the static key, naming it under `KEY_SERVER` when `keyed`. */
const serve = (keyed = false) => liveOf({ keyed })
const protectedOf = (keyed: boolean) => liveOf({ stated: () => protection, keyed })

const originWithKeys = (stated: () => Protection) => liveOf({ stated, keyed: true })

/** Each PES's PTS and DTS on `pid`, the PTS again where it states no DTS. */
const timesOn = (ts: Uint8Array, pid: number) =>
  packetsOf(ts).filter((packet) => pidOf(packet, 0) === pid && startsUnit(packet, 0)).map((packet) => pesTimesOf(payloadOf(packet))!)

const pushed = async ({ receiver }: LiveOrigin) => {
  for (const each of RECORDED) await receiver.put(each.path, ingestFixture(each.file), null)
}

describe("a live stream listing MPEG-TS", () => {
  it("lists .ts segments with no map and no parts, each remuxed TS_TIMESTAMP_OFFSET after the PTS its CMAF segment starts at", async () => {
    await using live = serve()
    await pushed(live)
    const { origin } = live
    const listed = text((await served(origin, "ch1", "v0/index.m3u8")).body)
    assert.isNotEmpty(listed.match(/^\d+\.ts$/gm))
    assert.notInclude(listed, "EXT-X-MAP")
    assert.notInclude(listed, "EXT-X-PART")
    assert.notInclude(listed, ".m4s")
    const ts = await served(origin, "ch1", "v0/1.ts")
    assert.strictEqual(ts.status, 200, text(ts.body))
    assert.strictEqual(ts.headers["content-type"], "video/mp2t")
    const transport = transportOf(ts.body)
    assert.isTrue(transport.whole)
    assert.strictEqual(transport.patTable, 0)
    assert.strictEqual(transport.pmtTable, 2)
    const init = (await served(origin, "ch1", "v0/init.mp4")).body
    const segment = (await served(origin, "ch1", "v0/1.m4s")).body
    const start = await cmafStartOf(init, segment)
    assert.closeTo(transport.seconds!, start + TS_TIMESTAMP_OFFSET, 1 / 90_000 + 1e-9)
    const cmaf = await served(origin, "ch1", "v0/1.m4s")
    assert.notStrictEqual(ts.headers.etag, cmaf.headers.etag)
  })

  it("refuses a protected live stream listing MPEG-TS when it states no key URI", async () => {
    await using live = protectedOf(false)
    await pushed(live)
    const { origin } = live
    assert.strictEqual((await served(origin, "ch1", "v0/index.m3u8")).status, 501)
    assert.strictEqual((await served(origin, "ch1", "v0/1.ts")).status, 501)
  })

  it("serves a protected channel's .ts under AES-128, decrypting to the clear remux of the same push", async () => {
    await using live = protectedOf(true)
    await pushed(live)
    const { origin } = live
    const listed = keysOf(text((await served(origin, "ch1", "v0/index.m3u8")).body))
    assert.isNotEmpty(listed)
    for (const each of listed) {
      assert.strictEqual(each.method, "AES-128")
      assert.strictEqual(each.uri, `${KEY_SERVER}ch1/${hexOf(kid)}`)
      assert.isUndefined(each.iv, "an IV stated on a segment holds for the trailing parts after it")
    }
    const sealed = await served(origin, "ch1", "v0/1.ts")
    assert.strictEqual(sealed.status, 200, text(sealed.body))
    const opened = decrypted(sealed.body, key, sequenceIvOf(1))
    const transport = transportOf(opened)
    assert.isTrue(transport.whole)
    assert.strictEqual(transport.patTable, 0)
    assert.strictEqual(transport.pmtTable, 2)
    await using open = serve()
    await pushed(open)
    const clear = await served(open.origin, "ch1", "v0/1.ts")
    assert.deepStrictEqual(opened, clear.body)
    assert.notStrictEqual(sealed.headers.etag, clear.headers.etag)
    assert.deepStrictEqual((await served(origin, "ch1", "v0/1.ts")).body, sealed.body)
  })

  it("seals a channel's .ts under its new key once its protection changes, never the one it kept", async () => {
    let requested = 0
    const statedOf = () => staticProtection({ scheme: "cbcs", kid, key: requested++ === 0 ? key : rotated, systems: ["clearkey"] })
    await using live = originWithKeys(statedOf)
    await pushed(live)
    const { origin } = live
    const before = (await served(origin, "ch1", "v0/1.ts")).body
    const after = (await served(origin, "ch1", "v0/1.ts")).body
    assert.deepStrictEqual(decrypted(after, rotated, sequenceIvOf(1)), decrypted(before, key, sequenceIvOf(1)))
  })
})

/** Four-second segments a publisher writes in two two-second chunks, each opening on a key frame: `A B` then `C D`. */
const INIT = ingestFixture("v0-init.cmfv")
const A = ingestFixture("v0-1.cmfv")
const B = ingestFixture("v0-2.cmfv")
const C = rebaseSegmentDecodeTime(A, 4 * VIDEO_TIMESCALE)
const D = rebaseSegmentDecodeTime(B, 4 * VIDEO_TIMESCALE)
const segment = (k: number) => concat(rebaseSegmentDecodeTime(A, k * 4 * VIDEO_TIMESCALE), rebaseSegmentDecodeTime(B, k * 4 * VIDEO_TIMESCALE))

const push = ({ receiver }: LiveOrigin, path: string, bytes: Uint8Array) => receiver.put(path, bytes, null)

/** Segment 0 complete in two chunks, segment 1's first chunk being written. */
const pushing = async (live: LiveOrigin) => {
  await push(live, "ch1/v0/init.cmfv", INIT)
  await push(live, "ch1/v0/0.cmfv", concat(A, B))
  await push(live, "ch1/v0/1.cmfv", C)
}

const serving = ({ origin }: LiveOrigin, path: string) => served(origin, "ch1", path)
const streaming = ({ origin }: LiveOrigin, path: string) => fetched(origin, "ch1", path)
const playlistOf = async (live: LiveOrigin, query = "") => text((await serving(live, `v0/index.m3u8${query}`)).body)

/** Each path's body, served in turn. */
const bodiesOf = async (live: LiveOrigin, paths: ReadonlyArray<string>) => {
  const bodies: Array<Uint8Array> = []
  for (const path of paths) bodies.push((await serving(live, path)).body)
  return bodies
}

/** The bodies a clear origin serves at `paths` under `v0`, given segment 0 and segment 1's two chunks. */
const clearOf = async (paths: ReadonlyArray<string>) => {
  await using open = serve()
  await pushing(open)
  await push(open, "ch1/v0/1.cmfv", concat(C, D))
  return await bodiesOf(open, paths.map((path) => `v0/${path}`))
}

/** A growing body read to its end into `pieces`. */
const viewing = async (response: Response, pieces: Array<Uint8Array>) => {
  for await (const piece of response.body!) pieces.push(piece)
}

const partsIn = (playlist: string) =>
  playlist.split("\n").filter((line) => line.startsWith("#EXT-X-PART:")).map((line) => ({
    uri: /URI="([^"]+)"/.exec(line)![1]!,
    duration: Number(/DURATION=([\d.]+)/.exec(line)![1]),
    independent: line.includes("INDEPENDENT=YES"),
    ranged: line.includes("BYTERANGE")
  }))

const hintIn = (playlist: string) => /#EXT-X-PRELOAD-HINT:[^\n]*/.exec(playlist)?.[0]

/** Whether every PID's continuity counter steps by one, modulo 16, over each packet that carries a payload. */
const continuous = (ts: Uint8Array) => {
  const last = new Map<number, number>()
  return packetsOf(ts).every((packet) => {
    if ((packet[3]! & 0x10) === 0) return true
    const count = packet[3]! & 0x0f
    const before = last.get(pidOf(packet, 0))
    last.set(pidOf(packet, 0), count)
    return before === undefined || count === (before + 1) % 16
  })
}

/** Every frame a container holds, as its presentation timestamp and whether it is a key frame, in decode order. */
const framesOf = async (bytes: Uint8Array) => {
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  try {
    const track = (await input.getPrimaryVideoTrack())!
    const base = (await input.getFormat()) === MPEG_TS ? TS_TIMESTAMP_OFFSET : 0
    const frames: Array<readonly [number, string]> = []
    for await (const packet of new EncodedPacketSink(track).packets()) frames.push([Math.round((packet.timestamp - base) * 90_000), packet.type])
    return frames
  } finally {
    input.dispose()
  }
}

describe("a low-latency live stream listing MPEG-TS", () => {
  it("lists parts with PART-INF and a preload hint, each part a resource of its own, as the CMAF playlist lists ranges", async () => {
    await using live = serve()
    await pushing(live)
    const listed = await playlistOf(live)
    const cmaf = text((await served(live.origin, "ch1-cmaf", "v0/index.m3u8")).body)
    assert.include(listed, "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES")
    assert.include(listed, "#EXT-X-VERSION:3", "RFC 8216bis 8: a clear TS playlist needs only float EXTINF's 3")
    assert.include(cmaf, "#EXT-X-VERSION:6")
    assert.strictEqual(/#EXT-X-PART-INF:.*/.exec(listed)?.[0], /#EXT-X-PART-INF:.*/.exec(cmaf)?.[0])
    assert.deepStrictEqual(
    partsIn(listed).map(({ duration, independent, uri }) => [uri, duration, independent]),
    [["0.0.ts", 2, true], ["0.1.ts", 2, true]],
    "the complete segment keeps its parts, one per chunk"
    )
    assert.deepStrictEqual(partsIn(listed).map(({ duration }) => duration), partsIn(cmaf).map(({ duration }) => duration))
    assert.isTrue(partsIn(listed).every(({ ranged }) => !ranged), "a TS part is remuxed, never a byte range of its segment")
    assert.strictEqual(hintIn(listed), "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"1.0.ts\"")
    assert.deepStrictEqual(listed.match(/^\d+\.ts$/gm), ["0.ts"], "a segment still being written is not listed as one")

    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const grown = await playlistOf(live)
    assert.deepStrictEqual(partsIn(grown).map(({ uri }) => uri), ["0.0.ts", "0.1.ts", "1.0.ts"])
    assert.strictEqual(hintIn(grown), "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"1.1.ts\"")
  })

  it("lists no parts on a manifest that offers no low latency, TS or CMAF", async () => {
    await using live = serve()
    await pushing(live)
    for (const [name, segment] of [["ch1-plain", "0.ts"], ["ch1-cmaf-plain", "0.m4s"]] as const) {
    const plain = text((await served(live.origin, name, "v0/index.m3u8")).body)
    assert.deepStrictEqual(plain.split("\n").filter((line) => /^\d+\.(ts|m4s)$/.test(line)), [segment], name)
    assert.notInclude(plain, "#EXT-X-PART", name)
    assert.notInclude(plain, "#EXT-X-PRELOAD-HINT", name)
    }
  })

  it("serves a part as MPEG-TS opening on a PAT and PMT, whose PTS is TS_TIMESTAMP_OFFSET after where its chunk starts", async () => {
    await using live = serve()
    await pushing(live)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    for (const [path, chunk] of [["0.0.ts", A], ["0.1.ts", B], ["1.0.ts", C]] as const) {
    const part = await serving(live, `v0/${path}`)
    assert.strictEqual(part.status, 200, text(part.body))
    assert.strictEqual(part.headers["content-type"], "video/mp2t")
    assert.include(part.headers["cache-control"]!, "immutable")
    const transport = transportOf(part.body)
    assert.isTrue(transport.whole, path)
    assert.strictEqual(transport.patTable, 0, `${path} can be joined at`)
    assert.strictEqual(transport.pmtTable, 2, path)
    assert.closeTo(transport.seconds!, (await cmafStartOf(INIT, chunk)) + TS_TIMESTAMP_OFFSET, 1 / 90_000 + 1e-9, path)
    assert.deepStrictEqual(await tsCodecOf(part.body), { format: MPEG_TS, codec: "avc" }, path)
    assert.strictEqual((await served(live.origin, "ch1", `v0/${path}`, { ifNoneMatch: part.headers.etag })).status, 304)
    }
    assert.strictEqual((await serving(live, "v0/0.2.ts")).status, 404, "a segment of two chunks has no third part")
  })

  it("serves a part that opens mid-GOP, TS_TIMESTAMP_OFFSET after the PTS its chunk starts at", async () => {
    await using live = serve()
    await push(live, "ch1/v1/init.cmfv", PARTS_INIT)
    await push(live, "ch1/v1/0.cmfv", PARTS)
    await push(live, "ch1/v1/1.cmfv", PARTS_NEXT)
    const listed = text((await serving(live, "v1/index.m3u8")).body)
    assert.deepStrictEqual(partsIn(listed).filter(({ uri }) => uri.startsWith("0.")).map(({ independent }) => independent), [true, false])
    const chunks = chunksOf(PARTS, PARTS_INIT)
    const second = PARTS.subarray(chunks[1]!.offset, chunks[1]!.offset + chunks[1]!.size)
    const part = (await serving(live, "v1/0.1.ts")).body
    assert.closeTo(transportOf(part).seconds!, (await cmafStartOf(PARTS_INIT, second)) + TS_TIMESTAMP_OFFSET, 1 / 90_000 + 1e-9)
  })

  it("joins a completed segment's parts into one TS stream holding every frame of its CMAF segment", async () => {
    await using live = serve()
    await pushing(live)
    await push(live, "ch1/v1/init.cmfv", PARTS_INIT)
    await push(live, "ch1/v1/0.cmfv", PARTS)
    await push(live, "ch1/v1/1.cmfv", PARTS_NEXT)
    for (const [rendition, init, cmaf] of [["v0", INIT, concat(A, B)], ["v1", PARTS_INIT, PARTS]] as const) {
      const parts = partsIn(text((await serving(live, `${rendition}/index.m3u8`)).body)).filter(({ uri }) => uri.startsWith("0."))
      assert.lengthOf(parts, 2, rendition)
      const stream = concat(...(await bodiesOf(live, parts.map(({ uri }) => `${rendition}/${uri}`))))
      assert.isTrue(transportOf(stream).whole, rendition)
      assert.isTrue(continuous(stream), `${rendition}: continuity counters run on across a part`)
      assert.deepStrictEqual(await framesOf(stream), await framesOf(concat(init, cmaf)), rendition)
    }
  })

  it("remuxes a channel whose encoder states negative composition offsets with each frame decoded before it is shown", async () => {
    await using live = serve()
    await push(live, "ch1/v1/init.cmfv", PARTS_INIT)
    await push(live, "ch1/v1/0.cmfv", PARTS)
    await push(live, "ch1/v1/1.cmfv", PARTS_NEXT)
    const ts = (await serving(live, "v1/0.ts")).body
    decodable(timesOn(ts, pmtOf(ts).streams[0]!.pid))
  })

  it("serves a part with the same bytes whichever part a remux started from", async () => {
    await using live = serve()
    for (const channel of ["ch1", "ch2"]) {
      await push(live, `${channel}/v0/init.cmfv`, INIT)
      await push(live, `${channel}/v0/0.cmfv`, concat(A, B))
      await push(live, `${channel}/v0/1.cmfv`, C)
    }
    const { origin } = live
    const cold = (await served(origin, "ch1", "v0/0.1.ts")).body
    await served(origin, "ch2", "v0/0.0.ts")
    const stepped = (await served(origin, "ch2", "v0/0.1.ts")).body
    assert.deepStrictEqual(stepped, cold, "an instance that remuxed part 0 first serves part 1 as one that remuxed both at once")
  })

  it("serves a complete segment pushed in pieces as its parts joined", async () => {
    await using live = serve()
    await pushing(live)
    const parts = concat((await serving(live, "v0/0.0.ts")).body, (await serving(live, "v0/0.1.ts")).body)
    const whole = await serving(live, "v0/0.ts")
    assert.strictEqual(whole.status, 200)
    assert.deepStrictEqual(whole.body, parts)
  })

  it("holds a blocking reload until its part lands, and responds at once when it does", async () => {
    await using live = serve()
    await pushing(live)
    const blocked = await pending(playlistOf(live, "?_HLS_msn=1&_HLS_part=0"))
    assert.isFalse(blocked.done(), "the part does not exist yet")
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    await advance(live.receiver.clock, 300, 100)
    assert.deepStrictEqual(partsIn(await blocked.promise).map(({ uri }) => uri).at(-1), "1.0.ts")
  })

  it("holds a request for the hinted part until it lands, and refuses one past the hint at once", async () => {
    await using live = serve()
    await pushing(live)
    assert.strictEqual((await serving(live, "v0/1.1.ts")).status, 404)
    const blocked = await pending(serving(live, "v0/1.0.ts"))
    assert.isFalse(blocked.done(), "the hinted part has not landed")
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    await advance(live.receiver.clock, 300, 100)
    const responded = await blocked.promise
    assert.strictEqual(responded.status, 200, text(responded.body))
    assert.closeTo(transportOf(responded.body).seconds!, (await cmafStartOf(INIT, C)) + TS_TIMESTAMP_OFFSET, 1 / 90_000 + 1e-9)
  })

  it("refuses a hinted part that never lands after three target durations", async () => {
    await using live = serve()
    await pushing(live)
    const blocked = await pending(serving(live, "v0/1.0.ts"))
    await advance(live.receiver.clock, 11_000, 100)
    assert.isFalse(blocked.done(), "three target durations of four seconds have not passed")
    await advance(live.receiver.clock, 2_000, 100)
    const responded = await blocked.promise
    assert.strictEqual(responded.status, 503)
    assert.include(text(responded.body), "PartIncomplete")
  })

  it("delivers the TS segment being written as it grows, ending as its parts joined", async () => {
    await using live = serve()
    await pushing(live)
    const pieces: Array<Uint8Array> = []
    const response = await streaming(live, "v0/1.ts")
    assert(isGrowing(response) && response.headers.get("content-type") === "video/mp2t", "a TS segment being written streams")
    const viewer = viewing(response, pieces)
    await advance(live.receiver.clock, 300, 100)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    await advance(live.receiver.clock, 300, 100)
    await push(live, "ch1/v0/2.cmfv", segment(2))
    await advance(live.receiver.clock, 300, 100)
    await viewer
    const parts = concat((await serving(live, "v0/1.0.ts")).body, (await serving(live, "v0/1.1.ts")).body)
    assert.isAbove(pieces.filter((piece) => piece.length > 0).length, 1, "it went out in more than one piece")
    assert.deepStrictEqual(concat(...pieces), parts)
    assert.isTrue(continuous(concat(...pieces)))
    assert.deepStrictEqual(await framesOf(concat(...pieces)), await framesOf(concat(INIT, C, D)))
  })

  it("serves a range of the TS segment being written from the parts that exist", async () => {
    await using live = serve()
    await pushing(live)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const ranged = await served(live.origin, "ch1", "v0/1.ts", { range: "bytes=0-" })
    assert.strictEqual(ranged.status, 206)
    assert.include(ranged.headers["cache-control"]!, "no-store")
    assert.deepStrictEqual(ranged.body, (await serving(live, "v0/1.0.ts")).body)
  })
})

describe("a protected low-latency live stream listing MPEG-TS", () => {
  const sealed = () => protectedOf(true)

  it("lists its parts under the segment's key, each part sealed alone under its segment's IV", async () => {
    await using live = sealed()
    await pushing(live)
    const listed = await playlistOf(live)
    assert.deepStrictEqual(partsIn(listed).map(({ uri }) => uri), ["0.0.ts", "0.1.ts"])
    assert.strictEqual(hintIn(listed), "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"1.0.ts\"")
    assert.deepStrictEqual(keysOf(listed), [{ segment: "0.ts", method: "AES-128", uri: `${KEY_SERVER}ch1/${hexOf(kid)}`, iv: undefined }])
    assert.isBelow(listed.indexOf("#EXT-X-KEY"), listed.indexOf("#EXT-X-PART:"), "the key precedes the parts it applies to")
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const paths = ["0.0.ts", "0.1.ts", "1.0.ts"]
    const clear = await clearOf(paths)
    for (const [at, path] of paths.entries()) {
      const sealed = (await serving(live, `v0/${path}`)).body
      assert.notDeepEqual(sealed.subarray(0, 188), clear[at]!.subarray(0, 188), `${path} went out clear`)
      assert.deepStrictEqual(decrypted(sealed, key, sequenceIvOf(Number.parseInt(path))), clear[at], path)
    }
  })

  it("refuses a part of a protected channel that states no key URI, as it refuses the segment", async () => {
    await using live = protectedOf(false)
    await pushing(live)
    assert.strictEqual((await serving(live, "v0/0.0.ts")).status, 501)
  })

  it("delivers the TS segment being written as it grows, ending as the segment sealed whole", async () => {
    await using live = sealed()
    await pushing(live)
    const pieces: Array<Uint8Array> = []
    const response = await streaming(live, "v0/1.ts")
    assert(isGrowing(response), "a TS segment being written streams")
    const viewer = viewing(response, pieces)
    await advance(live.receiver.clock, 300, 100)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    await advance(live.receiver.clock, 300, 100)
    await push(live, "ch1/v0/2.cmfv", segment(2))
    await advance(live.receiver.clock, 300, 100)
    await viewer
    assert.isAbove(pieces.filter((piece) => piece.length > 0).length, 1, "it went out in more than one piece")
    const streamed = concat(...pieces)
    assert.deepStrictEqual(streamed, (await serving(live, "v0/1.ts")).body)
    await using open = serve()
    await pushing(open)
    await push(open, "ch1/v0/1.cmfv", concat(C, D))
    await push(open, "ch1/v0/2.cmfv", segment(2))
    const clear = concat((await serving(open, "v0/1.0.ts")).body, (await serving(open, "v0/1.1.ts")).body)
    assert.deepStrictEqual(decrypted(streamed, key, sequenceIvOf(1)), clear)
  })

  it("lists no trailing parts while the segment being written rotates to a key the last listed one is not under", async () => {
      await using live = originWithKeys(() => ({
        ...protection,
        keys: [{ trackId: 1, kid, key, keyPeriods: { by: "segment", periods: [{ kid, key, segment: 0 }, { kid: rotated, key: rotated, segment: 1 }] } }]
      }))
      await pushing(live)
      const rotating = await playlistOf(live)
      assert.deepStrictEqual(partsIn(rotating).map(({ uri }) => uri), ["0.0.ts", "0.1.ts"])
      assert.isUndefined(hintIn(rotating), "a hinted part would be read under segment 0's key")
      await push(live, "ch1/v0/1.cmfv", concat(C, D))
      const part = (await serving(live, "v0/1.0.ts")).body
      assert.deepStrictEqual(decrypted(part, rotated, sequenceIvOf(1)), (await clearOf(["1.0.ts"]))[0])
      assert.deepStrictEqual(partsIn(await playlistOf(live)).map(({ uri }) => uri), ["0.0.ts", "0.1.ts"])
      await push(live, "ch1/v0/2.cmfv", rebaseSegmentDecodeTime(A, 8 * VIDEO_TIMESCALE))
      const settled = await playlistOf(live)
      assert.deepStrictEqual(keysOf(settled).map(({ uri }) => uri?.slice(-32)), [hexOf(kid), hexOf(rotated)])
      assert.deepStrictEqual(partsIn(settled).map(({ uri }) => uri), ["0.0.ts", "0.1.ts", "1.0.ts", "1.1.ts"])
      assert.strictEqual(hintIn(settled), "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"2.0.ts\"", "segment 2 is under the key segment 1 states")
  })
})

describe("a live stream restated from CMAF to MPEG-TS", () => {
  it("serves its media playlists under another etag", async () => {
    await using live = serve()
    await pushed(live)
    const { origin } = live
    const tsEtag = (await served(origin, "ch1", "v0/index.m3u8")).headers.etag
    assert.notStrictEqual(tsEtag, (await served(origin, "ch1-cmaf", "v0/index.m3u8")).headers.etag)
  })
})

const IV = bytesOfHex("404142434445464748494a4b4c4d4e4f")!
const fairplay = staticProtection({ scheme: "cbcs", kid, key, iv: IV, systems: ["fairplay"] })
/** The same key and IV signalling no FairPlay, which the origin seals under AES-128 instead. */
const aes128Of = staticProtection({ scheme: "cbcs", kid, key, iv: IV, systems: ["clearkey"] })
/** ISO/IEC 13818-1 2.4.4.8: the PMT's elementary streams, each with its descriptors, and whether one packet carries it whole. */
const pmtOf = (ts: Uint8Array) => {
  const packets = packetsOf(ts)
  const pat = sectionOf(packets.find((packet) => pidOf(packet, 0) === 0 && startsUnit(packet, 0))!)
  const onPid = packets.filter((packet) => pidOf(packet, 0) === (((pat[10]! & 0x1f) << 8) | pat[11]!))
  const section = sectionOf(onPid[0]!)
  const length = ((section[1]! & 0x0f) << 8) | section[2]!
  const streams: Array<{ type: number; pid: number; descriptors: Array<{ tag: number; body: Uint8Array }> }> = []
  for (let at = 12 + (((section[10]! & 0x0f) << 8) | section[11]!); at < 3 + length - 4;) {
    const info = ((section[at + 3]! & 0x0f) << 8) | section[at + 4]!
    const descriptors: Array<{ tag: number; body: Uint8Array }> = []
    for (let d = at + 5; d < at + 5 + info; d += 2 + section[d + 1]!) {
      descriptors.push({ tag: section[d]!, body: section.subarray(d + 2, d + 2 + section[d + 1]!) })
    }
    streams.push({ type: section[at]!, pid: ((section[at + 1]! & 0x1f) << 8) | section[at + 2]!, descriptors })
    at += 5 + info
  }
  return { table: section[0], pcrPid: ((section[8]! & 0x1f) << 8) | section[9]!, inOnePacket: 3 + length <= section.length && onPid.every((packet) => startsUnit(packet, 0)), streams }
}

/** Each PES on `pid`, its header taken off. */
const esOf = (ts: Uint8Array, pid: number) => {
  const units: Array<Array<Uint8Array>> = []
  for (const packet of packetsOf(ts)) {
    if (pidOf(packet, 0) !== pid || (packet[3]! & 0x10) === 0) continue
    if (startsUnit(packet, 0)) units.push([])
    units.at(-1)?.push(payloadOf(packet))
  }
  return units.map((parts) => {
    const pes = concat(...parts)
    return pes.subarray(9 + pes[8]!)
  })
}

/** ISO/IEC 14496-10 B.1: an Annex B stream's NAL units, emulation prevention taken out (7.4.1). */
const nalsOf = (es: Uint8Array) => {
  const starts: Array<number> = []
  for (let at = 0; at + 2 < es.length; at++) if (es[at] === 0 && es[at + 1] === 0 && es[at + 2] === 1) starts.push(at + 3)
  return starts.map((start, at) => {
    let end = at + 1 < starts.length ? starts[at + 1]! - 3 : es.length
    while (end > start && es[end - 1] === 0) end--
    const rbsp: Array<number> = []
    for (let i = start; i < end; i++) if (!(es[i] === 3 && i >= start + 2 && es[i - 1] === 0 && es[i - 2] === 0)) rbsp.push(es[i]!)
    return Uint8Array.from(rbsp)
  })
}

/** CBC under `under` over the 16-byte blocks of `bytes` at `blocks`, chained across them from the IV, in place. */
const decryptBlocks = (bytes: Uint8Array, blocks: ReadonlyArray<number>, under: Uint8Array) => {
  const decipher = createDecipheriv("aes-128-cbc", under, IV).setAutoPadding(false)
  const clear = decipher.update(concat(...blocks.map((at) => bytes.subarray(at, at + 16))))
  blocks.forEach((at, n) => bytes.set(clear.subarray(n * 16, n * 16 + 16), at))
  return bytes
}

/** Apple SAMPLE-AES 2.2.2: a slice NAL over 48 bytes keeps 32 clear, then one 16-byte block in ten is encrypted while more than 16 remain. */
const openedNal = (nal: Uint8Array, under: Uint8Array) => {
  const type = nal[0]! & 0x1f
  if ((type !== 1 && type !== 5) || nal.length <= 48) return nal
  const blocks: Array<number> = []
  for (let at = 32; nal.length - at > 16; at += 160) blocks.push(at)
  return decryptBlocks(nal.slice(), blocks, under)
}

/** ISO/IEC 13818-7 6.2: the ADTS frames an audio PES carries. */
const adtsOf = (es: Uint8Array) => {
  const frames: Array<Uint8Array> = []
  for (let at = 0; at + 7 <= es.length;) {
    const length = ((es[at + 3]! & 0x03) << 11) | (es[at + 4]! << 3) | (es[at + 5]! >> 5)
    frames.push(es.subarray(at, at + length))
    at += length
  }
  return frames
}

/** Apple SAMPLE-AES 2.3.2: after the ADTS header and a 16-byte clear leader, every whole block is encrypted. */
const openedAdts = (frame: Uint8Array, under: Uint8Array) => {
  const from = ((frame[1]! & 0x01) === 1 ? 7 : 9) + 16
  const blocks = Array.from({ length: Math.max(0, Math.floor((frame.length - from) / 16)) }, (_, n) => from + n * 16)
  return decryptBlocks(frame.slice(), blocks, under)
}

/** Every NAL unit or ADTS frame of a TS's one elementary stream as hex, opened under SAMPLE-AES with `under` when given. */
const unitsOf = (ts: Uint8Array, under: Uint8Array | undefined) => {
  const [stream] = pmtOf(ts).streams
  const video = stream!.type === 0x1b || stream!.type === 0xdb
  const units = esOf(ts, stream!.pid).flatMap((es) => (video ? nalsOf(es) : adtsOf(es)))
  return units.map((unit) => {
    if (under === undefined) return hexOf(unit)
    return hexOf(video ? openedNal(unit, under) : openedAdts(unit, under))
  })
}

describe("a low-latency FairPlay live stream listing MPEG-TS", () => {
  const sealed = () => originWithKeys(() => fairplay)

  it("lists SAMPLE-AES before its parts, each part opening alone and the parts joined as the segment", async () => {
    await using live = sealed()
    await pushing(live)
    const listed = await playlistOf(live)
    assert.deepStrictEqual(keysOf(listed), [{ segment: "0.ts", method: "SAMPLE-AES", uri: `skd://${hexOf(kid)}`, iv: `0x${hexOf(IV)}` }])
    assert.isBelow(listed.indexOf("#EXT-X-KEY"), listed.indexOf("#EXT-X-PART:"))
    assert.strictEqual(hintIn(listed), "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"1.0.ts\"")
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const paths = ["0.0.ts", "0.1.ts", "1.0.ts"]
    const clear = await clearOf(paths)
    const parts: Array<Uint8Array> = []
    for (const [at, path] of paths.entries()) {
    const sealed = (await serving(live, `v0/${path}`)).body
    parts.push(sealed)
    assert.isTrue(transportOf(sealed).whole, path)
    assert.strictEqual(pmtOf(sealed).streams[0]!.type, 0xdb, path)
    assert.notDeepEqual(unitsOf(sealed, undefined), unitsOf(clear[at]!, undefined), `${path} went out clear`)
    assert.deepStrictEqual(unitsOf(sealed, key), unitsOf(clear[at]!, undefined), path)
    }
    const whole = (await serving(live, "v0/0.ts")).body
    assert.deepStrictEqual(whole, concat(parts[0]!, parts[1]!))
    assert.isTrue(continuous(whole))
    const growing = await served(live.origin, "ch1", "v0/1.ts", { range: "bytes=0-" })
    assert.deepStrictEqual(growing.body, parts[2], "the segment being written is its parts as muxed, never sealed again")
  })

  it("keeps its parts and segments apart from the AES-128 ones of the same key, whichever was served first", async () => {
    let signalled = false
    await using live = originWithKeys(() => (signalled ? fairplay : aes128Of))
    await pushing(live)
    await push(live, "ch1/v0/1.cmfv", concat(C, D))
    const { origin } = live
    const complete = ["0.0.ts", "0.1.ts", "0.ts", "1.0.ts"]
    /** Segment 1 is being written, so a range of it is served from its parts. */
    const responded = async () => {
      const each: Array<Served> = []
      for (const path of complete) each.push(await served(origin, "ch1", `v0/${path}`))
      return [each, await served(origin, "ch1", "v0/1.ts", { range: "bytes=0-" }), await served(origin, "ch1", "v0/index.m3u8")] as const
    }
    const [sealed, sealedGrowing, sealedListed] = await responded()
    signalled = true
    const [muxed, muxedGrowing, muxedListed] = await responded()
    assert.notStrictEqual(muxedListed.headers.etag, sealedListed.headers.etag, "the playlist states another method")
    const clear = await clearOf(complete)
    for (const [at, path] of complete.entries()) {
    assert.isFalse(transportOf((sealed[at]!).body).whole, `${path} under AES-128`)
    assert.isTrue(transportOf((muxed[at]!).body).whole, `${path} under SAMPLE-AES`)
    assert.notStrictEqual(muxed[at]!.headers.etag, sealed[at]!.headers.etag, path)
    assert.deepStrictEqual(unitsOf((muxed[at]!).body, key), unitsOf(clear[at]!, undefined), path)
    }
    assert.isFalse(transportOf(sealedGrowing.body).whole)
    assert.deepStrictEqual(muxedGrowing.body, (muxed[3]!).body, "the segment being written, as its one part")
  })
})
