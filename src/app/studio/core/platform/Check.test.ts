import { type Json } from "beeframe/base/Json"
import { assert, describe, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { StreamSpec } from "beeframe/spec/media/Spec"
import { check } from "./Check.ts"

const stream = (input: Json) => decodeOrThrow(StreamSpec, input)
describe("check", () => {
  it("accepts the default stream", () => assert.deepStrictEqual(check(stream({})), []))

  it.each([
    [{ subtitles: "webvtt", addressing: "byterange-listed" }, "webvtt-needs-segmented"],
    [{ subtitles: "ttml", addressing: "byterange-indexed" }, "ttml-cannot-be-indexed"],
    [{ subtitles: "cea608", audio: "audio-only" }, "cea608-needs-video"],
    [{ frameRate: "vfr", codec: "hvc1" }, "vfr-needs-avc1"],
    [{ frameRate: "vfr", renditions: ["144p"] }, "vfr-needs-360p-720p-1080p"],
    [{ frameRate: "vfr", dynamicRange: "hlg" }, "vfr-needs-sdr"],
    [{ renditions: ["360p", "2160p"], dynamicRange: "hdr10" }, "2160p-needs-sdr"],
    [{ drm: { system: "fairplay" } }, "fairplay-needs-cbcs"],
    [{ drm: { system: "widevine", keys: "rotating" } }, "multiple-keys-need-clearkey"],
    [{ drm: { system: "clearkey", keys: "per-track" } }, "per-track-keys-need-muxed"],
    [{ live: {}, addressing: "byterange-indexed" }, "live-needs-segmented"],
    [{ live: { lowLatency: true }, audio: "muxed" }, "low-latency-cannot-be-muxed"],
    [{ segmentSeconds: 1, live: { lowLatency: true, partSeconds: 1 } }, "part-must-be-shorter-than-segment"],
    [{ segmentSeconds: 6, live: { duration: 17 } }, "live-duration-under-three-segments"]
  ] as const)("%o is refused with %s", (input, reason) => {
    assert.deepStrictEqual(check(stream(input)), [reason])
  })

  it("accepts a part just shorter than its segment, a part length without low latency, and a live duration of exactly three segments", () => {
    assert.deepStrictEqual(check(stream({ live: { lowLatency: true, partSeconds: 1 } })), [])
    assert.deepStrictEqual(check(stream({ segmentSeconds: 1, live: { partSeconds: 1 } })), [])
    assert.deepStrictEqual(check(stream({ segmentSeconds: 6, live: { duration: 18 } })), [])
    assert.deepStrictEqual(check(stream({ segmentSeconds: 1, live: { duration: 3 } })), [])
  })

  it("reports every reason at once", () =>
    assert.deepStrictEqual(check(stream({ frameRate: "vfr", codec: "av01", dynamicRange: "hdr10" })), [
      "vfr-needs-avc1",
      "vfr-needs-sdr"
    ]))
})

describe("check, for MPEG-TS", () => {
  it("refuses what a transport stream cannot carry", () => {
    const specOf = (
      extra: Partial<{
        addressing: string
        drm: { system: string }
        live: { lowLatency: boolean; partSeconds: number; window: number }
      }>
    ) =>
      stream({ container: "ts", ...extra })
    assert.deepStrictEqual(check(specOf({ addressing: "byterange-indexed" })), ["ts-cannot-be-indexed"])
    assert.deepStrictEqual(check(specOf({ drm: { system: "clearkey" } })), ["ts-cannot-be-encrypted"])
    assert.deepStrictEqual(
      check(specOf({ live: { lowLatency: true, partSeconds: 0.5, window: 20 } })),
      ["ts-cannot-be-low-latency"],
      "the packager writes 30 parts for a CMAF bundle of this shape and none for a TS one"
    )
    assert.deepStrictEqual(check(specOf({})), [], "and nothing else it can")
  })
})
