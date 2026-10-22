import type { AudioSample, VideoSample } from "mediabunny"
import { planesOf } from "./Audio.ts"
import { linearOf } from "./Loudness.ts"

/** A detection never made: no stretch of black or silence lasts this long. */
export const NEVER = Infinity

/** Seconds of black picture after which an input fails over, or content quality raises its alert. */
export const BLACK_SECONDS = 2

/** MediaLive's `blackDetectThreshold`: a pixel is black at or below this fraction of its depth's full code value, 0.1 being 25 of 255. */
export const BLACK_LEVEL = 0.1

/** Seconds of silent sound after which an input fails over, or content quality raises its alert. */
export const SILENCE_SECONDS = 2

/** dBFS at or below which every sample of a stretch of sound is silence. */
export const SILENCE_LEVEL = -50

/** Every pixel of `sample`'s picture at or below `level` of its depth's full code value: luma for a YUV picture, each of red, green and blue for an RGB one. @internal */
export const blackOf = async (sample: VideoSample, level: number) => {
  const { format, visibleRect: { height, width } } = sample
  if (format === null) return false
  const bytes = new Uint8Array(sample.allocationSize())
  const [plane] = await sample.copyTo(bytes)
  if (plane === undefined) return false
  const view = new DataView(bytes.buffer)
  const deep = /P1[02]$/.exec(format)
  const ceiling = Math.floor(level * (2 ** (deep === null ? 8 : Number(deep[0].slice(1))) - 1))
  const rgb = format.startsWith("RGB") || format.startsWith("BGR")
  for (let y = 0; y < height; y++) {
    const row = plane.offset + y * plane.stride
    for (let x = 0; x < width; x++) {
      if (rgb && Math.max(bytes[row + 4 * x]!, bytes[row + 4 * x + 1]!, bytes[row + 4 * x + 2]!) > ceiling) return false
      if (!rgb && (deep === null ? bytes[row + x]! : view.getUint16(row + 2 * x, true)) > ceiling) return false
    }
  }
  return true
}

/** Every sample of every channel at or below `level` dBFS. @internal */
export const quietOf = (sample: AudioSample, level: number) => {
  const ceiling = linearOf(level)
  return planesOf(sample).every((plane) => plane.every((value) => Math.abs(value) <= ceiling))
}
