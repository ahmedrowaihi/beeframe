/**
 * A fragmented CMAF rendition for `origin-bench.ts`'s `BENCH_VIDEO`. The committed fixtures are ~4 KiB
 * segments, which hide per-byte encryption entirely — both the AES path and the per-NAL work.
 *
 * `fps`, `bitrate` and `height` are arguments because bytes per frame is what decides slice-NAL size,
 * and NAL size is what decides how much of a segment's bytes clear mediabunny's native-cipher
 * threshold. The binding case is the bottom of an ABR ladder, not exotic content: a 300 kbps rung at
 * 50 fps is ~750 B/frame, where most bytes fall below the threshold and encryption runs in pure JS.
 * Pass all three for both arms of a comparison — a transcoded rendition against a remuxed one differs
 * by more than its frame rate.
 */
import { registerMediabunnyServer } from "@mediabunny/server"
import { ALL_FORMATS, Conversion, FilePathSource, FilePathTarget, Input, Mp4OutputFormat, Output } from "mediabunny"
import { unwantedDiscards } from "beeframe/encoder/Conversions"

/** Transcoding needs real codecs; plain mediabunny in Node reports `undecodable_source_codec` and refuses. */
registerMediabunnyServer()

const [, , from, to, fps, bitrate, height] = process.argv
const videoOf = () => {
  if (fps === undefined) return { forceTranscode: false }
  const transcode = { forceTranscode: true, frameRate: Number(fps), bitrate: Number(bitrate ?? 836_362) }
  if (height === undefined) return transcode
  return { ...transcode, height: Number(height) }
}

const conversion = await Conversion.init({
  input: new Input({ formats: ALL_FORMATS, source: new FilePathSource(from!) }),
  output: new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target: new FilePathTarget(to!) }),
  tags: { creationTime: new Date(0) },
  video: videoOf(),
  audio: { discard: true }
})
/** Not just `isValid`: an undecodable video track beside surviving audio leaves it true and writes audio only. */
const dropped = unwantedDiscards(conversion.discardedTracks)
if (dropped.length > 0 || !conversion.isValid) {
  throw new Error(`cannot build ${to}: ${dropped.map((each) => each.reason).join(", ") || "invalid conversion"}`)
}
await conversion.execute()
console.log("wrote", to, fps === undefined ? "(remux)" : `(${fps} fps)`)
