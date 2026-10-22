import { ALL_FORMATS, FilePathSource, FilePathTarget, Input, Quality } from "mediabunny"
import { REPRODUCIBLE, type VideoCodec } from "./Coding.ts"
import { encode, type VideoRendition } from "./Encode.ts"

/** One rendition's encode: `frameRate` in frames per second, or `undefined` for the source's own; `keyFrameInterval` in seconds. */
export interface Mezzanine {
  readonly codec: VideoCodec
  readonly height: number
  readonly frameRate: number | undefined
  readonly keyFrameInterval: number
}

/**
 * Encode `from` into an mp4 at `to` with the mezzanine's codec, height, frame rate and key-frame interval, in the source's
 * colours, its audio, where it has any, beside it as AAC: `encode`'s one rung, `REPRODUCIBLE`, so a mezzanine is
 * content-addressable; `docs/findings.md` has why `Quality` alone is not enough. Aborting `signal` cancels it.
 */
export const transcode = async ({ codec, frameRate, height, keyFrameInterval }: Mezzanine, from: string, to: string, signal: AbortSignal): Promise<void> => {
  const rung: VideoRendition = { type: "video", codec, height, quality: new Quality("high") }
  const video = frameRate === undefined ? rung : { ...rung, frameRate }
  const audible = await (async () => {
    using input = new Input({ source: new FilePathSource(from), formats: ALL_FORMATS })
    return (await input.getPrimaryAudioTrack()) !== null
  })()
  await encode({
    source: new FilePathSource(from),
    renditions: [audible ? { type: "muxed", container: "mp4", video, audio: [{ type: "audio", codec: "aac", quality: new Quality("high") }] } : video],
    keyFrameInterval,
    targetOf: () => new FilePathTarget(to),
    hardwareAcceleration: REPRODUCIBLE,
    wholeIntervals: false,
    signal
  })
}
