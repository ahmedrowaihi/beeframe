import { NEVER } from "beeframe/gen/Gen"
import { createHash } from "node:crypto"
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, type EncodedPacket, EncodedPacketSink, FilePathSource, Input, Logging } from "mediabunny"
import { transcode } from "./Encoder.ts"

/** The repository root, injected by vitest.config.ts, so a run started anywhere resolves the same asset. */
const asset = (name: string) => join(process.env.REPOSITORY_ROOT!, "assets", name)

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
  it("encodes the codec, colour, frame rate, height and key frames requested", async () => {
    const dir = mkdtempSync(join(tmpdir(), "app-transcode-"))
    try {
      const file = join(dir, "out.mp4")
      await transcode({ codec: "hevc", height: 144, frameRate: 24000 / 1001, keyFrameInterval: 2 }, asset("hdr10-720p.mp4"), file, NEVER)
      const { config, frameMicros, height, keyMs } = await read(file)
      assert.match(config!.codec, /^hvc1\.2\./)
      assert.strictEqual(height, 144)
      assert.deepStrictEqual(config!.colorSpace, { primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: false })
      assert.deepStrictEqual(config!.hdrStaticMetadata?.contentLight, { maxContentLightLevel: 1000, maxPicAverageLightLevel: 400 })
      assert.strictEqual(config!.hdrStaticMetadata?.masteringDisplay?.maxDisplayMasteringLuminance, 10_000_000)
      assert.deepStrictEqual([...frameMicros], [Math.round(1e6 * 1001 / 24000)])
      assert.deepStrictEqual(keyMs.slice(0, 4), [0, 2002, 4004, 6006])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 300_000)

  /**
   * A mezzanine is cached by a hash of the settings that produced it, and a bundle's files are
   * content-addressed, so two machines agree only if one source and one set of settings always give
   * one set of bytes. The wall clock in `mvhd`, `tkhd` and `mdhd` is what would break that.
   *
   * `Logging.on` is process-wide and `vitest.config.ts` runs a file's tests concurrently, so the neighbour's line would land
   * here. Both encodes are kept when they differ, since the digests alone do not say what varied. ffmpeg names its software
   * encoders `lib*`; `*_videotoolbox`, `*_nvenc`, `*_qsv` are the hardware ones whose output varies per run.
   */
  it("encodes the same source to the same bytes every time, on a software encoder", { concurrent: false, timeout: 300_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "app-determinism-"))
    let kept: string | undefined
    const chosen: Array<string> = []
    const stop = Logging.on("info", (args) => {
      const line = args.join(" ")
      if (line.startsWith("Encoding ")) chosen.push(line)
    })
    try {
      const mezzanine = { codec: "avc", height: 144, frameRate: 25, keyFrameInterval: 2 } as const
      const digest = async (name: string) => {
        const file = join(dir, name)
        await transcode(mezzanine, asset("long.mp4"), file, NEVER)
        return createHash("sha256").update(readFileSync(file)).digest("hex")
      }
      const [first, second] = [await digest("a.mp4"), await digest("b.mp4")]
      assert.match(readFileSync(join(dir, "a.mp4")).toString("latin1"), / threads=1 /, "x264 on the one thread REPRODUCIBLE fixes, not the machine's cores")
      if (first !== second) kept = mkdtempSync(join(tmpdir(), "app-determinism-kept-"))
      if (kept !== undefined) {
        for (const name of ["a.mp4", "b.mp4"]) cpSync(join(dir, name), join(kept, name))
      }
      assert.strictEqual(
        first,
        second,
        `a mezzanine that differs per encode cannot be cached or compared across machines; both encodes kept in ${kept}`
      )
      assert.isNotEmpty(chosen, "the fork states which encoder it chose; a reworded line would disarm this silently")
      assert.isTrue(chosen.every((line) => line.includes(" with lib")), chosen.join("; "))
    } finally {
      stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
