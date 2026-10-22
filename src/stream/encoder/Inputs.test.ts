import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, FilePathSource, FilePathTarget, Input, Mp4OutputFormat, Output, Quality } from "mediabunny"
import { BS775_DOWNMIX, encode, type EncodeInput, type EncodeOptions, type Rendition, WHOLE } from "./Encode.ts"
import { ATSC_A85, ATSC_A85_TRUE_PEAK, EBU_R128, EBU_R128_TRUE_PEAK } from "./Loudness.ts"
import { measureLoudness } from "./Normalise.ts"
import { REPRODUCIBLE } from "./Coding.ts"
import { audioOf, LOSSLESS, pngOf, rgbAt, solid, videoOf, writeVideo } from "./fixtures/Media.ts"

const withDir = async (check: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-inputs-"))
  try {
    await check(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const encodedTo = (dir: string, source: ReadonlyArray<EncodeInput>, renditions: ReadonlyArray<Rendition & { readonly name: string }>, more: Pick<EncodeOptions<Rendition>, "slowPal"> = {}) =>
  encode({ source, renditions, keyFrameInterval: 1, targetOf: ({ name }) => new FilePathTarget(join(dir, `${name}.mp4`)), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(120_000), ...more })

const VIDEO = { type: "video", codec: "avc", height: 180, quality: new Quality({ quantizer: 0 }) } as const
const AUDIO = { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) } as const

/** An mp4 of a sine at `frequency` and nothing else. */
const toneOnly = async (file: string, seconds: number, frequency: number) => {
  const output = new Output({ format: new Mp4OutputFormat(), target: new FilePathTarget(file) })
  const audio = new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 128_000 }) })
  output.addAudioTrack(audio)
  await output.start()
  const data = Float32Array.from({ length: seconds * 48_000 }, (_, at) => 0.5 * Math.sin((2 * Math.PI * frequency * at) / 48_000))
  using sample = new AudioSample({ data, format: "f32-planar", numberOfChannels: 1, sampleRate: 48_000, timestamp: 0 })
  await audio.add(sample)
  await output.finalize()
  return file
}

/** The frequency of a file's tone from 0.2 s to 1 s, by its rising zero crossings. */
const frequencyOf = async (file: string) => {
  using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  const track = (await input.getPrimaryAudioTrack())!
  const rate = await track.getSampleRate()
  const values: Array<number> = []
  for await (const sample of new AudioSampleSink(track).samples(0.2, 1)) {
    using held = sample
    const plane = new Float32Array(held.numberOfFrames)
    held.copyTo(plane, { planeIndex: 0, format: "f32-planar" })
    values.push(...plane)
  }
  const crossings = values.flatMap((value, at) => (at > 0 && values[at - 1]! < 0 && value >= 0 ? [at] : []))
  return ((crossings.length - 1) * rate) / (crossings.at(-1)! - crossings[0]!)
}

describe("encode inputs", { timeout: 180_000 }, () => {
  it("encodes a ladder from a Y4M source", () =>
    withDir(async (dir) => {
      const y4m = join(dir, "source.y4m")
      execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=25:duration=2", "-pix_fmt", "yuv420p", "-f", "yuv4mpegpipe", y4m])
      await encodedTo(dir, [{ source: new FilePathSource(y4m), clips: [WHOLE] }], [{ ...VIDEO, name: "180" }, { ...VIDEO, height: 90, name: "90" }])
      for (const [name, height] of [["180", 180], ["90", 90]] as const) {
        const video = await videoOf(join(dir, `${name}.mp4`))
        assert.deepStrictEqual([video.height, Math.round(video.duration * 25)], [height, 50], name)
      }
    }))

  it("encodes from an AIFF source, and writes AIFF audio as big-endian PCM", () =>
    withDir(async (dir) => {
      const aiff = join(dir, "source.aiff")
      execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-ac", "2", "-c:a", "pcm_s16be", aiff])
      const written = join(dir, "out.aiff")
      await encode({ source: new FilePathSource(aiff), renditions: [{ ...AUDIO, name: "aac" }, { type: "audio", codec: "pcm-s16be", quality: new Quality({ bitrate: 1 }), container: "aiff", name: "aiff" }], keyFrameInterval: 1, targetOf: ({ name }) => new FilePathTarget(name === "aiff" ? written : join(dir, "aac.mp4")), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(120_000) })
      assert.closeTo((await audioOf(join(dir, "aac.mp4"))).duration, 2, 0.05)
      assert.strictEqual(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=format_name:stream=codec_name,channels,sample_rate", "-of", "csv=p=0", written]).toString(), "pcm_s16be,48000,2\naiff\n")
      assert.closeTo(await frequencyOf(written), 440, 1)
    }))

  it("gives an audio-only input black video or a held PNG as long as its audio, through a video generator", () =>
    withDir(async (dir) => {
      const tone = await toneOnly(join(dir, "tone.mp4"), 2, 440)
      await encodedTo(dir, [{ source: new FilePathSource(tone), clips: [WHOLE], videoGenerator: { frameRate: 25, image: { width: 320, height: 180 } } }], [{ ...VIDEO, name: "black" }, { ...AUDIO, name: "sound" }])
      const black = await videoOf(join(dir, "black.mp4"))
      assert.deepStrictEqual([black.width, black.height], [320, 180])
      assert.closeTo(black.duration, (await audioOf(tone)).duration, 0.05, "as long as the audio")
      assert.isBelow(Math.max(...(await rgbAt(join(dir, "black.mp4"), 1)).data.subarray(0, 960)), 20)
      assert.closeTo((await audioOf(join(dir, "sound.mp4"))).duration, 2, 0.05)
      const png = await pngOf(64, 36, [200, 30, 30])
      await encodedTo(dir, [{ source: new FilePathSource(tone), clips: [WHOLE], videoGenerator: { frameRate: 25, image: png } }], [{ ...VIDEO, name: "still" }])
      const still = await videoOf(join(dir, "still.mp4"))
      assert.deepStrictEqual([still.width, still.height], [320, 180])
      const { data } = await rgbAt(join(dir, "still.mp4"), 1.5)
      const at = (90 * 320 + 160) * 3
      assert.isAbove(data[at]!, 150, `the PNG is held: ${data.subarray(at, at + 3).join(",")}`)
    }))

  it("pads an input's video with black to where its audio ends, where by default its clip ends with its video", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "short.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25, paint: solid([30, 200, 30]), tone: { frequency: 440, sampleRate: 48_000, channels: 1, seconds: 2, quality: new Quality({ bitrate: 128_000 }) } })
      await encodedTo(dir, [{ source: new FilePathSource(source), clips: [WHOLE] }], [{ ...VIDEO, name: "plain" }])
      await encodedTo(dir, [{ source: new FilePathSource(source), clips: [WHOLE], padVideo: "black" }], [{ ...VIDEO, name: "padded" }, { ...AUDIO, name: "sound" }])
      assert.closeTo((await videoOf(join(dir, "plain.mp4"))).duration, 1, 0.05)
      const padded = await videoOf(join(dir, "padded.mp4"))
      assert.closeTo(padded.duration, 2, 0.05)
      assert.isAbove((await rgbAt(join(dir, "padded.mp4"), 0.5)).data[(90 * 320 + 160) * 3 + 1]!, 150, "the input's own picture first")
      assert.isBelow(Math.max(...(await rgbAt(join(dir, "padded.mp4"), 1.5)).data.subarray(0, 960)), 20, "then black")
      assert.closeTo((await audioOf(join(dir, "sound.mp4"))).duration, 2, 0.05)
    }))

  it("plays 24 frame-a-second film at 25 by slow PAL, its audio sped up with its pitch kept or raised", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "film.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 48, frameRate: 24, paint: solid([30, 30, 200]), tone: { frequency: 1000, sampleRate: 48_000, channels: 1, seconds: 2, quality: new Quality({ bitrate: 128_000 }) } })
      const input = () => [{ source: new FilePathSource(source), clips: [WHOLE] }]
      await encodedTo(dir, input(), [{ ...VIDEO, name: "video" }, { ...AUDIO, name: "corrected" }], { slowPal: { audio: "pitch-corrected" } })
      await encodedTo(dir, input(), [{ ...AUDIO, name: "raised" }], { slowPal: { audio: "resampled" } })
      const video = await videoOf(join(dir, "video.mp4"))
      assert.strictEqual(video.frames, 48, "every film frame kept")
      assert.closeTo(video.duration, 48 / 25, 0.01)
      for (const name of ["corrected", "raised"]) assert.closeTo((await audioOf(join(dir, `${name}.mp4`))).duration, 48 / 25, 0.05, name)
      assert.closeTo(await frequencyOf(join(dir, "corrected.mp4")), 1000, 10, "atempo keeps the pitch")
      assert.closeTo(await frequencyOf(join(dir, "raised.mp4")), 1000 * 25 / 24, 10, "resampling raises it with the speed")
      await encodedTo(dir, [{ source: new FilePathSource(await writeVideo(join(dir, "pal.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 5, frameRate: 25, paint: solid([0, 0, 0]) })), clips: [WHOLE] }], [{ ...VIDEO, name: "refused" }], { slowPal: { audio: "pitch-corrected" } }).then(
        () => assert.fail("a 25 fps source is not film"),
        (error: Error) => assert.match(error.message, /slow PAL plays film/)
      )
    }))

  it("normalises each audio rendition's loudness as it is encoded: remixed from 5.1, stitched from clips, under its true-peak ceiling", () =>
    withDir(async (dir) => {
      const tone = { frequency: 1000, sampleRate: 48_000, seconds: 2, quality: new Quality({ bitrate: 256_000 }) }
      const surround = await writeVideo(join(dir, "surround.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, paint: solid([0, 0, 0]), tone: { ...tone, channels: 6 } })
      const inputs = [{ source: new FilePathSource(surround), clips: [{ start: 0, end: 1 }] }, { source: new FilePathSource(surround), clips: [{ start: 0.5, end: 1.5 }] }]
      const stereo = { ...AUDIO, remix: BS775_DOWNMIX }
      await encodedTo(dir, inputs, [{ ...stereo, name: "plain" }, { ...stereo, name: "r128", loudness: { target: EBU_R128, truePeak: EBU_R128_TRUE_PEAK } }, { ...AUDIO, name: "a85", loudness: { target: ATSC_A85, truePeak: ATSC_A85_TRUE_PEAK } }])
      const [plain, r128, a85] = await Promise.all(["plain", "r128", "a85"].map((name) => measureLoudness(new FilePathSource(join(dir, `${name}.mp4`)), AbortSignal.timeout(60_000))))
      assert.isAbove(plain!.integrated, -12, `the downmix as it is: ${plain!.integrated}`)
      assert.closeTo(r128!.integrated, EBU_R128, 1, `the downmix at EBU R 128: ${r128!.integrated}`)
      assert.isAtMost(r128!.truePeak, EBU_R128_TRUE_PEAK + 0.3)
      assert.closeTo(a85!.integrated, ATSC_A85, 1, `the 5.1 at ATSC A/85: ${a85!.integrated}`)
      assert.isAtMost(a85!.truePeak, ATSC_A85_TRUE_PEAK + 0.3)
      for (const name of ["plain", "r128", "a85"]) assert.closeTo((await audioOf(join(dir, `${name}.mp4`))).duration, 2, 0.05, name)
      assert.strictEqual((await audioOf(join(dir, "r128.mp4"))).channels, 2)
    }))
})
