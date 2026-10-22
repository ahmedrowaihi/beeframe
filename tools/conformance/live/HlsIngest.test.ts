import { assert, describe, it } from "vitest"
import { array, decodeOrThrow, optional, string, struct } from "beeframe/schema/Schema"
import {
  addPrivatePesPayload,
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
import { TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { TS_TIMESTAMP_OFFSET } from "beeframe/packager/Engine"
import { eventsIn, ID3_SCHEME } from "beeframe/scte35/Emsg"
import { ID3_METADATA_DESCRIPTOR, METADATA_STREAM_TYPE, pesReaderOf, TIMED_METADATA_PID } from "beeframe/ts"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { ingestFixture } from "../publisher.ts"
import { type LiveOrigin, liveOriginOf, served } from "./Served.ts"


const Pushes = struct({
  userAgent: string,
  pushes: array(struct({ method: string, path: string, file: optional(string) }))
})

/** ffmpeg's `-f hls -method PUT` of two MPEG-TS variants, captured off the wire for `beeframe/ingest`. */
const { pushes } = decodeOrThrow(Pushes, JSON.parse(new TextDecoder().decode(ingestFixture("hls-ts/pushes.json"))))


const origin = (segments: Pick<Stream, "segments">) =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, windowSeconds: 60 },
    streamOf: (name, { ingest }) => ({ source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } }, ...segments })
  })

const replayed = async ({ receiver }: LiveOrigin, edits: Record<string, (bytes: Uint8Array) => Promise<Uint8Array>> = {}) => {
  for (const push of pushes) {
    const body = push.file === undefined ? undefined : await (edits[push.file] ?? (async (bytes) => bytes))(ingestFixture(`hls-ts/${push.file}`))
    await receiver.receive(new Request(`http://receiver.test/${push.path}`, body === undefined ? { method: push.method } : { method: push.method, body }))
  }
}

/** An ID3v2.4 tag of one `TXXX` frame, at a time inside segment 3 (4.42 s to 5.42 s) and on no frame's. */
const TAG = Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 17, 0x54, 0x58, 0x58, 0x58, 0, 0, 0, 7, 0, 0, 3, 0x6b, 0x0, 0x61, 0x62, 0x63, 0x64)
const TAG_AT = 4.9

/** The captured segment muxed again by the fork with a timed ID3 PES (stream type 0x15, `ID3 ` metadata_descriptor) on PID 502. */
const withId3 = async (bytes: Uint8Array) => {
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const target = new BufferTarget()
  const output = new Output({
    format: new MpegTsOutputFormat({ timestampOffset: 0, privateStreams: [{ pid: TIMED_METADATA_PID, streamType: METADATA_STREAM_TYPE, descriptors: [ID3_METADATA_DESCRIPTOR] }] }),
    target
  })
  const video = (await input.getPrimaryVideoTrack())!
  const audio = (await input.getPrimaryAudioTrack())!
  const videoSource = new EncodedVideoPacketSource((await video.getCodec())!)
  const audioSource = new EncodedAudioPacketSource((await audio.getCodec())!)
  output.addVideoTrack(videoSource)
  output.addAudioTrack(audioSource)
  await output.start()
  const packets = async (track: typeof video | typeof audio) => {
    const all = []
    for await (const packet of new EncodedPacketSink(track).packets()) all.push(packet)
    return all
  }
  const [videoConfig, audioConfig] = [(await video.getDecoderConfig())!, (await audio.getDecoderConfig())!]
  const queued = [
    ...(await packets(video)).map((packet, at) => ({ time: packet.timestamp, add: () => videoSource.add(packet, at === 0 ? { decoderConfig: videoConfig } : undefined) })),
    ...(await packets(audio)).map((packet, at) => ({ time: packet.timestamp, add: () => audioSource.add(packet, at === 0 ? { decoderConfig: audioConfig } : undefined) })),
    { time: TAG_AT, add: async () => addPrivatePesPayload(output, { pid: TIMED_METADATA_PID, time: TAG_AT, data: TAG }) }
  ].sort((a, b) => a.time - b.time)
  for (const each of queued) await each.add()
  await output.finalize()
  return new Uint8Array(target.buffer!)
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const framesIn = async (bytes: Uint8Array) => {
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const track = (await input.getPrimaryVideoTrack())!
  let count = 0
  for await (const _ of new EncodedPacketSink(track).packets()) count += 1
  return { count, codec: await track.getCodec() }
}

describe("a channel pushed as HLS", () => {
  it("is re-packaged as HLS and DASH over CMAF, every variant's video and audio a rendition", async () => {
      await using live = origin({})
      await replayed(live)
      const master = await served(live.origin, "ch1", "master.m3u8")
      assert.strictEqual(master.status, 200, text(master.body))
      for (const id of ["stream_0", "stream_1"]) assert.include(text(master.body), `${id}/index.m3u8`)
      assert.include(text(master.body), "stream_0-audio/index.m3u8")
      assert.notInclude(text(master.body), "stream_0.m3u8", "the publisher's own playlist is an input, never what a player is given")

      const media = await served(live.origin, "ch1", "stream_0/index.m3u8")
      assert.include(text(media.body), "#EXT-X-MAP:URI=\"init.mp4\"")
      assert.include(text(media.body), "5.m4s")

      const init = await served(live.origin, "ch1", "stream_0/init.mp4")
      const segment = await served(live.origin, "ch1", "stream_0/3.m4s")
      assert.strictEqual(segment.status, 200)
      assert.deepStrictEqual(await framesIn(new Uint8Array([...init.body, ...segment.body])), { count: 25, codec: "avc" })

      const mpd = await served(live.origin, "ch1", "manifest.mpd")
      assert.strictEqual(mpd.status, 200)
      assert.include(text(mpd.body), "type=\"dynamic\"")
      assert.strictEqual(text(mpd.body).match(/<Representation /g)?.length, 4)
  })

  it("carries an MPEG-TS segment's timed ID3 PES to the CMAF emsg and the MPEG-TS PES it is served as, at its PTS and byte for byte", async () => {
      await using live = origin({})
      await replayed(live, { "stream_0_00003.ts.bin": withId3 })
      const [event, ...rest] = eventsIn((await served(live.origin, "ch1", "stream_0/3.m4s")).body)
      assert.deepStrictEqual(rest, [])
      assert.strictEqual(event?.scheme, ID3_SCHEME)
      assert.isFalse(event?.relative)
      assert.closeTo(event!.presentation, TAG_AT, 1 / TICKS_PER_SECOND)
      assert.deepStrictEqual([...event!.message], [...TAG])
      for (const path of ["stream_0/2.m4s", "stream_0/4.m4s", "stream_0-audio/3.m4s"]) {
        assert.deepStrictEqual(eventsIn((await served(live.origin, "ch1", path)).body), [], `${path} covers no tag, or is not video`)
      }
      assert.include(text((await served(live.origin, "ch1", "manifest.mpd")).body), `<InbandEventStream schemeIdUri="${ID3_SCHEME}"`)
      assert.notInclude(text((await served(live.origin, "ch1", "master.m3u8")).body), "-id3", "the ID3 track is never offered")

      await using ts = origin({ segments: "ts" })
      await replayed(ts, { "stream_0_00003.ts.bin": withId3 })
      const segment = (await served(ts.origin, "ch1", "stream_0/3.ts")).body
      const pes = pesReaderOf()(segment, (pid) => pid === TIMED_METADATA_PID)
      assert.strictEqual(pes.length, 1)
      assert.closeTo(pes[0]!.time, TAG_AT + TS_TIMESTAMP_OFFSET, 1 / TICKS_PER_SECOND)
      assert.deepStrictEqual([...pes[0]!.data], [...TAG])
  })

  it("is served back as MPEG-TS too, remuxed from the CMAF it was ingested as", async () => {
      await using live = origin({ segments: "ts" })
      await replayed(live)
      const segment = await served(live.origin, "ch1", "stream_0/3.ts")
      assert.strictEqual(segment.status, 200, text(segment.body))
      assert.strictEqual(segment.body[0], 0x47)
      assert.strictEqual((await framesIn(segment.body)).count, 25)
  })
})
