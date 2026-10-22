# beeframe/encoder

The ENCODE step of [beeframe](https://github.com/ahmedrowaihi/beeframe): any video file into an ABR ladder, each rendition a one-track mp4 written wherever the host keeps media, with a key frame at a fixed interval so `beeframe/packager`'s `serve` cuts every rung at the same instants and serves the ladder as HLS and DASH. Runs in-process through `@mediabunny/server`.

```sh
npm install beeframe
```

and `@mediabunny/server` at the alias `beeframe`' `peerDependencies` name (`npm:@ahmedrowaihi/mediabunny-server@<version>`): an optional peer of beeframe, about 63 MB of native FFmpeg, which only this folder imports.

```ts
import { encode } from "beeframe/encoder/Encode"
import { prores, REPRODUCIBLE } from "beeframe/encoder/Coding"
import { FilePathTarget, Quality, UrlSource } from "mediabunny"

const LADDER = [
  { name: "1080p", type: "video", codec: "avc", height: 1080, quality: new Quality({ bitrate: 6_000_000 }) },
  { name: "720p", type: "video", codec: "avc", height: 720, quality: new Quality({ bitrate: 3_000_000 }) },
  { name: "360p", type: "video", codec: "avc", height: 360, quality: new Quality({ bitrate: 800_000 }) },
  { name: "aac", type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }
] as const

await encode({
  source: new UrlSource("https://media.example/upload/master.mov"),
  renditions: LADDER,
  keyFrameInterval: 2,
  targetOf: (rendition) => new FilePathTarget(`/srv/media/sintel/${rendition.name}.mp4`),
  hardwareAcceleration: REPRODUCIBLE,
  wholeIntervals: false,
  signal: AbortSignal.timeout(30 * 60_000)
})
```

`encode({ source, renditions, keyFrameInterval, targetOf, hardwareAcceleration, wholeIntervals, signal })` reads any mediabunny `Source` — a `FilePathSource`, a `UrlSource`, a `BufferSource`, a `ReadableStreamSource`, or an IMF composition's CPL as a `FilePathSource`, read through the fork's IMF reading with its cuts on the CPL's timeline — and writes each rendition to the `Target` `targetOf` returns for it: a `FilePathTarget` on the host's disk, a `StreamTarget` into its bucket, a `BufferTarget` in memory. A video rendition states its `height`, `codec` (`avc`, `hevc`, `av1`, and the mezzanine codecs below), `quality` (a mediabunny `Quality`: `new Quality({ bitrate })` in bits per second, capped by `maxBitrate` and `bufferSize`, or `QUALITY_HIGH` and its kin) and, to change the source's, `frameRate`, and `size: { width, fit }` for a width of its own, the source stretched to it (`fill`), letterboxed inside it (`contain`) or cropped to cover it (`cover`), where without it the width follows the source's aspect and a picture of another aspect, a later input's, is letterboxed; an audio rendition its `codec` (`aac`, `opus`, `ac3`, `eac3`, and those below), `quality` and, to change the source's, `numberOfChannels`. The audio runs from the video's first frame to its last, cut there or filled with silence, and never past it: the frame an audio encoder pads over the video's end is dropped, so each audio track ends with its video, at most one frame short, and the origin cuts no audio segment past the video's last. Audio with no video beside it keeps its last frame. Each file holds one track, so the origin serves the audio demuxed beside every video rung. A rendition may carry any fields of the host's own, such as `name`, which `targetOf` receives back.

`keyFrameInterval` is required: the origin cuts only at key frames, so it is the segment length the host serves with, `serve`'s `progressiveSegmentSeconds`. `hardwareAcceleration` is required too: `REPRODUCIBLE` (`"prefer-software"`) and a fixed creation time make one source give the same bytes on every run and machine, which a hardware encoder such as `h264_videotoolbox` does not (one exception: the x264 that node-av ships reads memory an earlier encode in the same process freed while it codes a stream's first frame, so an AVC rung after another x264 encode in one process may differ in that frame's bytes; AVC-Intra codes at x264's `subme=8`, whose rate-distortion refinement recodes every block instead of reusing the analysis that reads it, and always repeats), and `"prefer-hardware"` is the faster choice where they need not repeat. A rendition that cannot be written as requested rejects with the discarded tracks' reasons — a video track the encoder cannot decode fails rather than writing an mp4 with no video — and aborting `signal` stops the encode. `wholeIntervals: true` cuts every rendition to the same whole number of key-frame intervals from the same start, the source's length rounded to the nearest: audio trimmed or padded with silence and the last video frame held, so each segment of an ad spliced into a live stream stands in for exactly one of the stream's; `false` keeps the source's length. Overlays, captions and timecodes are timed on that output timeline, which starts at 0. [`examples/vod`](https://github.com/ahmedrowaihi/beeframe/tree/main/examples/vod#readme) encodes a file and serves it.

A video rendition with `deinterlace: true` deinterlaces interlaced input through FFmpeg's `bwdif`, which node-av
provides: the fork's decoder keeps each frame's interlaced and field-order flags, so only the frames it marks
interlaced are blended, a progressive frame passes as it is, and every frame keeps its time. It runs at the source's
height, before the picture is scaled to the rung's, so each field is interpolated from its own lines; overlays and
burned-in captions are drawn after, in the rung's coordinates.

### Colour

An SDR source whose codec string states 10 bits stays 10-bit on every rung whose codec can encode it, and 8-bit otherwise; an HDR10 (PQ) or HLG source stays HDR on every rung: 10-bit BT.2020 with its transfer, and for HDR10 the mastering
display and content light level read from the source track, so the packager writes `VIDEO-RANGE=PQ` or `HLG` and
the MPD's CICP properties. A rendition with `dynamicRange: "sdr"` is tone mapped to 8-bit BT.709 instead: `zscale` to
linear light at 100 nits nominal peak, `tonemap`'s Hable curve, back to BT.709 (node-av's FFmpeg has `zscale` and
`tonemap`, and no libplacebo). `lut` is a 3D LUT, a `.cube` file's bytes the host has read, applied by `lut3d` with
tetrahedral interpolation. All of it runs at the source's height before the picture is scaled: inverse telecine or
deinterlace, then the input filter, then the colour conversion (tone mapping among it), then the LUT, so a LUT authored
for BT.709 looks the same on an SDR rung from an HDR source.

`toneMapper` is MediaConvert's HDR to SDR tone mapper, a curve of FFmpeg's `tonemap`: `"preserve-details"` (the
default) is Hable, which keeps highlight detail by rolling them off early; `"vibrant"` is Möbius, linear up to near the
SDR peak and so brighter and more saturated in the mid-tones. Neither is MediaConvert's own curve, which is not
published; these are the FFmpeg curves nearest each one's stated intent. `inputFilter` is MediaConvert's input deblock
and advanced input filter, at the source's height: `deblock` FFmpeg's `deblock` (weak, 4x4 blocks), `sharpening`
`cas` at 0.4 (`"low"`) or 0.8 (`"high"`), `addTexture` `noise`'s temporal grain at 4. `chromaPosition`
(`"force-center"`, `"force-top-left"`) resamples the scaled picture's chroma to that siting with `zscale`'s `chromal`
and states it in the AVC or HEVC VUI's chroma_sample_loc (x264's and x265's `chromaloc`); left out, MediaConvert's
`auto`, the source's. `afd` (an `Afd`, `AFD_CODES`) is MediaConvert's fixed AFD signaling, SMPTE ST 2016-1 in an A/53
DTG1 SEI on every AVC or HEVC frame, a muxed rung's or a file of its own. A rung's `encoder.interlaced` (`"tff"`, `"bff"`) is MediaConvert's interlace mode,
x264's MBAFF with each picture's pic_struct (3 or 4) stating the field order, AVC only; `encoder.nalHrd` (`"cbr"`,
`"vbr"`) writes the SPS's NAL HRD from the quality's `bufferSize` under a `maxBitrate` or `bitrateMode: "constant"`, `cbr`
padded with filler and only under `bitrateMode: "constant"`, AVC and HEVC. `refuseRung` refuses each where `CODECS` says the codec carries none.

`colorSpaceConversion` converts every picture into the colours it names, as MediaConvert's colour space conversion:
`"force-709"`, `"force-601"` and `"force-p3d65-sdr"` (Display P3 primaries on BT.709's transfer and matrix) SDR (FFmpeg's
`colorspace` between SDR matrices and primaries, an HDR picture tone mapped as `dynamicRange: "sdr"` does),
`"force-p3d65-hdr"` Display P3 on PQ, `"force-hdr10"` and `"force-hlg"` 10-bit BT.2020 (`zscale` through linear light: HDR10
and HLG into each other at HLG's 1000-nit peak, SDR mapped up with its white at `SDR_REFERENCE_WHITE_NITS`, BT.2408's
203). `"force-p3dci"` is DCI-P3 (SMPTE RP 431-2) on SMPTE ST 428's 2.6 gamma, converted by `zscale` through linear light. `hdr10Metadata` states the mastering display and content light levels an HDR10 rung carries, in place of an HDR10
source's own (or where an up-mapped source has none). An input's `colorSpace` states what its video is in, as
MediaConvert's input colour space: `{ usage: "force", colorSpace }` over what a mis-tagged input says, `"fallback"`
only where it says nothing. A rung converts every picture whose colours are not those it states, so a stitched input or
a failed-over one of other colours is converted into the first's rather than labelled with them; an RGB picture, a
slate's, is coded into them by the encoder.

`inverseTelecine: true` returns 2:3 pulled-down film to its own frames, as MediaConvert's inverse telecine
deinterlacer: FFmpeg's `fieldmatch`, `yadif` on what stays combed, and `decimate`, 29.97 interlaced to 23.976
progressive. `crop` cuts a rectangle of the source's coded picture out before it is scaled (a letterbox or a region),
the rung's width following the rectangle's aspect; `position` places the scaled picture into a rectangle of the rung's,
the rest black, as MediaConvert's input crop and output position.

`sharpen`, from 0 (`cas`'s least, which still sharpens) to 1, sharpens the scaled picture's luma through FFmpeg's
contrast adaptive sharpening (`cas`), before any overlay or caption is drawn, as a commercial encoder's sharpening filter
does, leaving its chroma and so its colours as they are; a rung without it is not sharpened. It adds edge contrast the
source does not hold: `vmaf_v0.6.1` rewards it far more than its `neg` model or PSNR do, so a rung without it is the one
closest to the source.

`colorCorrector` corrects the scaled picture before it is denoised, as MediaConvert's colour corrector: `brightness`,
`contrast` and `saturation` from 1 to 100, 50 leaving each, `hue` a rotation in degrees from -180 to 180, and `gamma` from
0.1 to 10, 1 leaving it, through FFmpeg's `eq` and `hue`. Spread `COLOR_CORRECTOR_DEFAULTS` and state what changes:
`colorCorrector: { ...COLOR_CORRECTOR_DEFAULTS, saturation: 60 }`.

A rung's `frameRate` is reached by dropping and repeating frames, or, with `frameRateConversion: "interpolate"`, as
MediaConvert's interpolation, by blending the two source frames either side of each output frame through FFmpeg's
`framerate`, or, with `"motion-compensated"`, as MediaConvert's FrameFormer, by building each output frame from motion
vectors through `minterpolate`'s `mci` mode, before any other stage, so a timecode or overlay is drawn on the output's
own frames. A frame's captions ride on the first output frame at or after it. `telecine: "hard"` is MediaConvert's hard
telecine: 23.976 progressive frames pulled down 2:3 to 29.97 by FFmpeg's `telecine`, every fifth frame woven of two
film frames' fields and coded as it is.

`size.fit: "contain-no-upscale"` is MediaConvert's FIT_NO_UPSCALE: a picture larger than the rung is fitted into it as
`contain` fits it, and one smaller is centred at its own size on black, never enlarged.

A Dolby Vision profile 8 source, a single layer over a base other players decode (8.1 over HDR10, 8.2 over SDR, 8.4
over HLG), stays Dolby Vision
on each HEVC rung that keeps its colours: every frame's RPU carried onto the frame encoded from it, and the source's
configuration record in the rung's `dvvC`, its level restated for the rung's own width and pixel rate. A rung tone
mapped to SDR, given a LUT or a colour corrector, interpolating frames, or of another codec carries none of it, since each
RPU maps from the source's picture.
Profile 5, whose base no encoder makes from ordinary frames, and profile 7, whose enhancement layer is not re-encoded,
are packaged as they are and never re-encoded as Dolby Vision.

An HDR10 HEVC rung of a source without Dolby Vision may generate it, as MediaConvert's Dolby Vision preprocessor at
`PROFILE_8_1` and `HDR10_NOMAP`: `dolbyVision: { l6Mode: "passthrough" }` or
`{ l6Mode: "specify", l6Metadata: { maxCll, maxFall } }`. Each frame gets the fork's `buildDolbyVisionProfile81Rpu`
through the same RPU carriage and `dvvC` (8.1, `blSignalCompatibilityId` 1) as a kept source: L1 the min, max and mean
of max(R′, G′, B′) in 12-bit PQ over the active picture, point-sampled every `DOLBY_VISION_L1_SUBSAMPLING` pixels; L5
the bars `position` leaves; L6 the rung's mastering display with its own content light levels or the stated ones; a
scene cut on the first frame and each key frame `keyFrameInterval` places. `RECALCULATE` is not offered: it needs every
frame measured before the first RPU is written.

An HDR10+ source keeps its dynamic metadata the same way: each frame's ST 2094-40 payload, read from the source's HEVC
SEI or AV1 metadata OBU, is written back onto the frame encoded from it, as a prefix SEI on every HEVC rung and an
ITU-T T.35 metadata OBU on every AV1 rung, through every stage that
leaves its tone and levels alone (scaling, deinterlacing, sharpening, denoising, overlays, burn-ins). A rung tone mapped
to SDR, given a LUT or a colour corrector, or interpolating frames carries none, by the same rule as Dolby Vision's.

`encodeLive` builds each rung as `encode` does, through the same rung builder, its Dolby Vision, bit depth, colour and
HDR10 static metadata set by the first frame it encodes: each frame encoded from an input carries that frame's RPU, and
the slate's frames, or an input's without RPUs, carry none; an HDR10 or HLG input keeps the rung 10-bit with its
transfer, an HDR10 rung carries the mastering display and content light level that input's track states (a fragmented
MP4 input's `mdcv` and `clli`, an MPEG-TS input's SEI), and `dynamicRange: "sdr"` tone maps every HDR frame, from
whichever input, to 8-bit BT.709. Rungs that ask for the same deinterlace, tone map and LUT share one graph, in
`encode` and `encodeLive` alike, each picture run through it once. Each filter graph is rebuilt when a frame of another
size, pixel format or transfer arrives, as on a failover to an input unlike the last, and the slate goes through it too.
When the channel stops each graph is drained, so a deinterlacing rung encodes the last frame as every other rung does.

```ts
renditions: [
  { type: "video", codec: "hevc", height: 2160, quality: new Quality({ bitrate: 16_000_000 }) },
  { type: "video", codec: "avc", height: 720, quality: new Quality({ bitrate: 3_000_000 }), dynamicRange: "sdr", lut: readFileSync("/srv/looks/rec709.cube") }
]
```

### Target quality

A video rendition's `quality` may state a target quality in place of a bitrate, with a ceiling under it:
`new Quality({ quantizer: 23, maxBitrate: 3_000_000, bufferSize: 3_000_000 })` is CRF 23 under VBV at 3 Mb/s with a
3 Mb buffer on libx264 and libx265, so a simple picture spends little and a complex one no more than the ceiling,
as a quality-defined variable bitrate does. A `quantizer` with no `maxBitrate` is a constant quantizer (x264's and
x265's `rc=cqp`), not CRF. On libsvtav1 the ceiling is looser than VBV: a source of noise under a 0.5 Mb/s ceiling and
buffer wrote a 0.64 Mb key frame and 1.25 Mb in its fullest second, where VBV allows 1 Mb.

### QVBR

`qvbr(level, { maxBitrate, maxAverageBitrate })` is quality-defined variable bitrate as AWS Elemental's QVBR: a level from 1 to 10 that holds one perceived quality as the picture's complexity changes, never above `maxBitrate`. Each level is a mean VMAF (`QVBR_VMAF`, 60 at level 1 to 97 at level 10), and each codec's CRF for it (its `qvbr.crf` in `CODECS`) is measured by `tools/conformance/qvbr-calibrate.ts` to reach it, so level 8 on AVC and on HEVC is the same quality at two bitrates. A rung gets that CRF under VBV at `maxBitrate` with a two-second buffer, and on x264 and x265 60 frames of lookahead with adaptive quantisation (each codec's `qvbr.params` in `beeframe/encoder/Coding`'s `CODECS`). With `maxAverageBitrate` a number, a rung whose CRF encode averages over it is encoded again in two passes at that average, under the same peak; `null` keeps every CRF encode. The level stays on the rung (`rendition.quality.level`) for a host to store. QVBR needs `REPRODUCIBLE`, since the fork's hardware encoders have no CRF under VBV. [docs/qvbr.md](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/qvbr.md) has the levels' reasoning and what the calibration measured.

```ts
{ type: "video", codec: "hevc", height: 1080, quality: qvbr(8, { maxBitrate: 6_000_000, maxAverageBitrate: 3_000_000 }) }
```

### Per-title ladders

`beeframe/encoder/PerTitle`'s `ladderOf` decides a ladder from the source's own complexity, as MediaConvert's automated ABR and Netflix's per-title encoding do. It measures the source's complexity first with `beeframe/encoder/Complexity`'s `complexityCurveOf`: at each key frame a second or more apart, that frame and the `complexity.frames` (3) after it decoded, scaled to `scoreHeight` and encoded by x264 at `ultrafast` and CRF 23, and the bits it spends on the frames it predicts are the point's `bitrate` — what an encoder cannot predict at the height scored, such as noise redrawn every frame, is what costs bits to reach a VMAF. It reads and encodes `complexity.concurrency` (8) points at once; over a `UrlSource`, pass `{ prefetchProfile: "fileSystem", parallelism: COMPLEXITY_DEFAULTS.concurrency }`, or the source streams the whole file ahead, or its default of 2 requests in flight serialises the points. From the curve it places `samples` clips of `sampleSeconds`, never overlapping: the stretch with the highest `bitrate`, then at evenly spaced ranks below it (never the easiest, whose black or credits score high for no bits), so a short demanding scene is probed rather than averaged away. It writes each clip losslessly at the tallest candidate height the source holds, encodes each at every candidate height and CRF as a QVBR rung is encoded, and scores each with the `vmafOf` the host passes, upscaled to that height: `beeframe/encoder/Vmaf`'s `scorerOf` scores in-process with libvmaf compiled to WebAssembly (`vmaf_v0.6.1`, or `vmaf_4k_v0.6.1`, or either one's `neg`, which credits no sharpening), every `subsample`-th frame as libvmaf's `--subsample` does (`VMAF_PROBE_SUBSAMPLE`, 5, for probes), and a host may score elsewhere. From each height's mean bitrate against mean VMAF it puts the top rung where a height first reaches the level's `QVBR_VMAF` for the fewest bits, and steps down by `stepRatio`, each rung on the shorter height that scores best at its bitrate, to `maxRungs` or `minBitrate`; the rate–quality convex hull across heights comes back as `hull`. Each rung is a capped CRF with lookahead and AQ, its VBV peak `peakRatio` times its estimate under `maxBitrate`, with an `estimate` of its bitrate and VMAF. A plain async function for the host's own job worker: store `probes`, `complexity` and `spans` where the title is kept, and pass `renditions` to `encode` as they are.

```ts
import { encode } from "beeframe/encoder/Encode"
import { prores, REPRODUCIBLE } from "beeframe/encoder/Coding"
import { ladderOf, PER_TITLE_CRFS, PER_TITLE_DEFAULTS } from "beeframe/encoder/PerTitle"
import { scorerOf, VMAF_PROBE_SUBSAMPLE, VMAF_THREADS } from "beeframe/encoder/Vmaf"
import { FilePathSource, FilePathTarget } from "mediabunny"

const source = new FilePathSource("/srv/upload/master.mov")
const signal = AbortSignal.timeout(60 * 60_000)
const ladder = await ladderOf({ ...PER_TITLE_DEFAULTS, source, codec: "avc", crfs: PER_TITLE_CRFS.avc, level: 8, maxBitrate: 12_000_000, keyFrameInterval: 2, vmafOf: scorerOf({ model: "vmaf_v0.6.1", threads: VMAF_THREADS, subsample: VMAF_PROBE_SUBSAMPLE }), signal })
await encode({ source, renditions: ladder.renditions, keyFrameInterval: 2, targetOf: ({ height }) => new FilePathTarget(`/srv/media/${height}p.mp4`), hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal })
```

[docs/per-title.md](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/per-title.md) has what it measured.

`qualityFramesOf({ ...options, metrics })` scores as `vmafFramesOf` does and measures, in the same pass and by
libvmaf's own extractors, MediaConvert's other quality metrics: `"psnr"` (the luma's, `psnr_y`, in dB, as FFmpeg's
`psnr` filter measures it), `"ssim"` (`float_ssim`) and `"ms-ssim"` (`float_ms_ssim`), each frame `{ vmaf, psnr, ssim,
"ms-ssim" }`.

### Encoder controls and two-pass

A video rendition's `encoder` states the encoder's own controls for that rung, the fork's `VideoEncoderControls` without `pass`: `profile` (`"high"`), `level` (decimal, `4.1`), `preset`, `tune`, `maxBFrames` (`0` decodes in presentation order), `closedGop`, `sceneCut` (x264's and x265's threshold, 1 to 100: a cut is coded as an I-frame while IDRs stay on the key-frame grid, so every rung's segments still align; which cuts the encoder detects is its heuristic on the content, and SVT-AV1 takes it untested), and `options`, passed to the codec context and merged into `x264-params` or `x265-params`. A control the encoder cannot honour rejects the encode, as does an `options` key that would overwrite a parameter key-frame alignment needs (`scenecut`, say). `encodeLive` passes them too.

AV1 film grain synthesis is an `options` entry: `{ "svtav1-params": "film-grain=8:film-grain-denoise=1" }` denoises the picture before it is encoded and states the grain in the stream for the player to add back, so the bits go to the picture rather than to grain. On temporal noise at CRF 35 it spent 14% less, and the sequence header states `film_grain_params_present`. An AV1 rung from an 8-bit source is 10-bit Main profile, SVT-AV1's own default, which every AV1 decoder plays.

```ts
{ type: "video", codec: "avc", height: 720, quality: new Quality({ bitrate: 3_000_000 }), twoPass: true,
  encoder: { profile: "high", level: 4.1, preset: "slow", maxBFrames: 2 } }
```

`twoPass: true` encodes the rung in two passes. `encode` first decodes the source once more and runs the same pictures, frame rate and key frames through a first pass of only the two-pass rungs into a null target, with a statistics file per rung in a temporary directory, then encodes every rung as before, the two-pass ones reading their statistics. On a source of varying complexity, a 0.6 Mb/s rung wrote 0.61 Mb/s in two passes and 1.51 Mb/s in one. The directory is removed whether the encode succeeds, fails or aborts. Only a bitrate `quality` has a first pass to learn from: a target quality (`quantizer`, or a quality level) is refused, and so is `twoPass` in `encodeLive`, which has no source to read twice.

### Overlays and open captions

```ts
import { readFileSync } from "node:fs"
import { parseWebvtt } from "beeframe/encoder/Captions"
import { BURN_IN_STYLE, encode } from "beeframe/encoder/Encode"
import { REPRODUCIBLE } from "beeframe/encoder/Coding"
import { FilePathSource, FilePathTarget, Quality } from "mediabunny"

await encode({
  source: new FilePathSource("/srv/media/sintel/master.mov"),
  renditions: [{
    type: "video",
    codec: "avc",
    height: 720,
    quality: new Quality({ bitrate: 3_000_000 }),
    overlays: [{ png: readFileSync("/srv/brand/bug.png"), x: 1180, y: 40, scale: 0.5, opacity: 0.8, start: 0, end: 600 }],
    burnIn: { captions: parseWebvtt(readFileSync("/srv/media/sintel/en.vtt", "utf8")), fontFile: "/srv/fonts/Inter.ttf", fontSize: 36, style: BURN_IN_STYLE }
  }],
  keyFrameInterval: 2,
  targetOf: () => new FilePathTarget("/srv/media/sintel/720p-open.mp4"),
  hardwareAcceleration: REPRODUCIBLE,
  wholeIntervals: false,
  signal: AbortSignal.timeout(30 * 60_000)
})
```

Each of a video rendition's `overlays` draws a PNG, alpha and all, from `start` to `end` seconds of the source, its
top-left corner `x`, `y` pixels into the rendition's picture (the picture at the rendition's `height`), `scale` times
the PNG's own size and its alpha times `opacity`, each over the one before: FFmpeg's `overlay`, the PNG read by
`movie` from a `data:` URL. `burnIn` draws captions into the picture as open captions, each for its own time: the
`Caption`s that `parseWebvtt` or `parseSrt` read, centred at the bottom, white on a translucent box, in the font file
the host names (`drawtext`, which needs one) at `fontSize` pixels of the rendition's picture. It draws the captions'
text, line breaks kept, and not their styling, placement or vertical writing. FFmpeg's `subtitles` filter (libass)
crashes the process in the FFmpeg node-av bundles, so captions are drawn by `drawtext`. Each frame shows the overlays
and captions whose times hold its own timestamp: the source's for `encode`, and the channel's output timeline for
`encodeLive`, the one `actionsOf` is on, so an overlay runs on across a failover and over the slate. An overlay's
`fadeIn` and `fadeOut` ramp its opacity from nothing over that many seconds after its start and before its end, as
MediaConvert's image inserter fades. `motionOverlays` play an animation over the picture, as MediaConvert's motion
image inserter and video overlay: a PNG sequence at its `frameRate`, or a `Source`'s video (ProRes 4444 keeps its
alpha; any other picture plays as picture-in-picture), from `start`, `"once"` or `"loop"`ed until `end`, placed,
scaled and faded as an overlay is; a source's frames are decoded once when the rung starts and held as PNGs. A
`burnIn`'s `style` is MediaConvert's burn-in look: font colour and opacity, background box colour and opacity (0 for
none), outline colour and size, shadow colour, opacity and offset, and `position`; spread `BURN_IN_STYLE`, white on a
translucent black box bottom centre.

### Dolby audio

An audio rendition's `codec` may be `ac3` (Dolby Digital, `ac-3`) or `eac3` (Dolby Digital Plus, `ec-3`), through
FFmpeg's own encoders, at the source's channels — 5.1 from a 5.1 source — or the `numberOfChannels` it states. The mp4
carries the `dac3` or `dec3` box the codec needs, and `beeframe/packager` serves each in CMAF under HLS `CODECS`
`ac-3` or `ec-3`, in an audio group of its codec's own, and under DASH in an AdaptationSet of its own with the channels
in Dolby's scheme. Dolby Digital Plus with Joint Object Coding (Atmos) and Dolby AC-4 are not encoded: FFmpeg has
no encoder for either. Chrome on macOS decodes neither AC-3 nor E-AC-3, so a stream for browsers offers AAC beside them.

### Mezzanine and broadcast outputs

A video rendition's `codec` may also be `vp9` (libvpx), `mpeg2` (FFmpeg's `mpeg2video`: 8-bit, Main Profile 4:2:0 or, with `encoder: { profile: MPEG2_422 }`, 4:2:2 Profile, closed GOPs of at most 600 frames, `m2v1` in MOV, `mp4v` in MP4, `V_MPEG2` in Matroska, stream_type 0x02 in MPEG-TS, where the programme starts one frame in) or `prores` (FFmpeg's `prores_ks`), and its `container` any of
`mp4` (left out, the ABR ladder's one-track file), `mov`, `mkv`, `webm` or `mpegts`; an audio rendition's `container`
may also be `mp3`, `flac`, `wav`, `aiff`, `adts` or `ogg`. A codec its container cannot carry — ProRes in WebM, VP9 in MPEG-TS,
AAC in an MP3 file — is refused before anything is written.

An `mp4` or `mov` file's `moovPlacement` is MediaConvert's moov placement: `"progressive-download"`, the default, writes
its `moov` before the media, so a player or the origin reads the sample table from the file's first bytes; the file is
written to a scratch file in the system's temp directory first, then copied to the host's target with every `stco` and
`co64` chunk offset restated (each a `co64` once a moved offset passes 4 GiB), the rest byte for byte. `"normal"` writes
the `moov` after the media, as the muxer does, straight to the target with no scratch file. Stated on any other
container, it is refused.

A ProRes rung's `quality` is its profile, `prores("proxy" | "lt" | "standard" | "hq" | "4444" | "4444xq")`, written
under the profile's own four-character code (`apco`, `apcs`, `apcn`, `apch`, `ap4h`, `ap4x`): the 422 profiles 10-bit
4:2:2, the 4444 ones 12-bit 4:4:4. An AVC rung's `quality` may be `avcIntra(50 | 100 | 200)`,
AVC-Intra through x264's `avcintra-class`: every picture an IDR, class 50 10-bit 4:2:0 High 10 Intra at 960x720 or
1440x1080 (state `size: { width: 960, fit: "fill" }`), classes 100 and 200 10-bit 4:2:2 High 4:2:2 Intra at 1280x720
or 1920x1080, each at a frame rate x264 allows for its class; another size is refused. A `dnxhd` rung's `quality` is
`dnxhd(profile)`, through the fork's `encoderControls.dnxProfile`, under `DNXHD_FOURCC` (`AVdn`): a VC-3 class as
MediaConvert's `Vc3Class` names it (`"145"` CLASS_145_8BIT, `"220"` CLASS_220_8BIT, `"220x"` CLASS_220_10BIT), 1920x1080
at 25 or 29.97 with every frame its class's size (606,208 or 917,504 octets) and interlaced under `encoder.interlaced`,
another size refused; or a DNxHR profile (`"lb"`, `"sq"`, `"hq"`, `"hqx"`, `"444"`) at any size. An AIFF or Y4M file is an
input like any other, through `ALL_FORMATS`. Under `REPRODUCIBLE` libvpx, `mpeg2video` and `prores_ks` run on one thread, since `prores_ks`'s slice threads change
each frame's size from run to run, and every container repeats byte for byte, MXF through FFmpeg's bitexact flag.

A `MuxedRendition` writes one file holding a video rung and its audio, as a mezzanine or broadcast file does, where
the ladder's renditions stay a track per file for the packager: the video is a rung of the same decode, each audio an
audio rendition of the same audio decode, written as both arrive.

```ts
import { encode } from "beeframe/encoder/Encode"
import { prores, REPRODUCIBLE } from "beeframe/encoder/Coding"
import { FilePathSource, FilePathTarget, Quality } from "mediabunny"

await encode({
  source: new FilePathSource("/srv/upload/master.mov"),
  renditions: [
    { type: "muxed", container: "mov", video: { type: "video", codec: "prores", height: 1080, quality: prores("hq") }, audio: [{ type: "audio", codec: "pcm-s24", quality: new Quality({ bitrate: 1 }) }] },
    { type: "muxed", container: "mpegts", video: { type: "video", codec: "avc", height: 1080, quality: new Quality({ bitrate: 12_000_000 }) }, audio: [{ type: "audio", codec: "ac3", quality: new Quality({ bitrate: 384_000 }) }] }
  ],
  keyFrameInterval: 1,
  targetOf: ({ container }) => new FilePathTarget(`/srv/out/master.${container === "mov" ? "mov" : "ts"}`),
  hardwareAcceleration: REPRODUCIBLE,
  wholeIntervals: false,
  signal: AbortSignal.timeout(60 * 60_000)
})
```

An `MxfRendition` (`container: "mxf"`) writes MXF OP1a, the operational pattern broadcast delivery specifications such
as AS-11 are written against, as MediaConvert's MXF output does. `encode` writes the rung and its audio as fragmented
MP4 into `@mediabunny/server`'s `MxfTarget`, which remuxes it through FFmpeg's `mxf` muxer into a file in a temporary
directory, then copies that file whole to the `Target` `targetOf` returns, since MXF's footer partition and index tables
need a seekable file. The video is all-intra, `avcIntra(class)` (XAVC Intra is class 100 and up in MXF), ProRes or VC-3 (`dnxhd(profile)`), or
XDCAM HD422 (SMPTE RDD 9): an `mpeg2` rung of `encoder: { profile: MPEG2_422 }`, long GOP, its MPEG-2 frame-wrapped;
any other long-GOP rung is refused by name. The audio is `pcm-s24` or `pcm-s16`, and every channel of every audio rendition is a
mono track of its own, as AS-11 requires: a stereo rendition is two tracks, a 5.1 one six, a `remix` one track per row,
so a remix picks and orders the tracks; `numberOfChannels` is not a field of an MXF audio rendition. A rung of
`quality: d10(30 | 40 | 50)` is D-10 (SMPTE 356M, XDCAM IMX, MediaConvert's MXF profile D10): intra-only MPEG-2 4:2:2
Profile at 720x576 or 720x608 (25 fps) or 720x486 or 720x512 (29.97 fps), every frame exactly `rate / fps / 8` octets
through the fork's `encoderControls.d10`, written in MXF's D-10 mapping with its one audio rendition one AES3 track of 4
(or 8) channels. A picture coded past its fixed size (pure noise at 30 or 40 Mbit/s) is refused by the muxer. Any other codec
(AAC, AC-3) is refused before anything is written. `startTimecode` is the first frame's `hh:mm:ss:ff` (`hh:mm:ss;ff`
for drop frame), written as the file's timecode track; `MXF_START_TIMECODE` is `10:00:00:00`, where AS-11 UK DPP puts
the programme's first frame.

```ts
import { encode, MXF_START_TIMECODE } from "beeframe/encoder/Encode"
import { avcIntra, REPRODUCIBLE } from "beeframe/encoder/Coding"
import { FilePathSource, FilePathTarget, Quality } from "mediabunny"

await encode({
  source: new FilePathSource("/srv/upload/programme.mov"),
  renditions: [{
    type: "muxed",
    container: "mxf",
    video: { type: "video", codec: "avc", height: 1080, quality: avcIntra(100) },
    audio: [{ type: "audio", codec: "pcm-s24", quality: new Quality({ bitrate: 1 }) }],
    startTimecode: MXF_START_TIMECODE
  }],
  keyFrameInterval: 1,
  targetOf: () => new FilePathTarget("/srv/out/programme.mxf"),
  hardwareAcceleration: REPRODUCIBLE,
  wholeIntervals: false,
  signal: AbortSignal.timeout(60 * 60_000)
})
```

Under `REPRODUCIBLE` the muxer runs with FFmpeg's bitexact flag, so its UMIDs repeat with the essence.

### Audio codecs, sample rates and remixing

An audio rendition's `codec` may also be `mp2` (in MOV, Matroska or MPEG-TS), `mp3`, `flac`, `pcm-s16` or `pcm-s24`, or big-endian `pcm-s16be` or `pcm-s24be`, MediaConvert's AIFF in an `aiff` file (lossless, so their `quality` is unread).
`sampleRate` resamples it; left out, the source's rate is kept where the codec encodes it and 48 kHz otherwise.
`numberOfChannels` mixes by FFmpeg's default matrix for 1, 2, 4, 6 or 8 channels. `remix` is MediaConvert's channel
mapping: one row per output channel, each the linear gain of every input channel (MediaConvert's dB levels are
`20 * log10` of these), through FFmpeg's `pan`; `BS775_DOWNMIX` is ITU-R BS.775's 5.1 to stereo.

```ts
{ type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), remix: BS775_DOWNMIX }
```

`tracks` is MediaConvert's audio selector: the input's audio tracks a rendition is made from, each `PRIMARY_AUDIO`
(the default track, else the first; what a rendition without `tracks` takes), `{ index }` from 0 among its audio
tracks, `{ pid }` of an MPEG-TS input, or `{ language, otherwise }` by ISO 639-2 code, else what `otherwise` selects.
Several tracks join their channels in order, which `remix` and `numberOfChannels` then mix, so an MXF's mono tracks
make one stereo rendition; they must share a sample rate. Each rendition states its `language` (ISO 639-2, as
MediaConvert's language code), else its first track's, which the origin lists as HLS `LANGUAGE` and DASH `@lang`, and
renditions of different selections decode side by side. A clip whose input lacks a selected track is silence, and a
selection no input has is refused. A track's language is read from MP4, MOV and Matroska, and from an MPEG-TS PMT's
ISO_639_language_descriptor. `{ source, track }` is MediaConvert's external audio file: the track `track` selects of
another file, read on its input's own timeline, so each clip plays the same seconds of it, beside or joined with the
input's own tracks. `audioRenditionsOf(source, rendition)` is MediaConvert's dynamic audio selectors: one rendition per
audio track of `source`, each selecting it by index and stated in its language.

### Encrypted inputs

`beeframe/encoder/Decrypt`'s `decryptedSourceOf(file, { mode, key, iv })` is MediaConvert's input decryption: a file
encrypted whole by AES-CTR (`iv` the first counter block) or AES-CBC (PKCS#7) read range by range as the demuxer asks,
or by AES-GCM (12-byte `iv`, the tag its last 16 bytes) authenticated whole before anything is decoded, as a `Source`
`encode` takes. The key is passed in clear: unwrapping it (SPEKE, KMS) is the host's.

```ts
const ladder = [
  { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), tracks: [{ language: "spa", otherwise: PRIMARY_AUDIO }] },
  { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }), tracks: [{ index: 0 }, { index: 1 }] }
] as const
```

### Embedded captions

The CEA-608 and CEA-708 an AVC or HEVC source carries in its SEI ride on the frames encoded from it in every AVC and
HEVC rung, frame for frame, as in a live channel (below), and its CEA-608 in every MPEG-2 rung's SCTE-20 user data
(`CODECS`' `captions`). A frame `wholeIntervals` holds past the source's end carries none.
A rung's `embeddedCaptions` writes sidecar captions (any parsed `Caption`s) into its SEI or SCTE-20 instead, as MediaConvert's
embedded destination: pop-on CC1, loaded on the first frame at or past a caption's start and erased on the first past
its end, at most 31 pairs a frame, and with `cea708: true` the same caption upconverted onto CEA-708 service 1 after it
(window 0 deleted and defined visible at the bottom centre with a row per line, 32 columns, then its text), AVC and
HEVC only, since SCTE-20 carries CEA-608 alone.

An `mpegts` rendition's `subtitleStreams` write captions (any `Caption`s: parsed files, or what `extractCea608` and
`extractCea708` read) as streams of their own, each on its PID and listed in the PMT, as MediaConvert's teletext and
DVB-Sub destinations: `{ type: "teletext", page, language }` a teletext subtitle page (EN 300 706, EN 300 472, its
teletext_descriptor), and `{ type: "dvb-sub", compositionPage, language, displayWidth, displayHeight, fontFile,
fontSize, style }` DVB subtitles (EN 300 743, its subtitling_descriptor), each caption drawn as a burn-in draws it into
a bitmap of at most 15 colours.

### Clips and stitched inputs

`source` may be a list of inputs in place of one, as MediaConvert's inputs with their input clippings: each
`{ source, clips }`, its clips seconds of its own timeline (`WHOLE` for all of it, `timecodeSeconds("01:00:10:00", 25)`
for a SMPTE timecode, `;` before the frames for drop-frame), each cut to the input's own start and end. The clips play
one after another on one output timeline, so the key frames stay on `keyFrameInterval`'s grid across every join, and
each clip's audio is cut at the sample or filled with silence to the clip's own length — an input with no audio is
silence — so every clip's audio starts where its video does. `wholeIntervals` rounds the whole timeline, cutting the
last clip or running it on past its input's end. Inputs whose video differs in colour are converted into the first's
(see Colour).

An input with no video plays its `videoGenerator` under its audio, as MediaConvert's video generator: black of a
`{ width, height }`, or a PNG held, at its `frameRate`. `padVideo: "black"` runs an input's clip to where its audio
ends, black after its video, as MediaConvert's pad video. `slowPal: { audio }` plays 23.976 or 24 frame-a-second film
at 25, every frame kept and the audio sped up with it, its pitch kept (`"pitch-corrected"`, `atempo`) or raised
(`"resampled"`); an input at any other rate is refused.

`availBlanking`, a PNG, replaces the picture of every video rendition, and silences every audio one, from each splice
out an MPEG-TS input's SCTE-35 signals to its return (its duration, or the splice in that ends it), as MediaConvert's
avail blanking; a splice out stating no duration blanks until its return, one stating 0 blanks nothing. An `mpegts` rendition's `scte35Pid` (`TS_SCTE35_PID`) passes those splice_info_sections through, as
MediaConvert's SCTE-35 passthrough: each distinct section once, its `pts_adjustment` restated so its splice lands at its
time on the output timeline (clips and slow PAL moved), written `SCTE35_PREROLL_SECONDS` (4) before it; the file is
then written from PTS 0. `esam` is MediaConvert's ESAM settings: `beeframe/encoder/Esam`'s `esamSplicesOf` reads a
Signal Processing Notification's `ResponseSignal`s at their `NPTPoint`s, each moved by `adAvailOffsetMs` (-1000 to
1000), as a splice_insert or a time_signal with its segmentation descriptor, or its `BinaryData` section restamped by
its pts_adjustment, and they are written and blanked beside the inputs' own.

An `mpegts` rendition's `m2ts` (`M2tsSettings`, `M2TS_DEFAULTS`) is MediaConvert's M2tsSettings, passed to the fork's muxer: `muxRate` bits per second at constant bit rate, null packets filling it (or `VBR`), the `patInterval`, `pmtInterval` and `pcrInterval` in seconds, the PAT's `transportStreamId` and `programNumber`, `service`, the SDT's service and provider name (or `NO_SDT`), and `aacFraming`, MediaLive's AAC raw format: `adts` (stream type 0x0F) or `latm` (LOAS/LATM, stream type 0x11, as DVB carries it), its StreamMuxConfig repeated every `latmConfigInterval` frames (`M2TS_DEFAULTS`: `adts`, 1); `dvbTime` (`DvbTime`, MediaConvert's DvbTdtSettings), a TDT on PID 0x14 every `interval` seconds (`TDT_INTERVAL`, 25) of the UTC time its `clock` states, and a TOT beside it for its `regions`, or `NO_TDT`; `network` (`DvbNetwork`, DvbNitSettings), a NIT on PID 0x10 with its `id`, `name` and `transportDescriptors` every `interval` seconds (`NIT_INTERVAL`, 10), or `NO_NIT`; an audio rendition that states `describesVideo` is audio description, its track's disposition visually impaired, which an MPEG-TS PMT states as audio_type 3 and an HLS master as `CHARACTERISTICS="public.accessibility.describes-video"`.

```ts
source: [
  { source: new FilePathSource("/srv/upload/programme.mov"), clips: [{ start: timecodeSeconds("00:00:10:00", 25), end: timecodeSeconds("00:12:00:00", 25) }] },
  { source: new FilePathSource("/srv/upload/credits.mov"), clips: [WHOLE] }
]
```

### Timecode and noise reduction

`timecodeBurnIn` draws each frame's timecode into the picture, as MediaConvert's timecode burn-in: `prefix` then the
timecode of the frame's time on the output timeline counted from `start` (MediaConvert's timecode source:
`EMBEDDED_TIMECODE`, `ZERO_BASED_TIMECODE`, `00:00:00:00`, or a specified start such as `01:00:00:00`), at `frameRate`; a `start` written
`HH:MM:SS;FF` labels every frame SMPTE drop-frame, two frame numbers (four at 59.94) skipped each minute but every
tenth, and is refused at a whole frame rate. `EMBEDDED_TIMECODE` is the first input's own start timecode, read by
`getStartTimecode()` from a `tmcd` track, an MXF TimecodeComponent, an HEVC time_code SEI or an H.264 pic_timing SEI
(an MPEG-TS input's too), drop-frame when it is, and
`ZERO_BASED_TIMECODE` when the input carries none, as MediaConvert falls back; it is `encode`'s alone. A rung's
`timecode`, in the same vocabulary, is MediaConvert's timecode insertion: its first frame's timecode, counted at the
rung's frame rate, written as a `tmcd` track in `mp4` and `mov` and, in `mpegts`, as an HEVC
time_code SEI or an AVC pic_timing SEI (its `pic_struct_present_flag` the fork's, for any track stating a timecode) on every frame. White on a black box
at `position` (`top-left` to `bottom-right`), `fontSize` pixels high in `fontFile`, through `drawtext` computing it
from each frame's own time. `noiseReducer` denoises the scaled picture before it is sharpened, each of MediaConvert's
kernels through the FFmpeg filter nearest it, `strength` in that filter's own unit:

| `filter` | MediaConvert | FFmpeg |
| --- | --- | --- |
| `hqdn3d` | spatial | `hqdn3d`, luma spatial strength (4 its default) |
| `nlmeans` | — | `nlmeans`, non-local means (1 to 30) |
| `bilateral` | bilateral | `bilateral`, spatial sigma |
| `mean` | mean | `avgblur`, radius |
| `gaussian` | gaussian | `gblur`, sigma |
| `lanczos` | lanczos | scaled down by `1 + strength` and back up, both by Lanczos |
| `sharpen` | sharpen | `unsharp`, luma amount |
| `conserve` | conserve | `removegrain` mode 1 (each pixel clamped to its neighbours' range), `strength` passes |
| `temporal` | temporal | `hqdn3d` temporal alone, luma and chroma temporal strength |

## Thumbnails and frame capture

`writeThumbnails` writes the trick-play sheets `beeframe/packager`'s `Thumbnails` serves, so a VOD gets trick play with
no sheets made by hand. What it returns is the `ThumbnailSpec`, but for its `id` and where each sheet is read back:

```ts
import { writeFile } from "node:fs/promises"
import { writeThumbnails } from "beeframe/encoder/Thumbnails"
import { FilePathSource } from "mediabunny"

const sheets = await writeThumbnails({
  source: new FilePathSource("/srv/media/sintel/master.mov"),
  tile: { width: 160, height: 90 },
  layout: { columns: 5, rows: 2 },
  secondsPerTile: 2,
  format: "jpeg",
  quality: 80,
  write: (n, bytes) => writeFile(`/srv/media/sintel/thumbs/${n}.jpg`, bytes),
  signal: AbortSignal.timeout(30 * 60_000)
})
const thumbnails = [{ ...sheets, id: "thumbs", sheet: (n: number) => `file:///srv/media/sintel/thumbs/${n}.jpg` }]
```

Tile `i` is the frame shown at `i * secondsPerTile`, fitted inside the tile with its aspect kept; sheets are numbered
from 1, `columns * rows` tiles each, across the source's whole duration — the duration the packager's
`windowOfDuration` counts sheets over, so the HLS image playlist, its `EXT-X-TILES` and the DASH image adaptation set
list exactly the sheets written. The last sheet's empty cells are black. `format` is `jpeg` (full-range BT.601, as
JFIF reads it) or `webp`; `quality` runs from 1 to 100. `bandwidth` is the largest sheet's bits over the seconds one
sheet covers. `captureFrames({ source, times, height, format, quality, signal })` gives one image per time, such as a
poster frame, its width keeping the frame's aspect.

`sourceThumbnailsOf({ source, everySeconds, height, quality, targetOf, onThumbnail, signal })` is MediaConnect's source
thumbnails over a live source: the frame shown every `everySeconds` of its own timeline from its first, a JPEG as
`captureFrames` writes one, written to `targetOf(n)` and reported to `onThumbnail` (`{ n, timestamp, bytes }`) as soon
as it is taken. A relay's standby input is one through its tap (`beeframe/relay`'s `onInputPackets` into a
`ReadableStreamSource`). It resolves when the source ends or `signal` aborts.

## Loudness

`beeframe/encoder/Loudness` measures ITU-R BS.1770-4 integrated loudness (K-weighted, gated at -70 LUFS and 10 LU
below), EBU Tech 3342 loudness range and BS.1770-4 Annex 2 true peak, in plain functions over planar samples
(`LoudnessMeter`). `beeframe/encoder/Normalise`'s `normalise({ ...NORMALISE_DEFAULTS, source, rendition, loudness, truePeak, target, signal })`
writes an audio rendition at `loudness` — `EBU_R128` (-23 LUFS) or `ATSC_A85` (-24 LKFS), a required argument — with no
true peak over `truePeak` (`EBU_R128_TRUE_PEAK`, -1 dBTP; `ATSC_A85_TRUE_PEAK`, -2 dBTP): a linear gain, then a
look-ahead true-peak limiter for what the gain pushes over the ceiling. It measures what the encoder wrote, and an
encode more than `tolerance` (0.5 LU in `NORMALISE_DEFAULTS`) off the target, or over the ceiling once the codec has had its say, is
tried again with the error taken off, up to `attempts` (4) times. `measureLoudness(source, signal)` measures any source.

Inside `encode`, an audio rendition's `loudness: { target, truePeak }` normalises it as MediaConvert's audio
normalisation does: its own sound — the tracks it selects, remixed, resampled and clipped as it is encoded — measured
whole in one decode beside every other such rendition's, then encoded at the one gain that reaches `target` through the
same limiter under `truePeak`. A 5.1 rendition and its stereo downmix are each brought to the target.

## Captions and subtitles

`beeframe/encoder/Captions` reads and writes WebVTT (`parseWebvtt`, `webvttOf`), TTML in the IMSC1 Text Profile
(`parseTtml`, `ttmlOf(captions, language)`), SMPTE-TT (`smpteTtOf(captions, language)`, the same document under SMPTE ST
2052-1's full profile and namespace, which `parseTtml` reads) and EBU-TT-D (`ebuTtDOf(captions, language)`, EBU Tech
3380, with the same regions and styles, which `parseTtml` reads), all three the fork's `ttmlDocumentOf`, the document
its `stpp` samples carry: a caption's spans are its cue's `runs`, and its box, alignment and vertical text its
`placement`, one region per distinct box and an unplaced caption in the default bottom one (`r0`). SAMI (`parseSami`, `samiOf(captions, language)`), EBU-STL (`parseEbuStl(bytes)`,
EBU Tech 3264: each subtitle's text across its extension blocks, timed from the programme start at the disk format
code's 25 or 30 fps, italics, underline, teletext colours and ISO 6937 accents), SubRip (`parseSrt`, `srtOf`) and Scenarist SCC (`parseScc(text,
frameRate)`, `sccOf(captions, frameRate)` at `SCC_FRAME_RATE`, 29.97, drop-frame or not), through one `Caption`: its
start and end in milliseconds, styled spans (bold, italic, underline, colour), alignment, a placement box, vertical
text and a voice. Timing is kept to the millisecond in every direction, and SCC's to the frame: `parseScc` decodes
CEA-608 CC1 with the same decoder as `extractCea608`, and `sccOf` writes pop-on as MediaConvert does — the lines on the
bottom rows, loaded before the caption, shown by an end of caption on its start frame and erased on its end frame,
control codes sent twice, odd parity — dropping styles and placement and refusing text 608 cannot carry. `extractTimedText(source)`
reads a source's first TTML subtitle track through `parseTtml`, each document its packets hold: MediaConvert's captions
selector over an IMF input's timed text, an MXF timed text track file (SMPTE ST 2067-5) holding one IMSC document for the
whole composition, timed from its packet's start, read as UTF-8; and an IMF CPL's subtitle sequence, read through the fork's IMF
reading, one packet a cut and a repeat, each document moved by its packet's `timestamp` less the `sourceTimestamp`
its side data states and its captions clipped to the packet. Its captions are what `burnIn` and
`embeddedCaptions` take. `beeframe/encoder/Cea608`'s `extractCea608(source, channel)` reads the
CEA-608 captions of one channel (`Cea608Channel` 1 to 4, as MediaConvert's 608 channel number: CC1 and CC2 in field 1,
CC3 and CC4 in field 2, its XDS skipped) an AVC or HEVC video carries in its SEI, or else an MXF source in its SMPTE
ST 436M ancillary data track (the fork's `getAncillaryFrames` and `ancillaryCaptionsOf`) — pop-on, roll-up and paint-on, with PAC rows and indents,
mid-row styles and the special and extended characters — each timed by the frame that carried it, so the captions
`beeframe/packager` writes come back frame-exact. `beeframe/encoder/Cea708`'s `extractCea708(source, service)` reads one
CTA-708 DTVCC service (1 to 63, as MediaConvert's 708 service number) into the same `Caption`s: the text of the
windows it displays, from DisplayWindows or a visible DefineWindow to the hide, clear or delete that ends it. Both
read the SEI of a codec whose pictures carry it (`CODECS`' `captions`), and a video of any other codec gives none.

What a target cannot carry is dropped:

| from | to WebVTT | to TTML | to SRT |
| --- | --- | --- | --- |
| WebVTT | | the voice (`<v>`); a `line` given as a line number; REGION, STYLE and NOTE blocks; ruby | the voice; vertical text; placement beyond the nearest of the nine `{\anN}` positions; cue identifiers |
| TTML | a colour outside WebVTT's eight default classes; times finer than a millisecond; backgrounds, fonts, sizes, outlines; animation (`<set>`) and timing on spans | | as for WebVTT, and vertical text and placement beyond `{\anN}` |
| SRT | a colour outside WebVTT's eight default classes; tags other than `b`, `i`, `u`, `font color` and a leading `{\anN}` | the same tags | |
| CEA-608 | the 608 row grid, kept only as a placement box; flash; background attributes | as for WebVTT | as for WebVTT |

A CEA-608 roll-up caption has no end of its own: each shows until the next carriage return rolls it up, until it is
erased, or until the video ends.

For the testing tool, `transcode` writes one rendition's muxed mp4 from a `Mezzanine`:

```ts
import { transcode } from "beeframe/encoder/Encoder"

await transcode(
  { codec: "hevc", height: 720, frameRate: 24000 / 1001, keyFrameInterval: 2 },
  "./master.mp4",
  "./hdr10-720p.mp4",
  AbortSignal.timeout(10 * 60_000)
)
```

`transcode(mezzanine, from, to, signal)` is `encode` of one rung, its audio, where the source has any, beside it as AAC in one mp4: a key frame every `mezzanine.keyFrameInterval` seconds (1, 2, 4 or 6: the segment length the packager cuts), `REPRODUCIBLE`, and stopped when `signal` aborts. `frameRate` `undefined` keeps the source's. The colours are the source's as `encode` keeps them: an HDR10 or HLG source stays 10-bit BT.2020 with its static metadata.

`beeframe/encoder/Sources` writes the synthetic source videos beeframe encodes its generated streams from, named in `SOURCES` (`long.mp4`, `hdr10-720p.mp4`, `hlg-720p.mp4`, `uhd-2160p.mp4`, `vfr-1080p.mp4`). `writeSource(source, file, signal)` paints and encodes one on a software encoder, so it is the same bytes on every machine; a caller that needs a whole file under the final name writes to another and renames it.

## Live

`encodeLive` is a live encoder in the place of AWS Elemental MediaLive: live mediabunny `Input`s in, an ABR ladder
encoded as they arrive, and each track pushed as CMAF with [DASH-IF Live Media Ingest](https://dashif.org/Ingest/)
Interface-1 through the host's `fetch` to any receiver — `beeframe/ingest`'s, which the origin serves live.
`Live` conducts the channel; `LiveInputs` holds the input types and what an input's bytes are scanned for,
`LiveOutputs` every output container and the frame captures, each one implementation on relay's `outputLinksOf`,
`LiveText` the text track (`liveTextOf`: what airs, its burned-in captions, embedded-caption reading and each pushed
fragment), `LiveTiming` the channel's timing epsilon, and `Splices` the SCTE-35 section scanner and avail fold
`encode` shares.

```ts
import { SrtTarget } from "@mediabunny/server"
import { BLACK, encodeLive, LIVE_DEFAULTS, NORMALISATION_MAX_GAIN, NORMALISATION_WINDOW_SECONDS, scheduled } from "beeframe/encoder/Live"
import { NO_DVB_SUBTITLES, NO_TELETEXT, NO_TEXT_TRACK } from "beeframe/encoder/LiveInputs"
import { NO_PASSTHROUGH, TS_SCTE35_PID, TS_TIMED_METADATA_PID } from "beeframe/encoder/LiveOutputs"
import { PRIMARY_AUDIO } from "beeframe/encoder/Audio"
import { M2TS_DEFAULTS } from "beeframe/encoder/Encode"
import { noInputErrors, noOutputErrors } from "beeframe/relay/Relay"
import { EBU_R128, EBU_R128_TRUE_PEAK } from "beeframe/encoder/Loudness"
import { type Input, Quality } from "mediabunny"

declare const contribution: (signal: AbortSignal) => Promise<Input>
declare const backup: (signal: AbortSignal) => Promise<Input>

await encodeLive({
  inputs: [
    { name: "contribution", open: contribution, teletextPage: 888, textTrackPage: 888, dvbSubtitles: { language: "eng" }, audioTrack: PRIMARY_AUDIO },
    { name: "backup", open: backup, teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }
  ],
  ...LIVE_DEFAULTS,
  audioNormalisation: { loudness: EBU_R128, truePeak: EBU_R128_TRUE_PEAK, windowSeconds: NORMALISATION_WINDOW_SECONDS, maxGain: NORMALISATION_MAX_GAIN },
  frameCaptures: [],
  onInputError: noInputErrors,
  outputs: [{ name: "distribution", tracks: ["v0", "a0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: TS_TIMED_METADATA_PID, m2ts: M2TS_DEFAULTS, targetOf: () => new SrtTarget("srt://distribution.example:9000?transtype=live", { latencyMs: 120 }) }],
  onOutputError: noOutputErrors,
  slate: BLACK,
  renditions: [
    { type: "video", codec: "avc", height: 720, quality: new Quality({ bitrate: 3_000_000 }), burnInDvbSubtitles: { fontFile: "/srv/fonts/Inter.ttf", fontSize: 24 } },
    { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }
  ],
  segmentSeconds: 2,
  hardwareAcceleration: "prefer-software",
  actionsOf: scheduled([
    { at: 600, action: { type: "splice", command: "splice_insert", id: 1, out: true, duration: 30 } },
    { at: 600, action: { type: "slate", until: 630 } },
    { at: 630, action: { type: "splice", command: "splice_insert", id: 1, out: false, duration: null } }
  ]),
  push: fetch,
  receiver: "https://ingest.example/live/",
  channel: "ch1",
  signal: AbortSignal.timeout(6 * 60 * 60_000)
})
```

`LIVE_DEFAULTS` is every limit a channel spreads and overrides, unlocked, cut on the segment grid alone, blanking no avail and blacking nothing out, an ended input lost and a lost one slated at once: its loss, black and silence failover, its input drain and
MPEG-TS scan window (`tsScanBytes`) and largest `emsg` (`emsgBytes`), its outputs' backlog, reconnect and drain, those of `beeframe/relay`'s `RELAY_DEFAULTS`, and the `clock` all of them and the slate's pace are timed by (`MONOTONIC_CLOCK`), and the `wall` clock an unlocked channel's segment names and event ids are dated by as it begins (`SYSTEM_CLOCK`). A rung is
encoded and sized as `encode` encodes and sizes it, and refused as `encode` refuses it, before the channel starts. A scheduled
`switch` to an input the channel does not have is reported to `onInputError` under the name it states, and skipped.

An input's `open(signal, urlPath)` is given a signal that aborts when the channel stops, and `encodeLive` returns only once every input's read has ended, so a listener it opened is released. An input that fails to open or decode is reported to `onInputError(name, error)` (`noInputErrors` for none) and opened again.

Rungs are pushed as tracks `v0`, `v1`… and `a0`… — `init.cmfv` once, then `<session>-<n>.cmfv` — with a key frame
opening every `segmentSeconds` segment. Each segment's push states its media quality confidence score in
`CMSD-Static` under `com.amazonaws-mqcs`, as MediaLive does for MediaPackage: the share, 0 to 100, of the channel's
pictures over that segment's span that came from an input, were not black (counted only when `blackSeconds` is not
`NEVER`) and not under a silence past `silenceSeconds`, so the slate after a loss scores 0. An audio rung states its
`language`, else that of the track it reads on the input on air when it opens (`und` from an MPEG-TS input). A segment is pushed as soon as it is complete, and the rung's encoder waits for
the push, so a slow receiver slows the encoder and misses no segment.

`outputLocking: PIPELINE_LOCKING` is MediaLive's pipeline locking, for a `STANDARD` channel's two pipelines: the
channel opens on its input's first picture at or past a whole multiple of `segmentSeconds` of the input's own
timeline, keeps the input's timestamps for its picture and its sound, and numbers each segment by that multiple
(`<n>.cmfv`, `<n>.cmfa`). Two channels fed the same input, started at any moments, then push the same segments,
key frame for key frame, under the same names and times, which `beeframe/ingest` takes as two pipelines of one
channel and picks between segment by segment with `pipelineChoice`, by the score each segment's push states. Every track, audio included, is cut on the input's absolute grid: the fork's segmenter is told, from
where each segment actually starts, that it ends at the next whole multiple of `segmentSeconds`
(`nextSegmentBoundary`), and cuts at the first packet at or after it. A pipeline started late opens on a partial
audio segment, and cuts on the same boundaries as the other after it. `UNLOCKED`, the default, opens on the first
picture and names segments `<session>-<n>`.

`outputLocking: EPOCH_LOCKING` (or `{ epoch }`, any `Clock` dating the UTC epoch) is MediaLive's epoch locking: the
channel opens on the first picture it is handed once `epoch` reaches a whole multiple of `segmentSeconds`, its timeline
is the epoch in seconds from that multiple on, and every segment is numbered by its multiple (`<n>.cmfv`), so channels
fed different inputs, started at any moments, push the same names for the same wall-clock seconds; scheduled actions
are then timed on the epoch too. From its opening the timeline runs at the inputs' own pace.

`cutAtSplices: true` is MediaLive's IDR at a SCTE-35 splice point: a splice an input carries forces a key frame on
the picture at its splice time and opens a new segment of every rung there, the grid's segments carrying on either
side; under `PIPELINE_LOCKING` that segment is named `<n>-<milliseconds past n>`. Audio and video cut on the same
instruction: while a segment starts before a splice pending ahead of the next grid line, it ends at the splice, the
audio on its first frame at or after it. A scheduled `splice` already lands where a segment opens.

`availBlanking` is MediaLive's ad avail blanking: from each splice out (a `splice_insert` with
`out_of_network_indicator`, or a `time_signal` whose segmentation type starts a break), scheduled or carried, to its
return or the end of the duration it states (one stating none until its return, one stating 0 not at all, as `encode`'s,
both folded by `Splices`' `spansAfter`), every video rung shows that picture, fitted as the slate is, and every
audio rung is silent, the inputs read and timed on throughout. Pass the `slate` to blank with it, another image, or
`NO_AVAIL_BLANKING`, the default.

`blackout` is MediaLive's network end blackout: from a SCTE-35 segmentation of `NETWORK_END` (0x51), scheduled as a
`time_signal` or carried, to one of `NETWORK_START` (0x50), every video rung shows that picture, fitted as the slate is,
and every audio rung is silent, over any avail blanking. `NO_BLACKOUT` is the default.

A channel keeps going when its feed does not. `inputs` lists the inputs in order of preference, each a name and a
function that opens it; every input is read and decoded all the time, and the channel encodes the first one that is live. An input
that has delivered nothing for `lossSeconds` (`LOSS_SECONDS`, 1 s) is lost, disposed and opened again, as one that
ends is, and every input still open is disposed when the channel stops. A disposed `NetworkSource` closes once the read
it has in flight settles, which nothing interrupts, so up to its `readTimeout` later: a little past `lossSeconds` keeps a
teardown prompt. A lost input whose source is a `ReadableStreamSource` (`NetworkSource`, `RtmpSource`, `RistSource`) is
ended first, so its demuxer emits the packets it holds and its decoder flushes: every frame of the bytes it delivered is
encoded before the channel moves on, waiting at most `drainSeconds` (`DRAIN_SECONDS`, 2 s) before it is disposed. On a loss the channel fills the second it waited with `slate` (`BLACK`, or the host's own picture,
fitted to each rung) and silence, and moves at once to the next live input; with none, it stays on the slate at the wall clock's pace. A
preferred input that comes back is moved to only where a segment opens, so that segment opens on it. An input moves
as a whole, as a broadcast encoder's does: the move is decided on the video, at the frame it starts on, and the audio
follows to the same input at the audio frame nearest it, mapped by the same offset, so picture and sound stay within
half an audio frame of each other however many moves there are, and the channel never carries one input's picture
with another's sound. An input whose audio stops while its video goes on keeps the channel with silence once its audio
has said nothing for `lossSeconds`, since an input is lost by its picture, as a broadcast encoder's input loss is.
An HLS input, MediaLive's HLS pull input, is an `Input` over the fork's `UrlSource` read with its `HLS` format, which
follows a live playlist as it grows; it arrives a segment at a time, so its pictures are played out on the `clock`
`hlsBufferSeconds` (`HLS_BUFFER_SECONDS`, 12 s) behind the first it delivers, and an origin that stops answering leaves
it lost once that buffer has played out. Its SCTE-35 and timed ID3 are the input's `inbandEvent`s, which the fork's HLS
reader forwards from its segments (an MPEG-TS segment's SCTE-35 PID and ID3 PES, an fMP4 segment's `emsg`) and its
playlists (`EXT-X-DATERANGE` `SCTE35-CMD`, `-OUT` and `-IN`, at their `START-DATE`) on the input's timeline: a section
at the time its event states (its `pts_adjustment` restated so its splice lands there), or, undated, at its own `pts_adjustment` plus `splice_time`, and an ID3 tag at its time,
each then carried as an MPEG-TS input's is. A host that expects its origin to flap passes `quietRetries: true` to the
`UrlSource`, so the fork does not log each retried request.
An input also fails over, as MediaLive's `VideoBlackDetected` and `AudioSilenceDetected` failover conditions do, when
every pixel of its every picture has been at or below `blackLevel` of full code value (`BLACK_LEVEL`, 0.1: 25 of 255,
102 of 1023; luma for YUV, each of R, G, B for RGB) for `blackSeconds` (`BLACK_SECONDS`, 2 s) of its own timeline, or
every sample of its main audio (the first audio rendition's track) at or below `silenceLevel` (`SILENCE_LEVEL`, -50 dBFS) for `silenceSeconds`
(`SILENCE_SECONDS`, 2 s); `NEVER` turns either off. Such an input is still delivering, so it is not disposed: the
channel moves at once to the next input that is neither lost, black nor silent, or the slate, and back to it where a
segment opens once it shows a picture or a sound again.

`repeatFrameSeconds` is MediaLive's input loss behaviour `RepeatFrameMsec`: on a loss the input's last picture is
repeated for that long (`REPEAT_FRAME_SECONDS`, 1 s, MediaLive's default) before the slate; `NO_REPEAT_FRAME`, the
default, shows the slate at once.

A file input ends of itself. `inputEndAction` is MediaLive's input end action: under `NO_END_ACTION`, the default, an
input that ends is lost like any other; under `SWITCH_AND_LOOP_INPUTS` the input on air that ends is opened again at
once and plays on from its start, the timeline unbroken, unless a `follow` switch is held, whose input then airs. An
input's `clip: { start, end }` is MediaLive's input clipping, in seconds of the input's own timeline: every picture and
sound before `start` is dropped and the input ends at `end`, each time it is opened. An input opened again this way is
not lost while it opens: the channel airs it from its first picture.

`inputPreference` and `errorClearSeconds` are MediaLive's automatic input failover settings. Under
`PRIMARY_INPUT_PREFERRED`, the default, an input earlier in `inputs` than the one on air that has failed (lost, black
or silent, once it has been heard) is returned to only after it has met none of those conditions for
`errorClearSeconds` (`ERROR_CLEAR_SECONDS`, 1 s) on `clock`, so a flapping primary is not switched to every segment.
Under `EQUAL_INPUT_PREFERENCE` the input on air becomes the preferred one, so the channel stays on a backup while it is
healthy; a scheduled `switch` still moves it. An input that delivers no sound at all is not silent, only
without audio, as above.
Every move keeps
each rung's timeline: segment numbers run on, decode times stay continuous, and every segment opens on a key frame, so
the receiver sees one track with no hole, no discontinuity and no new Period. A rung's size and frame rate are those
of the primary's first frame, or of the first live input's if the primary says nothing for `lossSeconds` from the start,
and every audio rung takes its `sampleRate`, or else the first input's sound's, for its whole life, so every input's
audio is at that rate. A rung is a `LiveRendition`: it mixes by `numberOfChannels` or by `remix`, `encode`'s channel
matrix, each row's gains one per channel of the input on air (a row of another length fails the channel), and states no `container`,
since the push is CMAF, and runs no second pass, so a QVBR rung's `maxAverageBitrate` is `null`.

`actionsOf(after, at)` is the host's schedule, asked once as each segment opens — at `at`, on the channel's output
timeline, which is its segments' own timestamps; segments open every `segmentSeconds` from the channel's first frame —
for the actions due after `after`, where the segment before it opened. `noActions` schedules nothing, and
`scheduled([{ at, action }])` applies each action of a fixed list at the first segment opening at or after its `at`.
Each action lands exactly where that segment opens:

- `{ type: "splice", command, id, out, duration }` writes a SCTE-35 `splice_insert` or `time_signal` (a Provider
  Placement Opportunity start or end, or, with `segmentation: { typeId, upid }`, the segmentation_type_id and UPID it
  states, as MediaLive's scheduled time signal does: `{ typeId: 0x30, upid: textUpidOf(UPID_TYPES.adId, "ABCD0001000H") }`),
  built with `beeframe/scte35`, its splice time where the segment opens, into
  an `emsg` (`urn:scte:scte35:2013:bin`, SCTE 214-1) in that segment of every rung, as DASH-IF Live Media Ingest
  carries one; `beeframe/ingest` reads it and the origin states it as an HLS `EXT-X-DATERANGE` and a DASH
  `EventStream` at that time.
- `{ type: "switch", input }` makes the named input the preferred one, the others after it in their order: the channel
  moves to it there if it is live, and failover runs on from the new order. With `follow: true` it is MediaLive's
  follow mode at the end of the input on air: held until that input ends of itself, when the named input is opened
  again from its start and aired from its first picture. With `urlPath` it is MediaLive's dynamic input: the input is
  opened again with `open(signal, urlPath)`, the host filling its own `$urlPath$`, from this segment (or, under
  `follow`, at the end), and aired from its first picture.
- `{ type: "slate", until }` shows the slate, with silence, from there to the first segment opening at or after `until`.
- `{ type: "pause", paused }` is MediaLive's pause: `true` shows the slate, with silence, from there until a `pause`
  whose `paused` is `false`, which ends it where its segment opens; the inputs are read and failed over on throughout,
  so the channel comes back on whichever is live, and the timeline runs on unbroken.
- `{ type: "id3", id3 }` is MediaLive's HLS timed metadata and ID3 segment tagging: `id3`, a whole ID3v2 tag the host
  composes (a `TXXX` an audience-measurement SDK reads, say), goes into that segment of every rung as an `emsg` after
  AOM's Carriage of ID3 Timed Metadata in CMAF (`https://aomedia.org/emsg/ID3`, its duration `0xFFFFFFFF`), timed where
  the segment opens, into every HLS output that passes timed metadata through, and on every MPEG-TS output's `timedMetadataPid` as a timed ID3 PES (`TS_TIMED_METADATA_PID`, 502,
  MediaLive's default; stream type 0x15 with an `ID3 ` metadata_descriptor, stream_id 0xBD, as Apple's Timed Metadata for
  HTTP Live Streaming states, and as FFmpeg reads `timed_id3`). Returned for every segment, it tags each.
- `{ type: "activateImage", layer, image, duration }` and `{ type: "deactivateImage", layer }` are MediaLive's static
  image activate and deactivate: `image` (an `overlays` entry's `png`, `x`, `y`, `scale` and `opacity`) is drawn over
  every video rung from where the segment opens, on `layer` (drawn in layer order, lowest first, over the rung's own
  `overlays`), replacing what that layer showed, for `duration` seconds or, when `null`, until its layer is
  deactivated. Over an input and the slate alike, as `overlays` are.

A SCTE-35 section an input carries — on its MPEG-TS SCTE-35 PID, found in the last `tsScanBytes` it delivered, or in a
fragmented input's version 1 `emsg`, its boxes walked as they arrive, or among an HLS input's `inbandEvent`s — is written as a `splice` is, and an ID3 tag one carries (a timed ID3 PES, an `emsg` of `ID3_EMSG_SCHEME`, an HLS `inbandEvent`) as a scheduled `id3` is,, once however often it is sent, at its own splice
time moved onto the channel's timeline (its `pts_adjustment` restated to match), if that input is on air at the frame
of that time. The slate carries none, and a section that states no time is not carried. A fragmented input with a box that states a size smaller than its own header, or an `emsg`
past `emsgBytes`, is reported to `onInputError` and its events are no longer read.

The CEA-608 and CEA-708 an AVC or HEVC input carries in its SEI (ATSC A/53 `cc_data`) ride on the frames encoded from
it in every AVC and HEVC rung, frame for frame: the fork's decoder states them on each decoded sample, the sample keeps
them through its resize, and the fork's encoder writes them into the SEI of the packet encoded from it, whichever
encoder runs. A frame stating more than `cc_count`'s 31 pairs carries none. A rung with a `frameRate` carries the pairs
of the frames it keeps; a frame it drops takes its own with it. The slate carries none.

An input's `textTrackPage` (`888`, say, or `NO_TEXT_TRACK`) pushes that teletext page as WebVTT text track `t0`
(`TEXT_TRACK`) beside the video and audio, in the language its teletext_descriptor states: `init.cmft`, then one
`wvtt` fragment beside each segment of the first video rung, named as that segment is (`<session>-<n>.cmft`) and
opening where it does, carrying each page shown in it, cut to it, from the frame its header's PTS falls on to the one
its page ends on. Only the input on air is carried: over the slate, or another input with no page, the segment is
empty. A channel with no input naming a page pushes no text track, and one that does must encode a video rendition.
`EMBEDDED_CC1` (or `"CC2"`, `"CC3"`, `"CC4"`: an `EmbeddedChannel`) in its place pushes that CEA-608 channel of the input's own AVC or HEVC SEI, as MediaLive's embedded
to WebVTT does, read by `extractCea608`'s decoder frame by frame, each caption from the frame that shows it to the one
that changes or erases it, in language `und`. `{ cea708Service: n }` (a `Cea708Service`, 1 to 63) pushes that CEA-708
service instead, as MediaLive's embedded 708 to WebVTT does: `Cea708`'s `cea708ReaderOf`, the one decoder
`extractCea708` reads a file with, fed each frame's `cc_data` pairs as they arrive, a caption the visible windows' text
from the frame that completes its packet to the one that hides, clears or deletes it.

`textFormat` is the text track's sample format: `WEBVTT_TEXT` (`wvtt`, in `LIVE_DEFAULTS`) or `TTML_TEXT`, a CMAF
text track of `stpp` samples (ISO/IEC 14496-30), as MediaLive's TTML captions in a CMAF ingest output: each fragment
one sample, the fork's TTML document of that segment's cues, its `begin` and `end` on the track's own media timeline
and its `tfdt` the segment's start. `EBU_TT_D_TEXT` pushes the same `stpp` samples as EBU-TT-D (EBU Tech 3380), the
fork's `ttmlProfile: "ebu-tt-d"` writer: `ttp:timeBase="media"`, `ttp:cellResolution="32 15"`, boxed styling and
`ebuttm:conformsToStandard` `urn:ebu:tt:distribution:2018-04`. The init states the profile a receiver signals: CMAF's
`im1t` brand under `TTML_TEXT`, and the EBU-TT namespaces in the `stpp` entry's `namespace` under `EBU_TT_D_TEXT`. An HLS output's own text rendition is WebVTT whichever
is pushed.

An audio rendition's `audioTrack` is the track it is made from, of whichever input is on air, as MediaLive's audio
selector per audio output: `PRIMARY_AUDIO`, or `{ index }`, `{ pid }` or `{ language, otherwise }` as an `encode`
rendition's `tracks` takes one, so one channel carries several languages. A rendition that states none takes its
input's own `audioTrack`. Renditions of one selection share a lane of each input's sound — its held samples, its
silence and its loudness normaliser — and every lane follows the same input switches as the picture. An input that
lacks the track a lane selects has no sound on that lane. Silence failover listens to the lane of the first audio
rendition, the programme's main audio.

An input's `teletextPage` (`888`, say, or `NO_TELETEXT`) carries an MPEG-TS input's teletext subtitles as those
captions, as MediaLive's teletext source to embedded captions does. Its PID is the private stream (type 0x06) whose
teletext_descriptor lists the page, found by the fork's `readMpegTsPrivateStreams` in the same `tsScanBytes`
the SCTE-35 sections are, and its PES payloads, read by `beeframe/ts`'s `pesReaderOf` on their PTS as the bytes arrive, are decoded by
`beeframe/encoder/Teletext`'s `teletextCuesOf(payloads, page, end)` after ETS 300 706 and EN 300 472: Hamming 8/4
addresses and headers, odd-parity text, the page shown from its X/0 header until the next header for that page (C4
erasing it first), the text inside its boxes on a subtitle page (C6), and the G0 Latin national option sub-set its
C12–C14 name. A page's 888 is magazine 8, sent as 0, with page byte 0x88. Each page is written as pop-on CEA-608 CC1,
as `sccOf` writes it, onto the frames of every AVC and HEVC rung, its time moved onto the channel's timeline as a
SCTE-35 section's is: loaded and shown at once on the frame its header's PTS falls on, as many pairs as `cc_count`
holds and the rest on the frames after, so a long page shows a frame late, and erased on the frame its page ends on,
or once the channel moves to another input or the slate. A page heard after the frame it falls on was encoded shows
from the next frame encoded. An input whose frames carry captions in their SEI keeps those, and its teletext page is
not carried.

An input's `dvbSubtitles` (`{ language: "eng" }` or `{ compositionPage: 1 }`, or `NO_DVB_SUBTITLES`) burns an MPEG-TS
input's DVB subtitles into the picture of each rung that states `burnInDvbSubtitles`, as MediaLive's DVB-Sub
source to a burn-in destination does; a rung that does not is left as it is. Its PID and pages are the service the
subtitling_descriptor (0x59) of a private stream (type 0x06) lists, found in the same `tsScanBytes`, and its PES
payloads are decoded by `beeframe/encoder/DvbSubtitles`'s `dvbSubtitleDecoderOf(pages)` after ETSI EN 300 743: page
composition (time-out, page state, regions), region composition (size, depth, CLUT, objects, fill), CLUT definition
(Y, Cr, Cb and T as BT.601, full-range or reduced entries, over the default 2-, 4- and 8-bit CLUTs), object data (2-,
4- and 8-bit pixel code strings with their run lengths and map tables, top and bottom fields on alternate lines, the
non-modifying colour, and character-coded objects: `object_coding_method` 1, a string of 16-bit character codes, read
as the ISO/IEC 10646 BMP since the table they index is a private agreement, shown as the set's `texts` at their place in
the region, in the foreground and background pixel codes its region composition states through the region's CLUT, and
kept across a normal-case update as its pixels are), display definition (720x576 when there is none) and end of display set. A set is shown from its
PTS until the next set's PTS or its page time-out, whichever comes first, and an empty page clears; `dvbDisplaySetsOf`
gives the sets of a run of payloads, in the display's coordinates, as RGBA. A PES still arriving at the end of a read is
decoded once it has arrived whole. Each set is moved onto the channel's timeline as a SCTE-35 section's is, scaled from
its display to each burning rung's picture, and drawn through the same overlay graph as `overlays`, over them, on every
frame from the one its PTS falls on to the one it ends on; each of its texts is written over it by `drawtext`, as
`burnIn`'s captions are, in `burnInDvbSubtitles.fontFile` at `fontSize` pixels of the subtitle display scaled to the
rung's picture, on a box of its background colour unless that is transparent, so a rung that burns DVB subtitles states a
font even if its services send only bitmaps. Only the input on air is burned in: every input is read and
decoded all the time, so after a failover the set the input moved to is showing burns in from the move, and the slate
carries none. `burnInDvbSubtitles` is a `LiveVideoRendition`'s alone, since a file has none to burn.

A `LiveVideoRendition`'s `burnInCaptions` (`burnIn`'s `fontFile`, `fontSize` and `style`, without `captions`) is
MediaLive's burn-in from embedded or teletext captions: the text track's captions — each input's `textTrackPage`, a
teletext page or a CEA-608 channel of its SEI — are drawn into that rung's picture through `burnIn`'s `drawtext` stage
from the frame each airs on to the one it ends on, as they arrive. A channel burning them names a `textTrackPage`.

A `LiveVideoRendition`'s `multiview` (`Multiview`: `width`, `height` and `tiles`, each a `MultiviewTile` naming an
input and its `rectangle` in the layout's pixels) composes the rung's picture of several inputs at once, as MediaLive's
multiview: every input is read and decoded as it arrives, on air or not, its latest picture held, and at each frame the
channel airs, each tile's latest picture is scaled into its rectangle (`Multiview`'s `composedOf`), black where its input
has none. The layout is the picture that rung's look processes, scales and encodes in place of the input on air's,
its colours those of the input the rung opened on, and its frames timed and captioned as the channel's. Rungs of one
layout share one composition; a rung without one airs the input on air as before. A tile naming no input, or falling
outside its layout, is refused.

Beside the push, each of `outputs` is a `container: "mpegts"` output, as MediaLive's UDP, SRT and RIST output groups,
or a `container: "fmp4"` one, as its RTMP output group: fragmented MP4 into the fork's `RtmpTarget`, which publishes it
as FLV over `rtmp://` or `rtmps://`, with `adMarkers` (`RTMP_AD_MARKERS`, `NO_AD_MARKERS`) or `ON_CUE_POINT_SCTE35`: each splice the channel carries or schedules sent as an AMF0 `onCuePoint` at its splice time, Elemental's `name` `scte35`, `type` `event`, `time` in seconds and string `parameters` `cue` (the section in base64), `id` (its splice_event_id) and `duration` (seconds), the last two where the section states them; refused on a target that is not an `RtmpTarget`. Each has a name, the pushed tracks it
muxes as one program (`v0` and `a0`, say; one video at most, in codecs its container carries), and `targetOf()`, which returns a fresh mediabunny `Target` each time the output connects — the fork's `SrtTarget`,
or any other, since the library builds none itself. The output carries the packets the push carries, encoded once, on
the same timestamps, its captions in the video's SEI, and every SCTE-35 section the push writes as an `emsg` goes verbatim on the
output's `scte35Pid` (`TS_SCTE35_PID`, 500, MediaLive's default), listed in the PMT with stream type 0x86, and its multiplex is its `m2ts` (`M2TS_DEFAULTS`), as an `encode` rendition's. An MPEG-TS output passes subtitles through as MediaLive's
teletext and DVB-Sub passthrough do: `teletextPid` (`TS_TELETEXT_PID`, 499) carries every page of the on-air input's
first teletext stream, and `dvbSubtitlesPid` (`TS_DVB_SUBTITLES_PID`, 460) the DVB subtitle stream its `dvbSubtitles`
selects, each PES verbatim and moved onto the channel's timeline as that input's video is, listed in the PMT with its
teletext_descriptor or subtitling_descriptor as the first input to list it did when the output opened; `NO_PASSTHROUGH`
carries none. It opens on a key frame with PAT and PMT first, and repeats both every 100 ms of stream time so a receiver can join mid-stream, and never holds the encoder back. When its target
fails — an SRT peer that stops accepting data fails a write a few seconds later, one that never answers once its
connect times out — the output is reported to `onOutputError(name, error)` (`noOutputErrors` for none) and, after
`outputReconnectSeconds` (`OUTPUT_RECONNECT_SECONDS`, 2 s), `targetOf` is asked again and a new output opens on the next key
frame; the push and every other output run on. A target that blocks rather than drops is bounded by `outputBacklogBytes` (`OUTPUT_BACKLOG_BYTES`, 8 MiB): an output holding more than that its target has not
taken fails with `OutputBehind` and reconnects the same way, so a slow receiver never grows the encoder's memory. When the channel stops each output is finalized, its target draining
what it holds; one that has not taken it within `outputDrainSeconds` is cancelled with relay's `OutputUndrained`. Both ends of an SRT output must agree on `transtype`: `live` is lossy by design, `file` is not.

A `container: "archive"` output is MediaLive's archive output group: the tracks it names muxed as one MPEG-TS
program, carried as an `mpegts` output's are (its `m2ts`, SCTE-35 on its `scte35Pid`, and its teletext, DVB subtitle and timed ID3 PIDs), into a new file every `rolloverSeconds` (`ARCHIVE_ROLLOVER_SECONDS`, 300 s,
MediaLive's default; a whole number of segments) of the channel's timeline, each opened on the first key frame of its
video at or past a whole multiple and written to the `Target` `targetOf("<n>.ts")` returns, `n` that multiple; the
audio ahead of the cut waits for the next file. It reconnects, backs up and drains as the other outputs do.

A `container: "mss"` output (`SmoothOutput`) is MediaLive's Microsoft Smooth output group: each pushed track it names
goes by Smooth Streaming ingest, one long-lived chunked `POST` per track to `<publishingPoint>/Streams(<track>)`
through its own `push` (the host's fetch, which signs and routes it). The body opens with the track's CMAF init, a
Live Server Manifest Box (`uuid` `a5d40b30-e814-11dd-ba2f-0800200c9a66`, its SMIL naming the track, its `trackID` and
the bitrate of the fragment it opened at) after the `ftyp`, then each segment as it is pushed, its `moof` and `mdat`
alone (no `styp`, `sidx` or `emsg`) with a `tfxd` of its decode time and duration in the track's timescale in its
`traf`, through the fork's `insertBoxesIntoTraf` and `buildTfxdBox`. Each track is an output link like any other: a
refusal or an early answer (`PushRefused` with the status), a network error, or a body holding `outputBacklogBytes` its
server has not read (`OutputBehind`) is reported to `onOutputError` and drops the POST; the next segment
`outputReconnectSeconds` later opens a new one with its own head. At the stop each body ends and its answer is awaited
for `outputDrainSeconds`, past which it is cancelled with `OutputUndrained`.

A `container: "st2110"` output (`St2110`'s `St2110Output`) is MediaLive's SMPTE 2110 output: the picture on air,
uncompressed, scaled to its `format` (the fork's `St2110VideoFormat`: progressive `YCbCr-4:2:2` or `YCbCr-4:4:4` in BT.709
limited range, or `RGB` in full range, at 8, 10, 12 or 16 bits, whole pixel groups wide), its samples in RFC 4175's
order packed by the fork's `packPgroups` and cut by its `St2110Packetizer` into RFC 4175 RTP packets (`ST2110_PAYLOAD_TYPE`, `ST2110_MTU`,
one `ST2110_CLOCK_HZ` timestamp a frame: under `referenceClock` `LOCAL_CLOCK` from a random start on the channel's timeline, under a `PtpLock` (`{ utc, taiOffsetSeconds }`, a host clock disciplined to a grandmaster) the fork's `rtpTimestampAt` of the UTC instant the first frame aired plus the frame's own media time, so senders locked to one grandmaster agree), each frame's packets spread across its frame
interval on the channel's `clock` and written one datagram per chunk to `media`, the host's socket; the SDP a receiver
needs is the fork's `buildSdp({ format, address, port, payloadType, ptpGrandmaster, localMac })`, which states
`TP=2110TPW` and the reference clock as `ts-refclk` (PTP when both are given). One scaling graph
serves every picture, built again only when a picture of another size or pixel format arrives. Its frames are held to
`outputBacklogBytes` the stream has not taken, past which it is dropped as `OutputBehind`, and a failed send drops it
too, each reported to `onOutputError` and never reconnected, since the stream is the host's one socket; at the stop it
drains for `outputDrainSeconds` and is closed, and on any other end aborted, its writer released either way.

An input whose `open` gives an `St2110Input` (`{ datagrams, sdp }`) is MediaLive's SMPTE 2110 input: ST 2110-20 video
read from `datagrams`, the host's socket as a `ReadableStream` of one datagram per chunk, by the fork's `St2110Source`
as the sender's `sdp` describes it (`parseSt2110Sdp`). A frame ends when a packet of the next timestamp arrives; each is
unpacked by the fork's `unpackPgroups` into a `VideoSample` (`I422`, `I444` and their `P10` and `P12`, or `RGBX` for
8-bit `RGB`) timed from the first frame's RTP timestamp, and one that lost packets is aired with their octets zero. It
has no sound, so audio rungs carry silence while it is on air; it is lost, failed over and opened again as any input
is, a dispose cancelling the host's stream, so `open` gives a fresh one. `YCbCr-4:2:0`, interlaced and 16-bit formats
are refused as it opens.

`Multiplex`'s `multiplexOf({ ...MULTIPLEX_DEFAULTS, programs, muxRate, videoBitrate, codec, interval, target })` is
MediaLive's multiplex: one MPTS at `muxRate` into `target`, written by the fork's `MptsMultiplexer` (each program's own
PMT and PIDs, every PCR restamped to the byte it lands on, PAT and PMTs every `tableSeconds`, `TABLE_SECONDS`), of one
`encodeLive` channel per program, each statmuxed by the fork's `StatMux` sharing `videoBitrate` at one quantizer: each
`programs[i]` (`MultiplexProgram`: its `programNumber` and the fork's `StatMuxProgram`, `minBitrate` 0 for no floor,
`maxBitrate`, `priority` and `minQuantizer`, the finest quantizer it is held at) returns the `statMux` (`RungStatMux`)
the channel's one video rung states, its `quality` the `quantizer`
it opens at, and the `targetOf` of the channel's `mpegts` output. `interval` is the channels' `segmentSeconds`, since a
new quantizer opens a key frame. `done` settles once every channel has ended, and rejects once the programs need more
than `muxRate`.

A `container: "hls"` output is MediaLive's HLS output group: every track it names, each video rung a variant (any number
of them) and the audio its group, written by the fork's `HlsOutputFormat` as a live `master.m3u8`, a media playlist per
track listing its last `playlistSegments` (`HLS_PLAYLIST_SEGMENTS`, 10), and `segmentFormat` `cmaf` or `mpegts`
segments cut on the channel's `segmentSeconds`. Each file goes to the `Target` its `targetOf(path)` returns, a
playlist's every rewrite to a new one; `putTo(push, base)` is WebDAV or HTTP, each file `PUT` whole through
the host's `fetch` to `<base>/<path>`, and `remove(path)`, a `DELETE`, asked for each segment once `keepSegments`
(`HLS_KEEP_SEGMENTS`, 21, MediaLive's; at least `playlistSegments`) newer ones of its playlist are written,
a refusal failing the output with `PushRefused`; a reconnect writes the playlists anew from media sequence 0. Its
segments are timed on the channel's own timeline (the fork's `mediaTimestampBase` set where the output opens), and
the playlists are the fork's, so the encoder needs none of the packager's `Manifest`. MediaLive's group settings, each
required:

- `adMarkers` (`HLS_AD_MARKERS`, `NO_AD_MARKERS`) is its Ad markers: every SCTE-35 splice the channel schedules or an input
  carries goes in through the fork's `addScte35Section` with beeframe's own reading of it — `outOfNetwork` from
  `decodeCue(...).out` (`AVAIL_STARTS` / `AVAIL_ENDS`, `null` for any other type, such as a Program Start) and
  `breakDuration` from its break_duration — and is marked on the segment it opens: `daterange` as
  `EXT-X-DATERANGE` with `SCTE35-OUT`/`SCTE35-IN` (`SCTE35-CMD` alone for a section that opens or closes no avail),
  `elemental` as `EXT-X-CUE-OUT`/`-CONT`/`-IN`, `elemental-scte35` as those beside `#EXT-OATCLS-SCTE35`; an `mpegts`
  output then carries the sections on its `scte35Pid` (`TS_SCTE35_PID`) too. `beeframe/breaks`' `cueBreaksOf` reads the same breaks
  back from each mode.
- `programDateTime` is its Program date time: a `Clock` (`SYSTEM_CLOCK`, Program date time clock `SYSTEM_CLOCK`) that
  dates the output as it opens, an `EXT-X-PROGRAM-DATE-TIME` on every segment its PTS on from there, or
  `NO_PROGRAM_DATE_TIME` (MediaLive's `EXCLUDE`); `daterange` markers are refused without it.
- `timedMetadataPid` is its Timed metadata `PASSTHROUGH`: every `id3` action and every timed ID3 tag the on-air
  MPEG-TS or HLS input carries (a stream `beeframe/ts`'s `codecOf` names `id3`, which the push carries too, as a scheduled
  one's `emsg` at its own time) goes in through the fork's `addId3Metadata`, a timed ID3 PES on that PID of an `mpegts`
  segment and an `emsg` of the fork's `ID3_EMSG_SCHEME` in a `cmaf` one: `TS_TIMED_METADATA_PID`, or `NO_PASSTHROUGH`.
- `imageStream` is its Frame capture to HLS, an image-based trick track (`HlsImageStream`: `columns`, `rows`,
  `tileSeconds`, `width`, `quality`), or `NO_IMAGE_STREAM`: the picture on air every `tileSeconds` from the output's
  opening, fitted `width` pixels wide (its height the picture's aspect, rounded to even) by `Thumbnails`' `sheetOf`,
  `columns * rows` tiles to a JPEG sheet, a tile missed repeating the next picture so sheets stay on the grid. Each
  full sheet goes to the fork's `HlsImageStreamSource`, which writes it, its image media playlist (`EXT-X-IMAGES-ONLY`,
  `EXT-X-TILES` with the layout, the tile `RESOLUTION` and `tileSeconds`, each `EXTINF` the whole grid's
  `columns * rows * tileSeconds`) on the output's live window, and `EXT-X-IMAGE-STREAM-INF` in the master. A sheet's
  pictures are scaled to the tile (by `Conversions`' `scaledOf`) as each is taken, so a filling sheet holds tile-sized ones.

```ts
import { SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { HLS_KEEP_SEGMENTS, HLS_PLAYLIST_SEGMENTS, type HlsOutput, putTo, TS_SCTE35_PID, TS_TIMED_METADATA_PID } from "beeframe/encoder/LiveOutputs"

declare const push: (request: Request) => Promise<Response>

const hls: HlsOutput = {
  name: "hls",
  container: "hls",
  tracks: ["v0", "v1", "a0"],
  segmentFormat: "cmaf",
  playlistSegments: HLS_PLAYLIST_SEGMENTS,
  keepSegments: HLS_KEEP_SEGMENTS,
  adMarkers: "daterange",
  programDateTime: SYSTEM_CLOCK,
  scte35Pid: TS_SCTE35_PID,
  timedMetadataPid: TS_TIMED_METADATA_PID,
  imageStream: { columns: 5, rows: 5, tileSeconds: 2, width: 320, quality: 75 },
  ...putTo(push, "https://origin.example/live/channel")
}
```

`beeframe/encoder/ContentQuality`'s `contentQualityOf` is MediaConnect's content quality analysis: it decodes any
`Source` — a relay host tees its input's stream into a `ReadableStreamSource` — and calls `onAlert({ condition, raised, at })`
when black frames (`blackSeconds` at or below `blackLevel`, as the failover's), frozen frames (`frozenSeconds` of
pictures whose mean difference from the one they repeat is at or below `frozenLevel`, `FROZEN_LEVEL`, FFmpeg
`freezedetect`'s -60 dB) or silent audio (`silenceSeconds` at or below `silenceLevel` dBFS) have lasted their seconds,
and again, `raised: false`, at the frame or sound that ends them, each `at` on the source's own timeline;
`CONTENT_QUALITY_DEFAULTS` spreads the thresholds and `NEVER` turns one off; the black and silence thresholds, `NEVER`
and their detectors are `beeframe/encoder/Detect`'s, the ones `encodeLive`'s failover judges by. It resolves when the source ends or
`signal` aborts.

Each of `frameCaptures` is MediaLive's frame capture output group: every `everySeconds` of the channel's timeline,
the frame on air then — the input's or the slate's, before any rung scales it or draws its overlays — as a JPEG
`height` pixels high, its width keeping the picture's aspect, at `quality` (1 to 100), through the same encoder as
`captureFrames`, written whole to the `Target` that `targetOf(n)` returns for the capture at `n * everySeconds`. A
capture is an output like any other, on the same links: encoded beside the channel, never holding it back, each
picture it holds counted against `outputBacklogBytes`, one whose target fails reported to `onOutputError` by the
capture's `name` and taken up again `outputReconnectSeconds` later, and given `outputDrainSeconds` at the stop.

`audioNormalisation` is MediaLive's audio normalization, live: every audio rung is fed its lane's sound with the
gain that brings that lane's BS.1770-4 gated loudness over the last `windowSeconds` (`NORMALISATION_WINDOW_SECONDS`, 10 s) to
`loudness` (`EBU_R128`, -23 LUFS, or `ATSC_A85`, -24 LKFS), at most `maxGain` dB (`NORMALISATION_MAX_GAIN`, 20 dB)
either way, ramped across each audio frame from the last one's and held while the window is below the -70 LUFS gate,
then through `Normalise`'s true-peak limiter at `truePeak` dBTP; the sound is carried `LOOKAHEAD_SECONDS` plus 8
samples late (about 5 ms), and the first 400 ms, before a block has been measured, at the input's own level under
that limiter. `NO_AUDIO_NORMALISATION` carries the input's level.

An MPEG-TS feed over UDP, unicast or multicast (`udp://239.255.0.1:5000`), or over RTP (`rtp://0.0.0.0:5000`, RFC 2250,
what `ffmpeg -f rtp_mpegts` sends), is an input through the fork's `NetworkSource` like SRT. Over RTP it binds its own UDP
socket on the URL's port, takes off each packet's header, CSRCs, extension and padding, drops RTCP and puts packets back in
order within a 16-packet window; `connectTimeout` bounds the wait for the first datagram and `readTimeout` ends a feed
that goes silent.

Only `signal` ends the stream: every rung's open segment is closed short where it stands and goes with the `lmsg`
brand. A push the receiver refuses rejects with `PushRefused` (its URL, status and body) after stopping every rung,
and nothing is retried: retries are the `fetch`'s.
[`examples/live`](https://github.com/ahmedrowaihi/beeframe/tree/main/examples/live#readme) runs the whole channel.

## Threads

The encoder's FFmpeg calls run on libuv's threadpool, four threads unless the process says otherwise, and an x264 or x265 call holds its thread while the encoder works on a frame. A host that encodes more than one rung or file at a time sets `UV_THREADPOOL_SIZE` (64, say) in its own environment before Node starts, or every encode queues behind the four, and so does the host's own file and DNS work: with four threads held, a one-second clip's encode took 103 s instead of 0.4 s. VMAF scoring runs on a worker thread of its own, so per-title probing never holds the host's event loop.

## Requires the mediabunny fork

`mediabunny` and `@mediabunny/server` are npm aliases to `@ahmedrowaihi/mediabunny` and `@ahmedrowaihi/mediabunny-server`; overriding them with upstream mediabunny breaks encoding. A project that also installs upstream `mediabunny` gets two copies whose types do not mix. `@mediabunny/server` is native (node-av): npm runs its install script, and pnpm needs the build allowed (`allowBuilds`).

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

MIT.
