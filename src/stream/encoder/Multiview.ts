import { VideoSample } from "mediabunny"
import { FilterAPI } from "node-av"
import { avFrameOf } from "./Conversions.ts"
import type { Rectangle } from "./Encode.ts"

/** One input of a multiview layout and where its picture is drawn, in pixels of the layout. */
export interface MultiviewTile {
  readonly input: string
  readonly rectangle: Rectangle
}

/** A `width` by `height` picture composed of several live inputs' pictures, each scaled into its tile, black where none shows. */
export interface Multiview {
  readonly width: number
  readonly height: number
  readonly tiles: ReadonlyArray<MultiviewTile>
}

/** @throws when a tile falls outside its layout or no tile is stated. @internal */
export const refuseMultiview = ({ height, tiles, width }: Multiview, inputs: ReadonlyArray<string>) => {
  if (tiles.length === 0) throw new Error("a multiview layout states at least one tile")
  for (const { input, rectangle: { height: down, left, top, width: across } } of tiles) {
    if (!inputs.includes(input)) throw new Error(`a multiview tile names ${input}, which is no input of the channel`)
    if (left < 0 || top < 0 || across < 1 || down < 1 || left + across > width || top + down > height) throw new Error(`the multiview tile of ${input}, ${across}x${down} at ${left},${top}, falls outside its ${width}x${height} layout`)
  }
}

/** `sample` scaled to `width` by `height` as packed RGBA rows. */
const rgbaOf = async (sample: VideoSample, width: number, height: number) => {
  using frame = await avFrameOf(sample)
  using filter = FilterAPI.create(`scale=w=${width}:h=${height},format=rgba`, {})
  const [scaled] = [...(await filter.processAll(frame)), ...(await filter.processAll(null))]
  using picture = scaled!
  return { stride: picture.linesize[0]!, plane: picture.data![0]! }
}

/** `sample` scaled to `width` by `height`, an RGBA picture of its own timed as `sample` is. @internal */
export const scaledOf = async (sample: VideoSample, width: number, height: number) => {
  const { plane, stride } = await rgbaOf(sample, width, height)
  const rows = new Uint8Array(width * height * 4)
  for (let row = 0; row < height; row++) rows.set(plane.subarray(row * stride, row * stride + width * 4), row * width * 4)
  return new VideoSample(rows, { format: "RGBA", codedWidth: width, codedHeight: height, timestamp: sample.timestamp, duration: sample.duration })
}

/**
 * The layout's picture at `timing`'s time and duration from the latest picture `pictureOf` has of each tile's input,
 * every tile's input decoded as the channel reads it. The picture is the caller's to close.
 * ponytail: a scale graph per tile per frame; keep one per tile and source size if a large layout's CPU matters.
 * @internal
 */
export const composedOf = async ({ height, tiles, width }: Multiview, pictureOf: (input: string) => VideoSample | undefined, timing: Pick<VideoSample, "timestamp" | "duration">) => {
  const canvas = new Uint8Array(width * height * 4)
  for (let at = 3; at < canvas.length; at += 4) canvas[at] = 255
  for (const { input, rectangle } of tiles) {
    const picture = pictureOf(input)
    if (picture === undefined) continue
    const { plane, stride } = await rgbaOf(picture, rectangle.width, rectangle.height)
    for (let row = 0; row < rectangle.height; row++) canvas.set(plane.subarray(row * stride, row * stride + rectangle.width * 4), ((rectangle.top + row) * width + rectangle.left) * 4)
  }
  return new VideoSample(canvas, { format: "RGBA", codedWidth: width, codedHeight: height, timestamp: timing.timestamp, duration: timing.duration })
}
