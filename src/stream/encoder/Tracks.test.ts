import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ALL_FORMATS, FilePathSource, AudioSample, AudioSampleSink, AudioSampleSource, BufferSource, BufferTarget, Input, Mp4OutputFormat, MpegTsOutputFormat, Output, Quality } from "mediabunny"
import { assert, describe, it } from "vitest"
import { REPRODUCIBLE } from "./Coding.ts"
import { type AudioRendition, audioRenditionsOf, encode, type MuxedRendition, PRIMARY_AUDIO } from "./Encode.ts"
import { LOSSLESS, moving, writeVideo } from "./fixtures/Media.ts"

const SAMPLE_RATE = 48_000
const SECONDS = 2

interface Tone {
  readonly frequencies: ReadonlyArray<number>
  readonly language: string
  readonly primary: boolean
}

/** A file of audio tracks only, each a sine at its own frequency on each of its channels, written by the fork. */
const tonesOf = async (container: "mp4" | "mpegts", tones: ReadonlyArray<Tone>) => {
  const target = new BufferTarget()
  const output = new Output({ format: container === "mp4" ? new Mp4OutputFormat() : new MpegTsOutputFormat(), target })
  const sources = tones.map(({ language, primary }) => {
    const source = new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 128_000 }) })
    output.addAudioTrack(source, { languageCode: language, disposition: { default: primary } })
    return source
  })
  await output.start()
  for (const [at, { frequencies }] of tones.entries()) {
    const length = SECONDS * SAMPLE_RATE
    const data = new Float32Array(length * frequencies.length)
    for (const [channel, frequency] of frequencies.entries()) for (let n = 0; n < length; n++) data[channel * length + n] = 0.5 * Math.sin((2 * Math.PI * frequency * n) / SAMPLE_RATE)
    using sample = new AudioSample({ data, format: "f32-planar", numberOfChannels: frequencies.length, sampleRate: SAMPLE_RATE, timestamp: 0 })
    await sources[at]!.add(sample)
  }
  await output.finalize()
  return new Uint8Array(target.buffer!)
}

/** Each channel's frequency, from its rising zero crossings over the samples about its middle second, and the file's language. */
const heardOf = async (bytes: ArrayBuffer | Uint8Array, pid?: number) => {
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const tracks = await input.getAudioTracks()
  const ids = await Promise.all(tracks.map((each) => each.getContainerId()))
  const track = pid === undefined ? (await input.getPrimaryAudioTrack())! : tracks[ids.indexOf(pid)]!
  const channels = await track.getNumberOfChannels()
  const crossings = Array.from({ length: channels }, () => 0)
  const last = Array.from({ length: channels }, () => 0)
  let frames = 0
  for await (const sample of new AudioSampleSink(track).samples(0.5, 1.5)) {
    using held = sample
    frames += held.numberOfFrames
    for (let channel = 0; channel < channels; channel++) {
      const plane = new Float32Array(held.numberOfFrames)
      held.copyTo(plane, { planeIndex: channel, format: "f32-planar" })
      for (const value of plane) {
        if (last[channel]! < 0 && value >= 0) crossings[channel]!++
        last[channel] = value
      }
    }
  }
  return { frequencies: crossings.map((count) => Math.round(count / (frames / SAMPLE_RATE) / 10) * 10), language: await track.getLanguageCode() }
}

const encoded = async (source: Uint8Array, renditions: ReadonlyArray<AudioRendition>) => {
  const targets = renditions.map(() => new BufferTarget())
  await encode({ source: new BufferSource(source), renditions, keyFrameInterval: 1, targetOf: (rendition) => targets[renditions.indexOf(rendition)]!, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(60_000) })
  return Promise.all(targets.map((target) => heardOf(target.buffer!)))
}

const aac = (rendition: Partial<AudioRendition>): AudioRendition => ({ type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), ...rendition })

describe("audio track selection", { timeout: 120_000 }, () => {
  /** Spanish is the default track and not the first, so the primary and index 0 differ. */
  const LANGUAGES: ReadonlyArray<Tone> = [
    { frequencies: [440], language: "eng", primary: false },
    { frequencies: [880], language: "spa", primary: true },
    { frequencies: [1320], language: "fra", primary: false }
  ]

  it("takes each rendition's own track, by index or language, each in its own language, and the primary where it states none", async () => {
    const heard = await encoded(await tonesOf("mp4", LANGUAGES), [
      aac({}),
      aac({ tracks: [{ index: 0 }] }),
      aac({ tracks: [{ language: "fra", otherwise: PRIMARY_AUDIO }] }),
      aac({ tracks: [{ language: "deu", otherwise: { language: "eng", otherwise: PRIMARY_AUDIO } }] }),
      aac({ tracks: [{ language: "deu", otherwise: PRIMARY_AUDIO }] })
    ])
    assert.deepStrictEqual(heard, [
      { frequencies: [880], language: "spa" },
      { frequencies: [440], language: "eng" },
      { frequencies: [1320], language: "fra" },
      { frequencies: [440], language: "eng" },
      { frequencies: [880], language: "spa" }
    ])
  })

  it("takes an MPEG-TS input's track by its PID", async () => {
    const source = await tonesOf("mpegts", LANGUAGES)
    const pids = [0x102, 0x100, 0x101]
    const heard = await encoded(source, pids.map((pid) => aac({ tracks: [{ pid }] })))
    assert.deepStrictEqual(heard.map(({ frequencies }) => frequencies), [[1320], [440], [880]], "each PID is its track's place in the output, so the third track is 0x102")
  })

  it("takes an MPEG-TS input's track by the language its PMT states", async () => {
    const heard = await encoded(await tonesOf("mpegts", LANGUAGES), [aac({ tracks: [{ language: "fra", otherwise: PRIMARY_AUDIO }] })])
    assert.deepStrictEqual(heard, [{ frequencies: [1320], language: "fra" }])
  })

  it("joins mono tracks into one rendition's channels in order, which a remix then mixes", async () => {
    const source = await tonesOf("mp4", [{ frequencies: [440], language: "eng", primary: true }, { frequencies: [880], language: "eng", primary: false }])
    const heard = await encoded(source, [aac({ tracks: [{ index: 0 }, { index: 1 }] }), aac({ tracks: [{ index: 0 }, { index: 1 }], remix: [[0, 1], [1, 0]] })])
    assert.deepStrictEqual(heard.map(({ frequencies }) => frequencies), [[440, 880], [880, 440]])
  })

  it("muxes renditions of different selections into one file, each decoded beside the other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-tracks-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 160, height: 90, frames: 50, frameRate: 25, paint: moving(3), tone: { frequency: 440, sampleRate: SAMPLE_RATE, channels: 1, seconds: SECONDS, quality: new Quality({ bitrate: 128_000 }) } })
      const target = new BufferTarget()
      const muxed: MuxedRendition = { type: "muxed", container: "mp4", video: { type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 300_000 }) }, audio: [aac({}), aac({ tracks: [{ index: 0 }], numberOfChannels: 2 })] }
      await encode({ source: new FilePathSource(source), renditions: [muxed], keyFrameInterval: 1, targetOf: () => target, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(60_000) })
      using input = new Input({ source: new BufferSource(target.buffer!), formats: ALL_FORMATS })
      assert.deepStrictEqual(await Promise.all((await input.getAudioTracks()).map((track) => track.getNumberOfChannels())), [1, 2])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses a selection no input has", async () => {
    const source = await tonesOf("mp4", LANGUAGES)
    try {
      await encoded(source, [aac({ tracks: [{ index: 3 }] })])
      assert.fail("encoded a track the input does not have")
    } catch (error) {
      assert.match(String(error), /no input has the audio track \{"index":3\}/)
    }
  })

  it("takes a track of an external audio file on the input's timeline, beside one of the input's own", async () => {
    const [input, external] = [await tonesOf("mp4", LANGUAGES), await tonesOf("mp4", [{ frequencies: [660, 990], language: "deu", primary: true }])]
    const heard = await encoded(input, [aac({ tracks: [{ source: new BufferSource(external), track: PRIMARY_AUDIO }], language: "deu" }), aac({ tracks: [{ index: 2 }, { source: new BufferSource(external), track: { index: 0 } }] }), aac({})])
    assert.deepStrictEqual(heard, [
      { frequencies: [660, 990], language: "deu" },
      { frequencies: [1320, 660, 990], language: "fra" },
      { frequencies: [880], language: "spa" }
    ])
  })

  it("makes one rendition per audio track of a source, each selecting it by index in its own language", async () => {
    const source = await tonesOf("mp4", LANGUAGES)
    const renditions = await audioRenditionsOf(new BufferSource(source), aac({}))
    assert.deepStrictEqual(renditions.map(({ language, tracks }) => [tracks, language]), [[[{ index: 0 }], "eng"], [[{ index: 1 }], "spa"], [[{ index: 2 }], "fra"]])
    assert.deepStrictEqual((await encoded(source, renditions)).map(({ frequencies }) => frequencies), [[440], [880], [1320]])
  })
})
