import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { execFileSync } from "node:child_process"
import { ALL_FORMATS, AudioSampleSink, FilePathSource, FilePathTarget, Input, Quality, readMpegTsPrivateStreams, readPrivatePesPayloads, readScte35Sections } from "mediabunny"
import { parseSrt } from "./Captions.ts"
import { dvbDisplaySetsOf } from "./DvbSubtitles.ts"
import { teletextCuesOf } from "./Teletext.ts"
import { decodeCue, encodeCue, ticks } from "beeframe/scte35"
import { BURN_IN_STYLE, encode, type MuxedRendition, type Rendition, TS_SCTE35_PID } from "./Encode.ts"
import { REPRODUCIBLE } from "./Coding.ts"
import { LOSSLESS, pngOf, rgbAt, solid, writeVideo, withDir } from "./fixtures/Media.ts"
import { listed } from "./fixtures/Teletext.ts"
import { type Span, spansAfter } from "./Splices.ts"
import { packetOf } from "beeframe/ts/fixtures/Packets"

const SCTE35_PID = 0x1f0

/** `ts` with a SCTE-35 stream in every PMT and `sections` sent on it after the first. */
const cued = (ts: Uint8Array, sections: ReadonlyArray<Uint8Array>) => {
  const { packets, pmts } = listed(ts, [0x86, 0xe0 | (SCTE35_PID >> 8), SCTE35_PID & 0xff, 0xf0, 6, 0x05, 4, ...new TextEncoder().encode("CUEI")])
  packets.splice(pmts[0]! + 1, 0, ...sections.map((section, continuity) => packetOf({ pid: SCTE35_PID, cc: continuity, section: [...section] })))
  return Buffer.concat(packets)
}

/** The loudest sample of a file's audio between `from` and `to` seconds. */
const peakOf = async (file: string, from: number, to: number) => {
  using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  let peak = 0
  for await (const sample of new AudioSampleSink((await input.getPrimaryAudioTrack())!).samples(from, to)) {
    using held = sample
    const plane = new Float32Array(held.numberOfFrames)
    held.copyTo(plane, { planeIndex: 0, format: "f32-planar" })
    plane.forEach((value, at) => {
      const time = held.timestamp + at / held.sampleRate
      if (time >= from && time < to) peak = Math.max(peak, Math.abs(value))
    })
  }
  return peak
}

describe("SCTE-35 in a file encode", { timeout: 180_000 }, () => {
  it("passes an MPEG-TS input's splice through into an mpegts rendition at its time on the output's timeline, and blanks the avail it signals", () =>
    withDir(async (dir) => {
      const plain = await writeVideo(join(dir, "plain.ts"), { ...LOSSLESS, container: "mpegts", width: 320, height: 180, frames: 100, frameRate: 25, paint: solid([30, 200, 30]), tone: { frequency: 440, sampleRate: 48_000, channels: 1, seconds: 4, quality: new Quality({ bitrate: 128_000 }) } })
      using probe = new Input({ source: new FilePathSource(plain), formats: ALL_FORMATS })
      const first = await (await probe.getPrimaryVideoTrack())!.getFirstTimestamp()
      const section = encodeCue({ command: "splice_insert", id: 41, out: true, pts: ticks(first + 2), duration: ticks(1) })
      const source = join(dir, "cued.ts")
      writeFileSync(source, cued(readFileSync(plain), [section, section]))
      const muxed: MuxedRendition & { readonly name: string } = {
        type: "muxed",
        name: "broadcast",
        container: "mpegts",
        scte35Pid: TS_SCTE35_PID,
        video: { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 1_000_000 }) },
        audio: [{ type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }]
      }
      const renditions: ReadonlyArray<(Rendition | MuxedRendition) & { readonly name: string }> = [
        muxed,
        { type: "video", name: "video", codec: "avc", height: 180, quality: new Quality({ quantizer: 0 }) },
        { type: "audio", name: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }
      ]
      await encode({
        source: [{ source: new FilePathSource(source), clips: [{ start: first + 1, end: Infinity }] }],
        renditions,
        keyFrameInterval: 1,
        targetOf: ({ name }) => new FilePathTarget(join(dir, name === "broadcast" ? "broadcast.ts" : `${name}.mp4`)),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        availBlanking: await pngOf(32, 32, [220, 30, 30]),
        signal: AbortSignal.timeout(120_000)
      })
      const sections = readScte35Sections(readFileSync(join(dir, "broadcast.ts")))
      assert.lengthOf(sections, 1, "the section the input sends twice, once")
      assert.closeTo(sections[0]!.time!, 1, 0.001, "its splice 1 s into the output, which starts 1 s into the input")
      assert.deepInclude(decodeCue(sections[0]!.section)!, { id: 41, out: true, duration: ticks(1), crcValid: true })
      const centre = async (seconds: number) => Array.from((await rgbAt(join(dir, "video.mp4"), seconds)).data.subarray((90 * 320 + 160) * 3, (90 * 320 + 160) * 3 + 3))
      const [before, during, after] = await Promise.all([0.5, 1.5, 2.5].map(centre))
      assert.isAbove(before![1]!, 150, `the programme before the avail: ${before!.join(",")}`)
      assert.isAbove(during![0]!, 150, `the blanking image through it: ${during!.join(",")}`)
      assert.isBelow(during![1]!, 80)
      assert.isAbove(after![1]!, 150, `the programme after its duration: ${after!.join(",")}`)
      const audio = join(dir, "audio.mp4")
      assert.isAbove(await peakOf(audio, 0.3, 0.9), 0.3, "sound before the avail")
      assert.isBelow(await peakOf(audio, 1.1, 1.9), 0.01, "silence through it")
      assert.isAbove(await peakOf(audio, 2.1, 2.7), 0.3, "sound after it")
    }))

  it("writes captions into an mpegts rendition as a teletext page and as DVB subtitles, each on its PID, listed in its PMT", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "plain.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 75, frameRate: 25, paint: solid([30, 30, 30]) })
      const captions = parseSrt("1\n00:00:00,500 --> 00:00:01,500\nFirst line\n\n2\n00:00:02,000 --> 00:00:02,800\nSecond\n")
      const font = execFileSync("fc-match", ["--format=%{file}", "sans"]).toString()
      await encode({
        source: new FilePathSource(source),
        renditions: [{
          type: "video",
          codec: "avc",
          height: 180,
          quality: new Quality({ bitrate: 500_000 }),
          container: "mpegts",
          subtitleStreams: [
            { type: "teletext", pid: 0x1f1, page: 888, language: "eng", captions },
            { type: "dvb-sub", pid: 0x1f2, compositionPage: 1, language: "deu", displayWidth: 720, displayHeight: 576, captions, fontFile: font, fontSize: 40, style: { ...BURN_IN_STYLE, backgroundOpacity: 0 } }
          ]
        }],
        keyFrameInterval: 1,
        targetOf: () => new FilePathTarget(join(dir, "out.ts")),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        signal: AbortSignal.timeout(120_000)
      })
      const bytes = readFileSync(join(dir, "out.ts"))
      const payloadsOf = (pid: number) => readPrivatePesPayloads(bytes, pid).map(({ data, time }) => ({ data, time: time! }))
      assert.deepStrictEqual(teletextCuesOf(payloadsOf(0x1f1), 888, 10), [{ start: 0.5, end: 1.5, lines: ["First line"] }, { start: 2, end: 2.8, lines: ["Second"] }])
      const sets = dvbDisplaySetsOf(payloadsOf(0x1f2), { composition: 1, ancillary: 1 })
      assert.deepStrictEqual(sets.map(({ end, start }) => [start, end]), [[0.5, 1.5], [2, 2.8]])
      const [first] = sets
      assert.isAbove(first!.y, 576 / 2, "drawn at the bottom of the display")
      assert.isAbove(first!.width, 100)
      const opaque = Array.from({ length: first!.width * first!.height }, (_, at) => first!.bitmap[at * 4 + 3]!).filter((alpha) => alpha > 128).length
      assert.isAbove(opaque, 200, "the text's pixels, opaque on a transparent region")
      const streams = readMpegTsPrivateStreams(bytes)
      assert.deepStrictEqual(streams.map(({ pid }) => pid).toSorted((a, b) => a - b), [0x1f1, 0x1f2])
    }))
})

describe("spansAfter", () => {
  const folded = (cues: ReadonlyArray<readonly [boolean | null, number | null, number]>) => cues.reduce((spans: ReadonlyArray<Span>, [out, seconds, time]) => spansAfter(spans, out, seconds, time), [])

  it("opens an avail for its break's seconds, a stated 0 among them, and one stating none until its return", () => {
    assert.deepStrictEqual(folded([[true, 30, 10], [true, 0, 50], [true, null, 60], [false, null, 75]]), [{ start: 10, end: 40 }, { start: 50, end: 50 }, { start: 60, end: 75 }])
  })

  it("ends an avail at a return before its break's end, one before its start where it starts, and keeps it through a splice that neither opens nor closes one", () => {
    assert.deepStrictEqual(folded([[true, 30, 10], [null, null, 20], [false, null, 25]]), [{ start: 10, end: 25 }])
    assert.deepStrictEqual(folded([[true, null, 10], [false, null, 5]]), [{ start: 10, end: 10 }])
  })
})
