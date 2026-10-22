import type { Clock } from "beeframe/gen/Gen"
import { concat, hexOf } from "beeframe/base/Bytes"
import { decodeCue, ticks, withPtsAdjustment } from "beeframe/scte35"
import { PTS_WRAP, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { subtitlingDescriptorOf, teletextDescriptorOf, unwrapped } from "beeframe/ts"
import { dvbSubtitlePesOf } from "./DvbSubtitles.ts"
import { teletextPesOf } from "./Teletext.ts"
import { sum } from "beeframe/base/Numbers"
import { createReadStream } from "node:fs"
import { mkdtemp, open, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MxfTarget } from "@mediabunny/server"
import {
  addPrivatePesPayload,
  addScte35Section,
  readScte35Sections,
  AdtsOutputFormat,
  AiffOutputFormat,
  type Afd,
  ALL_FORMATS,
  type AudioTrackMetadata,
  EncodedAudioPacketSource,
  type EncodedPacket,
  type HdrStaticMetadata,
  EncodedVideoPacketSource,
  FilePathTarget,
  FlacOutputFormat,
  Input,
  MkvOutputFormat,
  MovOutputFormat,
  Mp3OutputFormat,
  Mp4OutputFormat,
  MpegTsInputFormat,
  MpegTsOutputFormat,
  type MpegTsOutputFormatOptions,
  NullTarget,
  OggOutputFormat,
  Output,
  type OutputFormat,
  Quality,
  Source,
  formatTimecode,
  StreamTarget,
  type Target,
  TargetWriter,
  type VideoEncoderControls,
  VideoSample,
  VideoSampleSink,
  WavOutputFormat,
  WebMOutputFormat
} from "mediabunny"
import { encodeAudio, type LoudnessGain, meteredOf, selectedOf, type Sound, soundOf } from "./Audio.ts"
import { type Caption, framesOfTimecode, textOf } from "./Captions.ts"
import { type AverageCap, averaged, codingOf, type EncoderPass, type HardwareAcceleration, MPEG2_422, REPRODUCIBLE, refuseRung, type VideoCodec } from "./Coding.ts"
import { CREATION_TIME, refuseUncarried } from "./Conversions.ts"
import { esamSplicesOf } from "./Esam.ts"
import { interleaverOf } from "./Interleave.ts"
import { BT709, drawnTextOf, looksOf, type RungEncoding, type RungSource, stillOf, videoRungOf } from "./Picture.ts"

/**
 * A PNG drawn over the picture from `start` to `end` seconds of the output timeline (the channel's, for `encodeLive`),
 * as a broadcast bug or a logo is: its top-left
 * corner `x`, `y` pixels into the rendition's picture, `scale` times its own size, and its alpha times `opacity`.
 */
export interface ImageOverlay {
  readonly png: Uint8Array
  readonly x: number
  readonly y: number
  readonly scale: number
  readonly opacity: number
  readonly start: number
  readonly end: number
  /** Seconds its opacity rises over from nothing at `start`, as MediaConvert's image inserter fades in. */
  readonly fadeIn?: number
  /** Seconds its opacity falls over to nothing at `end`. */
  readonly fadeOut?: number
}

/**
 * An animation drawn over the picture, as MediaConvert's motion image inserter and video overlay: a PNG sequence at its
 * `frameRate`, or the video of a `Source` (a QuickTime with alpha, or any picture for picture-in-picture), its first
 * frame at `start` of the output timeline, played `"once"` or `"loop"`ed until `end`, placed, scaled and faded as an
 * `ImageOverlay` is. A source's frames are decoded once, when the rung starts, and held as PNGs.
 */
export interface MotionOverlay extends Omit<ImageOverlay, "png"> {
  readonly animation: { readonly pngs: ReadonlyArray<Uint8Array>; readonly frameRate: number } | Source
  readonly playback: "once" | "loop"
}

/**
 * Captions drawn into the picture as open captions, each for its own time on the timeline an overlay's is on, as
 * `style` draws them: `fontFile` is a TrueType or OpenType font on the host's disk, `fontSize` in pixels of the
 * rendition's picture.
 */
export interface BurnIn {
  readonly captions: ReadonlyArray<Caption>
  readonly fontFile: string
  readonly fontSize: number
  readonly style: BurnInStyle
}

/**
 * How burned-in captions look, as MediaConvert's burn-in destination: colours as FFmpeg names or `0xRRGGBB`, each
 * opacity from 0 to 1; the background a box around the text (0 for none), the outline `outlineSize` pixels wide, the
 * shadow offset `shadowX`, `shadowY` pixels (both 0 for none); placed at `position`, its margin a line's height. Spread
 * `BURN_IN_STYLE` and state what changes.
 */
export interface BurnInStyle {
  readonly fontColor: string
  readonly fontOpacity: number
  readonly backgroundColor: string
  readonly backgroundOpacity: number
  readonly outlineColor: string
  readonly outlineSize: number
  readonly shadowColor: string
  readonly shadowOpacity: number
  readonly shadowX: number
  readonly shadowY: number
  readonly position: BurnInPosition
}

/** White text on a translucent black box, bottom centre. */
export const BURN_IN_STYLE: BurnInStyle = {
  fontColor: "white",
  fontOpacity: 1,
  backgroundColor: "black",
  backgroundOpacity: 0.6,
  outlineColor: "black",
  outlineSize: 0,
  shadowColor: "black",
  shadowOpacity: 0,
  shadowX: 0,
  shadowY: 0,
  position: "bottom-center"
}

export type BurnInPosition = "top-left" | "top-center" | "top-right" | "middle-left" | "middle-center" | "middle-right" | "bottom-left" | "bottom-center" | "bottom-right"

/**
 * Each frame's timecode drawn into the picture, as MediaConvert's timecode burn-in: `prefix` then the timecode of the
 * frame's time on the output timeline counted from `start`, its frames counted at `frameRate`, the rung's own, in white on a
 * black box at `position`, `fontSize` pixels of the rendition's picture high in `fontFile`, a font on the host's disk.
 */
export interface TimecodeBurnIn {
  readonly fontFile: string
  readonly fontSize: number
  readonly position: BurnInPosition
  readonly prefix: string
  readonly frameRate: number
  /**
   * The output timeline's first timecode, as MediaConvert's timecode source: `EMBEDDED_TIMECODE`, `ZERO_BASED_TIMECODE`,
   * or a specified start, `HH:MM:SS:FF`, or `HH:MM:SS;FF` for SMPTE drop-frame at 29.97 or 59.94, which then labels
   * every frame drop-frame.
   */
  readonly start: string
}

/** MediaConvert's zero-based timecode source: the output's first frame at 00:00:00:00. */
export const ZERO_BASED_TIMECODE = "00:00:00:00"

/**
 * MediaConvert's embedded timecode source: the first input's own start timecode (a `tmcd` track, or an HEVC time_code or
 * H.264 pic_timing SEI), drop-frame if it is, or `ZERO_BASED_TIMECODE` when it carries none. `encode`'s alone.
 */
export const EMBEDDED_TIMECODE = "embedded"


/**
 * A noise reducer over the scaled picture, as MediaConvert's, each `filter` FFmpeg's closest to its kernel and `strength`
 * in that filter's own unit: `hqdn3d` (MediaConvert's spatial; luma spatial strength, 4 its default), `nlmeans` (denoising
 * strength, 1 to 30), `bilateral` (`bilateral`'s spatial sigma), `mean` (`avgblur`'s radius, 1 or more), `gaussian`
 * (`gblur`'s sigma), `lanczos` (a Lanczos low-pass: scaled down by `1 + strength` and back up), `sharpen` (`unsharp`'s luma
 * amount), `conserve` (`removegrain` mode 1, each pixel clamped to its neighbours' range, `strength` passes), `temporal`
 * (`hqdn3d` temporal alone, its luma and chroma temporal strength).
 */
export interface NoiseReducer {
  readonly filter: "hqdn3d" | "nlmeans" | "bilateral" | "mean" | "gaussian" | "lanczos" | "sharpen" | "conserve" | "temporal"
  readonly strength: number
}

/**
 * A colour corrector over the scaled picture, as MediaConvert's: `brightness`, `contrast` and `saturation` from 1 to 100,
 * 50 leaving each as it is, `hue` a rotation from -180 to 180 degrees, and `gamma` from 0.1 to 10, 1 leaving it, through
 * FFmpeg's `eq` (brightness `(b - 50) / 50`, contrast and saturation their value over 50) and `hue`. Spread
 * `COLOR_CORRECTOR_DEFAULTS` and state what changes.
 */
export interface ColorCorrector {
  readonly brightness: number
  readonly contrast: number
  readonly saturation: number
  readonly hue: number
  readonly gamma: number
}

export const COLOR_CORRECTOR_DEFAULTS: ColorCorrector = { brightness: 50, contrast: 50, saturation: 50, hue: 0, gamma: 1 }

/**
 * How a rung's `frameRate` is reached, as MediaConvert's frame rate conversion: left out, frames are dropped or repeated;
 * `"interpolate"` blends the two source frames either side of each output frame (FFmpeg's `framerate`);
 * `"motion-compensated"` builds each from motion vectors, as MediaConvert's FrameFormer (FFmpeg's `minterpolate`, `mci`).
 */
export type FrameRateConversion = "interpolate" | "motion-compensated"

/**
 * Sidecar captions (parsed WebVTT, SRT, TTML, SCC) embedded as CEA-608 pop-on CC1 in an AVC or HEVC rung's SEI or an
 * MPEG-2 rung's SCTE-20 user data, as MediaConvert's embedded destination, timed on the timeline an overlay's is on, in
 * place of any the source carries; with `cea708`, upconverted onto CEA-708 service 1 beside it, AVC and HEVC only.
 */
export interface EmbeddedCaptions {
  readonly captions: ReadonlyArray<Caption>
  readonly cea708: boolean
}

/** MediaConvert's HDR to SDR tone mapper: `"preserve-details"` through `tonemap`'s Hable curve, `"vibrant"` through Möbius. */
export type ToneMapper = "preserve-details" | "vibrant"

/**
 * Dolby Vision profile 8.1 generated over an HDR10 HEVC rung, as MediaConvert's Dolby Vision preprocessor at `PROFILE_8_1`
 * and `HDR10_NOMAP`: its L6, the HDR10 static metadata a fallback player keeps, the rung's own mastering display and
 * content light levels (`PASSTHROUGH`), or that mastering display with the stated `maxCll` and `maxFall` in cd/m²
 * (`SPECIFY`).
 */
export type DolbyVision = { readonly l6Mode: "passthrough" } | { readonly l6Mode: "specify"; readonly l6Metadata: { readonly maxCll: number; readonly maxFall: number } }

/**
 * MediaConvert's input filters, at the source's size before scaling: `deblock` (FFmpeg's `deblock`, its weak 4x4 filter),
 * and its advanced input filter, `sharpening` (`cas` at 0.4 for `"low"`, 0.8 for `"high"`) and `addTexture` (`noise`,
 * temporal grain of 4).
 */
export interface InputFilter {
  readonly deblock: boolean
  readonly sharpening: "off" | "low" | "high"
  readonly addTexture: boolean
}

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

/**
 * Where an `mp4` or `mov` file's `moov` goes, as MediaConvert's moov placement: `"progressive-download"` before the media,
 * so a player starts from the file's first bytes (the file is written to a scratch file first, then moved to the host's
 * target with every chunk offset restated); `"normal"` after it, as the muxer writes it, straight to the target.
 */
export type MoovPlacement = "progressive-download" | "normal"

/** Pixels of a picture: `left` and `top` from its top-left corner. */
export interface Rectangle {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** The luminance SDR's reference white is placed at when it is mapped up into HDR, as ITU-R BT.2408 places it. */
export const SDR_REFERENCE_WHITE_NITS = 203

/** Every how many pixels across and down a generated RPU's L1 is measured: the active picture point-sampled to 1/N of each side. */
export const DOLBY_VISION_L1_SUBSAMPLING = 4

/** The colours `colorSpaceConversion` converts a rung's pictures to. */
export type ColorSpaceConversion = "force-709" | "force-601" | "force-hdr10" | "force-hlg" | "force-p3d65-sdr" | "force-p3d65-hdr" | "force-p3dci"

/** A container a video file is written in. */
export type VideoContainer = "mp4" | "mov" | "mkv" | "webm" | "mpegts"

/** A container an audio file is written in: any a video file is, or an audio-only one. */
export type AudioContainer = VideoContainer | "mp3" | "flac" | "wav" | "aiff" | "adts" | "ogg"

const FORMATS = {
  mp4: () => new Mp4OutputFormat(),
  mov: () => new MovOutputFormat(),
  mkv: () => new MkvOutputFormat(),
  webm: () => new WebMOutputFormat(),
  mpegts: () => new MpegTsOutputFormat(),
  mp3: () => new Mp3OutputFormat(),
  flac: () => new FlacOutputFormat(),
  wav: () => new WavOutputFormat(),
  aiff: () => new AiffOutputFormat(),
  adts: () => new AdtsOutputFormat(),
  ogg: () => new OggOutputFormat(),
  mxf: () => new Mp4OutputFormat({ fastStart: "fragmented" })
} satisfies Record<AudioContainer | "mxf", () => OutputFormat>

const MXF_CODECS: ReadonlyArray<string> = ["avc", "prores", "dnxhd", "mpeg2", "pcm-s16", "pcm-s24"]

/** MPEG-2 4:2:2 Profile long-GOP, which MXF carries as XDCAM HD422 (SMPTE RDD 9). */
const xdcamHd422 = (rung: VideoRendition) => rung.codec === "mpeg2" && rung.encoder?.profile === MPEG2_422

/**
 * What a video rung states, whether `encode` writes it or `encodeLive` pushes it: `quality` is a mediabunny `Quality`,
 * `new Quality({ bitrate: 800_000 })` for a bitrate,
 * or `new Quality({ quantizer: 23, maxBitrate: 3_000_000, bufferSize: 3_000_000 })` for a target quality under a ceiling,
 * or `qvbr(7, { maxBitrate: 5_000_000, maxAverageBitrate: null })`, or on a ProRes rung `prores("hq")`, or on an AVC
 * rung `avcIntra(100)`, or on an MPEG-2 rung `d10(50)`, or on a `dnxhd` rung `dnxhd("hq")`;
 * `frameRate` only when it changes the source's. An HDR10 or HLG source stays 10-bit BT.2020 with its transfer and, for
 * HDR10, its mastering display and content light level, unless `dynamicRange` asks for SDR. A Dolby Vision profile 8
 * source stays Dolby Vision on an HEVC rung that neither tone maps, applies a LUT, colour corrects nor interpolates frames.
 *
 * At the source's height, before the picture is scaled, each frame is deinterlaced, then tone mapped, then looked up in
 * the `lut`; the scaled picture is brought to the rung's frame rate, colour corrected, denoised, then sharpened, then the overlays, captions and timecode are drawn over it.
 */
export interface VideoRung {
  readonly type: "video"
  readonly codec: VideoCodec
  readonly height: number
  /**
   * A width of its own, and how the source's picture meets it: stretched to it (`fill`), whole inside it with black bars
   * (`contain`), or covering it with the overflow cropped (`cover`), or as `contain` but never enlarged, a smaller picture
   * centred at its own size in black (`contain-no-upscale`, MediaConvert's FIT_NO_UPSCALE). Without it the width follows
   * the source's aspect.
   */
  readonly size?: { readonly width: number; readonly fit: "fill" | "contain" | "cover" | "contain-no-upscale" }
  /**
   * The rectangle of the source's coded picture the rung is made from, as MediaConvert's input crop: a letterbox, a
   * pillarbox or a region cut out before the picture is scaled, the rung's width following the rectangle's aspect.
   */
  readonly crop?: Rectangle
  /**
   * Where in the rung's picture the scaled picture is placed, as MediaConvert's position: fitted into the rectangle by
   * the rung's fit, the rest of the picture black.
   */
  readonly position?: Rectangle
  readonly quality: Quality | Qvbr | Prores | AvcIntra | D10 | Dnxhd
  readonly frameRate?: number
  readonly frameRateConversion?: FrameRateConversion
  /**
   * Deinterlace the frames the decoder marks interlaced (FFmpeg's `bwdif`, the flag kept through the fork's `toAvFrame`),
   * leaving progressive ones as they are: at the source's height, before the picture is scaled, which would mix the fields' lines.
   */
  readonly deinterlace?: boolean
  /**
   * `"sdr"`: an HDR10 or HLG source tone mapped to 8-bit BT.709, through `zscale` to linear light and `tonemap`'s Hable
   * curve; an SDR source is left as it is.
   */
  readonly dynamicRange?: "sdr"
  /** The curve an HDR picture is tone mapped to SDR by: `"preserve-details"` when left out. */
  readonly toneMapper?: ToneMapper
  /**
   * Where each chroma sample sits, as MediaConvert's chroma positioning: resampled by `zscale`'s `chromal` and stated in
   * the AVC or HEVC VUI's chroma_sample_loc (x264's and x265's `chromaloc`, 1 centre, 2 top left); left out, as the source.
   */
  readonly chromaPosition?: "force-center" | "force-top-left"
  readonly inputFilter?: InputFilter
  /**
   * `"hard"`: 23.976 progressive frames telecined to 29.97 by FFmpeg's `telecine` 2:3 pulldown, the fields woven into the
   * frames coded, as MediaConvert's hard telecine.
   */
  readonly telecine?: "hard"
  readonly embeddedCaptions?: EmbeddedCaptions
  /**
   * The colours every picture is converted to and stated in, as MediaConvert's colour space conversion: `"force-709"` or
   * `"force-601"` SDR (an HDR picture tone mapped as `dynamicRange: "sdr"` does), `"force-p3d65-sdr"` (Display P3, SMPTE
   * EG 432-1, on BT.709's transfer) SDR, `"force-p3d65-hdr"` Display P3 on PQ, `"force-p3dci"` DCI-P3 (SMPTE RP 431-2) on
   * SMPTE ST 428's 2.6 gamma, `"force-hdr10"` or `"force-hlg"` 10-bit
   * BT.2020 (HDR10 and HLG converted into each other through linear light, SDR mapped up with its white at
   * `SDR_REFERENCE_WHITE_NITS`). Left out, the rung states its source's colours and converts any stitched or failed-over
   * input of other colours into them.
   */
  readonly colorSpaceConversion?: ColorSpaceConversion
  /** The mastering display and content light levels an HDR10 rung states, as MediaConvert's HDR10 metadata: left out, an HDR10 source's own. */
  readonly hdr10Metadata?: HdrStaticMetadata
  /**
   * Dolby Vision profile 8.1 written over the rung's HDR10 pictures (BT.2020 PQ, 10-bit) by the fork's
   * `buildDolbyVisionProfile81Rpu`, one RPU per frame through the same `dvvC` and RPU carriage a kept profile 8 source
   * takes: L1 measured from the picture coded, L5 the active area its `position` leaves, L6 as `l6Mode` says, and a scene
   * cut on the first frame and every key frame `keyFrameInterval` places, an encoder's own scene-cut I-frames not being
   * known before the frame is coded. Refused on a source that carries Dolby Vision, which is kept instead.
   */
  readonly dolbyVision?: DolbyVision
  /**
   * Inverse telecine, as MediaConvert's deinterlacer mode: telecined 29.97 or 59.94 interlaced film returned to its
   * progressive 23.976 or 47.952 frames by FFmpeg's `fieldmatch` and `decimate`, every fifth frame dropped, at the
   * source's height before the picture is scaled.
   */
  readonly inverseTelecine?: true
  /** A 3D LUT, a `.cube` file's bytes, applied through FFmpeg's `lut3d` with tetrahedral interpolation. */
  readonly lut?: Uint8Array
  readonly colorCorrector?: ColorCorrector
  readonly noiseReducer?: NoiseReducer
  /**
   * Sharpening of the scaled picture's luma, from 0 (`cas`'s least, which still sharpens) to 1, through FFmpeg's
   * contrast adaptive sharpening (`cas`), as a commercial encoder's sharpening filter; left out, none. It adds edge
   * contrast the source does not hold, which `vmaf_v0.6.1` rewards far more than its `neg` model or PSNR do. Its chroma is
   * left as it is, so its colours stay the source's.
   */
  readonly sharpen?: number
  /** Drawn in order, each over the last. */
  readonly overlays?: ReadonlyArray<ImageOverlay>
  /** Drawn in order over the overlays. */
  readonly motionOverlays?: ReadonlyArray<MotionOverlay>
  readonly burnIn?: BurnIn
  readonly timecodeBurnIn?: TimecodeBurnIn
  /**
   * The timecode written with the rung's first frame, as MediaConvert's timecode insertion, from `timecodeBurnIn`'s `start`
   * vocabulary: a `tmcd` track in `mp4` and `mov`, and in `mpegts` an AVC pic_timing or HEVC time_code SEI on every frame, counted at the rung's frame rate.
   */
  readonly timecode?: string
  /** The SMPTE ST 2016-1 active format description stated in every frame's SEI, as MediaConvert's fixed AFD signaling: AVC and HEVC. */
  readonly afd?: Afd
  /**
   * The encoder's own controls for this rung: `profile`, `level` (decimal, `4.1`), `preset`, `tune`, `maxBFrames`,
   * `closedGop`, `interlaced` (`tff` or `bff` fields, as MediaConvert's interlace mode: AVC), `nalHrd` (`cbr` or `vbr`, the
   * SPS's HRD of the quality's `bufferSize` under its `maxBitrate` or `bitrateMode: "constant"`, `cbr` padded with filler under `bitrateMode: "constant"`: AVC and HEVC) and
   * `options` passed to the codec context. A control the encoder cannot honour rejects the encode.
   * Passes are `twoPass`'s.
   */
  readonly encoder?: Omit<VideoEncoderControls, "pass">
}

/** One video rung of an ABR ladder `encode` writes, a file of its own. */
export interface VideoRendition extends VideoRung {
  /** The rung's file, a one-track `mp4` when left out: `mov` for ProRes and DNxHD, `webm` or `mkv` for VP9 and AV1, `mpegts` for broadcast. */
  readonly container?: VideoContainer
  /** An `mp4` or `mov` file's `MoovPlacement`: `"progressive-download"` when left out, as MediaConvert's default. */
  readonly moovPlacement?: MoovPlacement
  /** An `mpegts` file's PID for its inputs' SCTE-35 passed through: `TS_SCTE35_PID`. */
  readonly scte35Pid?: number
  /** An `mpegts` file's subtitle streams, each on its own PID. */
  readonly subtitleStreams?: ReadonlyArray<SubtitleStream>
  /** An `mpegts` file's `M2tsSettings`: left out, `M2TS_DEFAULTS`. */
  readonly m2ts?: M2tsSettings
  /**
   * Encode the rung in two passes: `encode` first runs the same pictures through a first pass that only measures
   * them, then spends the bitrate where it found it was needed. Only a bitrate `quality` has anything to gain, so a
   * rung of another refuses it.
   */
  readonly twoPass?: true
}

/**
 * One audio rendition, written to a file of its own so the origin serves it demuxed; `numberOfChannels` and `sampleRate`
 * only when they change the source's. PCM (`pcm-s16`, `pcm-s24`, and big-endian `pcm-s16be`, `pcm-s24be`, MediaConvert's
 * AIFF in an `aiff` file) and FLAC are lossless, so their `quality` is unread.
 */
export interface AudioRendition {
  readonly type: "audio"
  readonly codec: "aac" | "opus" | "ac3" | "eac3" | "mp2" | "mp3" | "flac" | "pcm-s16" | "pcm-s24" | "pcm-s16be" | "pcm-s24be"
  readonly quality: Quality
  readonly numberOfChannels?: number
  readonly sampleRate?: number
  /**
   * A channel mapping matrix, as MediaConvert's remix settings: one row per output channel, each the linear gain of every
   * input channel in it (MediaConvert's levels in dB are `20 * log10` of these), `BS775_DOWNMIX` for 5.1 to stereo. It
   * decides the channel count, so it is not stated beside `numberOfChannels`.
   */
  readonly remix?: ReadonlyArray<ReadonlyArray<number>>
  /**
   * The input's audio tracks the rendition is made from, as MediaConvert's audio selectors: their channels in order are
   * what `remix` and `numberOfChannels` mix, so an MXF's mono tracks make one stereo rendition. Left out, the primary
   * track. A clip whose input has no track a selection names is silence.
   */
  readonly tracks?: ReadonlyArray<AudioTrackSelection>
  /** The rendition's file, a one-track `mp4` when left out. */
  readonly container?: AudioContainer
  /** An `mpegts` file's PID for its inputs' SCTE-35 passed through: `TS_SCTE35_PID`. */
  readonly scte35Pid?: number
  /** An `mpegts` file's `M2tsSettings`: left out, `M2TS_DEFAULTS`. */
  readonly m2ts?: M2tsSettings
  /** An `mp4` or `mov` file's `MoovPlacement`: `"progressive-download"` when left out. */
  readonly moovPlacement?: MoovPlacement
  /**
   * Loudness normalisation, as MediaConvert's (ITU-R BS.1770-4, correcting the audio): the rendition's own sound,
   * from the tracks it selects, remixed and clipped as it is encoded, measured whole, brought to `target` LUFS
   * (`EBU_R128`, `ATSC_A85`) by one gain, and its true peaks limited under `truePeak` dBTP (`EBU_R128_TRUE_PEAK`,
   * `ATSC_A85_TRUE_PEAK`).
   */
  readonly loudness?: { readonly target: number; readonly truePeak: number }
  /** The ISO 639-2 language (`eng`) its track states, as MediaConvert's language code: left out, its source track's own. */
  readonly language?: string
  /** Audio description, its track's disposition visually impaired: in MPEG-TS the ISO 639 descriptor's audio_type 0x03, in HLS `CHARACTERISTICS="public.accessibility.describes-video"`. */
  readonly describesVideo?: true
}

/** The disposition of an audio track that describes the video. @internal */
export const describedOf = (rendition: Pick<AudioRendition, "describesVideo">): AudioTrackMetadata => (rendition.describesVideo === true ? { disposition: { visuallyImpaired: true } } : {})

/** The input's primary audio track: its default one, else its first. */
export const PRIMARY_AUDIO = "primary" as const

/**
 * One audio track of an input: `PRIMARY_AUDIO`; by `index`, from 0, among its audio tracks; by an MPEG-TS input's
 * elementary `pid`; or by ISO 639-2 `language` (`spa`), else what `otherwise` selects, as MediaLive's loose language
 * selection falls back. A track's language is what the fork reads, which an MPEG-TS input's PMT does not yet give it.
 */
export type AudioTrackSelection =
  | typeof PRIMARY_AUDIO
  | { readonly index: number }
  | { readonly pid: number }
  | { readonly language: string; readonly otherwise: AudioTrackSelection }
  | ExternalAudio

/**
 * An audio track of another file, as MediaConvert's external audio file: the track `track` selects of `source`, read on
 * its input's own timeline, so each clip of the input plays the same seconds of it. `encode`'s alone.
 */
export interface ExternalAudio {
  readonly source: Source
  readonly track: AudioTrackSelection
}

/**
 * One audio rendition per audio track of `source`, as MediaConvert's dynamic audio selectors: `rendition` with the
 * track selected by its index and stated in its own language.
 *
 * @example
 * const audio = await audioRenditionsOf(new FilePathSource("movie.mxf"), { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) })
 */
export const audioRenditionsOf = async <R extends Omit<AudioRendition, "tracks" | "language">>(source: Source, rendition: R): Promise<ReadonlyArray<R & Pick<AudioRendition, "tracks" | "language">>> => {
  using input = new Input({ source, formats: ALL_FORMATS })
  return Promise.all((await input.getAudioTracks()).map(async (track, index) => ({ ...rendition, tracks: [{ index }], language: await track.getLanguageCode() })))
}

/** ITU-R BS.775's 5.1 to stereo downmix as a `remix`, over FFmpeg's 5.1 order (L, R, C, LFE, Ls, Rs): the LFE dropped, the centre and surrounds at -3 dB. */
export const BS775_DOWNMIX = [
  [1, 0, Math.SQRT1_2, 0, Math.SQRT1_2, 0],
  [0, 1, Math.SQRT1_2, 0, 0, Math.SQRT1_2]
] as const

export type Rendition = VideoRendition | AudioRendition

/**
 * Video and audio muxed into one file of `container`, as a mezzanine or broadcast file is, where the ABR ladder's
 * renditions are a track per file for the packager: the video encoded as a rung of the same decode, each audio as an
 * audio rendition, in order.
 */
export interface MuxedRendition {
  readonly type: "muxed"
  readonly container: VideoContainer
  readonly video: Omit<VideoRendition, "container" | "moovPlacement" | "scte35Pid" | "subtitleStreams" | "m2ts">
  readonly audio: ReadonlyArray<Omit<AudioRendition, "container" | "moovPlacement" | "scte35Pid" | "m2ts">>
  /** An `mp4` or `mov` file's `MoovPlacement`: `"progressive-download"` when left out. */
  readonly moovPlacement?: MoovPlacement
  /**
   * An `mpegts` file's PID for its inputs' SCTE-35 passed through, as MediaConvert's SCTE-35 passthrough: each
   * splice_info_section of an MPEG-TS input, its splice time moved onto the output's timeline by its `pts_adjustment`,
   * written `SCTE35_PREROLL_SECONDS` before it; `TS_SCTE35_PID`.
   */
  readonly scte35Pid?: number
  /** An `mpegts` file's subtitle streams, each on its own PID. */
  readonly subtitleStreams?: ReadonlyArray<SubtitleStream>
  /** An `mpegts` file's `M2tsSettings`: left out, `M2TS_DEFAULTS`. */
  readonly m2ts?: M2tsSettings
}

/**
 * Video and audio muxed into MXF OP1a, the operational pattern broadcast delivery (AS-11 among it) is written against,
 * through `@mediabunny/server`'s `MxfTarget`, then copied whole to the host's `Target`. The video is all-intra,
 * `avcIntra(class)`, ProRes or VC-3 (`dnxhd(profile)`), or XDCAM HD422 (an `mpeg2` rung of `MPEG2_422`, long GOP); the audio PCM (`pcm-s24` or `pcm-s16`), each channel of each audio rendition a mono track
 * of its own, as AS-11 requires: a stereo rendition two tracks, a `remix` one track per row. A `d10(rate)` rung is
 * written in the D-10 mapping (SMPTE 386M) instead, its one audio rendition one AES3 track of 4 channels, or of 8 where it has 8. `startTimecode` is the first
 * frame's `hh:mm:ss:ff` (`;ff` for drop frame), the file's timecode track.
 */
export interface MxfRendition {
  readonly type: "muxed"
  readonly container: "mxf"
  readonly video: Omit<VideoRendition, "container" | "moovPlacement" | "scte35Pid" | "subtitleStreams" | "m2ts">
  readonly audio: ReadonlyArray<Omit<AudioRendition, "container" | "numberOfChannels" | "moovPlacement" | "scte35Pid" | "m2ts">>
  readonly startTimecode: string
}

/**
 * Captions written into an `mpegts` file as a teletext subtitle page (EN 300 706, EN 300 472), as MediaConvert's
 * teletext destination: `page` as a viewer keys it (100 to 899, `888`), its `language` (ISO 639-2) in the PMT's teletext_descriptor.
 */
export interface TeletextStream {
  readonly type: "teletext"
  readonly pid: number
  readonly page: number
  readonly language: string
  readonly captions: ReadonlyArray<Caption>
}

/**
 * Captions written into an `mpegts` file as DVB subtitles (EN 300 743), as MediaConvert's DVB-Sub destination: each
 * drawn as a burn-in draws it, on a `displayWidth` by `displayHeight` display, into a bitmap of at most 15 colours,
 * on `compositionPage`, its `language` (ISO 639-2) in the PMT's subtitling_descriptor.
 */
export interface DvbSubStream extends Omit<BurnIn, "captions"> {
  readonly type: "dvb-sub"
  readonly pid: number
  readonly compositionPage: number
  readonly language: string
  readonly displayWidth: number
  readonly displayHeight: number
  readonly captions: ReadonlyArray<Caption>
}

export type SubtitleStream = TeletextStream | DvbSubStream

/** MediaConvert's and MediaLive's constant-bit-rate off: the transport stream written as its media supplies it. */
export const VBR = null

/** No DVB SDT written. */
export const NO_SDT = null

/** No DVB TDT or TOT written. */
export const NO_TDT = null

/** No DVB NIT written. */
export const NO_NIT = null

/** EN 300 468's longest repeat of the TDT and TOT, in seconds. */
export const TDT_INTERVAL = 25

/** EN 300 468's longest repeat of the NIT, in seconds. */
export const NIT_INTERVAL = 10

/** A country region's civil time for a TOT's local_time_offset_descriptor: its offset now and the next one, in minutes ahead of UTC. */
export interface DvbTimeOffset {
  readonly country: string
  readonly regionId: number
  readonly offsetMinutes: number
  readonly nextChange: Date
  readonly nextOffsetMinutes: number
}

/**
 * The DVB time tables on PID 0x14, as MediaConvert's DvbTdtSettings: a TDT every `interval` seconds of the UTC time
 * `clock` states, and a TOT beside it where `regions` names any.
 */
export interface DvbTime {
  readonly clock: Clock
  readonly interval: number
  readonly regions: ReadonlyArray<DvbTimeOffset>
}

/**
 * The DVB NIT on PID 0x10, as MediaConvert's DvbNitSettings: `id` and `name` (a network_name_descriptor) every
 * `interval` seconds, this transport stream listed with each of `transportDescriptors`, whole descriptors such as a
 * terrestrial delivery system's.
 */
export interface DvbNetwork {
  readonly id: number
  readonly name: string
  readonly interval: number
  readonly transportDescriptors: ReadonlyArray<Uint8Array>
}

/**
 * A broadcast transport stream's multiplex, as MediaConvert's and MediaLive's M2tsSettings: `muxRate` bits per second at
 * constant bit rate, null packets (PID 0x1FFF) filling what the media leaves and every PCR stamped from its byte position,
 * or `VBR`; the PAT, PMT and PCR repeated every `patInterval`, `pmtInterval` and `pcrInterval` seconds; the PAT's
 * `transportStreamId` and `programNumber`; `service`, the SDT's service and provider name on PID 0x11, or `NO_SDT`; and
 * AAC's `aacFraming`, as MediaLive's AAC raw format: `adts` (stream type 0x0F) or `latm` (LOAS/LATM, stream type 0x11,
 * DVB's), its StreamMuxConfig repeated every `latmConfigInterval` frames; `dvbTime` or `NO_TDT`; `network` or `NO_NIT`.
 */
export interface M2tsSettings {
  readonly aacFraming: "adts" | "latm"
  readonly latmConfigInterval: number
  readonly muxRate: number | typeof VBR
  readonly patInterval: number
  readonly pmtInterval: number
  readonly pcrInterval: number
  readonly transportStreamId: number
  readonly programNumber: number
  readonly service: { readonly name: string; readonly provider: string } | typeof NO_SDT
  readonly dvbTime: DvbTime | typeof NO_TDT
  readonly network: DvbNetwork | typeof NO_NIT
}

/** A variable-bit-rate stream with no SDT, TDT or NIT, its PAT and PMT every 100 ms, its PCR every 40 ms and its AAC in ADTS, as MediaLive's defaults. */
export const M2TS_DEFAULTS: M2tsSettings = { aacFraming: "adts", latmConfigInterval: 1, muxRate: VBR, patInterval: 0.1, pmtInterval: 0.1, pcrInterval: 0.04, transportStreamId: 1, programNumber: 1, service: NO_SDT, dvbTime: NO_TDT, network: NO_NIT }

/** `settings` as the fork's MPEG-TS options. @internal */
export const m2tsOptionsOf = ({ muxRate, service, dvbTime, network, ...rest }: M2tsSettings): MpegTsOutputFormatOptions => {
  const options: MpegTsOutputFormatOptions = rest
  if (muxRate !== VBR) options.muxRate = muxRate
  if (service !== NO_SDT) options.service = service
  if (dvbTime !== NO_TDT) options.dvbTime = { now: () => new Date(dvbTime.clock.now()), interval: dvbTime.interval, regions: [...dvbTime.regions] }
  if (network !== NO_NIT) options.network = { ...network, transportDescriptors: [...network.transportDescriptors] }
  return options
}

/** The PID an MPEG-TS rendition carries SCTE-35 on, as MediaConvert's default (500). */
export const TS_SCTE35_PID = 500

/** Seconds before its splice time a passed-through SCTE-35 section is written, SCTE 67's least announcement of a splice. */
export const SCTE35_PREROLL_SECONDS = 4

/** The start timecode broadcast delivery puts the programme's first frame at: AS-11 UK DPP's 10:00:00:00. */
export const MXF_START_TIMECODE = "10:00:00:00"

/** Seconds of the source every rendition is cut to. */
export interface Span {
  readonly start: number
  readonly end: number
}

/** A clip of a whole input, from its first frame to its last. */
export const WHOLE: Span = { start: 0, end: Infinity }

/**
 * An input of a stitched encode, as MediaConvert's inputs with their input clippings: its `clips`, seconds of its own
 * timeline (`timecodeSeconds` reads a timecode), played in order, each cut to the input's own start and end.
 */
export interface EncodeInput {
  readonly source: Source
  readonly clips: ReadonlyArray<Span>
  /**
   * The colours its video is in, as MediaConvert's input colour space: `"force"` over what the input states, for a
   * mis-tagged source; `"fallback"` only where it states none of its primaries, transfer and matrix.
   */
  readonly colorSpace?: { readonly usage: "force" | "fallback"; readonly colorSpace: VideoColorSpaceInit }
  /** The picture an input with no video plays under its audio, as MediaConvert's video generator. */
  readonly videoGenerator?: VideoGenerator
  /**
   * `"black"`: the clip runs to where its audio ends, black frames after its video, as MediaConvert's pad video; left
   * out, a clip ends with its video.
   */
  readonly padVideo?: "black"
}

/** Frames of `image`, black of a `width` by `height` picture or a PNG held, `frameRate` a second. */
export interface VideoGenerator {
  readonly frameRate: number
  readonly image: Uint8Array | { readonly width: number; readonly height: number }
}

/**
 * Slow PAL, as MediaConvert's: 23.976 or 24 frame-a-second film played at 25, each frame kept and shown 4% sooner, the
 * audio sped up with it, its pitch kept (`"pitch-corrected"`, FFmpeg's `atempo`) or raised with it (`"resampled"`).
 */
export interface SlowPal {
  readonly audio: "pitch-corrected" | "resampled"
}

export interface EncodeOptions<R extends Rendition | MuxedRendition | MxfRendition> {
  /** A source encoded whole, or inputs played one after another on one output timeline, each its clips in order. */
  readonly source: Source | ReadonlyArray<EncodeInput>
  readonly renditions: ReadonlyArray<R>
  /** Seconds between key frames: the segment length the origin will cut, since it cuts only at key frames. */
  readonly keyFrameInterval: number
  /** Where a rendition's file is written: the host's disk, bucket or memory. */
  readonly targetOf: (rendition: R) => Target
  /** `REPRODUCIBLE` for the same bytes on every run. */
  readonly hardwareAcceleration: HardwareAcceleration
  /**
   * Every rendition cut to the same whole number of key-frame intervals from the same start, the output's length
   * rounded to the nearest (at least one): audio trimmed or padded with silence at the end, the last video frame held.
   * What an ad spliced into a live stream needs, one segment per segment it replaces; `false` keeps the output's length.
   */
  readonly wholeIntervals: boolean
  /** Every rendition played at 25 frames a second from a film-rate source. */
  readonly slowPal?: SlowPal
  /**
   * A PNG every video rendition shows, and silence every audio one plays, from each splice out an MPEG-TS input's
   * SCTE-35 signals to its return (its break's duration, or the splice in that ends it), as MediaConvert's avail blanking.
   */
  readonly availBlanking?: Uint8Array
  /**
   * An ESAM Signal Processing Notification's splices, as MediaConvert's ESAM settings: written into every `scte35Pid` beside
   * the inputs' own and blanked by `availBlanking` as theirs are, each moved by `adAvailOffsetMs` (`esamSplicesOf`).
   */
  readonly esam?: { readonly signalProcessingNotification: string; readonly adAvailOffsetMs: number }
  readonly signal: AbortSignal
}

/**
 * The seconds from `start` that `wholeIntervals` cuts a source ending at `end` to: its length rounded to the nearest
 * whole `interval`, at least one, counted to 12 significant digits so a length summed from clips rounds as its decimal does.
 */
export const spanOf = (start: number, end: number, interval: number): Span =>
  ({ start, end: start + Math.max(1, Math.round(Number(((end - start) / interval).toPrecision(12)))) * interval })

/**
 * The seconds a SMPTE timecode is into a source at `frameRate`: `HH:MM:SS:FF`, or `HH:MM:SS;FF` drop-frame at 29.97 or
 * 59.94, whose frame numbers skip 2 or 4 at each minute but every tenth.
 */
export const timecodeSeconds = (timecode: string, frameRate: number) => framesOfTimecode(timecode, frameRate) / frameRate

/** @internal */
export interface Clip {
  readonly input: Input
  readonly colorSpace: EncodeInput["colorSpace"]
  readonly start: number
  readonly end: number
  /** Where the clip starts on the output timeline. */
  readonly offset: number
  /** Seconds of the input each second of the output plays: slow PAL's 25 over the film's rate, else 1. */
  readonly speed: number
  /** What its playback slows the audio by, under slow PAL. */
  readonly slowPal: SlowPal | undefined
  readonly generator: VideoGenerator | undefined
  readonly padVideo: boolean
}

/** Seconds of the output timeline `clip` plays for. @internal */
export const playedOf = (clip: Pick<Clip, "start" | "end" | "speed">) => (clip.end - clip.start) / clip.speed

const PADDED = 1e-3

/** Frame rates slow PAL plays at 25. */
const FILM_RATES = [24000 / 1001, 24]

/** Copies of `sample` from where it ends until `end`, one per its duration. */
const heldAfter = (sample: VideoSample, end: number): ReadonlyArray<VideoSample> => {
  const from = sample.timestamp + sample.duration
  if (from >= end - PADDED) return []
  const step = sample.duration > 0 ? sample.duration : end - from
  return Array.from({ length: Math.ceil((end - from) / step - PADDED) }, (_, at) => {
    const copy = sample.clone()
    copy.setTimestamp(from + at * step)
    copy.setDuration(Math.min(step, end - from - at * step))
    copy.setClosedCaptions(null)
    return copy
  })
}

type Read = Pick<EncodeInput, "clips" | "colorSpace" | "videoGenerator" | "padVideo"> & { readonly input: Input }

const speedOf = async (input: Input, generator: VideoGenerator | undefined, slowPal: SlowPal | undefined, at: number) => {
  if (slowPal === undefined) return 1
  const video = await input.getPrimaryVideoTrack()
  const rate = video === null ? generator?.frameRate : (await video.computePacketStats(Infinity)).averagePacketRate
  const film = FILM_RATES.find((each) => rate !== undefined && Math.abs(each - rate) < 0.01)
  if (film === undefined) throw new Error(`slow PAL plays film at 25 frames a second: input ${at} runs at ${rate}`)
  return 25 / film
}

const clipsOf = async (inputs: ReadonlyArray<Read>, slowPal: SlowPal | undefined): Promise<ReadonlyArray<Clip>> => {
  if (inputs.length === 0) throw new Error("the source states no inputs")
  const clips: Array<Clip> = []
  let offset = 0
  for (const [at, { clips: spans, colorSpace, input, padVideo, videoGenerator }] of inputs.entries()) {
    const video = await input.getPrimaryVideoTrack()
    const audio = await input.getPrimaryAudioTrack()
    if (video !== null && videoGenerator !== undefined) throw new Error(`input ${at} has video of its own: a videoGenerator plays under an input without`)
    const leads = [padVideo === "black" || video === null ? audio : null, video].filter((track) => track !== null)
    if (leads.length === 0) throw new Error(`input ${at} has no video or audio track`)
    const first = Math.min(...(await Promise.all(leads.map((track) => track.getFirstTimestamp()))))
    const last = Math.max(...(await Promise.all(leads.map((track) => track.computeDuration()))))
    if (spans.length === 0) throw new Error(`input ${at} states no clips: WHOLE is its whole`)
    const speed = await speedOf(input, videoGenerator, slowPal, at)
    for (const span of spans) {
      const [start, end] = [Math.max(span.start, first), Math.min(span.end, last)]
      if (end <= start) throw new Error(`the clip ${span.start}–${span.end} s of input ${at} holds nothing of it, which runs ${first}–${last} s`)
      clips.push({ input, colorSpace, start, end, offset, speed, slowPal, generator: videoGenerator, padVideo: padVideo === "black" })
      offset += (end - start) / speed
    }
  }
  return clips
}

const conformed = (clips: ReadonlyArray<Clip>, interval: number): ReadonlyArray<Clip> => {
  const last = clips.at(-1)!
  const { end } = spanOf(0, last.offset + playedOf(last), interval)
  const kept = clips.filter(({ offset }) => offset < end - PADDED)
  return kept.map((clip, at) => {
    const cut = clip.start + (end - clip.offset) * clip.speed
    return { ...clip, end: at === kept.length - 1 ? cut : Math.min(clip.end, cut) }
  })
}

/** A splice_info_section on the output timeline: `time` its splice's, the section restamped to say so. */
interface Cued {
  readonly section: Uint8Array
  readonly time: number
}

const SCANNED_BYTES = 188 * 4096

/** Every distinct splice_info_section an MPEG-TS input carries that states a splice time, at that time on its own timeline. */
const sectionsOf = async (input: Input) => {
  if (!((await input.getFormat()) instanceof MpegTsInputFormat)) return []
  const size = await input.source.getSize()
  const seen = new Set<string>()
  const found: Array<{ readonly section: Uint8Array; readonly time: number; readonly ptsAdjustment: number }> = []
  let tail: Uint8Array = new Uint8Array(0)
  for (let start = 0; start < size; start += SCANNED_BYTES) {
    const bytes = await input.source.readRange(start, Math.min(size, start + SCANNED_BYTES))
    if (bytes === null) break
    const scanned = concat(tail, bytes)
    tail = scanned.subarray(Math.max(0, scanned.length - SCANNED_BYTES))
    for (const { ptsAdjustment, section, time } of readScte35Sections(scanned)) {
      const key = hexOf(section)
      if (time === null || seen.has(key)) continue
      seen.add(key)
      found.push({ section, time: unwrapped(time), ptsAdjustment })
    }
  }
  return found
}

/** The SCTE-35 the clips' MPEG-TS inputs carry inside them, each moved onto the output's timeline, in splice order. */
const cuesOf = async (clips: ReadonlyArray<Clip>): Promise<ReadonlyArray<Cued>> => {
  const read = new Map<Input, Awaited<ReturnType<typeof sectionsOf>>>()
  const cues: Array<Cued> = []
  for (const clip of clips) {
    if (!read.has(clip.input)) read.set(clip.input, await sectionsOf(clip.input))
    for (const { ptsAdjustment, section, time } of read.get(clip.input)!) {
      if (time < clip.start || time >= clip.end) continue
      const at = (time - clip.start) / clip.speed + clip.offset
      cues.push({ section: withPtsAdjustment(section, (((ptsAdjustment + ticks(at - time)) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP), time: at })
    }
  }
  return cues.toSorted((a, b) => a.time - b.time)
}

/** The breaks `cues` signal: from each splice out for its duration, or to the splice in after it, or to the end. */
const blanksOf = (cues: ReadonlyArray<Cued>): ReadonlyArray<Span> => {
  const blanks: Array<{ start: number; end: number }> = []
  for (const { section, time } of cues) {
    const cue = decodeCue(section)
    if (cue?.out === false) for (const blank of blanks) blank.end = Math.min(blank.end, Math.max(blank.start, time))
    if (cue?.out === true) blanks.push({ start: time, end: cue.duration === null ? Infinity : time + cue.duration / TICKS_PER_SECOND })
  }
  return blanks
}

/** A section or PES an MPEG-TS file carries beside its tracks, written once the encode reaches `due` on the output timeline. */
interface Extra {
  readonly due: number
  readonly write: (output: Output) => Promise<void>
}

const SUBTITLE_STREAM_TYPE = 0x06

/** The private streams a file's subtitle streams declare in its PMT, and their PES. */
const subtitlesOf = async (streams: ReadonlyArray<SubtitleStream>) => {
  const declared = streams.map((stream) => ({
    pid: stream.pid,
    streamType: SUBTITLE_STREAM_TYPE,
    descriptors: [stream.type === "teletext"
      ? teletextDescriptorOf([{ language: stream.language, type: TELETEXT_SUBTITLE_PAGE, page: stream.page }])
      : subtitlingDescriptorOf([{ language: stream.language, type: DVB_SUBTITLES_NO_ASPECT, compositionPageId: stream.compositionPage, ancillaryPageId: stream.compositionPage }])]
  }))
  const extras: Array<Extra> = []
  for (const stream of streams) {
    for (const { data, time } of await subtitlePesOf(stream)) extras.push({ due: time, write: async (output) => addPrivatePesPayload(output, { pid: stream.pid, time, data }) })
  }
  return { declared, extras }
}

/** Teletext's page type for a subtitle page (EN 300 468 6.2.43). */
const TELETEXT_SUBTITLE_PAGE = 2

/** DVB subtitles of no stated aspect ratio (EN 300 468 Table 26). */
const DVB_SUBTITLES_NO_ASPECT = 0x10

const subtitlePesOf = async (stream: SubtitleStream) => {
  if (stream.type === "teletext") return teletextPesOf(stream.captions.map((caption) => ({ start: caption.start / 1000, end: caption.end / 1000, lines: textOf(caption).split("\n") })), stream.page, stream.language)
  const bitmaps = []
  for (const caption of stream.captions) {
    const drawn = await drawnTextOf(stream, textOf(caption), stream.displayWidth, stream.displayHeight)
    if (drawn !== undefined) bitmaps.push({ ...drawn, start: caption.start / 1000, end: caption.end / 1000 })
  }
  return dvbSubtitlePesOf(bitmaps, { compositionPage: stream.compositionPage, displayWidth: stream.displayWidth, displayHeight: stream.displayHeight })
}

const blanked = (blanks: ReadonlyArray<Span>, at: number) => blanks.some(({ end, start }) => at >= start - PADDED && at < end - PADDED)

interface Written {
  readonly format: () => OutputFormat
  /** What its file carries beside its tracks: its inputs' SCTE-35 and its subtitle streams' PES, each written once the encode reaches `due`. */
  readonly extras: ReadonlyArray<Extra>
  readonly target: Target
  readonly video: { readonly rendition: VideoRendition; readonly pass: EncoderPass | undefined } | undefined
  readonly audio: ReadonlyArray<AudioRendition>
  readonly mono: boolean
}

type Looks = ReturnType<typeof looksOf>

/** The format and language a selection's sound is made at: those of the first clip whose input has every track it names. */
const sourceIds = new WeakMap<Source, number>()
let sourcesSeen = 0

/** What a selection of tracks reads, as a key: an external file's source by its identity, every other selection by its value. */
const selectionKeyOf = (selections: ReadonlyArray<AudioTrackSelection>) => JSON.stringify(selections.map(keyedOf))

const keyedOf = (selection: AudioTrackSelection): string => {
  if (selection === PRIMARY_AUDIO || "index" in selection || "pid" in selection) return JSON.stringify(selection)
  if ("otherwise" in selection) return `${selection.language}|${keyedOf(selection.otherwise)}`
  const id = sourceIds.get(selection.source) ?? sourcesSeen++
  sourceIds.set(selection.source, id)
  return `${id}:${keyedOf(selection.track)}`
}

const soundSourceOf = async (clips: ReadonlyArray<Clip>, selections: ReadonlyArray<AudioTrackSelection>) => {
  for (const { input } of new Set(clips)) {
    const selected = await selectedOf(input, selections)
    if (selected !== undefined) return { format: selected.format, language: await selected.tracks[0]!.getLanguageCode() }
  }
  throw new Error(`cannot encode the audio rendition: no input has the audio track ${selections.map(keyedOf).join(" and ")}`)
}

/** Black of `width` by `height`, 8-bit 4:2:0 BT.709, from `timestamp` for `duration`. */
const blackOf = (width: number, height: number, timestamp: number, duration: number) =>
  new VideoSample(new Uint8Array((width * height * 3) / 2).fill(16, 0, width * height).fill(128, width * height), { format: "I420", codedWidth: width, codedHeight: height, timestamp, duration, colorSpace: BT709 })

/** `generator`'s pictures from `from` to `to` of the output timeline, at its frame rate played at `speed`. */
const generated = async function*(generator: VideoGenerator, still: VideoSample | undefined, from: number, to: number, speed: number) {
  const step = 1 / (generator.frameRate * speed)
  for (let at = from; at < to - PADDED; at += step) {
    const duration = Math.min(step, to - at)
    if (still === undefined) {
      if (!(generator.image instanceof Uint8Array)) yield blackOf(generator.image.width, generator.image.height, at, duration)
      continue
    }
    const copy = still.clone()
    copy.setTimestamp(at)
    copy.setDuration(duration)
    yield copy
  }
}

const videoTrackOf = async (input: Input) => {
  const track = await input.getPrimaryVideoTrack()
  if (track === null) throw new Error("cannot encode the video rendition: no video track")
  if (!(await track.canDecode())) throw new Error("cannot encode the video rendition: undecodable_source_codec")
  return track
}

/** The colours a picture of `clip`'s input is in: its own, or those the input is stated in. */
const colourOf = (clip: Pick<Clip, "colorSpace">, own: VideoColorSpaceInit): VideoColorSpaceInit => {
  if (clip.colorSpace === undefined) return own
  if (clip.colorSpace.usage === "fallback" && (own.primaries || own.transfer || own.matrix)) return own
  return clip.colorSpace.colorSpace
}

/** The picture a ladder is built for, from the first clip's: its input's video, or what its generator plays, at the rate its speed plays it. */
const pictureOf = async (clip: Clip): Promise<{ readonly source: RungSource; readonly language: string; readonly timecode: string }> => {
  const { generator, speed } = clip
  if (generator !== undefined) {
    const { image } = generator
    using still = image instanceof Uint8Array ? await stillOf(image) : undefined
    const [width, height] = image instanceof Uint8Array ? [still!.displayWidth, still!.displayHeight] : [image.width, image.height]
    return { source: { aspect: width / height, displayHeight: height, pixelAspect: 1, colorSpace: colourOf(clip, BT709), config: null, frameRate: generator.frameRate * speed }, language: "und", timecode: ZERO_BASED_TIMECODE }
  }
  const track = await videoTrackOf(clip.input)
  const [displayWidth, displayHeight, codedWidth, codedHeight] = [await track.getDisplayWidth(), await track.getDisplayHeight(), await track.getCodedWidth(), await track.getCodedHeight()]
  return {
    source: {
      aspect: displayWidth / displayHeight,
      displayHeight,
      pixelAspect: displayWidth / displayHeight / (codedWidth / codedHeight),
      colorSpace: colourOf(clip, await track.getColorSpace()),
      config: await track.getDecoderConfig(),
      frameRate: (await track.computePacketStats(Infinity)).averagePacketRate * speed
    },
    language: await track.getLanguageCode(),
    timecode: await track.getStartTimecode().then((start) => (start === null ? ZERO_BASED_TIMECODE : formatTimecode(start)))
  }
}

/** The picture shown in place of each one a break blanks. */
interface Blanking {
  readonly still: VideoSample
  readonly blanks: ReadonlyArray<Span>
}

const decodeVideo = async (clips: ReadonlyArray<Clip>, looks: Looks, paced: (seconds: number) => Promise<void>, blanking: Blanking | undefined, options: Pick<EncodeOptions<Rendition>, "hardwareAcceleration" | "signal">) => {
  const present = async (clip: Clip, picture: VideoSample) => {
    if (blanking === undefined || !blanked(blanking.blanks, picture.timestamp)) return looks.show(picture, colourOf(clip, picture.colorSpace))
    using still = blanking.still.clone()
    still.setTimestamp(picture.timestamp)
    still.setDuration(picture.duration)
    await looks.show(still, BT709)
  }
  const show = async (clip: Clip, pictures: Iterable<VideoSample> | AsyncIterable<VideoSample>) => {
    for await (const picture of pictures) {
      using held = picture
      options.signal.throwIfAborted()
      await paced(held.timestamp)
      await present(clip, held)
    }
  }
  for (const clip of clips) {
    const end = clip.offset + playedOf(clip)
    const { generator } = clip
    if (generator !== undefined) {
      using still = generator.image instanceof Uint8Array ? await stillOf(generator.image) : undefined
      await show(clip, generated(generator, still, clip.offset, end, clip.speed))
      continue
    }
    const track = await videoTrackOf(clip.input)
    let last: VideoSample | undefined
    try {
      for await (const sample of new VideoSampleSink(track, { hardwareAcceleration: options.hardwareAcceleration }).samples(clip.start, clip.end)) {
        const from = Math.max(clip.start, sample.timestamp)
        const to = Math.min(clip.end, sample.timestamp + sample.duration)
        if (from >= to) {
          sample.close()
          continue
        }
        last?.close()
        last = sample
        options.signal.throwIfAborted()
        sample.setTimestamp((from - clip.start) / clip.speed + clip.offset)
        sample.setDuration((to - from) / clip.speed)
        await paced(sample.timestamp)
        await present(clip, sample)
      }
      if (last !== undefined && clip.padVideo) {
        const { codedHeight, codedWidth, duration, timestamp } = last
        await show(clip, generated({ frameRate: 1 / duration, image: { width: codedWidth, height: codedHeight } }, undefined, timestamp + duration, end, 1))
      } else if (last !== undefined) await show(clip, heldAfter(last, end))
    } finally {
      last?.close()
    }
  }
  await looks.flush()
}

/** Packets fed to `add` one after another, in the order the encoder gives them. */
const inOrder = <M>(add: (packet: EncodedPacket, meta: M) => Promise<void>, fail: (error: Error) => void) => {
  let fed = Promise.resolve()
  return {
    push: (packet: EncodedPacket, meta: M) => {
      fed = fed.then(() => add(packet, meta))
      fed.catch(fail)
    },
    end: () => fed
  }
}

/**
 * `push` for every packet but those ending past `end`: the frame an audio encoder pads past the video's end, which
 * the packager would cut into a segment of its own. Dropped rather than trimmed by an edit list, since a CMAF
 * segment carries no edit list and the packager cuts by each packet's own duration; the audio ends under a frame short.
 * FLAC and PCM end on the last sample and pad nothing, so every packet of theirs is kept.
 */
const endedBy = <M>(end: number, push: (packet: EncodedPacket, meta: M) => void) => (packet: EncodedPacket, meta: M) => {
  if (packet.timestamp + packet.duration <= end + PADDED) push(packet, meta)
}

const encodePass = async (clips: ReadonlyArray<Clip>, files: ReadonlyArray<Written>, gains: ReadonlyMap<AudioRendition, LoudnessGain>, blanking: Blanking | undefined, options: Pick<EncodeOptions<Rendition>, "keyFrameInterval" | "hardwareAcceleration" | "signal">) => {
  const outputs = files.map(({ format, target }) => new Output({ format: format(), target }))
  const pending = files.map(({ extras }) => extras.toSorted((a, b) => a.due - b.due))
  const announced = async (seconds: number) => {
    for (const [at, extras] of pending.entries()) while (extras.length > 0 && extras[0]!.due <= seconds) await extras.shift()!.write(outputs[at]!)
  }
  const blanks = blanking === undefined ? [] : blanking.blanks
  const sides: Array<Output> = []
  const cancel = () => [...outputs, ...sides].forEach((output) => void output.cancel())
  options.signal.addEventListener("abort", cancel, { once: true })
  await using looks = looksOf()
  const interleaver = interleaverOf()
  const muxings = files.map(({ audio, video }) => (video !== undefined && audio.length > 0 ? interleaver.file() : undefined))
  const sideOf = (at: number) => {
    const side = new Output({ format: files[at]!.format(), target: new NullTarget() })
    sides.push(side)
    return side
  }
  const packetSources: Array<EncodedVideoPacketSource | EncodedAudioPacketSource> = []
  const videoEnds: Array<() => Promise<void>> = []
  const audioEnds: Array<() => Promise<void>> = []
  const rungs: Array<Awaited<ReturnType<typeof videoRungOf>>> = []
  const sounds: Array<Sound> = []
  const groups = new Map<string, { readonly selections: ReadonlyArray<AudioTrackSelection>; readonly sounds: Array<Sound> }>()
  try {
    const planned = files.flatMap(({ video }, at) => (video === undefined ? [] : [{ ...video, at }]))
    const videoEnd = lengthOf(clips)
    if (planned.length > 0) {
      const { language, source, timecode } = await pictureOf(clips[0]!)
      for (const { at, pass, rendition } of planned) {
        options.signal.throwIfAborted()
        const muxing = muxings[at]
        const packets = new EncodedVideoPacketSource(rendition.codec)
        const lane = muxing?.lane((packet, meta: Parameters<NonNullable<RungEncoding["onEncodedPacket"]>>[1]) => packets.add(packet, meta?.decoderConfig === undefined ? {} : { decoderConfig: meta.decoderConfig }))
        const encoding = { keyFrameInterval: options.keyFrameInterval, hardwareAcceleration: options.hardwareAcceleration, threading: "fixed", pass, base: 0, dvb: undefined, keyFrameAt: () => false, statMux: undefined } as const
        const { timecodeBurnIn } = rendition
        const burned = timecodeBurnIn?.start === EMBEDDED_TIMECODE ? { ...rendition, timecodeBurnIn: { ...timecodeBurnIn, start: timecode } } : rendition
        const stamped = rendition.timecode === EMBEDDED_TIMECODE ? { ...burned, timecode } : burned
        const rung = await videoRungOf(stamped, source, { ...encoding, onEncodedPacket: lane?.push })
        rungs.push(rung)
        const metadata = language === "und" ? rung.metadata : { ...rung.metadata, languageCode: language }
        if (lane === undefined) {
          outputs[at]!.addVideoTrack(rung.source, metadata)
          videoEnds.push(rung.finish)
        } else {
          packetSources.push(packets)
          outputs[at]!.addVideoTrack(packets, metadata)
          const side = sideOf(at)
          side.addVideoTrack(rung.source, rung.metadata)
          videoEnds.push(async () => {
            await rung.finish()
            await side.finalize()
            await lane.end()
          })
        }
        await looks.join(rendition, rung)
      }
    }
    for (const [at, { audio, mono }] of files.entries()) {
      const muxing = muxings[at]
      for (const given of audio) {
        const selections = given.tracks === undefined ? [PRIMARY_AUDIO] : given.tracks
        const { format, language } = await soundSourceOf(clips, selections)
        const stated = given.language === undefined ? language : given.language
        const metadata = describedOf(given)
        if (stated !== "und") metadata.languageCode = stated
        const key = selectionKeyOf(selections)
        const grouped = groups.get(key)?.sounds ?? []
        groups.set(key, { selections, sounds: grouped })
        for (const rendition of mono ? monoTracksOf(given, format.channels) : [given]) {
          if (planned.length === 0) {
            const sound = await soundOf(rendition, format, { options: {}, add: (encoder) => outputs[at]!.addAudioTrack(encoder, metadata), paced: announced, blanks }, gains.get(given))
            sounds.push(sound)
            grouped.push(sound)
            continue
          }
          const packets = new EncodedAudioPacketSource(rendition.codec)
          packetSources.push(packets)
          outputs[at]!.addAudioTrack(packets, metadata)
          const add = (packet: EncodedPacket, meta: Parameters<EncodedAudioPacketSource["add"]>[1]) => packets.add(packet, meta)
          const lane = muxing === undefined ? inOrder(add, interleaver.fail) : muxing.lane(add)
          const side = sideOf(at)
          const paced = muxing === undefined ? async () => {} : (seconds: number) => interleaver.paced("audio", seconds)
          const sound = await soundOf(rendition, format, { options: { onEncodedPacket: rendition.codec === "flac" || rendition.codec.startsWith("pcm-") ? lane.push : endedBy(videoEnd, lane.push) }, add: (encoder) => side.addAudioTrack(encoder), paced, blanks }, gains.get(given))
          sounds.push(sound)
          grouped.push(sound)
          audioEnds.push(async () => {
            await side.finalize()
            await lane.end()
          })
        }
      }
    }
    for (const output of [...outputs, ...sides]) {
      output.setMetadataTags({ creationTime: CREATION_TIME })
      await output.start()
    }
    const failing = (error: Error) => {
      interleaver.fail(error)
      throw error
    }
    await Promise.all([
      (async () => {
        if (sounds.length === 0) return
        await encodeAudio(clips, [...groups.values()], options.signal)
        interleaver.done("audio")
        for (const sound of sounds) sound.close()
        await Promise.all(audioEnds.map((end) => end()))
      })().catch(failing),
      (async () => {
        if (planned.length === 0) return
        await decodeVideo(clips, looks, async (seconds) => {
          await announced(seconds)
          await interleaver.paced("video", seconds)
        }, blanking, options)
        interleaver.done("video")
        await Promise.all(videoEnds.map((end) => end()))
      })().catch(failing)
    ])
    await Promise.all(muxings.flatMap((muxing) => (muxing === undefined ? [] : [muxing.fed()])))
    for (const packets of packetSources) packets.close()
    await announced(Infinity)
    await Promise.all(outputs.map((output) => output.finalize()))
  } catch (error) {
    cancel()
    throw error
  } finally {
    options.signal.removeEventListener("abort", cancel)
    for (const rung of rungs) rung.close()
    for (const sound of sounds) sound.close()
  }
}

/**
 * The gain each rendition that states `loudness` is encoded at: its sound measured whole, as it will be encoded (its
 * tracks, remix, rate and clips), in one decode for all of them, and the gain that brings it to its target.
 */
const gainsOf = async (clips: ReadonlyArray<Clip>, audio: ReadonlyArray<AudioRendition>, signal: AbortSignal): Promise<ReadonlyMap<AudioRendition, LoudnessGain>> => {
  const normalised = audio.filter((rendition) => rendition.loudness !== undefined)
  if (normalised.length === 0) return new Map()
  const metered = await Promise.all(normalised.map(async (rendition) => {
    const selections = rendition.tracks === undefined ? [PRIMARY_AUDIO] : rendition.tracks
    return { rendition, selections, ...(await meteredOf(rendition, (await soundSourceOf(clips, selections)).format)) }
  }))
  await encodeAudio(clips, metered.map(({ selections, sound }) => ({ selections, sounds: [sound] })), signal)
  return new Map(metered.map(({ loudness, rendition }) => {
    const { integrated } = loudness()
    const { target, truePeak } = rendition.loudness!
    if (!Number.isFinite(integrated)) throw new Error("cannot normalise the audio rendition: its sound is silent")
    return [rendition, { gain: target - integrated, truePeak }]
  }))
}

/** The still and breaks `availBlanking` blanks with, closed once the encode ends. */
const blankingOf = async (png: Uint8Array | undefined, cues: ReadonlyArray<Cued>) => {
  const still = png === undefined ? undefined : await stillOf(png)
  return {
    blanking: still === undefined ? undefined : { still, blanks: blanksOf(cues) },
    [Symbol.asyncDispose]: async () => still?.close()
  }
}

/** A target that keeps only how long the file it was written grew. */
const measured = () => {
  let size = 0
  const target = new StreamTarget(new WritableStream({ write: ({ data, position }) => void (size = Math.max(size, position + data.byteLength)) }))
  return { target, bits: () => size * 8 }
}

const lengthOf = (clips: ReadonlyArray<Clip>) => sum(clips.map(playedOf))

const videoFile = (rendition: VideoRendition, target: Target, pass: EncoderPass | undefined): Written =>
  ({ format: () => new Mp4OutputFormat(), extras: [], target, video: { rendition, pass }, audio: [], mono: false })

/** The QVBR rungs with an average cap whose CRF encode averages over it, each with its cap, from one encode of only those rungs. */
const overAverage = async (clips: ReadonlyArray<Clip>, video: ReadonlyArray<VideoRendition>, options: Pick<EncodeOptions<Rendition>, "keyFrameInterval" | "hardwareAcceleration" | "signal">): Promise<ReadonlyMap<VideoRendition, AverageCap>> => {
  const capped = video.flatMap((rendition) => {
    const cap = codingOf(rendition).average
    return cap === undefined ? [] : [{ rendition, cap, file: measured() }]
  })
  if (capped.length === 0) return new Map()
  await encodePass(clips, capped.map(({ file, rendition }) => videoFile(rendition, file.target, undefined)), new Map(), undefined, options)
  return new Map(capped.filter(({ cap, file }) => file.bits() / lengthOf(clips) > cap.maxAverageBitrate).map(({ cap, rendition }) => [rendition, cap]))
}

const mxfOf = (rendition: Rendition | MuxedRendition | MxfRendition) =>
  rendition.type === "muxed" && rendition.container === "mxf" ? rendition : undefined

const isD10 = ({ video: { quality } }: MxfRendition) => !(quality instanceof Quality) && quality.type === "d10"

const mxfTargetOf = (rendition: MxfRendition, path: string, bitexact: boolean) =>
  new MxfTarget(path, { startTimecode: rendition.startTimecode, bitexact, mapping: isD10(rendition) ? "d10" : "op1a" })

const scratchDir = async (prefix: string, needed: boolean) => {
  const dir = needed ? await mkdtemp(join(tmpdir(), prefix)) : undefined
  return {
    pathOf: (name: string) => {
      if (dir === undefined) throw new Error(`${prefix} was not made`)
      return join(dir, name)
    },
    [Symbol.asyncDispose]: async () => {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    }
  }
}

const copiedTo = async (path: string, target: Target) => {
  const writer = new TargetWriter(target)
  for await (const chunk of createReadStream(path)) {
    writer.write(chunk)
    await writer.flush()
  }
  await writer.close()
}

const CHUNK_OFFSETS_PATH: ReadonlySet<string> = new Set(["moov", "trak", "mdia", "minf", "stbl"])

const typeOf = (box: Uint8Array, at = 0) => String.fromCharCode(...box.subarray(at + 4, at + 8))

const boxed = (type: string, body: Uint8Array) => {
  const box = concat(new Uint8Array(8), body)
  new DataView(box.buffer).setUint32(0, box.length)
  box.set(Array.from(type, (char) => char.charCodeAt(0)), 4)
  return box
}

/** `box` with every `stco` and `co64` under it `delta` bytes further on, each a `co64` when `wide`. */
const shifted = (box: Uint8Array, delta: number, wide: boolean): Uint8Array => {
  const type = typeOf(box)
  const view = new DataView(box.buffer, box.byteOffset, box.byteLength)
  if (CHUNK_OFFSETS_PATH.has(type)) {
    const children: Array<Uint8Array> = []
    for (let at = 8; at < box.length; at += view.getUint32(at)) children.push(shifted(box.subarray(at, at + view.getUint32(at)), delta, wide))
    return boxed(type, concat(...children))
  }
  if (type !== "stco" && type !== "co64") return box
  const offsets = Array.from({ length: view.getUint32(12) }, (_, at) => (type === "stco" ? view.getUint32(16 + 4 * at) : Number(view.getBigUint64(16 + 8 * at))) + delta)
  const width = wide || type === "co64" ? 8 : 4
  const body = new Uint8Array(8 + offsets.length * width)
  const written = new DataView(body.buffer)
  written.setUint32(4, offsets.length)
  for (const [at, offset] of offsets.entries()) {
    if (width === 8) written.setBigUint64(8 + 8 * at, BigInt(offset))
    else written.setUint32(8 + 4 * at, offset)
  }
  return boxed(width === 8 ? "co64" : "stco", body)
}

/** The ISO BMFF file at `path` copied to `target` with its `moov` moved to follow its first box (`ftyp`), every chunk offset restated, the rest byte for byte. */
const moovFirstTo = async (path: string, target: Target, signal: AbortSignal) => {
  const boxes: Array<{ readonly type: string; readonly start: number; readonly end: number }> = []
  let moov = new Uint8Array(0)
  {
    await using file = await open(path)
    const { size } = await file.stat()
    const head = new Uint8Array(16)
    for (let start = 0; start < size;) {
      await file.read(head, 0, 16, start)
      const view = new DataView(head.buffer)
      const stated = view.getUint32(0) === 1 ? Number(view.getBigUint64(8)) : view.getUint32(0)
      const length = stated === 0 ? size - start : stated
      boxes.push({ type: typeOf(head), start, end: start + length })
      if (typeOf(head) === "moov") {
        moov = new Uint8Array(length)
        await file.read(moov, 0, length, start)
      }
      start += length
    }
  }
  const [first] = boxes
  const at = boxes.findIndex(({ type }) => type === "moov")
  if (first?.type !== "ftyp" || at === -1) throw new Error("the muxer wrote no ftyp and moov to move")
  const wide = boxes.slice(1, at).some(({ end }) => end + moov.length > 0xffffffff)
  const moved = shifted(moov, wide ? shifted(moov, 0, true).length : moov.length, wide)
  const writer = new TargetWriter(target)
  const copy = async (start: number, end: number) => {
    for await (const chunk of createReadStream(path, { start, end: end - 1 })) {
      signal.throwIfAborted()
      writer.write(chunk)
      await writer.flush()
    }
  }
  await copy(first.start, first.end)
  writer.write(moved)
  for (const box of boxes.slice(1)) if (box.type !== "moov") await copy(box.start, box.end)
  await writer.close()
}

const placesMoov = (rendition: Rendition | MuxedRendition | MxfRendition) => ["mp4", "mov"].includes(containerOf(rendition))

const movesMoov = (rendition: Rendition | MuxedRendition | MxfRendition) =>
  placesMoov(rendition) && !("moovPlacement" in rendition && rendition.moovPlacement === "normal")

const picks = (channels: number) => Array.from({ length: channels }, (_, picked) => Array.from({ length: channels }, (_, at) => (at === picked ? 1 : 0)))

const monoTracksOf = (rendition: AudioRendition, channels: number): ReadonlyArray<AudioRendition> =>
  (rendition.remix === undefined ? picks(channels) : rendition.remix).map((row) => ({ ...rendition, remix: [row] }))

const containerOf = (rendition: Rendition | MuxedRendition | MxfRendition): AudioContainer | "mxf" => {
  if (rendition.type === "muxed") return rendition.container
  return rendition.container === undefined ? "mp4" : rendition.container
}

const tracksOf = (rendition: Rendition | MuxedRendition | MxfRendition): ReadonlyArray<Rendition> =>
  rendition.type === "muxed" ? [rendition.video, ...rendition.audio] : [rendition]

/**
 * Refuse a rendition that cannot be written as stated, before anything is: a codec its container cannot carry; a remix
 * beside a channel count or with a negative gain; a rung `refuseRung` refuses, or a two-pass one without a bitrate to
 * learn from.
 */
const refuseUnwritable = (renditions: ReadonlyArray<Rendition | MuxedRendition | MxfRendition>, hardwareAcceleration: HardwareAcceleration) => {
  for (const rendition of renditions) {
    const container = containerOf(rendition)
    const tracks = tracksOf(rendition)
    if ("subtitleStreams" in rendition && rendition.subtitleStreams !== undefined && container !== "mpegts") throw new Error(`subtitleStreams are written into an mpegts file: not a ${container} file`)
    if ("m2ts" in rendition && rendition.m2ts !== undefined && container !== "mpegts") throw new Error(`m2ts settings are an mpegts file's: not a ${container} file's`)
    if ("scte35Pid" in rendition && rendition.scte35Pid !== undefined && container !== "mpegts") throw new Error(`scte35Pid passes SCTE-35 through into an mpegts file: not a ${container} file`)
    const mxf = mxfOf(rendition)
    if (mxf !== undefined && isD10(mxf) && mxf.audio.length > 1) throw new Error(`D-10 carries one audio track of every channel: not ${mxf.audio.length} audio renditions`)
    if ("moovPlacement" in rendition && rendition.moovPlacement !== undefined && !placesMoov(rendition)) throw new Error(`moovPlacement places an mp4 or mov file's moov: not a ${container} file's`)
    refuseUncarried(container, container === "mxf" ? MXF_CODECS : FORMATS[container]().getSupportedCodecs(), tracks.map(({ codec }) => codec))
    for (const track of tracks) {
      if (track.type === "audio") {
        if (track.remix !== undefined && track.numberOfChannels !== undefined) throw new Error("a remix decides the channel count: state it without numberOfChannels")
        if (track.remix?.some((row) => row.some((gain) => gain < 0)) === true) throw new Error("a remix gain is a level, never negative")
        continue
      }
      if (container === "mxf" && !codingOf(track).allIntra && !xdcamHd422(track)) throw new Error(`mxf carries all-intra video, AVC-Intra (avcIntra(class)), ProRes or VC-3 (dnxhd(profile)), or XDCAM HD422 (MPEG-2 4:2:2 Profile, MPEG2_422): not a long-GOP ${track.codec} rung`)
      refuseRung(track, hardwareAcceleration)
      if (track.twoPass === true && !codingOf(track).bitrate) throw new Error("a two-pass rung needs a bitrate quality: a target quality has no first pass to learn from")
    }
  }
}

/**
 * Encode a source into renditions: an ABR ladder, each rendition a file of its own track in its container (mp4 when it
 * states none), written to the `Target` the host's `targetOf` returns, with a key frame every `keyFrameInterval` seconds
 * so `beeframe/packager` cuts every rung at the same instants; or a `MuxedRendition`, video and audio in one file; or
 * an `MxfRendition`, the same in MXF OP1a.
 * `source` is one input, or several stitched end to end, each its clips. Runs in-process through `@mediabunny/server`:
 * one decode of the audio into every audio rendition beside one decode of the video into every video rung, together;
 * aborting `signal` cancels the encoding and rejects.
 *
 * A fixed creation time and `REPRODUCIBLE` make one source give the same bytes on every run and
 * machine, so a host may address the files by their content: a muxed file's tracks are encoded apart and reach its
 * muxer in timestamp order, whichever encoder is quicker, neither fed more than `LEAD_SECONDS` ahead of the other.
 *
 * @throws when a rendition cannot be written as requested, with the reason.
 */
export const encode = async <R extends Rendition | MuxedRendition | MxfRendition>(options: EncodeOptions<R>): Promise<void> => {
  using inputs = new DisposableStack()
  const given: ReadonlyArray<EncodeInput> = options.source instanceof Source ? [{ source: options.source, clips: [WHOLE] }] : options.source
  const read = await clipsOf(given.map(({ source, ...input }) => ({ ...input, input: inputs.use(new Input({ source, formats: ALL_FORMATS })) })), options.slowPal)
  const clips = options.wholeIntervals ? conformed(read, options.keyFrameInterval) : read
  options.signal.throwIfAborted()
  refuseUnwritable(options.renditions, options.hardwareAcceleration)
  const tracks = options.renditions.flatMap(tracksOf)
  const video = tracks.filter((rendition): rendition is VideoRendition => rendition.type === "video")
  const mxfRenditions = options.renditions.map(mxfOf)
  await using mxfDir = await scratchDir("beeframe-mxf-", mxfRenditions.some((rendition) => rendition !== undefined))
  const mxf = mxfRenditions.map((rendition, at) => (rendition === undefined ? undefined : mxfTargetOf(rendition, mxfDir.pathOf(`${at}.mxf`), options.hardwareAcceleration === REPRODUCIBLE)))
  const relocated = options.renditions.map(movesMoov)
  await using moovDir = await scratchDir("beeframe-moov-", relocated.includes(true))
  const over = await overAverage(clips, video, options)
  const finals = new Map(video.map((original) => {
    const cap = over.get(original)
    return [original, cap === undefined ? original : averaged(original, cap)]
  }))
  const twoPass = video.filter((original) => finals.get(original)!.twoPass === true)
  await using statsDir = await scratchDir("beeframe-twopass-", twoPass.length > 0)
  const statsPathOf = (original: VideoRendition) => statsDir.pathOf(`${video.indexOf(original)}.log`)
  const signalled = options.esam === undefined ? [] : esamSplicesOf(options.esam.signalProcessingNotification, options.esam.adAvailOffsetMs)
  const cues = options.renditions.some((rendition) => "scte35Pid" in rendition && rendition.scte35Pid !== undefined) || options.availBlanking !== undefined ? [...(await cuesOf(clips)), ...signalled].sort((a, b) => a.time - b.time) : []
  const subtitled = await Promise.all(options.renditions.map((rendition) => subtitlesOf("subtitleStreams" in rendition && rendition.subtitleStreams !== undefined ? rendition.subtitleStreams : [])))
  const final = (passOf: (original: VideoRendition) => EncoderPass | undefined): ReadonlyArray<Written> =>
    options.renditions.map((given, at) => {
      const rendition: Rendition | MuxedRendition | MxfRendition = given
      const pid = "scte35Pid" in rendition ? rendition.scte35Pid : undefined
      const { declared, extras: pes } = subtitled[at]!
      const m2ts = "m2ts" in rendition ? rendition.m2ts : undefined
      const tsOptions: MpegTsOutputFormatOptions = { ...m2tsOptionsOf(m2ts === undefined ? M2TS_DEFAULTS : m2ts), timestampOffset: 0, privateStreams: declared }
      if (pid !== undefined) tsOptions.scte35Pid = pid
      const format = pid === undefined && declared.length === 0 && m2ts === undefined ? FORMATS[containerOf(rendition)] : () => new MpegTsOutputFormat(tsOptions)
      const passed: ReadonlyArray<Extra> = [...(pid === undefined ? [] : cues.map(({ section, time }) => ({ due: time - SCTE35_PREROLL_SECONDS, write: async (output: Output) => addScte35Section(output, section) }))), ...pes]
      const written = relocated[at] ? new FilePathTarget(moovDir.pathOf(`${at}.mp4`)) : options.targetOf(given)
      const target = mxf[at] === undefined ? written : mxf[at]
      if (rendition.type === "audio") return { format, extras: passed, target, video: undefined, audio: [rendition], mono: false }
      const rung = rendition.type === "muxed" ? rendition.video : rendition
      return { format, extras: passed, target, video: { rendition: finals.get(rung)!, pass: passOf(rung) }, audio: rendition.type === "muxed" ? rendition.audio : [], mono: mxf[at] !== undefined && !isD10(mxfRenditions[at]!) }
    })
  if (twoPass.length > 0) await encodePass(clips, twoPass.map((original) => videoFile(finals.get(original)!, new NullTarget(), { index: 1, statsPath: statsPathOf(original) })), new Map(), undefined, options)
  const gains = await gainsOf(clips, tracks.filter((rendition): rendition is AudioRendition => rendition.type === "audio"), options.signal)
  await using avails = await blankingOf(options.availBlanking, cues)
  await encodePass(clips, final((original) => (twoPass.includes(original) ? { index: 2, statsPath: statsPathOf(original) } : undefined)), gains, avails.blanking, options)
  for (const [at, given] of options.renditions.entries()) {
    if (mxf[at] !== undefined) await copiedTo(mxfDir.pathOf(`${at}.mxf`), options.targetOf(given))
    if (relocated[at]) await moovFirstTo(moovDir.pathOf(`${at}.mp4`), options.targetOf(given), options.signal)
  }
}
