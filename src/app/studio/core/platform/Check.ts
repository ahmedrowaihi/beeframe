import type { Reason, StreamSpec } from "beeframe/spec/media/Spec"


/**
 * Why a stream cannot be encoded and packaged as stated, before any work. A transport stream carries no `sidx` to
 * index, is encrypted by HLS with SAMPLE-AES (not the `cenc`/`cbcs` these schemes name) and gets no parts from the packager.
 */
export const check = (stream: StreamSpec): ReadonlyArray<Reason> => {
  const vfr = stream.frameRate === "vfr"
  const rules: ReadonlyArray<readonly [boolean, Reason]> = [
    [stream.subtitles === "webvtt" && stream.addressing !== "segmented", "webvtt-needs-segmented"],
    [stream.subtitles === "ttml" && stream.addressing === "byterange-indexed", "ttml-cannot-be-indexed"],
    [stream.container === "ts" && stream.addressing === "byterange-indexed", "ts-cannot-be-indexed"],
    [stream.container === "ts" && stream.drm !== null, "ts-cannot-be-encrypted"],
    [stream.container === "ts" && stream.live?.lowLatency === true, "ts-cannot-be-low-latency"],
    [stream.subtitles === "cea608" && stream.audio === "audio-only", "cea608-needs-video"],
    [vfr && stream.codec !== "avc1", "vfr-needs-avc1"],
    [vfr && stream.renditions.some((r) => r === "144p" || r === "2160p"), "vfr-needs-360p-720p-1080p"],
    [vfr && stream.dynamicRange !== "sdr", "vfr-needs-sdr"],
    [stream.renditions.includes("2160p") && stream.dynamicRange !== "sdr", "2160p-needs-sdr"],
    [stream.drm?.system === "fairplay" && stream.drm.scheme !== "cbcs", "fairplay-needs-cbcs"],
    [stream.drm !== null && stream.drm.keys !== "single" && stream.drm.system !== "clearkey", "multiple-keys-need-clearkey"],
    [stream.drm?.keys === "per-track" && stream.audio !== "muxed", "per-track-keys-need-muxed"],
    [stream.live !== null && stream.addressing !== "segmented", "live-needs-segmented"],
    [stream.live?.lowLatency === true && stream.audio === "muxed", "low-latency-cannot-be-muxed"],
    [stream.live?.lowLatency === true && stream.live.partSeconds >= stream.segmentSeconds, "part-must-be-shorter-than-segment"],
    [stream.live?.duration != null && stream.live.duration < 3 * stream.segmentSeconds, "live-duration-under-three-segments"]
  ]
  return rules.flatMap(([broken, reason]) => (broken ? [reason] : []))
}
