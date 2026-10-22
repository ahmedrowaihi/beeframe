import { NEVER } from "beeframe/gen/Gen"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input, parseHlsPlaylist } from "mediabunny"
import { Manifests, segmentsOf, textOf } from "./Bundle.ts"
import { bundleOf } from "./Package.ts"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { StreamSpec } from "beeframe/spec/media/Spec"
import { isMpegTs } from "beeframe/ts"
import { playlistsIn } from "beeframe/breaks/Hls"

/** The repository root, injected by vitest.config.ts, so a run started anywhere resolves the same asset. */
const asset = (name: string) => join(process.env.REPOSITORY_ROOT!, "assets", name)

const specOf = (fields: Encoded<typeof StreamSpec>) => decodeOrThrow(StreamSpec, fields)


const opensOnSyncSample = async (bytes: Uint8Array, init: Uint8Array) => {
  using initInput = new Input({ source: new BufferSource(init), formats: ALL_FORMATS })
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS, initInput })
  const first = await new EncodedPacketSink((await input.getPrimaryVideoTrack())!).getFirstPacket()
  return first?.type === "key"
}

describe("bundleOf with MPEG-TS segments", { timeout: 120_000 }, () => {
  it("writes transport-stream segments, listed by HLS and by no MPD", async () => {
    const stream = specOf({ audio: "video-only", container: "ts" })
    const bundle = await bundleOf(stream, [asset("long.mp4")], NEVER)

    assert.strictEqual(textOf(bundle, Manifests.dash), "", "DASH carries fragmented MP4, so a TS bundle offers none")
    const name = playlistsIn(textOf(bundle, Manifests.hls), "video")[0]!
    const playlist = parseHlsPlaylist(textOf(bundle, name))
    if (playlist.kind !== "media") return assert.fail(`${name} is not a media playlist`)
    assert.isTrue(playlist.segments.every(({ uri }) => uri.endsWith(".ts")), playlist.segments.map(({ uri }) => uri).join())
    assert.isFalse(textOf(bundle, name).includes("EXT-X-MAP"), "a transport stream carries its own setup, so no EXT-X-MAP precedes it")

    for (const [file] of segmentsOf(bundle, "video")) {
      assert.isTrue(isMpegTs(bundle.files.get(file!)!.bytes), `${file} is not a transport stream`)
    }
  })
})

describe("bundleOf with muxed MPEG-TS segments", { timeout: 120_000 }, () => {
  it("remuxes both tracks of a muxed rendition into each transport-stream segment", async () => {
    const stream = specOf({ audio: "muxed", container: "ts" })
    const bundle = await bundleOf(stream, [asset("long.mp4")], NEVER)
    const file = segmentsOf(bundle, "video")[0]![0]
    using input = new Input({ source: new BufferSource(bundle.files.get(file!)!.bytes), formats: ALL_FORMATS })
    assert.isNotNull(await input.getPrimaryVideoTrack())
    assert.isNotNull(await input.getPrimaryAudioTrack(), "the audio muxed into the CMAF segment is in the TS one too")
  })
})

describe("bundleOf stream cadence", { timeout: 120_000 }, () => {
  for (const segmentSeconds of [1, 4, 6] as const) {
    it(`segmentSeconds ${segmentSeconds}: TARGETDURATION is the length, EXTINFs are the length, and every segment opens on a sync sample`, async () => {
      const stream = specOf({ audio: "video-only", segmentSeconds })
      const bundle = await bundleOf(stream, [asset("long.mp4")], NEVER)
      assert.deepStrictEqual(bundle.cadence, { segmentSeconds, partSeconds: null })
      const name = playlistsIn(textOf(bundle, Manifests.hls), "video")[0]!
      const playlist = parseHlsPlaylist(textOf(bundle, name))
      if (playlist.kind !== "media") return assert.fail(`${name} is not a media playlist`)
      assert.strictEqual(playlist.targetDuration, segmentSeconds)
      const durations = playlist.segments.map(({ duration }) => duration)
      assert.strictEqual(durations.length, Math.ceil(60 / segmentSeconds))
      assert.isTrue(durations.slice(0, -1).every((duration) => Math.abs(duration - segmentSeconds) < 0.001), durations.join())
      assert.isTrue(durations.every((duration) => Math.round(duration) <= segmentSeconds))
      const init = bundle.files.get(name.replace(/^playlist-(\d+)\.m3u8$/, "init-$1.m4s"))!.bytes
      for (const [file] of segmentsOf(bundle, "video")) assert.isTrue(await opensOnSyncSample(bundle.files.get(file!)!.bytes, init), file)
    })
  }
})
