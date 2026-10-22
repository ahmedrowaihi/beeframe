import { execFileSync } from "node:child_process"
import { pbkdf2 } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { assert, describe, it } from "vitest"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { streamsOf } from "beeframe/packager/Stream"
import { ALL_FORMATS, BufferSource, BufferTarget, type ClosedCaptionBytePair, Conversion, type DoviConfig, EncodedPacketSink, FilePathSource, FilePathTarget, Input, type InputTrack, Mp4OutputFormat, Output, parsePacketClosedCaptions, Quality } from "mediabunny"
import { hexOf } from "beeframe/base/Bytes"
import { ERASED_PAIRS, extractCea608, popOnPairsOf } from "./Cea608.ts"
import { parseSrt, textOf } from "./Captions.ts"
import {
  audioOf as audioFactsOf,
  bars,
  card,
  combedOf,
  enlarged,
  filmGrainSignalled,
  motionOf,
  moving,
  noisy,
  packetsOf,
  peakDbFrom,
  pictureTypesOf,
  picturesOf,
  pngOf,
  rgbAt,
  shots,
  solid,
  tiles,
  videoOf as videoFactsOf,
  woven,
  type Painter,
  type Written,
  writeVideo,
  LOSSLESS, VMAF_TEST_THREADS } from "./fixtures/Media.ts"
import { rpusOf } from "./fixtures/Rpus.ts"
import { BT709, videoRungOf } from "./Picture.ts"
import { vmafFramesOf } from "./Vmaf.ts"
import { BURN_IN_STYLE, COLOR_CORRECTOR_DEFAULTS, encode, type MoovPlacement, qvbr, type Rendition, spanOf, type VideoRendition, type VideoRung } from "./Encode.ts"
import { CODECS, QVBR_BUFFER_SECONDS, QVBR_VMAF, REPRODUCIBLE } from "./Coding.ts"
import { unwantedDiscards } from "./Conversions.ts"

/**
 * A conversion whose video track is discarded as undecodable stays `isValid` when its audio survives,
 * and then succeeds — writing an audio-only file under a video rendition's name. `isValid` alone cannot
 * see that, so the guard is on the discards themselves, and it has to let a caller's own discard past.
 */
describe("unwantedDiscards", () => {
  it("keeps a discard the caller did not request", () => {
    assert.deepStrictEqual(
      unwantedDiscards([{ reason: "undecodable_source_codec" }, { reason: "no_encodable_target_codec" }]).map((each) => each.reason),
      ["undecodable_source_codec", "no_encodable_target_codec"]
    )
  })

  it("lets the caller's own discard past, since dropping audio on purpose is not a failure", () => {
    assert.deepStrictEqual(unwantedDiscards([{ reason: "discarded_by_user" }]), [])
  })

  it("reports the undecodable track beside a discard the caller requested, which is the silent audio-only case", () => {
    assert.deepStrictEqual(
      unwantedDiscards([{ reason: "discarded_by_user" }, { reason: "undecodable_source_codec" }]).map((each) => each.reason),
      ["undecodable_source_codec"]
    )
  })
})

/** Three seconds of 480i: scrolling tiles at 60 fields a second woven top field first into 30 frames, coded as interlaced so the decoder flags every frame. */
const interlacedSource = (dir: string) =>
  writeVideo(join(dir, "interlaced.mp4"), { ...LOSSLESS,
    width: 720,
    height: 480,
    frames: 90,
    frameRate: 30000 / 1001,
    paint: woven(tiles(7, 2, 32)),
    encoderControls: { options: { "x264-params": "tff=1" } },
    quality: new Quality({ bitrate: 20_000_000 })
  })

describe("encode", { timeout: 120_000 }, () => {
  /** The comb detector is the instrument, read on the encoded output. */
  it("deinterlaces an interlaced source, frame for frame, when the rendition asks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-deinterlace-"))
    try {
      const source = await interlacedSource(dir)
      const written = async (deinterlace: boolean) => {
        const rendition: VideoRendition = { type: "video", codec: "avc", height: 480, quality: new Quality({ bitrate: 4_000_000 }), deinterlace }
        const target = new BufferTarget()
        await encode({ source: new FilePathSource(source), renditions: [rendition], keyFrameInterval: 1, targetOf: () => target, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(60_000) })
        const file = join(dir, `${deinterlace}.mp4`)
        writeFileSync(file, new Uint8Array(target.buffer!))
        return file
      }
      const timestamps = async (file: string) => {
        using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
        const times: Array<number> = []
        for await (const packet of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) times.push(packet.timestamp)
        return times.sort((a, b) => a - b)
      }
      const [kept, deinterlaced] = [await written(false), await written(true)]
      const before = await combedOf(kept)
      const after = await combedOf(deinterlaced)
      assert.isAbove(before.interlaced, 60, `the source encoded as it is stays combed: ${JSON.stringify(before)}`)
      assert.isBelow(after.interlaced, 5, `deinterlaced: ${JSON.stringify(after)}`)
      const [frames, reference] = [await timestamps(deinterlaced), await timestamps(kept)]
      assert.strictEqual(frames.length, 90, "every frame, the last one too")
      for (const [at, time] of frames.entries()) assert.closeTo(time, reference[at]!, 0.0005, `frame ${at} at its own time`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /** Detail as the mean magnitude of each pixel's discrete Laplacian, over every frame's luma. */
  it("sharpens a rung that asks, adding detail the source does not hold, and leaves a rung that does not as the source is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-sharpen-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25, paint: tiles(7, 2, 8), quality: new Quality({ bitrate: 20_000_000 }) })
      const rung: VideoRendition = { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 20_000_000 }) }
      const files = ["plain", "sharpened"].map((name) => join(dir, `${name}.mp4`))
      const renditions = [rung, { ...rung, sharpen: 0.9 }]
      await encode({ source: new FilePathSource(source), renditions, keyFrameInterval: 1, targetOf: (rendition) => new FilePathTarget(files[renditions.indexOf(rendition)]!), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(60_000) })
      const detailOf = async (file: string) => {
        let sum = 0
        let count = 0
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
      const [original, plain, sharpened] = await Promise.all([source, ...files].map(detailOf))
      assert.closeTo(plain!, original!, original! * 0.05, `the plain rung keeps the source's detail: ${plain} against ${original}`)
      assert.isAbove(sharpened!, original! * 1.1, `the sharpened rung adds to it: ${sharpened} against ${original}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /**
   * The same 480i source to a 360-line rung. A line's contrast against both neighbours, over every 540-wide grey frame,
   * tells the two orders apart: FFmpeg's `bwdif,scale` and `scale,bwdif` of the decoded source, scaled as the encoder scales, are the references, and
   * deinterlacing scaled lines blurs what interpolating the source's fields keeps.
   */
  it("deinterlaces at the source's height, before the picture is scaled to the rung's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-deinterlace-scaled-"))
    try {
      const source = await interlacedSource(dir)
      const target = new BufferTarget()
      await encode({ source: new FilePathSource(source), renditions: [{ type: "video", codec: "avc", height: 360, quality: new Quality({ bitrate: 4_000_000 }), deinterlace: true }], keyFrameInterval: 1, targetOf: () => target, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(60_000) })
      const file = join(dir, "encoded.mp4")
      writeFileSync(file, new Uint8Array(target.buffer!))
      const contrast = async (input: string, graph: string) => {
        const frames: Array<Uint8Array> = []
        for await (const { data } of picturesOf(input, { graph, format: "gray" })) frames.push(data)
        const gray = Buffer.concat(frames)
        let sum = 0
        for (let at = 540; at < gray.length - 540; at += 1) sum += Math.max(0, (gray[at]! - gray[at - 540]!) * (gray[at]! - gray[at + 540]!))
        return sum / gray.length
      }
      const encoded = await contrast(file, "")
      const deinterlacedFirst = await contrast(source, "bwdif=mode=send_frame:parity=auto:deint=interlaced,scale=540:360:flags=lanczos+accurate_rnd+full_chroma_int")
      const scaledFirst = await contrast(source, "scale=540:360:flags=lanczos+accurate_rnd+full_chroma_int,bwdif=mode=send_frame:parity=auto:deint=all")
      assert.isAbove(deinterlacedFirst - scaledFirst, 1, `the two orders differ: ${deinterlacedFirst} and ${scaledFirst}`)
      assert.closeTo(encoded, deinterlacedFirst, 0.5, `deinterlaced first: ${encoded}, against ${deinterlacedFirst} and ${scaledFirst} scaled first`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /**
   * An ad spliced into a live stream stands in for whole segments, so every rendition is cut to the same whole number
   * of intervals: the fork reads each track's start and length, the frame-to-frame difference the held frames and the
   * peak sample the padding.
   */
  it("cuts every rendition to whole key-frame intervals from one start, holding the last frame and padding with silence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-intervals-"))
    try {
      const ladder: ReadonlyArray<Rendition> = [
        { type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 150_000 }) },
        { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }
      ]
      const conformed = async (seconds: number, videoLate: number) => {
        const source = await writeVideo(join(dir, `${seconds}.mp4`), { ...LOSSLESS,
          width: 160,
          height: 90,
          frames: Math.round(seconds * 25),
          frameRate: 25,
          paint: moving(3),
          quality: new Quality({ bitrate: 1_000_000 }),
          videoLate,
          tone: { frequency: 440, sampleRate: 48_000, channels: 1, seconds: seconds + videoLate, quality: new Quality({ bitrate: 128_000 }) }
        })
        const at = (rendition: Rendition) => join(dir, `${seconds}-${rendition.type}.mp4`)
        await encode({
          source: new FilePathSource(source),
          renditions: ladder,
          keyFrameInterval: 2,
          targetOf: (rendition) => new FilePathTarget(at(rendition)),
          hardwareAcceleration: REPRODUCIBLE,
          wholeIntervals: true,
          signal: AbortSignal.timeout(60_000)
        })
        return { video: await videoFactsOf(at(ladder[0]!)), audio: await audioFactsOf(at(ladder[1]!)), files: { video: at(ladder[0]!), audio: at(ladder[1]!) } }
      }
      const frame = 1024 / 48_000
      for (const [seconds, intervals] of [[5.3, 3], [6.9, 3], [1.2, 1]] as const) {
        const { audio, files, video } = await conformed(seconds, 0)
        assert.strictEqual(video.frames, intervals * 2 * 25, `${seconds} s is ${intervals} intervals of video`)
        assert.closeTo(video.duration, intervals * 2, 1e-3)
        assert.closeTo(audio.duration, intervals * 2, frame, `${seconds} s is ${intervals} intervals of audio, within a frame`)
        assert.closeTo(audio.start, video.start, frame)
        if (seconds < intervals * 2) {
          const change = async (from: number, to: number) => Math.max(...(await motionOf(files.video, from, to)))
          assert.isAbove(await change(0, seconds - 0.1), 1, "the source moves")
          assert.isBelow(await change(seconds + 0.1, intervals * 2), 1, "the frames after the source's end are its last one held")
          assert.isAtMost(await peakDbFrom(files.audio, seconds + 0.05), -90, "the audio after the source's end is silence")
        }
      }
      const late = await conformed(6, 0.2)
      assert.closeTo(late.audio.start, late.video.start, frame, "audio starts where the video does")
      assert.closeTo(late.audio.duration, 6, frame)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /**
   * Every FFmpeg call of the fork waits for a libuv threadpool thread, so four long jobs on Node's default four threads
   * left the whole-intervals test above 60 times slower and timed out. The pool vitest.config.ts sizes lets the encode
   * finish before the first of them does.
   */
  it("finishes while other work holds as many libuv threadpool threads as Node starts with", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-threadpool-"))
    try {
      const source = await writeVideo(join(dir, "short.mp4"), { ...LOSSLESS, width: 160, height: 90, frames: 30, frameRate: 25, paint: moving(3), quality: new Quality({ bitrate: 1_000_000 }),
        tone: { frequency: 440, sampleRate: 48_000, channels: 1, seconds: 1.2, quality: new Quality({ bitrate: 128_000 }) } })
      let held = true
      const holds = Array.from({ length: 4 }, () => new Promise<void>((resolve) => pbkdf2("held", "pool", 4_000_000, 64, "sha512", () => {
        held = false
        resolve()
      })))
      await encode({
        source: new FilePathSource(source),
        renditions: [{ type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 150_000 }) }, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }],
        keyFrameInterval: 2,
        targetOf: (rendition) => new FilePathTarget(join(dir, `${rendition.type}.mp4`)),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: true,
        signal: AbortSignal.timeout(60_000)
      })
      assert.isTrue(held, "the encode finished while all four jobs still held their threads")
      await Promise.all(holds)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("spanOf", () => {
  it("rounds to the nearest whole interval, never below one", () => {
    assert.deepStrictEqual(
      [5.3, 6.9, 7.1, 0.4].map((seconds) => spanOf(1, 1 + seconds, 2)),
      [{ start: 1, end: 7 }, { start: 1, end: 7 }, { start: 1, end: 9 }, { start: 1, end: 3 }]
    )
  })

  it("rounds a length summed from clips as its decimal, half an interval up", () => {
    assert.deepStrictEqual(spanOf(0, 0.3 + 2.3 + 0.4, 2), { start: 0, end: 4 })
  })
})

/** The RGB frame of `file` shown at `seconds`: the sample at `x`, `y`, and the brightest sample between two rows. */
const frameOf = async (file: string, seconds: number) => {
  const { data: rgb, width } = await rgbAt(file, seconds)
  return {
    at: (x: number, y: number) => [...rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)],
    brightest: (top: number, bottom: number) => Math.max(...rgb.subarray(top * width * 3, bottom * width * 3))
  }
}

const blackSource = (dir: string) =>
  writeVideo(join(dir, "black.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 100, frameRate: 25, paint: solid([0, 0, 0]), keyFrameInterval: 1 })

const encodedTo = (dir: string, source: string, renditions: ReadonlyArray<Rendition & { readonly name: string }>) =>
  encode({
    source: new FilePathSource(source),
    renditions,
    keyFrameInterval: 1,
    targetOf: (rendition) => new FilePathTarget(join(dir, `${rendition.name}.mp4`)),
    hardwareAcceleration: REPRODUCIBLE,
    wholeIntervals: false,
    signal: AbortSignal.timeout(120_000)
  })

describe("overlays and burn-in", { timeout: 120_000 }, () => {
  it("draws a PNG at its position, scale and opacity inside its time range only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-overlay-"))
    try {
      const png = await pngOf(40, 20, [255, 0, 0])
      await encodedTo(dir, await blackSource(dir), [{
        name: "bugged",
        type: "video",
        codec: "avc",
        height: 180,
        quality: new Quality({ bitrate: 2_000_000 }),
        overlays: [
          { png, x: 20, y: 10, scale: 1, opacity: 1, start: 1, end: 2 },
          { png, x: 200, y: 100, scale: 2, opacity: 0.5, start: 0, end: 4 }
        ]
      }])
      const file = join(dir, "bugged.mp4")
      const [before, during, after] = await Promise.all([0.5, 1.5, 2.5].map((seconds) => frameOf(file, seconds)))
      const [r, g, b] = during!.at(40, 20)
      assert.isTrue(r! > 200 && g! < 60 && b! < 60, `red inside the bug during its range: ${during!.at(40, 20).join(",")}`)
      assert.isTrue(during!.at(10, 5).every((value) => value < 30), "black outside the bug's box")
      for (const frame of [before!, after!]) assert.isTrue(frame.at(40, 20).every((value) => value < 30), `the bug shows out of its range: ${frame.at(40, 20).join(",")}`)
      const [halfRed, halfGreen] = after!.at(270, 130)
      assert.closeTo(halfRed!, 128, 30, "half opacity over black is half red")
      assert.isBelow(halfGreen!, 40)
      assert.isTrue(after!.at(290, 130).every((value) => value < 30), "twice the PNG's 40 pixels wide, so 80 from x = 200 and no further")
      assert.isAbove(after!.at(275, 135)[0]!, 90, "and twice its 20 pixels high")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /** The first caption carries every character the filtergraph escapes, so a slip in escaping fails the encode or draws nothing. */
  it("burns captions from SubRip into the picture for each caption's time only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-burnin-"))
    try {
      const captions = parseSrt("1\n00:00:01,000 --> 00:00:02,000\nDon't: stop, [now]; 100% \\o/\n\n2\n00:00:03,000 --> 00:00:03,500\nSECOND\n")
      await encodedTo(dir, await blackSource(dir), [{
        name: "open",
        type: "video",
        codec: "avc",
        height: 180,
        quality: new Quality({ bitrate: 2_000_000 }),
        burnIn: { captions, fontFile: execFileSync("fc-match", ["--format=%{file}", "sans"]).toString(), fontSize: 18, style: BURN_IN_STYLE }
      }])
      const file = join(dir, "open.mp4")
      const bottom = async (seconds: number) => (await frameOf(file, seconds)).brightest(120, 180)
      assert.isAbove(await bottom(1.5), 200, "white text in the bottom band while the first caption shows")
      assert.isAbove(await bottom(3.2), 200, "and while the second does")
      for (const seconds of [0.5, 2.5, 3.8]) assert.isBelow(await bottom(seconds), 40, `nothing drawn at ${seconds} s`)
      assert.isBelow((await frameOf(file, 1.5)).brightest(0, 100), 40, "the top of the picture is untouched")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** A deployment's fetch over local files, by range. */
const fileFetch = async (request: Request) => {
  const bytes = readFileSync(new URL(request.url))
  const range = /bytes=(\d+)-(\d*)/.exec(request.headers.get("range") ?? "")
  if (range === null) return new Response(bytes, { headers: { etag: `"${bytes.length}"` } })
  const end = range[2] === "" ? bytes.length - 1 : Math.min(Number(range[2]), bytes.length - 1)
  return new Response(bytes.subarray(Number(range[1]), end + 1), { status: 206, headers: { etag: `"${bytes.length}"`, "content-range": `bytes ${range[1]}-${end}/${bytes.length}` } })
}

/** Where a file's last video and audio packets end on the presented timeline: the fork applies the edit list to every packet. */
const endsOf = async (file: string) => {
  using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  const endOf = async (track: InputTrack | null) => {
    if (track === null) return undefined
    let end = -Infinity
    for await (const packet of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) end = Math.max(end, packet.timestamp + packet.duration)
    return end
  }
  return { video: await endOf(await input.getPrimaryVideoTrack()), audio: await endOf(await input.getPrimaryAudioTrack()) }
}

describe("audio beside video", { timeout: 120_000 }, () => {
  /** 4 s at 48 kHz is 187.5 AAC frames: the encoder pads the half frame, which ran 10.7 ms past the video and became an audio segment of its own. */
  it("ends each audio track at or before the video's end, separate or muxed, so the packager serves no audio segment past the video's last", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-audio-end-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS,
        width: 160,
        height: 90,
        frames: 100,
        frameRate: 25,
        paint: moving(5),
        quality: new Quality({ bitrate: 1_000_000 }),
        keyFrameInterval: 1,
        tone: { frequency: 440, sampleRate: 48_000, channels: 2, seconds: 4, quality: new Quality({ bitrate: 128_000 }) }
      })
      const video = { type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 200_000 }) } as const
      const aac = { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) } as const
      const ladder = [{ name: "video", ...video }, { name: "aac", ...aac }, { name: "opus", ...aac, codec: "opus" }] as const
      await encodedTo(dir, source, ladder)
      await encode({
        source: new FilePathSource(source),
        renditions: [{ type: "muxed", container: "mp4", video, audio: [aac] }],
        keyFrameInterval: 1,
        targetOf: () => new FilePathTarget(join(dir, "muxed.mp4")),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        signal: AbortSignal.timeout(120_000)
      })
      await encodedTo(dir, source, [{ name: "alone", ...aac }])
      const frame = 1024 / 48_000
      const { video: end } = await endsOf(join(dir, "video.mp4"))
      assert.closeTo(end!, 4, 1e-6)
      for (const name of ["aac", "opus", "muxed"]) {
        const { audio } = await endsOf(join(dir, `${name}.mp4`))
        assert.isAtMost(audio!, end! + 1e-6, `${name}'s audio ends with its video`)
        assert.isAbove(audio!, end! - frame, `${name}'s audio is short of its video by less than a frame`)
      }
      assert.isAbove((await endsOf(join(dir, "alone.mp4"))).audio!, 4 + 1e-3, "audio with no video beside it keeps the encoder's last frame whole")
      const origin = serve({ ...SERVE_DEFAULTS, progressiveSegmentSeconds: 1, fetch: fileFetch, streamOf: streamsOf({ ladder: { source: { files: ["video", "aac"].map((name) => pathToFileURL(join(dir, `${name}.mp4`)).href) } } }) })
      try {
        const segments = async (rendition: string) =>
          (await (await origin.fetch(new Request(`http://origin.test/ladder/${rendition}/index.m3u8`))).text()).split("\n").filter((line) => line.startsWith("#EXTINF")).map((line) => Number(/#EXTINF:([\d.]+)/.exec(line)![1]))
        const [v0, a0] = [await segments("v0"), await segments("a0")]
        assert.strictEqual(a0.length, v0.length, `audio segments ${a0.join()} beside video segments ${v0.join()}`)
        assert.isAtLeast(Math.min(...a0), 0.9, `no audio segment is a padded frame alone: ${a0.join()}`)
      } finally {
        await origin.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** The types of a file's top-level boxes, in order. */
const topLevelOf = (file: string) => {
  const bytes = readFileSync(file)
  const types: Array<string> = []
  for (let at = 0; at < bytes.length; at += bytes.readUInt32BE(at)) types.push(bytes.toString("latin1", at + 4, at + 8))
  return types
}

const everyPacketOf = async (file: string) => {
  using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  const packets: Array<string> = []
  for (const track of await input.getTracks()) {
    for await (const packet of new EncodedPacketSink(track).packets()) packets.push(`${track.id} ${packet.timestamp} ${packet.type} ${hexOf(packet.data)}`)
  }
  return packets
}

/** The coded picture's left half white, its right half black. */
const halves: Painter = (planes) => {
  for (let row = 0; row < planes.height; row++) for (let col = 0; col < planes.width; col++) planes.y[row * planes.width + col] = (col < planes.width / 2 ? 235 : 16) << planes.shift
  planes.u.fill(128 << planes.shift)
  planes.v.fill(128 << planes.shift)
}

describe("MediaConvert's output settings", { timeout: 120_000 }, () => {
  const withSource = async (run: (dir: string, source: string) => Promise<void>, written: Partial<Written> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-output-settings-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS,
        width: 160,
        height: 90,
        frames: 50,
        frameRate: 25,
        paint: moving(5),
        quality: new Quality({ bitrate: 1_000_000 }),
        keyFrameInterval: 1,
        tone: { frequency: 440, sampleRate: 48_000, channels: 2, seconds: 2, quality: new Quality({ bitrate: 128_000 }) },
        ...written
      })
      await run(dir, source)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const video = { type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 200_000 }) } as const
  const aac = { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) } as const

  it("writes an mp4 or mov moov before its media by default, as MediaConvert's progressive download, with the same packets as one placed normally after it", () =>
    withSource(async (dir, source) => {
      const muxed = (container: "mp4" | "mov", moovPlacement: MoovPlacement | "undefined") => ({ name: `${container}-${moovPlacement}`, type: "muxed", container, video, audio: [aac] }) as const
      const renditions = [muxed("mp4", "undefined"), { ...muxed("mp4", "normal"), moovPlacement: "normal" }, { ...muxed("mov", "progressive-download"), moovPlacement: "progressive-download" }, { ...muxed("mov", "normal"), moovPlacement: "normal" }, { name: "video-undefined", ...video }] as const
      await encode({ source: new FilePathSource(source), renditions, keyFrameInterval: 1, targetOf: ({ name }) => new FilePathTarget(join(dir, `${name}.mp4`)), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(120_000) })
      for (const name of ["mp4-undefined", "mov-progressive-download", "video-undefined"]) {
        const boxes = topLevelOf(join(dir, `${name}.mp4`))
        assert.isBelow(boxes.indexOf("moov"), boxes.indexOf("mdat"), `${name}: moov first (${boxes.join()})`)
      }
      for (const container of ["mp4", "mov"]) {
        const boxes = topLevelOf(join(dir, `${container}-normal.mp4`))
        assert.isAbove(boxes.indexOf("moov"), boxes.indexOf("mdat"), `${container} normal: moov last (${boxes.join()})`)
        const [moved, normal] = await Promise.all([`${container}-${container === "mp4" ? "undefined" : "progressive-download"}`, `${container}-normal`].map((name) => everyPacketOf(join(dir, `${name}.mp4`))))
        assert.isAbove(normal!.length, 100)
        assert.deepStrictEqual(moved, normal, `${container}: every chunk offset restated`)
      }
    }))

  it("refuses a moov placement on a file that has no moov", () =>
    withSource(async (dir, source) => {
      const error = await encodedTo(dir, source, [{ name: "ts", ...video, container: "mpegts", moovPlacement: "normal" }]).catch((caught: Error) => caught)
      assert.match(String(error), /moovPlacement places an mp4 or mov file's moov/)
    }))

  it("states each audio track's language as its rendition states it, else as its source track's, and the origin lists it", () =>
    withSource(async (dir, source) => {
      await encodedTo(dir, source, [{ name: "video", ...video }, { name: "spa", ...aac, language: "spa" }, { name: "own", ...aac }])
      const languageOf = async (name: string) => {
        using input = new Input({ source: new FilePathSource(join(dir, `${name}.mp4`)), formats: ALL_FORMATS })
        return (await input.getPrimaryAudioTrack())!.getLanguageCode()
      }
      assert.strictEqual(await languageOf("spa"), "spa")
      assert.strictEqual(await languageOf("own"), "und", "the source's own, which states none")
      const origin = serve({ ...SERVE_DEFAULTS, progressiveSegmentSeconds: 1, fetch: fileFetch, streamOf: streamsOf({ ladder: { source: { files: ["video", "spa"].map((name) => pathToFileURL(join(dir, `${name}.mp4`)).href) } } }) })
      try {
        assert.match(await (await origin.fetch(new Request("http://origin.test/ladder/master.m3u8"))).text(), /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*LANGUAGE="(spa|es)"/)
        assert.match(await (await origin.fetch(new Request("http://origin.test/ladder/manifest.mpd"))).text(), /<AdaptationSet[^>]*lang="(spa|es)"/)
      } finally {
        await origin.close()
      }
    }))

  it("encodes a source its tkhd turns 90 degrees as it displays, portrait: a rung of its displayed width and height, its top what the display's top shows", () =>
    withSource(async (dir, source) => {
      await encodedTo(dir, source, [{ name: "portrait", type: "video", codec: "avc", height: 160, quality: new Quality({ bitrate: 500_000 }) }])
      using input = new Input({ source: new FilePathSource(join(dir, "portrait.mp4")), formats: ALL_FORMATS })
      const track = (await input.getPrimaryVideoTrack())!
      assert.deepStrictEqual([await track.getDisplayWidth(), await track.getDisplayHeight()], [90, 160], "portrait, as the source displays")
      const turn = { 0: "", 90: "transpose=clock", 180: "hflip,vflip", 270: "transpose=cclock" }[await track.getRotation()]
      const { data, height, width } = await rgbAt(join(dir, "portrait.mp4"), 1, turn)
      assert.deepStrictEqual([width, height], [90, 160], "decoded and turned as its track states")
      const lumaOf = (rows: readonly [number, number]) => {
        let total = 0
        for (let y = rows[0]; y < rows[1]; y++) for (let x = 0; x < width * 3; x++) total += data[y * width * 3 + x]!
        return total / ((rows[1] - rows[0]) * width * 3)
      }
      assert.isAbove(lumaOf([10, 70]), 200, "the display's top is the coded picture's left, white")
      assert.isBelow(lumaOf([90, 150]), 50, "and its bottom the coded right, black")
    }, { paint: halves, rotation: 90 }))
})

describe("Dolby audio", { timeout: 120_000 }, () => {
  /** A 5.1 source with a tone on every channel. Each init must carry the `dac3` or `dec3` its sample entry needs (ETSI TS 102 366 Annex F). */
  it("writes AC-3 and E-AC-3 at 5.1 and stereo, which the packager serves in a group of their own codec each", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-dolby-"))
    try {
      const source = await writeVideo(join(dir, "surround.mp4"), { ...LOSSLESS,
        width: 160,
        height: 90,
        frames: 100,
        frameRate: 25,
        paint: moving(5),
        quality: new Quality({ bitrate: 1_000_000 }),
        keyFrameInterval: 1,
        tone: { frequency: 440, sampleRate: 48_000, channels: 6, seconds: 4, quality: new Quality({ bitrate: 384_000 }) }
      })
      const ladder = [
        { name: "video", type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 200_000 }) },
        { name: "aac", type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), numberOfChannels: 2 },
        { name: "ac3", type: "audio", codec: "ac3", quality: new Quality({ bitrate: 384_000 }) },
        { name: "ac3-stereo", type: "audio", codec: "ac3", quality: new Quality({ bitrate: 192_000 }), numberOfChannels: 2 },
        { name: "eac3", type: "audio", codec: "eac3", quality: new Quality({ bitrate: 256_000 }) }
      ] as const
      await encodedTo(dir, source, ladder)
      const probed = async (file: string) => {
        const { channels, codec } = await audioFactsOf(file)
        return `${codec},${channels}`
      }
      assert.deepStrictEqual(await Promise.all(["ac3", "ac3-stereo", "eac3"].map((name) => probed(join(dir, `${name}.mp4`)))), ["ac3,6", "ac3,2", "eac3,6"])
      const origin = serve({ ...SERVE_DEFAULTS, fetch: fileFetch, streamOf: streamsOf({ dolby: { source: { files: ladder.map(({ name }) => pathToFileURL(join(dir, `${name}.mp4`)).href) } } }) })
      try {
        const got = (path: string) => origin.fetch(new Request(`http://origin.test/dolby/${path}`))
        const master = (await (await got("master.m3u8")).text()).split("\n")
        assert.deepStrictEqual(master.filter((line) => line.startsWith("#EXT-X-MEDIA")).map((line) => /GROUP-ID="([^"]+)",NAME="(\w+)".*CHANNELS="(\d+)"/.exec(line)!.slice(1)), [
          ["audio", "a0", "2"],
          ["audio-ac-3", "a1", "6"],
          ["audio-ac-3", "a2", "2"],
          ["audio-ec-3", "a3", "6"]
        ])
        assert.deepStrictEqual(master.filter((line) => line.startsWith("#EXT-X-STREAM-INF")).map((line) => /CODECS="[^,]+,([^"]+)".*AUDIO="([^"]+)"/.exec(line)!.slice(1)), [
          ["mp4a.40.2", "audio"],
          ["ac-3", "audio-ac-3"],
          ["ec-3", "audio-ec-3"]
        ])
        const mpd = await (await got("manifest.mpd")).text()
        assert.deepStrictEqual([...mpd.matchAll(/<AdaptationSet id="(audio[^"]*)"/g)].map(([, id]) => id), ["audio", "audio-ac-3", "audio-ec-3"])
        assert.deepStrictEqual(
          [...mpd.matchAll(/codecs="(ac-3|ec-3)"[^>]*>\s*<AudioChannelConfiguration schemeIdUri="tag:dolby.com,2014:dash:audio_channel_configuration:2011" value="(\w+)"/g)].map(([, codec, mask]) => [codec, mask]),
          [["ac-3", "F801"], ["ac-3", "A000"], ["ec-3", "F801"]]
        )
        for (const [rendition, entry, box, codec] of [["a1", "ac-3", "dac3", "ac3"], ["a3", "ec-3", "dec3", "eac3"]] as const) {
          const init = Buffer.from(await (await got(`${rendition}/init.mp4`)).arrayBuffer())
          assert.isAbove(init.indexOf(box), init.indexOf(entry), `${rendition}'s ${entry} sample entry carries its ${box}`)
          const joined = join(dir, `${rendition}.cmaf.mp4`)
          writeFileSync(joined, Buffer.concat([init, Buffer.from(await (await got(`${rendition}/1.m4s`)).arrayBuffer())]))
          assert.strictEqual(await probed(joined), `${codec},6`, "the served CMAF reads back as 5.1 of its codec")
        }
      } finally {
        await origin.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("embedded captions", { timeout: 120_000 }, () => {
  const pairsOf = (words: ReadonlyArray<readonly [number, number]>, type: 0 | 2 | 3 = 0) => words.map(([byte0, byte1]): ClosedCaptionBytePair => ({ type, byte0, byte1 }))
  /** Every cc_data pair but padding, as `<seconds>:<cc_type>:<bytes>`, read from each packet's SEI by the fork. */
  const pairsIn = async (bytes: ArrayBuffer) => {
    using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
    const track = (await input.getPrimaryVideoTrack())!
    const [config, codec] = [(await track.getDecoderConfig())!, await track.getCodec()]
    if (codec !== "avc" && codec !== "hevc") throw new Error(`no SEI in ${codec}`)
    const found: Array<string> = []
    for await (const packet of new EncodedPacketSink(track).packets()) {
      for (const { byte0, byte1, type } of parsePacketClosedCaptions(packet.data, config, codec) ?? []) {
        if (type !== 0 || byte0 !== 0x80) found.push(`${packet.timestamp.toFixed(2)}:${type}:${hexOf(Uint8Array.of(byte0, byte1))}`)
      }
    }
    return found.sort()
  }

  /** A broadcast encoder writes cc_data on every frame, padding where it has nothing to send; frame 39, the last, sends a character. */
  it("carries a source's CEA-608 and 708 into every AVC and HEVC rung frame for frame, its rate changed or not, and none into a held frame", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-captions-"))
    try {
      const captions = (frame: number) => {
        if (frame === 10) return [...pairsOf(popOnPairsOf(["HELLO"])), ...pairsOf([[0x02, 0x21]], 3), ...pairsOf([[0x41, 0x42]], 2)]
        if (frame === 30) return pairsOf(ERASED_PAIRS)
        return pairsOf(frame === 39 ? [[0xc1, 0x80]] : [[0x80, 0x80]])
      }
      const source = await writeVideo(join(dir, "captioned.mp4"), { ...LOSSLESS, width: 160, height: 90, frames: 40, frameRate: 25, paint: moving(3), captions })
      const rungs: ReadonlyArray<VideoRendition> = [
        { type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 300_000 }) },
        { type: "video", codec: "hevc", height: 90, quality: new Quality({ bitrate: 300_000 }) },
        { type: "video", codec: "avc", height: 90, quality: new Quality({ bitrate: 300_000 }), frameRate: 50, sharpen: 0.5 }
      ]
      const targets = rungs.map(() => new BufferTarget())
      await encode({ source: new FilePathSource(source), renditions: rungs, keyFrameInterval: 1, targetOf: (rendition) => targets[rungs.indexOf(rendition)]!, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: true, signal: AbortSignal.timeout(60_000) })
      const sent = await pairsIn(new Uint8Array(readFileSync(source)).buffer)
      assert.include(sent, "1.56:0:c180", "the source's last frame sends a character")
      for (const [at, target] of targets.entries()) {
        assert.deepStrictEqual(await pairsIn(target.buffer!), sent, `rung ${at}: each pair on the frame that carried it, once`)
        assert.deepStrictEqual((await extractCea608(new BufferSource(target.buffer!), 1)).map((caption) => [textOf(caption), caption.start, caption.end]), [["HELLO", 400, 1200]], `rung ${at}`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("quality targets", { timeout: 180_000 }, () => {
  /** Bits in the fullest second of a file's video, which VBV bounds by a second at the ceiling plus the buffer. */
  const fullestSecond = async (file: string) => {
    using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
    const packets: Array<{ readonly at: number; readonly bits: number }> = []
    for await (const packet of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) packets.push({ at: packet.timestamp, bits: packet.byteLength * 8 })
    return Math.max(...packets.map(({ at }) => packets.filter((each) => each.at >= at && each.at < at + 1).reduce((total, each) => total + each.bits, 0)))
  }
  const bitrateOf = async (file: string) => (await videoFactsOf(file)).bitrate
  /** The rate control x264 and x265 state in their own SEI. */
  const rateControlOf = (file: string) => /options: .*?\brc=(\w+)/.exec(readFileSync(file).toString("latin1"))?.[1]

  const CEILING = 400_000

  /** A flat grey and per-pixel noise, the least and the most a picture asks of an encoder, at one target quality. */
  for (const codec of ["avc", "hevc"] as const) {
    it(`${codec}: one target quality spends by the picture's complexity, and a ceiling bounds it as VBV does`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `beeframe-quality-${codec}-`))
      try {
        const grey = solid([128, 128, 128])
        for (const [name, paint] of [["flat", grey], ["noise", noisy(grey, 127, 1)]] as const) await writeVideo(join(dir, `${name}.mp4`), { ...LOSSLESS, width: 320, height: 180, frames: 75, frameRate: 25, paint })
        const capped = new Quality({ quantizer: 26, maxBitrate: CEILING, bufferSize: CEILING })
        const targeted = (name: string, as: string, quality: Quality) =>
          encodedTo(dir, join(dir, `${name}.mp4`), [{ name: as, type: "video", codec, height: 180, quality }])
        await targeted("flat", "flat-capped", capped)
        await targeted("noise", "noise-capped", capped)
        await targeted("noise", "noise-open", new Quality({ quantizer: 26 }))
        const [flat, noise, open] = ["flat-capped", "noise-capped", "noise-open"].map((name) => join(dir, `${name}.mp4`))
        assert.strictEqual(rateControlOf(noise!), "crf", "a capped target quality is CRF")
        assert.isAbove(await bitrateOf(noise!), 10 * (await bitrateOf(flat!)), "the noise takes far more bits at the same target")
        assert.isAbove(await bitrateOf(open!), 10 * CEILING, "uncapped, the noise is far over the ceiling, so the ceiling is what holds it")
        assert.isAtMost(await fullestSecond(noise!), 2 * CEILING, "no second over a second at the ceiling plus its one-second buffer")
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
})

/** Over every frame after `graph`, as `signalstats` reports: the mean of each frame's average and of its brightest luma. */
const lumaOf = async (file: string, graph: string) => {
  const [averages, maxima]: [Array<number>, Array<number>] = [[], []]
  for await (const { data } of picturesOf(file, { graph, format: "gray" })) {
    averages.push(data.reduce((sum, value) => sum + value, 0) / data.length)
    maxima.push(data.reduce((most, value) => Math.max(most, value), 0))
  }
  const mean = (values: ReadonlyArray<number>) => values.reduce((sum, value) => sum + value, 0) / values.length
  return { average: mean(averages), max: mean(maxima) }
}

/** Each source with its transfer as zscale names it and as the fork does. */
const HDR_SOURCES = [["hdr10-720p.mp4", "smpte2084", "pq"], ["hlg-720p.mp4", "arib-std-b67", "hlg"]] as const

/** Two seconds of a synthetic HDR source's video, its packets copied as they are. */
const hdrSource = async (dir: string, name: string) => {
  const source = join(dir, name)
  using input = new Input({ source: new FilePathSource(join("assets", name)), formats: ALL_FORMATS })
  const conversion = await Conversion.init({ input, output: new Output({ format: new Mp4OutputFormat(), target: new FilePathTarget(source) }), audio: { discard: true }, trim: { start: 0, end: 2 } })
  await conversion.execute()
  return source
}

/** A rung's stated size: its dimensions, and the colour at a row near its top edge, where `contain` puts a bar. */
describe("size", { timeout: 120_000 }, () => {
  const sizeOf = async (file: string) => {
    const { height, width } = await videoFactsOf(file)
    return `${width},${height}`
  }
  const redAt = async (file: string, x: number, y: number) => {
    const picture = await rgbAt(file, (await videoFactsOf(file)).start)
    const [r, g, b] = picture.data.subarray((y * picture.width + x) * 3)
    return r! > 150 && g! < 80 && b! < 80
  }

  it("states a width of its own, the source fitted to it by fill, contain or cover, and follows the source's aspect without one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-size-"))
    try {
      const source = await writeVideo(join(dir, "red.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, keyFrameInterval: 1, paint: solid([255, 0, 0]) })
      const rung = { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 400_000 }) } as const
      await encodedTo(dir, source, [
        { ...rung, name: "fill", size: { width: 180, fit: "fill" } },
        { ...rung, name: "contain", size: { width: 180, fit: "contain" } },
        { ...rung, name: "cover", size: { width: 180, fit: "cover" } },
        { ...rung, name: "aspect" }
      ])
      for (const name of ["fill", "contain", "cover"]) assert.strictEqual(await sizeOf(join(dir, `${name}.mp4`)), "180,180", name)
      assert.strictEqual(await sizeOf(join(dir, "aspect.mp4")), "320,180")
      assert.isFalse(await redAt(join(dir, "contain.mp4"), 90, 4), "contain bars the top")
      assert.isTrue(await redAt(join(dir, "contain.mp4"), 90, 90), "and shows the picture between")
      assert.isTrue(await redAt(join(dir, "cover.mp4"), 90, 4), "cover fills to the edge")
      assert.isTrue(await redAt(join(dir, "fill.mp4"), 90, 4), "and so does fill")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("colour", { timeout: 120_000 }, () => {
  it("keeps a lossless 8-bit AVC source's rungs 8-bit, its depth read from the SPS rather than High 4:4:4's profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-depth-"))
    try {
      const source = await writeVideo(join(dir, "lossless.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25, paint: moving(1) })
      const rung = { type: "video", height: 180, quality: new Quality({ bitrate: 400_000 }) } as const
      await encodedTo(dir, source, [{ ...rung, name: "avc", codec: "avc" }, { ...rung, name: "hevc", codec: "hevc" }])
      for (const name of ["avc", "hevc"]) assert.strictEqual((await videoFactsOf(join(dir, `${name}.mp4`))).format, "I420", name)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps an HDR10 source 10-bit BT.2020 PQ with its static metadata, and an HLG one HLG, on HEVC and AV1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-hdr-"))
    try {
      for (const [name, , transfer] of HDR_SOURCES) {
        const source = await hdrSource(dir, name)
        for (const codec of ["hevc", "av1"] as const) {
          const as = `${transfer}-${codec}`
          await encodedTo(dir, source, [{ name: as, type: "video", codec, height: 360, quality: new Quality({ bitrate: 800_000 }) }])
          const colour = await videoFactsOf(join(dir, `${as}.mp4`))
          assert.deepStrictEqual([colour.format, colour.colorSpace.transfer, colour.colorSpace.primaries], ["I420P10", transfer, "bt2020"], as)
          if (transfer === "pq") {
            assert.isDefined(colour.hdrStaticMetadata?.masteringDisplay, as)
            assert.strictEqual(colour.hdrStaticMetadata?.contentLight?.maxContentLightLevel, 1000, as)
            assert.strictEqual(colour.hdrStaticMetadata?.contentLight?.maxPicAverageLightLevel, 400, as)
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /**
   * The synthetic sources' brightest scenes sit far above 100 nits, so a conversion to BT.709 that only clips reaches
   * peak white on average; tone mapped, the highlights are compressed below it and the mean stays mid-grey.
   */
  it("tone maps an HDR10 or HLG source to 8-bit BT.709 when the rendition asks for SDR, without clipping, on a rung scaled down and on one at the source's own height", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-sdr-"))
    try {
      for (const [name, zscaled, transfer] of HDR_SOURCES) {
        const source = await hdrSource(dir, name)
        const clipped = await lumaOf(source, `zscale=tin=${zscaled}:pin=bt2020:min=bt2020nc:t=bt709:p=bt709:m=bt709,format=yuv420p`)
        assert.isAtLeast(clipped.max, 230, `the clipping conversion reaches peak white: ${JSON.stringify(clipped)}`)
        for (const height of [360, 720]) {
          const rung = `${transfer}-${height}`
          await encodedTo(dir, source, [{ name: rung, type: "video", codec: "hevc", height, quality: new Quality({ bitrate: 800_000 }), dynamicRange: "sdr" }])
          const file = join(dir, `${rung}.mp4`)
          const colour = await videoFactsOf(file)
          assert.deepStrictEqual([colour.format, colour.colorSpace.transfer, colour.colorSpace.primaries], ["I420", "bt709", "bt709"], rung)
          assert.isUndefined(colour.hdrStaticMetadata, rung)
          const mapped = await lumaOf(file, "")
          assert.isBelow(mapped.max, 200, `${rung}: tone mapped, the highlights stay under it: ${JSON.stringify(mapped)}`)
          assert.isTrue(mapped.average > 50 && mapped.average < 140, `${rung}: and the picture is neither crushed nor washed out: ${JSON.stringify(mapped)}`)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /** A two-point LUT that swaps red and blue: a red picture comes out blue only if the LUT was applied. */
  it("applies a 3D LUT from a .cube file's bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-lut-"))
    try {
      const source = await writeVideo(join(dir, "red.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, paint: solid([255, 0, 0]) })
      const entries = [0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${b} ${g} ${r}`)))
      const lut = new TextEncoder().encode(["LUT_3D_SIZE 2", ...entries].join("\n"))
      await encodedTo(dir, source, [{ name: "swapped", type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 1_000_000 }), lut }])
      const [r, g, b] = (await frameOf(join(dir, "swapped.mp4"), 1)).at(160, 90)
      assert.isTrue(b! > 200 && r! < 60 && g! < 60, `blue where the source is red: ${[r, g, b].join(",")}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps an SDR source 10-bit on an HEVC rung when the source is, and 8-bit when it is 8-bit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-sdr-depth-"))
    try {
      for (const [format, bitDepth] of [["I420P10", 10], ["I420", 8]] as const) {
        const source = await writeVideo(join(dir, `${format}.mp4`), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, codec: "hevc", bitDepth, quality: new Quality({ bitrate: 2_000_000 }), paint: moving(1) })
        await encodedTo(dir, source, [{ name: `out-${format}`, type: "video", codec: "hevc", height: 180, quality: new Quality({ bitrate: 800_000 }) }])
        assert.strictEqual((await videoFactsOf(join(dir, `out-${format}.mp4`))).format, format)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** ST 2094-40 side data of each frame of a file's video, in display order, as FFmpeg decodes it: `undefined` where a frame has none. */
const hdr10PlusOf = (file: string) =>
  /** SAFETY: ffprobe's JSON writer states `frames`, each with a `side_data_list` of typed entries where it has any. */
  (JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=side_data_list", "-of", "json", file]).toString()) as { frames: ReadonlyArray<{ side_data_list?: ReadonlyArray<{ side_data_type: string }> }> })
    .frames.map(({ side_data_list }) => side_data_list?.find(({ side_data_type }) => side_data_type.includes("SMPTE2094-40")))

/** A second of 1280x720 HEVC PQ at 24 fps whose every picture carries an ST 2094-40 prefix SEI, its maxscl stepping per frame. */
describe("HDR10+", { timeout: 120_000 }, () => {
  it("keeps every frame's ST 2094-40 on an HEVC rung, sharpened or not, and on an AV1 rung, and none on a rung tone mapped to SDR or colour corrected", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-hdr10plus-"))
    try {
      const source = join(import.meta.dirname, "fixtures", "hdr10plus.mp4")
      const rung = { type: "video", codec: "hevc", height: 360, quality: new Quality({ bitrate: 1_000_000 }) } as const
      await encodedTo(dir, source, [
        { ...rung, name: "plain" },
        { ...rung, name: "sharp", sharpen: 0.5 },
        { ...rung, name: "av1", codec: "av1" },
        { ...rung, name: "sdr", dynamicRange: "sdr" },
        { ...rung, name: "corrected", colorCorrector: { ...COLOR_CORRECTOR_DEFAULTS, contrast: 60 } }
      ])
      const original = hdr10PlusOf(source)
      assert.lengthOf(original.filter((each) => each !== undefined), 24)
      for (const name of ["plain", "sharp", "av1"]) {
        const encoded = hdr10PlusOf(join(dir, `${name}.mp4`))
        assert.lengthOf(encoded.filter((each) => each !== undefined), 24, `${name}: ST 2094-40 on every frame`)
        assert.deepStrictEqual(encoded, original, `${name}: each frame's own, in display order`)
        assert.isTrue(encoded.slice(1).every((each, at) => JSON.stringify(each) !== JSON.stringify(encoded[at])), `${name}: consecutive frames' payloads differ`)
      }
      for (const name of ["sdr", "corrected"]) {
        assert.deepStrictEqual(hdr10PlusOf(join(dir, `${name}.mp4`)).filter((each) => each !== undefined), [], `${name}: none over a picture whose tone or levels changed`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** dovi_tool's profile 8.1 RPUs over a second of 160x90 HEVC PQ at 25 fps, muxed by GPAC MP4Box. */
describe("Dolby Vision", { timeout: 120_000 }, () => {
  it("keeps a profile 8.1 source's RPUs frame for frame on each HEVC rung, its record restating the rung's level, and none on a rung tone mapped to SDR", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-dolby-vision-"))
    try {
      const source = join(import.meta.dirname, "fixtures", "dolby-vision-8.1.mp4")
      const rung = { type: "video", codec: "hevc", quality: new Quality({ bitrate: 300_000 }) } as const
      await encodedTo(dir, source, [{ ...rung, name: "90", height: 90 }, { ...rung, name: "72", height: 72 }, { ...rung, name: "sdr", height: 90, dynamicRange: "sdr" }])
      const original = await rpusOf(source)
      assert.lengthOf(original.rpus, 25)
      for (const name of ["90", "72"]) {
        const encoded = await rpusOf(join(dir, `${name}.mp4`))
        assert.deepStrictEqual(encoded.dolbyVision, { ...original.dolbyVision!, level: 1 }, `${name}: the source's record at the rung's level`)
        assert.deepStrictEqual(encoded.rpus, original.rpus, `${name}: the source's RPU on every frame, in display order`)
      }
      const sdr = await rpusOf(join(dir, "sdr.mp4"))
      assert.isUndefined(sdr.dolbyVision)
      assert.deepStrictEqual(sdr.rpus, sdr.rpus.map(() => []), "no RPU over a picture tone mapped away from it")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps the record and every frame's RPU on a rung it sharpens or denoises, since neither changes what an RPU maps", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-dolby-vision-stages-"))
    try {
      const source = join(import.meta.dirname, "fixtures", "dolby-vision-8.1.mp4")
      const rung = { type: "video", codec: "hevc", quality: new Quality({ bitrate: 300_000 }), height: 90 } as const
      await encodedTo(dir, source, [{ ...rung, name: "sharp", sharpen: 0.5 }, { ...rung, name: "quiet", noiseReducer: { filter: "hqdn3d", strength: 4 } }])
      const original = await rpusOf(source)
      for (const name of ["sharp", "quiet"]) {
        const encoded = await rpusOf(join(dir, `${name}.mp4`))
        assert.isDefined(encoded.dolbyVision, `${name}: its record kept`)
        assert.deepStrictEqual(encoded.rpus, original.rpus, `${name}: the source's RPU on every frame`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const RECORD = { profile: 8, level: 5, blSignalCompatibilityId: 1, rpuPresent: true, elPresent: false, blPresent: true }
  const PQ = { primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: false } as const
  /** The Dolby Vision a rung declares, built from a 16:9 source of `colorSpace` carrying `dolbyVision` at `frameRate`. */
  const declaredOf = async (rendition: VideoRung, dolbyVision: DoviConfig, colorSpace: VideoColorSpaceInit, frameRate: number) => {
    const rung = await videoRungOf(rendition, { aspect: 16 / 9, displayHeight: 1080, pixelAspect: 1, colorSpace, config: { codec: "hvc1.2.4.L120.B0", dolbyVision }, frameRate }, { keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE, threading: "fixed", pass: undefined, base: 0, dvb: undefined, keyFrameAt: () => false, onEncodedPacket: undefined, statMux: undefined })
    rung.close()
    return rung.metadata.dolbyVision
  }

  it("keeps profile 8 on an HEVC rung whose colours are the source's, and no other", async () => {
    const rung = { type: "video", codec: "hevc", height: 720, quality: new Quality({ bitrate: 3_000_000 }) } as const
    assert.deepStrictEqual(await declaredOf(rung, RECORD, PQ, 25), { ...RECORD, level: 2 })
    assert.isDefined(await declaredOf({ ...rung, dynamicRange: "sdr" }, { ...RECORD, blSignalCompatibilityId: 2 }, BT709, 25), "8.2 over SDR on an SDR rung, which nothing tone maps")
    assert.isUndefined(await declaredOf({ ...rung, dynamicRange: "sdr" }, RECORD, PQ, 25), "tone mapped")
    assert.isUndefined(await declaredOf({ ...rung, lut: new Uint8Array() }, RECORD, PQ, 25), "through a LUT")
    assert.isUndefined(await declaredOf({ ...rung, codec: "avc" }, RECORD, PQ, 25), "on AVC")
    assert.isUndefined(await declaredOf(rung, { ...RECORD, profile: 7, blSignalCompatibilityId: 6, elPresent: true }, PQ, 25), "profile 7's enhancement layer")
    assert.isUndefined(await declaredOf(rung, { ...RECORD, profile: 5, blSignalCompatibilityId: 0 }, PQ, 25), "profile 5's base")
  })

  it("states the lowest level that holds the picture a rung codes, at the frame rate it runs at", async () => {
    const levelOf = async (rendition: Omit<VideoRung, "type" | "codec" | "quality">, frameRate: number) =>
      (await declaredOf({ type: "video", codec: "hevc", quality: new Quality({ bitrate: 3_000_000 }), ...rendition }, RECORD, PQ, frameRate))!.level
    assert.strictEqual(await levelOf({ height: 720 }, 24), 1)
    assert.strictEqual(await levelOf({ height: 720 }, 25), 2)
    assert.strictEqual(await levelOf({ height: 720, frameRate: 24 }, 25), 1, "the rung's own frame rate, not the source's")
    assert.strictEqual(await levelOf({ height: 720, size: { width: 1282, fit: "contain" } }, 24), 3, "wider than levels 1 and 2 allow: its coded width, not its height times the aspect")
    assert.strictEqual(await levelOf({ height: 1080 }, 24), 3)
    assert.strictEqual(await levelOf({ height: 1080 }, 60), 5)
    assert.strictEqual(await levelOf({ height: 2160 }, 60), 9)
    assert.strictEqual(await levelOf({ height: 4320 }, 30), 11)
    await levelOf({ height: 4320 }, 240).then(() => assert.fail("no level holds 8K at 240 fps"), () => undefined)
  })
})

describe("encoder controls", { timeout: 120_000 }, () => {
  const settingsOf = (file: string) => readFileSync(file).toString("latin1")
  const withEncoded = async (rendition: Partial<VideoRendition>, check: (file: string) => Promise<void> | void) => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-controls-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, quality: new Quality({ bitrate: 2_000_000 }), paint: moving(1) })
      await encodedTo(dir, source, [{ name: "out", type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 400_000 }), ...rendition }])
      await check(join(dir, "out.mp4"))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it("states a profile and level in the codec string", () =>
    withEncoded({ encoder: { profile: "high", level: 4.1 } }, async (file) => {
      using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
      assert.match((await (await input.getPrimaryVideoTrack())!.getCodecParameterString())!, /^avc1\.6400.{0,2}29$/i)
    }))

  it("encodes in presentation order with maxBFrames 0, which the default does not", async () => {
    const reordered = async (file: string) => (await packetsOf(file)).filter((packet) => packet.timestamp !== packet.decodeTimestamp).length
    await withEncoded({ encoder: { maxBFrames: 0 } }, async (file) => assert.strictEqual(await reordered(file), 0))
    await withEncoded({}, async (file) => assert.isAbove(await reordered(file), 0))
  })

  it("applies a preset", () => withEncoded({ encoder: { preset: "ultrafast" } }, (file) => assert.match(settingsOf(file), /\bsubme=0\b/)))

  it("merges options into the encoder's own parameters", () =>
    withEncoded({ encoder: { options: { "x264-params": "aq-mode=3" } } }, (file) => assert.match(settingsOf(file), /\baq=3\b/)))

  it("encodes on the one thread REPRODUCIBLE fixes, joined with a host's own params", () =>
    withEncoded({ encoder: { options: { "x264-params": "aq-mode=3" } } }, (file) => {
      assert.match(settingsOf(file), /\bthreads=1\b/)
      assert.match(settingsOf(file), /\baq=3\b/)
    }))

  it("rejects an option that overwrites a parameter key frame alignment needs", async () => {
    let failure: unknown
    await withEncoded({ encoder: { options: { "x264-params": "scenecut=40" } } }, () => undefined).catch((error) => (failure = error))
    assert.match(String(failure), /scenecut/)
  })
})

describe("two-pass", { timeout: 300_000 }, () => {
  const TARGET = 600_000
  const bitrateOf = async (file: string) => (await videoFactsOf(file)).bitrate
  const twoPassDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith("beeframe-twopass-"))

  it("lands nearer its target bitrate than one pass on a source that changes in complexity, and states rc=2pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-passes-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 640, height: 360, frames: 300, frameRate: 25, quality: new Quality({ quantizer: 12 }), paint: shots([[enlarged(moving(1), 4), 150], [noisy(moving(1), 80, 2), 150]]) })
      const quality = new Quality({ bitrate: TARGET })
      const renditions = [{ name: "one", type: "video", codec: "avc", height: 360, quality }, { name: "two", type: "video", codec: "avc", height: 360, quality, twoPass: true }] as const
      await encodedTo(dir, source, renditions)
      const one = join(dir, "one.mp4")
      const two = join(dir, "two.mp4")
      const rate = (file: string) => /options: .*?\brc=(\w+)/.exec(readFileSync(file).toString("latin1"))?.[1]
      assert.notStrictEqual(rate(one), "2pass")
      assert.strictEqual(rate(two), "2pass")
      const [oneRate, twoRate] = [await bitrateOf(one), await bitrateOf(two)]
      const miss = (rate: number) => Math.abs(rate - TARGET) / TARGET
      assert.isBelow(miss(twoRate), 0.1, "two-pass within 10% of the target")
      assert.isBelow(miss(twoRate), miss(oneRate), "and closer than one pass")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses a two-pass rung with a target quality, before writing anything", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-passes-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25, paint: moving(1) })
      let failure: unknown
      await encodedTo(dir, source, [{ name: "q", type: "video", codec: "avc", height: 180, quality: new Quality({ quantizer: 26 }), twoPass: true }]).catch((error) => (failure = error))
      assert.match(String(failure), /bitrate quality/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("removes its statistics directory when the encode is aborted after the first pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-passes-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, paint: moving(1) })
      const before = twoPassDirs()
      const controller = new AbortController()
      let failure: unknown
      let during = 0
      await encode({
        source: new FilePathSource(source),
        renditions: [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 500_000 }), twoPass: true }],
        keyFrameInterval: 1,
        targetOf: () => {
          during = twoPassDirs().length
          controller.abort()
          return new BufferTarget()
        },
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        signal: controller.signal
      }).catch((error) => (failure = error))
      assert.isTrue(controller.signal.aborted)
      assert.isDefined(failure)
      assert.strictEqual(during, before.length + 1, "the directory existed when the abort came")
      assert.deepStrictEqual(twoPassDirs(), before)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("qvbr", { timeout: 600_000 }, () => {
  const MEDIUM = { ...LOSSLESS, width: 1920, height: 1080, frames: 50, frameRate: 25, paint: noisy(card(1), 6, 1) }
  const HARD = { ...LOSSLESS, width: 640, height: 360, frames: 150, frameRate: 25, paint: noisy(moving(1), 30, 2) }
  const SMALL = { ...LOSSLESS, width: 320, height: 180, frames: 25, frameRate: 25, paint: moving(1) }
  const source = (dir: string, written: Written) => writeVideo(join(dir, "source.mp4"), written)
  /** vmaf_v0.6.1 of each frame at 1080p, the model and size `QVBR_VMAF` is stated in. */
  const vmafOf = (reference: string, file: string) =>
    vmafFramesOf({ reference: new FilePathSource(reference), distorted: new FilePathSource(file), width: 1920, height: 1080, model: "vmaf_v0.6.1", threads: VMAF_TEST_THREADS, subsample: 1, signal: AbortSignal.timeout(300_000) })
  const meanOf = (scores: ReadonlyArray<number>) => scores.reduce((sum, score) => sum + score, 0) / scores.length
  const packetsOf = async (file: string) => {
    using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
    const packets: Array<{ readonly at: number; readonly bits: number }> = []
    for await (const packet of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) packets.push({ at: packet.timestamp, bits: packet.byteLength * 8 })
    return packets
  }
  const bitsBetween = (packets: ReadonlyArray<{ readonly at: number; readonly bits: number }>, from: number, to: number) =>
    packets.filter(({ at }) => at >= from && at < to).reduce((total, { bits }) => total + bits, 0)
  const settingsOf = (file: string) => readFileSync(file).toString("latin1")
  const averageOf = (file: string, seconds: number) => (readFileSync(file).byteLength * 8) / seconds
  const withDir = async (check: (dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-qvbr-"))
    try {
      await check(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it("states its CRF, VBV, lookahead and adaptive quantisation in x264's and x265's settings SEI", () =>
    withDir(async (dir) => {
      const from = await source(dir, SMALL)
      const quality = qvbr(7, { maxBitrate: 1_000_000, maxAverageBitrate: null })
      await encodedTo(dir, from, [{ name: "avc", type: "video", codec: "avc", height: 180, quality }, { name: "hevc", type: "video", codec: "hevc", height: 180, quality }])
      const avc = settingsOf(join(dir, "avc.mp4"))
      for (const setting of [`crf=${CODECS.avc.qvbr.crf[6]}.0`, "rc_lookahead=60", "aq=3:", "mbtree=1", "vbv_maxrate=1000", "vbv_bufsize=2000"]) assert.include(avc, setting)
      const hevc = settingsOf(join(dir, "hevc.mp4"))
      for (const setting of [`crf=${CODECS.hevc.qvbr.crf[6]}.0`, "rc-lookahead=60", "aq-mode=3", " cutree", "vbv-maxrate=1000", "vbv-bufsize=2000"]) assert.include(hevc, setting)
    }))

  for (const codec of ["avc", "hevc", "av1"] as const)
    it(`writes the same ${codec} bytes on every run under a cap that binds`, () =>
      withDir(async (dir) => {
        const from = await source(dir, HARD)
        const rendition: VideoRendition = { type: "video", codec, height: 360, quality: qvbr(9, { maxBitrate: 1_000_000, maxAverageBitrate: null }) }
        const written = async () => {
          const target = new BufferTarget()
          await encode({ source: new FilePathSource(from), renditions: [rendition], keyFrameInterval: 2, targetOf: () => target, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(120_000) })
          return Buffer.from(target.buffer!).toString("base64")
        }
        const first = await written()
        for (let run = 0; run < 2; run++) assert.isTrue(first === await written(), `run ${run + 2} wrote other bytes`)
      }))

  it("refuses a hardware encoder, and an average cap on a codec with no second pass, before writing anything", () =>
    withDir(async (dir) => {
      const from = await source(dir, SMALL)
      const attempt = (rendition: VideoRendition, hardwareAcceleration: "prefer-hardware" | "prefer-software") =>
        encode({ source: new FilePathSource(from), renditions: [rendition], keyFrameInterval: 1, targetOf: () => new BufferTarget(), hardwareAcceleration, wholeIntervals: false, signal: AbortSignal.timeout(60_000) }).then(() => "written", String)
      assert.match(await attempt({ type: "video", codec: "avc", height: 180, quality: qvbr(5, { maxBitrate: 1_000_000, maxAverageBitrate: null }) }, "prefer-hardware"), /software encoder/)
      assert.match(await attempt({ type: "video", codec: "av1", height: 180, quality: qvbr(5, { maxBitrate: 1_000_000, maxAverageBitrate: 500_000 }) }, "prefer-software"), /two passes/)
    }))

  it("spends more bits for more quality: VMAF and bitrate rise with the level", () =>
    withDir(async (dir) => {
      const from = await source(dir, MEDIUM)
      const levels = [3, 6, 9] as const
      await encodedTo(dir, from, levels.map((level) => ({ name: `l${level}`, type: "video", codec: "avc", height: 1080, quality: qvbr(level, { maxBitrate: 50_000_000, maxAverageBitrate: null }) })))
      const measured: Array<{ readonly level: number; readonly vmaf: number; readonly bitrate: number }> = []
      for (const level of levels) measured.push({ level, vmaf: meanOf(await vmafOf(from, join(dir, `l${level}.mp4`))), bitrate: averageOf(join(dir, `l${level}.mp4`), 2) })
      for (const [at, each] of measured.entries()) {
        if (at === 0) continue
        assert.isAbove(each.vmaf, measured[at - 1]!.vmaf, `level ${each.level} scores above level ${measured[at - 1]!.level}`)
        assert.isAbove(each.bitrate, measured[at - 1]!.bitrate, `level ${each.level} spends more than level ${measured[at - 1]!.level}`)
      }
    }))

  it("lands one level on x264 and x265 within 3 VMAF of each other and of the level's target", () =>
    withDir(async (dir) => {
      const from = await source(dir, MEDIUM)
      const level = 7
      const target = QVBR_VMAF[level - 1]!
      await encodedTo(dir, from, (["avc", "hevc"] as const).map((codec) => ({ name: codec, type: "video", codec, height: 1080, quality: qvbr(level, { maxBitrate: 50_000_000, maxAverageBitrate: null }) })))
      const [avc, hevc] = [meanOf(await vmafOf(from, join(dir, "avc.mp4"))), meanOf(await vmafOf(from, join(dir, "hevc.mp4")))]
      assert.closeTo(avc, hevc, 3)
      assert.closeTo(avc, target, 3)
      assert.closeTo(hevc, target, 3)
    }))

  /**
   * VBV is the peak's contract: any window's bits are at most the window at maxBitrate plus the buffer. One second
   * reaches 1.3 times the peak and the last segment spends what the buffer holds, so the file's rate is what holds to it.
   */
  it("holds the peak: no second over a second at maxBitrate plus the buffer, and the file within 10% of maxBitrate", () =>
    withDir(async (dir) => {
      const from = await source(dir, HARD)
      const MAX = 1_000_000
      const SEGMENT = 2
      await encode({
        source: new FilePathSource(from),
        renditions: [
          { name: "capped", type: "video", codec: "avc", height: 360, quality: qvbr(9, { maxBitrate: MAX, maxAverageBitrate: null }) },
          { name: "open", type: "video", codec: "avc", height: 360, quality: qvbr(9, { maxBitrate: 50_000_000, maxAverageBitrate: null }) }
        ],
        keyFrameInterval: SEGMENT,
        targetOf: ({ name }) => new FilePathTarget(join(dir, `${name}.mp4`)),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        signal: AbortSignal.timeout(120_000)
      })
      assert.isAbove(averageOf(join(dir, "open.mp4"), 6), 3 * MAX, "uncapped, the level would spend far more")
      const packets = await packetsOf(join(dir, "capped.mp4"))
      const fullest = Math.max(...packets.map(({ at }) => bitsBetween(packets, at, at + 1)))
      const average = bitsBetween(packets, 0, 6) / 6
      assert.isAtMost(fullest, MAX + QVBR_BUFFER_SECONDS * MAX)
      assert.isAtMost(average, 1.1 * MAX)
    }))

  it("holds maxAverageBitrate by encoding again in two passes where the CRF encode averages over it, and keeps the CRF encode where it does not", () =>
    withDir(async (dir) => {
      const from = await source(dir, HARD)
      const CAP = 1_500_000
      const rate = (file: string) => /options: .*?\brc=(\w+)/.exec(settingsOf(file))?.[1]
      await encodedTo(dir, from, [
        { name: "crf", type: "video", codec: "avc", height: 360, quality: qvbr(8, { maxBitrate: 6_000_000, maxAverageBitrate: null }) },
        { name: "averaged", type: "video", codec: "avc", height: 360, quality: qvbr(8, { maxBitrate: 6_000_000, maxAverageBitrate: CAP }) },
        { name: "under", type: "video", codec: "avc", height: 360, quality: qvbr(8, { maxBitrate: 6_000_000, maxAverageBitrate: 50_000_000 }) }
      ])
      const [crf, averaged] = [averageOf(join(dir, "crf.mp4"), 6), averageOf(join(dir, "averaged.mp4"), 6)]
      assert.isAbove(crf, 1.5 * CAP, "the CRF encode alone is over the cap")
      assert.isAtMost(averaged, 1.05 * CAP)
      assert.strictEqual(rate(join(dir, "averaged.mp4")), "2pass")
      assert.include(settingsOf(join(dir, "averaged.mp4")), "rc_lookahead=60")
      assert.include(settingsOf(join(dir, "averaged.mp4")), "vbv_maxrate=6000")
      assert.strictEqual(rate(join(dir, "under.mp4")), "crf")
    }))

  it("follows complexity: on easy then hard content the hard half gets more bits, each half near the level's VMAF", () =>
    withDir(async (dir) => {
      const from = await source(dir, { ...LOSSLESS, width: 1920, height: 1080, frames: 100, frameRate: 25, paint: shots([[noisy(card(1), 1, 1), 50], [noisy(moving(1), 16, 3), 50]]) })
      await encodedTo(dir, from, [{ name: "out", type: "video", codec: "avc", height: 1080, quality: qvbr(7, { maxBitrate: 50_000_000, maxAverageBitrate: null }) }])
      const out = join(dir, "out.mp4")
      const packets = await packetsOf(out)
      const scores = await vmafOf(from, out)
      const easy = { bits: bitsBetween(packets, 0, 2), vmaf: meanOf(scores.slice(0, 50)) }
      const hard = { bits: bitsBetween(packets, 2, 4), vmaf: meanOf(scores.slice(50, 100)) }
      assert.isAbove(hard.bits, 2 * easy.bits)
      for (const half of [easy, hard]) assert.closeTo(half.vmaf, QVBR_VMAF[6], 6)
    }))
})

describe("scene cuts", { timeout: 180_000 }, () => {
  const CUTS = [1.3, 3.7, 5.1]

  it("puts an I-frame at a cut while every rung keeps its IDRs on the key-frame grid, and none without sceneCut", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-scenecut-"))
    try {
      const source = await writeVideo(join(dir, "shots.mp4"), { ...LOSSLESS,
        width: 320,
        height: 180,
        frames: 148,
        frameRate: 25,
        paint: shots([[solid([255, 0, 0]), 33], [moving(7), 60], [bars(), 35], [solid([0, 0, 255]), 20]])
      })
      const rung = { type: "video", quality: new Quality({ bitrate: 400_000 }) } as const
      await encode({
        source: new FilePathSource(source),
        renditions: [
          { ...rung, name: "avc180", codec: "avc", height: 180, encoder: { sceneCut: 40 } },
          { ...rung, name: "avc144", codec: "avc", height: 144, encoder: { sceneCut: 40 } },
          { ...rung, name: "hevc180", codec: "hevc", height: 180, encoder: { sceneCut: 40 } },
          { ...rung, name: "off", codec: "avc", height: 180 }
        ],
        keyFrameInterval: 2,
        targetOf: ({ name }) => new FilePathTarget(join(dir, `${name}.mp4`)),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        signal: AbortSignal.timeout(120_000)
      })
      for (const name of ["avc180", "avc144", "hevc180", "off"]) {
        const frames = await pictureTypesOf(join(dir, `${name}.mp4`))
        assert.deepStrictEqual(frames.filter(({ key }) => key).map(({ time }) => Math.round(time * 25) / 25), [0, 2, 4], name)
        const intra = frames.filter(({ intra, key }) => !key && intra).map(({ time }) => time)
        if (name === "off") {
          assert.deepStrictEqual(intra, [])
          continue
        }
        assert.isNotEmpty(intra, `${name} codes a cut as intra`)
        for (const time of intra) assert.isTrue(CUTS.some((cut) => Math.abs(cut - time) <= 0.041), `${name}: intra at ${time} is at a cut`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("film grain", { timeout: 180_000 }, () => {
  it("lets an AV1 rung denoise and signal grain for the player to synthesise, spending less than the same rung without", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-grain-"))
    try {
      const source = await writeVideo(join(dir, "grainy.mp4"), { ...LOSSLESS, width: 640, height: 360, frames: 75, frameRate: 25, paint: noisy(moving(1), 14, 4) })
      const rung = { type: "video", codec: "av1", height: 360, quality: new Quality({ quantizer: 35 * 4, maxBitrate: 50_000_000, bufferSize: 50_000_000 }) } as const
      await encodedTo(dir, source, [
        { ...rung, name: "plain" },
        { ...rung, name: "grain", encoder: { options: { "svtav1-params": "film-grain=8:film-grain-denoise=1" } } }
      ])
      assert.isFalse(await filmGrainSignalled(join(dir, "plain.mp4")))
      assert.isTrue(await filmGrainSignalled(join(dir, "grain.mp4")))
      assert.isBelow(readFileSync(join(dir, "grain.mp4")).byteLength, readFileSync(join(dir, "plain.mp4")).byteLength)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
