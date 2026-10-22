import {
  AudioSample,
  AudioSampleSource,
  FilePathTarget,
  Mp4OutputFormat,
  Output,
  Quality,
  type VideoEncodingConfig,
  VideoSample,
  VideoSampleSource
} from "mediabunny"
import { REPRODUCIBLE, reproducibleControlsOf, type VideoCodec } from "./Coding.ts"
import { CREATION_TIME } from "./Conversions.ts"
import { BT709 } from "./Picture.ts"

const FPS = 25
/** One second divides every allowed segment length, so a source packaged without encoding cuts on its key frames. */
const GOP_SECONDS = 1
const VFR_BLOCK_SECONDS = 2
const SAMPLE_RATE = 48_000
const CUTS = [0, 13.4, 27.72, 41.08, 52.6]
const TINTS = [[0, 0], [40, -30], [-35, 25], [20, 45], [-45, -20]] as const

type Planes = { y: Uint8Array | Uint16Array; u: Uint8Array | Uint16Array; v: Uint8Array | Uint16Array; shift: number }
type Painter = (planes: Planes, width: number, height: number, frame: number) => void

interface Definition {
  readonly width: number
  readonly height: number
  readonly seconds: number
  readonly video: VideoEncodingConfig & { readonly codec: VideoCodec; readonly colorSpace: NonNullable<VideoEncodingConfig["colorSpace"]> }
  readonly keep: (frame: number) => boolean
  readonly paint: () => Painter
}

const COSINE = Int16Array.from({ length: 1024 }, (_, i) => Math.round(48 * Math.cos((i / 1024) * 2 * Math.PI)))

const hash = (x: number, y: number, seed: number) => {
  let h = Math.imul(x, 374_761_393) + Math.imul(y, 668_265_263) + seed
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177)
  return (h ^ (h >>> 16)) & 15
}

const triangle = (frame: number, span: number) => {
  const at = frame % (2 * span)
  return at < span ? at : 2 * span - at
}

/** Scrolling noise under a moving zone plate, with hard cuts that change every parameter. */
const scenes = (): Painter => (planes, width, height, frame) => {
  const scene = CUTS.findLastIndex((cut) => cut <= frame / FPS)
  const seed = Math.imul(scene + 1, 0x9e37_79b1)
  const ox = frame * (scene % 2 === 0 ? 3 : -2)
  const oy = frame * (scene - 2)
  const cx = triangle(frame * (scene + 2), width)
  const cy = triangle(frame * 3, height)
  const base = 60 + scene * 25
  const [tu, tv] = TINTS[scene]!
  const { shift, u, v, y } = planes
  for (let row = 0; row < height; row++) {
    const dy = row - cy
    for (let col = 0; col < width; col++) {
      const dx = col - cx
      const ring = COSINE[(((dx * dx + dy * dy) * (scene + 1)) >> 6) + frame * 16 & 1023]!
      y[row * width + col] = (base + hash((col + ox) >> 2, (row + oy) >> 2, seed) + ring) << shift
    }
  }
  const half = width >> 1
  for (let row = 0; row < height >> 1; row++) {
    for (let col = 0; col < half; col++) {
      const wave = ((col + row + frame) >> 3 & 15) - 8
      u[row * half + col] = (128 + tu + wave) << shift
      v[row * half + col] = (128 + tv - wave) << shift
    }
  }
}

const PAN = 2
const MANDELBROT_ITERATIONS = 256

/** An escape-time map rendered once at 4K plus the pan, then panned and colour-cycled per frame. */
const mandelbrot = (seconds: number) => (): Painter => {
  const mapWidth = 3840 + PAN * seconds * FPS
  const mapHeight = 2160
  const map = new Uint8Array(mapWidth * mapHeight)
  const step = 0.012 / mapHeight
  for (let row = 0; row < mapHeight; row++) {
    const ci = 0.1127 + (row - mapHeight / 2) * step
    for (let col = 0; col < mapWidth; col++) {
      const cr = -0.7453 + (col - 2400) * step
      let zr = 0
      let zi = 0
      let n = 0
      while (n < MANDELBROT_ITERATIONS && zr * zr + zi * zi < 4) {
        const next = zr * zr - zi * zi + cr
        zi = 2 * zr * zi + ci
        zr = next
        n++
      }
      map[row * mapWidth + col] = n === MANDELBROT_ITERATIONS ? 0 : n * 7
    }
  }
  return (planes, width, height, frame) => {
    const offset = frame * PAN
    const { u, v, y } = planes
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) y[row * width + col] = 16 + triangle(map[row * mapWidth + col + offset]! + frame * 3, 110) * 2
    }
    const half = width >> 1
    for (let row = 0; row < height >> 1; row++) {
      for (let col = 0; col < half; col++) {
        const n = map[2 * row * mapWidth + 2 * col + offset]!
        u[row * half + col] = 128 + triangle(n + frame, 64) - 32
        v[row * half + col] = 128 + triangle(n * 2 + 40, 64) - 32
      }
    }
  }
}

const BT2020 = { primaries: "bt2020", matrix: "bt2020-ncl", fullRange: false } as const

const sdr = { colorSpace: BT709 } as const
const MEDIUM = new Quality("medium")
const common = { quality: MEDIUM, keyFrameInterval: GOP_SECONDS, hardwareAcceleration: REPRODUCIBLE } as const
const every = () => true

/** The synthetic source videos a generated stream is encoded from, each named for its file. */
export const SOURCES = ["long.mp4", "hdr10-720p.mp4", "hlg-720p.mp4", "uhd-2160p.mp4", "vfr-1080p.mp4"] as const
export type Source = (typeof SOURCES)[number]

const DEFINITIONS = {
  "long.mp4": { width: 640, height: 360, seconds: 60, video: { ...common, ...sdr, codec: "avc" }, keep: every, paint: scenes },
  "hdr10-720p.mp4": {
    width: 1280,
    height: 720,
    seconds: 60,
    keep: every,
    paint: scenes,
    video: {
      ...common,
      codec: "hevc",
      bitDepth: 10,
      parameterSets: "inBand",
      colorSpace: { ...BT2020, transfer: "pq" },
      hdrStaticMetadata: {
        masteringDisplay: {
          displayPrimaries: [[13_250, 34_500], [7500, 3000], [34_000, 16_000]],
          whitePoint: [15_635, 16_450],
          maxDisplayMasteringLuminance: 10_000_000,
          minDisplayMasteringLuminance: 1
        },
        contentLight: { maxContentLightLevel: 1000, maxPicAverageLightLevel: 400 }
      }
    }
  },
  "hlg-720p.mp4": {
    width: 1280,
    height: 720,
    seconds: 60,
    keep: every,
    paint: scenes,
    video: { ...common, codec: "hevc", bitDepth: 10, parameterSets: "inBand", colorSpace: { ...BT2020, transfer: "hlg" } }
  },
  "uhd-2160p.mp4": { width: 3840, height: 2160, seconds: 12, video: { ...common, ...sdr, codec: "avc" }, keep: every, paint: mandelbrot(12) },
  "vfr-1080p.mp4": {
    width: 1920,
    height: 1080,
    seconds: 60,
    video: { ...common, ...sdr, codec: "avc" },
    keep: (frame) => Math.floor(frame / (VFR_BLOCK_SECONDS * FPS)) % 2 === 0 || frame % 2 === 0,
    paint: scenes
  }
} satisfies Record<Source, Definition>

const chirp = (second: number) =>
  Float32Array.from({ length: SAMPLE_RATE }, (_, i) => {
    const t = (second % 4) + i / SAMPLE_RATE
    return 0.25 * Math.sin(2 * Math.PI * (220 * t + 41.25 * t * t))
  })

/**
 * Write the synthetic source video `source` into an mp4 at `file`, the same bytes on every machine on a
 * software encoder. Aborting `signal` stops it between seconds.
 */
export const writeSource = async (source: Source, file: string, signal: AbortSignal): Promise<void> => {
  const asset: Definition = DEFINITIONS[source]
  const { height, width } = asset
  const deep = asset.video.bitDepth === 10
  const bytes = new (deep ? Uint16Array : Uint8Array)(width * height * 3 / 2)
  const planes: Planes = {
    y: bytes.subarray(0, width * height),
    u: bytes.subarray(width * height, width * height * 5 / 4),
    v: bytes.subarray(width * height * 5 / 4),
    shift: deep ? 2 : 0
  }
  const paint = asset.paint()
  const output = new Output({ format: new Mp4OutputFormat(), target: new FilePathTarget(file) })
  output.setMetadataTags({ creationTime: CREATION_TIME })
  const video = new VideoSampleSource({ ...asset.video, encoderControls: reproducibleControlsOf(asset.video.codec, {}, REPRODUCIBLE) })
  const audio = new AudioSampleSource({ codec: "aac", quality: MEDIUM })
  output.addVideoTrack(video, { frameRate: FPS })
  output.addAudioTrack(audio)
  await output.start()
  try {
    for (let second = 0; second < asset.seconds; second++) {
      signal.throwIfAborted()
      for (let frame = second * FPS; frame < (second + 1) * FPS; frame++) {
        if (!asset.keep(frame)) continue
        paint(planes, width, height, frame)
        using sample = new VideoSample(new Uint8Array(bytes.buffer), {
          format: deep ? "I420P10" : "I420",
          codedWidth: width,
          codedHeight: height,
          timestamp: frame / FPS,
          duration: (asset.keep(frame + 1) ? 1 : 2) / FPS,
          colorSpace: asset.video.colorSpace
        })
        await video.add(sample)
      }
      using sample = new AudioSample({ data: chirp(second), format: "f32", numberOfChannels: 1, sampleRate: SAMPLE_RATE, timestamp: second })
      await audio.add(sample)
    }
  } catch (error) {
    await output.cancel()
    throw error
  }
  await output.finalize()
}
