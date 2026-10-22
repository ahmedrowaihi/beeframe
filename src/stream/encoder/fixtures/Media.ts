import {
  ALL_FORMATS,
  createAv1FilmGrainStateReader,
  AudioSample,
  type ClosedCaptionBytePair,
  AudioSampleSink,
  AudioSampleSource,
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  type InputTrack,
  FilePathSource,
  FilePathTarget,
  Input,
  Logging,
  Mp4OutputFormat,
  MpegTsOutputFormat,
  Output,
  Quality,
  readVideoSliceType,
  type VideoEncodingConfig,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource
} from "mediabunny"
import type { Json } from "beeframe/base/Json"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Codec, Decoder, Demuxer, Encoder, FF_ENCODER_PNG, FilterAPI, type Frame } from "node-av"
import { REPRODUCIBLE } from "../Coding.ts"
import { encode, type EncodeOptions, type MuxedRendition, type MxfRendition, type Rendition } from "../Encode.ts"
import { avFrameOf, BT709, filteredOnce, packedPlane } from "../Conversions.ts"

/** A file of the repository's assets. */
export const assetOf = (name: string) => fileURLToPath(new URL(`../../../../assets/${name}`, import.meta.url))

export const LONG = assetOf("long.mp4")

/** `check` run in a temporary directory, removed after it however it ends. */
export const withDir = async (check: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-encoder-"))
  try {
    await check(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Each rendition written to `<dir>/<name>.mp4`. */
export const mp4sIn = (dir: string) => ({ name }: { readonly name: string }) => new FilePathTarget(join(dir, `${name}.mp4`))

/** `encode` with one-second key frames, reproducible coding, no whole intervals and 170 seconds to finish, each overridable. */
export const encodedTo = <R extends Rendition | MuxedRendition | MxfRendition>(options: Pick<EncodeOptions<R>, "source" | "renditions" | "targetOf"> & Partial<EncodeOptions<R>>) =>
  encode({ keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(170_000), ...options })

/** A sans-serif font on this machine's disk, as fontconfig matches it. */
export const FONT = execFileSync("fc-match", ["--format=%{file}", "sans"]).toString()

/** The mean absolute difference of two pictures' samples, 0 to 255. */
export const meanDifference = (a: Uint8Array, b: Uint8Array) => a.reduce((sum, value, at) => sum + Math.abs(value - b[at]!), 0) / a.length

const refuse = (failed: boolean, message: string) => {
  if (failed) throw new Error(message)
}

/**
 * `write` run twice, the two files' bytes the same and x264 on the one thread `REPRODUCIBLE` fixes, then `check` over the
 * first, every encoder the fork chose a software one (ffmpeg names them `lib*`; `*_videotoolbox`, `*_nvenc`, `*_qsv` are
 * the hardware ones whose output varies per run). Both files are kept when they differ, since the digests alone do not
 * say what varied. `Logging.on` is process-wide, so its test runs alone (`concurrent: false`).
 */
export const writesSameBytes = (write: (file: string) => Promise<void>, check: (file: string) => Promise<void>) =>
  withDir(async (dir) => {
    const chosen: Array<string> = []
    const stop = Logging.on("info", (args) => {
      const line = args.join(" ")
      if (line.startsWith("Encoding ")) chosen.push(line)
    })
    try {
      const digest = async (name: string) => {
        await write(join(dir, name))
        return createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")
      }
      const [first, second] = [await digest("a.mp4"), await digest("b.mp4")]
      const kept = first === second ? undefined : mkdtempSync(join(tmpdir(), "beeframe-determinism-kept-"))
      if (kept !== undefined) for (const name of ["a.mp4", "b.mp4"]) cpSync(join(dir, name), join(kept, name))
      refuse(first !== second, `a file that differs per encode cannot be cached or compared across machines; both encodes kept in ${kept}`)
      refuse(!readFileSync(join(dir, "a.mp4")).toString("latin1").includes(" threads=1 "), "x264 on the one thread REPRODUCIBLE fixes, not the machine's cores")
      await check(join(dir, "a.mp4"))
      refuse(chosen.length === 0, "the fork states which encoder it chose; a reworded line would disarm this silently")
      refuse(!chosen.every((line) => line.includes(" with lib")), chosen.join("; "))
    } finally {
      stop()
    }
  })

/** ffprobe's `-of json` over `file` with `args`, parsed; the caller states the shape of the entries it asked for. */
export const ffprobeJson = (file: string, args: ReadonlyArray<string>): Json =>
  JSON.parse(execFileSync("ffprobe", ["-v", "error", ...args, "-of", "json", file], { maxBuffer: 64 << 20 }).toString())

const inputOf = (file: string) => {
  return new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
}

const videoTrackOf = async (input: Input) => {
  const track = await input.getPrimaryVideoTrack()
  if (track === null) throw new Error("no video track")
  return track
}

/** A file's primary video: its stream facts, each read by the fork, and the format its first frame decodes to. */
export const videoOf = async (file: string) => {
  using input = inputOf(file)
  const track = await videoTrackOf(input)
  const start = await track.getFirstTimestamp()
  const stats = await track.computePacketStats()
  const config = await track.getDecoderConfig()
  using first = await new VideoSampleSink(track).getSample(start)
  return {
    codec: await track.getCodec(),
    codecString: await track.getCodecParameterString(),
    width: await track.getDisplayWidth(),
    height: await track.getDisplayHeight(),
    start,
    duration: (await track.computeDuration()) - start,
    frames: stats.packetCount,
    bitrate: stats.averageBitrate,
    colorSpace: await track.getColorSpace(),
    hdrStaticMetadata: config?.hdrStaticMetadata,
    format: first?.format
  }
}

/**
 * A file's primary audio, read by the fork. The fork times an edit list's skipped priming before 0 and still yields it,
 * so the presented start is the first timestamp at or after 0, as an MP4 presentation's is.
 */
export const audioOf = async (file: string) => {
  using input = inputOf(file)
  const track = await input.getPrimaryAudioTrack()
  if (track === null) throw new Error("no audio track")
  const start = Math.max(0, await track.getFirstTimestamp())
  return {
    codec: await track.getCodec(),
    channels: await track.getNumberOfChannels(),
    sampleRate: await track.getSampleRate(),
    start,
    duration: (await track.computeDuration()) - start
  }
}

/** Each video packet of a file in decode order. */
export const packetsOf = async (file: string) => {
  using input = inputOf(file)
  const track = await videoTrackOf(input)
  const packets: Array<{ readonly timestamp: number; readonly decodeTimestamp: number }> = []
  for await (const packet of new EncodedPacketSink(track).packets()) packets.push({ timestamp: packet.timestamp, decodeTimestamp: packet.decodeTimestamp })
  return packets
}

/** The loudest sample of a file's audio from `from` seconds, in dB of full scale: `-Infinity` for digital silence. */
export const peakDbFrom = async (file: string, from: number) => {
  using input = inputOf(file)
  const track = await input.getPrimaryAudioTrack()
  if (track === null) throw new Error("no audio track")
  let peak = 0
  for await (const sample of new AudioSampleSink(track).samples(from)) {
    using held = sample
    for (let planeIndex = 0; planeIndex < held.numberOfChannels; planeIndex++) {
      const plane = new Float32Array(held.numberOfFrames)
      held.copyTo(plane, { planeIndex, format: "f32-planar" })
      for (const value of plane) peak = Math.max(peak, Math.abs(value))
    }
  }
  return 20 * Math.log10(peak)
}

const BYTES_PER_PIXEL = { gray: 1, gray10le: 2, rgb24: 3, rgb48le: 6 } as const

/** One picture after a graph: its first plane, rows packed, and the time of the frame it came from. */
export interface Picture {
  readonly width: number
  readonly height: number
  readonly timestamp: number
  readonly data: Uint8Array
}

const packed = (frame: Frame, format: keyof typeof BYTES_PER_PIXEL, timestamp: number): Picture =>
  ({ width: frame.width, height: frame.height, timestamp, data: packedPlane(frame, 0, frame.width * BYTES_PER_PIXEL[format], frame.height) })

const filtered = async function*(frames: AsyncIterable<VideoSample | null>, graph: string, format: keyof typeof BYTES_PER_PIXEL): AsyncGenerator<Picture> {
  using filter = FilterAPI.create(`${graph === "" ? "" : `${graph},`}format=${format}`, {})
  const times: Array<number> = []
  const out = function*(pictures: ReadonlyArray<Frame>) {
    for (const picture of pictures) {
      using held = picture
      yield packed(held, format, Number(held.pts) / 1_000_000)
      times.shift()
    }
  }
  for await (const sample of frames) {
    if (sample === null) throw new Error("no frame there")
    using held = sample
    times.push(held.timestamp)
    using frame = await avFrameOf(held)
    yield* out(await filter.processAll(frame))
  }
  yield* out(await filter.processAll(null))
}

/** Every picture of a file's video from `from` to `to` seconds, through `graph` into `format`. */
export const picturesOf = async function*(file: string, options: { readonly graph: string; readonly format: keyof typeof BYTES_PER_PIXEL; readonly from?: number; readonly to?: number }) {
  using input = inputOf(file)
  yield* filtered(new VideoSampleSink(await videoTrackOf(input)).samples(options.from, options.to), options.graph, options.format)
}

/** The picture shown at `seconds`, the frame that opened at or before it, as packed RGB after `graph`. */
export const rgbAt = async (file: string, seconds: number, graph = ""): Promise<Picture> => {
  using input = inputOf(file)
  for await (const picture of filtered(new VideoSampleSink(await videoTrackOf(input)).samplesAtTimestamps([seconds]), graph, "rgb24")) return picture
  throw new Error(`no picture at ${seconds}`)
}

/** An image file's codec and its picture as packed RGB after `graph`, decoded by node-av. */
export const decodedImageOf = async (bytes: Uint8Array, graph = "") => {
  await using demuxer = await Demuxer.open(Buffer.from(bytes))
  const stream = demuxer.video()
  if (stream === undefined) throw new Error("no picture in the image")
  using decoder = await Decoder.create(stream)
  for await (const frame of decoder.frames(demuxer.packets(stream.index))) {
    if (frame === null) break
    using held = frame
    using picture = await filteredOnce(held, `${graph === "" ? "" : `${graph},`}format=rgb24`)
    return { codec: Codec.findDecoder(stream.codecpar.codecId)?.name, ...packed(picture, "rgb24", 0) }
  }
  throw new Error("the image decoded to nothing")
}

/** A PNG of one RGB colour, written by node-av's PNG encoder. */
export const pngOf = async (width: number, height: number, [r, g, b]: readonly [number, number, number]) => {
  const rgba = new Uint8Array(width * height * 4).map((_, at) => [r, g, b, 255][at % 4]!)
  using sample = new VideoSample(rgba, { format: "RGBA", codedWidth: width, codedHeight: height, timestamp: 0 })
  using frame = await avFrameOf(sample)
  using encoder = await Encoder.create(FF_ENCODER_PNG)
  const [packet] = [...(await encoder.encodeAll(frame)), ...(await encoder.encodeAll(null))]
  if (packet?.data == null) throw new Error("the PNG encoder wrote nothing")
  using held = packet
  return new Uint8Array(held.data!)
}

/** The planes a painter fills: 4:2:0, 8 bits or 10 in 16. */
export interface Planes {
  readonly y: Uint8Array | Uint16Array
  readonly u: Uint8Array | Uint16Array
  readonly v: Uint8Array | Uint16Array
  readonly width: number
  readonly height: number
  /** 2 for 10-bit planes: a painter's 8-bit value shifted up. */
  readonly shift: number
}

export type Painter = (planes: Planes, frame: number) => void

/** BT.709 limited range of an RGB colour. */
const yuvOf = ([r, g, b]: readonly [number, number, number]) => {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
  return [Math.round(16 + (219 * y) / 255), Math.round(128 + (224 * (b - y)) / (1.8556 * 255)), Math.round(128 + (224 * (r - y)) / (1.5748 * 255))] as const
}

/** One colour on every frame. */
export const solid = (rgb: readonly [number, number, number]): Painter => {
  const [y, u, v] = yuvOf(rgb)
  return (planes) => {
    planes.y.fill(y! << planes.shift)
    planes.u.fill(u! << planes.shift)
    planes.v.fill(v! << planes.shift)
  }
}

const hash = (x: number, y: number, seed: number) => {
  let h = Math.imul(x, 374_761_393) + Math.imul(y, 668_265_263) + Math.imul(seed, 0x27d4_eb2d)
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177)
  return (h ^ (h >>> 16)) >>> 0
}

/**
 * Moving detail: blocks of seeded noise and a diagonal ramp scrolling `speed` pixels a frame right and down, with
 * chroma that moves with them, so every part of every frame differs from the one before.
 */
export const moving = (seed: number, speed = 2): Painter => (planes, frame) => {
  const { height, shift, u, v, width, y } = planes
  const offset = frame * speed
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const x = col - offset
      const z = row - offset
      y[row * width + col] = (40 + (hash(x >> 3, z >> 3, seed) % 120) + ((x + z) & 63)) << shift
    }
  }
  const half = width >> 1
  for (let row = 0; row < height >> 1; row++) {
    for (let col = 0; col < half; col++) {
      const tone = hash((col - (offset >> 1)) >> 2, (row - (offset >> 1)) >> 2, seed + 1)
      u[row * half + col] = (96 + (tone % 64)) << shift
      v[row * half + col] = (96 + ((tone >>> 8) % 64)) << shift
    }
  }
}

/**
 * A test card as `testsrc2` draws one: smooth colour gradients drifting under solid boxes, each moving on a path of its
 * own, sharp-edged over the soft ground.
 */
export const card = (seed: number): Painter => (planes, frame) => {
  const { height, shift, u, v, width, y } = planes
  const boxes = Array.from({ length: 6 }, (_, at) => {
    const size = Math.floor(width / 10) + (hash(at, 0, seed) % Math.floor(width / 8))
    const [dx, dy] = [(hash(at, 1, seed) % 9) - 4, (hash(at, 2, seed) % 7) - 3]
    return {
      left: (((hash(at, 3, seed) % width) + dx * frame) % width + width) % width,
      top: (((hash(at, 4, seed) % height) + dy * frame) % height + height) % height,
      size,
      tone: [30 + (hash(at, 5, seed) % 200), 64 + (hash(at, 6, seed) % 128), 64 + (hash(at, 7, seed) % 128)] as const
    }
  })
  const over = [...boxes].reverse()
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) y[row * width + col] = (40 + Math.floor((150 * (col + row + 3 * frame)) / (width + height)) % 160) << shift
    for (const { left, size, top, tone } of over) if (row >= top && row < top + size) y.fill(tone[0] << shift, row * width + left, row * width + Math.min(width, left + size))
  }
  const half = width >> 1
  for (let row = 0; row < height >> 1; row++) {
    for (let col = 0; col < half; col++) {
      u[row * half + col] = (64 + Math.floor((128 * col) / half + frame) % 128) << shift
      v[row * half + col] = (64 + Math.floor((128 * row) / (height >> 1) + 2 * frame) % 128) << shift
    }
    for (const { left, size, top, tone } of over) {
      if (2 * row < top || 2 * row >= top + size) continue
      const [from, to] = [row * half + Math.ceil(left / 2), row * half + Math.min(half, Math.ceil((left + size) / 2))]
      u.fill(tone[1] << shift, from, to)
      v.fill(tone[2] << shift, from, to)
    }
  }
}

/** Vertical colour bars, still. */
export const bars = (): Painter => {
  const colours = ([[192, 192, 192], [192, 192, 0], [0, 192, 192], [0, 192, 0], [192, 0, 192], [192, 0, 0], [0, 0, 192]] as const).map(yuvOf)
  return (planes) => {
    const { height, shift, u, v, width, y } = planes
    const barOf = (col: number, of: number) => colours[Math.floor((col * colours.length) / of)]!
    for (let row = 0; row < height; row++) for (let col = 0; col < width; col++) y[row * width + col] = barOf(col, width)[0] << shift
    const half = width >> 1
    for (let row = 0; row < height >> 1; row++) {
      for (let col = 0; col < half; col++) {
        u[row * half + col] = barOf(col, half)[1] << shift
        v[row * half + col] = barOf(col, half)[2] << shift
      }
    }
  }
}

/**
 * `painter`'s picture with seeded per-pixel luma noise of ±`amplitude`, new on every frame. The hash's remainder is
 * taken by division: V8 takes `%` of a uint32 past 2^31 by a divisor it cannot fold through fmod, twenty times slower.
 */
export const noisy = (painter: Painter, amplitude: number, seed: number): Painter => (planes, frame) => {
  painter(planes, frame)
  const { shift, y } = planes
  const max = (255 << shift) | ((1 << shift) - 1)
  const span = 2 * amplitude + 1
  for (let at = 0; at < y.length; at++) {
    const noise = hash(at, frame, seed)
    const value = y[at]! + ((noise - Math.floor(noise / span) * span - amplitude) << shift)
    y[at] = Math.max(0, Math.min(max, value))
  }
}

/** Each painter for its number of frames, one after another, each shot counting its frames from 0. */
export const shots = (each: ReadonlyArray<readonly [Painter, number]>): Painter => (planes, frame) => {
  let start = 0
  for (const [painter, frames] of each) {
    if (frame < start + frames) return painter(planes, frame - start)
    start += frames
  }
  each.at(-1)![0](planes, frame - start + each.at(-1)![1])
}

/**
 * Two fields of `painter` woven into each frame, top first: frame `n`'s even rows are its picture at field `2n`, its odd
 * rows at `2n + 1`, as a 60-field camera's interlaced frames are.
 */
export const woven = (painter: Painter): Painter => {
  let scratch: Planes | undefined
  return (planes, frame) => {
    scratch ??= { ...planes, y: planes.y.slice(), u: planes.u.slice(), v: planes.v.slice() }
    painter(planes, 2 * frame)
    painter(scratch, 2 * frame + 1)
    for (const plane of ["y", "u", "v"] as const) {
      const width = plane === "y" ? planes.width : planes.width >> 1
      const rows = planes[plane].length / width
      for (let row = 1; row < rows; row += 2) planes[plane].set(scratch[plane].subarray(row * width, (row + 1) * width), row * width)
    }
  }
}

/** `painter`'s picture at a `factor`th of the size, each of its pixels drawn `factor` wide and high: less detail at the same motion. */
export const enlarged = (painter: Painter, factor: number): Painter => {
  let small: Planes | undefined
  return (planes, frame) => {
    const width = planes.width / factor
    const height = planes.height / factor
    small ??= { width, height, shift: planes.shift, y: planes.y.slice(0, width * height), u: planes.u.slice(0, (width * height) / 4), v: planes.v.slice(0, (width * height) / 4) }
    painter(small, frame)
    for (const plane of ["y", "u", "v"] as const) {
      const [to, from] = plane === "y" ? [planes.width, width] : [planes.width >> 1, width >> 1]
      const rows = planes[plane].length / to
      for (let row = 0; row < rows; row++) for (let col = 0; col < to; col++) planes[plane][row * to + col] = small[plane][Math.floor(row / factor) * from + Math.floor(col / factor)]!
    }
  }
}

export interface Written {
  readonly width: number
  readonly height: number
  readonly frames: number
  /** Frames a second; 30000/1001 is `30000 / 1001`. */
  readonly frameRate: number
  readonly paint: Painter
  readonly codec: "avc" | "hevc"
  readonly bitDepth?: 8 | 10
  readonly quality: Quality
  readonly keyFrameInterval: number
  readonly encoderControls?: VideoEncodingConfig["encoderControls"]
  /** Seconds before the first frame's timestamp, as `setpts=PTS+<late>/TB` writes it. */
  readonly videoLate: number
  /** A sine at `frequency` on every channel, from 0 for `seconds`. */
  readonly tone?: { readonly frequency: number; readonly sampleRate: number; readonly channels: number; readonly seconds: number; readonly quality: Quality }
  /** MPEG-TS, as a contribution feed is carried, or MP4. */
  readonly container: "mp4" | "mpegts"
  /** The CEA-608 pairs each frame carries in its SEI, as a broadcast encoder writes them on every frame. */
  readonly captions?: (frame: number) => ReadonlyArray<ClosedCaptionBytePair>
  /** Degrees clockwise the track's `tkhd` matrix turns the coded picture to display it, as a phone's portrait video states. */
  readonly rotation?: 0 | 90 | 180 | 270
}

/** The fork clamps a quantizer of 0 to 1, so a lossless picture is asked of each encoder by its own option. */
const LOSSLESS_PARAMS = { avc: { "x264-params": "qp=0" }, hevc: { "x265-params": "lossless=1" } } as const

/** What a source states unless it says otherwise: lossless AVC in MP4, a key frame every 2 s, starting at 0. */
export const LOSSLESS = { codec: "avc", quality: new Quality({ quantizer: 0 }), keyFrameInterval: 2, videoLate: 0, container: "mp4" } as const

/** A video painted frame by frame, written by the fork's encoders to an mp4 at `file`. */
export const writeVideo = async (file: string, options: Written) => {
  const { height, width } = options
  const deep = options.bitDepth === 10
  const bytes = new (deep ? Uint16Array : Uint8Array)((width * height * 3) / 2)
  const planes: Planes = { y: bytes.subarray(0, width * height), u: bytes.subarray(width * height, (width * height * 5) / 4), v: bytes.subarray((width * height * 5) / 4), width, height, shift: deep ? 2 : 0 }
  const output = new Output({ format: options.container === "mpegts" ? new MpegTsOutputFormat() : new Mp4OutputFormat(), target: new FilePathTarget(file) })
  const config: VideoEncodingConfig = {
    codec: options.codec,
    quality: options.quality,
    keyFrameInterval: options.keyFrameInterval,
    hardwareAcceleration: REPRODUCIBLE,
    colorSpace: BT709
  }
  if (options.bitDepth !== undefined) config.bitDepth = options.bitDepth
  const lossless = options.quality === LOSSLESS.quality ? LOSSLESS_PARAMS[options.codec] : {}
  const controls = options.encoderControls === undefined ? {} : options.encoderControls
  config.encoderControls = { ...controls, options: { ...lossless, ...controls.options } }
  const video = new VideoSampleSource(config)
  output.addVideoTrack(video, { frameRate: options.frameRate, rotation: options.rotation === undefined ? 0 : options.rotation })
  const tone = options.tone
  const audio = tone === undefined ? undefined : new AudioSampleSource({ codec: "aac", quality: tone.quality })
  if (audio !== undefined) output.addAudioTrack(audio)
  await output.start()
  for (let frame = 0; frame < options.frames; frame++) {
    options.paint(planes, frame)
    using sample = new VideoSample(new Uint8Array(bytes.buffer), {
      format: deep ? "I420P10" : "I420",
      codedWidth: width,
      codedHeight: height,
      timestamp: options.videoLate + frame / options.frameRate,
      duration: 1 / options.frameRate,
      colorSpace: BT709
    })
    if (options.captions !== undefined) sample.setClosedCaptions([...options.captions(frame)])
    await video.add(sample)
  }
  if (audio !== undefined && tone !== undefined) {
    const length = Math.round(tone.seconds * tone.sampleRate)
    const wave = Float32Array.from({ length }, (_, at) => 0.5 * Math.sin((2 * Math.PI * tone.frequency * at) / tone.sampleRate))
    const data = new Float32Array(length * tone.channels)
    for (let channel = 0; channel < tone.channels; channel++) data.set(wave, channel * length)
    using sample = new AudioSample({ data, format: "f32-planar", numberOfChannels: tone.channels, sampleRate: tone.sampleRate, timestamp: 0 })
    await audio.add(sample)
  }
  await output.finalize()
  return file
}

/**
 * Each picture of an AVC or HEVC file in presentation order: whether it is a sync sample, and whether its slices are
 * intra, as the fork reads them from the slice header.
 */
export const pictureTypesOf = async (file: string) => {
  using input = inputOf(file)
  const track = await videoTrackOf(input)
  const codec = await track.getCodec()
  const config = await track.getDecoderConfig()
  if ((codec !== "avc" && codec !== "hevc") || config === null) throw new Error(`no slice types in ${codec}`)
  const pictures: Array<{ readonly time: number; readonly key: boolean; readonly intra: boolean }> = []
  for await (const packet of new EncodedPacketSink(track).packets()) pictures.push({ time: packet.timestamp, key: packet.type === "key", intra: readVideoSliceType(packet.data, config, codec) === "i" })
  return pictures.sort((a, b) => a.time - b.time)
}

/** Whether any frame of an AV1 file signals film grain, every packet read in decode order by the fork. */
export const filmGrainSignalled = async (file: string) => {
  using input = inputOf(file)
  const track = await videoTrackOf(input)
  const reader = createAv1FilmGrainStateReader((await track.getDecoderConfig())?.description)
  let present = false
  for await (const packet of new EncodedPacketSink(track).packets()) present = reader.read(packet.data)?.filmGrainParamsPresent === true || present
  return present
}

/**
 * How many pictures of a file comb and how many do not: a combed picture's lines differ more from their neighbours in
 * the other field than from those two lines away in their own, as two fields of different instants do where it moves.
 */
export const combedOf = async (file: string) => {
  let interlaced = 0
  let progressive = 0
  for await (const { data, height, width } of picturesOf(file, { graph: "", format: "gray" })) {
    let across = 0
    let within = 0
    for (let at = 2 * width; at < (height - 2) * width; at++) {
      const twice = 2 * data[at]!
      across += Math.abs(twice - data[at - width]! - data[at + width]!)
      within += Math.abs(twice - data[at - 2 * width]! - data[at + 2 * width]!)
    }
    if (across > within) interlaced++
    else progressive++
  }
  return { interlaced, progressive }
}

/** The mean absolute luma difference of each picture from the one before, from `from` to `to` seconds: 0 where nothing moves. */
export const motionOf = async (file: string, from: number, to: number) => {
  const changes: Array<number> = []
  let before: Uint8Array | undefined
  for await (const { data } of picturesOf(file, { graph: "", format: "gray", from, to })) {
    if (before !== undefined) changes.push(data.reduce((sum, value, at) => sum + Math.abs(value - before![at]!), 0) / data.length)
    before = data
  }
  return changes
}

/**
 * Grey squares of seeded levels, `block` pixels a side, scrolling `speed` pixels a frame right and down: moving detail
 * whose every edge is horizontal or vertical, as testsrc2's are, so a scaler's kernel and the encode change it little.
 */
export const tiles = (seed: number, speed: number, block: number): Painter => (planes, frame) => {
  const { height, shift, u, v, width, y } = planes
  const offset = frame * speed
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) y[row * width + col] = (40 + (hash(Math.floor((col - offset) / block), Math.floor((row - offset) / block), seed) % 11) * 16) << shift
  }
  u.fill(128 << shift)
  v.fill(128 << shift)
}

/**
 * Seeded noise blocks `block` pixels a side scrolling under a zone plate whose centre sweeps and whose rings shift phase each frame, chroma
 * waving across it: motion no single vector predicts, as testsrc2's rotating and colour-cycling parts are.
 */
export const rings = (seed: number, block: number): Painter => (planes, frame) => {
  const { height, shift, u, v, width, y } = planes
  const cx = (width / 2) * (1 + Math.sin(frame / 20))
  const cy = (height / 2) * (1 + Math.cos(frame / 27))
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const r = ((col - cx) ** 2 + (row - cy) ** 2) / (width * 4)
      y[row * width + col] = (60 + (hash(Math.floor((col + 2 * frame) / block), Math.floor((row + frame) / block), seed) % 64) + Math.round(48 * Math.cos(r - frame / 4))) << shift
    }
  }
  const half = width >> 1
  for (let row = 0; row < height >> 1; row++) {
    for (let col = 0; col < half; col++) {
      const wave = Math.round(40 * Math.sin((col + row) / 9 + frame / 6))
      u[row * half + col] = (128 + wave) << shift
      v[row * half + col] = (128 - wave) << shift
    }
  }
}

/** The VMAF threads a test scores with: tests of a file run concurrently, so each takes few. */
export const VMAF_TEST_THREADS = 2

/**
 * Each track's packets added in its own order, the tracks interleaved by timestamp as a live feed carries them: the
 * muxer writes a track that runs ahead without waiting for one not yet fed.
 */
export const fedInterleaved = async (tracks: ReadonlyArray<ReadonlyArray<{ readonly packet: EncodedPacket; readonly add: () => Promise<void> }>>) => {
  const heads = tracks.map(() => 0)
  while (true) {
    const next = tracks.reduce<number | undefined>((best, track, at) => (heads[at]! < track.length && (best === undefined || track[heads[at]!]!.packet.timestamp < tracks[best]![heads[best]!]!.packet.timestamp) ? at : best), undefined)
    if (next === undefined) return
    const head = heads[next]!
    heads[next] = head + 1
    await tracks[next]![head]!.add()
  }
}

/** MPEG-TS `bytes` from its first video key frame at or past `seconds`, every packet at its own timestamp: the feed a pipeline started later joins. */
export const joinedAt = async (bytes: Uint8Array, seconds: number) => {
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const target = new BufferTarget()
  const output = new Output({ format: new MpegTsOutputFormat(), target })
  const packetsOf = async (track: InputTrack) => {
    const kept = []
    for await (const packet of new EncodedPacketSink(track).packets()) if (packet.timestamp >= seconds && (kept.length > 0 || packet.type === "key")) kept.push(packet)
    return kept
  }
  const video = (await input.getPrimaryVideoTrack())!
  const videoOut = new EncodedVideoPacketSource((await video.getCodec())!)
  output.addVideoTrack(videoOut)
  const audio = await input.getPrimaryAudioTrack()
  const sounds = audio === null ? [] : await packetsOf(audio)
  const audioOut = audio === null || sounds.length === 0 ? undefined : new EncodedAudioPacketSource((await audio.getCodec())!)
  if (audioOut !== undefined) output.addAudioTrack(audioOut)
  await output.start()
  const pictures = await packetsOf(video)
  const videoConfig = (await video.getDecoderConfig())!
  const audioConfig = audio === null ? undefined : await audio.getDecoderConfig()
  await fedInterleaved([
    pictures.map((packet, at) => ({ packet, add: () => videoOut.add(packet, at === 0 ? { decoderConfig: videoConfig } : undefined) })),
    audioOut === undefined ? [] : sounds.map((packet, at) => ({ packet, add: () => audioOut.add(packet, at === 0 && audioConfig !== null ? { decoderConfig: audioConfig } : undefined) }))
  ])
  await output.finalize()
  return new Uint8Array(target.buffer!)
}
