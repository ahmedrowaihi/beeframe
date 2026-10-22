import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { FilePathSource, Quality } from "mediabunny"
import { type VideoRendition } from "./Encode.ts"
import { REPRODUCIBLE, refuseRung } from "./Coding.ts"
import { extractTimedText, parseSrt, textOf } from "./Captions.ts"
import { extractCea608 } from "./Cea608.ts"
import { extractCea708 } from "./Cea708.ts"
import { round3 } from "beeframe/base/Numbers"
import { assetOf, encodedTo, LOSSLESS, moving, mp4sIn, noisy, picturesOf, rgbAt, solid, withDir, writeVideo, ffprobeJson } from "./fixtures/Media.ts"

const RUNG: VideoRendition = { type: "video", codec: "avc", height: 180, quality: new Quality({ quantizer: 0 }) }

/** SAFETY: ffprobe's `-of json` writes `streams` under these names, each read as the assertions compare it. */
const streamOf = (file: string) =>
  (ffprobeJson(file, ["-count_frames", "-select_streams", "v:0", "-show_streams"]) as {
    readonly streams: ReadonlyArray<{ readonly width: number; readonly height: number; readonly color_primaries?: string; readonly color_transfer?: string; readonly chroma_location?: string; readonly r_frame_rate: string; readonly nb_read_frames: string }>
  }).streams[0]!

const meanOf = async (file: string) => {
  let [sum, count] = [0, 0]
  for await (const { data } of picturesOf(file, { graph: "", format: "gray" })) {
    for (const value of data) sum += value
    count += data.length
  }
  return sum / count
}

/** The mean absolute difference of each luma pixel from its right neighbour: how much fine detail a picture keeps. */
const detailOf = async (file: string) => {
  let [sum, count] = [0, 0]
  for await (const { data } of picturesOf(file, { graph: "", format: "gray" })) {
    for (let at = 1; at < data.length; at++) sum += Math.abs(data[at]! - data[at - 1]!)
    count += data.length
  }
  return sum / count
}

/** How much each frame's luma differs from the one before it, averaged. */
const flickerOf = async (file: string) => {
  let [sum, count] = [0, 0]
  let last: Uint8Array | undefined
  for await (const { data } of picturesOf(file, { graph: "", format: "gray" })) {
    if (last !== undefined) for (let at = 0; at < data.length; at++) sum += Math.abs(data[at]! - last[at]!)
    count += data.length
    last = data.slice()
  }
  return sum / count
}

describe("MediaConvert's picture filters", { timeout: 180_000 }, () => {
  it("centres a smaller picture unenlarged in black under contain-no-upscale, and scales a larger one down", () =>
    withDir(async (dir) => {
      const small = await writeVideo(join(dir, "small.mp4"), { ...LOSSLESS, width: 160, height: 90, frames: 2, frameRate: 25, paint: solid([255, 255, 255]) })
      const large = await writeVideo(join(dir, "large.mp4"), { ...LOSSLESS, width: 640, height: 360, frames: 2, frameRate: 25, paint: solid([255, 255, 255]) })
      const rung: VideoRendition = { ...RUNG, height: 180, size: { width: 320, fit: "contain-no-upscale" } }
      await encodedTo({ source: new FilePathSource(small), renditions: [{ ...rung, name: "kept" }], targetOf: mp4sIn(dir) })
      await encodedTo({ source: new FilePathSource(large), renditions: [{ ...rung, name: "shrunk" }], targetOf: mp4sIn(dir) })
      const kept = streamOf(join(dir, "kept.mp4"))
      assert.deepStrictEqual([kept.width, kept.height], [320, 180])
      const { data } = await rgbAt(join(dir, "kept.mp4"), 0)
      const at = (x: number, y: number) => data[(y * 320 + x) * 3]!
      assert.isAbove(at(160, 90), 240, "the centre is the source's white")
      assert.isBelow(at(70, 90), 20, "left of the 160-wide picture is black, not the source enlarged")
      assert.isAbove(at(82, 47), 240, "the picture's own corner, unscaled, at (80, 45)")
      assert.isBelow(at(160, 40), 20, "above it is black")
      const shrunk = await rgbAt(join(dir, "shrunk.mp4"), 0)
      assert.isAbove(shrunk.data[(5 * 320 + 5) * 3]!, 240, "a larger picture fills the rung")
    }))

  it("converts into Display P3, SDR and PQ, stating its primaries and transfer", () =>
    withDir(async (dir) => {
      const red = await writeVideo(join(dir, "red.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 2, frameRate: 25, paint: solid([255, 0, 0]) })
      const hevc: VideoRendition = { ...RUNG, codec: "hevc", quality: new Quality({ quantizer: 4 }) }
      await encodedTo({ source: new FilePathSource(red), renditions: [{ ...RUNG, name: "d65", colorSpaceConversion: "force-p3d65-sdr" }, { ...hevc, name: "hdr", colorSpaceConversion: "force-p3d65-hdr" }, { ...RUNG, name: "plain" }], targetOf: mp4sIn(dir) })
      assert.deepStrictEqual([streamOf(join(dir, "d65.mp4")).color_primaries, streamOf(join(dir, "d65.mp4")).color_transfer], ["smpte432", "bt709"])
      assert.deepStrictEqual([streamOf(join(dir, "hdr.mp4")).color_primaries, streamOf(join(dir, "hdr.mp4")).color_transfer], ["smpte432", "smpte2084"])
      const [plain, d65] = await Promise.all(["plain", "d65"].map(async (name) => (await rgbAt(join(dir, `${name}.mp4`), 0, "format=rgb24")).data))
      assert.isAbove(plain![(90 * 320 + 160) * 3]! - d65![(90 * 320 + 160) * 3]!, 15, `BT.709 red is inside P3, so its coded red falls: ${plain![(90 * 320 + 160) * 3]} against ${d65![(90 * 320 + 160) * 3]}`)
    }))

  it("converts into DCI-P3 on SMPTE ST 428's 2.6 gamma, stating its primaries and transfer", () =>
    withDir(async (dir) => {
      const red = await writeVideo(join(dir, "red.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 2, frameRate: 25, paint: solid([255, 0, 0]) })
      await encodedTo({ source: new FilePathSource(red), renditions: [{ ...RUNG, name: "dci", colorSpaceConversion: "force-p3dci" }, { ...RUNG, name: "plain" }], targetOf: mp4sIn(dir) })
      assert.deepStrictEqual([streamOf(join(dir, "dci.mp4")).color_primaries, streamOf(join(dir, "dci.mp4")).color_transfer], ["smpte431", "smpte428"])
      const [plain, dci] = await Promise.all(["plain", "dci"].map(async (name) => (await rgbAt(join(dir, `${name}.mp4`), 0, "format=rgb24")).data))
      const centre = (90 * 320 + 160) * 3
      assert.isAbove(plain![centre]! - dci![centre]!, 15, `BT.709 red is inside DCI-P3, so its coded red falls: ${plain![centre]} against ${dci![centre]}`)
      const grey = await writeVideo(join(dir, "grey.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 2, frameRate: 25, paint: solid([128, 128, 128]) })
      await encodedTo({ source: new FilePathSource(grey), renditions: [{ ...RUNG, name: "greydci", colorSpaceConversion: "force-p3dci" }], targetOf: mp4sIn(dir) })
      const [before, after] = [await meanOf(grey), await meanOf(join(dir, "greydci.mp4"))]
      assert.closeTo(after - before, 2, 1, `a grey keeps its primaries, and BT.1886's 2.4 gamma into ST 428's 2.6 at 48 of 52.37 nits lifts mid grey two codes: ${after} against ${before}`)
    }))

  it("tone maps HDR to SDR by MediaConvert's preserve-details (Hable) or vibrant (Möbius) curve", () =>
    withDir(async (dir) => {
      const grey = await writeVideo(join(dir, "grey.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 3, frameRate: 25, paint: solid([200, 200, 200]) })
      await encodedTo({ source: new FilePathSource(grey), renditions: [{ ...RUNG, codec: "hevc", quality: new Quality({ quantizer: 4 }), name: "hdr", colorSpaceConversion: "force-hdr10" }], targetOf: mp4sIn(dir) })
      await encodedTo({ source: new FilePathSource(join(dir, "hdr.mp4")), renditions: [{ ...RUNG, name: "details", dynamicRange: "sdr", toneMapper: "preserve-details" }, { ...RUNG, name: "vibrant", dynamicRange: "sdr", toneMapper: "vibrant" }], targetOf: mp4sIn(dir) })
      const [details, vibrant] = await Promise.all([meanOf(join(dir, "details.mp4")), meanOf(join(dir, "vibrant.mp4"))])
      assert.isAbove(vibrant - details, 10, `Möbius keeps mid-tones brighter than Hable: ${vibrant} against ${details}`)
      assert.strictEqual(streamOf(join(dir, "vibrant.mp4")).color_transfer, "bt709")
    }))

  it("states the chroma position it resamples to in the VUI", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 2, frameRate: 25, paint: moving(3) })
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "center", chromaPosition: "force-center" }, { ...RUNG, codec: "hevc", quality: new Quality({ quantizer: 4 }), name: "topleft", chromaPosition: "force-top-left" }], targetOf: mp4sIn(dir) })
      assert.strictEqual(streamOf(join(dir, "center.mp4")).chroma_location, "center")
      assert.strictEqual(streamOf(join(dir, "topleft.mp4")).chroma_location, "topleft")
    }))

  it("deblocks, sharpens and adds texture before scaling as MediaConvert's input filters", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 4, frameRate: 25, paint: moving(5) })
      const flat = await writeVideo(join(dir, "flat.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 4, frameRate: 25, paint: solid([128, 128, 128]) })
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "plain" }, { ...RUNG, name: "sharp", inputFilter: { deblock: false, sharpening: "high", addTexture: false } }], targetOf: mp4sIn(dir) })
      await encodedTo({ source: new FilePathSource(flat), renditions: [{ ...RUNG, name: "flat" }, { ...RUNG, name: "textured", inputFilter: { deblock: true, sharpening: "off", addTexture: true } }], targetOf: mp4sIn(dir) })
      const [plain, sharp] = await Promise.all([detailOf(join(dir, "plain.mp4")), detailOf(join(dir, "sharp.mp4"))])
      assert.isAbove(sharp, plain * 1.05, `sharpened: ${sharp} against ${plain}`)
      const [still, textured] = [await flickerOf(join(dir, "flat.mp4")), await flickerOf(join(dir, "textured.mp4"))]
      assert.isAbove(textured, still + 0.5, `temporal grain changes every frame: ${textured} against ${still}`)
    }))

  it("reduces noise through each of MediaConvert's kernels, and sharpens through its sharpen kernel", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "noisy.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 8, frameRate: 25, paint: noisy(solid([128, 128, 128]), 30, 7) })
      const blurs = [["mean", 2], ["gaussian", 2], ["lanczos", 1], ["conserve", 2], ["bilateral", 4]] as const
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "plain" }, { ...RUNG, name: "sharpen", noiseReducer: { filter: "sharpen", strength: 1.5 } }, { ...RUNG, name: "temporal", noiseReducer: { filter: "temporal", strength: 40 } }, ...blurs.map(([filter, strength]) => ({ ...RUNG, name: filter, noiseReducer: { filter, strength } }))], targetOf: mp4sIn(dir) })
      const plain = await detailOf(join(dir, "plain.mp4"))
      for (const [filter] of blurs) {
        const reduced = await detailOf(join(dir, `${filter}.mp4`))
        assert.isBelow(reduced, plain * 0.9, `${filter}: ${reduced} against ${plain}`)
      }
      const [flicker, temporal] = [await flickerOf(join(dir, "plain.mp4")), await flickerOf(join(dir, "temporal.mp4"))]
      assert.isBelow(temporal, flicker * 0.85, `the temporal kernel steadies frame to frame: ${temporal} against ${flicker}`)
      assert.isAbove(await detailOf(join(dir, "sharpen.mp4")), plain, "the sharpen kernel adds edge contrast")
    }))

  it("embeds sidecar captions as pop-on CEA-608 CC1, and upconverted onto CEA-708 service 1, shown from each caption's start and erased at its end", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 100, frameRate: 25, paint: solid([0, 0, 0]) })
      const captions = parseSrt("1\n00:00:00,400 --> 00:00:01,600\nFirst line\n\n2\n00:00:02,000 --> 00:00:03,200\nSecond one, a longer row to wrap\nover two rows\n")
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "captioned", embeddedCaptions: { captions, cea708: false } }, { ...RUNG, codec: "hevc", quality: new Quality({ quantizer: 4 }), name: "hevc", embeddedCaptions: { captions, cea708: true } }], targetOf: mp4sIn(dir) })
      for (const name of ["captioned", "hevc"]) {
        const read = await extractCea608(new FilePathSource(join(dir, `${name}.mp4`)), 1)
        assert.deepStrictEqual(read.map((caption) => textOf(caption)), ["First line", "Second one, a longer row to wrap\nover two rows"], name)
        for (const [at, [start, end]] of [[400, 1600], [2000, 3200]].entries()) {
          assert.closeTo(read[at]!.start, start!, 40, `${name}: from the frame its load completes on, one frame after its start when it holds more than one frame's 31 pairs`)
          assert.strictEqual(read[at]!.end, end!, name)
        }
      }
      assert.deepStrictEqual(await extractCea708(new FilePathSource(join(dir, "captioned.mp4")), 1), [], "608 alone unless upconverted")
      const upconverted = await extractCea708(new FilePathSource(join(dir, "hevc.mp4")), 1)
      assert.deepStrictEqual(upconverted.map((caption) => textOf(caption)), ["First line", "Second one, a longer row to wrap\nover two rows"])
      for (const [at, [start, end]] of [[400, 1600], [2000, 3200]].entries()) {
        assert.closeTo(upconverted[at]!.start, start!, 80, "within two frames of its 608, which goes first")
        assert.closeTo(upconverted[at]!.end, end!, 80)
      }
      assert.deepStrictEqual(upconverted[0]!.placement, { line: 82, lineAlign: "end", position: 50, positionAlign: "center", size: round3((32 * 80) / 42) })
    }))

  it("embeds an MXF timed text track file's captions as CEA-608 CC1", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 375, frameRate: 25, paint: solid([0, 0, 0]) })
      const captions = (await extractTimedText(new FilePathSource(assetOf("imsc-timed-text.mxf")))).slice(0, 2)
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "captioned", embeddedCaptions: { captions, cea708: false } }], targetOf: mp4sIn(dir) })
      const read = await extractCea608(new FilePathSource(join(dir, "captioned.mp4")), 1)
      assert.deepStrictEqual(read.map((caption) => textOf(caption)), ["10% in from each side", "Upper left quadrant\nDark gray region color"])
      for (const [at, { end }] of captions.entries()) assert.closeTo(read[at]!.end, end, 80)
    }))

  it("refuses embedded captions and a chroma position on a codec with no VUI or SEI to state them, and hard telecine beside a frame rate", () => {
    assert.throws(() => refuseRung({ ...RUNG, codec: "vp9", quality: new Quality({ bitrate: 1e6 }), embeddedCaptions: { captions: [], cea708: false } }, REPRODUCIBLE), /SEI/)
    assert.throws(() => refuseRung({ ...RUNG, codec: "vp9", quality: new Quality({ bitrate: 1e6 }), chromaPosition: "force-center" }, REPRODUCIBLE), /VUI/)
    assert.throws(() => refuseRung({ ...RUNG, telecine: "hard", frameRate: 30 }, REPRODUCIBLE), /telecine/)
  })

  it("reaches a frame rate by motion-compensated interpolation, and hard telecines 23.976 to 29.97", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "film.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 24, frameRate: 24000 / 1001, paint: moving(9) })
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "mci", frameRate: 60000 / 1001, frameRateConversion: "motion-compensated" }, { ...RUNG, name: "telecined", telecine: "hard" }], targetOf: mp4sIn(dir) })
      const mci = streamOf(join(dir, "mci.mp4"))
      assert.strictEqual(mci.r_frame_rate, "60000/1001")
      assert.closeTo(Number(mci.nb_read_frames), 58, 4, "the last source frame's interval has no next frame to interpolate towards")
      const telecined = streamOf(join(dir, "telecined.mp4"))
      assert.strictEqual(telecined.r_frame_rate, "30000/1001")
      assert.closeTo(Number(telecined.nb_read_frames), 30, 1)
    }))
})
