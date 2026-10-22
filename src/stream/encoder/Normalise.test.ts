import { join } from "node:path"
import { assert, describe, expect, it } from "vitest"
import { ALL_FORMATS, AudioSample, AudioSampleSource, BufferSource, BufferTarget, FilePathSource, Input, Output, Quality, WavOutputFormat } from "mediabunny"
import { ATSC_A85, ATSC_A85_TRUE_PEAK, EBU_R128, EBU_R128_TRUE_PEAK, LoudnessMeter, weightsOf } from "./Loudness.ts"
import { LiveNormaliser, LOUDNESS_TOLERANCE, measureLoudness, normalise } from "./Normalise.ts"

const LONG = join(process.env.REPOSITORY_ROOT!, "assets", "long.mp4")
const AAC = { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) } as const
const signal = AbortSignal.timeout(300_000)

const bytesOf = (target: BufferTarget) => {
  if (target.buffer === null) throw new Error("nothing was written")
  return target.buffer
}

/**
 * Twenty seconds of a -30 dBFS tone with a half-millisecond click at -1 dBFS every two seconds: the clicks
 * carry too little energy to move the loudness, so the gain that reaches either target drives each past its ceiling.
 */
const peaky = async () => {
  const rate = 48_000
  const length = rate * 20
  const data = new Float32Array(length * 2)
  for (let n = 0; n < length; n++) {
    const click = n % (2 * rate) < 24 ? 0.9 * Math.sin((2 * Math.PI * 3000 * n) / rate) : 0
    const value = 0.0316 * Math.sin((2 * Math.PI * 440 * n) / rate) + click
    data[n] = value
    data[length + n] = value
  }
  const target = new BufferTarget()
  const output = new Output({ format: new WavOutputFormat(), target })
  const audio = new AudioSampleSource({ codec: "pcm-f32" })
  output.addAudioTrack(audio)
  await output.start()
  await audio.add(new AudioSample({ data, format: "f32-planar", numberOfChannels: 2, sampleRate: rate, timestamp: 0 }))
  audio.close()
  await output.finalize()
  return bytesOf(target)
}

const reaches = async (written: BufferTarget, loudness: number, truePeak: number) => {
  const measured = await measureLoudness(new BufferSource(bytesOf(written)), signal)
  assert.isAtMost(Math.abs(measured.integrated - loudness), LOUDNESS_TOLERANCE, `integrated ${measured.integrated.toFixed(2)} LUFS against ${loudness}`)
  assert.isAtMost(measured.truePeak, truePeak, `true peak ${measured.truePeak.toFixed(2)} dBTP against ${truePeak}`)
  return measured
}

describe("normalise", { timeout: 300_000 }, () => {
  it("brings a programme's AAC to EBU R 128, measured again from what was written", async () => {
    const target = new BufferTarget()
    const result = await normalise({ source: new FilePathSource(LONG), rendition: AAC, loudness: EBU_R128, truePeak: EBU_R128_TRUE_PEAK, target, signal })
    const written = await reaches(target, EBU_R128, EBU_R128_TRUE_PEAK)
    assert.closeTo(written.integrated, result.written.integrated, 0.01, "the remux into the host's target is the rendition that was measured")
    assert.isAbove(Math.abs(result.measured.integrated - EBU_R128), 1, "the source was not already at the target")
  })

  it("limits the true peaks the gain pushes past the ceiling, to ATSC A/85", async () => {
    const target = new BufferTarget()
    const result = await normalise({ source: new BufferSource(await peaky()), rendition: AAC, loudness: ATSC_A85, truePeak: ATSC_A85_TRUE_PEAK, target, signal })
    assert.isAbove(result.measured.truePeak + result.gain, ATSC_A85_TRUE_PEAK + 6, "linear gain alone would have clipped")
    await reaches(target, ATSC_A85, ATSC_A85_TRUE_PEAK)
  })

  it("writes Opus from a 44.1 kHz source at a rate Opus encodes, as encode does", async () => {
    const rate = 44_100
    const tone = new BufferTarget()
    const output = new Output({ format: new WavOutputFormat(), target: tone })
    const audio = new AudioSampleSource({ codec: "pcm-f32" })
    output.addAudioTrack(audio)
    await output.start()
    await audio.add(new AudioSample({ data: new Float32Array(rate * 10).map((_, n) => 0.1 * Math.sin((2 * Math.PI * 440 * n) / rate)), format: "f32-planar", numberOfChannels: 1, sampleRate: rate, timestamp: 0 }))
    audio.close()
    await output.finalize()
    const target = new BufferTarget()
    await normalise({ source: new BufferSource(bytesOf(tone)), rendition: { type: "audio", codec: "opus", quality: new Quality({ bitrate: 64_000 }) }, loudness: EBU_R128, truePeak: EBU_R128_TRUE_PEAK, target, signal })
    using written = new Input({ source: new BufferSource(bytesOf(target)), formats: ALL_FORMATS })
    assert.strictEqual(await (await written.getPrimaryAudioTrack())!.getSampleRate(), 48_000)
    await reaches(target, EBU_R128, EBU_R128_TRUE_PEAK)
  })

  it("refuses silence, which has no loudness to reach a target from", async () => {
    const target = new BufferTarget()
    const output = new Output({ format: new WavOutputFormat(), target })
    const audio = new AudioSampleSource({ codec: "pcm-f32" })
    output.addAudioTrack(audio)
    await output.start()
    await audio.add(new AudioSample({ data: new Float32Array(48_000), format: "f32-planar", numberOfChannels: 1, sampleRate: 48_000, timestamp: 0 }))
    audio.close()
    await output.finalize()
    const attempt = normalise({ source: new BufferSource(bytesOf(target)), rendition: AAC, loudness: EBU_R128, truePeak: EBU_R128_TRUE_PEAK, target: new BufferTarget(), signal })
    await expect(attempt).rejects.toThrow(/silence/)
  })
})

describe("LiveNormaliser", () => {
  const RATE = 48_000
  const FRAMES = 1024
  /** Each 1024-frame push of a 1 kHz sine at `amplitude` through `normaliser`, and the loudness and true peak of what it gave back after `settle` seconds. */
  const levelled = (normaliser: LiveNormaliser, amplitude: number, seconds: number, settle: number, from: number) => {
    const meter = new LoudnessMeter(RATE, weightsOf(1))
    const pushes = Math.round((seconds * RATE) / FRAMES)
    for (let push = 0; push < pushes; push++) {
      const at = from + push * FRAMES
      const data = Float32Array.from({ length: FRAMES }, (_, n) => amplitude * Math.sin((2 * Math.PI * 1000 * (at + n)) / RATE))
      using levelledSample = normaliser.push(new AudioSample({ data, format: "f32-planar", numberOfChannels: 1, sampleRate: RATE, timestamp: at / RATE }))
      assert.strictEqual(levelledSample.numberOfFrames, FRAMES)
      const plane = new Float32Array(FRAMES)
      levelledSample.copyTo(plane, { planeIndex: 0, format: "f32-planar" })
      if (push * FRAMES >= settle * RATE) meter.add([plane])
    }
    return meter.result()
  }

  it("brings a loud tone and then one 20 dB quieter each to the target once its window has measured it, under the true-peak ceiling", () => {
    const normaliser = new LiveNormaliser(1, RATE, { loudness: EBU_R128, truePeak: EBU_R128_TRUE_PEAK, windowSeconds: 10, maxGain: 30 })
    const loud = levelled(normaliser, 0.5, 15, 11, 0)
    const quiet = levelled(normaliser, 0.05, 15, 11, 15 * RATE)
    for (const { integrated, truePeak } of [loud, quiet]) {
      assert.closeTo(integrated, EBU_R128, 0.1)
      assert.isAtMost(truePeak, EBU_R128_TRUE_PEAK)
    }
  })

  it("gains no more than maxGain", () => {
    const normaliser = new LiveNormaliser(1, RATE, { loudness: EBU_R128, truePeak: EBU_R128_TRUE_PEAK, windowSeconds: 10, maxGain: 6 })
    const { integrated } = levelled(normaliser, 0.005, 12, 11, 0)
    const { integrated: unlevelled } = levelled(new LiveNormaliser(1, RATE, { loudness: EBU_R128, truePeak: EBU_R128_TRUE_PEAK, windowSeconds: 10, maxGain: 0 }), 0.005, 12, 11, 0)
    assert.closeTo(integrated - unlevelled, 6, 0.1)
  })
})
