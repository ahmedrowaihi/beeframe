import { d10, type D10Rate } from "./Coding.ts"
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, AudioSampleSink, BufferTarget, EncodedPacketSink, FilePathSource, FilePathTarget, formatTimecode, Input, parsePacketAfd, Quality } from "mediabunny"
import { crc32, hexOf } from "beeframe/base/Bytes"
import { testClock } from "beeframe/gen/Testing"
import { EMBEDDED_TIMECODE, M2TS_DEFAULTS, NIT_INTERVAL, type Rendition, TDT_INTERVAL } from "./Encode.ts"
import { type Caption, parseSrt, textOf } from "./Captions.ts"
import { ERASED_PAIRS, extractCea608, popOnPairsOf } from "./Cea608.ts"
import { card, encodedTo, LOSSLESS, moving, solid, withDir, writeVideo, ffprobeJson } from "./fixtures/Media.ts"

const sourceOf = (dir: string, frameRate = 25, frames = 50) =>
  writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames, frameRate, paint: moving(3), quality: new Quality({ bitrate: 2_000_000 }), tone: { frequency: 440, sampleRate: 48_000, channels: 2, seconds: 2, quality: new Quality({ bitrate: 192_000 }) } })

const refusalOf = (source: string, rendition: Rendition) => encodedTo({ source: new FilePathSource(source), renditions: [rendition], targetOf: () => new BufferTarget() }).then(() => "", (error: Error) => error.message)

/** SAFETY: ffprobe's `-show_frames -of json` writes these fields and side data under these names. */
const framesOf = (file: string) =>
  (ffprobeJson(file, ["-select_streams", "v", "-show_frames"]) as {
    readonly frames: ReadonlyArray<{ readonly interlaced_frame: number; readonly top_field_first: number; readonly side_data_list?: ReadonlyArray<{ readonly side_data_type: string; readonly active_format?: number; readonly timecodes?: ReadonlyArray<{ readonly value: string }> }> }>
  }).frames

const sideDataOf = (file: string, type: string) => framesOf(file).map(({ side_data_list }) => side_data_list?.find(({ side_data_type }) => side_data_type === type))

const entryOf = (file: string, stream: "v" | "a", entry: string) => [...new Set(execFileSync("ffprobe", ["-v", "error", "-select_streams", stream, "-show_entries", entry, "-of", "csv=p=0", file]).toString().split("\n").filter((line) => line !== ""))].join("\n")

const traceOf = (file: string) => spawnSync("ffmpeg", ["-v", "trace", "-nostdin", "-i", file, "-c", "copy", "-bsf:v", "trace_headers", "-f", "null", "-"], { maxBuffer: 512 << 20 }).stderr.toString()

/** Each value of a `trace_headers` field, in decode order. */
const tracedOf = (trace: string, field: string) => [...trace.matchAll(new RegExp(`\\s${field.replaceAll(/[[\]]/g, "\\$&")}\\s+\\S+ = (\\d+)`, "g"))].map(([, value]) => Number(value))

const timecodesOf = (file: string) => sideDataOf(file, "SMPTE 12-1 timecode").map((data) => data?.timecodes?.[0]?.value)

/** Each channel of a file's primary audio, decoded whole. */
const channelsOf = async (file: string) => {
  using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  const track = (await input.getPrimaryAudioTrack())!
  const channels: Array<Array<number>> = Array.from({ length: await track.getNumberOfChannels() }, () => [])
  for await (const sample of new AudioSampleSink(track).samples()) {
    using held = sample
    for (const [planeIndex, channel] of channels.entries()) {
      const plane = new Float32Array(held.numberOfFrames)
      held.copyTo(plane, { planeIndex, format: "f32-planar" })
      channel.push(...plane)
    }
  }
  return channels
}

const counted = (separator: ":" | ";") => Array.from({ length: 30 }, (_, n) => `01:00:00${separator}${String(n).padStart(2, "0")}`)

const AVC = { type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 500_000 }) } as const

/** Every section that opens in a packet of `pid`, each whole within it, as the DVB time tables and a small NIT are. */
const sectionsOf = (ts: Uint8Array, pid: number) => {
  const sections: Array<Uint8Array> = []
  for (let at = 0; at + 188 <= ts.length; at += 188) {
    const packet = ts.subarray(at, at + 188)
    if ((((packet[1]! & 0x1f) << 8) | packet[2]!) !== pid || (packet[1]! & 0x40) === 0) continue
    const payload = (packet[3]! & 0x20) === 0 ? 4 : 5 + packet[4]!
    const start = payload + 1 + packet[payload]!
    sections.push(packet.subarray(start, start + 3 + (((packet[start + 1]! & 0x0f) << 8) | packet[start + 2]!)))
  }
  return sections
}

describe("broadcast signalling", { timeout: 300_000 }, () => {
  it("writes a stated drop-frame timecode as an mp4's tmcd track, and an embedded one through every AVC and HEVC frame's SEI in mpegts, read back as its start timecode", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir, 30_000 / 1001, 30)
      const stated = join(dir, "stated.mp4")
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...AVC, timecode: "01:00:00;00" }], targetOf: () => new FilePathTarget(stated) })
      assert.strictEqual(entryOf(stated, "v", "stream_tags=timecode"), "01:00:00;00")
      const files = { avc: join(dir, "avc.ts"), hevc: join(dir, "hevc.ts") }
      await encodedTo({ source: new FilePathSource(stated), renditions: [{ ...AVC, timecode: EMBEDDED_TIMECODE, container: "mpegts", name: "avc" }, { ...AVC, codec: "hevc", timecode: EMBEDDED_TIMECODE, container: "mpegts", name: "hevc" }] as const, targetOf: ({ name }) => new FilePathTarget(files[name]) })
      assert.deepStrictEqual(timecodesOf(files.hevc), counted(";"))
      assert.deepStrictEqual(timecodesOf(files.avc), counted(";"))
      for (const file of Object.values(files)) {
        using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
        const start = await (await input.getPrimaryVideoTrack())!.getStartTimecode()
        assert.strictEqual(start === null ? null : formatTimecode(start), "01:00:00;00", file)
      }
      const embedded = join(dir, "embedded.mp4")
      await encodedTo({ source: new FilePathSource(files.avc), renditions: [{ ...AVC, timecode: EMBEDDED_TIMECODE }], targetOf: () => new FilePathTarget(embedded) })
      assert.strictEqual(entryOf(embedded, "v", "stream_tags=timecode"), "01:00:00;00", "EMBEDDED_TIMECODE read from an AVC transport stream's pic_timing")
      const trace = traceOf(files.avc)
      assert.deepStrictEqual([...new Set(tracedOf(trace, "pic_struct_present_flag"))], [1])
      assert.deepStrictEqual(tracedOf(trace, "n_frames").toSorted((a, b) => a - b), Array.from({ length: 30 }, (_, n) => n), "every AVC frame's pic_timing counts its frame")
      assert.deepStrictEqual([...new Set(tracedOf(trace, "hours_value"))], [1])
      assert.deepStrictEqual([...new Set(tracedOf(trace, "cnt_dropped_flag"))], [1], "drop-frame")
    }))

  it("states an AVC drop-frame timecode as counting_type 4, which FFmpeg reads with its ';'", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir, 30_000 / 1001, 30)
      const file = join(dir, "avc.ts")
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...AVC, timecode: "01:00:00;00", container: "mpegts" }], targetOf: () => new FilePathTarget(file) })
      assert.deepStrictEqual([...new Set(tracedOf(traceOf(file), "counting_type"))], [4], "H.264 Table D-3: NTSC drop-frame")
      assert.deepStrictEqual(timecodesOf(file), counted(";"))
    }))

  it("codes AVC as interlaced fields in the stated order, and refuses interlaced HEVC", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const files = { tff: join(dir, "tff.mp4"), bff: join(dir, "bff.mp4") }
      await encodedTo({ source: new FilePathSource(source), renditions: (["tff", "bff"] as const).map((interlaced) => ({ ...AVC, encoder: { interlaced }, name: interlaced })), targetOf: ({ name }) => new FilePathTarget(files[name]) })
      assert.strictEqual(entryOf(files.tff, "v", "stream=field_order"), "tt")
      assert.strictEqual(entryOf(files.bff, "v", "stream=field_order"), "bb")
      const fieldsOf = (file: string) => [...new Set(framesOf(file).map(({ interlaced_frame, top_field_first }) => `${interlaced_frame}${top_field_first}`))]
      assert.deepStrictEqual(fieldsOf(files.tff), ["11"])
      assert.deepStrictEqual(fieldsOf(files.bff), ["10"])
      assert.match(await refusalOf(source, { ...AVC, codec: "hevc", encoder: { interlaced: "tff" } }), /not by hevc's encoder/)
    }))

  it("states NAL HRD in the SPS at the quality's cap, CBR padded with filler, and refuses a buffer model with no ceiling", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const file = join(dir, "cbr.ts")
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...AVC, quality: new Quality({ bitrate: 1_500_000, bitrateMode: "constant", bufferSize: 1_500_000 }), encoder: { nalHrd: "cbr" }, container: "mpegts" }], targetOf: () => new FilePathTarget(file) })
      const trace = traceOf(file)
      assert.match(trace, /nal_hrd_parameters_present_flag\s+1 = 1/)
      assert.match(trace, /bit_rate_value_minus1\[0\]\s+\S+ = 23436/, "1,500,000 bit/s quantised to 1,499,968")
      assert.match(trace, /cbr_flag\[0\]\s+1 = 1/)
      assert.match(trace, /Filler Data/)
      assert.match(await refusalOf(source, { ...AVC, encoder: { nalHrd: "vbr" } }), /a bufferSize and a maxBitrate/)
      assert.match(await refusalOf(source, { ...AVC, quality: new Quality({ bitrate: 500_000, bufferSize: 500_000 }), encoder: { nalHrd: "vbr" } }), /a bufferSize and a maxBitrate/, "a buffer with no ceiling")
      assert.match(await refusalOf(source, { ...AVC, quality: new Quality({ quantizer: 23, maxBitrate: 500_000 }), encoder: { nalHrd: "vbr" } }), /a bufferSize and a maxBitrate/, "a ceiling with no buffer")
      assert.match(await refusalOf(source, { ...AVC, quality: new Quality({ quantizer: 23, maxBitrate: 500_000, bufferSize: 500_000 }), encoder: { nalHrd: "cbr" } }), /pads to a constant rate/)
      assert.match(await refusalOf(source, { ...AVC, codec: "vp9", quality: new Quality({ quantizer: 23, maxBitrate: 500_000, bufferSize: 500_000 }), encoder: { nalHrd: "vbr" }, container: "webm" }), /not vp9's/)
    }))

  it("states a muxed rendition's AFD on every AVC and HEVC frame, read back by ffprobe and the fork's parsePacketAfd", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const files = { avc: join(dir, "avc.ts"), hevc: join(dir, "hevc.mp4") }
      const audio = [{ type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }] as const
      await encodedTo({ source: new FilePathSource(source), renditions: [{ type: "muxed", container: "mpegts", video: { ...AVC, afd: 10 }, audio, name: "avc" }, { type: "muxed", container: "mp4", video: { ...AVC, codec: "hevc", afd: 10 }, audio, name: "hevc" }] as const, targetOf: ({ name }) => new FilePathTarget(files[name]) })
      for (const codec of ["avc", "hevc"] as const) {
        const file = files[codec]
        const afds = sideDataOf(file, "Active format description").map((data) => data?.active_format)
        assert.deepStrictEqual([afds.length, [...new Set(afds)]], [50, [10]], file)
        using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
        const track = (await input.getPrimaryVideoTrack())!
        const config = (await track.getDecoderConfig())!
        const read: Array<number | null> = []
        for await (const packet of new EncodedPacketSink(track).packets()) read.push(parsePacketAfd(packet.data, config, codec))
        assert.deepStrictEqual([read.length, [...new Set(read)]], [50, [10]], file)
      }
      assert.match(await refusalOf(source, { ...AVC, codec: "vp9", afd: 10, container: "webm" }), /AFD travels in AVC's and HEVC's SEI, not vp9's/)
    }))

  it("states a single-track AVC rung's AFD on every frame", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const file = join(dir, "afd.mp4")
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...AVC, afd: 10 }], targetOf: () => new FilePathTarget(file) })
      const afds = sideDataOf(file, "Active format description").map((data) => data?.active_format)
      assert.deepStrictEqual([afds.length, [...new Set(afds)]], [50, [10]])
    }))

  it("carries CEA-608 in an MPEG-2 rung's SCTE-20 user data, passed through from SEI on every frame or embedded, read back after a re-encode and from an MXF's ST 436M track", () =>
    withDir(async (dir) => {
      const pairsAt = new Map([[5, popOnPairsOf(["PASSED"])], [30, ERASED_PAIRS]])
      const captioned = await writeVideo(join(dir, "sei.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 50, frameRate: 25, paint: moving(3), captions: (frame) => (pairsAt.get(frame) ?? [[0x80, 0x80] as const]).map(([byte0, byte1]) => ({ type: 0, byte0, byte1 })) })
      const MPEG2 = { type: "video", codec: "mpeg2", height: 180, quality: new Quality({ bitrate: 2_000_000 }), container: "mpegts" } as const
      const passed = join(dir, "passed.ts")
      await encodedTo({ source: new FilePathSource(captioned), renditions: [MPEG2], targetOf: () => new FilePathTarget(passed) })
      const carried = sideDataOf(passed, "ATSC A53 Part 4 Closed Captions")
      assert.deepStrictEqual([carried.length, carried.every((data) => data !== undefined)], [50, true], "SCTE-20 on every frame")
      const reencoded = (file: string) => {
        const out = `${file}.mp4`
        execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", "-i", file, "-c:v", "libx264", "-a53cc", "1", out])
        return new FilePathSource(out)
      }
      const written = (read: ReadonlyArray<Caption>) => read.map((caption) => [textOf(caption), caption.start, caption.end])
      assert.deepStrictEqual(written(await extractCea608(reencoded(passed), 1)), [["PASSED", 200, 1200]])
      const mxf = join(dir, "anc.mxf")
      execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", `movie=${passed}[out0+subcc]`, "-map", "0:0", "-map", "0:1", "-c:v", "mpeg2video", "-b:v", "5M", "-pix_fmt", "yuv422p", "-c:s", "copy", "-f", "mxf", mxf])
      assert.strictEqual(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,codec_type", "-of", "csv=p=0", mxf]).toString(), "mpeg2video,video,\nsmpte_436m_anc,data\n", "the captions ride an ST 436M track, not the picture")
      assert.deepStrictEqual(written(await extractCea608(new FilePathSource(mxf), 1)), [["PASSED", 200, 1200]], "FFmpeg's MXF muxer writes an edit unit per caption packet, so every frame carries one")
      const black = await writeVideo(join(dir, "black.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 100, frameRate: 25, paint: solid([0, 0, 0]) })
      const captions = parseSrt("1\n00:00:00,400 --> 00:00:01,600\nFirst line\n\n2\n00:00:02,000 --> 00:00:03,200\nSecond one\n")
      const embedded = join(dir, "captioned.ts")
      await encodedTo({ source: new FilePathSource(black), renditions: [{ ...MPEG2, embeddedCaptions: { captions, cea708: false } }], targetOf: () => new FilePathTarget(embedded) })
      assert.deepStrictEqual(written(await extractCea608(reencoded(embedded), 1)), [["First line", 400, 1600], ["Second one", 2000, 3200]])
      assert.match(await refusalOf(black, { ...MPEG2, embeddedCaptions: { captions, cea708: true } }), /scte20 carries CEA-608 alone/)
    }))

  it("frames an mpegts rendition's AAC as LOAS/LATM, stream type 0x11, decoding to the same PCM as ADTS", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const files = { adts: join(dir, "adts.ts"), latm: join(dir, "latm.ts") }
      await encodedTo({ source: new FilePathSource(source), renditions: (["adts", "latm"] as const).map((aacFraming) => ({ type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), container: "mpegts", m2ts: { ...M2TS_DEFAULTS, aacFraming }, name: aacFraming }) as const), targetOf: ({ name }) => new FilePathTarget(files[name]) })
      assert.strictEqual(entryOf(files.adts, "a", "stream=codec_name,codec_tag_string"), "aac,[15][0][0][0]")
      assert.strictEqual(entryOf(files.latm, "a", "stream=codec_name,codec_tag_string"), "aac_latm,[17][0][0][0]")
      const pcmOf = (file: string) => execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-i", file, "-map", "0:a", "-c:a", "pcm_s16le", "-f", "s16le", "-"], { maxBuffer: 64 << 20 })
      const latm = pcmOf(files.latm)
      assert.isAbove(latm.length, 0)
      assert.isTrue(pcmOf(files.adts).equals(latm), "LATM decodes to ADTS's PCM byte for byte")
    }))

  it("writes the DVB TDT and TOT of its clock's time on PID 0x14 and a NIT naming the network on PID 0x10", () =>
    withDir(async (dir) => {
      const source = await sourceOf(dir)
      const file = join(dir, "dvb.ts")
      const terrestrial = Uint8Array.of(0x5a, 0x0b, 0x02, 0xfa, 0xf0, 0x80, 0x1f, 0x81, 0x1a, 0xff, 0xff, 0xff, 0xff)
      const m2ts = {
        ...M2TS_DEFAULTS,
        dvbTime: { clock: testClock(Date.UTC(2000, 0, 1, 12, 34, 56)), interval: TDT_INTERVAL, regions: [{ country: "GBR", regionId: 0, offsetMinutes: 0, nextChange: new Date(Date.UTC(2000, 2, 26, 1)), nextOffsetMinutes: 60 }] },
        network: { id: 0x3001, name: "beeframe", interval: NIT_INTERVAL, transportDescriptors: [terrestrial] }
      }
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...AVC, container: "mpegts", m2ts }], targetOf: () => new FilePathTarget(file) })
      const time = sectionsOf(readFileSync(file), 0x14)
      const tdt = time.filter((section) => section[0] === 0x70)
      assert.isNotEmpty(tdt)
      for (const section of tdt) assert.strictEqual(hexOf(section), "707005c958123456", "section_syntax_indicator 0, section_length 5, MJD 51544, 12:34:56 in BCD, no CRC")
      const tot = time.find((section) => section[0] === 0x73)!
      assert.strictEqual(hexOf(tot.subarray(3, 8)), "c958123456")
      assert.strictEqual(crc32(tot.subarray(0, -4)), new DataView(tot.buffer, tot.byteOffset + tot.length - 4).getUint32(0), "the TOT ends in its CRC-32/MPEG-2")
      assert.include(hexOf(tot), `580d${hexOf(new TextEncoder().encode("GBR"))}`, "a local_time_offset_descriptor for GBR")
      const nit = sectionsOf(readFileSync(file), 0x10)[0]!
      assert.strictEqual(nit[0], 0x40)
      assert.strictEqual((nit[3]! << 8) | nit[4]!, 0x3001, "network_id")
      assert.strictEqual(hexOf(nit.subarray(10, 20)), `4008${hexOf(new TextEncoder().encode("beeframe"))}`, "a network_name_descriptor")
      assert.include(hexOf(nit), hexOf(terrestrial))
      assert.strictEqual(crc32(nit.subarray(0, -4)), new DataView(nit.buffer, nit.byteOffset + nit.length - 4).getUint32(0))
      const off = join(dir, "off.ts")
      await encodedTo({ source: new FilePathSource(source), renditions: [{ ...AVC, container: "mpegts", m2ts: M2TS_DEFAULTS }], targetOf: () => new FilePathTarget(off) })
      assert.deepStrictEqual([sectionsOf(readFileSync(off), 0x14).length, sectionsOf(readFileSync(off), 0x10).length], [0, 0])
    }))

  it("writes D-10 (IMX) MXF: MPEG-2 4:2:2 intra, every frame rate / fps / 8 octets, 36 slices a 720x576 picture", () =>
    withDir(async (dir) => {
      const source = await writeVideo(join(dir, "pal.mp4"), { ...LOSSLESS, width: 720, height: 576, frames: 25, frameRate: 25, paint: card(3), tone: { frequency: 440, sampleRate: 48_000, channels: 2, seconds: 1, quality: new Quality({ bitrate: 192_000 }) } })
      const rates = [30, 40, 50] as const
      const fileOf = (rate: D10Rate) => join(dir, `d10-${rate}.mxf`)
      const audio = [{ type: "audio", codec: "pcm-s16", quality: new Quality({ bitrate: 1 }) }] as const
      await encodedTo({ source: new FilePathSource(source), renditions: rates.map((rate) => ({ type: "muxed", container: "mxf", video: { type: "video", codec: "mpeg2", height: 576, size: { width: 720, fit: "contain" }, quality: d10(rate) }, audio, startTimecode: "10:00:00:00", rate }) as const), targetOf: ({ rate }) => new FilePathTarget(fileOf(rate)) })
      for (const rate of rates) {
        const file = fileOf(rate)
        assert.strictEqual(entryOf(file, "v", "packet=size"), String((rate * 1_000_000) / 25 / 8), `${rate} Mbit/s`)
        assert.strictEqual(entryOf(file, "v", "stream=codec_name,profile,width,height,pix_fmt"), "mpeg2video,4:2:2,720,576,yuv422p,", "4:2:2 Profile, never Main 4:2:0 at D-10 sizes")
        assert.strictEqual(entryOf(file, "a", "stream=codec_name,channels"), "pcm_s16le,4", "one AES3 track of 4 channels")
        const channels = await channelsOf(file)
        assert.deepStrictEqual(channels.map((channel) => channel.length), [48_000, 48_000, 48_000, 48_000], "a second of PCM on each channel, unwrapped from its AES3 frames")
        const errors = channels.slice(0, 2).map((channel) => Math.max(...channel.map((value, at) => Math.abs(value - 0.5 * Math.sin((2 * Math.PI * 440 * at) / 48_000)))))
        assert.isTrue(errors.every((error) => error < 0.02), `the source's 440 Hz tone on both of its channels: largest errors ${errors.join(", ")}`)
        assert.deepStrictEqual(channels.slice(2).map((channel) => Math.max(...channel.map(Math.abs))), [0, 0], "the two channels the source lacks silent")
        const essence = execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-i", file, "-map", "0:v", "-c", "copy", "-f", "mpeg2video", "-"], { maxBuffer: 64 << 20 })
        const slices: Array<number> = []
        for (let at = 0; at + 3 < essence.length; at++) {
          if (essence[at] !== 0 || essence[at + 1] !== 0 || essence[at + 2] !== 1) continue
          const code = essence[at + 3]!
          if (code === 0x00) slices.push(0)
          if (code >= 0x01 && code <= 0xaf) slices[slices.length - 1]! += 1
        }
        assert.deepStrictEqual([slices.length, [...new Set(slices)]], [25, [36]])
      }
      assert.match(await refusalOf(source, { type: "video", codec: "avc", height: 576, quality: d10(50) }), /a avc rung.s quality is .*, not d10\(rate\)/)
      assert.match(await refusalOf(source, { type: "video", codec: "mpeg2", height: 180, quality: d10(50) }), /D-10 codes 720x576/)
    }))
})
