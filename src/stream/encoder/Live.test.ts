import { NEVER } from "./Detect.ts"
import { PRIMARY_AUDIO } from "./Audio.ts"
import { execFile, execFileSync, spawn } from "node:child_process"
import { createServer as createHttpServer } from "node:http"
import { type AddressInfo, connect, createServer } from "node:net"
import { mkdir } from "node:fs/promises"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { setTimeout as sleep } from "node:timers/promises"
import { DOMParser } from "@xmldom/xmldom"
import { assert, describe, it } from "vitest"
import { buildSdp, frameSizeOf, lineSizeOf, NetworkSource, RistSource, RistTarget, RtmpSource, RtmpTarget, SrtTarget, type St2110VideoFormat } from "@mediabunny/server"
import { decodeCue, encodeCue, SCTE35_SCHEMES, ticks } from "beeframe/scte35"
import { PTS_WRAP } from "beeframe/base/Numbers"
import { isRecord, type Json } from "beeframe/base/Json"
import { NULL_PID, pcrOf, pidOf, readTables, tablesOf, TS_PACKET_BYTES } from "beeframe/ts"
import { emsgOf, eventsIn } from "beeframe/scte35/Emsg"
import { textUpidOf, UPID_TYPES } from "beeframe/scte35/Segmentation"
import {
  addId3Metadata,
  addScte35Section,
  ALL_FORMATS,
  ID3_EMSG_SCHEME,
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  BufferSource,
  readScte35Sections,
  BufferTarget,
  CmafOutputFormat,
  readMpegTsPrivateStreams,
  readPrivatePesPayloads,
  type ClosedCaptionBytePair,
  StreamTarget,
  Conversion,
  EncodedAudioPacketSource,
  type EncodedPacket,
  type ConversionVideoOptions,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  FilePathSource,
  FilePathTarget,
  getSegmentDecodeTime,
  HlsOutputFormat,
  Input,
  insertBoxesBeforeMoof,
  type InputAudioTrack,
  type InputTrack,
  Mp4OutputFormat,
  MpegTsOutputFormat,
  Output,
  PathedTarget,
  Quality,
  ReadableStreamSource,
  SubtitleCueSink,
  TargetWriter,
  UrlSource,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource
} from "mediabunny"
import { BURN_IN_STYLE, M2TS_DEFAULTS, type Rendition, type VideoRendition } from "./Encode.ts"
import { MPEG2_422, REPRODUCIBLE, avcIntra, prores } from "./Coding.ts"
import { AV_PIX_FMT_YUV422P, AV_PIX_FMT_YUV422P10LE, Demuxer, FilterAPI } from "node-av"
import { combedOf, decodedImageOf, fedInterleaved, joinedAt, moving, picturesOf, pngOf, solid, videoOf, woven, type Written, writeVideo, withDir } from "./fixtures/Media.ts"
import { EBU_R128, EBU_R128_TRUE_PEAK, LoudnessMeter, weightsOf } from "./Loudness.ts"
import { NORMALISE_DEFAULTS } from "./Normalise.ts"
import { pacedFeed } from "./fixtures/Paced.ts"
import { rpusOf } from "./fixtures/Rpus.ts"
import { headerOf, interleaved, listed, rowOf, SUBTITLE, subtitled, TELETEXT_PID } from "./fixtures/Teletext.ts"
import { packetOf } from "beeframe/ts/fixtures/Packets"
import { charactersOf, dataOf as dvbDataOf, endOf, objectOf, pageOf, pesPacketsOf as dvbPesPacketsOf, regionOf, solidFieldOf } from "./fixtures/DvbSubtitles.ts"
import { ERASED_PAIRS, extractCea608, popOnPairsOf } from "./Cea608.ts"
import { cea708CommandsOf, dtvccPairsOf } from "./Cea708.ts"
import { refuseMultiview } from "./Multiview.ts"
import { MULTIPLEX_DEFAULTS, type MultiplexProgram, multiplexOf } from "./Multiplex.ts"
import { LOCAL_CLOCK, ST2110_CLOCK_HZ, ST2110_MTU, ST2110_PAYLOAD_TYPE, type St2110Output } from "./St2110.ts"
import { textOf } from "./Captions.ts"
import { EQUAL_INPUT_PREFERENCE, LIVE_DEFAULTS, PIPELINE_LOCKING, NO_AUDIO_NORMALISATION, BLACK, encodeLive, DRAIN_SECONDS, noActions, type ScheduledAction, type LiveVideoRendition, NORMALISATION_MAX_GAIN, NORMALISATION_WINDOW_SECONDS, scheduled, SWITCH_AND_LOOP_INPUTS, REPEAT_FRAME_SECONDS, NETWORK_END, NETWORK_START, EPOCH_LOCKING } from "./Live.ts"
import { EMBEDDED_CC1, type LiveTextFormat, TTML_TEXT, WEBVTT_TEXT, EBU_TT_D_TEXT } from "./LiveText.ts"
import { NO_DVB_SUBTITLES, NO_TELETEXT, NO_TEXT_TRACK, TS_SCAN_BYTES } from "./LiveInputs.ts"
import { NO_PASSTHROUGH, PushRefused, TS_DVB_SUBTITLES_PID, TS_SCTE35_PID, TS_TELETEXT_PID, TS_TIMED_METADATA_PID, type HlsOutput, type MpegTsOutput, HLS_AD_MARKERS, HLS_KEEP_SEGMENTS, HLS_PLAYLIST_SEGMENTS, type HlsAdMarkers, NO_PROGRAM_DATE_TIME, NO_IMAGE_STREAM, putTo, type ArchiveOutput, ON_CUE_POINT_SCTE35, RTMP_AD_MARKERS } from "./LiveOutputs.ts"
import { type DvbSubtitleSelection } from "./DvbSubtitles.ts"
import { freeUdpPort } from "beeframe/relay/fixtures/Ports.testing"

const freeTcpPort = async () => {
  const server = createServer()
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
  /** SAFETY: a TCP server listening on a host and port has an AddressInfo, never a pipe name or null. */
  const { port } = server.address() as AddressInfo
  await new Promise<void>((closed) => server.close(() => closed()))
  return port
}
import { MONOTONIC_CLOCK, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { LOSS_SECONDS, noInputErrors, noOutputErrors, OutputBehind, OutputUndrained } from "beeframe/relay/Relay"
import { ran, testClock, until as held } from "beeframe/gen/Testing"
import { cueBreaksOf } from "beeframe/breaks/Cues"

const source = join(process.env.REPOSITORY_ROOT!, "assets", "long.mp4")

const LADDER: ReadonlyArray<Rendition> = [
  { type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
  { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }
]

const SEGMENT_SECONDS = 2
const FRAME_SECONDS = 0.04
const TS_PACKET = 188
/** Longer than the loss bound, so a stalled feed is lost before it ends. */
const READ_TIMEOUT_SECONDS = 3

const tsOf = async (file: Input, video: ConversionVideoOptions) => {
  const ts = new BufferTarget()
  await (await Conversion.init({ input: file, output: new Output({ format: new MpegTsOutputFormat(), target: ts }), video })).execute()
  return { bytes: new Uint8Array(ts.buffer!), seconds: await file.computeDuration() }
}

/** `long.mp4` as MPEG-TS, or with `crop` its centre square, which every rung then shows pillarboxed. */
const remuxed = async (crop = false) => {
  using file = new Input({ source: new FilePathSource(source), formats: ALL_FORMATS })
  return await tsOf(file, crop ? { crop: { left: 140, top: 0, width: 360, height: 360 }, forceTranscode: true } : {})
}

/** `media` with its video re-encoded without B-frames, so a feed cut anywhere ends on a frame whose predecessors in display order all arrived. */
const inDisplayOrder = async (media: { readonly bytes: Uint8Array; readonly seconds: number }) => {
  using file = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
  const { bytes } = await tsOf(file, { codec: "avc", forceTranscode: true, keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE, encoderControls: { maxBFrames: 0 } })
  return { bytes, seconds: media.seconds }
}

/** Something written into an output once the packets reach `at`: before the first of them at or past it. */
interface Mark {
  readonly at: number
  readonly mark: (output: Output) => void
}

/** `input`'s video and audio packets, each `seconds` later, muxed into `output` as a live feed interleaves them, each of `marks` (in time order) made where it falls. */
const remuxedInto = async (input: Input, output: Output, seconds: number, marks: ReadonlyArray<Mark>) => {
  const [video, audio] = [(await input.getPrimaryVideoTrack())!, (await input.getPrimaryAudioTrack())!]
  const videoOut = new EncodedVideoPacketSource((await video.getCodec())!)
  const audioOut = new EncodedAudioPacketSource((await audio.getCodec())!)
  output.addVideoTrack(videoOut)
  output.addAudioTrack(audioOut)
  await output.start()
  const unmade = [...marks]
  const later = async (track: InputTrack, add: (packet: EncodedPacket, first: boolean) => Promise<void>) => {
    const packets: Array<{ readonly packet: EncodedPacket; readonly add: () => Promise<void> }> = []
    for await (const packet of new EncodedPacketSink(track).packets()) {
      const moved = packet.clone({ timestamp: packet.timestamp + seconds })
      const first = packets.length === 0
      packets.push({
        packet: moved,
        add: () => {
          while (unmade.length > 0 && unmade[0]!.at <= moved.timestamp) unmade.shift()!.mark(output)
          return add(moved, first)
        }
      })
    }
    return packets
  }
  const [videoConfig, audioConfig] = [(await video.getDecoderConfig())!, (await audio.getDecoderConfig())!]
  await fedInterleaved([
    await later(video, (packet, first) => videoOut.add(packet, first ? { decoderConfig: videoConfig } : undefined)),
    await later(audio, (packet, first) => audioOut.add(packet, first ? { decoderConfig: audioConfig } : undefined))
  ])
  await output.finalize()
}

/** `bytes` remuxed with every packet `seconds` later, as `-output_ts_offset` writes it: past the 33-bit clock, the TS muxer wraps; each `id3` tag a timed ID3 PES at its time. */
const offsetTs = async (bytes: Uint8Array, seconds: number, id3: ReadonlyArray<{ readonly time: number; readonly data: Uint8Array }>) => {
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const target = new BufferTarget()
  const output = new Output({ format: new MpegTsOutputFormat(id3.length === 0 ? {} : { timedMetadataPid: TS_TIMED_METADATA_PID }), target })
  await remuxedInto(input, output, seconds, id3.map((tag) => ({ at: -Infinity, mark: () => addId3Metadata(output, tag) })))
  return new Uint8Array(target.buffer!)
}

/** The first `seconds` of `bytes` released at `speed` times their bitrate, for as long as `live()` holds, then the end of the stream if `ends`; otherwise nothing, until the read times out as a network source's does. */
const feedOf = ({ bytes: whole, seconds: lasts }: { readonly bytes: Uint8Array; readonly seconds: number }, speed: number, seconds = lasts, live = () => true, ends = true) => {
  const bytes = seconds >= lasts ? whole : whole.subarray(0, Math.floor((whole.length * seconds) / lasts / TS_PACKET) * TS_PACKET)
  return new Input({ source: new ReadableStreamSource(pacedFeed(bytes, Math.min(seconds, lasts), speed, live, ends, READ_TIMEOUT_SECONDS, MONOTONIC_CLOCK)), formats: ALL_FORMATS })
}

const FPS = 25
const SAMPLE_RATE = 48_000
/** Seconds of one AAC frame: the most audio and video may part by at any move. */
const AUDIO_FRAME_SECONDS = 1024 / SAMPLE_RATE
/** Frames a mark lasts, and the backup's marks fall `BACKUP_PHASE` frames after the primary's, so a channel mixing the two shows it. */
const MARK_FRAMES = 2
const BACKUP_PHASE = 8

/**
 * `seconds` of MPEG-TS whose picture is `luma` grey and whose sound is silence, but for a mark every second, `phase` frames
 * past it: `MARK_FRAMES` of white and, at the same instant, a 1 kHz tone as long. Audio and video that drift or come from
 * different inputs move the tone off the white. The audio track ends after `audioSeconds`.
 */
const marked = async (luma: number, phase: number, seconds: number, audioSeconds: number) => {
  const mp4 = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat(), target: mp4 })
  const video = new VideoSampleSource({ codec: "avc", quality: new Quality({ bitrate: 100_000 }), keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE })
  const audio = new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 64_000 }) })
  output.addVideoTrack(video, { frameRate: FPS })
  output.addAudioTrack(audio)
  await output.start()
  const [width, height] = [64, 36]
  const perFrame = SAMPLE_RATE / FPS
  const markAt = (frame: number) => (frame - phase + FPS) % FPS < MARK_FRAMES
  const tone = new Float32Array(perFrame).map((_, at) => 0.5 * Math.sin((2 * Math.PI * 1000 * at) / SAMPLE_RATE))
  for (let second = 0; second < seconds; second++) {
    for (let frame = 0; frame < FPS; frame++) {
      const planes = new Uint8Array(width * height * 3 / 2).fill(128)
      planes.fill(markAt(frame) ? 235 : luma, 0, width * height)
      using picture = new VideoSample(planes, { format: "I420", codedWidth: width, codedHeight: height, timestamp: second + frame / FPS, duration: 1 / FPS })
      await video.add(picture)
      if (second >= audioSeconds) continue
      using sound = new AudioSample({ data: markAt(frame) ? tone : new Float32Array(perFrame), format: "f32", numberOfChannels: 1, sampleRate: SAMPLE_RATE, timestamp: second + frame / FPS })
      await audio.add(sound)
    }
  }
  await output.finalize()
  using file = new Input({ source: new BufferSource(new Uint8Array(mp4.buffer!)), formats: ALL_FORMATS })
  return await tsOf(file, {})
}

/** `seconds` of MPEG-TS whose picture is black and whose sound is a 1 kHz tone throughout, its audio interleaved with its video frame by frame. */
const toned = (seconds: number) => plain(16, () => 0.5, seconds, SAMPLE_RATE)

/** `seconds` of MPEG-TS whose picture is `luma` throughout and whose sound a 1 kHz sine of `amplitudeAt(seconds)` at `rate`, its audio interleaved with its video frame by frame. */
const plain = async (luma: number, amplitudeAt: (seconds: number) => number, seconds: number, rate: number) => {
  const mp4 = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat(), target: mp4 })
  const video = new VideoSampleSource({ codec: "avc", quality: new Quality({ bitrate: 100_000 }), keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE })
  const audio = new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 64_000 }) })
  output.addVideoTrack(video, { frameRate: FPS })
  output.addAudioTrack(audio)
  await output.start()
  const [width, height] = [64, 36]
  const perFrame = rate / FPS
  for (let frame = 0; frame < seconds * FPS; frame++) {
    const planes = new Uint8Array(width * height * 3 / 2).fill(128)
    planes.fill(luma, 0, width * height)
    using picture = new VideoSample(planes, { format: "I420", codedWidth: width, codedHeight: height, timestamp: frame / FPS, duration: 1 / FPS })
    await video.add(picture)
    const tone = new Float32Array(perFrame).map((_, at) => amplitudeAt(frame / FPS) * Math.sin((2 * Math.PI * 1000 * (frame * perFrame + at)) / rate))
    using sound = new AudioSample({ data: tone, format: "f32", numberOfChannels: 1, sampleRate: rate, timestamp: frame / FPS })
    await audio.add(sound)
  }
  await output.finalize()
  using file = new Input({ source: new BufferSource(new Uint8Array(mp4.buffer!)), formats: ALL_FORMATS })
  return await tsOf(file, {})
}

/** `seconds` of MPEG-TS whose picture is black and whose sound is two tracks, a sine at each of `frequencies`, interleaved with its video frame by frame. */
const bilingual = async (frequencies: ReadonlyArray<number>, seconds: number) => {
  const mp4 = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat(), target: mp4 })
  const video = new VideoSampleSource({ codec: "avc", quality: new Quality({ bitrate: 100_000 }), keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE })
  const audios = frequencies.map(() => new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 64_000 }) }))
  output.addVideoTrack(video, { frameRate: FPS })
  for (const audio of audios) output.addAudioTrack(audio)
  await output.start()
  const perFrame = SAMPLE_RATE / FPS
  for (let frame = 0; frame < seconds * FPS; frame++) {
    using picture = new VideoSample(new Uint8Array(64 * 36 * 3 / 2).fill(16, 0, 64 * 36).fill(128, 64 * 36), { format: "I420", codedWidth: 64, codedHeight: 36, timestamp: frame / FPS, duration: 1 / FPS })
    await video.add(picture)
    for (const [at, audio] of audios.entries()) {
      const tone = new Float32Array(perFrame).map((_, n) => 0.5 * Math.sin((2 * Math.PI * frequencies[at]! * (frame * perFrame + n)) / SAMPLE_RATE))
      using sound = new AudioSample({ data: tone, format: "f32", numberOfChannels: 1, sampleRate: SAMPLE_RATE, timestamp: frame / FPS })
      await audio.add(sound)
    }
  }
  await output.finalize()
  using file = new Input({ source: new BufferSource(new Uint8Array(mp4.buffer!)), formats: ALL_FORMATS })
  return await tsOf(file, {})
}

/** A track's frequency, from its rising zero crossings over its samples from `from` seconds, to the nearest 10 Hz. */
const frequencyOf = async (track: InputAudioTrack, from: number) => {
  let [crossings, frames, last] = [0, 0, 0]
  for await (const sample of new AudioSampleSink(track).samples(from, from + 1)) {
    using held = sample
    const plane = new Float32Array(held.numberOfFrames)
    held.copyTo(plane, { planeIndex: 0, format: "f32-planar" })
    frames += plane.length
    for (const value of plane) {
      if (last < 0 && value >= 0) crossings++
      last = value
    }
  }
  return Math.round(crossings / (frames / SAMPLE_RATE) / 10) * 10
}

/** A feed the test kills, which then stalls until its read times out, and revives, which opens it again from its start. */
const switchable = (media: { readonly bytes: Uint8Array; readonly seconds: number }, speed: number) => {
  let life = 0
  let dead = false
  let revived = Promise.withResolvers<void>()
  return {
    open: async () => {
      while (dead) await revived.promise
      const at = life
      return feedOf(media, speed, media.seconds, () => at === life)
    },
    kill: () => {
      dead = true
      life++
    },
    revive: () => {
      dead = false
      revived.resolve()
      revived = Promise.withResolvers<void>()
    }
  }
}

interface Pushed {
  readonly path: string
  readonly bytes: Uint8Array
  readonly at: number
}

const receiving = (status: (path: string) => number = () => 204) => {
  const pushed: Array<Pushed> = []
  const started = performance.now()
  return {
    pushed,
    push: async (request: Request) => {
      const path = new URL(request.url).pathname
      pushed.push({ path, bytes: new Uint8Array(await request.arrayBuffer()), at: (performance.now() - started) / 1000 })
      return new Response(null, { status: status(path) })
    }
  }
}

const options = (opens: ReadonlyArray<(signal: AbortSignal, urlPath: string | undefined) => Promise<Input>>, push: (request: Request) => Promise<Response>, signal: AbortSignal) => ({
  inputs: opens.map((open, at) => ({ name: `input${at}`, open, teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO })),
  ...LIVE_DEFAULTS,
  blackSeconds: NEVER,
  silenceSeconds: NEVER,
  audioNormalisation: NO_AUDIO_NORMALISATION,
  frameCaptures: [],
  onInputError: noInputErrors,
  outputs: [],
  onOutputError: noOutputErrors,
  slate: BLACK,
  renditions: LADDER,
  segmentSeconds: SEGMENT_SECONDS,
  hardwareAcceleration: REPRODUCIBLE,
  actionsOf: noActions,
  push,
  receiver: "http://receiver.example/ingest",
  channel: "ch1",
  signal
})

const brandsOf = (segment: Uint8Array) => new TextDecoder().decode(segment.subarray(8, new DataView(segment.buffer, segment.byteOffset).getUint32(0)))

const inputOf = (init: Uint8Array, segment: Uint8Array) => new Input({ source: new BufferSource(new Uint8Array([...init, ...segment])), formats: ALL_FORMATS })

const firstPacketOf = async (init: Uint8Array, segment: Uint8Array) => {
  using input = inputOf(init, segment)
  return (await new EncodedPacketSink((await input.getTracks())[0]!).getFirstPacket())!
}

const trackOf = (pushed: ReadonlyArray<Pushed>, track: string) => pushed.filter(({ path }) => path.startsWith(`/ingest/ch1/${track}/`))

const numbersOf = (segments: ReadonlyArray<Pushed>) => segments.map(({ path }) => Number(/-(\d+)\.cmf[va]$/.exec(path)![1]))

const until = async (holds: () => boolean, seconds: number) => assert.isTrue(await held(holds, { timeoutMs: seconds * 1000, everyMs: 50 }), `not within ${seconds} s`)

/** Each track's segments numbered on with none missing, `lmsg` on the last alone, and every video segment opening on a key frame `SEGMENT_SECONDS` after the one before. */
const continuous = async (pushed: ReadonlyArray<Pushed>) => {
  for (const track of ["v0", "a0"]) {
    const segments = trackOf(pushed, track).slice(1)
    const numbers = numbersOf(segments)
    assert.deepStrictEqual(numbers, numbers.map((_, at) => numbers[0]! + at), `${track}: every segment, in order`)
    assert.deepStrictEqual(segments.map(({ bytes }) => brandsOf(bytes).includes("lmsg")), segments.map((_, at) => at === segments.length - 1), `${track}: lmsg on the last alone`)
  }
  const [init, ...video] = trackOf(pushed, "v0")
  const opened = await Promise.all(video.map(({ bytes }) => firstPacketOf(init!.bytes, bytes)))
  for (const [at, packet] of opened.entries()) {
    assert.strictEqual(packet.type, "key", `segment ${at} opens on a key frame`)
    assert.closeTo(packet.timestamp, opened[0]!.timestamp + at * SEGMENT_SECONDS, 0.002, `segment ${at} starts where the one before ends`)
  }
  return opened
}

const SCTE35_PID = 0x1f0

/** `ts` with a SCTE-35 stream (type 0x86, registered `CUEI`) in every PMT, and `sections` sent on it after the first, each in a packet of its own. */
const cued = (ts: Uint8Array, sections: ReadonlyArray<Uint8Array>) => {
  const { packets, pmts } = listed(ts, [0x86, 0xe0 | (SCTE35_PID >> 8), SCTE35_PID & 0xff, 0xf0, 6, 0x05, 4, ...new TextEncoder().encode("CUEI")])
  packets.splice(pmts[0]! + 1, 0, ...sections.map((section, continuity) => packetOf({ pid: SCTE35_PID, cc: continuity, section: [...section] })))
  return Buffer.concat(packets)
}

const DVB_PID = 0x1f2

/** `ts` with a DVB subtitle stream (type 0x06, its subtitling_descriptor listing an `eng` service on composition and ancillary page 1), each of `sets` sent on it. */
const dvbSubtitled = (ts: Uint8Array, sets: ReadonlyArray<{ readonly time: number; readonly data: Uint8Array }>) =>
  interleaved(ts, [0x06, 0xe0 | (DVB_PID >> 8), DVB_PID & 0xff, 0xf0, 10, 0x59, 8, ...new TextEncoder().encode("eng"), 0x10, 0, 1, 0, 1], sets, (continuity, { data, time }) => dvbPesPacketsOf(DVB_PID, continuity, time, data))

type Shown = "primary" | "backup" | "slate"

/** The slate is uniform grey; the backup is pillarboxed, so its left band is black; anything else is the primary. Reads the luma plane of an I420 frame. */
const shownBy = async (sample: VideoSample): Promise<Shown> => {
  const planes = new Uint8Array(sample.allocationSize())
  await sample.copyTo(planes)
  const { codedHeight: height, codedWidth: width } = sample
  const at = (x: number, y: number) => planes[y * width + x]!
  if ([at(4, 4), at(width >> 1, height >> 1), at(width - 4, height - 4)].every((luma) => Math.abs(luma - GREY_LUMA) < 12)) return "slate"
  return Array.from({ length: height }, (_, y) => at(8, y)).every((luma) => luma < 30) ? "backup" : "primary"
}

/** Every frame of the video track, in order, with its timestamp and what it shows. */
const framesOf = async (pushed: ReadonlyArray<Pushed>) => {
  const [init, ...video] = trackOf(pushed, "v0")
  const frames: Array<{ readonly t: number; readonly shown: Shown; readonly segment: number }> = []
  for (const [segment, { bytes }] of video.entries()) {
    using input = inputOf(init!.bytes, bytes)
    for await (const sample of new VideoSampleSink((await input.getPrimaryVideoTrack())!).samples()) {
      frames.push({ t: sample.timestamp, shown: await shownBy(sample), segment })
      sample.close()
    }
  }
  return frames
}

/** `lmsg` on exactly one segment of each track, the one numbered highest. */
const markedLast = (pushed: ReadonlyArray<Pushed>) => {
  for (const track of ["v0", "a0"]) {
    const segments = trackOf(pushed, track).slice(1)
    assert.deepStrictEqual(numbersOf(segments.filter(({ bytes }) => brandsOf(bytes).includes("lmsg"))), [Math.max(...numbersOf(segments))], `${track}: lmsg on its last segment alone`)
  }
}

const wholeTrackOf = (pushed: ReadonlyArray<Pushed>, track: string) => new Input({ source: new BufferSource(Buffer.concat(trackOf(pushed, track).map(({ bytes }) => bytes))), formats: ALL_FORMATS })

/** What each frame of `v0` shows by its centre's luma, and the times a mark's white opens in `v0` and its tone in `a0`. */
const marksOf = async (pushed: ReadonlyArray<Pushed>) => {
  const frames: Array<{ readonly t: number; readonly luma: number }> = []
  using video = wholeTrackOf(pushed, "v0")
  for await (const sample of new VideoSampleSink((await video.getPrimaryVideoTrack())!).samples()) {
    const planes = new Uint8Array(sample.allocationSize())
    await sample.copyTo(planes)
    frames.push({ t: sample.timestamp, luma: planes[(sample.codedHeight >> 1) * sample.codedWidth + (sample.codedWidth >> 1)]! })
    sample.close()
  }
  const white = frames.filter(({ luma }, at) => luma > 200 && (at === 0 || frames[at - 1]!.luma <= 200)).map(({ t }) => t)
  const loud: Array<number> = []
  using audio = wholeTrackOf(pushed, "a0")
  for await (const sample of new AudioSampleSink((await audio.getPrimaryAudioTrack())!).samples()) {
    const data = new Float32Array(sample.numberOfFrames)
    sample.copyTo(data, { planeIndex: 0, format: "f32-planar" })
    data.forEach((value, at) => {
      if (Math.abs(value) >= 0.1) loud.push(sample.timestamp + at / sample.sampleRate)
    })
    sample.close()
  }
  return { frames, white, tones: onsetsOf(loud) }
}

/**
 * Where each tone in `loud`, the times of a track's loud samples, begins: after a quiet longer than the 1 kHz tone's own
 * zero crossings, so one input's mark and the next input's, the slate's silence between them, are two tones.
 */
const onsetsOf = (loud: ReadonlyArray<number>) => loud.filter((t, at) => at === 0 || t - loud[at - 1]! > 0.01)

/** The CC1 captions of `v0` and `v1`, two AVC rungs, pushed from `media` played as an input whose page is `teletextPage`, in milliseconds on the channel's timeline. */
const pushedCaptionsOf = async (media: { readonly bytes: Uint8Array; readonly seconds: number }, teletextPage: number | typeof NO_TELETEXT) => {
  const { push, pushed } = receiving()
  const stopping = new AbortController()
  const ended = encodeLive({
    ...options([], push, stopping.signal),
    inputs: [{ name: "input0", open: async () => feedOf(media, 4), teletextPage, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }],
    renditions: [...LADDER, { type: "video", codec: "avc", height: 96, quality: new Quality({ bitrate: 100_000 }) }]
  })
  await until(() => trackOf(pushed, "v0").length > 4, 60)
  stopping.abort()
  await ended
  return await Promise.all(["v0", "v1"].map((track) => extractCea608(new BufferSource(Buffer.concat(trackOf(pushed, track).map(({ bytes }) => bytes))), 1)))
}

const GREY = 128
/** `GREY` in limited-range luma, which no matrix changes. */
const GREY_LUMA = 16 + Math.round((GREY * 219) / 255)

/**
 * A node-av sender in a process of its own: it publishes `argv[3]` seconds of `argv[1]` to `argv[2]` as `argv[4]` at
 * their own pace, says `silent`, holds the connection open sending nothing, and once its stdin ends closes as
 * `examples/live`'s Publish does.
 */
const SILENT_SENDER = `
import { setTimeout as sleep } from "node:timers/promises"
import { Demuxer, Muxer } from "node-av"
const [file, to, seconds, format] = process.argv.slice(1)
await using demuxer = await Demuxer.open(file)
await using muxer = await Muxer.open(to, { format })
const streams = new Map([demuxer.video(), demuxer.audio()].filter((stream) => stream !== undefined).map((stream) => [stream.index, { stream, at: muxer.addStream(stream) }]))
const began = performance.now()
for await (using packet of demuxer.packets()) {
  if (packet === null) break
  const out = streams.get(packet.streamIndex)
  if (out === undefined) continue
  const at = (Number(packet.dts) * out.stream.timeBase.num) / out.stream.timeBase.den
  if (at > Number(seconds)) break
  await sleep(Math.max(0, at * 1000 - (performance.now() - began)))
  await muxer.writePacket(packet, out.at)
}
console.log("silent")
await new Promise((close) => process.stdin.resume().once("end", close))
const context = muxer.getFormatContext()
await context.writeTrailer()
await context.pb?.closep()
context.pb = null
`

/**
 * The RTMP message whose type 0 chunk header is at `at` (RTMP 5.3.1, a one-byte basic header), its payload joined across
 * the type 3 continuation headers its chunk size (the publisher's last Set Chunk Size before it, or 128) leaves.
 */
const rtmpMessageAt = (bytes: Buffer, at: number) => {
  assert.strictEqual(bytes[at]! >> 6, 0, "a type 0 chunk header")
  const sizes = Buffer.from([0x02, 0, 0, 0, 0, 0, 4, 0x01, 0, 0, 0, 0])
  const set = bytes.subarray(0, at).lastIndexOf(sizes)
  const chunkSize = set === -1 ? 128 : bytes.readUInt32BE(set + sizes.length)
  const length = bytes.readUIntBE(at + 4, 3)
  const chunks = Array.from({ length: Math.ceil(length / chunkSize) }, (_, n) => bytes.subarray(at + 12 + n * (chunkSize + 1), at + 12 + n * (chunkSize + 1) + Math.min(chunkSize, length - n * chunkSize)))
  return { timestamp: bytes.readUIntBE(at + 1, 3), type: bytes[at + 7], payload: Buffer.concat(chunks) }
}

/** The AMF0 value at `at` (a number, boolean, string, object or ECMA array) and the offset after it. */
interface Amf0Read {
  readonly value: Json
  readonly next: number
}

const amf0At = (bytes: Buffer, at: number): Amf0Read => {
  const marker = bytes[at]
  if (marker === 0x00) return { value: bytes.readDoubleBE(at + 1), next: at + 9 }
  if (marker === 0x01) return { value: bytes[at + 1] !== 0, next: at + 2 }
  if (marker === 0x02) return { value: bytes.toString("utf8", at + 3, at + 3 + bytes.readUInt16BE(at + 1)), next: at + 3 + bytes.readUInt16BE(at + 1) }
  if (marker !== 0x03 && marker !== 0x08) throw new Error(`AMF0 marker ${marker} at ${at}`)
  const value: { [key: string]: Json } = {}
  let next = at + (marker === 0x03 ? 1 : 5)
  while (bytes.readUInt16BE(next) !== 0) {
    const key = bytes.toString("utf8", next + 2, next + 2 + bytes.readUInt16BE(next))
    const field = amf0At(bytes, next + 2 + bytes.readUInt16BE(next))
    value[key] = field.value
    next = field.next
  }
  return { value, next: next + 3 }
}

const senderTo = (to: string, seconds: number, format: "mpegts" | "rtp_mpegts") => {
  const sender = spawn(process.execPath, ["--input-type=module", "-e", SILENT_SENDER, source, to, String(seconds), format], {
    cwd: import.meta.dirname,
    stdio: ["pipe", "pipe", "inherit"]
  })
  const silent = new Promise<void>((resolve) => createInterface({ input: sender.stdout }).on("line", (line) => line === "silent" && resolve()))
  return { sender, silent }
}

const silentSender = (port: number, seconds: number) => senderTo(`srt://127.0.0.1:${port}?mode=caller`, seconds, "mpegts")

/** An `Input` that records when each `dispose()` was called and the seconds it took to return. */
class Timed extends Input {
  readonly disposals: Array<{ readonly at: number; readonly took: number }> = []
  override dispose() {
    const at = performance.now()
    super.dispose()
    this.disposals.push({ at, took: (performance.now() - at) / 1000 })
  }
}

const srtOutput = (name: string, port: number): MpegTsOutput => ({
  name,
  tracks: ["v0", "a0"],
  container: "mpegts",
  scte35Pid: TS_SCTE35_PID,
  teletextPid: NO_PASSTHROUGH,
  dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH,
  m2ts: M2TS_DEFAULTS,
  targetOf: () => new SrtTarget(`srt://127.0.0.1:${port}?transtype=live`, { connectTimeout: 1, latencyMs: 120 })
})

/** An SRT listener on `port` read as MPEG-TS, keeping every byte it is handed: `ended` once its sender finalizes, `killed` when the test stops it first. */
const srtReceiver = (port: number) => {
  const input = new Input({ source: new NetworkSource(`srt://127.0.0.1:${port}?mode=listener&transtype=live`, { readTimeout: READ_TIMEOUT_SECONDS }), formats: ALL_FORMATS })
  const chunks: Array<Uint8Array> = []
  let upto = 0
  let kept = Promise.resolve()
  let received = 0
  input.source.on("read", ({ end, start }) => {
    if (start !== upto) return
    upto = end
    kept = kept.then(async () => {
      const bytes = await input.source.readRange(start, end)
      if (bytes !== null) chunks.push(bytes.slice())
    })
  })
  const reading = (async () => {
    for await (const _ of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) received++
  })().catch(() => undefined)
  const bytes = async () => {
    await kept
    return Buffer.concat(chunks)
  }
  return {
    received: () => received,
    ended: async () => {
      await reading
      input.dispose()
      return await bytes()
    },
    killed: async () => {
      input.dispose()
      await reading
      return await bytes()
    }
  }
}

/** A transport stream's video packets in decode order, and how many of its video and audio frames decode. */
const tsFramesOf = async (bytes: Uint8Array) => {
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const [video, audio] = [(await input.getPrimaryVideoTrack())!, (await input.getPrimaryAudioTrack())!]
  const packets: Array<{ readonly type: string; readonly timestamp: number }> = []
  for await (const { timestamp, type } of new EncodedPacketSink(video).packets()) packets.push({ timestamp, type })
  let pictures = 0
  for await (const sample of new VideoSampleSink(video).samples()) {
    pictures++
    sample.close()
  }
  const sounds: Array<number> = []
  for await (const { timestamp } of new EncodedPacketSink(audio).packets()) sounds.push(timestamp)
  let sounded = 0
  for await (const sample of new AudioSampleSink(audio).samples()) {
    sounded++
    sample.close()
  }
  return { packets, pictures, sounds, sounded }
}

/** Every packet timestamp of a pushed track, to the millisecond and in presentation order. */
const pushedTimesOf = async (pushed: ReadonlyArray<Pushed>, track: string) => {
  using input = wholeTrackOf(pushed, track)
  const times: Array<number> = []
  for await (const { timestamp } of new EncodedPacketSink((await input.getTracks())[0]!).packets()) times.push(Number(timestamp.toFixed(3)))
  return times.toSorted((a, b) => a - b)
}

/** Seconds between the pushes of `v0`'s segments among the first `count` it pushed: what a stop drains after them is not a stall. */
const gapsOf = (pushed: ReadonlyArray<Pushed>, count: number) =>
  trackOf(pushed, "v0").slice(1, count).map(({ at }, index, all) => (index === 0 ? 0 : at - all[index - 1]!.at))

/** `times` are a run of `pushed`'s with none skipped. */
const runOf = (times: ReadonlyArray<number>, pushed: ReadonlyArray<number>, what: string) => {
  const sorted = times.map((time) => Number(time.toFixed(3))).toSorted((a, b) => a - b)
  const from = pushed.indexOf(sorted[0]!)
  assert.isAtLeast(from, 0, `${what}: opens on a pushed frame (${sorted[0]})`)
  assert.deepStrictEqual(sorted, pushed.slice(from, from + sorted.length), `${what}: the pushed frames, none skipped`)
}

/** Where an HLS input's own stream clock starts: its first packet's time on the PTS a section it carries states. */
const HLS_INPUT_BASE = 10

/**
 * `input` as HLS of `segmentFormat` segments of about `segmentSeconds`, its timestamps dated from `programDateTime` and its
 * splices marked as `adMarkers` states, each of `marks` made where it falls: every file written, by path.
 */
const hlsOf = async (input: Input, segmentSeconds: number, segmentFormat: MpegTsOutputFormat | CmafOutputFormat, adMarkers: "none" | "daterange", programDateTime: Date, marks: ReadonlyArray<Mark>) => {
  const files = new Map<string, BufferTarget>()
  const output = new Output({
    format: new HlsOutputFormat({ segmentFormat, targetDuration: segmentSeconds, adMarkers, programDateTime, mediaTimestampBase: HLS_INPUT_BASE }),
    target: new PathedTarget("master.m3u8", ({ path }) => {
      const target = new BufferTarget()
      files.set(path, target)
      return target
    })
  })
  await remuxedInto(input, output, 0, marks)
  return files
}

const HEADER_TAGS = ["#EXT-X-VERSION:", "#EXT-X-TARGETDURATION:", "#EXT-X-MAP:"]
const SEGMENT_TAGS = ["#EXTINF:", "#EXT-X-PROGRAM-DATE-TIME:", "#EXT-X-DATERANGE:"]

/**
 * The first media playlist of `files` served over HTTP as a live one: each segment, with its own tags, listed once the
 * wall clock since the server started has passed its end, and no `EXT-X-ENDLIST`. Once `stop()` is called every request
 * is left unanswered, as an origin that went away.
 */
const liveHlsOf = async (files: ReadonlyMap<string, BufferTarget>) => {
  const [, playlist] = [...files].find(([path]) => path !== "master.m3u8" && path.endsWith(".m3u8"))!
  const lines = new TextDecoder().decode(playlist.buffer!).split("\n")
  const uris = lines.flatMap((line, at) => (line.length > 0 && !line.startsWith("#") ? [at] : []))
  const segments = uris.map((at, index) => {
    const tags = lines.slice(index === 0 ? 0 : uris[index - 1]! + 1, at).filter((line) => SEGMENT_TAGS.some((tag) => line.startsWith(tag)))
    return { seconds: Number.parseFloat(tags.find((tag) => tag.startsWith("#EXTINF:"))!.slice(8)), tags, uri: lines[at]! }
  })
  const header = lines.filter((line) => HEADER_TAGS.some((tag) => line.startsWith(tag)))
  const started = performance.now()
  let stopped = false
  const listedOf = () => {
    let end = 0
    return segments.filter(({ seconds }) => (end += seconds) * 1000 <= performance.now() - started)
  }
  const server = createHttpServer((request, response) => {
    if (stopped) return
    const path = new URL(request.url!, "http://localhost").pathname.slice(1)
    if (path === "live.m3u8") {
      return response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }).end(["#EXTM3U", ...header, "#EXT-X-MEDIA-SEQUENCE:0", ...listedOf().flatMap(({ tags, uri }) => [...tags, uri]), ""].join("\n"))
    }
    if (!path.startsWith("init") && !listedOf().some(({ uri }) => uri === path)) return response.writeHead(404).end()
    response.writeHead(200, { "content-type": path.endsWith(".ts") ? "video/mp2t" : "video/mp4" }).end(new Uint8Array(files.get(path)!.buffer!))
  })
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
  return {
    /** SAFETY: a server listening on a TCP port states its address as an `AddressInfo`. */
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/live.m3u8`,
    stop: () => {
      stopped = true
    },
    close: () => {
      server.closeAllConnections()
      server.close()
    }
  }
}

/** An ID3v2.4 tag of one `TXXX` frame holding `text`, which starts at byte 21. */
const id3Of = (text: string) => Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 11 + text.length, 0x54, 0x58, 0x58, 0x58, 0, 0, 0, 1 + text.length, 0, 0, 3, ...new TextEncoder().encode(text))

const greySlate = () => new VideoSample(new Uint8Array(32 * 18 * 4).fill(GREY), { format: "RGBX", codedWidth: 32, codedHeight: 18, timestamp: 0, duration: 0 })

describe("encodeLive", () => {
  it("pushes each track's init, then its segments in order on the sender's own timestamps, and lmsg only when stopped", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const firstVideoTimestamp = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive(options([async () => feedOf(media, 4)], push, stopping.signal))
    await until(() => trackOf(pushed, "v0").length > 6, 60)
    stopping.abort()
    await ended
    for (const [track, extension] of [["v0", "cmfv"], ["a0", "cmfa"]] as const) assert.strictEqual(trackOf(pushed, track)[0]!.path, `/ingest/ch1/${track}/init.${extension}`)
    const opened = await continuous(pushed)
    assert.closeTo(opened[0]!.timestamp, firstVideoTimestamp, 0.001, "the timeline starts on the sender's own time")
  })

  it("carries a splice_insert its input sends on a SCTE-35 PID, once however often it is sent, as an emsg at its own splice time in the segment of every rung that time falls in", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const splice = (await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()) + 2.5 * SEGMENT_SECONDS + 0.2
    const section = encodeCue({ command: "splice_insert", id: 77, out: true, pts: ticks(splice), duration: ticks(30) })
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive(options([async () => feedOf({ bytes: cued(media.bytes, [section, section]), seconds: media.seconds }, 4)], push, stopping.signal))
    await until(() => trackOf(pushed, "v0").length > 5, 60)
    stopping.abort()
    await ended
    for (const track of ["v0", "a0"]) {
      const [init, ...segments] = trackOf(pushed, track)
      const carried = segments.flatMap(({ bytes }) => eventsIn(bytes).map((event) => ({ event, bytes })))
      assert.lengthOf(carried, 1, `${track}: one emsg for the section sent twice`)
      const { bytes, event } = carried[0]!
      const opens = (await firstPacketOf(init!.bytes, bytes)).timestamp
      assert.closeTo(event.presentation, splice, 0.001, `${track}: at the section's own splice time`)
      assert.isTrue(opens <= splice && splice < opens + SEGMENT_SECONDS, `${track}: in the segment that time falls in`)
      assert.closeTo(event.duration, 30, 0.001)
      const decoded = decodeCue(event.message)!
      assert.deepInclude(decoded, { command: 0x05, id: 77, out: true, crcValid: true })
      assert.strictEqual((decoded.ptsTime! + decoded.ptsAdjustment) % PTS_WRAP, ticks(event.presentation), `${track}: the section's own time is where the emsg says`)
    }
  })

  /** A reader that fell behind takes what arrived meanwhile as one read: the opening bytes, then the rest of the feed at once, far past `TS_SCAN_BYTES`. */
  it("carries a splice_insert that arrives in a read larger than the SCTE-35 window, scanning every byte of it", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const splice = (await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()) + 2.5 * SEGMENT_SECONDS + 0.2
    const bytes = cued(media.bytes, [encodeCue({ command: "splice_insert", id: 77, out: true, pts: ticks(splice), duration: ticks(30) })])
    assert.isAbove(bytes.length - 100, 2 * TS_SCAN_BYTES)
    const burst = () => {
      const chunks = [bytes.subarray(0, 100), bytes.subarray(100)]
      return new Input({ source: new ReadableStreamSource(new ReadableStream<Uint8Array>({ pull: (controller) => (chunks.length === 0 ? controller.close() : controller.enqueue(chunks.shift()!)) })), formats: ALL_FORMATS })
    }
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    let opened = 0
    const ended = encodeLive(options([async () => (opened++ === 0 ? burst() : new Promise<Input>(() => undefined))], push, stopping.signal))
    await until(() => trackOf(pushed, "v0").length > 5, 60)
    stopping.abort()
    await ended
    for (const track of ["v0", "a0"]) {
      const [init, ...segments] = trackOf(pushed, track)
      const carried = segments.flatMap(({ bytes: segment }) => eventsIn(segment).map((event) => ({ event, segment })))
      assert.lengthOf(carried, 1, `${track}: one emsg`)
      const opens = (await firstPacketOf(init!.bytes, carried[0]!.segment)).timestamp
      assert.closeTo(carried[0]!.event.presentation, splice, 0.001, `${track}: at the section's own splice time`)
      assert.isTrue(opens <= splice && splice < opens + SEGMENT_SECONDS, `${track}: in the segment that time falls in`)
    }
  })

  /** Held past the loss and drain times, a push stalls the reader behind it: the wait is the channel's, not the input's. */
  it("takes a receiver that holds a push past the loss time for a slow one, not a lost input: the timeline runs on as the input's and a SCTE-35 splice lands at its own time", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
    const splice = first + 2.5 * SEGMENT_SECONDS + 0.2
    const section = encodeCue({ command: "splice_insert", id: 77, out: true, pts: ticks(splice), duration: ticks(30) })
    const { push: received, pushed } = receiving()
    const clock = testClock(0)
    let held = false
    const push = async (request: Request) => {
      if (!held && new URL(request.url).pathname.endsWith("-1.cmfv")) {
        held = true
        await ran(clock.adjust((LOSS_SECONDS + DRAIN_SECONDS + 0.5) * 1000))
      }
      return received(request)
    }
    const stopping = new AbortController()
    const ended = encodeLive({ ...options([async () => feedOf({ bytes: cued(media.bytes, [section]), seconds: media.seconds }, 4)], push, stopping.signal), clock })
    await until(() => trackOf(pushed, "v0").length > 5, 60)
    stopping.abort()
    await ended
    assert.isTrue(held, "the receiver held a push")
    const opened = await continuous(pushed)
    assert.closeTo(opened[0]!.timestamp, first, 0.001)
    for (const track of ["v0", "a0"]) {
      const [init, ...segments] = trackOf(pushed, track)
      const carried = segments.flatMap(({ bytes }) => eventsIn(bytes).map((event) => ({ event, bytes })))
      assert.lengthOf(carried, 1, `${track}: one emsg`)
      const opens = (await firstPacketOf(init!.bytes, carried[0]!.bytes)).timestamp
      assert.closeTo(carried[0]!.event.presentation, splice, 0.001, `${track}: at the section's own splice time`)
      assert.isTrue(opens <= splice && splice < opens + SEGMENT_SECONDS, `${track}: in the segment that time falls in`)
    }
  })

  it("writes an input whose timestamps start below zero from zero, carrying a splice_insert before the wrap and one after it once each in the segment its splice time falls in", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    const wrapped = await offsetTs(media.bytes, 95433, [])
    using sender = new Input({ source: new BufferSource(wrapped), formats: ALL_FORMATS })
    const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
    assert.isBelow(first, 0, "the demuxer reads the wrapped feed as starting below zero")
    const splices = [first + 2.5 * SEGMENT_SECONDS + 0.2, first + 5.5 * SEGMENT_SECONDS + 0.2]
    assert.isBelow(splices[0]!, 0)
    assert.isAbove(splices[1]!, 0)
    const sections = splices.map((at, id) => encodeCue({ command: "splice_insert", id: 70 + id, out: true, pts: (ticks(at) + PTS_WRAP) % PTS_WRAP, duration: ticks(30) }))
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive(options([async () => feedOf({ bytes: cued(wrapped, sections), seconds: media.seconds }, 4)], push, stopping.signal))
    await until(() => trackOf(pushed, "v0").length > 9, 60)
    stopping.abort()
    await ended
    const opened = await continuous(pushed)
    assert.closeTo(opened[0]!.timestamp, 0, 0.001, "the channel starts at zero")
    for (const track of ["v0", "a0"]) {
      const [init, ...segments] = trackOf(pushed, track)
      const carried = await Promise.all(segments.flatMap(({ bytes }) => eventsIn(bytes).map(async (event) => ({ event, opens: (await firstPacketOf(init!.bytes, bytes)).timestamp }))))
      assert.deepStrictEqual(carried.map(({ event }) => decodeCue(event.message)!.id), [70, 71], `${track}: each section once, in order`)
      for (const [at, { event, opens }] of carried.entries()) {
        const channelTime = splices[at]! - first
        assert.closeTo(event.presentation, channelTime, 0.001, `${track}: at the section's splice time on the channel`)
        assert.isTrue(opens <= channelTime && channelTime < opens + SEGMENT_SECONDS, `${track}: in the segment that time falls in`)
      }
    }
  })

  it("carries an MPEG-TS input's teletext page 888 as pop-on CEA-608 CC1 on every AVC rung, from its header's PTS to the header that erases it", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
    const [shown, erased] = [first + 2.3, first + 5.1]
    const bytes = subtitled(media.bytes, [
      { time: shown, units: [headerOf(0, 0x88, SUBTITLE), rowOf(0, 21, "\x0b\x0bHello from page 888\x0a\x0a"), rowOf(0, 22, "\x0b\x0bon two rows\x0a\x0a")] },
      { time: erased, units: [headerOf(0, 0x88, SUBTITLE)] }
    ])
    for (const [track, captions] of (await pushedCaptionsOf({ bytes, seconds: media.seconds }, 888)).entries()) {
      assert.deepStrictEqual(captions.map(textOf), ["Hello from page 888\non two rows"], `v${track}: the page's two rows`)
      assert.closeTo(captions[0]!.start, shown * 1000, 2 * FRAME_SECONDS * 1000, `v${track}: shown from its header's PTS`)
      assert.closeTo(captions[0]!.end, erased * 1000, 2 * FRAME_SECONDS * 1000, `v${track}: erased at the next header's`)
    }
  })

  it("pushes an input's teletext page 888 as WebVTT track t0 in its descriptor's language, one fragment beside each video segment, named and timed as it is", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
    const [shown, erased] = [first + 2.3, first + 5.1]
    const bytes = subtitled(media.bytes, [
      { time: shown, units: [headerOf(0, 0x88, SUBTITLE), rowOf(0, 21, "\x0b\x0bHello from page 888\x0a\x0a"), rowOf(0, 22, "\x0b\x0bon two rows\x0a\x0a")] },
      { time: erased, units: [headerOf(0, 0x88, SUBTITLE)] }
    ])
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({
      ...options([], push, stopping.signal),
      inputs: [{ name: "input0", open: async () => feedOf({ bytes, seconds: media.seconds }, 4), teletextPage: NO_TELETEXT, textTrackPage: 888, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }]
    })
    await until(() => trackOf(pushed, "t0").length > 4, 60)
    stopping.abort()
    await ended
    const [init, ...fragments] = trackOf(pushed, "t0")
    assert.match(init!.path, /\/t0\/init\.cmft$/)
    const video = trackOf(pushed, "v0").slice(1)
    const named = (segments: ReadonlyArray<Pushed>) => segments.map(({ path }) => path.slice(path.lastIndexOf("/") + 1).replace(/\.cmf[vt]$/, ""))
    assert.deepStrictEqual(named(fragments), named(video).slice(0, fragments.length), "a fragment per video segment, under its name")
    const cues: Array<{ readonly timestamp: number; readonly duration: number; readonly text: string }> = []
    for (const [at, fragment] of fragments.entries()) {
      assert.closeTo(getSegmentDecodeTime(fragment.bytes)! / 1000, (await firstPacketOf(trackOf(pushed, "v0")[0]!.bytes, video[at]!.bytes)).timestamp, 0.001, `fragment ${at} opens where its video segment does`)
      using input = inputOf(init!.bytes, fragment.bytes)
      const [track] = await input.getSubtitleTracks()
      assert.strictEqual(await track!.getLanguageCode(), "eng")
      for await (const cue of new SubtitleCueSink(track!).cues()) if (cue.text !== "") cues.push(cue)
    }
    const text = [...new Set(cues.map(({ text }) => text))]
    assert.deepStrictEqual(text, ["Hello from page 888\non two rows"], "the page's two rows, in every segment it shows in")
    assert.closeTo(cues[0]!.timestamp, shown, 2 * FRAME_SECONDS, "shown from its header's PTS")
    assert.closeTo(cues.at(-1)!.timestamp + cues.at(-1)!.duration, erased, 2 * FRAME_SECONDS, "erased at the next header's")
  })

  it("makes every audio rung from the input's audio track it selects by PID", { timeout: 120_000 }, async () => {
    const media = await bilingual([440, 880], 10)
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const sent = await Promise.all((await sender.getAudioTracks()).map(async (track) => ({ pid: (await track.getContainerId())!, frequency: await frequencyOf(track, 1) })))
    assert.deepStrictEqual(sent.map(({ frequency }) => frequency).toSorted((a, b) => a - b), [440, 880], "two tracks apart")
    for (const { frequency, pid } of sent) {
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({ ...options([], push, stopping.signal), inputs: [{ name: "input0", open: async () => feedOf(media, 4), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: { pid } }] })
      await until(() => trackOf(pushed, "a0").length > 3, 60)
      stopping.abort()
      await ended
      using audio = wholeTrackOf(pushed, "a0")
      const track = (await audio.getPrimaryAudioTrack())!
      assert.strictEqual(await frequencyOf(track, (await track.getFirstTimestamp()) + 1), frequency, `PID ${pid}`)
    }
  })

  it("makes each audio rung from the track it selects by PID, each carrying its own track's tone from the primary and then, after the failover, from the backup", { timeout: 120_000 }, async () => {
    const [main, backup] = await Promise.all([bilingual([440, 880], 20), bilingual([660, 1320], 20)])
    const tonesOf = async ({ bytes }: { readonly bytes: Uint8Array }) => {
      using sender = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
      return new Map(await Promise.all((await sender.getAudioTracks()).map(async (track) => [(await track.getContainerId())!, await frequencyOf(track, 1)] as const)))
    }
    const [mains, backups] = await Promise.all([tonesOf(main), tonesOf(backup)])
    const [high, low] = [...mains.keys()].toSorted((a, b) => mains.get(b)! - mains.get(a)!)
    const primary = switchable(main, 2)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const renditions = [LADDER[0]!, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }), audioTrack: { pid: high! } }, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }), audioTrack: { pid: low! } }] as const
    const ended = encodeLive({ ...options([primary.open, async () => feedOf(backup, 2)], push, stopping.signal), renditions })
    await until(() => trackOf(pushed, "a0").length > 3, 60)
    primary.kill()
    const killed = trackOf(pushed, "a0").length
    await until(() => trackOf(pushed, "a0").length > killed + 4, 60)
    stopping.abort()
    await ended
    const tones = [440, 660, 880, 1320]
    for (const [track, pid] of [["a0", high!], ["a1", low!]] as const) {
      const [before, after] = [mains.get(pid)!, backups.get(pid)!]
      using audio = wholeTrackOf(pushed, track)
      const sound = (await audio.getPrimaryAudioTrack())!
      const [first, last] = [await sound.getFirstTimestamp(), await sound.computeDuration()]
      const heard: Array<number> = []
      for (let at = first + 1; at < last - 1; at++) heard.push(await frequencyOf(sound, at))
      const steady = heard.filter((frequency) => tones.includes(frequency))
      assert.includeMembers([before, after], steady, `${track}: only its own track's tones (${heard.join(", ")})`)
      assert.include(steady, before, `${track}: the primary's tone`)
      assert.strictEqual(steady.at(-1), after, `${track}: the backup's tone after the failover`)
    }
  })

  for (const [channel, field] of [[EMBEDDED_CC1, 0], ["CC3", 1]] as const) it(`pushes an input's own CEA-608 ${channel} as WebVTT track t0, beside each video segment, from the frame that shows it to the one that erases it, and none of the other field's`, { timeout: 120_000 }, () =>
    withDir(async (dir) => {
      const pairsOf = (words: ReadonlyArray<readonly [number, number]>) => words.map(([byte0, byte1]): ClosedCaptionBytePair => ({ type: field, byte0, byte1 }))
      const otherOf = (words: ReadonlyArray<readonly [number, number]>) => words.map(([byte0, byte1]): ClosedCaptionBytePair => ({ type: field === 0 ? 1 : 0, byte0, byte1 }))
      const captions = (frame: number) => {
        if (frame === 60) return pairsOf(popOnPairsOf(["FROM SEI", "TWO ROWS"]))
        if (frame === 40) return otherOf(popOnPairsOf(["OTHER FIELD"]))
        return pairsOf(frame === 130 ? ERASED_PAIRS : [[0x80, 0x80]])
      }
      const file = join(dir, "captioned.ts")
      await writeVideo(file, { width: 320, height: 180, frameRate: FPS, paint: solid([0, 0, 0]), keyFrameInterval: 1, videoLate: 0, captions, codec: "avc", quality: new Quality("medium"), frames: 8 * FPS, container: "mpegts" })
      const media = { bytes: new Uint8Array(readFileSync(file)), seconds: 8 }
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([], push, stopping.signal),
        renditions: [LADDER[0]!],
        inputs: [{ name: "input0", open: async () => feedOf(media, 4), teletextPage: NO_TELETEXT, textTrackPage: channel, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }]
      })
      await until(() => trackOf(pushed, "t0").length > 3, 60)
      stopping.abort()
      await ended
      const [init, ...fragments] = trackOf(pushed, "t0")
      const cues: Array<{ readonly timestamp: number; readonly duration: number; readonly text: string }> = []
      for (const fragment of fragments) {
        using input = inputOf(init!.bytes, fragment.bytes)
        const [track] = await input.getSubtitleTracks()
        for await (const cue of new SubtitleCueSink(track!).cues()) if (cue.text !== "") cues.push(cue)
      }
      assert.deepStrictEqual([...new Set(cues.map(({ text }) => text))], ["FROM SEI\nTWO ROWS"], "the caption's two rows, in every segment it shows in")
      assert.closeTo(cues[0]!.timestamp, first + 60 / FPS, 2 * FRAME_SECONDS, "shown from the frame that sent its end of caption")
      assert.closeTo(cues.at(-1)!.timestamp + cues.at(-1)!.duration, first + 130 / FPS, 2 * FRAME_SECONDS, "erased at the frame that erased it")
    }))

  it("pushes an input's own CEA-708 service as WebVTT track t0 from the frame that shows it to the one that deletes it, none of another service, as one TTML stpp document a fragment under TTML_TEXT, and as an EBU-TT-D one under EBU_TT_D_TEXT", { timeout: 120_000 }, () =>
    withDir(async (dir) => {
      const captions = (frame: number) => {
        if (frame === 60) return dtvccPairsOf(cea708CommandsOf(["FROM SEI", "TWO ROWS"]), 0)
        if (frame === 130) return dtvccPairsOf(cea708CommandsOf([]), 1)
        return [{ type: 0 as const, byte0: 0x80, byte1: 0x80 }]
      }
      const file = join(dir, "captioned.ts")
      await writeVideo(file, { width: 320, height: 180, frameRate: FPS, paint: solid([0, 0, 0]), keyFrameInterval: 1, videoLate: 0, captions, codec: "avc", quality: new Quality("medium"), frames: 8 * FPS, container: "mpegts" })
      const media = { bytes: new Uint8Array(readFileSync(file)), seconds: 8 }
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const cuesOf = async (service: number, textFormat: LiveTextFormat = WEBVTT_TEXT) => {
        const { push, pushed } = receiving()
        const stopping = new AbortController()
        const ended = encodeLive({
          ...options([], push, stopping.signal),
          textFormat,
          renditions: [LADDER[0]!],
          inputs: [{ name: "input0", open: async () => feedOf(media, 4), teletextPage: NO_TELETEXT, textTrackPage: { cea708Service: service }, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }]
        })
        await until(() => trackOf(pushed, "t0").length > 3, 60)
        stopping.abort()
        await ended
        const [init, ...fragments] = trackOf(pushed, "t0")
        const cues: Array<{ readonly timestamp: number; readonly duration: number; readonly text: string }> = []
        for (const fragment of fragments) {
          using input = inputOf(init!.bytes, fragment.bytes)
          const [track] = await input.getSubtitleTracks()
          for await (const cue of new SubtitleCueSink(track!).cues()) if (cue.text !== "") cues.push(cue)
        }
        return { cues, init: init!.bytes, fragments: fragments.map(({ bytes }) => bytes) }
      }
      const { cues } = await cuesOf(1)
      assert.deepStrictEqual([...new Set(cues.map(({ text }) => text))], ["FROM SEI\nTWO ROWS"], "the window's two rows, in every segment it shows in")
      assert.closeTo(cues[0]!.timestamp, first + 60 / FPS, 2 * FRAME_SECONDS, "shown from the frame that completed its packet")
      assert.closeTo(cues.at(-1)!.timestamp + cues.at(-1)!.duration, first + 130 / FPS, 2 * FRAME_SECONDS, "gone at the frame that deleted its window")
      assert.deepStrictEqual((await cuesOf(2)).cues, [], "service 2 carries nothing")
      const ttml = await cuesOf(1, TTML_TEXT)
      const latin = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes)
      assert.include(latin(ttml.init), "stpp", "a TTML sample entry")
      assert.notInclude(latin(ttml.init), "wvtt")
      const secondsOfClock = (clock: string) => clock.split(":").reduce((total, part) => total * 60 + Number(part), 0)
      const shown = ttml.fragments.flatMap((bytes) => [...latin(bytes).matchAll(/<p begin="([\d:.]+)" end="([\d:.]+)">FROM SEI<br\/>TWO ROWS<\/p>/g)].map((match) => [secondsOfClock(match[1]!), secondsOfClock(match[2]!)] as const))
      assert.closeTo(shown[0]![0], first + 60 / FPS, 2 * FRAME_SECONDS, "timed on the track's media timeline, not the sample's")
      assert.closeTo(shown.at(-1)![1], first + 130 / FPS, 2 * FRAME_SECONDS)
      for (const bytes of ttml.fragments) assert.strictEqual(latin(bytes).match(/<\?xml/g)?.length, 1, "one TTML document a fragment")
      for (const bytes of ttml.fragments) assert.notInclude(latin(bytes), "ebuttm:conformsToStandard", "IMSC1 states no EBU-TT-D conformance")
      const ebu = await cuesOf(1, EBU_TT_D_TEXT)
      assert.include(latin(ebu.init), "stpp")
      const documents = ebu.fragments.map((bytes) => {
        const text = new TextDecoder().decode(bytes)
        return new DOMParser().parseFromString(text.slice(text.indexOf("<?xml"), text.lastIndexOf("</tt>") + "</tt>".length), "application/xml").documentElement!
      })
      for (const tt of documents) {
        assert.strictEqual(tt.localName, "tt")
        assert.strictEqual(tt.namespaceURI, "http://www.w3.org/ns/ttml")
        assert.strictEqual(tt.getAttribute("ttp:timeBase"), "media")
        assert.strictEqual(tt.getAttribute("ttp:cellResolution"), "32 15")
        assert.strictEqual(tt.getElementsByTagName("ebuttm:conformsToStandard")[0]?.textContent, "urn:ebu:tt:distribution:2018-04")
      }
      const ebuShown = documents.flatMap((tt) =>
        Array.from(tt.getElementsByTagName("p"))
          .filter((p) => p.textContent?.includes("FROM SEI"))
          .map((p) => [secondsOfClock(p.getAttribute("begin")!), secondsOfClock(p.getAttribute("end")!)] as const)
      )
      assert.closeTo(ebuShown[0]![0], first + 60 / FPS, 2 * FRAME_SECONDS, "EBU-TT-D timed on the track's media timeline")
      assert.closeTo(ebuShown.at(-1)![1], first + 130 / FPS, 2 * FRAME_SECONDS)
    }))

  it("pushes each track a Smooth output names as one long-lived POST of ftyp, Live Server Manifest, moov and moof+mdat fragments with tfxd, and opens it again after a refusal", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const posts: Array<{ readonly url: string; readonly bytes: Array<Uint8Array>; ended: boolean }> = []
    const errors: Array<string> = []
    const smoothPush = async (request: Request) => {
      const post: (typeof posts)[number] = { url: request.url, bytes: [], ended: false }
      posts.push(post)
      if (posts.filter(({ url }) => url === request.url).length === 1 && request.url.endsWith("Streams(v0)")) return new Response("not yet", { status: 503 })
      for await (const chunk of request.body!) post.bytes.push(chunk)
      post.ended = true
      return new Response(null, { status: 200 })
    }
    const stopping = new AbortController()
    const ended = encodeLive({
      ...options([async () => feedOf(media, 1)], push, stopping.signal),
      outputReconnectSeconds: 1,
      outputs: [{ name: "smooth", container: "mss", tracks: ["v0", "a0"], publishingPoint: "https://ingest.example/live.isml", push: smoothPush }],
      onOutputError: (output, error) => errors.push(`${output}: ${error.message}`)
    })
    await until(() => trackOf(pushed, "v0").length > 5, 60)
    stopping.abort()
    await ended
    assert.deepStrictEqual([...new Set(posts.map(({ url }) => url))].sort(), ["https://ingest.example/live.isml/Streams(a0)", "https://ingest.example/live.isml/Streams(v0)"])
    assert.strictEqual(errors.length, 1, errors.join("; "))
    for (const post of posts.filter(({ ended }) => ended)) {
      const body = Buffer.concat(post.bytes)
      const boxes: Array<{ readonly type: string; readonly at: number; readonly size: number }> = []
      for (let at = 0; at < body.length; at += body.readUInt32BE(at)) boxes.push({ type: body.toString("latin1", at + 4, at + 8), at, size: body.readUInt32BE(at) })
      assert.deepStrictEqual(boxes.slice(0, 3).map(({ type }) => type), ["ftyp", "uuid", "moov"], post.url)
      const manifest = boxes[1]!
      assert.strictEqual(body.subarray(manifest.at + 8, manifest.at + 24).toString("hex"), "a5d40b30e81411ddba2f0800200c9a66", "the Live Server Manifest Box")
      const smil = body.toString("utf8", manifest.at + 28, manifest.at + manifest.size)
      assert.match(smil, new RegExp(`<(video|audio) src="Streams\\(${/Streams\((\w+)\)/.exec(post.url)![1]}\\)" systemBitrate="\\d+">`))
      const rest = boxes.slice(3).map(({ type }) => type)
      assert.isAbove(rest.length, 4)
      assert.deepStrictEqual(rest, rest.map((_, at) => (at % 2 === 0 ? "moof" : "mdat")), "fragments alone: no styp, no emsg")
      const timings = boxes.slice(3).filter(({ type }) => type === "moof").map(({ at, size }) => {
        const tfxd = body.indexOf(Buffer.from("6d1d9b0542d544e680e2141daff757b2", "hex"), at)
        assert.isTrue(tfxd > at && tfxd < at + size, "a tfxd in the moof")
        return { time: Number(body.readBigUInt64BE(tfxd + 20)), duration: Number(body.readBigUInt64BE(tfxd + 28)) }
      })
      for (const [at, timing] of timings.slice(1).entries()) assert.strictEqual(timing.time, timings[at]!.time + timings[at]!.duration, `${post.url}: each fragment's tfxd time where the one before ends`)
      using input = new Input({ source: new BufferSource(new Uint8Array(body)), formats: ALL_FORMATS })
      const [track] = await input.getTracks()
      assert.isAbove(await track!.computeDuration(), 2, "the POSTed body plays as fragmented MP4")
    }
  })

  it("composes a multiview rung of both inputs side by side, each decoded as it arrives, while the other rung airs the input on air alone", { timeout: 120_000 }, async () => {
    const [dark, light] = await Promise.all([plain(40, () => 0.5, 8, SAMPLE_RATE), plain(200, () => 0.5, 8, SAMPLE_RATE)])
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const multiview = { width: 256, height: 144, tiles: [{ input: "input0", rectangle: { left: 0, top: 0, width: 128, height: 144 } }, { input: "input1", rectangle: { left: 128, top: 0, width: 128, height: 144 } }] }
    const ended = encodeLive({
      ...options([async () => feedOf(dark, 1), async () => feedOf(light, 1)], push, stopping.signal),
      renditions: [LADDER[0]!, { type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }), multiview }, LADDER[1]!]
    })
    await until(() => trackOf(pushed, "v1").length > 3, 60)
    stopping.abort()
    await ended
    const lumasOf = async (track: string) => {
      const [init, , segment] = trackOf(pushed, track)
      using input = inputOf(init!.bytes, segment!.bytes)
      for await (const sample of new VideoSampleSink((await input.getPrimaryVideoTrack())!).samples()) {
        using picture = sample
        const planes = new Uint8Array(picture.allocationSize())
        await picture.copyTo(planes)
        const { codedHeight: height, codedWidth: width } = picture
        return { width, sides: [planes[(height >> 1) * width + (width >> 2)]!, planes[(height >> 1) * width + ((3 * width) >> 2)]!] }
      }
      throw new Error(`no picture in ${track}`)
    }
    const view = await lumasOf("v1")
    assert.strictEqual(view.width, 256, "the layout's aspect")
    assert.closeTo(view.sides[0]!, 40, 16, "input0 on the left")
    assert.closeTo(view.sides[1]!, 200, 16, "input1, not on air, on the right")
    const aired = await lumasOf("v0")
    for (const side of aired.sides) assert.closeTo(side, 40, 16, "the plain rung airs input0 alone")
    assert.throws(() => refuseMultiview({ ...multiview, tiles: [{ input: "input2", rectangle: multiview.tiles[0]!.rectangle }] }, ["input0", "input1"]), /no input of the channel/)
    assert.throws(() => refuseMultiview({ ...multiview, tiles: [{ input: "input0", rectangle: { left: 200, top: 0, width: 128, height: 144 } }] }, ["input0"]), /falls outside/)
  })

  it("adds no captions for an input with no teletext stream, nor for one sending page 888 whose page is NO_TELETEXT", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
    const bytes = subtitled(media.bytes, [{ time: first + 2.3, units: [headerOf(0, 0x88, SUBTITLE), rowOf(0, 22, "\x0bNot carried\x0a")] }])
    assert.deepStrictEqual(await pushedCaptionsOf(media, 888), [[], []], "no teletext stream")
    assert.deepStrictEqual(await pushedCaptionsOf({ bytes, seconds: media.seconds }, NO_TELETEXT), [[], []], "the page set to none")
  })

  it("ends neither track when its only input ends, and serves the slate until the input is opened again", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    let opened = 0
    const ended = encodeLive({ ...options([async () => (opened++ === 0 ? feedOf(media, 4, 6) : new Promise<Input>(() => undefined))], push, stopping.signal), slate: greySlate() })
    await until(() => trackOf(pushed, "v0").length > 8, 60)
    stopping.abort()
    await ended
    await continuous(pushed)
    markedLast(pushed)
    const frames = await framesOf(pushed)
    assert.strictEqual(frames.at(-1)!.shown, "slate")
    assert.isAbove(frames.filter(({ shown }) => shown === "slate").length, 2 * SEGMENT_SECONDS / FRAME_SECONDS)
  })

  it("returns within the loss time once stopped, though an input's open has not settled, and gives that open an aborted signal", { timeout: 30_000 }, async () => {
    const { push } = receiving()
    const stopping = new AbortController()
    let received: AbortSignal | undefined
    const ended = encodeLive(options([(signal) => {
      received = signal
      return new Promise<Input>(() => undefined)
    }], push, stopping.signal))
    await until(() => received !== undefined, 5)
    const stoppedAt = performance.now()
    stopping.abort()
    await ended
    assert.isBelow(performance.now() - stoppedAt, (LOSS_SECONDS + 1) * 1000)
    assert.isTrue(received!.aborted)
  })

  it("reports an input that fails to open, by its name", { timeout: 30_000 }, async () => {
    const { push } = receiving()
    const stopping = new AbortController()
    const failure = new Error("no such feed")
    const reported: Array<readonly [string, unknown]> = []
    const ended = encodeLive({ ...options([() => Promise.reject(failure)], push, stopping.signal), onInputError: (input, error) => void reported.push([input, error]) })
    await until(() => reported.length > 0, 5)
    stopping.abort()
    await ended
    assert.deepStrictEqual(reported[0], ["input0", failure])
  })

  it("reads a RIST main profile input a RistTarget feeds, then serves the slate once the sender stops", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    const sent = media.bytes.subarray(0, Math.floor((media.bytes.length * 6) / media.seconds / TS_PACKET) * TS_PACKET)
    let port = await freeUdpPort()
    while (port % 2 === 1) port = await freeUdpPort()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    let opened = 0
    const ended = encodeLive({
      ...options([async () =>
        opened++ === 0
          ? new Input({ source: new RistSource(`rist://127.0.0.1:${port}`, { profile: "main", bufferMs: 200, readTimeout: READ_TIMEOUT_SECONDS }), formats: ALL_FORMATS })
          : new Promise<Input>(() => undefined)], push, stopping.signal),
      slate: greySlate()
    })
    const sender = new TargetWriter(new RistTarget(`rist://127.0.0.1:${port}`, { profile: "main" }))
    const perMs = media.bytes.length / (1000 * media.seconds)
    const started = performance.now()
    for (let at = 0; at < sent.length; await sleep(20)) {
      const until = Math.min(sent.length, Math.ceil((performance.now() - started) * perMs))
      sender.write(sent.subarray(at, until))
      await sender.flush()
      at = until
    }
    await sender.close()
    await until(() => trackOf(pushed, "v0").length > 7, 60)
    stopping.abort()
    await ended
    await continuous(pushed)
    const shown = (await framesOf(pushed)).map(({ shown }) => shown)
    assert.deepStrictEqual(shown.filter((each, at) => at === 0 || each !== shown[at - 1]), ["primary", "slate"], "the RIST input, then the slate")
    assert.isAbove(shown.filter((each) => each === "primary").length, 2 * SEGMENT_SECONDS / FRAME_SECONDS, "seconds of the input")
  })

  it("reads a live HLS input over HTTP as it grows, its own picture on the channel's timeline, and fails over to the backup once its origin stops answering", { timeout: 120_000 }, async () => {
    using file = new Input({ source: new FilePathSource(source), formats: ALL_FORMATS })
    const origin = await liveHlsOf(await hlsOf(file, SEGMENT_SECONDS, new MpegTsOutputFormat(), "none", new Date(), []))
    const backup = await toned(60)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({
      ...options([
        async () => new Input({ source: new UrlSource(origin.url, { retryTimeout: READ_TIMEOUT_SECONDS }), formats: ALL_FORMATS }),
        async () => feedOf(backup, 1)
      ], push, stopping.signal),
      hlsBufferSeconds: 2 * SEGMENT_SECONDS,
      slate: greySlate()
    })
    await until(() => trackOf(pushed, "v0").length > 8, 60)
    origin.stop()
    const stoppedAt = trackOf(pushed, "v0").length
    await until(() => trackOf(pushed, "v0").length > stoppedAt + 3, 60)
    stopping.abort()
    await ended
    origin.close()
    await continuous(pushed)
    const shown = (await framesOf(pushed)).map(({ shown }) => shown).filter((each) => each !== "slate")
    assert.deepStrictEqual(shown.filter((each, at) => at === 0 || each !== shown[at - 1]).slice(-2), ["primary", "backup"], "the HLS input, then the backup")
    assert.isAbove(shown.filter((each) => each === "primary").length, 3 * SEGMENT_SECONDS / FRAME_SECONDS, "seconds of the HLS input")
  })

  for (const carriage of ["mpegts", "cmaf"] as const) {
    it(`carries the splice_insert and the ID3 tag a live HLS input of ${carriage} segments carries${carriage === "cmaf" ? ", the splice as an EXT-X-DATERANGE SCTE35-OUT," : " in them"} as emsg at their own times in the segment each falls in`, { timeout: 120_000 }, async () => {
      const media = await remuxed()
      using file = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await file.getPrimaryVideoTrack())!.getFirstTimestamp()
      const dated = new Date()
      const splice = first + 3 * SEGMENT_SECONDS
      const tagged = first + 2 * SEGMENT_SECONDS
      const opened = Math.min(...await Promise.all((await file.getTracks()).map((track) => track.getFirstTimestamp())))
      const section = encodeCue({ command: "splice_insert", id: 77, out: true, pts: ticks(splice - opened + HLS_INPUT_BASE), duration: ticks(30) })
      const origin = await liveHlsOf(await hlsOf(file, SEGMENT_SECONDS, carriage === "mpegts" ? new MpegTsOutputFormat({ scte35Pid: SCTE35_PID, timedMetadataPid: TS_TIMED_METADATA_PID }) : new CmafOutputFormat(), carriage === "mpegts" ? "none" : "daterange", dated, [
        { at: tagged + FRAME_SECONDS, mark: (output) => addId3Metadata(output, { time: tagged, data: id3Of("carried") }) },
        { at: splice + FRAME_SECONDS, mark: (output) => addScte35Section(output, section, { outOfNetwork: true, breakDuration: 30 }) }
      ]))
      const { push, pushed } = receiving()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => new Input({ source: new UrlSource(origin.url, { retryTimeout: READ_TIMEOUT_SECONDS, quietRetries: true }), formats: ALL_FORMATS })], push, stopping.signal),
        hlsBufferSeconds: 2 * SEGMENT_SECONDS,
        onInputError: (input, error) => void errors.push(`${input}: ${error.message}`)
      })
      await until(() => trackOf(pushed, "v0").length > 6, 60)
      stopping.abort()
      await ended
      origin.close()
    assert.deepStrictEqual(errors, [])
      for (const track of ["v0", "a0"]) {
        const [init, ...segments] = trackOf(pushed, track)
        const carried = segments.flatMap(({ bytes }) => eventsIn(bytes).map((event) => ({ event, bytes })))
        const spliced = carried.filter(({ event }) => event.scheme === SCTE35_SCHEMES.inband)
        assert.lengthOf(spliced, 1, `${track}: one emsg for the splice`)
        const opens = (await firstPacketOf(init!.bytes, spliced[0]!.bytes)).timestamp - dated.getTime() / 1000
        assert.closeTo(spliced[0]!.event.presentation - dated.getTime() / 1000, splice, 0.001, `${track}: at the splice's own time`)
        assert.isTrue(opens <= splice + 0.001 && splice < opens + SEGMENT_SECONDS, `${track}: in the segment that time falls in`)
        const decoded = decodeCue(spliced[0]!.event.message)!
        assert.deepInclude(decoded, { command: 0x05, id: 77, out: true, crcValid: true })
        assert.strictEqual((decoded.ptsTime! + decoded.ptsAdjustment) % PTS_WRAP, ticks(spliced[0]!.event.presentation) % PTS_WRAP, `${track}: the section's own time is where the emsg says`)
        const tags = carried.filter(({ event }) => event.scheme === ID3_EMSG_SCHEME)
        assert.lengthOf(tags, 1, `${track}: one emsg for the ID3 tag`)
        assert.closeTo(tags[0]!.event.presentation - dated.getTime() / 1000, tagged, 0.001, `${track}: at the tag's own time`)
        assert.strictEqual(new TextDecoder().decode(tags[0]!.event.message.subarray(21)), "carried")
      }
    })
  }

  it("pushes a segment once the next one opens, without waiting for that one to complete, and every segment whole", { timeout: 60_000 }, async () => {
    const { bytes, seconds } = await remuxed()
    const cutAt = (media: number) => Math.floor((bytes.length * media) / seconds / TS_PACKET) * TS_PACKET
    const { promise: released, resolve: release } = Promise.withResolvers<void>()
    const { promise: held, resolve: hold } = Promise.withResolvers<void>()
    const parts = [bytes.subarray(0, cutAt(3.25 * SEGMENT_SECONDS)), bytes.subarray(cutAt(3.25 * SEGMENT_SECONDS), cutAt(6 * SEGMENT_SECONDS))]
    const feed = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (parts.length === 1) {
          hold()
          await released
        }
        const part = parts.shift()
        if (part === undefined) return controller.close()
        controller.enqueue(part)
      }
    })
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({
      ...options([async () => new Input({ source: new ReadableStreamSource(feed), formats: ALL_FORMATS })], push, stopping.signal),
      lossSeconds: 30
    })
    await held
    await until(() => trackOf(pushed, "v0").length >= 3, 30)
    release()
    await until(() => trackOf(pushed, "v0").length >= 5, 30)
    stopping.abort()
    await ended
    await continuous(pushed)
    const times = await pushedTimesOf(pushed, "v0")
    const frame = times[1]! - times[0]!
    for (const [at, time] of times.slice(1).entries()) assert.closeTo(time - times[at]!, frame, 0.002, `frame ${at + 1} follows the one before, none lost to a segment pushed while it was open`)
  })

  it("waits for a slow receiver rather than dropping a segment", { timeout: 60_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({
      ...options([async () => feedOf(media, 4)], async (request) => {
        await sleep(1000)
        return await push(request)
      }, stopping.signal),
      lossSeconds: 30
    })
    await until(() => trackOf(pushed, "v0").length > 5, 60)
    stopping.abort()
    await ended
    for (const track of ["v0", "a0"]) {
      const numbers = numbersOf(trackOf(pushed, track).slice(1))
      assert.isAtLeast(numbers.length, 5)
      assert.deepStrictEqual(numbers, numbers.map((_, at) => numbers[0]! + at), "a receiver slower than the feed misses no segment")
    }
  })

  it("rejects with the receiver's refusal and pushes nothing of that track after it", { timeout: 60_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving((path) => (/\/v0\/\d+-/.test(path) ? 412 : 204))
    const refused = await encodeLive(options([async () => feedOf(media, 4, 20)], push, new AbortController().signal)).then(() => undefined, (error: Error) => error)
    assert.instanceOf(refused, PushRefused)
    assert.strictEqual(refused.status, 412)
    assert.match(refused.url, /^http:\/\/receiver\.example\/ingest\/ch1\/v0\/\d+-\d+\.cmfv$/)
    assert.strictEqual(trackOf(pushed, "v0").length, 2)
  })

  it("encodes an AV1 rung beside an AVC one, which alone carries captions", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({ ...options([async () => feedOf(media, 4)], push, stopping.signal), renditions: [...LADDER, { type: "video", codec: "av1", height: 144, quality: new Quality({ bitrate: 150_000 }) }] })
    await Promise.race([until(() => trackOf(pushed, "v1").length > 3, 60), ended])
    stopping.abort()
    await ended
    const [init, segment] = trackOf(pushed, "v1")
    assert.strictEqual((await firstPacketOf(init!.bytes, segment!.bytes)).type, "key")
    using input = inputOf(init!.bytes, segment!.bytes)
    assert.strictEqual(await (await input.getPrimaryVideoTrack())!.getCodec(), "av1")
  })

  it("encodes a ProRes rung under its profile's four-character code and an MPEG-2 4:2:2 rung as 4:2:2 Profile, as encode does", { timeout: 120_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const renditions: ReadonlyArray<Rendition> = [
      ...LADDER,
      { type: "video", codec: "prores", height: 144, quality: prores("hq") },
      { type: "video", codec: "mpeg2", height: 144, quality: new Quality({ bitrate: 2_000_000 }), encoder: { profile: MPEG2_422 } }
    ]
    const ended = encodeLive({ ...options([async () => feedOf(media, 4)], push, stopping.signal), renditions })
    await Promise.race([until(() => trackOf(pushed, "v1").length > 2 && trackOf(pushed, "v2").length > 2, 60), ended])
    stopping.abort()
    await ended
    const dir = mkdtempSync(join(tmpdir(), "beeframe-live-codecs-"))
    const decoded = await Promise.all(["v1", "v2"].map(async (track) => {
      const [init, segment] = trackOf(pushed, track)
      const file = join(dir, `${track}.mp4`)
      writeFileSync(file, new Uint8Array([...init!.bytes, ...segment!.bytes]))
      await using demuxer = await Demuxer.open(file)
      using input = inputOf(init!.bytes, segment!.bytes)
      return [await (await input.getPrimaryVideoTrack())!.getCodecParameterString(), demuxer.streams[0]!.codecpar.format]
    })).finally(() => rmSync(dir, { recursive: true, force: true }))
    assert.deepStrictEqual(decoded, [["apch", AV_PIX_FMT_YUV422P10LE], ["mp4v.65", AV_PIX_FMT_YUV422P]])
  })

  it("sizes an odd-height rung up to even lines and a stated odd width up to an even one", { timeout: 120_000 }, async () => {
    const renditions: ReadonlyArray<VideoRendition> = [
      { type: "video", codec: "avc", height: 143, quality: new Quality({ bitrate: 150_000 }) },
      { type: "video", codec: "avc", height: 121, size: { width: 201, fit: "contain" }, quality: new Quality({ bitrate: 150_000 }) }
    ]
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({ ...options([async () => feedOf(media, 4)], push, stopping.signal), renditions: [...LADDER, ...renditions] })
    await Promise.race([until(() => trackOf(pushed, "v1").length > 1 && trackOf(pushed, "v2").length > 1, 60), ended])
    stopping.abort()
    await ended
    const live = await Promise.all(["v1", "v2"].map(async (track) => {
      const [init, segment] = trackOf(pushed, track)
      using input = inputOf(init!.bytes, segment!.bytes)
      const video = (await input.getPrimaryVideoTrack())!
      return [await video.getCodedWidth(), await video.getCodedHeight()]
    }))
    assert.deepStrictEqual(live, [[256, 144], [202, 122]], "640x360 at 143 lines is 256x144; 201x121 is 202x122")
  })

  it("refuses a quality its codec cannot take, as encode does, before pushing anything", { timeout: 60_000 }, async () => {
    const { push, pushed } = receiving()
    const refusal = (rendition: VideoRendition) =>
      encodeLive({ ...options([() => new Promise<never>(() => undefined)], push, AbortSignal.timeout(30_000)), renditions: [rendition] }).then(() => "", (error: Error) => error.message)
    assert.match(await refusal({ type: "video", codec: "prores", height: 144, quality: new Quality({ bitrate: 1_000_000 }) }), /a prores rung.s quality is prores\(profile\), not a Quality/)
    assert.match(await refusal({ type: "video", codec: "hevc", height: 144, quality: avcIntra(100) }), /a hevc rung.s quality is a Quality or qvbr\(level\), not avcIntra\(class\)/)
    assert.deepStrictEqual(pushed, [])
  })

  it("refuses an AVC-Intra rung at a size its class does not code, as encode does", { timeout: 60_000 }, async () => {
    const media = await remuxed()
    const { push } = receiving()
    const failed = await encodeLive({ ...options([async () => feedOf(media, 4)], push, AbortSignal.timeout(30_000)), renditions: [...LADDER, { type: "video", codec: "avc", height: 144, quality: avcIntra(50) }] }).then(() => "", (error: Error) => error.message)
    assert.match(failed, /AVC-Intra 50 codes 960x720 or 1440x1080, not 256x144/)
  })

  it("reports a scheduled switch to an input the channel does not have, skips it and carries on, under a recurring schedule that never ends", { timeout: 60_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const errors: Array<readonly [string, string]> = []
    const stopping = new AbortController()
    const recurring = (after: number, at: number): ReadonlyArray<ScheduledAction> => {
      const actions: Array<ScheduledAction> = []
      for (let second = Math.max(Math.floor(after) + 1, 0); second <= at; second++) actions.push({ type: "switch", input: second % 2 === 0 ? "input0" : "missing" })
      return actions
    }
    const ended = encodeLive({ ...options([async () => feedOf(media, 4)], push, stopping.signal), actionsOf: recurring, onInputError: (input, error) => void errors.push([input, error.message]) })
    await Promise.race([until(() => trackOf(pushed, "v0").length > 4, 30), ended])
    stopping.abort()
    await ended
    assert.isAbove(trackOf(pushed, "v0").length, 4)
    assert.deepStrictEqual(errors[0], ["missing", "a switch to missing, which is not one of the channel's inputs"])
  })

  it("resamples an audio rung to the sampleRate it states", { timeout: 60_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({ ...options([async () => feedOf(media, 4)], push, stopping.signal), renditions: [LADDER[0]!, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }), sampleRate: 44_100 }] })
    await until(() => trackOf(pushed, "a0").length >= 2, 30)
    stopping.abort()
    await ended
    const [init, first] = trackOf(pushed, "a0")
    using input = inputOf(init!.bytes, first!.bytes)
    assert.strictEqual(await (await input.getPrimaryAudioTrack())!.getSampleRate(), 44_100)
  })

  it("encodes an Opus rung from a 44.1 kHz input at a rate Opus encodes, as encode does", { timeout: 60_000 }, async () => {
    const media = await plain(16, () => 0.5, 8, 44_100)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({ ...options([async () => feedOf(media, 4)], push, stopping.signal), renditions: [LADDER[0]!, { type: "audio", codec: "opus", quality: new Quality({ bitrate: 64_000 }) }] })
    await until(() => trackOf(pushed, "a0").length >= 2, 30)
    stopping.abort()
    await ended
    const [init, first] = trackOf(pushed, "a0")
    using input = inputOf(init!.bytes, first!.bytes)
    assert.strictEqual(await (await input.getPrimaryAudioTrack())!.getSampleRate(), 48_000)
  })

  it("rejects with the error of a rung its encoder cannot be configured for", { timeout: 60_000 }, async () => {
    const media = await remuxed()
    const { push } = receiving()
    const failed = await encodeLive({ ...options([async () => feedOf(media, 4)], push, new AbortController().signal), renditions: [...LADDER, { type: "video", codec: "avc", height: 100_000, quality: new Quality({ bitrate: 150_000 }) }] }).then(() => undefined, (error: Error) => error)
    assert.instanceOf(failed, Error)
    assert.notInstanceOf(failed, PushRefused)
  })

  it("ends every track when aborted, its open segment closed where it stood and marked lmsg, and resolves", { timeout: 60_000 }, async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive(options([async () => feedOf(media, 4)], push, stopping.signal))
    await until(() => trackOf(pushed, "v0").length >= 3, 30)
    stopping.abort()
    await ended
    for (const track of ["v0", "a0"]) assert.isBelow(trackOf(pushed, track).length - 1, 10, "the encode stopped well before the feed did")
    markedLast(pushed)
    const [init, ...video] = trackOf(pushed, "v0")
    for (const [at, { bytes }] of video.entries()) {
      using input = inputOf(init!.bytes, bytes)
      const track = (await input.getTracks())[0]!
      const span = (await track.computeDuration()) - (await track.getFirstTimestamp())
      assert.strictEqual((await new EncodedPacketSink(track).getFirstPacket())!.type, "key")
      if (at < video.length - 1) assert.closeTo(span, SEGMENT_SECONDS, 0.001)
      else assert.isAtMost(span, SEGMENT_SECONDS + 0.001, "the open segment is closed where the abort found it")
    }
  })

  it(
    "fails over from a lost primary to the backup within the bound, to the slate when the backup is lost too, and back to the primary where a segment opens, on one timeline",
    { timeout: 180_000 },
    async () => {
      const [primary, backup] = await Promise.all([remuxed().then(inDisplayOrder), remuxed(true).then(inDisplayOrder)]).then(([plain, cropped]) => [switchable(plain, 1), switchable(cropped, 1)] as const)
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({ ...options([primary.open, backup.open], push, stopping.signal), slate: greySlate() })
      const segments = () => trackOf(pushed, "v0").length - 1
      const switches: Array<{ readonly what: string; readonly at: number; readonly segments: number }> = []
      const started = performance.now()
      const mark = (what: string, act: () => void) => {
        act()
        switches.push({ what, at: (performance.now() - started) / 1000, segments: segments() })
      }
      await until(() => segments() >= 3, 60)
      mark("primary lost", primary.kill)
      await until(() => segments() >= switches.at(-1)!.segments + 3, 60)
      mark("backup lost", backup.kill)
      await until(() => segments() >= switches.at(-1)!.segments + 3, 60)
      mark("primary back", primary.revive)
      await until(() => segments() >= switches.at(-1)!.segments + 3, 60)
      stopping.abort()
      await ended
      const opened = await continuous(pushed)
      const frames = await framesOf(pushed)
      const runs = frames.reduce<Array<{ shown: Shown; from: number; to: number; segment: number }>>((sofar, { segment, shown, t }) => {
        const last = sofar.at(-1)
        if (last?.shown === shown) last.to = t
        else sofar.push({ shown, from: t, to: t, segment })
        return sofar
      }, [])
      const timeline = frames.map(({ t }) => t)
      assert.deepStrictEqual(runs.map(({ shown }) => shown), ["primary", "slate", "backup", "slate", "primary"])
      assert.deepStrictEqual(timeline.slice(1).map((t, at) => Number((t - timeline[at]!).toFixed(3))), timeline.slice(1).map(() => FRAME_SECONDS), "every frame follows the one before")
      const [, filled, , , back] = runs
      assert.isAtMost(filled!.to - filled!.from + FRAME_SECONDS, LOSS_SECONDS + 0.5, "the backup takes over within the bound")
      assert.closeTo((back!.from - opened[0]!.timestamp) % SEGMENT_SECONDS, 0, 0.002, "the primary returns where a segment opens")
      assert.strictEqual(opened[back!.segment]!.timestamp, back!.from, "and that segment opens on the primary")
    }
  )

  /** Held past the loss time, an audio push stalls the audio reader behind its rung's encoder: the wait is the channel's, not the input's. */
  it("takes a receiver that holds an audio push past the loss time for a slow one, not a silent input: the input's sound is carried unbroken", { timeout: 120_000 }, async () => {
    const media = await toned(20)
    const { push: received, pushed } = receiving()
    let held = false
    const push = async (request: Request) => {
      if (!held && new URL(request.url).pathname.endsWith("-1.cmfa")) {
        held = true
        await sleep((LOSS_SECONDS + 1.5) * 1000)
      }
      return received(request)
    }
    const stopping = new AbortController()
    const ended = encodeLive(options([async () => feedOf(media, 1)], push, stopping.signal))
    await until(() => trackOf(pushed, "a0").length > 6, 60)
    stopping.abort()
    await ended
    assert.isTrue(held, "the receiver held a push")
    using audio = wholeTrackOf(pushed, "a0")
    const quiet: Array<number> = []
    for await (const sample of new AudioSampleSink((await audio.getPrimaryAudioTrack())!).samples(0.5, 9.5)) {
      const data = new Float32Array(sample.numberOfFrames)
      sample.copyTo(data, { planeIndex: 0, format: "f32-planar" })
      if (Math.sqrt(data.reduce((total, value) => total + value * value, 0) / data.length) < 0.1) quiet.push(sample.timestamp)
      sample.close()
    }
    assert.deepStrictEqual(quiet, [], "no silence where the input sounds")
  })

  it("hears a mark played just after another, the slate's silence between, as a tone of its own", () => {
    const toneOf = (from: number) => Array.from({ length: MARK_FRAMES * SAMPLE_RATE / FPS }, (_, at) => from + at / SAMPLE_RATE)
    assert.deepStrictEqual(onsetsOf([...toneOf(36.5), ...toneOf(36.62)]), [36.5, 36.62])
  })

  it("moves audio with video: across 22 moves between the primary and the backup every tone stays on its white within an AAC frame, from the first mark to the last", { timeout: 300_000 }, async () => {
    const [primary, backup] = await Promise.all([marked(60, 0, 180, 180), marked(120, BACKUP_PHASE, 180, 180)]).then(([plain, phased]) => [switchable(plain, 1), switchable(phased, 1)] as const)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive(options([primary.open, backup.open], push, stopping.signal))
    const segments = () => trackOf(pushed, "v0").length - 1
    const segmentsMore = async (more: number) => {
      const at = segments()
      await until(() => segments() >= at + more, 60)
    }
    await segmentsMore(2)
    for (let cycle = 0; cycle < 11; cycle++) {
      primary.kill()
      await segmentsMore(2)
      primary.revive()
      await segmentsMore(3)
    }
    stopping.abort()
    await ended
    await continuous(pushed)
    const { frames, tones, white } = await marksOf(pushed)
    const shown = frames.flatMap(({ luma, t }) => Object.entries({ primary: 60, backup: 120 }).filter(([, grey]) => Math.abs(luma - grey) < 20).map(([input]) => ({ t, input })))
    const moves = shown.filter(({ input }, at) => at > 0 && input !== shown[at - 1]!.input)
    const offsets = white.map((t) => tones.reduce((nearest, tone) => (Math.abs(tone - t) < Math.abs(nearest - t) ? tone : nearest), Infinity) - t)
    const [first] = offsets
    const settled = offsets.filter((_, at) => white[at]! > moves.at(-1)!.t)
    assert.isAtLeast(moves.length, 20)
    assert.isNotEmpty(settled)
    for (const [at, offset] of offsets.entries()) assert.closeTo(offset, first!, AUDIO_FRAME_SECONDS, `the mark at ${white[at]} keeps its tone`)
  })

  it("ends a stalled primary's source and encodes every frame of the bytes it delivered, as a feed closing at the same byte gives them, before the slate and the backup", { timeout: 120_000 }, async () => {
    const [plain, cropped] = await Promise.all([remuxed(), remuxed(true)])
    const STALL_SECONDS = 5
    using delivered = new Input({ source: new BufferSource(plain.bytes.subarray(0, Math.floor((plain.bytes.length * STALL_SECONDS) / plain.seconds / TS_PACKET) * TS_PACKET)), formats: ALL_FORMATS })
    const fed: Array<number> = []
    for await (const sample of new VideoSampleSink((await delivered.getPrimaryVideoTrack())!).samples()) {
      fed.push(sample.timestamp)
      sample.close()
    }
    let opened = 0
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({
      ...options([async () => (opened++ === 0 ? feedOf(plain, 1, STALL_SECONDS, () => true, false) : new Promise<Input>(() => undefined)), async () => feedOf(cropped, 1)], push, stopping.signal),
      slate: greySlate()
    })
    await until(() => trackOf(pushed, "v0").length > 6, 60)
    stopping.abort()
    await ended
    const frames = await framesOf(pushed)
    assert.deepStrictEqual(frames.map(({ shown }) => shown).filter((shown, at, all) => at === 0 || shown !== all[at - 1]), ["primary", "slate", "backup"])
    assert.deepStrictEqual(frames.filter(({ shown }) => shown === "primary").map(({ t }) => t), fed, "every frame of the bytes delivered")
  })

  it("never carries one input's picture with another's sound: an input whose audio stops is followed whole", { timeout: 120_000 }, async () => {
    const [primary, backup] = await Promise.all([marked(60, 0, 40, 6), marked(120, BACKUP_PHASE, 40, 40)])
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive(options([async () => feedOf(primary, 1), async () => feedOf(backup, 1)], push, stopping.signal))
    await until(() => trackOf(pushed, "a0").length > 7, 60)
    stopping.abort()
    await ended
    await continuous(pushed)
    const { tones, white } = await marksOf(pushed)
    assert.isAtLeast(tones.length, 8)
    for (const tone of tones) assert.isTrue(white.some((t) => Math.abs(tone - t) < 2 * AUDIO_FRAME_SECONDS), `the tone at ${tone} is on a white of the input shown`)
  })

  it("plays an input's sound to its end though the input ends while its sound waits behind its picture: every tone stays on its white", { timeout: 120_000 }, async () => {
    const media = await marked(60, 0, 6, 6)
    const { push: received, pushed } = receiving()
    const held: Array<string> = []
    const push = async (request: Request) => {
      const { pathname } = new URL(request.url)
      if (/-(1\.cmfv|2\.cmfa)$/.test(pathname) && !held.includes(pathname)) {
        held.push(pathname)
        await sleep(5000)
      }
      return received(request)
    }
    const stopping = new AbortController()
    let opened = 0
    const ended = encodeLive(options([async () => (opened++ === 0 ? feedOf(media, 1) : new Promise<Input>(() => undefined))], push, stopping.signal))
    await until(() => trackOf(pushed, "a0").length > 4, 60)
    stopping.abort()
    await ended
    assert.lengthOf(held, 2, "the receiver held a video push and an audio push")
    const { tones, white } = await marksOf(pushed)
    assert.isAtLeast(white.length, 6)
    for (const t of white) assert.isTrue(tones.some((tone) => Math.abs(tone - t) < 2 * AUDIO_FRAME_SECONDS), `the white at ${t} keeps its tone`)
  })

  it("disposes a lost SRT primary while its backup is read, and both when stopped, each while its read waits on a sender that is connected and silent", { timeout: 90_000 }, async () => {
    const ports = [await freeUdpPort(), await freeUdpPort()]
    const opened: Array<Array<Timed>> = [[], []]
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive(options(ports.map((port, at) => async () => {
      const input = new Timed({ source: new NetworkSource(`srt://127.0.0.1:${port}?mode=listener`, { readTimeout: READ_TIMEOUT_SECONDS }), formats: ALL_FORMATS })
      opened[at]!.push(input)
      return input
    }), push, stopping.signal))
    const [primary, backup] = [silentSender(ports[0]!, 3 * SEGMENT_SECONDS), silentSender(ports[1]!, 6 * SEGMENT_SECONDS)]
    const exited = [primary, backup].map(({ sender }) => new Promise((exit) => sender.once("exit", exit)))
    try {
      await primary.silent
      const quiet = performance.now()
      await until(() => opened[0]!.length > 1, 10)
      const [lost] = opened[0]![0]!.disposals
      assert.isDefined(lost, "the primary is disposed")
      assert.isBelow(lost.at, quiet + READ_TIMEOUT_SECONDS * 1000, "once lost, before its read could time out")
      await backup.silent
      await sleep(500)
      const stopped = performance.now()
      stopping.abort()
      await ended
      const teardown = (performance.now() - stopped) / 1000
      const disposals = opened.flat().flatMap(({ disposals }) => disposals)
      assert.isAtLeast(opened[1]![0]!.disposals[0]!.at, stopped, "the backup is disposed on the stop, its read still waiting")
      assert.isAtMost(teardown, READ_TIMEOUT_SECONDS + 1, "the channel stops within the read timeout")
      for (const { took } of disposals) assert.isAtMost(took, READ_TIMEOUT_SECONDS + 1, "a dispose returns within the read timeout")
      await continuous(pushed)
    } finally {
      for (const { sender } of [primary, backup]) sender.stdin.end()
      await Promise.race([Promise.all(exited), sleep(5000)])
      for (const { sender } of [primary, backup]) sender.kill("SIGKILL")
    }
  })

  /** Every ffmpeg here runs asynchronously: this file's tests run concurrently, and a synchronous one stalls the SRT test's event loop. */
  describe("picture", { timeout: 120_000 }, () => {
    const scratch = (run: (dir: string) => Promise<void>) => async () => {
      const dir = mkdtempSync(join(tmpdir(), "beeframe-live-picture-"))
      try {
        await run(dir)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    /** `seconds` of a painted video as MPEG-TS, at a contribution encoder's quality. */
    const feed = async (dir: string, seconds: number, written: Omit<Written, "frames" | "container" | "quality" | "codec">) => {
      const file = join(dir, "feed.ts")
      await writeVideo(file, { ...written, codec: "avc", quality: new Quality("medium"), frames: Math.round(seconds * written.frameRate), container: "mpegts" })
      return { bytes: new Uint8Array(readFileSync(file)), seconds }
    }
    /** The feed played live once and never again, so the slate follows, its DVB subtitles `dvbSubtitles`; each rung's pushed track joined into a file under `dir` once `segments` of each are pushed. */
    const pushedOf = async (dir: string, media: { readonly bytes: Uint8Array; readonly seconds: number }, renditions: ReadonlyArray<LiveVideoRendition>, segments: number, dvbSubtitles: DvbSubtitleSelection | typeof NO_DVB_SUBTITLES) => {
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      let opened = 0
      const ended = encodeLive({
        ...options([], push, stopping.signal),
        inputs: [{ name: "input0", open: async () => (opened++ === 0 ? feedOf(media, 4) : new Promise<Input>(() => undefined)), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles, audioTrack: PRIMARY_AUDIO }],
        renditions
      })
      await Promise.race([until(() => renditions.every((_, n) => trackOf(pushed, `v${n}`).length > segments), 60), ended])
      stopping.abort()
      await ended
      return renditions.map((_, n) => {
        const file = join(dir, `v${n}.mp4`)
        writeFileSync(file, Buffer.concat(trackOf(pushed, `v${n}`).map(({ bytes }) => bytes)))
        return file
      })
    }
    const colourOf = async (file: string) => {
      const { colorSpace, format } = await videoOf(file)
      return [format, colorSpace.transfer, colorSpace.primaries]
    }
    const framesIn = async (file: string) => {
      let frames = 0
      for await (const _ of picturesOf(file, { graph: "", format: "gray" })) frames++
      return frames
    }
    const firstPixelOf = async (file: string, x: number, y: number) => {
      for await (const { data, width } of picturesOf(file, { graph: "", format: "rgb24" })) return [...data.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)]
      throw new Error("no frame")
    }

    it("deinterlaces an interlaced feed on the rung that asks, every frame of it to the last, and leaves it combed on the one that does not", scratch(async (dir) => {
      const media = await feed(dir, 3, { videoLate: 0, keyFrameInterval: 2, width: 360, height: 240, frameRate: 15_000 / 1001, paint: woven(moving(7)), encoderControls: { options: { "x264-params": "tff=1" } } })
      const rung = (deinterlace: boolean): VideoRendition => ({ type: "video", codec: "avc", height: 240, quality: new Quality({ bitrate: 1_000_000 }), deinterlace })
      const [kept, deinterlaced] = await pushedOf(dir, media, [rung(false), rung(true)], 2, NO_DVB_SUBTITLES)
      assert.isAbove((await combedOf(kept!)).interlaced, 30, "the feed encoded as it is stays combed")
      assert.isBelow((await combedOf(deinterlaced!)).interlaced, 5, "deinterlaced")
      assert.strictEqual(await framesIn(deinterlaced!), await framesIn(kept!), "the frame bwdif holds at the stop is encoded")
    }))

    /** The second range falls after the feed has ended, on the slate: an overlay's times are the channel's, not an input's. */
    it("draws an overlay inside its time range on the channel's timeline only, over an input and over the slate", scratch(async (dir) => {
      const media = await feed(dir, 4, { width: 320, height: 180, frameRate: 25, paint: solid([0, 0, 0]), keyFrameInterval: 1, videoLate: 0 })
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const png = await pngOf(40, 20, [255, 255, 255])
      const ranges = [[first + 1, first + 2], [first + 5, first + 6]] as const
      const [file] = await pushedOf(dir, media, [{
        type: "video",
        codec: "avc",
        height: 180,
        quality: new Quality({ bitrate: 1_000_000 }),
        overlays: ranges.map(([start, end]) => ({ png, x: 20, y: 10, scale: 1, opacity: 1, start, end }))
      }], 4, NO_DVB_SUBTITLES)
      using pushed = new Input({ source: new FilePathSource(file!), formats: ALL_FORMATS })
      const shown: Array<{ readonly t: number; readonly bug: boolean }> = []
      for await (const sample of new VideoSampleSink((await pushed.getPrimaryVideoTrack())!).samples()) {
        const planes = new Uint8Array(sample.allocationSize())
        await sample.copyTo(planes)
        shown.push({ t: sample.timestamp, bug: planes[20 * sample.codedWidth + 40]! > 200 })
        sample.close()
      }
      assert.isAbove(shown.at(-1)!.t, first + 7, "the channel ran on the slate past the second range")
      const inside = (t: number) => ranges.some(([start, end]) => t > start + 0.05 && t < end - 0.05)
      const outside = (t: number) => ranges.every(([start, end]) => t < start - 0.05 || t > end + 0.05)
      for (const [start, end] of ranges) assert.isTrue(shown.some(({ t }) => t > start && t < end), `frames inside ${start}..${end}`)
      assert.deepStrictEqual(shown.filter(({ bug, t }) => inside(t) && !bug).map(({ t }) => t), [], "the bug shows inside its ranges")
      assert.deepStrictEqual(shown.filter(({ bug, t }) => outside(t) && bug).map(({ t }) => t), [], "and nowhere else")
    }))

    /** The second image falls after the feed has ended, on the slate, and goes once its duration is up. */
    it("draws a scheduled image from the segment its activation opens to the one its deactivation opens, and one with a duration for that long, over an input and over the slate", scratch(async (dir) => {
      const media = await feed(dir, 4, { width: 320, height: 180, frameRate: 25, paint: solid([0, 0, 0]), keyFrameInterval: 1, videoLate: 0 })
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const image = { png: await pngOf(40, 20, [255, 255, 255]), x: 20, y: 10, scale: 1, opacity: 1 }
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      let opened = 0
      const ended = encodeLive({
        ...options([async () => (opened++ === 0 ? feedOf(media, 4) : new Promise<Input>(() => undefined))], push, stopping.signal),
        renditions: [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 1_000_000 }) }],
        actionsOf: scheduled([
          { at: first + 0.5 * SEGMENT_SECONDS, action: { type: "activateImage", layer: 1, image, duration: null } },
          { at: first + 1.5 * SEGMENT_SECONDS, action: { type: "deactivateImage", layer: 1 } },
          { at: first + 2.5 * SEGMENT_SECONDS, action: { type: "activateImage", layer: 0, image, duration: 1 } }
        ])
      })
      await until(() => trackOf(pushed, "v0").length > 5, 60)
      stopping.abort()
      await ended
      const shown: Array<{ readonly t: number; readonly bug: boolean }> = []
      using pushedTrack = wholeTrackOf(pushed, "v0")
      for await (const sample of new VideoSampleSink((await pushedTrack.getPrimaryVideoTrack())!).samples()) {
        const planes = new Uint8Array(sample.allocationSize())
        await sample.copyTo(planes)
        shown.push({ t: sample.timestamp, bug: planes[20 * sample.codedWidth + 40]! > 200 })
        sample.close()
      }
      const ranges = [[first + SEGMENT_SECONDS, first + 2 * SEGMENT_SECONDS], [first + 3 * SEGMENT_SECONDS, first + 3 * SEGMENT_SECONDS + 1]] as const
      assert.isAbove(shown.at(-1)!.t, ranges[1][1] + 1, "the channel ran on the slate past the second")
      const near = (t: number) => ranges.some((range) => range.some((edge) => Math.abs(t - edge) < 0.01))
      const within = (t: number) => ranges.some(([start, end]) => t > start && t < end)
      for (const [start, end] of ranges) assert.isTrue(shown.some(({ t }) => t > start && t < end), `frames inside ${start}..${end}`)
      assert.deepStrictEqual(shown.filter(({ bug, t }) => !near(t) && within(t) !== bug).map(({ t }) => t), [], "the image shows inside each span and nowhere else")
      assert.isTrue(shown.find(({ t }) => Math.abs(t - ranges[0][0]) < 0.01)!.bug, "from the frame its activation's segment opens on")
      assert.isFalse(shown.find(({ t }) => Math.abs(t - ranges[0][1]) < 0.01)!.bug, "and off on the frame its deactivation's opens on")
    }))

    /** A 180x96 white region at 180, 288 of the default 720x576 display is 80x30 at 80, 90 of a 320x180 rung: points 4 pixels inside its edges, then 4 outside them. */
    const INSIDE = [[84, 94], [155, 94], [84, 115], [155, 115], [120, 105]] as const
    const OUTSIDE = [[75, 105], [164, 105], [120, 85], [120, 124]] as const
    /** Five seconds of black as MPEG-TS from 10 s, so a set left on its input's timeline is far off, and the same with a DVB subtitle set showing that region from 1.3 s in and a clearing set at 3.3 s. */
    const subtitledFeed = async (dir: string) => {
      const plain = await feed(dir, 5, { width: 320, height: 180, frameRate: 25, paint: solid([0, 0, 0]), keyFrameInterval: 1, videoLate: 10 })
      using sender = new Input({ source: new BufferSource(plain.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const [shown, cleared] = [first + 1.3, first + 3.3]
      const bytes = dvbSubtitled(plain.bytes, [
        {
          time: shown,
          data: dvbDataOf([
            pageOf(1, { timeOut: 10, state: 2, regions: [{ id: 0, x: 180, y: 288 }] }),
            regionOf(1, { id: 0, width: 180, height: 96, depth: 1, clut: 0, fill: null, objects: [{ id: 5, x: 0, y: 0 }] }),
            objectOf(1, 5, { top: solidFieldOf(180, 48, 1), bottom: [], nonModifying: false }),
            endOf(1)
          ])
        },
        { time: cleared, data: dvbDataOf([pageOf(1, { timeOut: 10, state: 0, regions: [] }), endOf(1)]) }
      ])
      return { plain, subtitled: { bytes, seconds: plain.seconds }, shown, cleared }
    }
    /** Each frame of a pushed rung: its time, and whether its luma is white at each of `points`. */
    const whiteAt = async (file: string, points: ReadonlyArray<readonly [number, number]>) => {
      using pushed = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
      const frames: Array<{ readonly t: number; readonly white: ReadonlyArray<boolean> }> = []
      for await (const sample of new VideoSampleSink((await pushed.getPrimaryVideoTrack())!).samples()) {
        const planes = new Uint8Array(sample.allocationSize())
        await sample.copyTo(planes)
        frames.push({ t: sample.timestamp, white: points.map(([x, y]) => planes[y * sample.codedWidth + x]! > 200) })
        sample.close()
      }
      return frames
    }
    const fontFile = async () => (await promisify(execFile)("fc-match", ["--format=%{file}", "sans"])).stdout
    const subtitledRung = async (): Promise<LiveVideoRendition> => ({ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 1_000_000 }), burnInDvbSubtitles: { fontFile: await fontFile(), fontSize: 48 } })

    it("burns an MPEG-TS input's DVB subtitles into the rung that asks, scaled from the 720x576 display to the rung's picture, from the set's PTS to the clearing set's, and nothing into the rung that does not", scratch(async (dir) => {
      const { cleared, shown, subtitled } = await subtitledFeed(dir)
      const [burned, plain] = await pushedOf(dir, subtitled, [await subtitledRung(), { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 1_000_000 }) }], 3, { language: "eng" })
      const frames = await whiteAt(burned!, [...INSIDE, ...OUTSIDE])
      const lit = frames.filter(({ white }) => white.slice(0, INSIDE.length).every(Boolean))
      assert.isAbove(frames.at(-1)!.t, cleared + 1, "the channel ran on past the clearing set")
      assert.isNotEmpty(lit, "the rectangle shows")
      assert.closeTo(lit[0]!.t, shown, 2 * FRAME_SECONDS, "from the set's PTS")
      assert.closeTo(lit.at(-1)!.t + FRAME_SECONDS, cleared, 2 * FRAME_SECONDS, "until the clearing set's")
      assert.strictEqual(frames.filter(({ t }) => t >= lit[0]!.t && t <= lit.at(-1)!.t).length, lit.length, "on every frame between")
      assert.deepStrictEqual(frames.filter(({ white }) => white.slice(INSIDE.length).some(Boolean)).map(({ t }) => t), [], "and nowhere outside its scaled place")
      assert.deepStrictEqual(frames.filter(({ t, white }) => (t < shown - 2 * FRAME_SECONDS || t > cleared + 2 * FRAME_SECONDS) && white.some(Boolean)).map(({ t }) => t), [], "nor outside its time")
      assert.deepStrictEqual((await whiteAt(plain!, INSIDE)).filter(({ white }) => white.some(Boolean)).map(({ t }) => t), [], "nothing on the rung that does not ask")
    }))

    it("passes the teletext stream and the selected DVB subtitle stream of the input on air through to an MPEG-TS output, PES for PES, listed with their descriptors and moved onto the channel's timeline as its video is", scratch(async (dir) => {
      const { cleared, plain, shown, subtitled: dvb } = await subtitledFeed(dir)
      const bytes = subtitled(dvb.bytes, [
        { time: shown, units: [headerOf(0, 0x88, SUBTITLE), rowOf(0, 22, "\x0b\x0bPassed through\x0a\x0a")] },
        { time: cleared, units: [headerOf(0, 0x88, SUBTITLE)] }
      ])
      const target = new BufferTarget()
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      let opened = 0
      const ended = encodeLive({
        ...options([], push, stopping.signal),
        inputs: [{ name: "input0", open: async () => (opened++ === 0 ? feedOf({ bytes, seconds: plain.seconds }, 4) : new Promise<Input>(() => undefined)), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: { language: "eng" }, audioTrack: PRIMARY_AUDIO }],
        renditions: [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 1_000_000 }) }],
        outputs: [{ name: "ts", tracks: ["v0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: TS_TELETEXT_PID, dvbSubtitlesPid: TS_DVB_SUBTITLES_PID, timedMetadataPid: NO_PASSTHROUGH, m2ts: M2TS_DEFAULTS, targetOf: () => target }]
      })
      await Promise.race([until(() => trackOf(pushed, "v0").length > 3, 60), ended])
      stopping.abort()
      await ended
      const carried = new Uint8Array(target.buffer!)
      const streams = readMpegTsPrivateStreams(carried)
      assert.deepStrictEqual(streams.find(({ pid }) => pid === TS_TELETEXT_PID)?.teletext?.map(({ language, page }) => [language, page]), [["eng", 888]], "the teletext_descriptor's page")
      assert.deepStrictEqual(streams.find(({ pid }) => pid === TS_DVB_SUBTITLES_PID)?.subtitles?.map(({ ancillaryPageId, compositionPageId, language }) => [language, compositionPageId, ancillaryPageId]), [["eng", 1, 1]], "the subtitling_descriptor's service")
      const firstOf = async (ts: Uint8Array) => {
        using input = new Input({ source: new BufferSource(ts), formats: ALL_FORMATS })
        return await (await input.getPrimaryVideoTrack())!.getFirstTimestamp()
      }
      const moved = (await firstOf(carried)) - (await firstOf(bytes))
      for (const [sentOn, carriedOn] of [[TELETEXT_PID, TS_TELETEXT_PID], [DVB_PID, TS_DVB_SUBTITLES_PID]] as const) {
        const sent = readPrivatePesPayloads(bytes, sentOn)
        const passed = readPrivatePesPayloads(carried, carriedOn)
        assert.lengthOf(sent, 2)
        assert.deepStrictEqual(passed.map(({ data }) => data), sent.map(({ data }) => data), `PID ${carriedOn}: every PES, verbatim`)
        passed.forEach(({ time }, n) => assert.closeTo(time! - sent[n]!.time!, moved, 0.002, `PID ${carriedOn}: PES ${n} moved as the video is`))
      }
    }))

    it("burns nothing for an input with no DVB subtitle stream, nor for one whose selection is NO_DVB_SUBTITLES or a service it does not carry", scratch(async (dir) => {
      const { plain, subtitled } = await subtitledFeed(dir)
      for (const [what, media, selection] of [["no DVB subtitle stream", plain, { language: "eng" }], ["NO_DVB_SUBTITLES", subtitled, NO_DVB_SUBTITLES], ["another service", subtitled, { compositionPage: 2 }]] as const) {
        const [file] = await pushedOf(dir, media, [await subtitledRung()], 3, selection)
        const frames = await whiteAt(file!, INSIDE)
        assert.isAbove(frames.length, 100, `${what}: the channel ran`)
        assert.deepStrictEqual(frames.filter(({ white }) => white.some(Boolean)).map(({ t }) => t), [], what)
      }
    }))

    /** The region of `subtitledFeed`, transparent, holding "HELLO" at 10, 20 of it in the default 4-bit CLUT's white: 48 display pixels high, 15 of the rung's. */
    it("draws an MPEG-TS input's DVB character-coded object as its text in its region, from the set's PTS to the clearing set's, and nothing outside the region", scratch(async (dir) => {
      const plain = await feed(dir, 5, { width: 320, height: 180, frameRate: 25, paint: solid([0, 0, 0]), keyFrameInterval: 1, videoLate: 10 })
      using sender = new Input({ source: new BufferSource(plain.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const [shown, cleared] = [first + 1.3, first + 3.3]
      const bytes = dvbSubtitled(plain.bytes, [
        {
          time: shown,
          data: dvbDataOf([
            pageOf(1, { timeOut: 10, state: 2, regions: [{ id: 0, x: 180, y: 288 }] }),
            regionOf(1, { id: 0, width: 180, height: 96, depth: 2, clut: 0, fill: 0, objects: [{ id: 5, x: 10, y: 20, codes: { foreground: 7, background: 0 } }] }),
            charactersOf(1, 5, "HELLO"),
            endOf(1)
          ])
        },
        { time: cleared, data: dvbDataOf([pageOf(1, { timeOut: 10, state: 0, regions: [] }), endOf(1)]) }
      ])
      const [file] = await pushedOf(dir, { bytes, seconds: plain.seconds }, [await subtitledRung()], 3, { language: "eng" })
      const region = Array.from({ length: 30 * 80 }, (_, at) => [80 + (at % 80), 90 + Math.floor(at / 80)] as const)
      const around = Array.from({ length: 320 * 180 }, (_, at) => [at % 320, Math.floor(at / 320)] as const).filter(([x, y]) => x < 78 || x > 161 || y < 88 || y > 121)
      const frames = (await whiteAt(file!, [...region, ...around])).map(({ t, white }) => ({ t, inside: white.slice(0, region.length).filter(Boolean).length, outside: white.slice(region.length).filter(Boolean).length }))
      const lit = frames.filter(({ inside }) => inside >= 20)
      assert.isAbove(frames.at(-1)!.t, cleared + 1, "the channel ran on past the clearing set")
      assert.isNotEmpty(lit, "the text shows in its region")
      assert.closeTo(lit[0]!.t, shown, 2 * FRAME_SECONDS, "from the set's PTS")
      assert.closeTo(lit.at(-1)!.t + FRAME_SECONDS, cleared, 2 * FRAME_SECONDS, "until the clearing set's")
      assert.strictEqual(frames.filter(({ t }) => t >= lit[0]!.t && t <= lit.at(-1)!.t).length, lit.length, "on every frame between")
      assert.isBelow(Math.max(...lit.map(({ inside }) => inside)), region.length / 2, "as glyphs, not a filled box")
      assert.deepStrictEqual(frames.filter(({ outside }) => outside > 0).map(({ t }) => t), [], "and nothing outside its region")
      assert.deepStrictEqual(frames.filter(({ inside, t }) => (t < shown - 2 * FRAME_SECONDS || t > cleared + 2 * FRAME_SECONDS) && inside > 0).map(({ t }) => t), [], "nor outside its time")
    }))

    /** A broadcast encoder writes cc_data on every frame, padding where it has nothing to send. */
    it("keeps the SEI captions of an input that carries both SEI CEA-608 and a teletext page, and adds no teletext 608", scratch(async (dir) => {
      const pairsOf = (words: ReadonlyArray<readonly [number, number]>) => words.map(([byte0, byte1]): ClosedCaptionBytePair => ({ type: 0, byte0, byte1 }))
      const captions = (frame: number) => {
        if (frame === 25) return pairsOf(popOnPairsOf(["FROM SEI"]))
        return pairsOf(frame === 100 ? ERASED_PAIRS : [[0x80, 0x80]])
      }
      const media = await feed(dir, 5, { width: 320, height: 180, frameRate: 25, paint: solid([0, 0, 0]), keyFrameInterval: 1, videoLate: 0, captions })
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const bytes = subtitled(media.bytes, [
        { time: first + 2.3, units: [headerOf(0, 0x88, SUBTITLE), rowOf(0, 22, "\x0b\x0bFROM TELETEXT\x0a\x0a")] },
        { time: first + 3.5, units: [headerOf(0, 0x88, SUBTITLE)] }
      ])
      const carried = await pushedCaptionsOf({ bytes, seconds: media.seconds }, 888)
      for (const [track, captioned] of carried.entries()) {
        assert.deepStrictEqual(captioned.map(textOf), ["FROM SEI"], `v${track}: the input's own captions, and no teletext page`)
        assert.closeTo(captioned[0]!.start, (first + 1) * 1000, 2 * FRAME_SECONDS * 1000, `v${track}: on the frame that carried them`)
      }
    }))

    /** A two-point LUT that swaps red and blue: a red picture comes out blue only if the LUT was applied. */
    it("applies a rung's 3D LUT", scratch(async (dir) => {
      const media = await feed(dir, 2, { videoLate: 0, keyFrameInterval: 2, width: 320, height: 180, frameRate: 25, paint: solid([255, 0, 0]) })
      const entries = [0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${b} ${g} ${r}`)))
      const lut = new TextEncoder().encode(["LUT_3D_SIZE 2", ...entries].join("\n"))
      const [file] = await pushedOf(dir, media, [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 1_000_000 }), lut }], 1, NO_DVB_SUBTITLES)
      const [r, g, b] = await firstPixelOf(file!, 160, 90)
      assert.isTrue(b! > 200 && r! < 60 && g! < 60, `blue where the feed is red: ${[r, g, b].join(",")}`)
    }))

    /** An MPEG-TS feed, as SRT and UDP carry one: the metadata is only in the HEVC stream's SEI. */
    it("keeps an HDR10 feed PQ on a rung with its mastering display and content light level, and tone maps it to 8-bit BT.709 on the rung that asks for SDR", scratch(async (dir) => {
      const transport = join(dir, "feed.ts")
      using hdr10 = new Input({ source: new FilePathSource(join(process.env.REPOSITORY_ROOT!, "assets", "hdr10-720p.mp4")), formats: ALL_FORMATS })
      await (await Conversion.init({ input: hdr10, output: new Output({ format: new MpegTsOutputFormat(), target: new FilePathTarget(transport) }), audio: { discard: true }, trim: { start: 0, end: 2 } })).execute()
      const media = { bytes: new Uint8Array(readFileSync(transport)), seconds: 2 }
      const rung = { type: "video", codec: "hevc", height: 144, quality: new Quality({ bitrate: 300_000 }) } as const
      const [hdr, sdr] = await pushedOf(dir, media, [rung, { ...rung, dynamicRange: "sdr" }], 1, NO_DVB_SUBTITLES)
      assert.deepStrictEqual(await colourOf(hdr!), ["I420P10", "pq", "bt2020"])
      assert.deepStrictEqual(await colourOf(sdr!), ["I420", "bt709", "bt709"])
      const metadata = (await videoOf(hdr!)).hdrStaticMetadata
      assert.strictEqual(metadata?.masteringDisplay?.maxDisplayMasteringLuminance, 10_000_000, "the feed's mastering display, in 0.0001 cd/m²")
      assert.strictEqual(metadata?.contentLight?.maxContentLightLevel, 1000, "and its content light level")
    }))

    /** dovi_tool's profile 8.1 RPUs over a second of 160x90 HEVC PQ, fragmented as a contribution encoder sends it, then the slate. */
    it("keeps a Dolby Vision 8.1 feed's RPU on each frame it encodes from it on an HEVC rung, with the record at the rung's level, and none on the slate or a rung tone mapped to SDR", scratch(async (dir) => {
      const fragmented = join(dir, "feed.mp4")
      using dolbyVision = new Input({ source: new FilePathSource(join(import.meta.dirname, "fixtures", "dolby-vision-8.1.mp4")), formats: ALL_FORMATS })
      await (await Conversion.init({ input: dolbyVision, output: new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target: new FilePathTarget(fragmented) }) })).execute()
      const source = await rpusOf(fragmented)
      const rung = { type: "video", codec: "hevc", height: 90, quality: new Quality({ bitrate: 300_000 }) } as const
      const [kept, smaller, sdr] = await pushedOf(dir, { bytes: new Uint8Array(readFileSync(fragmented)), seconds: 1 }, [rung, { ...rung, height: 72 }, { ...rung, dynamicRange: "sdr" }], 1, NO_DVB_SUBTITLES)
      const fedOf = async (file: string) => {
        const fed: Array<boolean> = []
        for await (const { data } of picturesOf(file, { graph: "", format: "gray10le" })) {
          const luma = new Uint16Array(data.buffer)
          fed.push(luma.reduce((sum, value) => sum + value, 0) / luma.length > 100)
        }
        return fed
      }
      for (const file of [kept!, smaller!]) {
        const encoded = await rpusOf(file)
        const fed = await fedOf(file)
        const fromFeed = fed.indexOf(false)
        assert.deepStrictEqual(encoded.dolbyVision, { ...source.dolbyVision!, level: 1 }, "the feed's record at the rung's level")
        assert.strictEqual(fromFeed, source.rpus.length, "every one of the feed's frames, then the slate's")
        assert.deepStrictEqual(fed.slice(fromFeed), fed.slice(fromFeed).map(() => false), "the slate to the end")
        assert.deepStrictEqual(encoded.rpus.slice(0, fromFeed), source.rpus.slice(0, fromFeed), "the feed's RPU on each frame encoded from it, in display order")
        assert.deepStrictEqual(encoded.rpus.slice(fromFeed), encoded.rpus.slice(fromFeed).map(() => []), "none on the slate")
      }
      const toneMapped = await rpusOf(sdr!)
      assert.isUndefined(toneMapped.dolbyVision)
      assert.deepStrictEqual(toneMapped.rpus, toneMapped.rpus.map(() => []))
    }))

    /** A white bug over a black primary and backup of different sizes, and the grey slate between them, drawn for the whole run. */
    it("fails over between inputs of different sizes on a deinterlacing rung with an overlay, every frame following the one before and every one overlaid", scratch(async (dir) => {
      const [small, large] = await Promise.all([[320, 180], [480, 270]].map(async ([width, height], n) => {
        await mkdir(join(dir, `${n}`))
        return feed(join(dir, `${n}`), 20, { width: width!, height: height!, frameRate: 25, paint: solid([0, 0, 0]), keyFrameInterval: 1, encoderControls: { maxBFrames: 0 }, videoLate: 0 })
      }))
      const [primary, backup] = [switchable(small!, 1), switchable(large!, 1)]
      const png = await pngOf(40, 20, [255, 255, 255])
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([primary.open, backup.open], push, stopping.signal),
        slate: greySlate(),
        renditions: [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 1_000_000 }), deinterlace: true, overlays: [{ png, x: 20, y: 10, scale: 1, opacity: 1, start: 0, end: 1e9 }] }]
      })
      const segments = () => trackOf(pushed, "v0").length - 1
      await until(() => segments() >= 2, 60)
      primary.kill()
      const lost = segments()
      await until(() => segments() >= lost + 3, 60)
      stopping.abort()
      await ended
      const file = join(dir, "v0.mp4")
      writeFileSync(file, Buffer.concat(trackOf(pushed, "v0").map(({ bytes }) => bytes)))
      using channel = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
      const shown: Array<{ readonly t: number; readonly bug: boolean; readonly ground: number }> = []
      for await (const sample of new VideoSampleSink((await channel.getPrimaryVideoTrack())!).samples()) {
        const planes = new Uint8Array(sample.allocationSize())
        await sample.copyTo(planes)
        shown.push({ t: sample.timestamp, bug: planes[20 * sample.codedWidth + 40]! > 200, ground: planes[150 * sample.codedWidth + 160]! })
        sample.close()
      }
      const grounds = shown.map(({ ground }) => (ground > 60 ? "slate" : "input"))
      assert.deepStrictEqual(grounds.filter((ground, at) => at === 0 || ground !== grounds[at - 1]), ["input", "slate", "input"], "the primary, the slate, then the backup")
      assert.deepStrictEqual(shown.slice(1).map(({ t }, at) => Number((t - shown[at]!.t).toFixed(3))), shown.slice(1).map(() => FRAME_SECONDS), "every frame follows the one before")
      assert.deepStrictEqual(shown.filter(({ bug }) => !bug).map(({ t }) => t), [], "the overlay on every frame")
    }))
  })

  describe("MPEG-TS outputs", { timeout: 120_000 }, () => {
    it("sends a rung and its audio over SRT as a decodable transport stream of the very frames it pushes, opening on a key frame", async () => {
      const media = await remuxed()
      const port = await freeUdpPort()
      const receiver = srtReceiver(port)
      const { push, pushed } = receiving()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const ended = encodeLive({ ...options([async () => feedOf(media, 4)], push, stopping.signal), outputs: [srtOutput("srt", port)], onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`) })
      await until(() => trackOf(pushed, "v0").length > 6 && receiver.received() > 100, 60)
      stopping.abort()
      await ended
      const { packets, pictures, sounded, sounds } = await tsFramesOf(await receiver.ended())
      assert.deepStrictEqual(errors, [])
      assert.strictEqual(packets[0]!.type, "key", "opens on a key frame")
      assert.strictEqual(pictures, packets.length, "every video frame decodes")
      assert.strictEqual(sounded, sounds.length, "every audio frame decodes")
      assert.isAbove(sounds.length, 100)
      runOf(packets.map(({ timestamp }) => timestamp), await pushedTimesOf(pushed, "v0"), "v0")
      const a0 = await pushedTimesOf(pushed, "a0")
      runOf(sounds, a0, "a0")
    })

    it("reconnects an output whose receiver was killed and restarted on a key frame, while the push and another output run on unbroken", async () => {
      const media = await remuxed()
      const [restartedPort, steadyPort] = [await freeUdpPort(), await freeUdpPort()]
      const first = srtReceiver(restartedPort)
      const steady = srtReceiver(steadyPort)
      const { push, pushed } = receiving()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 2)], push, stopping.signal),
        outputs: [srtOutput("restarted", restartedPort), srtOutput("steady", steadyPort)],
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => first.received() > 50, 60)
      const before = await first.killed()
      await until(() => errors.length > 0, 30)
      const second = srtReceiver(restartedPort)
      await until(() => second.received() > 50, 30)
      const running = trackOf(pushed, "v0").length
      stopping.abort()
      await ended
      assert.isTrue(errors.every((error) => error.startsWith("restarted: ")), errors.join("\n"))
      const opened = await continuous(pushed)
      assert.isBelow(Math.max(...gapsOf(pushed, running)), SEGMENT_SECONDS, "the push never stalled")
      const v0 = await pushedTimesOf(pushed, "v0")
      const steadyFrames = await tsFramesOf(await steady.ended())
      runOf(steadyFrames.packets.map(({ timestamp }) => timestamp), v0, "the steady output")
      assert.isAbove(steadyFrames.packets.length, first.received() + second.received(), "the steady output carried on throughout")
      const [killed, restarted] = await Promise.all([tsFramesOf(before), tsFramesOf(await second.ended())])
      assert.strictEqual(restarted.packets[0]!.type, "key", "the reconnected output opens on a key frame")
      const opening = (restarted.packets[0]!.timestamp - opened[0]!.timestamp) / SEGMENT_SECONDS
      assert.closeTo(opening, Math.round(opening), 0.001, "on a segment's first frame")
      assert.isAbove(restarted.packets[0]!.timestamp, Math.max(...killed.packets.map(({ timestamp }) => timestamp)), "after what the killed receiver had")
      assert.strictEqual(restarted.pictures, restarted.packets.length, "every frame after the reconnect decodes")
      runOf(restarted.packets.map(({ timestamp }) => timestamp), v0, "the reconnected output")
    })

    it("never holds up the encoder with an output that never connects, asking for a target again after each failure", async () => {
      const media = await remuxed()
      const port = await freeUdpPort()
      const { push, pushed } = receiving()
      const errors: Array<string> = []
      const asked: Array<number> = []
      const nowhere = srtOutput("nowhere", port)
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 2)], push, stopping.signal),
        outputs: [{ ...nowhere, targetOf: () => {
          asked.push(performance.now())
          return nowhere.targetOf()
        } }],
        outputReconnectSeconds: 0.5,
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => errors.length > 1, 60)
      const stopped = performance.now()
      const running = trackOf(pushed, "v0").length
      stopping.abort()
      await ended
      assert.isBelow(performance.now() - stopped, 5000, "stops promptly")
      await continuous(pushed)
      assert.isBelow(Math.max(...gapsOf(pushed, running)), SEGMENT_SECONDS, "the push never stalled")
      assert.isAtLeast(asked.length, 2, "asked for a target again")
      assert.isAtLeast(errors.length, asked.length - 1, errors.join("\n"))
      assert.isTrue(errors.every((error) => error.startsWith("nowhere: ")), errors.join("\n"))
    })

    it("drops an output whose target stops taking packets once it holds more than its backlog, the push running on, and stops within its drain bound with the reconnected one stuck too", async () => {
      const media = await remuxed()
      const { push, pushed } = receiving()
      const errors: Array<Error> = []
      let asked = 0
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 2)], push, stopping.signal),
        outputs: [{ name: "stuck", tracks: ["v0", "a0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH, m2ts: M2TS_DEFAULTS, targetOf: () => {
          asked++
          return new StreamTarget(new WritableStream({ write: () => new Promise<void>(() => undefined) }))
        } }],
        outputBacklogBytes: 64 * 1024,
        outputReconnectSeconds: 0.2,
        outputDrainSeconds: 1,
        onOutputError: (_, error) => void errors.push(error)
      })
      await until(() => asked > 1, 60)
      const stopped = performance.now()
      const running = trackOf(pushed, "v0").length
      stopping.abort()
      await ended
      assert.isBelow(performance.now() - stopped, 4000, "stops within its drain bound")
      await continuous(pushed)
      assert.isBelow(Math.max(...gapsOf(pushed, running)), SEGMENT_SECONDS, "the push never stalled")
      const [behind] = errors
      assert.instanceOf(behind, OutputBehind)
      assert.deepStrictEqual([behind.output, behind.backlogBytes], ["stuck", 64 * 1024])
      const undrained = errors.at(-1)
      assert.instanceOf(undrained, OutputUndrained, errors.map(({ message }) => message).join("\n"))
      assert.deepStrictEqual([undrained.output, undrained.drainSeconds], ["stuck", 1])
    })

    it("carries every SCTE-35 section the push writes as an emsg verbatim on the output's SCTE-35 PID, once, at the splice time inside its media", async () => {
      const media = await remuxed()
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const splice = (await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()) + 2.5 * SEGMENT_SECONDS + 0.2
      const section = encodeCue({ command: "splice_insert", id: 77, out: true, pts: ticks(splice), duration: ticks(30) })
      const { push, pushed } = receiving()
      const target = new BufferTarget()
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf({ bytes: cued(media.bytes, [section, section]), seconds: media.seconds }, 4)], push, stopping.signal),
        outputs: [{ name: "ts", tracks: ["v0", "a0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH, m2ts: M2TS_DEFAULTS, targetOf: () => target }]
      })
      await until(() => trackOf(pushed, "v0").length > 5, 60)
      stopping.abort()
      await ended
      const bytes = new Uint8Array(target.buffer!)
      const [emsg] = trackOf(pushed, "v0").flatMap((pushedSegment) => eventsIn(pushedSegment.bytes))
      const sections = readScte35Sections(bytes)
      assert.lengthOf(sections, 1, "one section for the cue sent twice")
      assert.deepStrictEqual(sections[0]!.section, emsg!.message, "the push's section, verbatim")
      assert.closeTo(sections[0]!.time!, emsg!.presentation, 0.001, "at the push's splice time")
      const { packets } = await tsFramesOf(bytes)
      const before = packets.filter(({ timestamp }) => timestamp < emsg!.presentation)
      assert.isAbove(before.length, 0, "media before the splice")
      assert.isTrue(packets.some(({ timestamp }) => timestamp >= emsg!.presentation), "media after the splice")
      const pats = Array.from({ length: bytes.length / 188 }, (_, packet) => packet * 188).filter((at) => bytes[at + 1] === 0x40 && bytes[at + 2] === 0)
      const seconds = packets.at(-1)!.timestamp - packets[0]!.timestamp
      assert.isAtLeast(pats.length, Math.floor(seconds / 0.2), `PAT repeated through ${seconds} s, for a receiver that joins mid-stream`)
    })

    it("publishes a rung and its audio over RTMP as fragmented MP4 the fork sends as FLV, the very frames it pushes from a key frame", async () => {
      const media = await remuxed()
      const port = await freeTcpPort()
      const url = `rtmp://127.0.0.1:${port}/live/channel`
      using received = new Input({ source: new RtmpSource(url, { mode: "listener" }), formats: ALL_FORMATS })
      const pictures: Array<{ readonly type: string; readonly timestamp: number }> = []
      const reading = (async () => {
        for await (const { timestamp, type } of new EncodedPacketSink((await received.getPrimaryVideoTrack())!).packets()) pictures.push({ timestamp, type })
      })().catch((error: Error) => error)
      const { push, pushed } = receiving()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        outputs: [{ name: "rtmp", container: "fmp4", tracks: ["v0", "a0"], adMarkers: RTMP_AD_MARKERS, targetOf: () => new RtmpTarget(url) }],
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => pictures.length > 100, 60)
      stopping.abort()
      await ended
      await reading
      assert.deepStrictEqual(errors, [])
      assert.strictEqual(pictures[0]!.type, "key", "opens on a key frame")
      runOf(pictures.map(({ timestamp }) => timestamp), await pushedTimesOf(pushed, "v0"), "v0")
    })

    it("sends each splice the channel schedules on an RTMP output as an AMF0 onCuePoint at its splice time, Elemental's scte35 event with the section in base64", async () => {
      const media = await remuxed()
      const first = await (async () => {
        using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
        return await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      })()
      const port = await freeTcpPort()
      using received = new Input({ source: new RtmpSource(`rtmp://127.0.0.1:${port}/live/channel`, { mode: "listener" }), formats: ALL_FORMATS })
      let pictures = 0
      const reading = (async () => {
        for await (const _ of new EncodedPacketSink((await received.getPrimaryVideoTrack())!).packets()) pictures++
      })().catch((error: Error) => error)
      const published: Array<Buffer> = []
      const relay = createServer((publisher) => {
        const server = connect(port, "127.0.0.1")
        publisher.on("data", (chunk: Buffer) => void published.push(chunk))
        publisher.on("error", () => server.destroy())
        server.on("error", () => publisher.destroy())
        publisher.pipe(server).pipe(publisher)
      })
      await new Promise<void>((listening) => relay.listen(0, "127.0.0.1", listening))
      // SAFETY: a TCP server listening on a host and port has an AddressInfo, never a pipe name or null
      const url = `rtmp://127.0.0.1:${(relay.address() as AddressInfo).port}/live/channel`
      const { push, pushed } = receiving()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        outputs: [{ name: "rtmp", container: "fmp4", tracks: ["v0", "a0"], adMarkers: ON_CUE_POINT_SCTE35, targetOf: () => new RtmpTarget(url) }],
        actionsOf: scheduled([{ at: first + 1.5 * SEGMENT_SECONDS, action: { type: "splice", command: "splice_insert", id: 7, out: true, duration: 4 } }]),
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => trackOf(pushed, "v0").length > 4 && pictures > 100, 60)
      stopping.abort()
      await ended
      await reading
      relay.close()
      assert.deepStrictEqual(errors, [])
      const [emsg] = trackOf(pushed, "v0").flatMap((segment) => eventsIn(segment.bytes))
      const bytes = Buffer.concat(published)
      const named = Buffer.from([0x02, 0x00, 0x0a, ...Buffer.from("onCuePoint")])
      const at = bytes.indexOf(named)
      assert.isAtLeast(at, 0, "an onCuePoint script data message on the wire")
      assert.strictEqual(bytes.indexOf(named, at + 1), -1, "one for the one splice")
      const message = rtmpMessageAt(bytes, at - 12)
      assert.strictEqual(message.type, 0x12, "an AMF0 data message")
      assert.strictEqual(message.timestamp, Math.round(emsg!.presentation * 1000), "stamped at the splice time")
      const { value: cuePoint } = amf0At(message.payload, named.length)
      if (!isRecord(cuePoint)) throw new Error("the onCuePoint's argument is an AMF0 object")
      assert.deepStrictEqual({ ...cuePoint, time: null }, { name: "scte35", type: "event", time: null, parameters: { cue: Buffer.from(emsg!.message).toString("base64"), id: "7", duration: "4" } })
      assert.isNumber(cuePoint.time)
      assert.closeTo(Number(cuePoint.time), emsg!.presentation, 0.001, "at the splice time, in seconds")
    })

    it("refuses an output naming a track the channel does not push", async () => {
      const refusal = async (tracks: ReadonlyArray<string>) => {
        const stopping = new AbortController()
        const ended = encodeLive({ ...options([() => new Promise<Input>(() => undefined)], receiving().push, stopping.signal), outputs: [{ name: "ts", tracks, container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH, m2ts: M2TS_DEFAULTS, targetOf: () => new BufferTarget() }] })
        stopping.abort()
        return await ended.then(() => "", (error: Error) => error.message)
      }
      assert.match(await refusal(["v1"]), /names v1/)
      assert.strictEqual(await refusal(["v0", "a0"]), "")
    })
  })

  describe("HLS outputs", { timeout: 120_000 }, () => {
    const HLS_LADDER: ReadonlyArray<Rendition> = [
      { type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
      { type: "video", codec: "avc", height: 216, quality: new Quality({ bitrate: 300_000 }) },
      { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }
    ]
    const hlsOutput = (segmentFormat: "cmaf" | "mpegts", playlistSegments: number, keepSegments: number, files: Pick<HlsOutput, "remove" | "targetOf">): HlsOutput =>
      ({ name: `hls-${segmentFormat}`, container: "hls", tracks: ["v0", "v1", "a0"], segmentFormat, playlistSegments, keepSegments, adMarkers: HLS_AD_MARKERS, scte35Pid: TS_SCTE35_PID, timedMetadataPid: NO_PASSTHROUGH, programDateTime: NO_PROGRAM_DATE_TIME, imageStream: NO_IMAGE_STREAM, ...files })

    /** A WebDAV origin answering `status`, keeping each request's method, path under `/live/ch1/` and body. */
    const origin = (status: number) => {
      const requests: Array<{ readonly method: string; readonly path: string; readonly bytes: Uint8Array }> = []
      const push = async (request: Request) => {
        requests.push({ method: request.method, path: new URL(request.url).pathname.replace("/live/ch1/", ""), bytes: new Uint8Array(await request.arrayBuffer()) })
        return new Response(null, { status })
      }
      return { requests, push }
    }

    /** Each path's last write, as files in a scratch folder, the master read back by mediabunny's own HLS reader: each track's packet times, from zero where the presentation opens, how many of its frames decode, and a video track's height. */
    const hlsTracksOf = async (files: ReadonlyMap<string, Uint8Array>) => {
      const dir = mkdtempSync(join(tmpdir(), "beeframe-live-hls-"))
      try {
        for (const [path, bytes] of files) writeFileSync(join(dir, path), bytes)
        using input = new Input({ source: new FilePathSource(join(dir, "master.m3u8")), formats: ALL_FORMATS })
        return await Promise.all((await input.getTracks()).map(async (track) => {
          const times: Array<number> = []
          for await (const { timestamp } of new EncodedPacketSink(track).packets()) times.push(timestamp)
          let decoded = 0
          for await (const sample of track.isVideoTrack() ? new VideoSampleSink(track).samples() : new AudioSampleSink((await input.getPrimaryAudioTrack())!).samples()) {
            decoded++
            sample.close()
          }
          return { times, decoded, height: track.isVideoTrack() ? await track.getDisplayHeight() : 0 }
        }))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const mediaPlaylistsOf = (files: ReadonlyMap<string, Uint8Array>) =>
      [...files].filter(([path]) => path.endsWith(".m3u8") && path !== "master.m3u8").map(([, bytes]) => new TextDecoder().decode(bytes))

    it("writes the ladder as live HLS over HTTP PUT and to a Target per path: a master listing each rung and the audio, each playlist read back and every frame of its segments decoding, the very frames the push carries", async () => {
      const media = await remuxed()
      const { push, pushed } = receiving()
      const webdav = origin(201)
      const written = new Map<string, BufferTarget>()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        renditions: HLS_LADDER,
        outputs: [
          hlsOutput("cmaf", 3, 4, putTo(webdav.push, "http://origin.example/live/ch1")),
          hlsOutput("mpegts", HLS_PLAYLIST_SEGMENTS, HLS_KEEP_SEGMENTS, {
            targetOf: (path) => {
              const target = new BufferTarget()
              written.set(path, target)
              return target
            },
            remove: async (path) => void written.delete(path)
          })
        ],
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => trackOf(pushed, "v0").length > 6, 60)
      stopping.abort()
      await ended
      assert.deepStrictEqual(errors, [])
      const cmaf = new Map(webdav.requests.filter(({ method }) => method === "PUT").map(({ bytes, path }) => [path, bytes]))
      const deleted = webdav.requests.filter(({ method }) => method === "DELETE").map(({ path }) => path)
      const ts = new Map([...written].map(([path, target]) => [path, new Uint8Array(target.buffer!)]))
      const [v0, a0] = [await pushedTimesOf(pushed, "v0"), await pushedTimesOf(pushed, "a0")]
      for (const [format, files] of [["cmaf", cmaf], ["mpegts", ts]] as const) {
        const master = new TextDecoder().decode(files.get("master.m3u8"))
        assert.deepStrictEqual([...master.matchAll(/RESOLUTION=(\d+x\d+)/g)].map(([, size]) => size), ["256x144", "384x216"], `${format}: a variant per rung`)
        assert.lengthOf([...master.matchAll(/#EXT-X-MEDIA:TYPE=AUDIO/g)], 1, `${format}: the audio its group`)
        for (const playlist of mediaPlaylistsOf(files)) assert.match(playlist, /#EXT-X-TARGETDURATION:2\n/, `${format}: cut on the channel's segments`)
        const tracks = await hlsTracksOf(files)
        assert.deepStrictEqual(tracks.map(({ height }) => height).toSorted((a, b) => a - b), [0, 144, 216], `${format}: both rungs and the audio`)
        for (const { decoded, times } of tracks) {
          assert.isAbove(times.length, 0)
          assert.strictEqual(decoded, times.length, `${format}: every frame decodes`)
        }
        if (format === "cmaf") continue
        const [audio, low] = [tracks.find(({ height }) => height === 0)!, tracks.find(({ height }) => height === 144)!]
        const shift = v0[0]! - Math.min(...low.times)
        runOf(low.times.map((time) => time + shift), v0, "v0 as HLS")
        runOf(audio.times.map((time) => time + shift), a0, "a0 as HLS")
      }
      for (const playlist of mediaPlaylistsOf(cmaf)) {
        assert.lengthOf(playlist.match(/#EXTINF/g)!, 3, "a playlist lists its last playlistSegments")
        assert.isAbove(Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)![1]), 0, "its media sequence moving on")
      }
      const listed = mediaPlaylistsOf(cmaf).flatMap((playlist) => playlist.split("\n").filter((line) => line.endsWith(".m4s") && !line.startsWith("#")))
      const unlisted = [...cmaf.keys()].filter((path) => path.startsWith("segment-") && !listed.includes(path))
      const kept = new Set([...Map.groupBy(unlisted, (path) => path.split("-")[1]).values()].map((each) => each.at(-1)!))
      assert.isAbove(deleted.length, 0)
      assert.sameMembers(deleted, unlisted.filter((path) => !kept.has(path)), "each playlist's segments DELETEd once keepSegments newer ones are written, once each, and none it lists")
    })

    /** A JPEG's width and height, from its first start-of-frame marker. */
    const jpegSizeOf = (bytes: Uint8Array) => {
      const at = bytes.findIndex((byte, i) => byte === 0xff && bytes[i + 1]! >= 0xc0 && bytes[i + 1]! <= 0xc2)
      return { width: (bytes[at + 7]! << 8) | bytes[at + 8]!, height: (bytes[at + 5]! << 8) | bytes[at + 6]! }
    }

    it("writes a trick-play image stream beside the ladder: the master's EXT-X-IMAGE-STREAM-INF, an image playlist of EXT-X-TILES sheets each columns * rows * tileSeconds long, each a JPEG of the whole grid", async () => {
      const media = await remuxed()
      const { push, pushed } = receiving()
      const written = new Map<string, BufferTarget>()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const imageStream = { columns: 3, rows: 2, tileSeconds: 0.5, width: 64, quality: 50 }
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        renditions: HLS_LADDER,
        outputs: [{
          ...hlsOutput("cmaf", HLS_PLAYLIST_SEGMENTS, HLS_KEEP_SEGMENTS, {
            targetOf: (path) => {
              const target = new BufferTarget()
              written.set(path, target)
              return target
            },
            remove: async (path) => void written.delete(path)
          }),
          imageStream
        }],
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => trackOf(pushed, "v0").length > 6, 60)
      stopping.abort()
      await ended
      assert.deepStrictEqual(errors, [])
      const text = (path: string) => new TextDecoder().decode(new Uint8Array(written.get(path)!.buffer!))
      const [, uri] = /#EXT-X-IMAGE-STREAM-INF:.*URI="([^"]+)"/.exec(text("master.m3u8"))!
      const playlist = text(uri!)
      assert.match(playlist, /#EXT-X-IMAGES-ONLY/)
      assert.match(playlist, /#EXT-X-TILES:RESOLUTION=64x36,LAYOUT=3x2,DURATION=0\.5/)
      const sheets = playlist.split("\n").filter((line) => line !== "" && !line.startsWith("#"))
      assert.isAbove(sheets.length, 1)
      assert.deepStrictEqual([...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map(([, seconds]) => Number(seconds)), sheets.map(() => 3))
      for (const sheet of sheets) assert.deepStrictEqual(jpegSizeOf(new Uint8Array(written.get(sheet)!.buffer!)), { width: 3 * 64, height: 2 * 36 })
    })

    /**
     * One channel into an output per marker mode, `daterange` in CMAF and dated by a clock fixed at `DATED`, the others
     * in MPEG-TS: a splice_insert out of `BREAK_SECONDS` scheduled into the segment `first + 2` segments opens, a
     * Program Start time_signal into the next, and the splice_insert in where the break ends; an ID3 tag scheduled into
     * the segment `first + 5` opens and one the input carries at `INPUT_TAG_SECONDS` in. Each output's media playlist of
     * its first variant, and each listed segment's bytes, tags, PDT and first video time.
     */
    const DATED = Date.UTC(2026, 0, 1)
    const BREAK_SECONDS = 2 * SEGMENT_SECONDS
    const INPUT_TAG_SECONDS = 12.3
    const [SCHEDULED_TAG, INPUT_TAG] = [id3Of("scheduled"), id3Of("carried")]
    let markedRun: ReturnType<typeof runMarked> | undefined
    const runMarked = async () => {
      const plain = await remuxed()
      const first = await (async () => {
        using sender = new Input({ source: new BufferSource(plain.bytes), formats: ALL_FORMATS })
        return await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      })()
      const media = { bytes: await offsetTs(plain.bytes, 0, [{ time: first + INPUT_TAG_SECONDS, data: INPUT_TAG }]), seconds: plain.seconds }
      const { push, pushed } = receiving()
      const written = new Map<HlsAdMarkers, Map<string, BufferTarget>>()
      const markerOutput = (adMarkers: HlsAdMarkers): HlsOutput => {
        const files = new Map<string, BufferTarget>()
        written.set(adMarkers, files)
        return {
          name: adMarkers,
          container: "hls",
          tracks: ["v0", "a0"],
          segmentFormat: adMarkers === "daterange" ? "cmaf" : "mpegts",
          playlistSegments: HLS_KEEP_SEGMENTS,
          keepSegments: HLS_KEEP_SEGMENTS,
          adMarkers,
          scte35Pid: TS_SCTE35_PID,
          timedMetadataPid: TS_TIMED_METADATA_PID,
          programDateTime: adMarkers === "daterange" ? testClock(DATED) : NO_PROGRAM_DATE_TIME,
          imageStream: NO_IMAGE_STREAM,
          targetOf: (path) => {
            const target = new BufferTarget()
            files.set(path, target)
            return target
          },
          remove: async (path) => void files.delete(path)
        }
      }
      const errors: Array<string> = []
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        outputs: (["daterange", "elemental-scte35", "elemental", "none"] as const).map(markerOutput),
        actionsOf: scheduled([
          { at: first + 1.5 * SEGMENT_SECONDS, action: { type: "splice", command: "splice_insert", id: 7, out: true, duration: BREAK_SECONDS } },
          { at: first + 2.5 * SEGMENT_SECONDS, action: { type: "splice", command: "time_signal", id: 8, out: true, duration: null, segmentation: { typeId: 0x10, upid: textUpidOf(UPID_TYPES.adId, "ABCD0001000H") } } },
          { at: first + 3.5 * SEGMENT_SECONDS, action: { type: "splice", command: "splice_insert", id: 7, out: false, duration: null } },
          { at: first + 4.5 * SEGMENT_SECONDS, action: { type: "id3", id3: SCHEDULED_TAG } }
        ]),
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => trackOf(pushed, "v0").length > 7, 60)
      stopping.abort()
      await ended
      assert.deepStrictEqual(errors, [])
      const outputs = await Promise.all([...written].map(async ([mode, targets]) => {
        const files = new Map([...targets].map(([path, target]) => [path, new Uint8Array(target.buffer!)]))
        const text = (path: string) => new TextDecoder().decode(files.get(path))
        const playlist = text(text("master.m3u8").split("\n").find((line) => line.endsWith(".m3u8") && !line.startsWith("#"))!)
        const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(playlist)?.[1]
        const lines = playlist.split("\n")
        const segments = await Promise.all(lines.flatMap((line, at) => (line.length === 0 || line.startsWith("#") ? [] : [{ line, at }])).map(async ({ at, line }) => {
          const opening = lines.slice(0, at).findLastIndex((tag) => tag.length > 0 && !tag.startsWith("#")) + 1
          const tags = lines.slice(opening, at)
          const pdt = tags.find((tag) => tag.startsWith("#EXT-X-PROGRAM-DATE-TIME:"))
          using input = new Input({ source: new BufferSource(init === undefined ? files.get(line)! : new Uint8Array([...files.get(init)!, ...files.get(line)!])), formats: ALL_FORMATS })
          const video = (await new EncodedPacketSink((await input.getPrimaryVideoTrack())!).getFirstPacket())!.timestamp
          return { name: line, bytes: files.get(line)!, tags, pdt: pdt === undefined ? undefined : Date.parse(pdt.slice(pdt.indexOf(":") + 1)), video }
        }))
        return [mode, { playlist, segments }] as const
      }))
      return { first, outputs: new Map(outputs) }
    }
    const marked = () => (markedRun ??= runMarked())

    it("marks each splice the channel schedules in every ad marker mode on the segment it opens, cueBreaksOf reading the same break from each, and none in mode none", async () => {
      const { first, outputs } = await marked()
      const opens = (mode: HlsAdMarkers, at: number) => {
        const { segments } = outputs.get(mode)!
        const segment = segments.find(({ video }) => Math.abs(video - at) < 0.03)
        if (segment === undefined) return assert.fail(`${mode}: no segment opens at ${at}: ${segments.map(({ video }) => video).join(", ")}`)
        return segment.tags
      }
      const [out, start, back] = [first + 2 * SEGMENT_SECONDS, first + 3 * SEGMENT_SECONDS, first + 4 * SEGMENT_SECONDS]
      const dated = opens("daterange", out).filter((tag) => tag.startsWith("#EXT-X-DATERANGE"))
      assert.lengthOf(dated, 1, outputs.get("daterange")!.playlist)
      const pdt = outputs.get("daterange")!.segments.find(({ tags }) => tags.includes(dated[0]!))!.pdt!
      assert.include(dated[0]!, `START-DATE="${new Date(pdt).toISOString()}"`, "dated as the segment it opens")
      assert.match(dated[0]!, /PLANNED-DURATION=4,SCTE35-OUT=0x/)
      assert.match(opens("daterange", back).find((tag) => tag.startsWith("#EXT-X-DATERANGE"))!, /SCTE35-IN=0x/)
      for (const mode of ["elemental-scte35", "elemental"] as const) {
        assert.include(opens(mode, out), `#EXT-X-CUE-OUT:${BREAK_SECONDS}`, `${mode}: ${outputs.get(mode)!.playlist}`)
        assert.include(opens(mode, start), `#EXT-X-CUE-OUT-CONT:${SEGMENT_SECONDS}/${BREAK_SECONDS}`)
        assert.include(opens(mode, back), "#EXT-X-CUE-IN")
        assert.strictEqual(opens(mode, out).some((tag) => tag.startsWith("#EXT-OATCLS-SCTE35:")), mode === "elemental-scte35", `${mode}: the section beside the cue`)
      }
      const breaksOf = (mode: HlsAdMarkers) => {
        const read = cueBreaksOf(outputs.get(mode)!.playlist)
        if (!read.ok) return assert.fail(JSON.stringify(read.error))
        const { segments } = outputs.get(mode)!
        return read.value.map(({ at, duration }) => ({ at: Math.round((at + segments[0]!.video) * 1000) / 1000, duration }))
      }
      const expected = [{ at: Math.round(out * 1000) / 1000, duration: BREAK_SECONDS }]
      for (const mode of ["daterange", "elemental-scte35", "elemental"] as const) assert.deepStrictEqual(breaksOf(mode), expected, mode)
      assert.deepStrictEqual(outputs.get("none")!.segments.flatMap(({ tags }) => tags.filter((tag) => /DATERANGE|CUE|SCTE35/.test(tag))), [], "no marker in mode none")
    })

    it("writes no break marker for a Program Start: in daterange only its SCTE35-CMD, in Elemental's modes nothing", async () => {
      const { first, outputs } = await marked()
      const at = first + 3 * SEGMENT_SECONDS
      for (const [mode, { segments }] of outputs) {
        const tags = segments.find(({ video }) => Math.abs(video - at) < 0.03)!.tags
        const markers = tags.filter((tag) => /DATERANGE|OATCLS|CUE-OUT:|CUE-IN/.test(tag))
        if (mode !== "daterange") assert.deepStrictEqual(markers, [], mode)
        else {
          assert.lengthOf(markers, 1)
          assert.match(markers[0]!, /SCTE35-CMD=0x/)
          assert.notMatch(markers[0]!, /SCTE35-(OUT|IN)=/)
        }
      }
    })

    it("dates every segment of an output with program date times from its clock as it opens, each its PTS on from the first", async () => {
      const { outputs } = await marked()
      const { segments } = outputs.get("daterange")!
      assert.isAbove(segments.length, 4)
      for (const { pdt, video } of segments) assert.closeTo(pdt! - DATED, (video - segments[0]!.video) * 1000, 1)
      for (const mode of ["elemental", "none"] as const) assert.isTrue(outputs.get(mode)!.segments.every(({ pdt }) => pdt === undefined), `${mode}: NO_PROGRAM_DATE_TIME`)
    })

    it("writes the schedule's ID3 tags and the input's into an HLS output at their times: a timed ID3 PES in MPEG-TS segments, an ID3 emsg in CMAF ones", async () => {
      const { first, outputs } = await marked()
      const times = [first + 5 * SEGMENT_SECONDS, first + INPUT_TAG_SECONDS]
      const textOf = (data: Uint8Array) => new TextDecoder().decode(data.subarray(21))
      const pes = outputs.get("elemental")!.segments.flatMap(({ bytes }) => readPrivatePesPayloads(bytes, TS_TIMED_METADATA_PID))
      assert.deepStrictEqual(pes.map(({ data }) => textOf(data)), ["scheduled", "carried"], "each tag once, whole, on the timed metadata PID")
      pes.forEach(({ time }, at) => assert.closeTo(time!, times[at]!, 0.002))
      const emsgs = outputs.get("daterange")!.segments.flatMap(({ bytes, video }) => eventsIn(bytes).map((event) => ({ ...event, presentation: event.relative ? video + event.presentation : event.presentation })))
      assert.deepStrictEqual(emsgs.map(({ message, scheme }) => [scheme, textOf(message)]), [[ID3_EMSG_SCHEME, "scheduled"], [ID3_EMSG_SCHEME, "carried"]])
      emsgs.forEach(({ presentation }, at) => assert.closeTo(presentation, times[at]!, 0.002))
      assert.deepStrictEqual(outputs.get("none")!.segments.flatMap(({ bytes }) => readPrivatePesPayloads(bytes, TS_TIMED_METADATA_PID)).length, 2)
    })

    it("carries the text track t0 as a WebVTT SUBTITLES rendition in its language, each page's cue at the times it shows", async () => {
      const media = await remuxed()
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const [shown, erased] = [first + 2.3, first + 5.1]
      const bytes = subtitled(media.bytes, [
        { time: shown, units: [headerOf(0, 0x88, SUBTITLE), rowOf(0, 21, "\x0b\x0bHello from page 888\x0a\x0a")] },
        { time: erased, units: [headerOf(0, 0x88, SUBTITLE)] }
      ])
      const { push, pushed } = receiving()
      const files = new Map<string, BufferTarget>()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([], push, stopping.signal),
        inputs: [{ name: "input0", open: async () => feedOf({ bytes, seconds: media.seconds }, 4), teletextPage: NO_TELETEXT, textTrackPage: 888, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }],
        renditions: HLS_LADDER,
        outputs: [{
          ...hlsOutput("mpegts", HLS_KEEP_SEGMENTS, HLS_KEEP_SEGMENTS, {
            targetOf: (path) => {
              const target = new BufferTarget()
              files.set(path, target)
              return target
            },
            remove: async (path) => void files.delete(path)
          }),
          tracks: ["v0", "v1", "a0", "t0"]
        }],
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => trackOf(pushed, "v0").length > 6, 60)
      stopping.abort()
      await ended
      assert.deepStrictEqual(errors, [])
      const text = (path: string) => new TextDecoder().decode(files.get(path)!.buffer!)
      const master = text("master.m3u8")
      const group = /#EXT-X-MEDIA:TYPE=SUBTITLES,([^\n]*)/.exec(master)
      if (group === null) return assert.fail(master)
      assert.match(group[1]!, /LANGUAGE="eng"/)
      const id = /GROUP-ID="([^"]+)"/.exec(group[1]!)![1]
      assert.include(/#EXT-X-STREAM-INF:[^\n]*/.exec(master)![0], `SUBTITLES="${id}"`, "the variant names the group")
      const playlist = text(/URI="([^"]+)"/.exec(group[1]!)![1]!)
      const vtts = playlist.split("\n").filter((line) => line.endsWith(".vtt"))
      assert.isAbove(vtts.length, 3, playlist)
      const secondsOf = (time: string) => time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0)
      const cues = vtts.flatMap((path) => {
        const vtt = text(path)
        const [, local, mpegts] = /X-TIMESTAMP-MAP=LOCAL:([\d:.]+),MPEGTS:(\d+)/.exec(vtt)!
        const onMedia = (time: string) => secondsOf(time) - secondsOf(local!) + Number(mpegts) / 90_000
        return [...vtt.matchAll(/([\d:.]+) --> ([\d:.]+)\n([^\n]+)/g)].map(([, from, to, line]) => ({ start: onMedia(from!), end: onMedia(to!), text: line }))
      })
      assert.deepStrictEqual([...new Set(cues.map(({ text }) => text))], ["Hello from page 888"], JSON.stringify(cues))
      assert.closeTo(cues[0]!.start, shown, 2 * FRAME_SECONDS, "shown from its header's PTS, on the segments' own timeline")
      assert.closeTo(cues.at(-1)!.end, erased, 2 * FRAME_SECONDS, "erased at the next header's")
      cues.slice(1).forEach(({ start }, at) => assert.closeTo(start, cues[at]!.end, 0.001, "split at the segment it crosses into, and no gap"))
      const segments = await hlsTracksOf(new Map([...files].map(([path, target]) => [path, new Uint8Array(target.buffer!)])))
      assert.lengthOf(segments, 3, "both rungs and the audio still read back")
    })

    it("reports a PUT the origin refuses as the output's PushRefused, the push running on", async () => {
      const media = await remuxed()
      const { push, pushed } = receiving()
      const errors: Array<Error> = []
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        outputs: [{ name: "hls", container: "hls", tracks: ["v0", "a0"], segmentFormat: "cmaf", playlistSegments: HLS_PLAYLIST_SEGMENTS, keepSegments: HLS_KEEP_SEGMENTS, adMarkers: HLS_AD_MARKERS, scte35Pid: TS_SCTE35_PID, timedMetadataPid: NO_PASSTHROUGH, programDateTime: NO_PROGRAM_DATE_TIME, imageStream: NO_IMAGE_STREAM, ...putTo(origin(403).push, "http://origin.example/live/ch1") }],
        outputReconnectSeconds: 0.5,
        onOutputError: (_, error) => void errors.push(error)
      })
      await until(() => errors.length > 1 && trackOf(pushed, "v0").length > 4, 60)
      stopping.abort()
      await ended
      const [refused] = errors
      if (!(refused instanceof PushRefused)) return assert.fail(`refused with ${String(refused)}`)
      assert.strictEqual(refused.status, 403)
    })

    it("writes audio that describes the video as audio_type 3 in an MPEG-TS output at its constant mux rate under its SDT, and as describes-video CHARACTERISTICS in an HLS output", async () => {
      const media = await remuxed()
      const { push, pushed } = receiving()
      const ts = new BufferTarget()
      const hls = new Map<string, BufferTarget>()
      const errors: Array<string> = []
      const stopping = new AbortController()
      const m2ts = { ...M2TS_DEFAULTS, muxRate: 2_000_000, transportStreamId: 0x2222, service: { name: "Live One", provider: "Beeframe" } }
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        renditions: [HLS_LADDER[0]!, HLS_LADDER[1]!, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }), describesVideo: true }],
        outputs: [
          { name: "ts", tracks: ["v0", "a0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH, m2ts, targetOf: () => ts },
          hlsOutput("cmaf", 3, 4, {
            targetOf: (path) => {
              const target = new BufferTarget()
              hls.set(path, target)
              return target
            },
            remove: async () => undefined
          })
        ],
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => trackOf(pushed, "v0").length > 4, 60)
      stopping.abort()
      await ended
      assert.deepStrictEqual(errors, [])
      assert.match(new TextDecoder().decode(hls.get("master.m3u8")!.buffer!), /#EXT-X-MEDIA:TYPE=AUDIO,[^\n]*CHARACTERISTICS="public\.accessibility\.describes-video"/)
      const bytes = new Uint8Array(ts.buffer!)
      const tables = tablesOf()
      readTables(tables, bytes)
      const [program] = tables.programs.values()
      assert.strictEqual(tables.transportStreamId, 0x2222)
      assert.deepStrictEqual(tables.services.get(program!.programNumber), { serviceName: "Live One", providerName: "Beeframe" })
      const packets = Array.from({ length: bytes.length / TS_PACKET_BYTES }, (_, n) => n * TS_PACKET_BYTES)
      assert.isAbove(packets.filter((at) => pidOf(bytes, at) === NULL_PID).length, 0, "null packets fill the rate")
      const pcrs = packets.flatMap((at) => {
        const pcr = pidOf(bytes, at) === program!.pcrPid ? pcrOf(bytes, at) : undefined
        return pcr === undefined ? [] : [{ at, seconds: pcr / 27_000_000 }]
      })
      const [first, last] = [pcrs[0]!, pcrs.at(-1)!]
      assert.closeTo(((last.at - first.at) * 8) / (last.seconds - first.seconds), m2ts.muxRate, 1_000, "the PCRs advance with the bytes at the mux rate")
      const dir = mkdtempSync(join(tmpdir(), "beeframe-m2ts-"))
      writeFileSync(join(dir, "out.ts"), bytes)
      const probe = execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", join(dir, "out.ts")]).toString()
      rmSync(dir, { recursive: true, force: true })
      // SAFETY: ffprobe's `-of json` writes each stream's `codec_type` and `disposition` flags under these names
      const { streams } = JSON.parse(probe) as { readonly streams: ReadonlyArray<{ readonly codec_type: string; readonly disposition: { readonly visual_impaired: number } }> }
      assert.deepStrictEqual(streams.filter(({ codec_type }) => codec_type === "audio").map(({ disposition }) => disposition.visual_impaired), [1], "the PMT's ISO 639 descriptor states audio_type 3")
    })
  })

  describe("MediaLive's failover conditions, schedule and frame capture", { timeout: 120_000 }, () => {
    /** Longer than these feeds take to deliver their first picture, which their muxer writes behind seconds of audio, so the channel starts on the primary. */
    const STARTING_LOSS_SECONDS = 5

    it("fails over from an input whose picture stays black for blackSeconds to the backup, and stays off it while it is black", async () => {
      const [primary, backup] = await Promise.all([plain(16, () => 0.5, 12, SAMPLE_RATE), plain(128, () => 0.5, 12, SAMPLE_RATE)])
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({ ...options([async () => feedOf(primary, 1), async () => feedOf(backup, 1)], push, stopping.signal), lossSeconds: STARTING_LOSS_SECONDS, blackSeconds: 1 })
      await until(() => trackOf(pushed, "v0").length > 4, 60)
      stopping.abort()
      await ended
      await continuous(pushed)
      const { frames } = await marksOf(pushed)
      const lit = frames.findIndex(({ luma }) => luma > 60)
      assert.isAbove(lit, 0, "on the black primary first")
      assert.isAtLeast(frames[lit]!.t - frames[0]!.t, 1, "black for blackSeconds before it fails over")
      assert.isAtMost(frames[lit]!.t - frames[0]!.t, 1.6, "and moves at once")
      assert.deepStrictEqual(frames.slice(lit).filter(({ luma }) => luma <= 60).map(({ t }) => t), [], "the black primary never back")
    })

    it("fails over from an input whose sound goes silent for silenceSeconds to the backup, picture and sound together", async () => {
      const [primary, backup] = await Promise.all([plain(128, (seconds) => (seconds < 2 ? 0.5 : 0), 12, SAMPLE_RATE), plain(200, () => 0.5, 12, SAMPLE_RATE)])
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({ ...options([async () => feedOf(primary, 1), async () => feedOf(backup, 1)], push, stopping.signal), lossSeconds: STARTING_LOSS_SECONDS, silenceSeconds: 1 })
      await until(() => trackOf(pushed, "v0").length > 4, 60)
      stopping.abort()
      await ended
      await continuous(pushed)
      const { frames, tones } = await marksOf(pushed)
      const moved = frames.findIndex(({ luma }) => luma > 170)
      assert.isAbove(moved, 0, "on the silent primary first")
      assert.isAtLeast(frames[moved]!.t - frames[0]!.t, 3, "silent for silenceSeconds before it fails over")
      assert.isAtMost(frames[moved]!.t - frames[0]!.t, 3.7, "and moves at once")
      assert.lengthOf(tones, 2, "the primary's tone, then the backup's")
      assert.closeTo(tones[1]!, frames[moved]!.t, AUDIO_FRAME_SECONDS, "the backup's sound from its first frame")
    })

    it("normalises its sound live to EBU R 128 under its true peak: a tone at -9 LUFS pushed at -23", async () => {
      const media = await toned(12)
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        audioNormalisation: { loudness: EBU_R128, truePeak: EBU_R128_TRUE_PEAK, windowSeconds: NORMALISATION_WINDOW_SECONDS, maxGain: NORMALISATION_MAX_GAIN }
      })
      await until(() => trackOf(pushed, "a0").length > 4, 60)
      stopping.abort()
      await ended
      using audio = wholeTrackOf(pushed, "a0")
      const track = (await audio.getPrimaryAudioTrack())!
      const meter = new LoudnessMeter(await track.getSampleRate(), weightsOf(await track.getNumberOfChannels()))
      for await (const sample of new AudioSampleSink(track).samples((await track.getFirstTimestamp()) + 1)) {
        meter.add(Array.from({ length: sample.numberOfChannels }, (_, planeIndex) => {
          const plane = new Float32Array(sample.numberOfFrames)
          sample.copyTo(plane, { planeIndex, format: "f32-planar" })
          return plane
        }))
        sample.close()
      }
      const { integrated, truePeak } = meter.result()
      assert.closeTo(integrated, EBU_R128, NORMALISE_DEFAULTS.tolerance, "at the target once the window has measured it")
      assert.isAtMost(truePeak, EBU_R128_TRUE_PEAK)
    })

    it("writes a scheduled ID3 tag as an AOM ID3 emsg in the segment it opens on every rung, and as a timed ID3 PES on an MPEG-TS output's timed metadata PID", async () => {
      const media = await remuxed()
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const tag = Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 23, 0x54, 0x58, 0x58, 0x58, 0, 0, 0, 13, 0, 0, 3, 0x77, 0x6d, 0, 0x73, 0x65, 0x73, 0x73, 0x69, 0x6f, 0x6e, 0x2d, 0x37)
      const { push, pushed } = receiving()
      const target = new BufferTarget()
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 4)], push, stopping.signal),
        actionsOf: scheduled([{ at: first + 2.5 * SEGMENT_SECONDS, action: { type: "id3", id3: tag } }]),
        outputs: [{ name: "ts", tracks: ["v0", "a0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: TS_TIMED_METADATA_PID, m2ts: M2TS_DEFAULTS, targetOf: () => target }]
      })
      await until(() => trackOf(pushed, "v0").length > 5, 60)
      stopping.abort()
      await ended
      const opening = first + 3 * SEGMENT_SECONDS
      for (const track of ["v0", "a0"]) {
        const [init, ...segments] = trackOf(pushed, track)
        const carried = segments.flatMap(({ bytes }) => eventsIn(bytes).map((event) => ({ event, bytes })))
        assert.lengthOf(carried, 1, `${track}: one emsg`)
        const { bytes, event } = carried[0]!
        assert.strictEqual(event.scheme, "https://aomedia.org/emsg/ID3")
        assert.deepStrictEqual([...event.message], [...tag], `${track}: the tag, whole`)
        assert.closeTo(event.presentation, opening, 0.002, `${track}: where its segment opens`)
        assert.closeTo((await firstPacketOf(init!.bytes, bytes)).timestamp, opening, 0.03, `${track}: in that segment`)
        assert.closeTo(event.duration * 90_000, 0xffffffff, 1, `${track}: stating no duration`)
      }
      const bytes = new Uint8Array(target.buffer!)
      assert.isAtLeast(Buffer.from(bytes).indexOf(Buffer.from([0x15, 0xe0 | (TS_TIMED_METADATA_PID >> 8), TS_TIMED_METADATA_PID & 0xff])), 0, "the PMT lists a metadata stream on the PID")
      const payloads = readPrivatePesPayloads(bytes, TS_TIMED_METADATA_PID)
      assert.lengthOf(payloads, 1)
      assert.deepStrictEqual([...payloads[0]!.data], [...tag])
      assert.closeTo(payloads[0]!.time!, opening, 0.002, "its PTS where the emsg says")
    })

    it("holds the slate from a pause to the segment its unpause opens, the input read on throughout", async () => {
      const media = await remuxed()
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({
        ...options([async () => feedOf(media, 2)], push, stopping.signal),
        slate: greySlate(),
        actionsOf: scheduled([
          { at: first + 0.75 * SEGMENT_SECONDS, action: { type: "pause", paused: true } },
          { at: first + 2.75 * SEGMENT_SECONDS, action: { type: "pause", paused: false } }
        ])
      })
      await until(() => trackOf(pushed, "v0").length > 5, 60)
      stopping.abort()
      await ended
      await continuous(pushed)
      const runs = (await framesOf(pushed)).reduce<Array<{ shown: Shown; from: number; to: number }>>((sofar, { shown, t }) => {
        const last = sofar.at(-1)
        if (last?.shown === shown) last.to = t
        else sofar.push({ shown, from: t, to: t })
        return sofar
      }, [])
      const slates = runs.filter(({ from, shown, to }) => shown === "slate" && to - from > SEGMENT_SECONDS / 2)
      assert.lengthOf(slates, 1, "one slate, the content's own grey frames aside")
      assert.deepStrictEqual([runs[0]!.shown, runs.at(-1)!.shown], ["primary", "primary"])
      assert.closeTo(slates[0]!.from, first + SEGMENT_SECONDS, 0.002, "paused where the segment opens")
      assert.closeTo(slates[0]!.to + FRAME_SECONDS, first + 3 * SEGMENT_SECONDS, 0.002, "unpaused where the segment opens")
    })

    it("writes a JPEG of the channel's picture every everySeconds of its timeline to the target targetOf gives, the input's and then the slate's", async () => {
      const media = await remuxed()
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const captured = new Map<number, BufferTarget>()
      const { push, pushed } = receiving()
      const errors: Array<string> = []
      const stopping = new AbortController()
      let opened = 0
      const ended = encodeLive({
        ...options([async () => (opened++ === 0 ? feedOf(media, 4, 4) : new Promise<Input>(() => undefined))], push, stopping.signal),
        slate: greySlate(),
        frameCaptures: [{ name: "poster", everySeconds: 1, height: 72, quality: 80, targetOf: (n) => {
          const target = new BufferTarget()
          captured.set(n, target)
          return target
        } }],
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => trackOf(pushed, "v0").length > 5, 60)
      stopping.abort()
      await ended
      assert.deepStrictEqual(errors, [])
      const numbers = [...captured.keys()].toSorted((a, b) => a - b)
      assert.deepStrictEqual(numbers, numbers.map((_, at) => Math.ceil(first) + at), "one each second of the timeline, from the first")
      assert.isAtLeast(numbers.length, 8)
      const pictures = await Promise.all(numbers.map(async (n) => ({ n, ...(await decodedImageOf(new Uint8Array(captured.get(n)!.buffer!))) })))
      for (const { codec, height, width } of pictures) assert.deepStrictEqual([codec, width, height], ["mjpeg", 128, 72])
      const grey = ({ data }: { readonly data: Uint8Array }) => [...data].every((value) => Math.abs(value - GREY) < 12)
      assert.isFalse(pictures.filter(({ n }) => n < first + 3.5).some(grey), "the input's picture while it is on air")
      assert.isTrue(pictures.filter(({ n }) => n > first + 4 + LOSS_SECONDS + 1).every(grey), "the slate's once it is gone")
    })

    it("encodes a channel from an MPEG-TS feed sent over UDP, unicast and multicast", { timeout: 180_000 }, async () => {
      for (const { listen, send } of [{ send: "127.0.0.1", listen: "0.0.0.0" }, { send: "239.255.42.42", listen: "239.255.42.42" }]) {
        const port = await freeUdpPort()
        const { sender } = senderTo(`udp://${send}:${port}?pkt_size=1316&ttl=1`, 10, "mpegts")
        const { push, pushed } = receiving()
        const stopping = new AbortController()
        const errors: Array<string> = []
        const ended = encodeLive({
          ...options([async () => new Input({ source: new NetworkSource(`udp://${listen}:${port}`, { readTimeout: READ_TIMEOUT_SECONDS }), formats: ALL_FORMATS })], push, stopping.signal),
          onInputError: (input, error) => void errors.push(`${input}: ${error.message}`)
        })
        try {
          await until(() => trackOf(pushed, "v0").length > 3, 60)
        } finally {
          stopping.abort()
          sender.kill()
          await ended
        }
        await continuous(pushed)
        const frames = await framesOf(pushed)
        assert.isAbove(frames.filter(({ shown }) => shown === "primary").length, 2 * SEGMENT_SECONDS * FPS, `${send}: the feed's pictures (${errors.join("; ")})`)
      }
    })

    it("encodes a channel from an MPEG-TS feed sent over RTP", { timeout: 180_000 }, async () => {
      const port = await freeUdpPort()
      const { sender } = senderTo(`rtp://127.0.0.1:${port}`, 10, "rtp_mpegts")
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const errors: Array<string> = []
      const ended = encodeLive({
        ...options([async () => new Input({ source: new NetworkSource(`rtp://0.0.0.0:${port}`, { readTimeout: READ_TIMEOUT_SECONDS }), formats: ALL_FORMATS })], push, stopping.signal),
        onInputError: (input, error) => void errors.push(`${input}: ${error.message}`)
      })
      try {
        await until(() => trackOf(pushed, "v0").length > 3, 60)
      } finally {
        stopping.abort()
        sender.kill()
        await ended
      }
      await continuous(pushed)
      const frames = await framesOf(pushed)
      assert.isAbove(frames.filter(({ shown }) => shown === "primary").length, 2 * SEGMENT_SECONDS * FPS, `the feed's pictures (${errors.join("; ")})`)
    })
  })

  describe("MediaLive's output locking, splice points and avail blanking", { timeout: 180_000 }, () => {
    const pipelineOf = (pushed: ReadonlyArray<Pushed>, pipeline: string, track: string) => pushed.filter(({ path }) => path.startsWith(`/ingest/ch~${pipeline}/${track}/`))

    it("pushes the same segments under the same names, at the same times, from two pipelines locked to one input started seconds apart", async () => {
      const media = await inDisplayOrder(await remuxed())
      const later = { bytes: await joinedAt(media.bytes, 5.3), seconds: media.seconds - 5.3 }
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const channelOf = (channel: string, feed: () => Promise<Input>) => encodeLive({ ...options([feed], push, stopping.signal), channel, outputLocking: PIPELINE_LOCKING })
      const a = channelOf("ch~a", async () => feedOf(media, 2))
      await until(() => pipelineOf(pushed, "a", "v0").length > 2, 60)
      const b = channelOf("ch~b", async () => feedOf(later, 2))
      await until(() => pipelineOf(pushed, "b", "v0").length > 4, 90)
      stopping.abort()
      await Promise.all([a, b])
      for (const track of ["v0", "a0"]) {
        const [initA, ...segmentsA] = pipelineOf(pushed, "a", track)
        const [initB, ...segmentsB] = pipelineOf(pushed, "b", track)
        const named = new Map(segmentsA.map((segment) => [segment.path.split("/").at(-1)!, segment]))
        const shared = segmentsB.slice(0, -1).filter(({ path }) => named.has(path.split("/").at(-1)!))
        assert.isAtLeast(shared.length, 3, `${track}: pipeline b's segments under pipeline a's names (${segmentsB.map(({ path }) => path.split("/").at(-1)).join(", ")})`)
        assert.deepStrictEqual(shared, segmentsB.slice(0, shared.length), `${track}: every segment b pushed, from its first, under a name a pushed`)
        for (const [at, segment] of shared.entries()) {
          const name = segment.path.split("/").at(-1)!
          const [mine, theirs] = await Promise.all([firstPacketOf(initA!.bytes, named.get(name)!.bytes), firstPacketOf(initB!.bytes, segment.bytes)])
          assert.strictEqual(Number(name.split(".")[0]), Math.round(mine.timestamp / SEGMENT_SECONDS), `${track} ${name}: numbered by the grid slot it opens`)
          if (track === "a0") {
            if (at > 0) assert.closeTo(theirs.timestamp, mine.timestamp, 1e-5, `${name}: cut at the same boundary as pipeline a, past b's first, partial segment`)
            assert.isAtLeast(mine.timestamp - Math.round(mine.timestamp / SEGMENT_SECONDS) * SEGMENT_SECONDS, -1e-5, `${name}: at or after its grid line`)
            continue
          }
          assert.closeTo(theirs.timestamp, mine.timestamp, 1e-5, `${track} ${name}: at the same time`)
          assert.strictEqual(theirs.type, "key")
          assert.isBelow(((mine.timestamp + 0.001) % SEGMENT_SECONDS), FRAME_SECONDS, `${name}: opens on the input's own segment grid`)
        }
      }
    })

    it("cuts every video rung at a splice its input carries, on a key frame at the splice time, and the audio on its first frame at or after it, the grid's segments on either side", async () => {
      const media = await remuxed()
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const splice = first + 2.5 * SEGMENT_SECONDS + 0.2
      const section = encodeCue({ command: "splice_insert", id: 77, out: true, pts: ticks(splice), duration: ticks(30) })
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({ ...options([async () => feedOf({ bytes: cued(media.bytes, [section]), seconds: media.seconds }, 4)], push, stopping.signal), cutAtSplices: true })
      await until(() => trackOf(pushed, "v0").length > 6, 60)
      stopping.abort()
      await ended
      const [init, ...segments] = trackOf(pushed, "v0")
      const opened = await Promise.all(segments.map(async ({ bytes }) => ({ packet: await firstPacketOf(init!.bytes, bytes), events: eventsIn(bytes) })))
      const opens = opened.map(({ packet }) => Number((packet.timestamp - first).toFixed(3)))
      assert.deepStrictEqual(opens.slice(0, 5), [0, 2, 4, 5.2, 6], "the grid's segments, and one opening at the splice")
      assert.isTrue(opened.every(({ packet }) => packet.type === "key"), "each on a key frame")
      assert.deepStrictEqual(opened.map(({ events }) => events.length), opened.map((_, at) => (at === 3 ? 1 : 0)), "the splice's emsg in the segment it opens")
      assert.closeTo(opened[3]!.events[0]!.presentation, splice, 0.001)
      const [audioInit, ...audio] = trackOf(pushed, "a0")
      const sounds = await Promise.all(audio.slice(1, 5).map(async ({ bytes }) => (await firstPacketOf(audioInit!.bytes, bytes)).timestamp - first))
      for (const [at, opens] of [2, 4, 5.2, 6].entries()) assert.isTrue(sounds[at]! > opens - 1e-5 && sounds[at]! < opens + AUDIO_FRAME_SECONDS, `the audio cut at ${opens}, on its first frame at or after it (${sounds.join(", ")})`)
    })

    it("shows the blanking picture and silence from a splice out its input carries to its return, the input's picture and sound on either side", async () => {
      const media = await toned(14)
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const [out, back] = [first + 3.2, first + 7.2]
      const sections = [
        encodeCue({ command: "splice_insert", id: 9, out: true, pts: ticks(out), duration: null }),
        encodeCue({ command: "splice_insert", id: 9, out: false, pts: ticks(back), duration: null })
      ]
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({ ...options([async () => feedOf({ bytes: cued(media.bytes, sections), seconds: media.seconds }, 2)], push, stopping.signal), availBlanking: greySlate(), cutAtSplices: true })
      await until(() => trackOf(pushed, "v0").length > 6, 90)
      stopping.abort()
      await ended
      const { frames } = await marksOf(pushed)
      const grey = frames.filter(({ luma }) => Math.abs(luma - GREY_LUMA) < 12).map(({ t }) => t)
      assert.closeTo(grey[0]!, out, 0.001, "blanked from the splice out")
      assert.closeTo(grey.at(-1)! + FRAME_SECONDS, back, 0.001, "to its return")
      assert.lengthOf(grey, Math.round((back - out) / FRAME_SECONDS), "every frame between")
      assert.isAbove(frames.filter(({ t }) => t > back + 0.1).length, FPS, "the input's picture after")
      using audio = wholeTrackOf(pushed, "a0")
      const loudness: Array<{ readonly t: number; readonly peak: number }> = []
      for await (const sample of new AudioSampleSink((await audio.getPrimaryAudioTrack())!).samples()) {
        const data = new Float32Array(sample.numberOfFrames)
        sample.copyTo(data, { planeIndex: 0, format: "f32-planar" })
        loudness.push({ t: sample.timestamp, peak: Math.max(...data.map(Math.abs)) })
        sample.close()
      }
      const inside = loudness.filter(({ t }) => t > out + 0.1 && t < back - 0.1)
      const outside = loudness.slice(1).filter(({ t }) => t < out - 0.1 || (t > back + 0.1 && t < back + 2))
      assert.isNotEmpty(inside)
      assert.isTrue(inside.every(({ peak }) => peak < 0.01), "silent in the avail")
      assert.deepStrictEqual(outside.filter(({ peak }) => peak <= 0.1).map(({ t }) => t), [], "the input's tone outside it, its encoder's first frame aside")
    })

    it("blanks nothing for a Program Start its input carries, which is no avail (SCTE 35 Table 23)", async () => {
      const media = await toned(10)
      using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
      const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
      const program = encodeCue({ command: "time_signal", id: 10, out: true, pts: ticks(first + 3.2), duration: ticks(3600), segmentation: { typeId: 0x10, upid: { type: 0, bytes: new Uint8Array() } } })
      const { push, pushed } = receiving()
      const stopping = new AbortController()
      const ended = encodeLive({ ...options([async () => feedOf({ bytes: cued(media.bytes, [program]), seconds: media.seconds }, 2)], push, stopping.signal), availBlanking: greySlate(), cutAtSplices: true })
      await until(() => trackOf(pushed, "v0").length > 4, 90)
      stopping.abort()
      await ended
      const { frames } = await marksOf(pushed)
      assert.isAbove(frames.filter(({ t }) => t > first + 3.5).length, FPS, "the input's picture after the signal")
      assert.deepStrictEqual(frames.filter(({ luma }) => Math.abs(luma - GREY_LUMA) < 12).map(({ t }) => t), [], "no blanking picture")
    })
  })
})

/** `seconds` of fragmented MP4 or MPEG-TS whose picture is grey and whose sound is a tone in a track stating ISO 639-2 `language`. */
const languaged = async (language: string, seconds: number, container: "mp4" | "mpegts") => {
  const mp4 = new BufferTarget()
  const output = new Output({ format: container === "mp4" ? new Mp4OutputFormat({ fastStart: "fragmented" }) : new MpegTsOutputFormat(), target: mp4 })
  const video = new VideoSampleSource({ codec: "avc", quality: new Quality({ bitrate: 100_000 }), keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE })
  const audio = new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 64_000 }) })
  output.addVideoTrack(video, { frameRate: FPS })
  output.addAudioTrack(audio, { languageCode: language })
  await output.start()
  const perFrame = SAMPLE_RATE / FPS
  for (let frame = 0; frame < seconds * FPS; frame++) {
    using picture = new VideoSample(new Uint8Array(64 * 36 * 3 / 2).fill(128), { format: "I420", codedWidth: 64, codedHeight: 36, timestamp: frame / FPS, duration: 1 / FPS })
    await video.add(picture)
    using sound = new AudioSample({ data: new Float32Array(perFrame).map((_, at) => 0.5 * Math.sin((2 * Math.PI * 1000 * (frame * perFrame + at)) / SAMPLE_RATE)), format: "f32", numberOfChannels: 1, sampleRate: SAMPLE_RATE, timestamp: frame / FPS })
    await audio.add(sound)
  }
  await output.finalize()
  return { bytes: new Uint8Array(mp4.buffer!), seconds }
}

/** Every push with the `CMSD-Static` header it carried. */
const receivingHeaders = () => {
  const pushed: Array<Pushed & { readonly cmsd: string | null }> = []
  return {
    pushed,
    push: async (request: Request) => {
      pushed.push({ path: new URL(request.url).pathname, bytes: new Uint8Array(await request.arrayBuffer()), at: 0, cmsd: request.headers.get("cmsd-static") })
      return new Response(null, { status: 204 })
    }
  }
}

describe("MediaLive's audio language, scheduled segmentation, input preference and MQCS", { timeout: 180_000 }, () => {
  it.each(["mp4", "mpegts"] as const)("states each audio rung's language in its init and in an MPEG-TS output's PMT: the one it states, else its %s input track's", async (container) => {
    const media = await languaged("fra", 12, container)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const target = new BufferTarget()
    const ended = encodeLive({
      ...options([async () => new Input({ source: new ReadableStreamSource(pacedFeed(media.bytes, media.seconds, 2, () => true, true, READ_TIMEOUT_SECONDS, MONOTONIC_CLOCK)), formats: ALL_FORMATS })], push, stopping.signal),
      renditions: [...LADDER, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }), language: "spa" }],
      outputs: [{ name: "ts", tracks: ["v0", "a0", "a1"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH, m2ts: M2TS_DEFAULTS, targetOf: () => target }]
    })
    await until(() => trackOf(pushed, "a1").length > 2, 60)
    stopping.abort()
    await ended
    for (const [track, language] of [["a0", "fra"], ["a1", "spa"]] as const) {
      const [init, segment] = trackOf(pushed, track)
      using input = inputOf(init!.bytes, segment!.bytes)
      assert.strictEqual(await (await input.getPrimaryAudioTrack())!.getLanguageCode(), language, track)
    }
    using output = new Input({ source: new BufferSource(new Uint8Array(target.buffer!)), formats: ALL_FORMATS })
    assert.deepStrictEqual(await Promise.all((await output.getAudioTracks()).map((track) => track.getLanguageCode())), ["fra", "spa"], "the MPEG-TS output's audio")
  })

  it("writes a scheduled time_signal's segmentation type and UPID into the section it carries, and a Provider Placement Opportunity's without one", async () => {
    const media = await remuxed()
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
    const upid = textUpidOf(UPID_TYPES.adId, "ABCD0001000H")
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({
      ...options([async () => feedOf(media, 4)], push, stopping.signal),
      actionsOf: scheduled([
        { at: first + 1.5 * SEGMENT_SECONDS, action: { type: "splice", command: "time_signal", id: 5, out: true, duration: 30, segmentation: { typeId: 0x30, upid } } },
        { at: first + 2.5 * SEGMENT_SECONDS, action: { type: "splice", command: "time_signal", id: 6, out: true, duration: 30 } }
      ])
    })
    await until(() => trackOf(pushed, "v0").length > 5, 60)
    stopping.abort()
    await ended
    const decoded = trackOf(pushed, "v0").flatMap(({ bytes }) => eventsIn(bytes)).map(({ message }) => decodeCue(message)!)
    assert.deepStrictEqual(decoded.map(({ id, segmentations }) => [id, segmentations.map(({ typeId, upid: { text, type } }) => [typeId, type, text])]), [
      [5, [[0x30, UPID_TYPES.adId, "ABCD0001000H"]]],
      [6, [[0x34, 0, ""]]]
    ])
  })

  /** Kills the primary once the channel is on it, revives it after `deadSegments`, and gives the channel `afterSegments` more; the runs it showed, and the wall seconds from the kill to the revive. */
  const flapped = async (overrides: Partial<Parameters<typeof encodeLive>[0]>, deadSegments: number, afterSegments: number) => {
    const [primary, backup] = await Promise.all([remuxed().then(inDisplayOrder), remuxed(true).then(inDisplayOrder)]).then(([plain, cropped]) => [switchable(plain, 1), switchable(cropped, 1)] as const)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({ ...options([primary.open, backup.open], push, stopping.signal), slate: greySlate(), ...overrides })
    const segments = () => trackOf(pushed, "v0").length - 1
    await until(() => segments() >= 3, 60)
    primary.kill()
    const killed = performance.now()
    await until(() => segments() >= 3 + deadSegments, 60)
    primary.revive()
    const dead = (performance.now() - killed) / 1000
    await until(() => segments() >= 3 + deadSegments + afterSegments, 90)
    stopping.abort()
    await ended
    const runs = (await framesOf(pushed)).filter(({ shown }) => shown !== "slate").reduce<Array<{ shown: Shown; from: number; to: number }>>((sofar, { shown, t }) => {
      const last = sofar.at(-1)
      if (last?.shown === shown) last.to = t
      else sofar.push({ shown, from: t, to: t })
      return sofar
    }, [])
    return { runs, dead }
  }

  it("returns to a recovered primary only once it has been clear for errorClearSeconds", async () => {
    const CLEAR_SECONDS = 10
    const { dead, runs } = await flapped({ errorClearSeconds: CLEAR_SECONDS }, 2, 10)
    assert.deepStrictEqual(runs.map(({ shown }) => shown), ["primary", "backup", "primary"], JSON.stringify(runs))
    const backup = runs[1]!
    assert.isAtLeast(backup.to - backup.from + FRAME_SECONDS, dead + CLEAR_SECONDS - LOSS_SECONDS - 0.5, `held on the backup past the primary's revival by the clear time (dead ${dead} s)`)
  })

  it("stays on the backup under EQUAL_INPUT_PREFERENCE though the primary recovers", async () => {
    const { runs } = await flapped({ inputPreference: EQUAL_INPUT_PREFERENCE, errorClearSeconds: 0 }, 2, 6)
    assert.deepStrictEqual(runs.map(({ shown }) => shown), ["primary", "backup"])
  })

  it("states each segment's MQCS in CMSD-Static as MediaLive does: 100 for the input's pictures, 0 for the slate after its loss, and the share between", async () => {
    const media = await remuxed()
    const { push, pushed } = receivingHeaders()
    const stopping = new AbortController()
    let opened = 0
    const ended = encodeLive({ ...options([async () => (opened++ === 0 ? feedOf(media, 1, 5) : new Promise<Input>(() => undefined))], push, stopping.signal), slate: greySlate() })
    await until(() => trackOf(pushed, "v0").length > 8, 60)
    stopping.abort()
    await ended
    for (const track of ["v0", "a0"]) {
      const [init, ...segments] = pushed.filter(({ path }) => path.startsWith(`/ingest/ch1/${track}/`))
      assert.isNull(init!.cmsd, `${track}: an init states no score`)
      const scores = segments.map(({ cmsd }) => Number(/^com\.amazonaws-mqcs="(\d+)"$/.exec(cmsd!)![1]))
      assert.strictEqual(scores[0], 100, `${track}: the input on air (${scores.join()})`)
      assert.strictEqual(scores.at(-2), 0, `${track}: the slate (${scores.join()})`)
      assert.deepStrictEqual(scores, scores.toSorted((a, b) => b - a), `${track}: falling once, as the input is lost (${scores.join()})`)
      assert.isTrue(scores.some((score) => score > 0 && score < 100), `${track}: the segment the loss falls in scored by its share (${scores.join()})`)
    }
  })
})

/** Each sample of `a0` with its timestamp and the peak of each of its channels. */
const peaksOf = async (pushed: ReadonlyArray<Pushed>) => {
  const peaks: Array<{ readonly t: number; readonly channels: ReadonlyArray<number> }> = []
  using audio = wholeTrackOf(pushed, "a0")
  for await (const sample of new AudioSampleSink((await audio.getPrimaryAudioTrack())!).samples()) {
    const channels = Array.from({ length: sample.numberOfChannels }, (_, planeIndex) => {
      const data = new Float32Array(sample.numberOfFrames)
      sample.copyTo(data, { planeIndex, format: "f32-planar" })
      return Math.max(...data.map(Math.abs))
    })
    peaks.push({ t: sample.timestamp, channels })
    sample.close()
  }
  return peaks
}

describe("MediaLive's input end action, clipping, follow, repeat frame, remix, epoch locking and blackout", { timeout: 180_000 }, () => {
  it("loops a file input under SWITCH_AND_LOOP_INPUTS, playing only its clip each time, with no slate and no gap", async () => {
    const media = await plain(16, (seconds) => (seconds >= 1 && seconds < 3 ? 0.5 : 0), 4, SAMPLE_RATE)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    let opens = 0
    const looped = options([async () => {
      opens++
      return feedOf(media, 2)
    }], push, stopping.signal)
    const ended = encodeLive({ ...looped, inputs: looped.inputs.map((input) => ({ ...input, clip: { start: 1, end: 3 } })), inputEndAction: SWITCH_AND_LOOP_INPUTS, slate: greySlate() })
    await until(() => trackOf(pushed, "v0").length > 6, 90)
    stopping.abort()
    await ended
    await continuous(pushed)
    const frames = await framesOf(pushed)
    assert.isAtLeast(opens, 4, "opened again at each end")
    assert.deepStrictEqual(frames.filter(({ shown }) => shown === "slate").map(({ t }) => t), [], "no slate")
    const gaps = frames.slice(1).map(({ t }, at) => t - frames[at]!.t).filter((gap) => Math.abs(gap - FRAME_SECONDS) > 0.001)
    assert.deepStrictEqual(gaps, [], "every frame one frame after the one before")
    const quiet = (await peaksOf(pushed)).slice(2, -2).filter(({ channels }) => channels[0]! < 0.1)
    assert.isAtMost(quiet.length, 4 * opens, `only the clip's loud seconds, but for the source encoder's delay at each join (${quiet.map(({ t }) => t.toFixed(3)).join()})`)
  })

  it("airs a follow switch's input from its start once the file input on air ends, without the slate", async () => {
    const [file, next] = await Promise.all([plain(200, () => 0.5, 4, SAMPLE_RATE), plain(16, () => 0.5, 30, SAMPLE_RATE)])
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    let nextOpens = 0
    let fileOpens = 0
    const errors: Array<string> = []
    const ended = encodeLive({
      ...options([
        async () => (fileOpens++ === 0 ? feedOf(file, 2) : new Promise<Input>(() => undefined)),
        async () => {
          nextOpens++
          return feedOf(next, 2)
        }
      ], push, stopping.signal),
      actionsOf: (after) => (after === -Infinity ? [{ type: "switch", input: "input1", follow: true }] : []),
      slate: greySlate(),
      onInputError: (input, error) => void errors.push(`${input}: ${error.message}`)
    })
    await until(() => trackOf(pushed, "v0").length > 6, 90)
    stopping.abort()
    await ended
    await continuous(pushed)
    const frames = await framesOf(pushed)
    const switched = frames.findIndex(({ shown }) => shown === "backup")
    assert.isAbove(switched, 3 * FPS, "the file first")
    assert.isTrue(frames.slice(0, switched).every(({ shown }) => shown === "primary"), "the file to its end")
    assert.isTrue(frames.slice(switched).every(({ shown }) => shown === "backup"), `then the followed input, never the slate (${frames.slice(switched).filter(({ shown }) => shown !== "backup").map(({ shown, t }) => `${shown}@${t.toFixed(2)}`).join()})`)
    assert.strictEqual(nextOpens, 2, "the followed input opened again at the switch")
    assert.deepStrictEqual(errors, [])
  })

  it("opens a dynamic input again with the urlPath a scheduled switch states, and airs what it opens from there", async () => {
    const [first, second] = await Promise.all([plain(200, () => 0.5, 30, SAMPLE_RATE), plain(16, () => 0.5, 30, SAMPLE_RATE)])
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const paths: Array<string | undefined> = []
    let origin: number | undefined
    const actionsOf = (after: number, at: number): ReadonlyArray<ScheduledAction> => {
      origin ??= at
      return 4 > after - origin && 4 <= at - origin ? [{ type: "switch", input: "input0", urlPath: "second" }] : []
    }
    const ended = encodeLive({
      ...options([async (_, urlPath) => {
        paths.push(urlPath)
        return feedOf(urlPath === "second" ? second : first, 2)
      }], push, stopping.signal),
      actionsOf,
      slate: greySlate()
    })
    await until(() => trackOf(pushed, "v0").length > 5, 90)
    stopping.abort()
    await ended
    await continuous(pushed)
    const frames = await framesOf(pushed)
    const switched = frames.findIndex(({ shown }) => shown === "backup")
    assert.deepStrictEqual(paths, [undefined, "second"])
    assert.strictEqual(switched, 4 * FPS, "the first path until the switch")
    assert.isTrue(frames.slice(switched).every(({ shown }) => shown === "backup"), "then the second, never the slate")
  })

  it("burns the text track's teletext captions into the rung that asks, from the page's header to the one that erases it", async () => {
    const media = await toned(10)
    using sender = new Input({ source: new BufferSource(media.bytes), formats: ALL_FORMATS })
    const first = await (await sender.getPrimaryVideoTrack())!.getFirstTimestamp()
    const [shown, erased] = [first + 2.3, first + 5.1]
    const bytes = subtitled(media.bytes, [
      { time: shown, units: [headerOf(0, 0x88, SUBTITLE), rowOf(0, 22, "\x0b\x0bBURNED IN\x0a\x0a")] },
      { time: erased, units: [headerOf(0, 0x88, SUBTITLE)] }
    ])
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const fontFile = (await promisify(execFile)("fc-match", ["--format=%{file}", "sans"])).stdout
    const burning = options([async () => feedOf({ bytes, seconds: media.seconds }, 2)], push, stopping.signal)
    const ended = encodeLive({
      ...burning,
      inputs: burning.inputs.map((input) => ({ ...input, textTrackPage: 888 })),
      renditions: [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 500_000 }), burnInCaptions: { fontFile, fontSize: 24, style: BURN_IN_STYLE } }, LADDER[1]!]
    })
    await until(() => trackOf(pushed, "v0").length > 4, 90)
    stopping.abort()
    await ended
    const lit: Array<number> = []
    using video = wholeTrackOf(pushed, "v0")
    for await (const sample of new VideoSampleSink((await video.getPrimaryVideoTrack())!).samples()) {
      const planes = new Uint8Array(sample.allocationSize())
      await sample.copyTo(planes)
      if (planes.subarray(0, sample.codedWidth * sample.codedHeight).some((luma) => luma > 150)) lit.push(sample.timestamp)
      sample.close()
    }
    assert.isNotEmpty(lit, "the caption drawn")
    assert.closeTo(lit[0]!, shown, 2 * FRAME_SECONDS, "from the page's header")
    assert.closeTo(lit.at(-1)! + FRAME_SECONDS, erased, 2 * FRAME_SECONDS, "to the header that erases it")
  })

  it("repeats a lost input's last picture for repeatFrameSeconds, then shows the slate", async () => {
    const media = await plain(200, () => 0.5, 6, SAMPLE_RATE)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    let opened = 0
    const ended = encodeLive({ ...options([async () => (opened++ === 0 ? feedOf(media, 2) : new Promise<Input>(() => undefined))], push, stopping.signal), repeatFrameSeconds: REPEAT_FRAME_SECONDS, slate: greySlate() })
    await until(() => trackOf(pushed, "v0").length > 6, 90)
    stopping.abort()
    await ended
    const frames = await framesOf(pushed)
    const slated = frames.findIndex(({ shown }) => shown === "slate")
    assert.strictEqual(slated, (6 + REPEAT_FRAME_SECONDS) * FPS, "the input's frames, then its last repeated for a second")
    assert.isTrue(frames.slice(slated).every(({ shown }) => shown === "slate"), "then the slate")
  })

  it("remixes a live audio rung by its matrix: a mono input's tone on the left channel alone", async () => {
    const media = await plain(16, () => 0.5, 8, SAMPLE_RATE)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({ ...options([async () => feedOf(media, 2)], push, stopping.signal), renditions: [LADDER[0]!, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 96_000 }), remix: [[1], [0]] }] })
    await until(() => trackOf(pushed, "a0").length > 3, 60)
    stopping.abort()
    await ended
    const aired = await peaksOf(pushed)
    const peaks = aired.slice(2).filter(({ t }) => t + AUDIO_FRAME_SECONDS <= aired[0]!.t + media.seconds + 1e-4)
    assert.isAbove(peaks.length, (media.seconds - 1) / AUDIO_FRAME_SECONDS, "the input's tone measured")
    assert.isTrue(peaks.every(({ channels }) => channels.length === 2), "two channels")
    assert.isTrue(peaks.every(({ channels }) => channels[0]! > 0.3 && channels[1]! < 0.01), "the tone left, silence right")
  })

  it("opens on the UTC epoch's grid under epoch locking, every segment timed and numbered by its whole multiple of the epoch", async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const started = SYSTEM_CLOCK.now() / 1000
    const ended = encodeLive({ ...options([async () => feedOf(media, 1)], push, stopping.signal), outputLocking: EPOCH_LOCKING })
    await until(() => trackOf(pushed, "v0").length > 4, 60)
    stopping.abort()
    await ended
    for (const track of ["v0", "a0"]) {
      const [init, ...segments] = trackOf(pushed, track)
      const names = segments.slice(0, -1).map(({ path }) => Number(path.split("/").at(-1)!.split(".")[0]))
      assert.deepStrictEqual(names, names.map((_, at) => names[0]! + at), `${track}: whole, consecutive multiples (${names.join()})`)
      assert.isTrue(names[0]! * SEGMENT_SECONDS >= started - SEGMENT_SECONDS && names[0]! * SEGMENT_SECONDS < started + 10, `${track}: the epoch the channel opened at`)
      const opens = await Promise.all(segments.slice(0, -1).map(async ({ bytes }) => (await firstPacketOf(init!.bytes, bytes)).timestamp))
      opens.forEach((open, at) => assert.closeTo(open, SEGMENT_SECONDS * names[at]!, track === "a0" ? AUDIO_FRAME_SECONDS : 1e-4, `${track}: on the epoch's grid`))
    }
  })

  it("writes an archive output as one MPEG-TS file per rollover, numbered on, each its video and audio for the rollover's seconds from a key frame", async () => {
    const media = await toned(24)
    const { push } = receiving()
    const stopping = new AbortController()
    const files = new Map<string, BufferTarget>()
    const archive: ArchiveOutput = {
      name: "archive",
      container: "archive",
      tracks: ["v0", "a0"],
      rolloverSeconds: 4,
      scte35Pid: TS_SCTE35_PID,
      teletextPid: NO_PASSTHROUGH,
      dvbSubtitlesPid: NO_PASSTHROUGH,
      timedMetadataPid: NO_PASSTHROUGH,
      m2ts: M2TS_DEFAULTS,
      targetOf: (path) => {
        const target = new BufferTarget()
        files.set(path, target)
        return target
      }
    }
    const ended = encodeLive({ ...options([async () => feedOf(media, 2)], push, stopping.signal), outputs: [archive] })
    await until(() => files.size > 4, 90)
    stopping.abort()
    await ended
    const slots = [...files.keys()].map((path) => Number(/^(\d+)\.ts$/.exec(path)![1]))
    assert.deepStrictEqual(slots, slots.map((_, at) => slots[0]! + at), "consecutive")
    const dir = mkdtempSync(join(tmpdir(), "archive-"))
    try {
      for (const [path, target] of [...files].slice(1, -1)) {
        const file = join(dir, path)
        writeFileSync(file, new Uint8Array(target.buffer!))
        const probed: { readonly format: { readonly duration: string }; readonly streams: ReadonlyArray<{ readonly codec_type: string; readonly codec_name: string }> } = JSON.parse((await promisify(execFile)("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name", "-of", "json", file])).stdout)
        assert.deepStrictEqual(probed.streams.map(({ codec_type, codec_name }) => (codec_type === "data" ? codec_name : codec_type)).toSorted(), ["audio", "scte_35", "video"], `${path}: its video, audio and SCTE-35`)
        assert.closeTo(Number(probed.format.duration), 4, 0.1, `${path}: the rollover's seconds`)
        const first = (await promisify(execFile)("ffprobe", ["-v", "error", "-select_streams", "v", "-read_intervals", "%+#1", "-show_entries", "frame=pict_type", "-of", "csv=p=0", file])).stdout.trim()
        assert.strictEqual(first, "I", `${path}: opens on a key frame`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("shows the blackout picture and silence from a Network End to a Network Start", async () => {
    const media = await toned(14)
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    let origin: number | undefined
    const network = (typeId: number): ScheduledAction => ({ type: "splice", command: "time_signal", id: typeId, out: false, duration: null, segmentation: { typeId, upid: { type: 0, bytes: new Uint8Array() } } })
    const actionsOf = (after: number, at: number): ReadonlyArray<ScheduledAction> => {
      origin ??= at
      const since = origin
      return ([[4, NETWORK_END], [8, NETWORK_START]] as const).filter(([time]) => time > after - since && time <= at - since).map(([, typeId]) => network(typeId))
    }
    const ended = encodeLive({ ...options([async () => feedOf(media, 2)], push, stopping.signal), actionsOf, blackout: greySlate() })
    await until(() => trackOf(pushed, "v0").length > 6, 90)
    stopping.abort()
    await ended
    const { frames } = await marksOf(pushed)
    const grey = frames.filter(({ luma }) => Math.abs(luma - GREY_LUMA) < 12).map(({ t }) => t - frames[0]!.t)
    assert.closeTo(grey[0]!, 4, 0.001, "from the Network End")
    assert.lengthOf(grey, 4 * FPS, "every frame to the Network Start")
    const inside = (await peaksOf(pushed)).filter(({ t }) => t - frames[0]!.t > 4.1 && t - frames[0]!.t < 7.9)
    assert.isNotEmpty(inside)
    assert.isTrue(inside.every(({ channels }) => channels[0]! < 0.01), "silent in the blackout")
  })
})

describe("MediaLive's multiplex and statmux", { timeout: 180_000 }, () => {
  const [muxRate, videoBitrate] = [2_000_000, 600_000]
  /** The MPTS one channel of each of `feeds` writes as its program of `programs`, its programs in order, and each one's video bits per second over it. */
  const multiplexed = async (feeds: ReadonlyArray<{ readonly bytes: Uint8Array; readonly seconds: number }>, programs: ReadonlyArray<MultiplexProgram>) => {
    const target = new BufferTarget()
    const multiplex = multiplexOf({
      ...MULTIPLEX_DEFAULTS,
      programs,
      muxRate,
      videoBitrate,
      codec: "avc",
      interval: SEGMENT_SECONDS,
      target
    })
    const stopping = new AbortController()
    const channels = multiplex.programs.map(({ statMux, targetOf }, at) => {
      const { push, pushed } = receiving()
      const output: MpegTsOutput = { name: `program${at}`, tracks: ["v0", "a0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH, m2ts: M2TS_DEFAULTS, targetOf }
      const ended = encodeLive({
        ...options([async () => feedOf(feeds[at]!, 1)], push, stopping.signal),
        renditions: [{ type: "video", codec: "avc", height: 144, quality: new Quality({ quantizer: 30 }), statMux }, LADDER[1]!],
        outputs: [output]
      })
      return { pushed, ended }
    })
    await until(() => channels.every(({ pushed }) => trackOf(pushed, "v0").length > 10), 60)
    stopping.abort()
    await Promise.all(channels.map(({ ended }) => ended))
    await multiplex.done
    const bytes = new Uint8Array(target.buffer!)
    const tables = tablesOf()
    readTables(tables, bytes)
    const ordered = [...tables.programs.values()].toSorted((a, b) => a.programNumber - b.programNumber)
    const shares = ordered.map(({ streams }) => {
      const video = streams.find(({ codec }) => codec === "avc")!.pid
      let packets = 0
      for (let at = 0; at < bytes.length; at += TS_PACKET) if (pidOf(bytes, at) === video) packets++
      return Math.round((packets * TS_PACKET * muxRate) / bytes.length)
    })
    return { bytes, programs: ordered, shares }
  }

  it("muxes two channels' programs into one MPTS, their video sharing one pool, the moving one given more of it", async () => {
    const { bytes, programs, shares } = await multiplexed([await remuxed(), await plain(16, () => 0, 30, SAMPLE_RATE)], [{ programNumber: 1, minBitrate: 1_000, maxBitrate: 550_000 }, { programNumber: 2, minBitrate: 1_000, maxBitrate: 550_000 }])
    assert.isAtMost(shares[0]! + shares[1]!, videoBitrate * 1.15, `the pool's ${videoBitrate} held over the run: ${shares.join(", ")}`)
    assert.isAbove(shares[0]!, shares[1]! * 2, `the moving program takes more: ${shares.join(", ")}`)
    assert.deepStrictEqual(programs.map(({ programNumber }) => programNumber), [1, 2])
    assert.strictEqual(new Set(programs.map(({ pmtPid }) => pmtPid)).size, 2)
    const pids = programs.flatMap(({ streams }) => streams.map(({ pid }) => pid))
    assert.lengthOf(pids, 6, "each PMT its own video, audio and SCTE-35")
    assert.strictEqual(new Set(pids).size, 6, "no PID shared")
    const dir = mkdtempSync(join(tmpdir(), "beeframe-mpts-"))
    try {
      writeFileSync(join(dir, "mpts.ts"), bytes)
      const probed: { readonly programs: ReadonlyArray<{ readonly program_num: number; readonly streams: ReadonlyArray<{ readonly codec_type: string }> }> } = JSON.parse((await promisify(execFile)("ffprobe", ["-v", "error", "-show_programs", "-of", "json", join(dir, "mpts.ts")])).stdout)
      assert.deepStrictEqual(probed.programs.map(({ program_num, streams }) => [program_num, streams.map(({ codec_type }) => codec_type).toSorted()]), [[1, ["audio", "data", "video"]], [2, ["audio", "data", "video"]]])
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it("holds a program no finer than its minQuantizer, its segments cut on the key frame interval while its quantizer holds: of two showing one picture, the bounded one spends well under the other", async () => {
    const feed = await remuxed()
    const { shares } = await multiplexed([feed, feed], [{ programNumber: 1, minBitrate: 0, maxBitrate: 550_000 }, { programNumber: 2, minBitrate: 0, maxBitrate: 550_000, minQuantizer: 40 }])
    assert.isBelow(shares[1]!, shares[0]! / 2, `the bounded program spends less: ${shares.join(", ")}`)
  })
})

describe("MediaLive's SMPTE 2110 output", { timeout: 120_000 }, () => {
  const format: St2110VideoFormat = { width: 256, height: 144, sampling: "YCbCr-4:2:2", depth: 10, exactFrameRate: { numerator: 25, denominator: 1 } }
  const st2110Output = (media: WritableStream<Uint8Array>): St2110Output => ({ name: "2110", container: "st2110", format, payloadType: ST2110_PAYLOAD_TYPE, mtu: ST2110_MTU, media, referenceClock: LOCAL_CLOCK })
  /** A host's datagram stream: what it was written, and whether it was closed or aborted. */
  const socketOf = (write: (datagram: Uint8Array) => Promise<void> | void) => {
    const ends: Array<"closed" | "aborted"> = []
    return { ends, media: new WritableStream<Uint8Array>({ write, close: () => void ends.push("closed"), abort: () => void ends.push("aborted") }) }
  }

  it("sends the picture on air as ST 2110-20: RFC 4175 packets in sequence, one 90 kHz timestamp a frame, each frame whole and packed as the SDP states", async () => {
    const datagrams: Array<Uint8Array> = []
    const { ends, media: socket } = socketOf((datagram) => void datagrams.push(datagram))
    const stopping = new AbortController()
    const errors: Array<string> = []
    const media = await plain(60, () => 0, 8, SAMPLE_RATE)
    const real = FilterAPI.create.bind(FilterAPI)
    const scalers: Array<string> = []
    FilterAPI.create = (...args: Parameters<typeof real>) => {
      const graph = String(args[0])
      if (graph.startsWith(`scale=${format.width}:${format.height}:out_color_matrix=bt709`)) scalers.push(graph)
      return real(...args)
    }
    try {
      const ended = encodeLive({
        ...options([async () => feedOf(media, 1)], receiving().push, stopping.signal),
        outputs: [st2110Output(socket)],
        onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
      })
      await until(() => datagrams.filter((datagram) => (datagram[1]! & 0x80) !== 0).length > 2 * FPS, 30)
      stopping.abort()
      await ended
    } finally {
      FilterAPI.create = real
    }
    assert.deepStrictEqual(errors, [])
    assert.lengthOf(scalers, 1, "one scaler for every picture of one size")
    assert.deepStrictEqual(ends, ["closed"])
    assert.isFalse(socket.locked, "the host's stream released")
    const sdp = buildSdp({ format, address: "239.0.0.1", port: 5004, payloadType: ST2110_PAYLOAD_TYPE })
    assert.include(sdp, `a=rtpmap:${ST2110_PAYLOAD_TYPE} raw/${ST2110_CLOCK_HZ}`)
    assert.match(sdp, /sampling=YCbCr-4:2:2; width=256; height=144; exactframerate=25(\/1)?; depth=10;/)
    const packets = datagrams.map((datagram) => {
      const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
      const lines: Array<{ readonly length: number; readonly row: number; readonly offset: number }> = []
      for (let at = 14, more = true; more; at += 6) {
        lines.push({ length: view.getUint16(at), row: view.getUint16(at + 2) & 0x7fff, offset: view.getUint16(at + 4) & 0x7fff })
        more = (view.getUint16(at + 4) & 0x8000) !== 0
      }
      return { version: datagram[0]! >> 6, marker: (datagram[1]! & 0x80) !== 0, payloadType: datagram[1]! & 0x7f, sequence: (view.getUint16(12) * 0x10000 + view.getUint16(2)) >>> 0, timestamp: view.getUint32(4), lines, data: datagram.subarray(14 + lines.length * 6) }
    })
    assert.isTrue(packets.every(({ payloadType, version }) => version === 2 && payloadType === ST2110_PAYLOAD_TYPE))
    assert.isTrue(packets.every(({ sequence }, at) => at === 0 || sequence === ((packets[at - 1]!.sequence + 1) >>> 0)), "every extended sequence number the one after the last")
    const frames = Map.groupBy(packets, ({ timestamp }) => timestamp)
    const stamps = [...frames.keys()]
    assert.isTrue(stamps.slice(1).every((stamp, at) => ((stamp - stamps[at]!) >>> 0) === ST2110_CLOCK_HZ / FPS), "one frame every 1/25 s at 90 kHz")
    const lineSize = lineSizeOf(format)
    for (const frame of [...frames.values()].slice(0, -1)) {
      assert.isTrue(frame.at(-1)!.marker && frame.slice(0, -1).every(({ marker }) => !marker), "the marker on each frame's last packet")
      const picture = new Uint8Array(frameSizeOf(format))
      let filled = 0
      for (const { data, lines } of frame) {
        let at = 0
        for (const { length, offset, row } of lines) {
          picture.set(data.subarray(at, at + length), row * lineSize + (offset / 2) * 5)
          at += length
          filled += length
        }
      }
      assert.strictEqual(filled, frameSizeOf(format), "every octet of the frame")
      const groups = Array.from({ length: picture.length / 5 }, (_, group) => picture.subarray(group * 5, group * 5 + 5))
      const samples = groups.map((group) => [(group[0]! << 2) | (group[1]! >> 6), ((group[1]! & 0x3f) << 4) | (group[2]! >> 4), ((group[2]! & 0xf) << 6) | (group[3]! >> 2), ((group[3]! & 0x3) << 8) | group[4]!])
      assert.isTrue(samples.every(([cb, y0, cr, y1]) => cb === 512 && cr === 512 && y0 === samples[0]![1] && y1 === samples[0]![1]), "the grey slate, neutral chroma and one luma")
    }
  })

  it("airs a SMPTE 2110 input another channel's ST 2110 output sends it, its picture on every segment", async () => {
    const pipe = new TransformStream<Uint8Array, Uint8Array>({}, undefined, { highWaterMark: Infinity })
    const sdp = buildSdp({ format, address: "239.0.0.1", port: 5004, payloadType: ST2110_PAYLOAD_TYPE, localMac: "00-11-22-33-44-55" })
    const [sending, reading] = [new AbortController(), new AbortController()]
    const errors: Array<string> = []
    const sent = encodeLive({
      ...options([async () => feedOf(await plain(60, () => 0, 30, SAMPLE_RATE), 1)], receiving().push, sending.signal),
      outputs: [st2110Output(pipe.writable)],
      outputBacklogBytes: 1000 * frameSizeOf(format),
      onOutputError: (output, error) => void errors.push(`${output}: ${error.message}`)
    })
    const { push, pushed } = receiving()
    const read = encodeLive({
      ...options([], push, reading.signal),
      inputs: [{ name: "2110", open: async () => ({ datagrams: pipe.readable, sdp }), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }]
    })
    await until(() => trackOf(pushed, "v0").length > 3, 60)
    assert.deepStrictEqual(errors, [])
    reading.abort()
    await read
    sending.abort()
    await sent
    const lumas: Array<number> = []
    using video = wholeTrackOf(pushed, "v0")
    for await (const sample of new VideoSampleSink((await video.getPrimaryVideoTrack())!).samples()) {
      const planes = new Uint8Array(sample.allocationSize())
      await sample.copyTo(planes)
      lumas.push(planes[(sample.codedHeight >> 1) * sample.codedWidth + (sample.codedWidth >> 1)]!)
      sample.close()
    }
    assert.isAbove(lumas.length, 2 * FPS)
    assert.isTrue(lumas.every((luma) => Math.abs(luma - 60) <= 4), `every frame the sender's grey: ${[...new Set(lumas)].join(", ")}`)
  })

  it("drops the output with OutputBehind once it holds outputBacklogBytes its stream has not taken, the channel carrying on", async () => {
    const { media: socket } = socketOf(() => new Promise<void>(() => undefined))
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const errors: Array<Error> = []
    const media = await plain(60, () => 0, 8, SAMPLE_RATE)
    const ended = encodeLive({
      ...options([async () => feedOf(media, 1)], push, stopping.signal),
      outputs: [st2110Output(socket)],
      outputBacklogBytes: 3 * frameSizeOf(format),
      onOutputError: (_, error) => void errors.push(error)
    })
    await until(() => errors.length > 0 && trackOf(pushed, "v0").length > 2, 30)
    stopping.abort()
    await ended
    assert.deepStrictEqual(errors.map((error) => error.constructor), [OutputBehind])
    assert.isFalse(socket.locked, "the host's stream released")
  })

  it("aborts the host's stream and releases it when the channel fails", async () => {
    const { ends, media: socket } = socketOf(() => undefined)
    const media = await plain(60, () => 0, 8, SAMPLE_RATE)
    const failed = await encodeLive({
      ...options([async () => feedOf(media, 1)], receiving(() => 500).push, new AbortController().signal),
      outputs: [st2110Output(socket)]
    }).then(() => undefined, (error: Error) => error)
    assert.instanceOf(failed, PushRefused)
    assert.deepStrictEqual(ends, ["aborted"])
    assert.isFalse(socket.locked, "the host's stream released")
  })
})

describe("an fMP4 input's events and the session's date", { timeout: 120_000 }, () => {
  it("carries an ID3 emsg a fragmented MP4 input sends as an ID3 emsg at its own time in the segment of every rung it falls in", async () => {
    const media = await languaged("und", 12, "mp4")
    const tagged = 2.5 * SEGMENT_SECONDS + 0.2
    const tag = id3Of("fragmented")
    const bytes = insertBoxesBeforeMoof(media.bytes, [emsgOf({ scheme: ID3_EMSG_SCHEME, id: 1, presentation: tagged, duration: 0, message: tag }, 90_000)])
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    let opened = 0
    const ended = encodeLive(options([async () => (opened++ === 0 ? new Input({ source: new ReadableStreamSource(pacedFeed(bytes, media.seconds, 2, () => true, true, READ_TIMEOUT_SECONDS, MONOTONIC_CLOCK)), formats: ALL_FORMATS }) : new Promise<Input>(() => undefined))], push, stopping.signal))
    await until(() => trackOf(pushed, "v0").length > 5, 60)
    stopping.abort()
    await ended
    for (const track of ["v0", "a0"]) {
      const carried = trackOf(pushed, track).slice(1).flatMap(({ bytes: segment }) => eventsIn(segment)).filter(({ scheme }) => scheme === ID3_EMSG_SCHEME)
      assert.lengthOf(carried, 1, `${track}: one ID3 emsg`)
      assert.deepStrictEqual([...carried[0]!.message], [...tag], `${track}: the tag, whole`)
      assert.closeTo(carried[0]!.presentation, tagged, 0.002, `${track}: at its own time`)
    }
  })

  it("names an unlocked channel's segments by the epoch milliseconds its wall clock states as it begins", async () => {
    const media = await remuxed()
    const { push, pushed } = receiving()
    const stopping = new AbortController()
    const ended = encodeLive({ ...options([async () => feedOf(media, 4)], push, stopping.signal), wall: { ...SYSTEM_CLOCK, now: () => 1_700_000_000_123 } })
    await until(() => trackOf(pushed, "v0").length > 2, 60)
    stopping.abort()
    await ended
    const segments = trackOf(pushed, "v0").slice(1)
    assert.deepStrictEqual(segments.map(({ path }) => /\/(\d+)-\d+\.cmfv$/.exec(path)?.[1]), segments.map(() => "1700000000123"))
  })
})
