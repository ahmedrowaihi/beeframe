import { type ConversionVideoOptions, Quality, type VideoEncoderControls, type VideoEncodingConfig } from "mediabunny"
import type { VideoRendition, VideoRung } from "./Encode.ts"
import type { RungStatMux } from "./Multiplex.ts"

export type VideoCodec = "avc" | "hevc" | "av1" | "vp9" | "mpeg2" | "prores" | "dnxhd"

export type QvbrLevel = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10

/**
 * Quality-defined variable bitrate, as AWS Elemental's QVBR: a `level` held across the picture's complexity, never
 * above `maxBitrate` (bits per second), and, when `maxAverageBitrate` is a number, the whole file's average under it.
 */
export interface Qvbr {
  readonly type: "qvbr"
  readonly level: QvbrLevel
  readonly maxBitrate: number
  readonly maxAverageBitrate: number | null
}

/**
 * A QVBR rung's `quality`: the CRF `CODECS` calibrates for the rung's codec and `level`, under VBV at `maxBitrate`
 * with a buffer of `QVBR_BUFFER_SECONDS` at it, with lookahead and adaptive quantisation stated. A rung whose CRF encode
 * averages over `maxAverageBitrate` is encoded again in two passes at that average, under the same VBV.
 */
export const qvbr = (level: QvbrLevel, caps: { readonly maxBitrate: number; readonly maxAverageBitrate: number | null }): Qvbr =>
  ({ type: "qvbr", level, ...caps })

export type ProresProfile = "proxy" | "lt" | "standard" | "hq" | "4444" | "4444xq"

/** A ProRes rung's `quality`: Apple's profile, which fixes its data rate, since ProRes has no rate control of its own. */
export interface Prores {
  readonly type: "prores"
  readonly profile: ProresProfile
}

/**
 * ProRes at `profile` through FFmpeg's `prores_ks`: 422 Proxy, LT, Standard and HQ as 10-bit 4:2:2, 4444 and 4444 XQ as
 * 12-bit 4:4:4.
 */
export const prores = (profile: ProresProfile): Prores => ({ type: "prores", profile })

/**
 * A VC-3 class, as MediaConvert's `Vc3Class`: `"145"` (CLASS_145_8BIT), `"220"` (CLASS_220_8BIT) or `"220x"`
 * (CLASS_220_10BIT), each 1920x1080 at 25 or 29.97, progressive or interlaced; or a DNxHR profile, as MediaConvert's
 * DNxHR codec: `"lb"`, `"sq"`, `"hq"`, `"hqx"` (10-bit) or `"444"` (10-bit 4:4:4), at any size.
 */
export type DnxProfile = NonNullable<VideoEncoderControls["dnxProfile"]>

/** A `dnxhd` rung's `quality`: its VC-3 class or DNxHR profile, which fixes every frame's size. */
export interface Dnxhd {
  readonly type: "dnxhd"
  readonly profile: DnxProfile
}

/**
 * VC-3 (DNxHD) or DNxHR at `profile` through the fork's `encoderControls.dnxProfile`, under `DNXHD_FOURCC` in `mov` and
 * in MXF OP1a's VC-3 mapping; an interlaced VC-3 class states `encoder.interlaced`.
 */
export const dnxhd = (profile: DnxProfile): Dnxhd => ({ type: "dnxhd", profile })

export type AvcIntraClass = 50 | 100 | 200

/** An AVC rung's `quality` as AVC-Intra (SMPTE RP 2027) of `class`, whose data rate the class fixes. */
export interface AvcIntra {
  readonly type: "avc-intra"
  readonly class: AvcIntraClass
}

/**
 * AVC-Intra through x264's `avcintra-class`: class 50 is 10-bit 4:2:0 High 10 Intra at 960x720 or 1440x1080, classes 100
 * and 200 10-bit 4:2:2 High 4:2:2 Intra at 1280x720 or 1920x1080, each at a frame rate x264 allows for its class.
 */
export const avcIntra = (avcClass: AvcIntraClass): AvcIntra => ({ type: "avc-intra", class: avcClass })

export type D10Rate = 30 | 40 | 50

/** An MPEG-2 rung's `quality` as D-10 (SMPTE 356M), XDCAM IMX, at `rate` Mbit/s. */
export interface D10 {
  readonly type: "d10"
  readonly rate: D10Rate
}

/**
 * D-10 through the fork's `encoderControls.d10`: intra-only MPEG-2 4:2:2 Profile, every frame exactly `rate / fps / 8`
 * octets, at 720x576 (or 720x608) 25 fps or 720x486 (or 720x512) 29.97 fps; an `MxfRendition` of a D-10 rung is written
 * in MXF's D-10 mapping, as MediaConvert's MXF profile D10.
 */
export const d10 = (rate: D10Rate): D10 => ({ type: "d10", rate })

/** What a rung's `quality` is: a mediabunny `Quality`, or one of the kinds `qvbr`, `prores`, `avcIntra`, `d10` and `dnxhd` make. */
export type QualityKind = "quality" | "qvbr" | "prores" | "avc-intra" | "d10" | "dnxhd"

const KIND_NAMES = { quality: "a Quality", qvbr: "qvbr(level)", prores: "prores(profile)", "avc-intra": "avcIntra(class)", d10: "d10(rate)", dnxhd: "dnxhd(profile)" } as const satisfies Record<QualityKind, string>

/** @internal */
export const kindOf = (quality: VideoRung["quality"]): QualityKind => (quality instanceof Quality ? "quality" : quality.type)

/** How a codec's encoder takes QVBR: its CRF for levels 1 to 10, as `tools/conformance/qvbr-calibrate.ts` fits it, and what it states besides. */
interface QvbrCoding {
  readonly crf: ReadonlyArray<number>
  /** The quantizer mediabunny passes per CRF step: SVT-AV1's CRF is on a 0–63 scale it reads from a 0–255 quantizer. */
  readonly quantizerPerCrf: number
  readonly params: Readonly<Record<string, string>>
  /** Whether a rung whose CRF encode averages over `maxAverageBitrate` can be encoded again in two passes. */
  readonly twoPass: boolean
}

interface CodecFacts {
  /** The option the encoder's own `key=value` parameters go under, joined by `:`; `null` where each is an option of its own. */
  readonly params: "x264-params" | "x265-params" | "svtav1-params" | null
  /** The threading `REPRODUCIBLE` fixes. */
  readonly reproducible: Readonly<Record<string, string>>
  readonly qvbr: QvbrCoding | null
  readonly qualities: ReadonlyArray<QualityKind>
  /** Whether its frames carry SEI: an ST 2016-1 AFD. */
  readonly sei: boolean
  /** Where its pictures carry captions: CEA-608 and CEA-708 in AVC's and HEVC's SEI, CEA-608 alone in MPEG-2's SCTE-20 user data. */
  readonly captions: "sei" | "scte20" | null
  /** Whether it keeps a Dolby Vision profile 8 source's RPUs. */
  readonly dolbyVision: boolean
  /** The codec string a rung of each `encoder.profile` it names is written under. */
  readonly profiles: Readonly<Record<string, string>>
  /** Whether its encoder codes interlaced fields in the order the bitstream states: x264's MBAFF and VC-3's interlaced classes, never x265's experimental mode. */
  readonly interlaced: boolean
  /** Whether its encoder writes NAL HRD parameters into the SPS. */
  readonly hrd: boolean
  /** Whether its VUI states chroma_sample_loc, which x264 and x265 write from `chromaloc`. */
  readonly chromaLocation: boolean
  /** The `encoder.profile`s MXF carries a long-GOP rung of, beside its all-intra kinds; `null` where MXF carries none of it. */
  readonly mxf: { readonly longGopProfiles: ReadonlyArray<string> } | null
}

/** An MPEG-2 rung's `encoder.profile` for 4:2:2 Profile, as `mpeg2video` names it; left out, the rung is Main Profile 4:2:0. */
export const MPEG2_422 = "422"

/**
 * Every fact the encoder keeps per video codec. The threading `REPRODUCIBLE` fixes, before a rung's own params so a host's
 * override wins: each encoder's bytes follow its thread count, which would follow the machine's cores, and under a VBV
 * cap its threads read the sizes of frames still being encoded: x264 and SVT-AV1 on one thread, x265 on one frame thread
 * over a pool of four, whose rows it still encodes in parallel, libvpx, `mpeg2video` and `prores_ks` on one thread, since
 * `prores_ks`'s slice threads change each frame's size. QVBR states lookahead, spatial and temporal adaptive quantisation,
 * so it spends by complexity, and the buffer half full at the start, so the first segments spend no more than the peak;
 * SVT-AV1 keeps its own temporal filtering and delta-q. AV1's CRF 63 still scores above level 3, so its levels 1 to 3 are
 * one encode.
 */
export const CODECS = {
  avc: {
    params: "x264-params",
    reproducible: { "x264-params": "threads=1" },
    qvbr: { crf: [44, 41, 40, 38, 35, 32, 29, 25, 22, 17], quantizerPerCrf: 1, params: { "x264-params": "rc-lookahead=60:aq-mode=3:mbtree=1:vbv-init=0.5" }, twoPass: true },
    qualities: ["quality", "qvbr", "avc-intra"],
    sei: true,
    captions: "sei",
    dolbyVision: false,
    profiles: {},
    interlaced: true,
    hrd: true,
    chromaLocation: true,
    mxf: { longGopProfiles: [] }
  },
  hevc: {
    params: "x265-params",
    reproducible: { "x265-params": "pools=4:frame-threads=1" },
    qvbr: { crf: [43, 40, 39, 37, 34, 32, 29, 26, 22, 17], quantizerPerCrf: 1, params: { "x265-params": "rc-lookahead=60:aq-mode=3:cutree=1:vbv-init=0.5" }, twoPass: true },
    qualities: ["quality", "qvbr"],
    sei: true,
    captions: "sei",
    dolbyVision: true,
    profiles: {},
    interlaced: false,
    hrd: true,
    chromaLocation: true,
    mxf: null
  },
  av1: {
    params: "svtav1-params",
    reproducible: { "svtav1-params": "lp=1" },
    qvbr: { crf: [63, 63, 63, 61, 59, 57, 49, 37, 26, 17], quantizerPerCrf: 4, params: {}, twoPass: false },
    qualities: ["quality", "qvbr"],
    sei: false,
    captions: null,
    dolbyVision: false,
    profiles: {},
    interlaced: false,
    hrd: false,
    chromaLocation: false,
    mxf: null
  },
  vp9: { params: null, reproducible: { threads: "1" }, qvbr: null, qualities: ["quality"], sei: false, captions: null, dolbyVision: false, profiles: {}, interlaced: false, hrd: false, chromaLocation: false, mxf: null },
  mpeg2: { params: null, reproducible: { threads: "1" }, qvbr: null, qualities: ["quality", "d10"], sei: false, captions: "scte20", dolbyVision: false, profiles: { [MPEG2_422]: "mp4v.65" }, interlaced: false, hrd: false, chromaLocation: false, mxf: { longGopProfiles: [MPEG2_422] } },
  prores: { params: null, reproducible: { threads: "1" }, qvbr: null, qualities: ["prores"], sei: false, captions: null, dolbyVision: false, profiles: {}, interlaced: false, hrd: false, chromaLocation: false, mxf: { longGopProfiles: [] } },
  dnxhd: { params: null, reproducible: { threads: "1" }, qvbr: null, qualities: ["dnxhd"], sei: false, captions: null, dolbyVision: false, profiles: {}, interlaced: true, hrd: false, chromaLocation: false, mxf: { longGopProfiles: [] } }
} as const satisfies Record<VideoCodec, CodecFacts>

type SeiCaptionCodec = { readonly [C in VideoCodec]: (typeof CODECS)[C]["captions"] extends "sei" ? C : never }[VideoCodec]

/** @internal */
export const carriesSeiCaptions = (codec: string): codec is SeiCaptionCodec => Object.entries(CODECS).some(([name, facts]: [string, CodecFacts]) => name === codec && facts.captions === "sei")

/** The PCM codecs MXF carries, each channel a mono track. */
const MXF_AUDIO_CODECS = ["pcm-s16", "pcm-s24"]

/** @internal */
export const MXF_CODECS: ReadonlyArray<string> = [...Object.entries(CODECS).flatMap(([codec, facts]: [string, CodecFacts]) => (facts.mxf === null ? [] : [codec])), ...MXF_AUDIO_CODECS]

/** Whether MXF carries `rung`: all intra, or long-GOP under a profile its codec's `mxf` names (XDCAM HD422, SMPTE RDD 9). @internal */
export const mxfCarries = (rung: VideoRendition) => {
  const { mxf }: CodecFacts = CODECS[rung.codec]
  return mxf !== null && (codingOf(rung).allIntra || (rung.encoder?.profile !== undefined && mxf.longGopProfiles.includes(rung.encoder.profile)))
}

/** The codecs QVBR has a calibrated CRF for. */
export type QvbrCodec = { readonly [C in VideoCodec]: (typeof CODECS)[C]["qvbr"] extends null ? never : C }[VideoCodec]

/** The mean VMAF (vmaf_v0.6.1, 1080p) each QVBR level aims at, level 1 first. `docs/qvbr.md` has why these. */
export const QVBR_VMAF = [60, 70, 75, 80, 85, 88, 91, 93, 95, 97] as const

/** The VBV buffer a QVBR rung gets, in seconds at its `maxBitrate`: room for a VOD file's key frames and scene cuts. */
export const QVBR_BUFFER_SECONDS = 2

const PRORES_FOURCC = { proxy: "apco", lt: "apcs", standard: "apcn", hq: "apch", "4444": "ap4h", "4444xq": "ap4x" } as const satisfies Record<ProresProfile, string>

const AVC_INTRA_SIZES = { 50: ["960x720", "1440x1080"], 100: ["1280x720", "1920x1080"], 200: ["1280x720", "1920x1080"] } as const satisfies Record<AvcIntraClass, ReadonlyArray<string>>

/** The VC-3 classes, which code 1920x1080 alone; DNxHR's profiles take any size. */
const VC3_CLASSES: ReadonlyArray<DnxProfile> = ["145", "220", "220x"]

/** The pictures D-10 codes: 625-line 720x576 or 720x608 with its VBI, 525-line 720x486 or 720x512. */
const D10_SIZES: ReadonlyArray<string> = ["720x576", "720x608", "720x486", "720x512"]

const sizesOf = (quality: VideoRung["quality"]): { readonly name: string; readonly sizes: ReadonlyArray<string> } | undefined => {
  if (quality instanceof Quality) return undefined
  if (quality.type === "avc-intra") return { name: `AVC-Intra ${quality.class}`, sizes: AVC_INTRA_SIZES[quality.class] }
  if (quality.type === "d10") return { name: "D-10", sizes: D10_SIZES }
  if (quality.type === "dnxhd" && VC3_CLASSES.includes(quality.profile)) return { name: `VC-3 class ${quality.profile}`, sizes: ["1920x1080"] }
  return undefined
}

const withParams = (codec: VideoCodec, own: Readonly<Record<string, string>>, added: Readonly<Record<string, string>>) => {
  const joined = { ...added, ...own }
  const key = CODECS[codec].params
  if (key !== null && added[key] !== undefined && own[key] !== undefined) joined[key] = `${added[key]}:${own[key]}`
  return joined
}

/** H.273's chroma_sample_loc_type, which x264 and x265 write from `chromaloc`. */
const CHROMA_SAMPLE_LOCS = { "force-center": 1, "force-top-left": 2 } as const

/** @internal */
export interface EncoderPass {
  readonly index: 1 | 2
  readonly statsPath: string
}

interface Coding {
  readonly quality: Quality
  readonly options: Readonly<Record<string, string>>
  readonly controls: VideoEncoderControls
  readonly config: (colour: Partial<VideoEncodingConfig>) => Partial<VideoEncodingConfig>
  readonly allIntra: boolean
  /** Whether a first pass has anything to learn: a bitrate, with no quantizer or quality level to prefer. */
  readonly bitrate: boolean
  readonly average: AverageCap | undefined
}

/** @internal */
export interface AverageCap {
  readonly maxBitrate: number
  readonly maxAverageBitrate: number
}

const qvbrOf = (codec: VideoCodec): QvbrCoding => {
  const { qvbr } = CODECS[codec]
  if (qvbr === null) throw new Error(`QVBR has no CRF calibrated for ${codec}: use avc, hevc or av1`)
  return qvbr
}

/** A VBV ceiling: the peak bitrate and the buffer it is measured over, in bits. */
interface VbvCap {
  readonly maxBitrate: number
  readonly bufferSize: number
}

/** A QVBR rung's ceiling: `maxBitrate`, over a buffer of `QVBR_BUFFER_SECONDS` at it. */
export const qvbrCapOf = (maxBitrate: number): VbvCap => ({ maxBitrate, bufferSize: QVBR_BUFFER_SECONDS * maxBitrate })

/** A ceiling no probe encode reaches, and the highest SVT-AV1 accepts. */
export const UNCAPPED: VbvCap = { maxBitrate: 100_000_000, bufferSize: 100_000_000 }

/** A rung's `quality` and `encoder` for `crf` on `codec`'s own scale under `cap`, stating what its QVBR states besides. */
export const cappedCrfOf = (codec: VideoCodec, crf: number, cap: VbvCap) => {
  const qvbr = qvbrOf(codec)
  return { quality: new Quality({ quantizer: crf * qvbr.quantizerPerCrf, ...cap }), encoder: { options: qvbr.params } }
}

/**
 * x264 at its default `subme=7` keeps an AVC-Intra macroblock's I8x8 analysis to write it, and what it writes then
 * depends on heap memory an earlier allocation left (one source gave one stream on a fresh heap, another on a used or
 * scribbled one); at `subme=8` it refines each I8x8 mode by rate-distortion and recodes the block, the same on any heap,
 * at a little higher quality and about one and a half times the time.
 */
const avcIntraOptionsOf = ({ class: avcClass }: AvcIntra): Record<string, string> =>
  avcClass === 50 ? { "avcintra-class": "50", "x264-params": "subme=8" } : { "avcintra-class": String(avcClass), pixel_format: "yuv422p10le", "x264-params": "subme=8" }

const NO_OPTIONS = {}
const NO_CONTROLS = {}
const same = (colour: Partial<VideoEncodingConfig>) => colour

/**
 * D-10 through the fork's `encoderControls.d10`, which fixes the rate, every frame's size and 4:2:2 Profile, on two of
 * `mpeg2video`'s slice threads, the same bytes on every run: on one, a picture simpler than its fixed size fails with
 * `stuffing too large`, its one slice context too small for the padding.
 */
const d10CodingOf = ({ rate }: D10): Coding => ({
  quality: new Quality({ bitrate: rate * 1_000_000 }),
  options: { threads: "2" },
  controls: { d10: rate },
  config: same,
  allIntra: true,
  bitrate: false,
  average: undefined
})

/** VC-3 and DNxHR through the fork's `encoderControls.dnxProfile`, which fixes each frame's size, so there is no rate to state. */
const dnxhdCodingOf = ({ profile }: Dnxhd): Coding => ({
  quality: new Quality("high"),
  options: NO_OPTIONS,
  controls: { dnxProfile: profile },
  config: same,
  allIntra: true,
  bitrate: false,
  average: undefined
})

/** @internal */
export const codingOf = ({ codec, quality }: VideoRung): Coding => {
  if (quality instanceof Quality) {
    return { quality, options: NO_OPTIONS, controls: NO_CONTROLS, config: same, allIntra: false, bitrate: quality.bitrate !== undefined && quality.quantizer === undefined, average: undefined }
  }
  switch (quality.type) {
    case "qvbr": {
      const capped = cappedCrfOf(codec, qvbrOf(codec).crf[quality.level - 1]!, qvbrCapOf(quality.maxBitrate))
      return {
        quality: capped.quality,
        options: capped.encoder.options,
        controls: NO_CONTROLS,
        config: same,
        allIntra: false,
        bitrate: false,
        average: quality.maxAverageBitrate === null ? undefined : { maxBitrate: quality.maxBitrate, maxAverageBitrate: quality.maxAverageBitrate }
      }
    }
    case "prores":
      return {
        quality: new Quality("high"),
        options: NO_OPTIONS,
        controls: NO_CONTROLS,
        config: (colour) => {
          const config: Partial<VideoEncodingConfig> = { ...colour, fullCodecString: PRORES_FOURCC[quality.profile], alpha: "discard" }
          delete config.bitDepth
          return config
        },
        allIntra: true,
        bitrate: false,
        average: undefined
      }
    case "avc-intra":
      return { quality: new Quality("high"), options: avcIntraOptionsOf(quality), controls: NO_CONTROLS, config: (colour) => ({ ...colour, bitDepth: 10 }), allIntra: true, bitrate: false, average: undefined }
    case "d10":
      return d10CodingOf(quality)
    case "dnxhd":
      return dnxhdCodingOf(quality)
  }
}

/** `controls` with the threading `REPRODUCIBLE` fixes for `codec` under the host's own: for every encoder whose bytes are to repeat. */
export const reproducibleControlsOf = (codec: VideoCodec, controls: VideoEncoderControls): VideoEncoderControls =>
  ({ ...controls, options: withParams(codec, controls.options ?? {}, CODECS[codec].reproducible) })

export type HardwareAcceleration = NonNullable<ConversionVideoOptions["hardwareAcceleration"]>

/**
 * The encoder choice that gives one source the same bytes on every run and machine, which a host addressing
 * files by their content needs: a software encoder does, and a hardware one such as `h264_videotoolbox`
 * does not, and each software encoder's threading fixed as `CODECS` states. `"prefer-hardware"` is the
 * faster choice where those bytes need not repeat. Also what CRF under a VBV cap, and so QVBR, needs, since a hardware
 * encoder has no such mode.
 */
export const REPRODUCIBLE: HardwareAcceleration = "prefer-software"

/**
 * A rung's threading: `fixed`, `CODECS`' `reproducible` under `REPRODUCIBLE`, so a file's bytes repeat; or `free`, the
 * encoder's own, which a live channel needs to keep up. @internal
 */
export type Threading = "fixed" | "free"

/**
 * What a rung's `VideoSampleSource` is configured with, beside its transform: its colour, codec, quality, controls and
 * `threading`, and its codec string and depth where its quality or profile fixes them.
 * @internal
 */
export const encodingOf = (rendition: VideoRung, colour: Partial<VideoEncodingConfig>, keyFrameInterval: number, hardwareAcceleration: HardwareAcceleration, pass: EncoderPass | undefined, threading: Threading) => {
  const coding = codingOf(rendition)
  const config = coding.config(colour)
  const { profiles }: CodecFacts = CODECS[rendition.codec]
  const profiled = rendition.encoder?.profile === undefined ? undefined : profiles[rendition.encoder.profile]
  const own = withParams(rendition.codec, rendition.encoder?.options ?? {}, coding.options)
  const { params } = CODECS[rendition.codec]
  const located = rendition.chromaPosition === undefined || params === null ? own : withParams(rendition.codec, own, { [params]: `chromaloc=${CHROMA_SAMPLE_LOCS[rendition.chromaPosition]}` })
  const controls: VideoEncoderControls = { ...rendition.encoder, ...coding.controls, options: located }
  if (pass !== undefined) controls.pass = pass
  return {
    ...(profiled === undefined ? config : { ...config, fullCodecString: profiled }),
    codec: rendition.codec,
    quality: coding.quality,
    keyFrameInterval,
    hardwareAcceleration,
    encoderControls: threading === "fixed" && hardwareAcceleration === REPRODUCIBLE ? reproducibleControlsOf(rendition.codec, controls) : controls
  } as const
}

/**
 * Refuse a rung that cannot be encoded as stated, before anything is: a quality its codec cannot take; a QVBR rung on a
 * hardware encoder, whose capped quality mode in the fork is a constant quantizer rather than CRF under VBV, or with an
 * average cap on a codec with no second pass; a frame rate conversion with no `frameRate` to convert to; embedded captions, or CEA-708, where the codec carries none; Dolby Vision on a codec that carries none or over a rung converted to other than HDR10; an AFD, interlaced
 * fields or NAL HRD on a codec that carries none, HRD without the ceiling its buffer model states (a `bufferSize` with a `maxBitrate` or under `bitrateMode: "constant"`), and its CBR
 * filler without `bitrateMode: "constant"`.
 * @internal
 */
export const refuseRung = (rendition: VideoRung & { readonly statMux?: RungStatMux }, hardwareAcceleration: HardwareAcceleration) => {
  const { codec, quality } = rendition
  if (rendition.colorSpaceConversion !== undefined && rendition.dynamicRange !== undefined) throw new Error("dynamicRange tone maps to BT.709, as colorSpaceConversion force-709 does: state one of them")
  if (rendition.hdr10Metadata !== undefined && rendition.colorSpaceConversion !== undefined && rendition.colorSpaceConversion !== "force-hdr10") throw new Error(`hdr10Metadata is HDR10's, not ${rendition.colorSpaceConversion}'s`)
  if (rendition.dolbyVision !== undefined && !CODECS[codec].dolbyVision) throw new Error(`Dolby Vision profile 8.1 rides in HEVC, not ${codec}`)
  if (rendition.dolbyVision !== undefined && (rendition.dynamicRange !== undefined || (rendition.colorSpaceConversion !== undefined && rendition.colorSpaceConversion !== "force-hdr10"))) throw new Error("Dolby Vision profile 8.1 is generated over HDR10 pictures: state no dynamicRange and no colorSpaceConversion but force-hdr10")
  if (rendition.inverseTelecine === true && (rendition.deinterlace === true || rendition.frameRateConversion !== undefined)) throw new Error("inverse telecine returns the film's own progressive frames: state it without deinterlace or frameRateConversion")
  if (rendition.telecine !== undefined && (rendition.inverseTelecine === true || rendition.frameRate !== undefined)) throw new Error("hard telecine turns 23.976 into 29.97 itself: state it without inverseTelecine or frameRate")
  const { captions } = CODECS[codec]
  if (rendition.embeddedCaptions !== undefined && captions === null) throw new Error(`embedded CEA-608 travels in AVC's and HEVC's SEI or MPEG-2's SCTE-20 user data, not ${codec}'s`)
  if (rendition.embeddedCaptions?.cea708 === true && captions !== "sei") throw new Error(`CEA-708 travels in AVC's and HEVC's SEI: ${codec}'s ${captions} carries CEA-608 alone`)
  if (rendition.chromaPosition !== undefined && !CODECS[codec].chromaLocation) throw new Error(`chromaPosition is stated in AVC's and HEVC's VUI, not ${codec}'s`)
  if (rendition.toneMapper !== undefined && rendition.dynamicRange === undefined && rendition.colorSpaceConversion === undefined) throw new Error("toneMapper chooses how an HDR picture is tone mapped: state dynamicRange or an SDR colorSpaceConversion")
  if (rendition.afd !== undefined && !CODECS[codec].sei) throw new Error(`an AFD travels in AVC's and HEVC's SEI, not ${codec}'s`)
  const { interlaced, nalHrd } = rendition.encoder ?? {}
  if (interlaced !== undefined && !CODECS[codec].interlaced) throw new Error(`interlaced fields are coded by x264's MBAFF and VC-3's interlaced classes, not by ${codec}'s encoder`)
  if (nalHrd !== undefined && !CODECS[codec].hrd) throw new Error(`NAL HRD is stated in AVC's and HEVC's SPS, not ${codec}'s`)
  const coded = codingOf(rendition).quality
  if (nalHrd !== undefined && (coded.bufferSize === undefined || (coded.maxBitrate === undefined && coded.bitrateMode !== "constant"))) throw new Error("NAL HRD states the rung's buffer model: give its quality a bufferSize and a maxBitrate, or a bufferSize under bitrateMode constant")
  if (nalHrd === "cbr" && coded.bitrateMode !== "constant") throw new Error("NAL HRD cbr pads to a constant rate: give its quality a bitrate, bitrateMode constant and a bufferSize")
  const kind = kindOf(quality)
  const qualities: ReadonlyArray<QualityKind> = CODECS[codec].qualities
  if (!qualities.includes(kind)) throw new Error(`a ${codec} rung's quality is ${qualities.map((each) => KIND_NAMES[each]).join(" or ")}, not ${KIND_NAMES[kind]}`)
  if (kind === "qvbr" && hardwareAcceleration !== REPRODUCIBLE) throw new Error(`a QVBR rung needs a software encoder: hardwareAcceleration ${hardwareAcceleration} may pick a hardware one, which has no CRF under VBV; use REPRODUCIBLE`)
  if (rendition.statMux !== undefined && !(quality instanceof Quality && quality.quantizer !== undefined)) throw new Error("a statmuxed rung encodes by quantizer: its quality states the quantizer it opens at")
  if (rendition.frameRateConversion !== undefined && rendition.frameRate === undefined) throw new Error(`frameRateConversion ${rendition.frameRateConversion} converts to a frameRate the rung does not state`)
  if (codingOf(rendition).average !== undefined && !qvbrOf(codec).twoPass) throw new Error(`a QVBR rung's maxAverageBitrate re-encodes it in two passes, which ${codec} has no encoder for here: set it to null`)
}

const ceilEven = (value: number) => Math.ceil(value / 2) * 2

/**
 * The picture a rung codes from a source of display `aspect`: both sides rounded up to even, the width the source's
 * aspect at that height unless the rung states one, and the picture fitted by `contain` unless it states its own fit,
 * so a stitched or failover input of another aspect is barred rather than stretched. @internal
 */
export const rungSizeOf = (rendition: VideoRung, aspect: number) => {
  const height = ceilEven(rendition.height)
  const stated = rendition.size ?? { width: Math.round(height * aspect), fit: "contain" as const }
  const width = ceilEven(stated.width)
  const fixed = sizesOf(rendition.quality)
  if (fixed !== undefined && !fixed.sizes.includes(`${width}x${height}`)) throw new Error(`${fixed.name} codes ${fixed.sizes.join(" or ")}, not ${width}x${height}: state its size`)
  return { width, height, fit: stated.fit }
}

/** @internal */
export const averaged = (rendition: VideoRendition, cap: AverageCap): VideoRendition => {
  const key = CODECS[rendition.codec].params
  if (key === null) throw new Error(`${rendition.codec} has no params to state a VBV in`)
  const vbv = `vbv-maxrate=${Math.round(cap.maxBitrate / 1000)}:vbv-bufsize=${Math.round(qvbrCapOf(cap.maxBitrate).bufferSize / 1000)}`
  const options = withParams(rendition.codec, withParams(rendition.codec, rendition.encoder?.options ?? {}, codingOf(rendition).options), { [key]: vbv })
  return { ...rendition, quality: new Quality({ bitrate: cap.maxAverageBitrate }), twoPass: true, encoder: { ...rendition.encoder, options } }
}
