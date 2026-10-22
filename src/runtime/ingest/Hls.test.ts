import { base64Of, hexOf } from "beeframe/base/Bytes"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testReceiverOf, type TestReceiver } from "./fixtures/Ingest.ts"
import { assert, describe, it } from "vitest"
import {
  addScte35Section,
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MpegTsOutputFormat,
  Output
} from "mediabunny"
import { encodeCue, SCTE35_SCHEMES } from "beeframe/scte35"
import { memoryStore } from "beeframe/store/Store"
import { isMpegTs } from "beeframe/ts"
import { hlsObjectOf, listedPathOf, renditionOf } from "./Hls.ts"
import { INGEST_DEFAULTS } from "./Ingest.ts"
import { WHOLE_WINDOW } from "./Live.ts"
import { durationsOf, eventsOf, trackIn } from "./Window.ts"

interface Capture {
  readonly userAgent: string
  readonly pushes: ReadonlyArray<{ readonly method: "PUT" | "DELETE"; readonly path: string; readonly file?: string }>
}

/** ffmpeg 8's `-f hls -method PUT -http_persistent 1`, two variants of muxed H.264 and AAC, captured off the wire. */
const captureOf = (folder: string) => {
  const dir = join(import.meta.dirname, "fixtures", folder)
  const capture: Capture = JSON.parse(readFileSync(join(dir, "pushes.json"), "utf8"))
  return { ...capture, bytesOf: (file: string) => new Uint8Array(readFileSync(join(dir, file))) }
}

const TS = captureOf("hls-ts")
const FMP4 = captureOf("hls-fmp4")

const urlOf = (path: string) => `http://receiver.test/${path}`

const sent = (ingest: TestReceiver, method: string, path: string, body?: Uint8Array) => ingest.fetch(new Request(urlOf(path), body === undefined ? { method } : { method, body }))

const replayed = async (ingest: TestReceiver, capture: typeof TS, channel = "ch1") => {
  const statuses: Array<number> = []
  for (const push of capture.pushes) {
    const path = push.path.replace(/^ch1\//, `${channel}/`)
    statuses.push((await sent(ingest, push.method, path, push.file === undefined ? undefined : capture.bytesOf(push.file))).status)
  }
  return statuses
}

const receiving = () => testReceiverOf({ ...INGEST_DEFAULTS, windowSeconds: 60, store: memoryStore() })

const listedOf = async (ingest: TestReceiver, channel: string) => (await ingest.liveSourceOf(channel).window()).listed(WHOLE_WINDOW)

describe("reading an HLS push", () => {
  it("names a playlist and the segments HLS ingest takes, by extension", () => {
    assert.deepStrictEqual(["a.m3u8", "a_00001.ts", "a.m4s", "init.mp4", "v0.cmfv", "Segment(1)"].map(hlsObjectOf), ["playlist", "segment", "segment", "segment", undefined, undefined])
  })

  it("holds MPEG-TS to whole packets that open on the sync byte", () => {
    const packets = new Uint8Array(376).map((_, at) => (at % 188 === 0 ? 0x47 : 0))
    assert.isTrue(isMpegTs(packets))
    assert.isFalse(isMpegTs(packets.subarray(0, 300)))
    assert.isFalse(isMpegTs(new Uint8Array(376)))
  })

  it("resolves a listed URI against its playlist, and never out of the receiver", () => {
    assert.strictEqual(listedPathOf("ch1/stream_0.m3u8", "stream_0_00001.ts"), "ch1/stream_0_00001.ts")
    assert.strictEqual(listedPathOf("ch1/v0/index.m3u8", "../a/1.ts"), "ch1/a/1.ts")
    assert.isUndefined(listedPathOf("ch1/v0/index.m3u8", "http://elsewhere.test/1.ts"))
    assert.strictEqual(listedPathOf("ch1/v0/index.m3u8", "a%2541.ts"), "ch1/v0/a%2541.ts", "decoded once, by the path it is read as")
    assert.strictEqual(renditionOf("main", "stream_0.m3u8"), "stream_0")
    assert.strictEqual(renditionOf("v0/hd", "index.m3u8"), "v0_hd_index")
  })
})

describe("HLS ingest of ffmpeg's push", () => {
  it("answers 201 for a new name, 204 for a re-pushed playlist and a DELETE, and takes every push", async () => {
    const ingest = receiving()
    const statuses = await replayed(ingest, TS)
    const expected = TS.pushes.map((push, at) => {
      if (push.method === "DELETE") return 204
      return TS.pushes.slice(0, at).some((earlier) => earlier.path === push.path) ? 204 : 201
    })
    assert.deepStrictEqual(statuses, expected)
  })

  it("offers each variant's MPEG-TS remuxed into a CMAF video and audio rendition, numbered by media sequence", async () => {
    const ingest = receiving()
    await replayed(ingest, TS)
    const live = await listedOf(ingest, "ch1")
    const renditions = live!.index.renditions
    assert.deepStrictEqual(renditions.map(({ id }) => id), ["stream_0", "stream_0-audio", "stream_1", "stream_1-audio"])
    assert.deepStrictEqual(renditions.map(({ kind }) => kind), ["video", "audio", "video", "audio"])
    assert.deepStrictEqual(renditions.map(({ width }) => width), [160, null, 128, null])
    assert.match(renditions[0]!.codecs!, /^avc1\./)
    assert.match(renditions[1]!.codecs!, /^mp4a\.40\.2/)
    assert.deepStrictEqual(renditions[0]!.segments.map(({ n }) => n), [0, 1, 2, 3, 4, 5], "every segment ffmpeg listed, the ones it later deleted among them")
    const window = await ingest.windowOf("ch1")
    assert.deepStrictEqual(durationsOf(trackIn(window, "stream_0")!).map((seconds) => Number(seconds.toFixed(3))), [1, 1, 1, 1, 1, 1])
    assert.strictEqual(trackIn(window, "stream_0")!.segments[0]!.decodeTime / trackIn(window, "stream_0")!.timescale > 1.4, true, "on the timeline the TS stated")
  })

  it("serves a remuxed segment's bytes as one CMAF track that demuxes to the pushed frames", async () => {
    const ingest = receiving()
    await replayed(ingest, TS)
    const window = await ingest.windowOf("ch1")
    const video = trackIn(window, "stream_0")!
    const init = (await ingest.bytesOf(video.initStoredAt!))!
    const segment = (await ingest.bytesOf(video.segments[2]!.key))!
    const input = new Input({ source: new BufferSource(new Uint8Array([...init, ...segment])), formats: ALL_FORMATS })
    let frames = 0
    for await (const _ of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) frames += 1
    assert.strictEqual(frames, 25, "one second at 25 fps")
  })

  it("copies H.264 from MPEG-TS into an avc1 sample entry, its parameter sets out of band, frame for frame", async () => {
    const ingest = receiving()
    await replayed(ingest, TS)
    const video = trackIn(await ingest.windowOf("ch1"), "stream_0")!
    const init = (await ingest.bytesOf(video.initStoredAt!))!
    const segment = (await ingest.bytesOf(video.segments[2]!.key))!
    const pushed = TS.pushes.filter(({ file, path }) => file !== undefined && /stream_0_\d+\.ts$/.test(path))[2]!
    const directory = mkdtempSync(join(tmpdir(), "remux-"))
    try {
      const probed = (name: string, bytes: Uint8Array, entry: string) => {
        writeFileSync(join(directory, name), bytes)
        return execFileSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", `stream=${entry}`, "-of", "default=nw=1:nk=1", join(directory, name)]).toString().split("\n")[0]
      }
      const remuxed = new Uint8Array([...init, ...segment])
      assert.strictEqual(probed("remuxed.mp4", remuxed, "codec_tag_string"), "avc1")
      assert.strictEqual(probed("remuxed.mp4", remuxed, "nb_read_frames"), probed("pushed.ts", TS.bytesOf(pushed.file!), "nb_read_frames"))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("reads fragmented MP4 after the init its EXT-X-MAP names, muxed tracks split apart", async () => {
    const ingest = receiving()
    await replayed(ingest, FMP4)
    const live = await listedOf(ingest, "ch1")
    assert.deepStrictEqual(live!.index.renditions.map(({ id }) => id), ["stream_0", "stream_0-audio", "stream_1", "stream_1-audio"])
    assert.deepStrictEqual(live!.index.renditions[0]!.segments.map(({ n }) => n), [0, 1, 2])
  })

  it("registers a segment once, however often a playlist lists it again", async () => {
    const ingest = receiving()
    await replayed(ingest, TS)
    const before = (await ingest.windowOf("ch1")).pushes
    const last = TS.pushes.findLast((push) => push.path === "ch1/stream_0.m3u8")!
    assert.strictEqual((await sent(ingest, "PUT", last.path, TS.bytesOf(last.file!))).status, 204)
    assert.strictEqual((await ingest.windowOf("ch1")).pushes, before, "nothing new was listed, so the window did not move")
  })
})

const refusalOf = async (response: Response) => ({ status: response.status, tag: JSON.parse(await response.text())._tag })

describe("HLS ingest statuses", () => {
  it("answers 404 to a DELETE of a segment it does not hold", async () => {
    const ingest = receiving()
    assert.deepStrictEqual(await refusalOf(await sent(ingest, "DELETE", "ch1/stream_0_00009.ts")), { status: 404, tag: "ObjectNotFound" })
  })

  it("answers 400 to a playlist that is not one and to MPEG-TS cut short, and 415 to media it does not re-package", async () => {
    const ingest = receiving()
    assert.deepStrictEqual(await refusalOf(await sent(ingest, "PUT", "ch1/stream_0.m3u8", new TextEncoder().encode("<html>"))), { status: 400, tag: "MalformedPush" })
    assert.deepStrictEqual(await refusalOf(await sent(ingest, "PUT", "ch1/a_1.ts", TS.bytesOf("stream_0_00000.ts.bin").subarray(0, 1000))), { status: 400, tag: "MalformedPush" })
    assert.deepStrictEqual(await refusalOf(await sent(ingest, "PUT", "ch1/a_1.ts", new TextEncoder().encode("not media"))), { status: 415, tag: "UnsupportedMedia" })
  })

  it("answers 400 to a playlist listing a URI whose escape is malformed", async () => {
    const playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,\nseg%zz.ts\n"
    assert.deepStrictEqual(await refusalOf(await sent(receiving(), "PUT", "ch1/stream_0.m3u8", new TextEncoder().encode(playlist))), { status: 400, tag: "MalformedPush" })
  })
})

describe("a listed segment that does not demux", () => {
  it("fails the playlist push naming it, and still takes the segments listed beside it", async () => {
    const ingest = receiving()
    const garbage = new Uint8Array(188 * 4).map((_, at) => (at % 188 === 0 ? 0x47 : 0))
    assert.strictEqual((await sent(ingest, "PUT", "ch1/stream_0_00000.ts", garbage)).status, 201)
    assert.strictEqual((await sent(ingest, "PUT", "ch1/stream_0_00001.ts", TS.bytesOf("stream_0_00001.ts.bin"))).status, 201)
    const refused = await sent(ingest, "PUT", "ch1/stream_0.m3u8", TS.bytesOf("06-stream_0.m3u8"))
    assert.strictEqual(refused.status, 400)
    const body = await refused.text()
    assert.strictEqual(JSON.parse(body)._tag, "MalformedPush")
    assert.include(body, "stream_0_00000.ts")
    assert.lengthOf((await listedOf(ingest, "ch1"))!.index.renditions[0]!.segments, 1, "the segment beside it is in the window")
  })
})

/** A captured TS segment muxed again with an SCTE-35 PID carrying `section`, as an encoder relaying a splice writes it. */
const withScte35 = async (ts: Uint8Array, section: Uint8Array) => {
  const input = new Input({ source: new BufferSource(ts), formats: ALL_FORMATS })
  const [video, audio] = [(await input.getPrimaryVideoTrack())!, (await input.getPrimaryAudioTrack())!]
  const target = new BufferTarget()
  const output = new Output({ format: new MpegTsOutputFormat({ scte35Pid: 0x1f00 }), target })
  const videoSource = new EncodedVideoPacketSource((await video.getCodec())!)
  const audioSource = new EncodedAudioPacketSource((await audio.getCodec())!)
  output.addVideoTrack(videoSource)
  output.addAudioTrack(audioSource)
  await output.start()
  addScte35Section(output, section)
  let first = true
  for await (const packet of new EncodedPacketSink(video).packets()) {
    await videoSource.add(packet, first ? { decoderConfig: (await video.getDecoderConfig())! } : undefined)
    first = false
  }
  first = true
  for await (const packet of new EncodedPacketSink(audio).packets()) {
    await audioSource.add(packet, first ? { decoderConfig: (await audio.getDecoderConfig())! } : undefined)
    first = false
  }
  await output.finalize()
  return new Uint8Array(target.buffer!)
}

const playlistOf = (lines: ReadonlyArray<string>) =>
  new TextEncoder().encode(["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-TARGETDURATION:1", "#EXT-X-MEDIA-SEQUENCE:0", ...lines, ""].join("\n"))

const scte35In = async (ingest: TestReceiver, channel: string) =>
  eventsOf(trackIn(await ingest.windowOf(channel), "stream_0")!).filter(({ scheme }) => scheme === SCTE35_SCHEMES.inband)

describe("SCTE-35 in an HLS push", () => {
  const SEGMENTS = ["stream_0_00000.ts", "stream_0_00001.ts"]

  const pushedWith = async (ingest: TestReceiver, channel: string, lines: ReadonlyArray<string>, bytesOf: (file: string) => Uint8Array = TS.bytesOf) => {
    for (const file of SEGMENTS) await sent(ingest, "PUT", `${channel}/${file}`, bytesOf(`${file}.bin`))
    return (await sent(ingest, "PUT", `${channel}/stream_0.m3u8`, playlistOf(lines))).status
  }

  it("carries a splice_info_section on the segment's SCTE-35 PID at its own splice time", async () => {
    const ingest = receiving()
    const section = encodeCue({ command: "splice_insert", id: 77, out: true, pts: Math.round(2.5 * 90_000), duration: 30 * 90_000 })
    const cued = await withScte35(TS.bytesOf("stream_0_00001.ts.bin"), section)
    assert.strictEqual(await pushedWith(ingest, "tscue", ["#EXTINF:1,", SEGMENTS[0]!, "#EXTINF:1,", SEGMENTS[1]!], (file) => (file === `${SEGMENTS[1]}.bin` ? cued : TS.bytesOf(file))), 201)
    const [event] = await scte35In(ingest, "tscue")
    assert.deepStrictEqual({ id: event?.id, message: event?.message, duration: event?.duration }, { id: 77, message: base64Of(section), duration: 30 })
    assert.closeTo(event!.presentation, 2.5, 0.001)
  })

  it("writes a bare EXT-X-CUE-OUT as the splice_insert it stands for, at the segment it precedes", async () => {
    const ingest = receiving()
    await pushedWith(ingest, "cueout", ["#EXTINF:1,", SEGMENTS[0]!, "#EXT-X-CUE-OUT:30.000", "#EXTINF:1,", SEGMENTS[1]!])
    const [event] = await scte35In(ingest, "cueout")
    assert.strictEqual(event?.duration, 30)
    assert.closeTo(event!.presentation, 2.4213, 0.001, "where the second segment's video starts")
  })

  it("takes the seconds of an EXT-OATCLS-SCTE35 section that states none from the EXT-X-CUE-OUT beside it, as cueOutTagsOf writes the pair", async () => {
    const ingest = receiving()
    const section = encodeCue({ command: "time_signal", id: 5, out: true, pts: null, duration: null })
    await pushedWith(ingest, "paired", ["#EXTINF:1,", SEGMENTS[0]!, `#EXT-OATCLS-SCTE35:${base64Of(section)}`, "#EXT-X-CUE-OUT:30", "#EXTINF:1,", SEGMENTS[1]!])
    const events = await scte35In(ingest, "paired")
    assert.deepStrictEqual(events.map(({ duration, message }) => ({ duration, message })), [{ duration: 30, message: base64Of(section) }])
  })

  it("places an EXT-X-DATERANGE carrying SCTE35-OUT by the segment's program date time", async () => {
    const ingest = receiving()
    const section = encodeCue({ command: "time_signal", id: 9, out: true, pts: null, duration: 15 * 90_000 })
    await pushedWith(ingest, "dated", [
      `#EXT-X-DATERANGE:ID="9",START-DATE="2026-01-01T00:00:01.500Z",PLANNED-DURATION=15,SCTE35-OUT=0x${hexOf(section)}`,
      "#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z",
      "#EXTINF:1,",
      SEGMENTS[0]!,
      "#EXTINF:1,",
      SEGMENTS[1]!
    ])
    const [event] = await scte35In(ingest, "dated")
    assert.strictEqual(event?.message, base64Of(section))
    assert.closeTo(event!.presentation, 2.4213 + 0.5, 0.001, "half a second into the second segment")
  })
})
