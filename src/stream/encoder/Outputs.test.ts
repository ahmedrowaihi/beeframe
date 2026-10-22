import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, BufferSource, BufferTarget, FilePathSource, FilePathTarget, Input, NullTarget, Output, Quality, WavOutputFormat } from "mediabunny"
import { AV_PIX_FMT_YUV420P, AV_PIX_FMT_YUV420P10LE, AV_PIX_FMT_YUV422P, AV_PIX_FMT_YUV422P10LE, AV_PIX_FMT_YUV444P12LE, AV_PROFILE_H264_HIGH_10, AV_PROFILE_H264_HIGH_422, AV_PROFILE_H264_INTRA, AV_PROFILE_MPEG2_422, AV_PROFILE_MPEG2_MAIN, Demuxer } from "node-av"
import { BS775_DOWNMIX, encode, M2TS_DEFAULTS, type M2tsSettings, MXF_START_TIMECODE, type MuxedRendition, type MxfRendition, type Rendition } from "./Encode.ts"
import { MPEG2_422, REPRODUCIBLE, avcIntra, dnxhd, prores } from "./Coding.ts"
import { NULL_PID, PAT_PID, pcrOf, pidOf, type Program, readTables, type Tables, tablesOf, TS_PACKET_BYTES } from "beeframe/ts"
import { encodedTo, LOSSLESS, moving, pictureTypesOf, withDir, writeVideo, ffprobeJson } from "./fixtures/Media.ts"

/** The header prefix every VC-3 frame opens with, its CID four octets at 0x28 (SMPTE ST 2019-1). */
const VC3_PREFIX = Buffer.of(0x00, 0x00, 0x02, 0x80, 0x01)

const TONE = { frequency: 440, sampleRate: 48_000, channels: 2, seconds: 2, quality: new Quality({ bitrate: 192_000 }) }

const sourceOf = (dir: string, width = 320, height = 180, frameRate = 25, frames = 50) =>
  writeVideo(join(dir, `source-${width}.mp4`), { ...LOSSLESS, width, height, frames, frameRate, paint: moving(3), quality: new Quality({ bitrate: 2_000_000 }), tone: TONE })

/** A file's first stream as node-av's demuxer reads it. */
const streamOf = async (file: string) => {
  await using demuxer = await Demuxer.open(file)
  const { codecpar } = demuxer.streams[0]!
  return { profile: Number(codecpar.profile), format: codecpar.format, width: codecpar.width }
}

const tracksOf = async (bytes: Uint8Array) => {
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  return {
    format: (await input.getFormat()).name,
    tracks: await Promise.all((await input.getTracks()).map(async (track) => ({ codec: await track.getCodec(), duration: (await track.computeDuration()) - (await track.getFirstTimestamp()) })))
  }
}

describe("mezzanine and broadcast codecs", { timeout: 180_000 }, () => {
  it("writes each ProRes profile in MOV under its own four-character code, 422 at 10-bit 4:2:2 and 4444 at 12-bit 4:4:4", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const profiles = ["proxy", "lt", "standard", "hq", "4444", "4444xq"] as const
      const renditions = profiles.map((profile) => ({ name: profile, type: "video", codec: "prores", height: 180, quality: prores(profile), container: "mov" }) as const)
      await encodedTo({ source: new FilePathSource(source), renditions: renditions, targetOf: ({ name }) => new FilePathTarget(join(dir, `${name}.mov`)) })
      const codecStrings = await Promise.all(profiles.map(async (profile) => {
        using input = new Input({ source: new FilePathSource(join(dir, `${profile}.mov`)), formats: ALL_FORMATS })
        return await (await input.getPrimaryVideoTrack())!.getCodecParameterString()
      }))
      assert.deepStrictEqual(codecStrings, ["apco", "apcs", "apcn", "apch", "ap4h", "ap4x"])
      const formats = await Promise.all(profiles.map(async (profile) => (await streamOf(join(dir, `${profile}.mov`))).format))
      assert.deepStrictEqual(formats, [...Array.from({ length: 4 }, () => AV_PIX_FMT_YUV422P10LE), AV_PIX_FMT_YUV444P12LE, AV_PIX_FMT_YUV444P12LE])
    }))

  it("writes AVC-Intra 50 at 960x720 as 4:2:0 High 10 Intra and AVC-Intra 100 at 1920x1080 as 4:2:2 High 4:2:2 Intra, every picture intra", () =>
    withDir(async (dir) => {
      const [hd720, hd1080] = [await sourceOf(dir, 1280, 720, 50, 10), await sourceOf(dir, 1920, 1080, 25, 5)]
      await encodedTo({ source: new FilePathSource(hd720), renditions: [{ type: "video", codec: "avc", height: 720, size: { width: 960, fit: "fill" }, quality: avcIntra(50) }], targetOf: () => new FilePathTarget(join(dir, "50.mp4")) })
      await encodedTo({ source: new FilePathSource(hd1080), renditions: [{ type: "video", codec: "avc", height: 1080, quality: avcIntra(100) }], targetOf: () => new FilePathTarget(join(dir, "100.mp4")) })
      const [fifty, hundred] = await Promise.all(["50", "100"].map((name) => streamOf(join(dir, `${name}.mp4`))))
      assert.deepStrictEqual(fifty, { format: AV_PIX_FMT_YUV420P10LE, width: 960, profile: Number(AV_PROFILE_H264_HIGH_10) | Number(AV_PROFILE_H264_INTRA) }, "High 10 Intra")
      assert.deepStrictEqual(hundred, { format: AV_PIX_FMT_YUV422P10LE, width: 1920, profile: Number(AV_PROFILE_H264_HIGH_422) | Number(AV_PROFILE_H264_INTRA) }, "High 4:2:2 Intra")
      for (const name of ["50", "100"]) assert.isTrue((await pictureTypesOf(join(dir, `${name}.mp4`))).every(({ intra, key }) => intra && key), `AVC-Intra ${name} codes every picture on its own`)
    }))

  it("writes MPEG-2 Main Profile 4:2:0, or 4:2:2 Profile when the rung's encoder names it", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      for (const [name, encoder] of [["main", {}], ["422", { profile: MPEG2_422 }]] as const)
        await encodedTo({ source: new FilePathSource(source), renditions: [{ type: "video", codec: "mpeg2", height: 180, quality: new Quality({ bitrate: 4_000_000 }), container: "mov", encoder }], targetOf: () => new FilePathTarget(join(dir, `${name}.mov`)) })
      const streams = await Promise.all(["main", "422"].map((name) => streamOf(join(dir, `${name}.mov`))))
      assert.deepStrictEqual(streams.map(({ format, profile }) => [format, profile]), [[AV_PIX_FMT_YUV420P, Number(AV_PROFILE_MPEG2_MAIN)], [AV_PIX_FMT_YUV422P, Number(AV_PROFILE_MPEG2_422)]])
    }))

  it("writes each VC-3 class at 1920x1080 in MOV and MXF OP1a, progressive and interlaced, every frame its class's size under its CID, and DNxHR at any size", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir, 1920, 1080, 25, 5)
      const cids = { "145": [1237, 1242], "220": [1238, 1243], "220x": [1235, 1241] } as const
      const classes = (["145", "220", "220x"] as const).flatMap((profile) => (["p", "i"] as const).map((scan) => ({ profile, scan, name: `${profile}${scan}.mov` })))
      const HD = { type: "video", codec: "dnxhd", height: 1080, size: { width: 1920, fit: "contain" } } as const
      const renditions: ReadonlyArray<(Rendition | MxfRendition) & { readonly name: string }> = [
        ...classes.map(({ name, profile, scan }) => ({ ...HD, quality: dnxhd(profile), container: "mov", encoder: scan === "i" ? { interlaced: "tff" as const } : {}, name }) as const),
        { type: "video", codec: "dnxhd", height: 180, quality: dnxhd("hq"), container: "mov", name: "hq.mov" },
        { type: "muxed", container: "mxf", video: { ...HD, quality: dnxhd("220") }, audio: [PCM], startTimecode: MXF_START_TIMECODE, name: "vc3.mxf" }
      ]
      await encodedTo({ source: new FilePathSource(source), renditions: renditions, targetOf: ({ name }) => new FilePathTarget(join(dir, name)) })
      const cidsOf = (file: string) => {
        const essence = execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-i", file, "-map", "0:v", "-c", "copy", "-f", "rawvideo", "-"], { maxBuffer: 64 << 20 })
        const read = new Set<number>()
        for (let at = essence.indexOf(VC3_PREFIX); at !== -1; at = essence.indexOf(VC3_PREFIX, at + 1)) read.add(essence.readUInt32BE(at + 0x28))
        return [...read]
      }
      const sizesOf = (file: string) => execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "packet=size", "-of", "csv=p=0", file]).toString().trim().split("\n")
      for (const { name, profile, scan } of classes) {
        const file = join(dir, name)
        assert.strictEqual(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name,codec_tag_string,profile,pix_fmt", "-of", "csv=p=0", file]).toString().trim(), `dnxhd,DNXHD,AVdn,${profile === "220x" ? "yuv422p10le" : "yuv422p"}`, name)
        assert.deepStrictEqual(cidsOf(file), [cids[profile][scan === "p" ? 0 : 1]], `${name}: the CID at 0x28 of every frame header, SMPTE ST 2019-1`)
        const sizes = sizesOf(file)
        assert.deepStrictEqual([sizes.length, [...new Set(sizes)]], [5, [profile === "145" ? "606208" : "917504"]], `${name}: every frame its class's size`)
      }
      assert.strictEqual(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name,profile,width", "-of", "csv=p=0", join(dir, "hq.mov")]).toString().trim(), "dnxhd,DNXHR HQ,320")
      const mxf = join(dir, "vc3.mxf")
      assert.match(probed(mxf).format.tags.operational_pattern_ul!, /0d010201\.01010900$/, "OP1a")
      assert.deepStrictEqual([cidsOf(mxf), [...new Set(sizesOf(mxf))]], [[1238], ["917504"]])
      assert.strictEqual(decodeErrorsOf(mxf), "")
      const refusal = (rendition: Rendition) => encodedTo({ source: new FilePathSource(source), renditions: [rendition], targetOf: () => new BufferTarget() }).then(() => "", (error: Error) => error.message)
      assert.match(await refusal({ type: "video", codec: "dnxhd", height: 720, quality: dnxhd("145"), container: "mov" }), /VC-3 class 145 codes 1920x1080, not 1280x720/)
      assert.match(await refusal({ type: "video", codec: "avc", height: 1080, quality: dnxhd("hq") }), /a avc rung.s quality is .*, not dnxhd\(profile\)/)
      assert.match(await refusal({ type: "video", codec: "dnxhd", height: 1080, quality: new Quality({ bitrate: 1_000_000 }), container: "mov" }), /a dnxhd rung.s quality is dnxhd\(profile\), not a Quality/)
    }))

  it("refuses an AVC-Intra rung at a size its class does not code, and a quality its codec cannot take, before writing anything", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const refusal = (rendition: Rendition) => encodedTo({ source: new FilePathSource(source), renditions: [rendition], targetOf: () => new BufferTarget() }).then(() => "", (error: Error) => error.message)
      assert.match(await refusal({ type: "video", codec: "avc", height: 180, quality: avcIntra(50) }), /AVC-Intra 50 codes 960x720 or 1440x1080, not 320x180/)
      assert.match(await refusal({ type: "video", codec: "hevc", height: 180, quality: avcIntra(100) }), /a hevc rung.s quality is a Quality or qvbr\(level\), not avcIntra\(class\)/)
      assert.match(await refusal({ type: "video", codec: "prores", height: 180, quality: new Quality({ bitrate: 1_000_000 }) }), /a prores rung.s quality is prores\(profile\), not a Quality/)
      assert.match(await refusal({ type: "video", codec: "vp9", height: 180, quality: { type: "qvbr", level: 5, maxBitrate: 1_000_000, maxAverageBitrate: null } }), /QVBR has no CRF calibrated for vp9/)
      assert.match(await refusal({ type: "video", codec: "mpeg2", height: 180, quality: { type: "qvbr", level: 5, maxBitrate: 1_000_000, maxAverageBitrate: null } }), /QVBR has no CRF calibrated for mpeg2/)
    }))
})

describe("containers", { timeout: 180_000 }, () => {
  const MUXED = [
    { name: "prores", type: "muxed", container: "mov", video: { type: "video", codec: "prores", height: 180, quality: prores("hq") }, audio: [{ type: "audio", codec: "pcm-s24", quality: new Quality({ bitrate: 1 }) }] },
    { name: "vp9", type: "muxed", container: "webm", video: { type: "video", codec: "vp9", height: 180, quality: new Quality({ bitrate: 500_000 }) }, audio: [{ type: "audio", codec: "opus", quality: new Quality({ bitrate: 96_000 }) }] },
    { name: "av1", type: "muxed", container: "mkv", video: { type: "video", codec: "av1", height: 180, quality: new Quality({ bitrate: 500_000 }) }, audio: [{ type: "audio", codec: "flac", quality: new Quality({ bitrate: 1 }) }] },
    { name: "mpeg2", type: "muxed", container: "mpegts", video: { type: "video", codec: "mpeg2", height: 180, quality: new Quality({ bitrate: 2_000_000 }) }, audio: [{ type: "audio", codec: "mp2", quality: new Quality({ bitrate: 192_000 }) }] },
    { name: "mpeg2-mov", type: "muxed", container: "mov", video: { type: "video", codec: "mpeg2", height: 180, quality: new Quality({ bitrate: 2_000_000 }) }, audio: [{ type: "audio", codec: "pcm-s24", quality: new Quality({ bitrate: 1 }) }] },
    { name: "ts", type: "muxed", container: "mpegts", video: { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 500_000 }) }, audio: [{ type: "audio", codec: "ac3", quality: new Quality({ bitrate: 192_000 }) }, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }] }
  ] as const satisfies ReadonlyArray<MuxedRendition & { readonly name: string }>

  const muxedFrom = async (source: string) => {
    const targets = new Map(MUXED.map((rendition) => [rendition.name, new BufferTarget()]))
    await encodedTo({ source: new FilePathSource(source), renditions: MUXED, targetOf: ({ name }) => targets.get(name)! })
    return new Map([...targets].map(([name, target]) => [name, new Uint8Array(target.buffer!)]))
  }

  it("muxes a mezzanine's video and audio into one file of MOV, WebM, Matroska or MPEG-TS, the audio as long as the video", () =>
    withDir(async (dir) => {
      const files = await muxedFrom(await sourceOf(dir))
      const read = Object.fromEntries(await Promise.all([...files].map(async ([name, bytes]) => [name, await tracksOf(bytes)] as const)))
      assert.deepStrictEqual(Object.fromEntries(Object.entries(read).map(([name, { format, tracks }]) => [name, [format, ...tracks.map(({ codec }) => String(codec)).sort((a, b) => a.localeCompare(b))]])), {
        prores: ["QuickTime File Format", "pcm-s24", "prores"],
        vp9: ["WebM", "opus", "vp9"],
        av1: ["Matroska", "av1", "flac"],
        mpeg2: ["MPEG Transport Stream", "mp2", "mpeg2"],
        "mpeg2-mov": ["QuickTime File Format", "mpeg2", "pcm-s24"],
        ts: ["MPEG Transport Stream", "aac", "ac3", "avc"]
      })
      for (const [name, { tracks }] of Object.entries(read)) {
        for (const { duration } of tracks) assert.closeTo(duration, 2, 0.05, `${name}'s tracks each run the source's 2 s`)
      }
    }))

  it("writes the same bytes on every run in every container", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const [first, second] = [await muxedFrom(source), await muxedFrom(source)]
      for (const { name } of MUXED) assert.isTrue(Buffer.from(first.get(name)!).equals(Buffer.from(second.get(name)!)), `${name} repeats byte for byte`)
    }))

  /** `arrayBuffers` is process-wide, so this runs alone: 345 MB of PCM is what holding the audio for its video costs. */
  it("never holds a long muxed file's audio until its video catches up", { concurrent: false }, () =>
    withDir(async (dir) => {
      const seconds = 300
      const source = join(dir, "long.mp4")
      await writeVideo(source, { ...LOSSLESS, width: 64, height: 36, frames: seconds * 2, frameRate: 2, paint: moving(1), quality: new Quality("low"), tone: { ...TONE, seconds, quality: new Quality({ bitrate: 64_000 }) } })
      const muxed: MuxedRendition = { type: "muxed", container: "mkv", video: { type: "video", codec: "avc", height: 36, quality: new Quality({ bitrate: 50_000 }) }, audio: [{ ...PCM, numberOfChannels: 8 }] }
      globalThis.gc?.()
      const base = process.memoryUsage().arrayBuffers
      let peak = 0
      const sampling = setInterval(() => (peak = Math.max(peak, process.memoryUsage().arrayBuffers - base)), 20)
      try {
        await encodedTo({ source: new FilePathSource(source), renditions: [muxed], targetOf: () => new NullTarget() })
      } finally {
        clearInterval(sampling)
      }
      assert.isBelow(peak, 128 * 1024 * 1024, `${Math.round(peak / 1024 / 1024)} MB held at once`)
    }))

  it("refuses a codec its container cannot carry before writing anything", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const refusal = (rendition: Rendition | MuxedRendition) => encodedTo({ source: new FilePathSource(source), renditions: [rendition], targetOf: () => new BufferTarget() }).then(() => "", (error: Error) => error.message)
      assert.match(await refusal({ type: "video", codec: "prores", height: 180, quality: prores("hq"), container: "webm" }), /webm cannot carry prores/)
      assert.match(await refusal({ type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), container: "mp3" }), /mp3 cannot carry aac/)
      assert.match(await refusal({ type: "muxed", container: "mpegts", video: { type: "video", codec: "vp9", height: 180, quality: new Quality({ bitrate: 500_000 }) }, audio: [] }), /mpegts cannot carry vp9/)
      assert.match(await refusal({ type: "video", codec: "mpeg2", height: 180, quality: new Quality({ bitrate: 2_000_000 }), container: "webm" }), /webm cannot carry mpeg2/)
    }))
})

describe("broadcast transport streams", { timeout: 180_000 }, () => {
  const M2TS = { ...M2TS_DEFAULTS, muxRate: 3_000_000, patInterval: 0.1, pmtInterval: 0.2, pcrInterval: 0.03, transportStreamId: 0x1234, programNumber: 7, service: { name: "Bee One", provider: "Beeframe" } } as const satisfies M2tsSettings

  const written = (check: (read: { readonly file: string; readonly program: Program; readonly tables: Tables; readonly starts: (pid: number) => ReadonlyArray<number>; readonly pcrs: ReadonlyArray<{ readonly at: number; readonly seconds: number }> }) => void) =>
    withDir(async (dir) => {
      const file = join(dir, "out.ts")
      await encodedTo({ source: new FilePathSource(await sourceOf(dir)), renditions: [{
        type: "muxed",
        container: "mpegts",
        m2ts: M2TS,
        video: { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 500_000 }) },
        audio: [{ type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), language: "eng" }, { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }), language: "eng", describesVideo: true }]
      }], targetOf: () => new FilePathTarget(file) })
      const bytes = new Uint8Array(readFileSync(file))
      const tables = tablesOf()
      readTables(tables, bytes)
      const [program] = tables.programs.values()
      const starts = (pid: number) => Array.from({ length: bytes.length / TS_PACKET_BYTES }, (_, n) => n * TS_PACKET_BYTES).filter((at) => pidOf(bytes, at) === pid)
      const pcrs = starts(program!.pcrPid).flatMap((at) => {
        const pcr = pcrOf(bytes, at)
        return pcr === undefined ? [] : [{ at, seconds: pcr / 27_000_000 }]
      })
      check({ file, program: program!, tables, starts, pcrs })
    })

  const widestGap = (ats: ReadonlyArray<number>) => Math.max(...ats.slice(1).map((at, n) => ((at - ats[n]!) * 8) / M2TS.muxRate))

  it("writes an mpegts rendition at its constant mux rate, null packets filling it, its PAT and PMT repeated on their own intervals, the PAT's transport_stream_id and program, the SDT's service, and audio description as audio_type 3", () =>
    written(({ file, program, tables, starts, pcrs }) => {
      assert.strictEqual(tables.transportStreamId, 0x1234)
      assert.strictEqual(program.programNumber, 7)
      assert.deepStrictEqual(tables.services.get(7), { serviceName: "Bee One", providerName: "Beeframe" })
      const [first, last] = [pcrs[0]!, pcrs.at(-1)!]
      assert.closeTo(((last.at - first.at) * 8) / (last.seconds - first.seconds), M2TS.muxRate, 1_000, "the PCRs advance with the bytes at the mux rate")
      assert.isAbove(starts(NULL_PID).length, 0, "null packets fill the rate")
      assert.isAtMost(widestGap(starts(PAT_PID)), M2TS.patInterval + 0.02, "a PAT every patInterval")
      assert.isAtMost(widestGap(starts(program.pmtPid)), M2TS.pmtInterval + 0.02, "a PMT every pmtInterval")
      assert.isBelow(starts(program.pmtPid).length, starts(PAT_PID).length, "the PMT on its own, longer, interval")
      const audio = probedDispositions(file).filter(({ codec_type }) => codec_type === "audio")
      assert.deepStrictEqual(audio.map(({ disposition }) => disposition.visual_impaired), [0, 1], "the described audio's ISO 639 descriptor states audio_type 3")
    }))

  it("writes a PCR every pcrInterval at a constant mux rate, between the video's frames as well as in them", () =>
    written(({ pcrs }) => assert.isAtMost(widestGap(pcrs.map(({ at }) => at)), M2TS.pcrInterval + 0.005)))

  it("refuses m2ts settings on a file that is not mpegts before writing anything", () =>
    withDir(async (dir) => {
      const refused = await encodedTo({ source: new FilePathSource(await sourceOf(dir)), renditions: [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 500_000 }), m2ts: M2TS }], targetOf: () => new BufferTarget() }).then(() => "", (error: Error) => error.message)
      assert.match(refused, /m2ts settings are an mpegts file's: not a mp4 file's/)
    }))
})

/** SAFETY: ffprobe's `-of json` writes each stream's `codec_type` and `disposition` flags under these names. */
const probedDispositions = (file: string) =>
  (ffprobeJson(file, ["-show_streams"]) as { readonly streams: ReadonlyArray<{ readonly codec_type: string; readonly disposition: { readonly visual_impaired: number } }> }).streams

const PCM = { type: "audio", codec: "pcm-s24", quality: new Quality({ bitrate: 1 }) } as const

const AS11: MxfRendition = {
  type: "muxed",
  container: "mxf",
  video: { type: "video", codec: "avc", height: 1080, quality: avcIntra(100) },
  audio: [PCM, { ...PCM, remix: [[Math.SQRT1_2, Math.SQRT1_2], [0.5, 0.5]] }],
  startTimecode: MXF_START_TIMECODE
}

/** SAFETY: ffprobe's `-of json` writes `format` and `streams` under these names, and every value is read as the assertions compare it. */
const probed = (file: string) =>
  (ffprobeJson(file, ["-show_format", "-show_streams"]) as {
    readonly format: { readonly format_name: string; readonly tags: Record<string, string> }
    readonly streams: ReadonlyArray<{ readonly codec_type: string; readonly codec_name: string; readonly codec_tag_string: string; readonly channels?: number; readonly profile?: string }>
  })

const decodeErrorsOf = (file: string) => spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", file, "-map", "0", "-f", "null", "-"]).stderr.toString()

describe("mxf", { timeout: 300_000 }, () => {
  const mxfFrom = async (source: string, file: string) => {
    await encodedTo({ source: new FilePathSource(source), renditions: [AS11], targetOf: () => new FilePathTarget(file) })
    return readFileSync(file)
  }

  it("muxes AVC-Intra 100 1080p25 and each PCM channel as a mono track into MXF OP1a at its start timecode, every stream decoding cleanly", () =>
    withDir(async (dir) => {
      const file = join(dir, "as11.mxf")
      await mxfFrom(await sourceOf(dir, 1920, 1080, 25, 10), file)
      const { format, streams } = probed(file)
      assert.strictEqual(format.format_name, "mxf")
      assert.match(format.tags.operational_pattern_ul!, /0d010201\.01010900$/, "OP1a")
      assert.strictEqual(format.tags.timecode, "10:00:00:00")
      assert.deepStrictEqual(streams.filter(({ codec_type }) => codec_type === "video").map(({ codec_name, profile }) => [codec_name, profile]), [["h264", "High 4:2:2 Intra"]])
      assert.deepStrictEqual(streams.filter(({ codec_type }) => codec_type === "audio").map(({ channels, codec_name }) => [codec_name, channels]), Array.from({ length: 4 }, () => ["pcm_s24le", 1]))
      assert.strictEqual(decodeErrorsOf(file), "")
    }))

  /** ProRes rather than AVC-Intra 100: x264's 10-bit arm64 code reads freed memory, so its bytes need not repeat (AGENTS.md). */
  it("writes the same MXF bytes on every run, ProRes and each PCM channel through MxfTarget", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir, 1920, 1080, 25, 5)
      const rendition: MxfRendition = { ...AS11, video: { type: "video", codec: "prores", height: 1080, quality: prores("hq") } }
      const written = async (file: string) => {
        await encodedTo({ source: new FilePathSource(source), renditions: [rendition], targetOf: () => new FilePathTarget(file) })
        return readFileSync(file)
      }
      const [first, second] = [await written(join(dir, "first.mxf")), await written(join(dir, "second.mxf"))]
      assert.deepStrictEqual([second.length, first.findIndex((byte, at) => byte !== second[at])], [first.length, -1], "the MXF repeats byte for byte: [length, first differing offset]")
    }))

  it("muxes XDCAM HD422, MPEG-2 4:2:2 Profile long GOP at 50 Mb/s, into MXF OP1a, every frame decoding and a seek landing", () =>
    withDir(async (dir) => {
      const file = join(dir, "xdcam.mxf")
      const xdcam: MxfRendition = { ...AS11, video: { type: "video", codec: "mpeg2", height: 1080, quality: new Quality({ bitrate: 50_000_000 }), encoder: { profile: MPEG2_422, maxBFrames: 2 } } }
      await encode({ source: new FilePathSource(await sourceOf(dir, 1920, 1080, 25, 50)), renditions: [xdcam], keyFrameInterval: 0.48, targetOf: () => new FilePathTarget(file), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(120_000) })
      const { format, streams } = probed(file)
      assert.match(format.tags.operational_pattern_ul!, /0d010201\.01010900$/, "OP1a")
      assert.deepStrictEqual(streams.filter(({ codec_type }) => codec_type === "video").map(({ codec_name, profile }) => [codec_name, profile]), [["mpeg2video", "4:2:2"]])
      assert.strictEqual(decodeErrorsOf(file), "")
      const frames = execFileSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,has_b_frames", "-of", "csv=p=0", file]).toString().trim()
      assert.deepStrictEqual(frames.split(",").slice(0, 2), ["1", "50"], `long GOP with B-frames, every frame: ${frames}`)
      assert.strictEqual(spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-ss", "1.2", "-i", file, "-frames:v", "1", "-f", "null", "-"]).stderr.toString(), "")
    }))

  it("refuses long-GOP video and AAC audio in MXF before writing anything", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const refusal = (rendition: MxfRendition) => encodedTo({ source: new FilePathSource(source), renditions: [rendition], targetOf: () => new BufferTarget() }).then(() => "", (error: Error) => error.message)
      assert.match(await refusal({ ...AS11, video: { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 2_000_000 }) } }), /mxf carries all-intra video, AVC-Intra \(avcIntra\(class\)\), ProRes or VC-3 \(dnxhd\(profile\)\), or XDCAM HD422 \(MPEG-2 4:2:2 Profile, MPEG2_422\): not a long-GOP avc rung/)
      assert.match(await refusal({ ...AS11, audio: [{ type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }] }), /mxf cannot carry aac/)
    }))
})

/** Every sample of a file's primary audio presented from 0, channel by channel, at its own rate: the priming an edit list skips is dropped. */
const pcmOf = async (bytes: Uint8Array) => {
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const track = (await input.getPrimaryAudioTrack())!
  const sampleRate = await track.getSampleRate()
  const channels: Array<Array<number>> = Array.from({ length: await track.getNumberOfChannels() }, () => [])
  for await (const sample of new AudioSampleSink(track).samples()) {
    using held = sample
    const skipped = Math.max(0, Math.round(-held.timestamp * sampleRate))
    for (const [at, channel] of channels.entries()) {
      const plane = new Float32Array(held.numberOfFrames)
      held.copyTo(plane, { planeIndex: at, format: "f32-planar" })
      channel.push(...plane.subarray(skipped))
    }
  }
  return { channels, sampleRate }
}

/** One second of 5.1 PCM, channel `c` held at `(c + 1) / 10`. */
const levelledSurround = async () => {
  const target = new BufferTarget()
  const output = new Output({ format: new WavOutputFormat(), target })
  const audio = new AudioSampleSource({ codec: "pcm-s16" })
  output.addAudioTrack(audio)
  await output.start()
  const frames = 48_000
  const data = new Float32Array(frames * 6)
  for (let channel = 0; channel < 6; channel++) data.fill((channel + 1) / 10, channel * frames, (channel + 1) * frames)
  using sample = new AudioSample({ data, format: "f32-planar", numberOfChannels: 6, sampleRate: 48_000, timestamp: 0 })
  await audio.add(sample)
  await output.finalize()
  return new Uint8Array(target.buffer!)
}

const mean = (values: ReadonlyArray<number>) => values.reduce((sum, value) => sum + value, 0) / values.length

describe("audio", { timeout: 180_000 }, () => {
  it("writes MP3, FLAC, PCM and ADTS in files of their own kind, FLAC and PCM sample for sample", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const renditions = [
        { name: "mp3", type: "audio", codec: "mp3", quality: new Quality({ bitrate: 128_000 }), container: "mp3" },
        { name: "flac", type: "audio", codec: "flac", quality: new Quality({ bitrate: 1 }), container: "flac" },
        { name: "wav", type: "audio", codec: "pcm-s24", quality: new Quality({ bitrate: 1 }), container: "wav" },
        { name: "adts", type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), container: "adts" }
      ] as const
      await encodedTo({ source: new FilePathSource(source), renditions: renditions, targetOf: ({ name }) => new FilePathTarget(join(dir, name)) })
      const read = await Promise.all(renditions.map(async ({ name }) => (await tracksOf(readFileSync(join(dir, name)))).format))
      assert.deepStrictEqual(read, ["MP3", "FLAC", "WAVE", "ADTS"])
      const [decoded, flac, wav] = await Promise.all([readFileSync(source), readFileSync(join(dir, "flac")), readFileSync(join(dir, "wav"))].map(pcmOf))
      const firstSecond = (channel: ReadonlyArray<number>) => channel.slice(0, 48_000)
      for (const [name, lossless, step] of [["flac", flac!, 1 / 32_768], ["pcm-s24", wav!, 1 / 8_388_608]] as const) {
        const error = Math.max(...firstSecond(lossless.channels[0]!).map((value, at) => Math.abs(value - decoded!.channels[0]![at]!)))
        assert.isAtMost(error, step, `${name} holds the decoded source to its own quantisation step`)
      }
    }))

  it("writes MP2 into MOV, Matroska and MPEG-TS, each read back as MP2 and decoded cleanly", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const renditions = (["mov", "mkv", "mpegts"] as const).map((container) => ({ name: container, type: "audio", codec: "mp2", quality: new Quality({ bitrate: 256_000 }), container }) as const)
      await encodedTo({ source: new FilePathSource(source), renditions: renditions, targetOf: ({ name }) => new FilePathTarget(join(dir, name)) })
      assert.deepStrictEqual(renditions.map(({ name }) => probed(join(dir, name)).streams.map(({ codec_name }) => codec_name)), [["mp2"], ["mp2"], ["mp2"]])
      assert.deepStrictEqual(renditions.map(({ name }) => decodeErrorsOf(join(dir, name))), ["", "", ""])
    }))

  it("mixes channels by a remix matrix's gains, and by BS.775's downmix", async () => {
      const surround = await levelledSurround()
      const remixed = async (remix: ReadonlyArray<ReadonlyArray<number>>) => {
        const target = new BufferTarget()
        await encode({ source: new BufferSource(surround), renditions: [{ type: "audio", codec: "pcm-s24", quality: new Quality({ bitrate: 1 }), container: "wav", remix }], keyFrameInterval: 1, targetOf: () => target, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal: AbortSignal.timeout(60_000) })
        return (await pcmOf(new Uint8Array(target.buffer!))).channels.map(mean)
      }
      const [picked, downmixed] = [await remixed([[0, 0, 1, 0, 0, 0], [0.5, 0.5, 0, 0, 0, 0]]), await remixed(BS775_DOWNMIX)]
      assert.deepStrictEqual(picked.map((level) => level.toFixed(3)), ["0.300", "0.150"], "the centre alone on the left, half of each front on the right")
      assert.deepStrictEqual(downmixed.map((level) => level.toFixed(3)), [(0.1 + Math.SQRT1_2 * (0.3 + 0.5)).toFixed(3), (0.2 + Math.SQRT1_2 * (0.3 + 0.6)).toFixed(3)])
    })

  it("resamples to a stated rate, keeping the length", () =>
    withDir(async (dir) => {
      const target = new BufferTarget()
      await encodedTo({ source: new FilePathSource(await sourceOf(dir)), renditions: [{ type: "audio", codec: "pcm-s16", quality: new Quality({ bitrate: 1 }), container: "wav", sampleRate: 44_100 }], targetOf: () => target })
      const { channels, sampleRate } = await pcmOf(new Uint8Array(target.buffer!))
      assert.strictEqual(sampleRate, 44_100)
      assert.closeTo(channels[0]!.length, 2 * 44_100, 1)
    }))
})

/** The hex of a file's first video packet, as `ffprobe -show_data` dumps it. */
const firstVideoPacketOf = (file: string) =>
  execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#1", "-show_packets", "-show_data", file], { maxBuffer: 64 * 1024 * 1024 }).toString()
    .split("\n").filter((line) => /^[0-9a-f]{8}:/.test(line)).map((line) => line.slice(10, 49).replaceAll(" ", "")).join("")

describe("AVC-Intra in MOV", { timeout: 300_000 }, () => {
  it("writes an AVC-Intra rung into MOV under a QuickTime ai1 entry with no avcC, its samples Annex B, decoded cleanly", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir, 1920, 1080, 25, 5)
      const file = join(dir, "intra.mov")
      await encodedTo({ source: new FilePathSource(source), renditions: [{ type: "muxed", container: "mov", video: { type: "video", codec: "avc", height: 1080, quality: avcIntra(100) }, audio: [] }], targetOf: () => new FilePathTarget(file) })
      const [video] = probed(file).streams
      assert.match(video!.codec_tag_string, /^ai1/)
      assert.notInclude(readFileSync(file).toString("latin1"), "avcC")
      assert.match(firstVideoPacketOf(file), /^(00000001|000001)/)
      assert.strictEqual(decodeErrorsOf(file), "")
    }))
})
