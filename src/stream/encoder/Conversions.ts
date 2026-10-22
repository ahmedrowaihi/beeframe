import { registerMediabunnyServer, toAvFrame } from "@mediabunny/server"
import { createReadStream } from "node:fs"
import { ALL_FORMATS, type AudioSample, BufferTarget, type Conversion, Input, type Source, type Target, TargetWriter, VideoSample } from "mediabunny"
import { FilterAPI, Frame, Rational } from "node-av"

registerMediabunnyServer()

/**
 * The discards that mean the output is missing something the caller requested. A track the caller
 * dropped itself is not one. The distinction matters because a conversion whose video track was
 * discarded as undecodable stays `isValid` when audio survives, and then succeeds, writing an
 * audio-only file under a video rendition's name, with no error and no invalid conversion to catch.
 * `isValid` tells whether a usable output file can be produced, not whether it is the one requested;
 * the two come apart whenever some tracks are dropped and the rest still make a legal file.
 *
 * @example
 * ```ts
 * const dropped = unwantedDiscards(conversion.discardedTracks)
 * if (dropped.length > 0) throw new Error(dropped.map((track) => track.reason).join(", "))
 * ```
 */
export const unwantedDiscards = <T extends { readonly reason: string }>(discarded: ReadonlyArray<T>): ReadonlyArray<T> =>
  discarded.filter((track) => track.reason !== "discarded_by_user")

/** @internal */
export const BT709 = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false } as const

/** The clock `mvhd`, `tkhd` and `mdhd` carry in every file the encoder writes, so its bytes repeat. @internal */
export const CREATION_TIME = new Date(0)

const MICROSECONDS = new Rational(1, 1_000_000)

/** `sample` as an FFmpeg frame, its timestamp in microseconds. @internal */
export const avFrameOf = async (sample: VideoSample | AudioSample) => {
  const frame = new Frame()
  frame.alloc()
  await toAvFrame(sample, frame)
  frame.pts = BigInt(Math.round(sample.timestamp * 1_000_000))
  frame.timeBase = MICROSECONDS
  return frame
}

/** @internal */
export const filteredOnce = async (frame: Frame, graph: string) => {
  using filter = FilterAPI.create(graph, {})
  const [picture] = [...(await filter.processAll(frame)), ...(await filter.processAll(null))]
  if (picture === undefined) throw new Error(`the filtergraph ${graph} made no picture`)
  return picture
}

/** @internal */
export const packedRows = (data: Uint8Array, offset: number, stride: number, rowBytes: number, rows: number) => {
  const packed = new Uint8Array(rowBytes * rows)
  for (let row = 0; row < rows; row++) packed.set(data.subarray(offset + row * stride, offset + row * stride + rowBytes), row * rowBytes)
  return packed
}

/** @internal */
export const packedPlane = (frame: Frame, plane: number, rowBytes: number, rows: number) => packedRows(frame.data![plane]!, 0, frame.linesize[plane]!, rowBytes, rows)

/** @internal */
export const writtenTo = async (target: Target, bytes: Uint8Array) => {
  const writer = new TargetWriter(target)
  writer.write(bytes)
  await writer.close()
}

/** @internal */
export const copiedRange = async (writer: TargetWriter, path: string, start: number, end: number, signal: AbortSignal) => {
  for await (const chunk of createReadStream(path, { start, end: end - 1 })) {
    signal.throwIfAborted()
    writer.write(chunk)
    await writer.flush()
  }
}

/** @internal */
export const readUntilAborted = async (source: Source, signal: AbortSignal, read: (input: Input) => Promise<void>) => {
  if (signal.aborted) return
  using input = new Input({ source, formats: ALL_FORMATS })
  const stop = () => input.dispose()
  signal.addEventListener("abort", stop, { once: true })
  try {
    await read(input)
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    signal.removeEventListener("abort", stop)
  }
}

/** @internal */
export const refuseUncarried = (what: string, carried: ReadonlyArray<string>, codecs: ReadonlyArray<string>) => {
  const refused = codecs.find((codec) => !carried.includes(codec))
  if (refused !== undefined) throw new Error(`${what} cannot carry ${refused}`)
}

/** @internal */
export const bytesOf = (target: Target) => {
  if (!(target instanceof BufferTarget) || target.buffer === null) throw new Error("the encoder wrote somewhere other than its buffer")
  return new Uint8Array(target.buffer)
}

/** @internal */
export const executed = async (conversion: Conversion, failure: string, signal: AbortSignal) => {
  const dropped = unwantedDiscards(conversion.discardedTracks)
  if (dropped.length > 0 || !conversion.isValid) {
    await conversion.cancel()
    throw new Error(`${failure}: ${dropped.map((track) => track.reason).join(", ") || "invalid conversion"}`)
  }
  if (signal.aborted) await conversion.cancel()
  signal.throwIfAborted()
  const cancel = () => void conversion.cancel()
  signal.addEventListener("abort", cancel, { once: true })
  try {
    await conversion.execute()
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

/** @internal */
export const rgbaOf = async (sample: VideoSample, width: number, height: number) => {
  using frame = await avFrameOf(sample)
  using picture = await filteredOnce(frame, `scale=w=${width}:h=${height},format=rgba`)
  return { stride: picture.linesize[0]!, plane: picture.data![0]! }
}

/** @internal */
export const scaledOf = async (sample: VideoSample, width: number, height: number) => {
  const { plane, stride } = await rgbaOf(sample, width, height)
  const rows = new Uint8Array(width * height * 4)
  for (let row = 0; row < height; row++) rows.set(plane.subarray(row * stride, row * stride + width * 4), row * width * 4)
  return new VideoSample(rows, { format: "RGBA", codedWidth: width, codedHeight: height, timestamp: sample.timestamp, duration: sample.duration })
}
