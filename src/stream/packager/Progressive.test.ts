import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it, vi } from "vitest"
import { staticProtection } from "beeframe/packager/drm/Domain"
import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  CustomSource,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  getSegmentDecodeTime,
  Input,
  iterateIsobmffBoxes,
  Mp4OutputFormat,
  Output,
  serializeManifest,
  type Source,
  type SourceRef
} from "mediabunny"
import { fileOf, indexOf, initOf, type SegmentIndex, segmentOf, type StreamFiles, trimmed } from "./Engine.ts"
import { hlsMediaOf, manifestOf, PLAIN_MANIFEST, type MediaPlaylistOptions, SERVE_NAMING } from "./Manifest.ts"
import { AD_MARKERS } from "./Markers.ts"
import { PLAIN_WRITING } from "./Progressive.ts"
import { serve, SERVE_DEFAULTS } from "./Serve.ts"
import { ran } from "beeframe/gen/Testing"
import { responseOf, heldFetch } from "./fixtures/Served.ts"
import { streamsOf } from "./Stream.ts"

const mediaOf = (index: SegmentIndex, id: string, more: Partial<MediaPlaylistOptions> = {}) =>
  hlsMediaOf(index, index.renditions.find((each) => each.id === id)!, { segments: "cmaf", protection: undefined, live: undefined, partial: undefined, naming: SERVE_NAMING, file: undefined, epoch: undefined, targetDuration: undefined, markers: AD_MARKERS, reports: [], start: null, ...more })


const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name))

const trackOf = async (input: Input, kind: "video" | "audio") => {
  const track = kind === "video" ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack()
  if (track === null) throw new Error(`no ${kind} track`)
  return track
}

const packetsOf = async (bytes: Uint8Array, kind: "video" | "audio") => {
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const packets: Array<EncodedPacket> = []
  for await (const packet of new EncodedPacketSink(await trackOf(input, kind)).packets()) packets.push(packet)
  return packets
}

/** One non-fragmented MP4 holding the video and the audio fixtures, interleaved and with its `moov` after the media. */
const progressive = async () => {
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target })
  const feeds = await Promise.all((["video", "audio"] as const).map(async (kind) => {
    const input = new Input({ source: new BufferSource(fixture(`cmaf-${kind}-sidx.mp4`)), formats: ALL_FORMATS })
    const track = await trackOf(input, kind)
    const packets = await packetsOf(fixture(`cmaf-${kind}-sidx.mp4`), kind)
    if (track.isVideoTrack()) {
      const source = new EncodedVideoPacketSource((await track.getCodec())!)
      output.addVideoTrack(source)
      const decoderConfig = (await track.getDecoderConfig())!
      return { packets, add: (packet: EncodedPacket, first: boolean) => source.add(packet, first ? { decoderConfig } : undefined) }
    }
    const source = new EncodedAudioPacketSource((await track.getCodec())!)
    output.addAudioTrack(source)
    const decoderConfig = (await track.getDecoderConfig())!
    return { packets, add: (packet: EncodedPacket, first: boolean) => source.add(packet, first ? { decoderConfig } : undefined) }
  }))
  await output.start()
  const [video, audio] = feeds
  let [v, a] = [0, 0]
  while (v < video!.packets.length || a < audio!.packets.length) {
    const nextVideo = video!.packets[v]
    const nextAudio = audio!.packets[a]
    if (nextAudio === undefined || (nextVideo !== undefined && nextVideo.timestamp <= nextAudio.timestamp)) await video!.add(nextVideo!, v++ === 0)
    else await audio!.add(nextAudio, a++ === 0)
  }
  await output.finalize()
  return new Uint8Array(target.buffer!)
}

const FILE = await progressive()

/** The video fixture played `times` over as one progressive file with its `moov` last: long enough that reading all of it shows. */
const looped = async (times: number) => {
  const bytes = fixture("cmaf-video-sidx.mp4")
  const track = await trackOf(new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS }), "video")
  if (!track.isVideoTrack()) throw new Error("not a video track")
  const packets = await packetsOf(bytes, "video")
  const seconds = await track.computeDuration()
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target })
  const source = new EncodedVideoPacketSource((await track.getCodec())!)
  output.addVideoTrack(source)
  await output.start()
  const decoderConfig = (await track.getDecoderConfig())!
  for (let loop = 0; loop < times; loop++) {
    for (const [at, packet] of packets.entries()) {
      const shifted = packet.clone({ timestamp: packet.timestamp + loop * seconds, decodeTimestamp: packet.decodeTimestamp + loop * seconds })
      await source.add(shifted, loop === 0 && at === 0 ? { decoderConfig } : undefined)
    }
  }
  await output.finalize()
  return new Uint8Array(target.buffer!)
}
const SECONDS = 2

/** These refs live as long as the file: a dropped one is collected and takes its source with it. */
const refs: Array<SourceRef> = []
const owned = <S extends Source>(source: S) => {
  refs.push(source.ref())
  return source
}

const filesOver = (source: Source): StreamFiles => ({
  name: "progressive",
  renditions: [{ id: "v0", kind: "video", source }, { id: "a0", kind: "audio", source }]
})

const files = filesOver(owned(new BufferSource(FILE)))
const INDEX = await ran(indexOf(files, SECONDS, PLAIN_WRITING))
const renditionOf = (id: string) => INDEX.renditions.find((each) => each.id === id)!

const mdatOf = (bytes: Uint8Array) => {
  const mdat = [...iterateIsobmffBoxes(bytes)].find(({ type }) => type === "mdat")!
  return bytes.subarray(mdat.start + mdat.headerSize, mdat.start + mdat.size)
}

const childOf = (bytes: Uint8Array, type: string, parent?: { start: number; headerSize: number; size: number }) => {
  const found = [...iterateIsobmffBoxes(bytes, parent && parent.start + parent.headerSize, parent && parent.start + parent.size)]
    .find((box) => box.type === type)
  if (found === undefined) throw new Error(`no ${type}`)
  return found
}

const sequenceOf = (fragment: Uint8Array) => {
  const mfhd = childOf(fragment, "mfhd", childOf(fragment, "moof"))
  return new DataView(fragment.buffer, fragment.byteOffset, fragment.byteLength).getUint32(mfhd.start + mfhd.headerSize + 4)
}

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const cbcs = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })
const cenc = staticProtection({ scheme: "cenc", kid, key, systems: ["clearkey"] })

describe("a progressive source", () => {
  it("is generated without a single moof, so it reaches the progressive path", () => {
    const boxes = [...iterateIsobmffBoxes(FILE)].map(({ type }) => type)
    assert.notInclude(boxes, "moof")
    assert.isBelow(boxes.indexOf("mdat"), boxes.indexOf("moov"))
  })

  // The audio runs to 6.04 s, so a sample on or after 6 s opens a fourth segment the video has no sync sample for.
  it("is cut at the first sync sample on or after each multiple of the target, and audio at the frame straddling it, alike in every rendition", () => {
    const video = renditionOf("v0")
    const audio = renditionOf("a0")
    assert.deepStrictEqual(video.segments.map(({ n }) => n), [1, 2, 3])
    assert.deepStrictEqual(video.segments.map(({ start }) => start), [0.08, 2.08, 4.08])
    assert.deepStrictEqual(audio.segments.map(({ n }) => n), [1, 2, 3, 4])
    for (const [position, segment] of audio.segments.entries()) {
      assert.isAtMost(segment.start, position * SECONDS + 1e-9, "never after the boundary, so no audio segment outlasts its video one")
      assert.isBelow(position * SECONDS - segment.start, 0.05, "within one audio frame of the boundary")
    }
    for (const rendition of [video, audio]) {
      for (const [position, segment] of rendition.segments.entries()) {
        const next = rendition.segments[position + 1]
        if (next !== undefined) assert.closeTo(segment.start + segment.duration, next.start, 1e-9)
      }
      assert.isAbove(rendition.segments.at(-1)!.duration, 0)
      assert.strictEqual(rendition.init._tag, "Made")
    }
    assert.match(video.codecs!, /^avc1\./)
    assert.match(audio.codecs!, /^mp4a\./)
    assert.strictEqual(video.width, 160)
  })

  it("lists its segments in the master playlist, each media playlist and the MPD", () => {
    const master = serializeManifest(manifestOf(INDEX, "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
    assert.include(master, "v0/index.m3u8")
    assert.include(master, "a0/index.m3u8")
    for (const id of ["v0", "a0"]) {
      const media = serializeManifest(mediaOf(INDEX, id, { segments: "cmaf" }))
      assert.deepStrictEqual(media.match(/^\d+\.m4s$/gm), renditionOf(id).segments.map(({ n }) => `${n}.m4s`))
      const durations = [...media.matchAll(/#EXTINF:([\d.]+),/g)].map(([, seconds]) => Number(seconds))
      renditionOf(id).segments.forEach((segment, position) => assert.closeTo(durations[position]!, segment.duration, 1e-3))
    }
    const mpd = serializeManifest(manifestOf(INDEX, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
    assert.include(mpd, "v0/init.mp4")
    assert.include(mpd, "<SegmentTimeline>")
  })

  it("writes each segment as one CMAF fragment whose samples are the source's for that time, on the source's timeline", async () => {
    for (const [id, kind] of [["v0", "video"], ["a0", "audio"]] as const) {
      const rendition = renditionOf(id)
      const source = await packetsOf(FILE, kind)
      const init = await ran(initOf(INDEX, id, undefined, fileOf(files.renditions[0]!.source), undefined))
      for (const segment of rendition.segments) {
        const served = await ran(segmentOf(INDEX, id, segment.n, fileOf(files.renditions[0]!.source), undefined))
        assert.deepStrictEqual([...iterateIsobmffBoxes(served)].map(({ type }) => type), ["styp", "sidx", "moof", "mdat"])
        const written = await packetsOf(new Uint8Array([...init, ...served]), kind)
        assert.closeTo(Math.min(...written.map(({ timestamp }) => timestamp)), segment.start, 1e-6, `${id} ${segment.n} presents at its start, under the init's edit list`)
        const expected = source.filter(({ timestamp }) => timestamp >= segment.start - 1e-6 && timestamp < segment.start + segment.duration - 1e-6)
        assert.strictEqual(written.length, expected.length, `${id} ${segment.n}`)
        for (const [at, packet] of written.entries()) {
          assert.deepStrictEqual(packet.data, expected[at]!.data, `${id} ${segment.n} sample ${at}`)
          assert.strictEqual(packet.type, expected[at]!.type)
          assert.closeTo(packet.timestamp, expected[at]!.timestamp, 1e-6)
          assert.closeTo(packet.duration, expected[at]!.duration, 1e-6)
        }
      }
    }
  })

  it("writes the same init and segment bytes when indexed again a second later, as another instance would", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.now() + 1100)
    const again = await ran(indexOf(files, SECONDS, PLAIN_WRITING)).finally(() => vi.useRealTimers())
    const file = fileOf(files.renditions[0]!.source)
    for (const id of ["v0", "a0"]) {
      assert.deepStrictEqual(await ran(initOf(again, id, undefined, file, undefined)), await ran(initOf(INDEX, id, undefined, file, undefined)), `${id} init`)
      assert.deepStrictEqual(await ran(segmentOf(again, id, 1, file, undefined)), await ran(segmentOf(INDEX, id, 1, file, undefined)), `${id} segment 1`)
    }
  })

  it("numbers each fragment by its segment, the same whichever window lists it", async () => {
    const source = files.renditions[0]!.source
    for (const segment of renditionOf("v0").segments) {
      assert.strictEqual(sequenceOf(await ran(segmentOf(INDEX, "v0", segment.n, fileOf(source), undefined))), (segment.n - 1) * 1000 + 1)
    }
    const windowed = trimmed(INDEX, { start: 2.5, end: 6 })
    assert.isTrue(windowed.ok)
    if (!windowed.ok) return
    const first = await ran(segmentOf(windowed.value, "v0", windowed.value.renditions[0]!.segments[0]!.n, fileOf(source), undefined))
    assert.deepStrictEqual(first, await ran(segmentOf(INDEX, "v0", 2, fileOf(source), undefined)))
  })

  it("reads the sample table and that segment's samples, of a long source, never the rest of its media", async () => {
    const long = await looped(100)
    const recording = (reads: Array<readonly [number, number]>) =>
      owned(new CustomSource({
        getSize: () => long.length,
        read: (start, end) => {
          reads.push([start, end])
          return long.subarray(start, end)
        }
      }))
    const indexing: Array<readonly [number, number]> = []
    const index = await ran(indexOf({ name: "long", renditions: [{ id: "v0", kind: "video", source: recording(indexing) }] }, SECONDS, PLAIN_WRITING))
    const serving: Array<readonly [number, number]> = []
    await ran(segmentOf(index, "v0", 150, fileOf(recording(serving)), cbcs))
    const mdat = childOf(long, "mdat")
    const media = (reads: ReadonlyArray<readonly [number, number]>) =>
      reads.reduce((sum, [start, end]) => sum + Math.max(0, Math.min(end, mdat.start + mdat.size) - Math.max(start, mdat.start)), 0)
    assert.strictEqual(index.renditions[0]!.segments.length, 300)
    assert.isBelow(media(indexing), mdat.size / 20, "indexing read the media rather than the sample table")
    assert.isAbove(media(serving), 0)
    assert.isBelow(media(serving), mdat.size / 20, "a segment read the media of other segments")
  })

  it("encrypts a segment that mp4decrypt takes back to the clear fragment", async () => {
    const source = files.renditions[0]!.source
    const scratch = mkdtempSync(join(tmpdir(), "progressive-decrypt-"))
    try {
      for (const protection of [cbcs, cenc]) {
        const clear = mdatOf(await ran(segmentOf(INDEX, "v0", 2, fileOf(source), undefined)))
        const init = await ran(initOf(INDEX, "v0", undefined, fileOf(source), protection))
        const sealed = await ran(segmentOf(INDEX, "v0", 2, fileOf(source), protection))
        assert.notDeepEqual(mdatOf(sealed), clear, protection.scheme)
        const file = join(scratch, `${protection.scheme}.mp4`)
        writeFileSync(file, new Uint8Array([...init, ...sealed]))
        const out = join(scratch, `${protection.scheme}-clear.mp4`)
        execFileSync("mp4decrypt", ["--key", `1:${hexOf(key)}`, file, out], { stdio: "ignore" })
        assert.deepStrictEqual(mdatOf(new Uint8Array(readFileSync(out))), clear, protection.scheme)
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

const AAC_FRAME = 1024
/** Six seconds of the AAC `encode` writes, its priming frame at -1024/48000 s. */
const primed = owned(new BufferSource(fixture("aac-primed.mp4")))
const primedIndex = await ran(indexOf({ name: "primed", renditions: [{ id: "a0", kind: "audio", source: primed }] }, SECONDS, PLAIN_WRITING))
const primedAudio = primedIndex.renditions[0]!
const primedInit = await ran(initOf(primedIndex, "a0", undefined, fileOf(primed), undefined))
const primedServed = await Promise.all(primedAudio.segments.map(({ n }) => ran(segmentOf(primedIndex, "a0", n, fileOf(primed), undefined))))

describe("an AAC source with encoder priming", () => {
  it("states each segment's tfdt where the one before it ends, on the init's edit list", async () => {
    for (const [at, segment] of primedServed.entries()) {
      const next = primedServed[at + 1]
      if (next === undefined) continue
      const frames = (await packetsOf(new Uint8Array([...primedInit, ...segment]), "audio")).length
      assert.strictEqual(getSegmentDecodeTime(next), getSegmentDecodeTime(segment)! + frames * AAC_FRAME, `segment ${at + 2}`)
    }
  })

  it("serves the source's packets, packet for packet, at the source's times", async () => {
    const source = await packetsOf(fixture("aac-primed.mp4"), "audio")
    const written = await packetsOf(new Uint8Array([...primedInit, ...primedServed.flatMap((segment) => [...segment])]), "audio")
    assert.strictEqual(source[0]!.timestamp, -AAC_FRAME / 48000, "the fixture carries its priming")
    assert.strictEqual(written.length, source.length)
    for (const [at, packet] of written.entries()) {
      assert.deepStrictEqual(packet.data, source[at]!.data, `packet ${at}`)
      assert.closeTo(packet.timestamp, source[at]!.timestamp, 1e-9, `packet ${at}`)
    }
  })
})

describe("a fragmented source beside it", () => {
  it("is still served its own init and segment bytes, unchanged", async () => {
    for (const name of ["cmaf-video-sidx.mp4", "cmaf-video-nosidx.mp4"]) {
      const bytes = fixture(name)
      const source = owned(new BufferSource(bytes))
      const index = await ran(indexOf({ name: "cmaf", renditions: [{ id: "v0", kind: "video", source }] }, SECONDS, PLAIN_WRITING))
      const [rendition] = index.renditions
      const init = rendition!.init
      if (init._tag !== "InFile") throw new Error(`${name}: a fragmented source's init is a range of it`)
      assert.deepStrictEqual(
        await ran(initOf(index, "v0", undefined, fileOf(source), undefined)),
        new Uint8Array(bytes.subarray(init.begin, init.end + 1)),
        name
      )
      for (const segment of rendition!.segments) {
        const { location } = segment
        if (location._tag !== "InFile") throw new Error(`${name}: segment ${segment.n} is not a range of the source`)
        assert.deepStrictEqual(
          await ran(segmentOf(index, "v0", segment.n, fileOf(source), undefined)),
          new Uint8Array(bytes.subarray(location.begin, location.end + 1)),
          `${name} ${segment.n}`
        )
      }
    }
  })
})

describe("Serve.fetch over a progressive stream", () => {
  const streams = streamsOf({
    progressive: {
      source: { files: ["https://store.example/progressive.mp4"] },
      protection: (tracks) => ({ ...cbcs, keys: tracks.map((trackId) => ({ trackId, kid, key })) })
    }
  })
  const originOver = (seconds: number) =>
    serve({ ...SERVE_DEFAULTS, fetch: heldFetch(() => ({ bytes: FILE, etag: `"progressive"` })), progressiveSegmentSeconds: seconds, streamOf: streams })
  const cutBy = async (seconds: number) => {
    const origin = originOver(seconds)
    try {
      const media = new TextDecoder().decode((await responseOf(origin, "progressive", "v0/index.m3u8")).body)
      return { listed: media.match(/^\d+\.m4s$/gm)?.length, second: await responseOf(origin, "progressive", "v0/2.m4s") }
    } finally {
      await origin.close()
    }
  }

  it("is cut again, under another etag, by an origin set to another segment duration", async () => {
    const [two, four] = [await cutBy(SECONDS), await cutBy(2 * SECONDS)]
    assert.strictEqual(two.listed, 3)
    assert.strictEqual(four.listed, 2)
    assert.notStrictEqual(two.second.headers.etag, four.second.headers.etag)
    const fourIndex = await ran(indexOf(files, 2 * SECONDS, PLAIN_WRITING))
    assert.deepStrictEqual(four.second.body, await ran(segmentOf(fourIndex, "v0", 2, fileOf(files.renditions[0]!.source), cbcs)))
  })

  it("serves its playlists and a protected init and segment", async () => {
    const origin = originOver(SECONDS)
    try {
      const text = async (path: string) => new TextDecoder().decode((await responseOf(origin, "progressive", path)).body)
      assert.include(await text("master.m3u8"), "v0/index.m3u8")
      const media = await text("v0/index.m3u8")
      assert.include(media, "#EXT-X-KEY:METHOD=SAMPLE-AES")
      assert.deepStrictEqual(media.match(/^\d+\.m4s$/gm), ["1.m4s", "2.m4s", "3.m4s"])
      const segment = await responseOf(origin, "progressive", "v0/3.m4s")
      assert.strictEqual(segment.status, 200)
      assert.deepStrictEqual(segment.body, await ran(segmentOf(INDEX, "v0", 3, fileOf(files.renditions[0]!.source), cbcs)))
      const init = await responseOf(origin, "progressive", "v0/init.mp4")
      assert.deepStrictEqual(init.body, await ran(initOf(INDEX, "v0", undefined, fileOf(files.renditions[0]!.source), cbcs)))
    } finally {
      await origin.close()
    }
  })
})
