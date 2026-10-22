import { registerMediabunnyServer, toAvFrame } from "@mediabunny/server"
import { type AudioSample, BufferTarget, type Conversion, type Target, type VideoSample } from "mediabunny"
import { Frame, Rational } from "node-av"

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

/** @throws when `what`, a container carrying `carried`, cannot carry one of `codecs`. @internal */
export const refuseUncarried = (what: string, carried: ReadonlyArray<string>, codecs: ReadonlyArray<string>) => {
  const refused = codecs.find((codec) => !carried.includes(codec))
  if (refused !== undefined) throw new Error(`${what} cannot carry ${refused}`)
}

/** @internal */
export const bytesOf = (target: Target) => {
  if (!(target instanceof BufferTarget) || target.buffer === null) throw new Error("the encoder wrote somewhere other than its buffer")
  return new Uint8Array(target.buffer)
}

/**
 * Run `conversion` once it writes every track requested, cancelled when `signal` aborts.
 *
 * @throws with `failure` and the discarded tracks' reasons when it would not.
 * @internal
 */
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
