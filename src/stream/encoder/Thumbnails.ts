import { EPSILON } from "beeframe/base/Numbers"
import { NEVER } from "beeframe/gen/Gen"
import { avFrameOf } from "./Conversions.ts"
import { ALL_FORMATS, Input, type Source, type Target, TargetWriter, type VideoSample, VideoSampleSink } from "mediabunny"
import { AV_CODEC_FLAG_QSCALE, Encoder, FF_ENCODER_LIBWEBP, FF_ENCODER_MJPEG, FF_QP2LAMBDA, FilterAPI, type Frame, type Packet, Rational } from "node-av"

export type ImageFormat = "jpeg" | "webp"

/** What each image format is written with: JPEG full-range BT.601, as JFIF reads it; WebP limited-range BT.601, as VP8 does. */
const IMAGE = {
  jpeg: { codec: FF_ENCODER_MJPEG, contentType: "image/jpeg", range: "pc", pixels: "yuvj420p" },
  webp: { codec: FF_ENCODER_LIBWEBP, contentType: "image/webp", range: "tv", pixels: "yuv420p" }
} as const

export interface Dimensions {
  readonly width: number
  readonly height: number
}

export interface SheetOptions {
  readonly source: Source
  /** One tile's pixels; a frame is fitted inside it, its aspect kept and the rest black. */
  readonly tile: Dimensions
  readonly layout: { readonly columns: number; readonly rows: number }
  /** Seconds one tile covers: tile `i` is the frame shown `i * secondsPerTile` after the video's first. */
  readonly secondsPerTile: number
  readonly format: ImageFormat
  /** 1 (smallest) to 100 (best): libwebp's quality, or a JPEG quantiser scale from 31 down to 2. */
  readonly quality: number
  /** Where sheet `n`, numbered from 1, is kept: the URL `beeframe/packager`'s `ThumbnailSpec.sheet(n)` reads back. */
  readonly write: (n: number, bytes: Uint8Array) => Promise<void>
  readonly signal: AbortSignal
}

/**
 * The sheets written, stated as `beeframe/packager`'s `ThumbnailSpec` states them: spread with an `id`
 * and a `sheet` URL, it is the spec that serves them.
 */
export interface Sheets {
  readonly tile: Dimensions
  readonly layout: { readonly columns: number; readonly rows: number }
  readonly secondsPerTile: number
  readonly contentType: string
  /** The largest sheet's bits over the seconds a sheet covers. */
  readonly bandwidth: number
  readonly sheets: number
}

/** FFmpeg's MJPEG quantiser scale at quality 1 and at quality 100. */
const QSCALE = { worst: 31, best: 2 } as const

const encoderOf = (format: ImageFormat, quality: number) => {
  if (format === "webp") return Encoder.create(IMAGE.webp.codec, { options: { quality } })
  const scale = Math.round(QSCALE.worst - ((quality - 1) * (QSCALE.worst - QSCALE.best)) / 99)
  return Encoder.create(IMAGE.jpeg.codec, { context: { flags: AV_CODEC_FLAG_QSCALE, globalQuality: scale * FF_QP2LAMBDA } })
}

const fitted = ({ height, width }: Dimensions, format: ImageFormat) =>
  `scale=${width}:${height}:force_original_aspect_ratio=decrease:out_color_matrix=bt601:out_range=${IMAGE[format].range},pad=${width}:${height}:-1:-1:black`

const IN_ORDER = new Rational(1, 1)

/** `samples` through a node-av filter `graph` and image encoder, in order, every picture the graph gives back encoded. */
const imagesOf = async (samples: AsyncIterable<VideoSample | null> | Iterable<VideoSample>, graph: string, format: ImageFormat, quality: number, signal: AbortSignal) => {
  using resources = new DisposableStack()
  const filter = resources.adopt(FilterAPI.create(`${graph},format=${IMAGE[format].pixels}`, {}), (created) => created.close())
  const encoder = resources.adopt(await encoderOf(format, quality), (created) => created.close())
  const images: Array<Uint8Array> = []
  const kept = (packets: ReadonlyArray<Packet>) => {
    for (const packet of packets) {
      if (packet.data !== null) images.push(new Uint8Array(packet.data))
      packet.free()
    }
  }
  const encoded = async (frames: ReadonlyArray<Frame>) => {
    for (const frame of frames) {
      kept(await encoder.encodeAll(frame))
      frame.free()
    }
  }
  let pts = 0n
  for await (const sample of samples) {
    if (sample === null) throw new Error("no frame to take a picture of")
    using held = sample
    signal.throwIfAborted()
    using frame = await avFrameOf(held)
    frame.pts = pts++
    frame.timeBase = IN_ORDER
    await encoded(await filter.processAll(frame))
  }
  await encoded(await filter.processAll(null))
  kept(await encoder.encodeAll(null))
  return images
}

/**
 * Pictures from a source's primary video at the times `timesOf` gives over the video's first and last frame times, each
 * frame decoded by the fork and through `imagesOf`. A time before the video's first frame takes that frame, and one past
 * its end, where an audio track runs on, its last.
 */
const picturesOf = async (source: Source, timesOf: (video: { readonly start: number; readonly end: number }) => ReadonlyArray<number>, graph: string, format: ImageFormat, quality: number, signal: AbortSignal) => {
  using input = new Input({ source, formats: ALL_FORMATS })
  const track = await input.getPrimaryVideoTrack()
  if (track === null) throw new Error("no video track to take pictures from")
  const end = await track.computeDuration()
  const start = await track.getFirstTimestamp()
  const times = timesOf({ start, end }).map((time) => Math.max(start, Math.min(time, end - EPSILON)))
  return await imagesOf(new VideoSampleSink(track).samplesAtTimestamps(times), graph, format, quality, signal)
}

/**
 * Trick-play thumbnail sheets from any source: a tile every `secondsPerTile` from its video's first frame to
 * its last, `layout.columns * layout.rows` to a sheet, the last sheet's empty cells black, each written through
 * `write` as `beeframe/packager` numbers sheets, from 1. Trick play is a picture of the video, so an audio
 * track starting before it or running past it adds no tile, and a stream packaged from the source publishes
 * exactly these sheets: `windowOfDuration` counts them over the same span of the stream's video.
 */
export const writeThumbnails = async (options: SheetOptions): Promise<Sheets> => {
  const { columns, rows } = options.layout
  const timesOf = ({ end, start }: { readonly start: number; readonly end: number }) =>
    Array.from({ length: Math.ceil((end - start) / options.secondsPerTile - EPSILON) }, (_, at) => start + at * options.secondsPerTile)
  const graph = `${fitted(options.tile, options.format)},tile=${columns}x${rows}:color=black`
  const sheets = await picturesOf(options.source, timesOf, graph, options.format, options.quality, options.signal)
  for (const [at, sheet] of sheets.entries()) await options.write(at + 1, sheet)
  const sheetSeconds = columns * rows * options.secondsPerTile
  return {
    tile: options.tile,
    layout: options.layout,
    secondsPerTile: options.secondsPerTile,
    contentType: IMAGE[options.format].contentType,
    bandwidth: Math.ceil((Math.max(...sheets.map((sheet) => sheet.length)) * 8) / sheetSeconds),
    sheets: sheets.length
  }
}

export interface CaptureOptions {
  readonly source: Source
  /** Seconds into the source; each gives the frame shown then. */
  readonly times: ReadonlyArray<number>
  /** The picture's height; its width keeps the frame's aspect, rounded to even. */
  readonly height: number
  readonly format: ImageFormat
  readonly quality: number
  readonly signal: AbortSignal
}

/** Single frames at given times, such as a poster frame: one image each, in the order of `times`. */
export const captureFrames = (options: CaptureOptions): Promise<ReadonlyArray<Uint8Array>> =>
  picturesOf(options.source, () => options.times, scaledTo(options.height, options.format), options.format, options.quality, options.signal)

const scaledTo = (height: number, format: ImageFormat) => `scale=-2:${height}:out_color_matrix=bt601:out_range=${IMAGE[format].range}`

/**
 * One frame as an image `height` pixels high, its width keeping its aspect, as `captureFrames` writes one.
 *
 * @internal
 */
export const imageOf = async (sample: VideoSample, height: number, format: ImageFormat, quality: number): Promise<Uint8Array> => {
  const [image] = await imagesOf([sample.clone()], scaledTo(height, format), format, quality, NEVER)
  if (image === undefined) throw new Error("the image encoder gave nothing for a frame")
  return image
}

/**
 * One sheet of `samples`, each fitted inside `tile`, `layout.columns * layout.rows` to the grid in order and the rest
 * black, as a JPEG `writeThumbnails` would write; it closes the samples.
 *
 * @internal
 */
export const sheetOf = async (samples: ReadonlyArray<VideoSample>, tile: Dimensions, { columns, rows }: SheetOptions["layout"], quality: number): Promise<Uint8Array> => {
  const [sheet] = await imagesOf(samples, `${fitted(tile, "jpeg")},tile=${columns}x${rows}:color=black`, "jpeg", quality, NEVER)
  if (sheet === undefined) throw new Error("the image encoder gave nothing for a sheet")
  return sheet
}

/** One source thumbnail as it was written: the `n`th, of the frame shown `timestamp` seconds into the source. */
export interface SourceThumbnail {
  readonly n: number
  readonly timestamp: number
  readonly bytes: Uint8Array
}

export interface SourceThumbnailOptions {
  /** A live source: a relay input's tap, say. */
  readonly source: Source
  /** Seconds of the source's own timeline between two thumbnails, from its first frame. */
  readonly everySeconds: number
  /** The picture's height; its width keeps the frame's aspect, rounded to even. */
  readonly height: number
  /** 1 (smallest) to 100 (best), as `captureFrames` takes it. */
  readonly quality: number
  /** Where the `n`th JPEG is written whole. */
  readonly targetOf: (n: number) => Target
  /** Called once each thumbnail is written. */
  readonly onThumbnail: (thumbnail: SourceThumbnail) => void
  /** Aborting stops the capture, which then resolves. */
  readonly signal: AbortSignal
}

/**
 * MediaConnect's source thumbnails: the frame a live source shows every `everySeconds`, from its first, as a JPEG
 * `captureFrames` would write, each written to `targetOf(n)` and reported as soon as it is taken. Resolves when the
 * source ends or `signal` aborts.
 */
export const sourceThumbnailsOf = async (options: SourceThumbnailOptions): Promise<void> => {
  const { everySeconds, height, onThumbnail, quality, signal, targetOf } = options
  if (signal.aborted) return
  using input = new Input({ source: options.source, formats: ALL_FORMATS })
  const stop = () => input.dispose()
  signal.addEventListener("abort", stop, { once: true })
  try {
    const track = await input.getPrimaryVideoTrack()
    if (track === null) throw new Error("no video track to take thumbnails from")
    let first: number | undefined
    let taken = -1
    for await (const sample of new VideoSampleSink(track).samples()) {
      using picture = sample
      first ??= picture.timestamp
      const n = Math.floor((picture.timestamp - first) / everySeconds + EPSILON)
      if (n <= taken) continue
      taken = n
      const bytes = await imageOf(picture, height, "jpeg", quality)
      const writer = new TargetWriter(targetOf(n))
      writer.write(bytes)
      await writer.close()
      onThumbnail({ n, timestamp: picture.timestamp, bytes })
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    signal.removeEventListener("abort", stop)
  }
}
