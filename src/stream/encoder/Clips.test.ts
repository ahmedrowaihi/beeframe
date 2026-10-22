import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, AudioSampleSink, BufferSource, FilePathSource, FilePathTarget, Input, Quality } from "mediabunny"
import { encode, type EncodeInput, timecodeSeconds } from "./Encode.ts"
import { REPRODUCIBLE } from "./Coding.ts"
import { LOSSLESS, pictureTypesOf, rgbAt, shots, solid, videoOf, writeVideo } from "./fixtures/Media.ts"

describe("timecodeSeconds", () => {
  it("reads a non-drop-frame timecode as frames at its rate", () => {
    assert.strictEqual(timecodeSeconds("01:00:00:00", 25), 3600)
    assert.strictEqual(timecodeSeconds("00:00:01:12", 25), 1.48)
    assert.closeTo(timecodeSeconds("00:01:00:00", 30000 / 1001), (1800 * 1001) / 30000, 1e-9)
  })

  it("skips two frame numbers a minute but every tenth in a 29.97 drop-frame timecode", () => {
    assert.closeTo(timecodeSeconds("00:01:00;02", 30000 / 1001), (1800 * 1001) / 30000, 1e-9)
    assert.closeTo(timecodeSeconds("00:10:00;00", 30000 / 1001), (17982 * 1001) / 30000, 1e-9)
  })

  it("refuses what is not a timecode", () => {
    assert.throws(() => timecodeSeconds("1:00:00", 25), /not a timecode/)
  })
})

const COLOURS = { red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255], white: [255, 255, 255], yellow: [255, 255, 0], cyan: [0, 255, 255] } as const

type Colour = keyof typeof COLOURS

/** A second of each colour at 25 frames a second, with a tone throughout when `tone`. */
const colouredSource = (file: string, colours: ReadonlyArray<Colour>, tone: boolean) => {
  const options = {
    ...LOSSLESS,
    width: 160,
    height: 90,
    frames: colours.length * 25,
    frameRate: 25,
    keyFrameInterval: 1,
    paint: shots(colours.map((colour) => [solid(COLOURS[colour]), 25] as const)),
    quality: new Quality({ bitrate: 2_000_000 })
  }
  return writeVideo(file, tone ? { ...options, tone: { frequency: 440, sampleRate: 48_000, channels: 1, seconds: colours.length, quality: new Quality({ bitrate: 128_000 }) } } : options)
}

const colourAt = async (file: string, seconds: number) => {
  const { data } = await rgbAt(file, seconds)
  const pixel = [...data.subarray(0, 3)]
  return (Object.entries(COLOURS).find(([, rgb]) => rgb.every((value, at) => Math.abs(value - pixel[at]!) < 40)) ?? [pixel.join(",")])[0]
}

/** The output time of the first and last sample louder than -40 dBFS, read sample by sample. */
const loudSpanOf = async (bytes: Uint8Array) => {
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const track = (await input.getPrimaryAudioTrack())!
  const rate = await track.getSampleRate()
  let [first, last, end] = [Infinity, -Infinity, 0]
  for await (const sample of new AudioSampleSink(track).samples()) {
    using held = sample
    const plane = new Float32Array(held.numberOfFrames)
    held.copyTo(plane, { planeIndex: 0, format: "f32-planar" })
    for (const [at, value] of plane.entries()) {
      if (Math.abs(value) < 0.01) continue
      first = Math.min(first, held.timestamp + at / rate)
      last = Math.max(last, held.timestamp + at / rate)
    }
    end = held.timestamp + held.duration
  }
  return { first, last, end }
}

describe("clips and stitched inputs", { timeout: 180_000 }, () => {
  it("encodes only the clips, from several inputs, on one timeline whose key frames stay on the grid and whose audio stays with its video", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-clips-"))
    try {
      const a = await colouredSource(join(dir, "a.mp4"), ["red", "green", "blue", "white"], true)
      const b = await colouredSource(join(dir, "b.mp4"), ["yellow", "cyan"], false)
      const inputs = (): ReadonlyArray<EncodeInput> => [
        { source: new FilePathSource(a), clips: [{ start: 1, end: 2.2 }, { start: 3, end: 3.6 }] },
        { source: new FilePathSource(b), clips: [{ start: 0.4, end: 1.6 }] }
      ]
      const stitched = async (wholeIntervals: boolean, keyFrameInterval: number) => {
        const [video, audio] = [join(dir, `${wholeIntervals}.mp4`), join(dir, `${wholeIntervals}.wav`)]
        await encode({
          source: inputs(),
          renditions: [{ type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 1_000_000 }) }, { type: "audio", codec: "pcm-s16", quality: new Quality({ bitrate: 1 }), container: "wav" }],
          keyFrameInterval,
          targetOf: (rendition) => new FilePathTarget(rendition.type === "video" ? video : audio),
          hardwareAcceleration: REPRODUCIBLE,
          wholeIntervals,
          signal: AbortSignal.timeout(120_000)
        })
        return { video, audio: readFileSync(audio) }
      }
      const { audio, video } = await stitched(false, 1)
      const facts = await videoOf(video)
      assert.strictEqual(facts.frames, 75, "1.2 s, then 0.6 s, then 1.2 s at 25 frames a second")
      assert.closeTo(facts.duration, 3, 1e-3)
      assert.deepStrictEqual(await Promise.all([0.5, 1.1, 1.5, 2.1, 2.7].map((seconds) => colourAt(video, seconds))), ["green", "blue", "white", "yellow", "cyan"])
      assert.deepStrictEqual((await pictureTypesOf(video)).filter(({ key }) => key).map(({ time }) => Math.round(time * 1000) / 1000), [0, 1, 2], "a key frame on every second of the output, across both joins")
      const loud = await loudSpanOf(audio)
      assert.closeTo(loud.first, 0, 1e-3, "the tone from the first clip's first sample")
      assert.closeTo(loud.last, 1.8, 1e-3, "and to the end of the second clip, where the input with no audio starts and its video does")
      assert.closeTo(loud.end, 3, 1e-3, "the audio as long as the video, silence for the input without any")
      const conformed = await stitched(true, 3.6)
      const wholeFacts = await videoOf(conformed.video)
      assert.strictEqual(wholeFacts.frames, 90, "3 s rounds to one 3.6 s interval, the last clip run on past its input's end")
      assert.strictEqual(await colourAt(conformed.video, 3.5), "cyan", "the input's last frame held")
      assert.closeTo((await loudSpanOf(conformed.audio)).end, 3.6, 1e-3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses a clip that holds nothing of its input, and an input with no clips", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-clips-"))
    try {
      const file = await colouredSource(join(dir, "a.mp4"), ["red"], false)
      const refusal = (inputs: ReadonlyArray<EncodeInput>) =>
        encode({ source: inputs, renditions: [{ type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 500_000 }) }], keyFrameInterval: 1, targetOf: () => new FilePathTarget(join(dir, "out.mp4")), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(60_000) })
          .then(() => "", (error: Error) => error.message)
      assert.match(await refusal([{ source: new FilePathSource(file), clips: [{ start: 2, end: 3 }] }]), /holds nothing of it, which runs 0–1 s/)
      assert.match(await refusal([{ source: new FilePathSource(file), clips: [] }]), /states no clips/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
