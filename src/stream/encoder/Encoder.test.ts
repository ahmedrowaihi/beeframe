import { NEVER } from "beeframe/gen/Gen"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, type EncodedPacket, EncodedPacketSink, FilePathSource, Input } from "mediabunny"
import { transcode } from "./Encoder.ts"
import { assetOf, LONG, withDir, writesSameBytes } from "./fixtures/Media.ts"

const read = async (file: string) => {
  using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  const track = (await input.getPrimaryVideoTrack())!
  const packets: Array<EncodedPacket> = []
  for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet)
  return {
    config: await track.getDecoderConfig(),
    height: await track.getDisplayHeight(),
    keyMs: packets.filter((packet) => packet.type === "key").map((packet) => Math.round(packet.timestamp * 1000)),
    frameMicros: new Set(packets.map((packet) => Math.round(packet.duration * 1e6)))
  }
}

describe("transcode", () => {
  it("encodes the codec, colour, frame rate, height and key frames requested", () =>
    withDir(async (dir) => {
      const file = join(dir, "out.mp4")
      await transcode({ codec: "hevc", height: 144, frameRate: 24000 / 1001, keyFrameInterval: 2 }, assetOf("hdr10-720p.mp4"), file, NEVER)
      const { config, frameMicros, height, keyMs } = await read(file)
      assert.match(config!.codec, /^hvc1\.2\./)
      assert.strictEqual(height, 144)
      assert.deepStrictEqual(config!.colorSpace, { primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: false })
      assert.deepStrictEqual(config!.hdrStaticMetadata?.contentLight, { maxContentLightLevel: 1000, maxPicAverageLightLevel: 400 })
      assert.strictEqual(config!.hdrStaticMetadata?.masteringDisplay?.maxDisplayMasteringLuminance, 10_000_000)
      assert.deepStrictEqual([...frameMicros], [Math.round(1e6 * 1001 / 24000)])
      assert.deepStrictEqual(keyMs.slice(0, 4), [0, 2002, 4004, 6006])
    }), 300_000)

  /**
   * A mezzanine is cached by a hash of the settings that produced it, and a bundle's files are
   * content-addressed, so two machines agree only if one source and one set of settings always give
   * one set of bytes. The wall clock in `mvhd`, `tkhd` and `mdhd` is what would break that.
   */
  it("encodes the same source to the same bytes every time, on a software encoder", { concurrent: false, timeout: 300_000 }, () =>
    writesSameBytes((file) => transcode({ codec: "avc", height: 144, frameRate: 25, keyFrameInterval: 2 }, LONG, file, NEVER), async () => {}))
})
