import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, EncodedPacketSink, FilePathSource, FilePathTarget, Input, Quality, VideoSample } from "mediabunny"
import { FilterAPI } from "node-av"
import { BURN_IN_STYLE, COLOR_CORRECTOR_DEFAULTS, encode, MXF_START_TIMECODE, type MxfRendition, type TimecodeBurnIn, type VideoRendition, EMBEDDED_TIMECODE, ZERO_BASED_TIMECODE } from "./Encode.ts"
import { MPEG2_422, REPRODUCIBLE, avcIntra } from "./Coding.ts"
import { parseSrt } from "./Captions.ts"
import { encodedTo, FONT, LOSSLESS, meanDifference, moving, mp4sIn, noisy, type Painter, picturesOf, pngOf, rgbAt, solid, videoOf, withDir, writeVideo, ffprobeJson } from "./fixtures/Media.ts"
import { avFrameOf, BT709 } from "./Conversions.ts"

const TIMECODE: TimecodeBurnIn = { fontFile: FONT, fontSize: 24, position: "top-left", prefix: "TC ", frameRate: 25, start: ZERO_BASED_TIMECODE }

const RUNG: VideoRendition = { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 4_000_000 }) }

/** `text` as the timecode stage draws it, top left on a black 320x180 picture, through node-av's own `drawtext`: the reference a burned frame is held to. */
const referenceOf = async (text: string) => {
  using black = new VideoSample(new Uint8Array(320 * 180 * 1.5).fill(16, 0, 320 * 180).fill(128, 320 * 180), { format: "I420", codedWidth: 320, codedHeight: 180, timestamp: 0, duration: 0.04, colorSpace: BT709 })
  using frame = await avFrameOf(black)
  using filter = FilterAPI.create(`drawtext=fontfile=${FONT}:text='${text.replaceAll(":", "\\:")}':fontsize=24:fontcolor=white:box=1:boxcolor=black:boxborderw=3:x=12:y=12,format=rgb24`, {})
  const [picture] = [...(await filter.processAll(frame)), ...(await filter.processAll(null))]
  using drawn = picture!
  const plane = drawn.data![0]!
  return Uint8Array.from({ length: 320 * 180 * 3 }, (_, at) => plane[Math.floor(at / 960) * drawn.linesize[0]! + (at % 960)]!)
}

/** The band of a 320-wide RGB picture the top-left timecode is drawn in. */
const bandOf = (rgb: Uint8Array) => Uint8Array.from({ length: 60 * 240 * 3 }, (_, at) => rgb[Math.floor(at / 720) * 960 + (at % 720)]!)

const differenceOf = (a: Uint8Array, b: Uint8Array) => meanDifference(bandOf(a), bandOf(b))

/** Detail as the mean magnitude of each pixel's discrete Laplacian, over every frame's luma. */
const detailOf = async (file: string) => {
  let [sum, count] = [0, 0]
  for await (const { data } of picturesOf(file, { graph: "", format: "gray" })) {
    for (let y = 1; y < 179; y++) {
      for (let x = 1; x < 319; x++) {
        const at = y * 320 + x
        sum += Math.abs(4 * data[at]! - data[at - 1]! - data[at + 1]! - data[at - 320]! - data[at + 320]!)
        count++
      }
    }
  }
  return sum / count
}

describe("picture stages", { timeout: 180_000 }, () => {
  it("burns each frame's own timecode in, its prefix first, matching the frame's number and no other", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "black.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 75, frameRate: 25, keyFrameInterval: 1, paint: solid([0, 0, 0]) })
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "timecode", timecodeBurnIn: TIMECODE }, { ...RUNG, name: "corner", timecodeBurnIn: { ...TIMECODE, position: "bottom-right" } }], targetOf: mp4sIn(dir) })
      for (const [seconds, shown] of [[1.48, "00:00:01:12"], [2.96, "00:00:02:24"]] as const) {
        const { data } = await rgbAt(join(dir, "timecode.mp4"), seconds)
        const [own, ...others] = await Promise.all([shown, "00:00:01:11", "00:00:01:13", "00:00:02:23", "00:00:00:00"].filter((text, at) => at === 0 || text !== shown).map(async (text) => differenceOf(data, await referenceOf(`TC ${text}`))))
        for (const other of others) assert.isBelow(own!, other! / 2, `the frame at ${seconds} s reads TC ${shown}: ${own} against ${others.join(", ")}`)
      }
      const corner = await rgbAt(join(dir, "corner.mp4"), 1.48)
      const brightest = (rows: readonly [number, number], columns: readonly [number, number]) => {
        let max = 0
        for (let y = rows[0]; y < rows[1]; y++) for (let x = columns[0] * 3; x < columns[1] * 3; x++) max = Math.max(max, corner.data[y * 960 + x]!)
        return max
      }
      assert.isAbove(brightest([140, 180], [160, 320]), 200, "drawn bottom right")
      assert.isBelow(brightest([0, 60], [0, 160]), 40, "and nowhere top left")
    }))

  it("counts the burned timecode from a specified start, and as SMPTE drop-frame at 29.97 when the start is written with a semicolon", () =>
    withDir(async (dir) => {
      const [pal, ntsc] = await Promise.all(([["pal", 25], ["ntsc", 30000 / 1001]] as const).map(([name, frameRate]) => writeVideo(join(dir, `${name}.source.mp4`), { ...LOSSLESS, width: 320, height: 180, frames: 60, frameRate, keyFrameInterval: 1, paint: solid([0, 0, 0]) })))
      await encodedTo({ source: new FilePathSource(pal!), renditions: [{ ...RUNG, name: "hour", timecodeBurnIn: { ...TIMECODE, start: "01:00:00:00" } }], targetOf: mp4sIn(dir) })
      await encodedTo({ source: new FilePathSource(ntsc!), renditions: [{ ...RUNG, name: "drop", timecodeBurnIn: { ...TIMECODE, frameRate: 30000 / 1001, start: "00:00:59;00" } }], targetOf: mp4sIn(dir) })
      for (const [name, seconds, shown, near] of [["hour", 1.48, "01:00:01:12", ["00:00:01:12", "01:00:01:11"]], ["drop", 30.5 / (30000 / 1001), "00:01:00;02", ["00:01:00;00", "00:01:00:00", "00:00:59;29"]]] as const) {
        const { data } = await rgbAt(join(dir, `${name}.mp4`), seconds)
        const [own, ...others] = await Promise.all([shown, ...near].map(async (text) => differenceOf(data, await referenceOf(`TC ${text}`))))
        for (const other of others) assert.isBelow(own!, other! / 2, `${name} at ${seconds} s reads TC ${shown}: ${own} against ${others.join(", ")}`)
      }
    }))

  it("burns the source's embedded timecode from its first frame, drop-frame as the source's is, and counts from zero when the source carries none", () =>
    withDir(async (dir) => {
      const ntsc = join(dir, "tmcd.mov")
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=30000/1001", "-frames:v", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-timecode", "01:00:00;00", ntsc])
      const pal = await writeVideo(join(dir, "plain.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 40, frameRate: 25, keyFrameInterval: 1, paint: solid([0, 0, 0]) })
      await encodedTo({ source: new FilePathSource(ntsc), renditions: [{ ...RUNG, name: "embedded", timecodeBurnIn: { ...TIMECODE, frameRate: 30000 / 1001, start: EMBEDDED_TIMECODE } }], targetOf: mp4sIn(dir) })
      await encodedTo({ source: new FilePathSource(pal), renditions: [{ ...RUNG, name: "none", timecodeBurnIn: { ...TIMECODE, start: EMBEDDED_TIMECODE } }], targetOf: mp4sIn(dir) })
      for (const [name, seconds, shown, near] of [["embedded", 0, "01:00:00;00", ["01:00:00:00", "01:00:00;01", "00:00:00;00"]], ["none", 1.48, "00:00:01:12", ["01:00:01:12", "00:00:01:11"]]] as const) {
        const { data } = await rgbAt(join(dir, `${name}.mp4`), seconds)
        const [own, ...others] = await Promise.all([shown, ...near].map(async (text) => differenceOf(data, await referenceOf(`TC ${text}`))))
        for (const other of others) assert.isBelow(own!, other! / 2, `${name} at ${seconds} s reads TC ${shown}: ${own} against ${others.join(", ")}`)
      }
    }))

  it("refuses a drop-frame start at a whole frame rate", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "black.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 10, frameRate: 25, keyFrameInterval: 1, paint: solid([0, 0, 0]) })
      const error = await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "drop", timecodeBurnIn: { ...TIMECODE, start: "00:00:00;00" } }], targetOf: mp4sIn(dir) }).catch((caught: Error) => caught)
      assert.match(String(error), /drop-frame timecode/)
    }))

  it("reduces a noisy source's noise through hqdn3d or nlmeans, and leaves a rung without a noise reducer as noisy as the source", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "noisy.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25, paint: noisy(solid([128, 128, 128]), 20, 7), quality: new Quality({ bitrate: 20_000_000 }) })
      const lossless = { ...RUNG, quality: new Quality({ quantizer: 0 }) }
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...lossless, name: "plain" }, { ...lossless, name: "hqdn3d", noiseReducer: { filter: "hqdn3d", strength: 16 } }, { ...lossless, name: "nlmeans", noiseReducer: { filter: "nlmeans", strength: 8 } }], targetOf: mp4sIn(dir) })
      const [original, plain, hqdn3d, nlmeans] = await Promise.all([source, ...["plain", "hqdn3d", "nlmeans"].map((name) => join(dir, `${name}.mp4`))].map(detailOf))
      assert.closeTo(plain!, original!, original! * 0.02, `the plain rung keeps the source's noise: ${plain} against ${original}`)
      assert.isBelow(hqdn3d!, original! * 0.6, `hqdn3d: ${hqdn3d} against ${original}`)
      assert.isBelow(nlmeans!, original! * 0.6, `nlmeans: ${nlmeans} against ${original}`)
    }))

  it("colour corrects a rung's brightness, contrast, saturation, hue and gamma, and leaves a rung without one as the source is", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "red.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 5, frameRate: 25, paint: solid([180, 60, 60]) })
      const lossless = { ...RUNG, quality: new Quality({ quantizer: 0 }) }
      const corrected = { plain: undefined, brighter: { brightness: 70 }, flatter: { contrast: 25 }, grey: { saturation: 1 }, turned: { hue: 180 }, darker: { gamma: 0.5 } }
      await encodedTo({ source: new FilePathSource(source), renditions: Object.entries(corrected).map(([name, change]) => (change === undefined ? { ...lossless, name } : { ...lossless, name, colorCorrector: { ...COLOR_CORRECTOR_DEFAULTS, ...change } })), targetOf: mp4sIn(dir) })
      const rgbOf = async (name: string) => {
        const { data } = await rgbAt(join(dir, `${name}.mp4`), 0.08)
        const at = (90 * 320 + 160) * 3
        return [data[at]!, data[at + 1]!, data[at + 2]!] as const
      }
      const [plain, brighter, flatter, grey, turned, darker] = await Promise.all(Object.keys(corrected).map(rgbOf))
      const lumaOf = ([r, g, b]: readonly [number, number, number]) => 0.2126 * r + 0.7152 * g + 0.0722 * b
      for (const [channel, value] of plain!.entries()) assert.closeTo(value, [180, 60, 60][channel]!, 3, `the plain rung keeps the source's colour: ${plain!.join(",")}`)
      assert.isAbove(lumaOf(brighter!), lumaOf(plain!) + 30, `brighter: ${brighter!.join(",")} against ${plain!.join(",")}`)
      assert.isBelow(Math.abs(lumaOf(flatter!) - 128), Math.abs(lumaOf(plain!) - 128) * 0.75, `less contrast brings the picture towards mid grey: ${flatter!.join(",")} against ${plain!.join(",")}`)
      assert.isBelow(Math.max(...grey!) - Math.min(...grey!), 8, `no saturation is grey: ${grey!.join(",")}`)
      assert.isAbove(turned![1], turned![0], `turned half way round, red is cyan: ${turned!.join(",")}`)
      assert.isAbove(turned![2], turned![0], `turned half way round, red is cyan: ${turned!.join(",")}`)
      assert.isBelow(lumaOf(darker!), lumaOf(plain!) - 10, `a gamma under 1 darkens: ${darker!.join(",")} against ${plain!.join(",")}`)
    }))

  it("reaches a rung's frame rate by blending neighbouring frames, where dropping and repeating copies them", () =>
    withDir(async (dir) => {
      const ramp: Painter = (planes, frame) => {
        planes.y.fill(16 + frame * 8)
        planes.u.fill(128)
        planes.v.fill(128)
      }
      const source = await writeVideo(join(dir, "ramp.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25, keyFrameInterval: 1, paint: ramp })
      const lossless = { ...RUNG, quality: new Quality({ quantizer: 0 }), frameRate: 50 }
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...lossless, name: "repeated" }, { ...lossless, name: "blended", frameRateConversion: "interpolate" }], targetOf: mp4sIn(dir) })
      const lumasOf = async (file: string) => {
        const lumas: Array<number> = []
        for await (const { data } of picturesOf(file, { graph: "", format: "gray" })) lumas.push(data.reduce((sum, value) => sum + value, 0) / data.length)
        return lumas
      }
      const [original, repeated, blended] = await Promise.all([source, ...["repeated", "blended"].map((name) => join(dir, `${name}.mp4`))].map(lumasOf))
      const copies = (lumas: ReadonlyArray<number>) => lumas.filter((luma) => original!.some((level) => Math.abs(level - luma) < 0.5)).length
      assert.strictEqual(original!.length, 25)
      assert.strictEqual(repeated!.length, 50)
      assert.strictEqual(blended!.length, 50)
      assert.strictEqual(copies(repeated!), repeated!.length, "dropping and repeating writes only the source's own frames")
      const between = blended!.filter((luma, at) => at > 0 && at < blended!.length - 1 && luma > blended![at - 1]! + 1 && luma < blended![at + 1]! - 1 && copies([luma]) === 0)
      assert.isAtLeast(between.length, 20, `frames that differ from both neighbours and from every source frame, between them: ${blended!.map(Math.round).join(" ")}`)
    }))

  it("cuts a letterbox away by a crop rectangle before scaling, the rung's width following the rectangle, and places a picture into a position with black around it", () =>
    withDir(async (dir) => {
      const red = solid([200, 40, 40])
      const letterboxed: Painter = (planes, frame) => {
        red(planes, frame)
        const { u, v, width, y } = planes
        for (const rows of [[0, 30], [150, 180]]) {
          y.fill(16, rows[0]! * width, rows[1]! * width)
          u.fill(128, (rows[0]! / 2) * (width / 2), (rows[1]! / 2) * (width / 2))
          v.fill(128, (rows[0]! / 2) * (width / 2), (rows[1]! / 2) * (width / 2))
        }
      }
      const source = await writeVideo(join(dir, "boxed.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 5, frameRate: 25, paint: letterboxed })
      const lossless = { ...RUNG, quality: new Quality({ quantizer: 0 }) }
      await encodedTo({ source: new FilePathSource(source), renditions: [
        { ...lossless, name: "cropped", height: 120, crop: { left: 0, top: 30, width: 320, height: 120 } },
        { ...lossless, name: "placed", position: { left: 160, top: 0, width: 160, height: 90 } }
      ], targetOf: mp4sIn(dir) })
      const cropped = await rgbAt(join(dir, "cropped.mp4"), 0.08)
      assert.deepStrictEqual([cropped.width, cropped.height], [320, 120])
      for (const row of [0, 60, 119]) assert.isAbove(cropped.data[(row * 320 + 160) * 3]!, 150, `row ${row} of the cropped rung is picture, not the letterbox`)
      const placed = await rgbAt(join(dir, "placed.mp4"), 0.08)
      assert.deepStrictEqual([placed.width, placed.height], [320, 180])
      const rgb = (x: number, y: number) => Array.from(placed.data.subarray((y * 320 + x) * 3, (y * 320 + x) * 3 + 3))
      assert.isBelow(Math.max(...rgb(40, 40)), 20, `left of the position is black: ${rgb(40, 40).join(",")}`)
      assert.isBelow(Math.max(...rgb(240, 150)), 20, `below the position is black: ${rgb(240, 150).join(",")}`)
      assert.isAbove(rgb(240, 45)[0]!, 150, `inside the position is the picture: ${rgb(240, 45).join(",")}`)
      assert.isBelow(Math.max(...rgb(240, 5)), 20, `the source's letterbox, scaled into the position, keeps its top bar: ${rgb(240, 5).join(",")}`)
    }))

  it("returns 2:3 pulled-down film to its own progressive frames by inverse telecine, every field pair from one film frame", () =>
    withDir(async (dir) => {
      const levelOf = (film: number) => 30 + 8 * film
      const FIELDS = [[0, 0], [1, 1], [1, 2], [2, 3], [3, 3]] as const
      const telecined: Painter = (planes, frame) => {
        const [top, bottom] = FIELDS[frame % 5]!.map((film) => levelOf(4 * Math.floor(frame / 5) + film))
        for (let row = 0; row < planes.height; row++) planes.y.fill(row % 2 === 0 ? top! : bottom!, row * planes.width, (row + 1) * planes.width)
        planes.u.fill(128)
        planes.v.fill(128)
      }
      const source = await writeVideo(join(dir, "telecined.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 30, frameRate: 30, paint: telecined })
      const lossless = { ...RUNG, quality: new Quality({ quantizer: 0 }) }
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...lossless, name: "plain" }, { ...lossless, name: "film", inverseTelecine: true }], targetOf: mp4sIn(dir) })
      const rowsOf = async (file: string) => {
        const frames: Array<readonly [number, number]> = []
        for await (const { data } of picturesOf(file, { graph: "", format: "gray" })) frames.push([data[90 * 320 + 160]!, data[91 * 320 + 160]!])
        return frames
      }
      const plain = await rowsOf(join(dir, "plain.mp4"))
      assert.strictEqual(plain.length, 30)
      assert.isAbove(plain.filter(([even, odd]) => Math.abs(even - odd) > 4).length, 10, "the telecined source's mixed frames are combed")
      const film = await rowsOf(join(dir, "film.mp4"))
      assert.strictEqual(film.length, 24, "every fifth frame is dropped")
      for (const [at, [even, odd]] of film.entries()) assert.isBelow(Math.abs(even - odd), 3, `film frame ${at}'s two fields are one frame's: ${even} and ${odd}`)
      const distinct = new Set(film.map(([even]) => Math.round(even / 4)))
      assert.strictEqual(distinct.size, 24, `each film frame once: ${film.map(([even]) => even).join(" ")}`)
      assert.closeTo((await videoOf(join(dir, "film.mp4"))).duration, 1, 0.05)
    }))

  it("fades an overlay in from its start and out to its end, and plays a PNG sequence and a video over the picture as motion overlays", () =>
    withDir(async (dir) => {
      const black = await writeVideo(join(dir, "black.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, paint: solid([0, 0, 0]) })
      const green = await writeVideo(join(dir, "green.mp4"), { ...LOSSLESS, width: 160, height: 90, frames: 25, frameRate: 25, paint: solid([30, 220, 30]) })
      const colours: ReadonlyArray<readonly [number, number, number]> = [[255, 255, 255], [220, 30, 30], [30, 30, 220]]
      const [white, red, blue] = await Promise.all(colours.map((rgb) => pngOf(32, 32, rgb)))
      await encodedTo({ source: new FilePathSource(black), renditions: [{
        ...RUNG,
        quality: new Quality({ quantizer: 0 }),
        name: "drawn",
        overlays: [{ png: white!, x: 0, y: 0, scale: 1, opacity: 1, start: 0, end: 2, fadeIn: 1, fadeOut: 0.5 }],
        motionOverlays: [
          { animation: { pngs: [red!, blue!], frameRate: 5 }, playback: "loop", x: 100, y: 0, scale: 1, opacity: 1, start: 0, end: 2 },
          { animation: new FilePathSource(green), playback: "once", x: 160, y: 90, scale: 1, opacity: 1, start: 0.5, end: 2 }
        ]
      }], targetOf: mp4sIn(dir) })
      const rgbOf = async (seconds: number, x: number, y: number) => Array.from((await rgbAt(join(dir, "drawn.mp4"), seconds)).data.subarray((y * 320 + x) * 3, (y * 320 + x) * 3 + 3))
      const fade = await Promise.all([0, 0.4, 0.8, 1.2, 1.76].map(async (seconds) => (await rgbOf(seconds, 16, 16))[1]!))
      assert.isBelow(fade[0]!, 20, `nothing at the start of a fade in: ${fade.join(" ")}`)
      assert.isAbove(fade[1]!, fade[0]! + 40, `rising: ${fade.join(" ")}`)
      assert.isAbove(fade[2]!, fade[1]! + 40, `rising: ${fade.join(" ")}`)
      assert.isAbove(fade[3]!, 240, `whole once faded in: ${fade.join(" ")}`)
      assert.closeTo(fade[4]!, 255 * 0.48, 25, `half way out 0.24 s from its end: ${fade.join(" ")}`)
      const sequence = await Promise.all([0.1, 0.3, 0.5, 0.7].map((seconds) => rgbOf(seconds, 116, 16)))
      assert.deepStrictEqual(sequence.map(([r, , b]) => (r! > b! ? "red" : "blue")), ["red", "blue", "red", "blue"], `the sequence at 5 frames a second, looped: ${sequence.map((rgb) => rgb.join(",")).join(" ")}`)
      const [before, during, after] = await Promise.all([0.2, 0.8, 1.8].map((seconds) => rgbOf(seconds, 240, 135)))
      assert.isBelow(during![0]!, 80)
      assert.isAbove(during![1]!, 180, `the video from its start at 0.5 s: ${during!.join(",")}`)
      assert.isBelow(Math.max(...before!, ...after!), 20, `not before its start, nor after its one second: ${before!.join(",")} ${after!.join(",")}`)
    }))

  it("burns captions in the style a rung states: their colour, outline, background and position", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "grey.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 5, frameRate: 25, paint: solid([90, 90, 90]) })
      const captions = parseSrt("1\n00:00:00,000 --> 00:00:01,000\nHHHHHHHH\n")
      const burnIn = { captions, fontFile: FONT, fontSize: 32 }
      const lossless = { ...RUNG, quality: new Quality({ quantizer: 0 }) }
      await encodedTo({ source: new FilePathSource(source), renditions: [
        { ...lossless, name: "plain", burnIn: { ...burnIn, style: BURN_IN_STYLE } },
        { ...lossless, name: "styled", burnIn: { ...burnIn, style: { ...BURN_IN_STYLE, fontColor: "yellow", backgroundOpacity: 0, outlineColor: "blue", outlineSize: 3, position: "top-center" } } }
      ], targetOf: mp4sIn(dir) })
      const bands = async (name: string) => {
        const { data } = await rgbAt(join(dir, `${name}.mp4`), 0.08)
        const band = (from: number, to: number) => {
          const [yellow, blue, dark] = [0, 0, 0].map(() => ({ count: 0 }))
          for (let y = from; y < to; y++) {
            for (let x = 0; x < 320; x++) {
              const [r, g, b] = [data[(y * 320 + x) * 3]!, data[(y * 320 + x) * 3 + 1]!, data[(y * 320 + x) * 3 + 2]!]
              if (r > 200 && g > 200 && b < 80) yellow!.count++
              if (b > 150 && r < 80 && g < 80) blue!.count++
              if (r < 50 && g < 50 && b < 50) dark!.count++
            }
          }
          return { yellow: yellow!.count, blue: blue!.count, dark: dark!.count }
        }
        return { top: band(0, 70), bottom: band(110, 180) }
      }
      const [plain, styled] = await Promise.all([bands("plain"), bands("styled")])
      assert.isAbove(plain.bottom.dark, 500, "the default box is dark, at the bottom")
      assert.strictEqual(plain.top.yellow + plain.top.dark, 0, "nothing at the top")
      assert.isAbove(styled.top.yellow, 100, "yellow text at the top")
      assert.isAbove(styled.top.blue, 100, "with a blue outline")
      assert.isBelow(styled.top.dark + styled.bottom.dark, plain.bottom.dark / 10, `and no box: ${styled.top.dark + styled.bottom.dark} dark pixels against the box's ${plain.bottom.dark}`)
    }))
})

describe("MXF input", { timeout: 300_000 }, () => {
  const FRAMES = 10
  /** The moving test picture with black where the timecode is drawn, so the burned text reads against its reference. */
  const banded: Painter = (planes, frame) => {
    moving(3)(planes, frame)
    for (let row = 0; row < planes.height / 3; row++) planes.y.fill(16, row * planes.width, row * planes.width + (planes.width * 3) / 4)
    const half = planes.width >> 1
    for (let row = 0; row < planes.height / 6; row++) for (const plane of [planes.u, planes.v]) plane.fill(128, row * half, row * half + (half * 3) / 4)
  }
  const PCM = { type: "audio", codec: "pcm-s24", quality: new Quality({ bitrate: 1 }) } as const
  const mxfOf = async (dir: string, source: string, name: string, video: MxfRendition["video"]) => {
    const file = join(dir, `${name}.mxf`)
    await encode({ source: new FilePathSource(source), renditions: [{ type: "muxed", container: "mxf", video, audio: [PCM], startTimecode: MXF_START_TIMECODE } satisfies MxfRendition], keyFrameInterval: 0.48, targetOf: () => new FilePathTarget(file), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(120_000) })
    return file
  }
  const timesOf = async (file: string) => {
    using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
    const times: Array<number> = []
    for await (const { timestamp } of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) times.push(timestamp)
    return times.toSorted((a, b) => a - b)
  }

  const sourceIn = (dir: string) => writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 1920, height: 1080, frames: FRAMES, frameRate: 25, paint: banded, tone: { frequency: 440, sampleRate: 48_000, channels: 1, seconds: FRAMES / 25, quality: new Quality({ bitrate: 128_000 }) } })

  /** `mxf` encoded to an AVC rung beside the same rung from its own MP4 source, held to it frame for frame, and to a rung burning `EMBEDDED_TIMECODE`. */
  const encodesLikeItsSource = async (dir: string, source: string, mxf: string, timecode: string) => {
    await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "mp4-rung" }], targetOf: mp4sIn(dir) })
    await encodedTo({ source: new FilePathSource(mxf), renditions: [{ ...RUNG, name: "mxf-rung" }, { ...RUNG, name: "mxf-timecode", timecodeBurnIn: { ...TIMECODE, start: EMBEDDED_TIMECODE } }], targetOf: mp4sIn(dir) })
    const encoded = join(dir, "mxf-rung.mp4")
    const [sent, made] = [await timesOf(mxf), await timesOf(encoded)]
    assert.lengthOf(sent, FRAMES, "the MXF read back whole")
    assert.lengthOf(made, FRAMES, "every frame encoded")
    made.forEach((time, at) => assert.closeTo(time - made[0]!, sent[at]! - sent[0]!, 0.001, `frame ${at} at its time`))
    assert.deepStrictEqual([(await videoOf(encoded)).width, (await videoOf(encoded)).height], [320, 180], "square pixels, as the MXF's 16:9 picture")
    for (const seconds of [0, (FRAMES - 1) / 25]) {
      const [own, ours] = [await rgbAt(join(dir, "mp4-rung.mp4"), seconds), await rgbAt(encoded, seconds)]
      let sum = 0
      for (let at = 0; at < own.data.length; at++) sum += Math.abs(own.data[at]! - ours.data[at]!)
      assert.isBelow(sum / own.data.length, 3, `at ${seconds} s: the picture the same rung makes from the MXF's own source`)
    }
    const { data } = await rgbAt(join(dir, "mxf-timecode.mp4"), 0)
    const [read, zero] = await Promise.all([timecode, ZERO_BASED_TIMECODE].map(async (text) => differenceOf(data, await referenceOf(`TC ${text}`))))
    assert.isBelow(read!, zero! / 2, `burned from TC ${timecode}: ${read} against ${zero}`)
  }

  it("encodes beeframe's own AVC-Intra 100 MXF as its source, and burns its start timecode as EMBEDDED_TIMECODE", () =>
    withDir(async (dir) => {
      const source = await sourceIn(dir)
      await encodesLikeItsSource(dir, source, await mxfOf(dir, source, "avc-intra", { type: "video", codec: "avc", height: 1080, quality: avcIntra(100) }), MXF_START_TIMECODE)
    }))

  it("encodes beeframe's own XDCAM HD422 MXF as its source, and burns its start timecode as EMBEDDED_TIMECODE", () =>
    withDir(async (dir) => {
      const source = await sourceIn(dir)
      await encodesLikeItsSource(dir, source, await mxfOf(dir, source, "xdcam", { type: "video", codec: "mpeg2", height: 1080, quality: new Quality({ bitrate: 50_000_000 }), encoder: { profile: MPEG2_422, maxBFrames: 2 } }), MXF_START_TIMECODE)
    }))

  it("encodes ffmpeg's OP1a MXF of all-intra H.264 4:2:2 10-bit as its source, and burns its start timecode as EMBEDDED_TIMECODE", () =>
    withDir(async (dir) => {
      const source = await sourceIn(dir)
      const mxf = join(dir, "ffmpeg.mxf")
      execFileSync("ffmpeg", ["-v", "error", "-i", source, "-c:v", "libx264", "-pix_fmt", "yuv422p10le", "-profile:v", "high422", "-g", "1", "-b:v", "50M", "-c:a", "pcm_s24le", "-timecode", "01:00:00:00", "-f", "mxf", mxf])
      await encodesLikeItsSource(dir, source, mxf, "01:00:00:00")
    }))

  it("encodes an IMF composition's cuts from its AVC-Intra track file, on the CPL's timeline", () =>
    withDir(async (dir) => {
      const source = await sourceIn(dir)
      await mxfOf(dir, source, "track", { type: "video", codec: "avc", height: 1080, quality: avcIntra(100) })
      const [file, cpl, track] = ["8c1f3a52-6a4b-4d1e-9b2a-0f6e2d7c1a01", "8c1f3a52-6a4b-4d1e-9b2a-0f6e2d7c1a02", "8c1f3a52-6a4b-4d1e-9b2a-0f6e2d7c1a03"]
      const resource = (n: number, entryPoint: number, duration: number) =>
        `<Resource><Id>urn:uuid:8c1f3a52-6a4b-4d1e-9b2a-0f6e2d7c1b0${n}</Id><EditRate>25 1</EditRate><IntrinsicDuration>${FRAMES}</IntrinsicDuration><EntryPoint>${entryPoint}</EntryPoint><SourceDuration>${duration}</SourceDuration><TrackFileId>urn:uuid:${file}</TrackFileId></Resource>`
      writeFileSync(join(dir, "CPL.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<CompositionPlaylist xmlns="http://www.smpte-ra.org/schemas/2067-3/2016" xmlns:cc="http://www.smpte-ra.org/schemas/2067-2/2016"><Id>urn:uuid:${cpl}</Id><ContentTitleText>cuts</ContentTitleText><EditRate>25 1</EditRate>
<SegmentList><Segment><Id>urn:uuid:8c1f3a52-6a4b-4d1e-9b2a-0f6e2d7c1a04</Id><SequenceList><cc:MainImageSequence><Id>urn:uuid:8c1f3a52-6a4b-4d1e-9b2a-0f6e2d7c1a05</Id><TrackId>urn:uuid:${track}</TrackId>
<ResourceList>${resource(1, 2, 4)}${resource(2, 0, 3)}</ResourceList></cc:MainImageSequence></SequenceList></Segment></SegmentList></CompositionPlaylist>`)
      const asset = (id: string, path: string) => `<Asset><Id>urn:uuid:${id}</Id><ChunkList><Chunk><Path>${path}</Path></Chunk></ChunkList></Asset>`
      writeFileSync(join(dir, "ASSETMAP.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<AssetMap xmlns="http://www.smpte-ra.org/schemas/429-9/2007/AM"><Id>urn:uuid:8c1f3a52-6a4b-4d1e-9b2a-0f6e2d7c1a06</Id><AssetList>${asset(file, "track.mxf")}${asset(cpl, "CPL.xml")}</AssetList></AssetMap>`)
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...RUNG, name: "mp4-rung" }], targetOf: mp4sIn(dir) })
      await encodedTo({ source: new FilePathSource(join(dir, "CPL.xml")), renditions: [{ ...RUNG, name: "imf-rung" }], targetOf: mp4sIn(dir) })
      // SAFETY: ffprobe's `-of json` states each stream's asked-for entries as strings under these names.
      const [probed] = (ffprobeJson(join(dir, "imf-rung.mp4"), ["-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,duration"]) as { readonly streams: ReadonlyArray<{ readonly nb_read_frames: string; readonly duration: string }> }).streams
      assert.deepStrictEqual([Number(probed!.nb_read_frames), Number(probed!.duration)], [7, 0.28], "four frames from the third, then three from the first")
      for (const [at, from] of [[0, 2], [3, 5], [4, 0], [6, 2]]) {
        const [own, ours] = [await rgbAt(join(dir, "mp4-rung.mp4"), from! / 25), await rgbAt(join(dir, "imf-rung.mp4"), at! / 25)]
        let sum = 0
        for (let pixel = 0; pixel < own.data.length; pixel++) sum += Math.abs(own.data[pixel]! - ours.data[pixel]!)
        assert.isBelow(sum / own.data.length, 5, `composition frame ${at} is the track file's frame ${from}, a neighbouring frame 15 apart`)
      }
    }))
})
