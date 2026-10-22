import { assert, describe, it } from "vitest"
import { pidOf, TIMED_METADATA_PID, TS_PACKET_BYTES } from "beeframe/ts"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture, responseOf } from "./fixtures/Served.ts"
import { type Stream, streamsOf } from "./Stream.ts"

const AUDIO = fixture("cmaf-audio-sidx.mp4")
const VIDEO = fixture("cmaf-video-sidx.mp4")
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4)

const segmentOf = async (stream: Stream, path: string) => {
  const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ s: stream }) })
  try {
    return await responseOf(origin, "s", path)
  } finally {
    await origin.close()
  }
}

const metadataOf = (ts: Uint8Array) => {
  const packets = Array.from({ length: ts.length / TS_PACKET_BYTES }, (_, at) => ts.subarray(at * TS_PACKET_BYTES, (at + 1) * TS_PACKET_BYTES))
  return new TextDecoder("latin1").decode(Uint8Array.from(packets.filter((packet) => pidOf(packet, 0) === TIMED_METADATA_PID).flatMap((packet) => [...packet])))
}

describe("an audio-only stream's still image", () => {
  it("carries the picture in every MPEG-TS segment as an ID3 APIC tag on the timed metadata PID", async () => {
    const served = await segmentOf({ source: { files: [AUDIO] }, segments: "ts", audioOnlyImage: { data: PNG, mimeType: "image/png" } }, "a0/2.ts")
    assert.strictEqual(served.status, 200)
    const metadata = metadataOf(served.body)
    assert.include(metadata, "ID3\u0004")
    assert.include(metadata, "APIC")
    assert.include(metadata, "image/png\u0000\u0003\u0000\u0089PNG")
  })

  it("carries none beside video, nor without one, and the picture changes the segment's ETag", async () => {
    const image = { data: PNG, mimeType: "image/png" } as const
    assert.notInclude(metadataOf((await segmentOf({ source: { files: [VIDEO, AUDIO] }, segments: "ts", audioOnlyImage: image }, "a0/2.ts")).body), "APIC")
    const plain = await segmentOf({ source: { files: [AUDIO] }, segments: "ts" }, "a0/2.ts")
    assert.notInclude(metadataOf(plain.body), "APIC")
    const pictured = await segmentOf({ source: { files: [AUDIO] }, segments: "ts", audioOnlyImage: image }, "a0/2.ts")
    assert.notStrictEqual(pictured.headers.etag, plain.headers.etag)
  })
})
