import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, buildDolbyVisionProfile81Rpu, FilePathSource, FilePathTarget, type HdrStaticMetadata, Input, Quality, VideoSampleSink } from "mediabunny"
import { hexOf } from "beeframe/base/Bytes"
import { encode, type EncodeInput, type Rendition, type VideoRendition, WHOLE } from "./Encode.ts"
import { REPRODUCIBLE } from "./Coding.ts"
import { LOSSLESS, picturesOf, solid, videoOf, writeVideo } from "./fixtures/Media.ts"
import { rpusOf } from "./fixtures/Rpus.ts"

const withDir = async (check: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-colour-"))
  try {
    await check(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const whole = (file: string): ReadonlyArray<EncodeInput> => [{ source: new FilePathSource(file), clips: [WHOLE] }]

const encodedTo = (dir: string, source: ReadonlyArray<EncodeInput>, renditions: ReadonlyArray<Rendition & { readonly name: string }>) =>
  encode({ source, renditions, keyFrameInterval: 1, targetOf: ({ name }) => new FilePathTarget(join(dir, `${name}.mp4`)), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(120_000) })

const HEVC: VideoRendition = { type: "video", codec: "hevc", height: 180, quality: new Quality({ quantizer: 4 }) }
const AVC: VideoRendition = { type: "video", codec: "avc", height: 180, quality: new Quality({ quantizer: 0 }) }

/** The mean coded luma of every picture of a file, as decoded and before any conversion, at its own depth. */
const lumasOf = async (file: string) => {
  using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  const lumas: Array<number> = []
  for await (const sample of new VideoSampleSink((await input.getPrimaryVideoTrack())!).samples()) {
    using held = sample
    const bytes = new Uint8Array(held.allocationSize())
    const [plane] = await held.copyTo(bytes)
    const deep = held.format!.includes("P10")
    const view = new DataView(bytes.buffer)
    let sum = 0
    for (let y = 0; y < held.codedHeight; y++) for (let x = 0; x < held.codedWidth; x++) sum += deep ? view.getUint16(plane!.offset + y * plane!.stride + 2 * x, true) : bytes[plane!.offset + y * plane!.stride + x]!
    lumas.push(sum / (held.codedWidth * held.codedHeight))
  }
  return lumas
}

const PQ = { primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: false } as const
const SMPTE170M = { primaries: "smpte170m", transfer: "smpte170m", matrix: "smpte170m", fullRange: false } as const

describe("colour space conversion", { timeout: 180_000 }, () => {
  it("maps SDR up into HDR10 with its white at 203 nits, converts HDR10 to HLG, and states each rung's colours", () =>
    withDir(async (dir) => {
      const white = await writeVideo(join(dir, "white.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 3, frameRate: 25, paint: solid([255, 255, 255]) })
      await encodedTo(dir, whole(white), [{ ...HEVC, name: "hdr10", colorSpaceConversion: "force-hdr10" }])
      const hdr10 = await videoOf(join(dir, "hdr10.mp4"))
      assert.deepStrictEqual([hdr10.format, hdr10.colorSpace], ["I420P10", PQ])
      const [pq] = await lumasOf(join(dir, "hdr10.mp4"))
      assert.closeTo(pq!, 64 + 0.58 * 876, 15, `SDR white at 203 nits is PQ code 0.58, not the 940 relabelled white is: ${pq}`)
      await encodedTo(dir, whole(join(dir, "hdr10.mp4")), [{ ...HEVC, name: "hlg", colorSpaceConversion: "force-hlg" }])
      const hlg = await videoOf(join(dir, "hlg.mp4"))
      assert.deepStrictEqual(hlg.colorSpace, { ...PQ, transfer: "hlg" })
      const [converted] = await lumasOf(join(dir, "hlg.mp4"))
      assert.isAbove(converted! - pq!, 60, `203 nits sits higher on HLG's curve at a 1000-nit peak than on PQ's: ${converted} against ${pq}`)
    }))

  it("converts BT.709 to BT.601 by its matrix, keeping the colour rather than the code values", () =>
    withDir(async (dir) => {
      const red = await writeVideo(join(dir, "red.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 3, frameRate: 25, paint: solid([200, 30, 30]) })
      await encodedTo(dir, whole(red), [{ ...AVC, name: "plain" }, { ...AVC, name: "sd", colorSpaceConversion: "force-601" }])
      assert.deepStrictEqual((await videoOf(join(dir, "sd.mp4"))).colorSpace, SMPTE170M)
      const [plain, sd] = (await Promise.all(["plain", "sd"].map((name) => lumasOf(join(dir, `${name}.mp4`))))).map((lumas) => lumas[0]!)
      const bt601 = 16 + (219 * (0.299 * 200 + 0.587 * 30 + 0.114 * 30)) / 255
      assert.closeTo(sd!, bt601, 6, `the red coded by BT.601, its primaries and matrix: ${sd}`)
      assert.isAbove(sd! - plain!, 5, `by BT.709's it is darker: ${plain}`)
    }))

  it("states a forced input colour space, a fallback only where the input states none, and a rung's own HDR10 metadata", () =>
    withDir(async (dir) => {
      const white = await writeVideo(join(dir, "white.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 3, frameRate: 25, paint: solid([255, 255, 255]) })
      const metadata: HdrStaticMetadata = { masteringDisplay: { displayPrimaries: [[13250, 34500], [7500, 3000], [34000, 16000]], whitePoint: [15635, 16450], maxDisplayMasteringLuminance: 4_000_000, minDisplayMasteringLuminance: 50 }, contentLight: { maxContentLightLevel: 2000, maxPicAverageLightLevel: 300 } }
      const input = (usage: "force" | "fallback"): ReadonlyArray<EncodeInput> => [{ source: new FilePathSource(white), clips: [WHOLE], colorSpace: { usage, colorSpace: PQ } }]
      await encodedTo(dir, input("force"), [{ ...HEVC, name: "forced", hdr10Metadata: metadata }])
      await encodedTo(dir, input("fallback"), [{ ...HEVC, name: "fallback" }])
      const forced = await videoOf(join(dir, "forced.mp4"))
      assert.deepStrictEqual(forced.colorSpace, PQ)
      assert.strictEqual(forced.hdrStaticMetadata?.contentLight?.maxContentLightLevel, 2000)
      assert.strictEqual(forced.hdrStaticMetadata?.masteringDisplay?.maxDisplayMasteringLuminance, 4_000_000)
      const [relabelled] = await lumasOf(join(dir, "forced.mp4"))
      assert.closeTo(relabelled!, 940, 6, "a forced colour space relabels the input: its pictures are not converted")
      assert.deepStrictEqual((await videoOf(join(dir, "fallback.mp4"))).colorSpace.transfer, "bt709", "the input states its colours, so the fallback is not used")
    }))

  it("converts a stitched input of other colours into the first's rather than labelling it with them", () =>
    withDir(async (dir) => {
      const red = await writeVideo(join(dir, "red.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 5, frameRate: 25, paint: solid([200, 30, 30]) })
      const inputs: ReadonlyArray<EncodeInput> = [
        { source: new FilePathSource(red), clips: [WHOLE] },
        { source: new FilePathSource(red), clips: [WHOLE], colorSpace: { usage: "force", colorSpace: SMPTE170M } }
      ]
      await encodedTo(dir, inputs, [{ ...AVC, name: "stitched" }])
      assert.deepStrictEqual((await videoOf(join(dir, "stitched.mp4"))).colorSpace.matrix, "bt709")
      const lumas = await lumasOf(join(dir, "stitched.mp4"))
      assert.strictEqual(lumas.length, 10)
      const [first, second] = [lumas[2]!, lumas[7]!]
      const asIf601 = 16 + (219 * (0.2126 * 200 + 0.7152 * 30 + 0.0722 * 30)) / 255
      assert.closeTo(first, asIf601, 2, "the first input is as it was")
      assert.isBelow(second, first - 5, `the same code values read as BT.601 are a brighter red, which BT.709 codes darker: ${second} against ${first}`)
    }))
})

describe("Dolby Vision profile 8.1 generated over HDR10", { timeout: 180_000 }, () => {
  const MASTERED: HdrStaticMetadata = { masteringDisplay: { displayPrimaries: [[13250, 34500], [7500, 3000], [34000, 16000]], whitePoint: [15635, 16450], maxDisplayMasteringLuminance: 10_000_000, minDisplayMasteringLuminance: 50 }, contentLight: { maxContentLightLevel: 800, maxPicAverageLightLevel: 300 } }
  const RUNG = { ...HEVC, colorSpaceConversion: "force-hdr10", hdr10Metadata: MASTERED } as const

  /** The mean max(R′, G′, B′) of a file's first picture inside `crop`, as a 12-bit PQ code, and its mean BT.2020 luma. */
  const measuredOf = async (file: string, crop: string) => {
    for await (const { data, height, width } of picturesOf(file, { graph: `${crop},scale=in_color_matrix=bt2020:in_range=tv:out_range=pc:flags=accurate_rnd+full_chroma_int`, format: "rgb48le", to: 0.01 })) {
      const view = new DataView(data.buffer, data.byteOffset)
      const pixels = Array.from({ length: width * height }, (_, at) => [0, 1, 2].map((channel) => (view.getUint16(6 * at + 2 * channel, true) * 4095) / 65535))
      const mean = (values: ReadonlyArray<number>) => values.reduce((sum, value) => sum + value, 0) / values.length
      return { maxRgb: mean(pixels.map((rgb) => Math.max(...rgb))), luma: mean(pixels.map(([r, g, b]) => 0.2627 * r! + 0.678 * g! + 0.0593 * b!)) }
    }
    throw new Error("no picture")
  }

  it("writes each frame's RPU of its measured max-RGB L1, its letterbox as L5 and its HDR10 metadata as L6, under a profile 8.1 record", () =>
    withDir(async (dir) => {
      const orange = await writeVideo(join(dir, "orange.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, paint: solid([255, 128, 0]) })
      await encodedTo(dir, whole(orange), [
        { ...RUNG, name: "passthrough", size: { width: 320, fit: "fill" }, position: { left: 0, top: 20, width: 320, height: 140 }, dolbyVision: { l6Mode: "passthrough" } },
        { ...RUNG, name: "specify", dolbyVision: { l6Mode: "specify", l6Metadata: { maxCll: 1000, maxFall: 400 } } }
      ])
      const level1 = { minPq: 2212, maxPq: 2212, avgPq: 2212 }
      const decoded = await measuredOf(join(dir, "passthrough.mp4"), "crop=320:140:0:20")
      assert.closeTo(decoded.maxRgb, level1.avgPq, 8, `the coded picture's own max-RGB: ${decoded.maxRgb}`)
      assert.isBelow(decoded.luma, level1.avgPq - 200, "luma alone would understate the orange")
      const mastering = { maxDisplayMasteringLuminance: 1000, minDisplayMasteringLuminance: 50 }
      const expected = {
        passthrough: { level5: { left: 0, right: 0, top: 20, bottom: 20 }, level6: { ...mastering, maxContentLightLevel: 800, maxFrameAverageLightLevel: 300 } },
        specify: { level5: { left: 0, right: 0, top: 0, bottom: 0 }, level6: { ...mastering, maxContentLightLevel: 1000, maxFrameAverageLightLevel: 400 } }
      }
      for (const [name, { level5, level6 }] of Object.entries(expected)) {
        const { dolbyVision, rpus } = await rpusOf(join(dir, `${name}.mp4`))
        assert.deepStrictEqual(dolbyVision, { profile: 8, level: 1, blSignalCompatibilityId: 1, rpuPresent: true, elPresent: false, blPresent: true })
        assert.deepStrictEqual(rpus, rpus.map((_, frame) => [hexOf(buildDolbyVisionProfile81Rpu({ sceneCut: frame % 25 === 0, level1, level5, level6 }))]), `${name}: one RPU a frame, a scene cut on each key frame`)
        const frames = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_frames", "-of", "json", join(dir, `${name}.mp4`)], { maxBuffer: 64 << 20 }).toString()
        assert.strictEqual(frames.split('"Dolby Vision RPU Data"').length - 1, rpus.length, `${name}: every RPU after its frame's slices, where FFmpeg reads it`)
      }
    }))

  it("refuses it on a codec without RPUs, over pictures that are not HDR10, and over a source that carries Dolby Vision", () =>
    withDir(async (dir) => {
      const white = await writeVideo(join(dir, "white.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 3, frameRate: 25, paint: solid([255, 255, 255]) })
      const refusalOf = (source: string, rung: VideoRendition) => encodedTo(dir, whole(source), [{ ...rung, name: "refused" }]).then(() => "", String)
      assert.match(await refusalOf(white, { ...AVC, colorSpaceConversion: "force-hdr10", hdr10Metadata: MASTERED, dolbyVision: { l6Mode: "passthrough" } }), /rides in HEVC/)
      assert.match(await refusalOf(white, { ...HEVC, dolbyVision: { l6Mode: "passthrough" } }), /other than BT.2020 PQ/)
      assert.match(await refusalOf(join(import.meta.dirname, "fixtures", "dolby-vision-8.1.mp4"), { ...RUNG, height: 90, dolbyVision: { l6Mode: "passthrough" } }), /carries Dolby Vision/)
    }))
})
