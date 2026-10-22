# QVBR

`beeframe/encoder`'s `qvbr(level, { maxBitrate, maxAverageBitrate })` is quality-defined variable bitrate as AWS
Elemental MediaConvert offers it: a quality level from 1 to 10 held across a file's changing complexity, under a
peak bitrate, and optionally under an average for the whole file. AWS does not publish what a level means. Here a
level means a VMAF score, and the CRF each codec gets is measured to reach it, so a level is a quality you can check
rather than a CRF under another name.

## Levels

| level | target VMAF |
| ---: | ---: |
| 10 | 97 |
| 9 | 95 |
| 8 | 93 |
| 7 | 91 |
| 6 | 88 |
| 5 | 85 |
| 4 | 80 |
| 3 | 75 |
| 2 | 70 |
| 1 | 60 |

The scores are the mean of `vmaf_v0.6.1` over a 1080p picture compared with its source at 1080p, the model Netflix
trained for a 1080p screen at three picture heights. Above 93 viewers rarely tell an encode from its source, and
95–97 is where premium VOD ladders put their top rungs, so the top four levels are two points apart, where a level
buys a visible difference only to a trained eye. Below 85 artefacts are visible to anyone, so the steps widen: 80
is a mobile rung's quality, 70 and 60 the floor a bandwidth-starved rung falls to. The same level on two codecs
means the same score, so a host switching a ladder from AVC to HEVC keeps its levels and lets the codec save the bits.

`QVBR_VMAF` is the table, and each codec's `qvbr.crf` in `beeframe/encoder/Coding`'s `CODECS` the CRF per level that reaches it.

## A rung

```ts
{ type: "video", codec: "hevc", height: 1080, quality: qvbr(8, { maxBitrate: 6_000_000, maxAverageBitrate: 3_000_000 }) }
```

- The rung's codec's CRF for the level, from its `qvbr.crf`: libx264's and libx265's CRF, SVT-AV1's on its 0–63 scale.
- VBV at `maxBitrate` with a buffer of `QVBR_BUFFER_SECONDS` (2) at it, the room a VOD file needs for key frames and
  scene cuts, and the buffer half full at the start (`vbv-init=0.5`), so the first segments spend no more than the peak.
- Lookahead and adaptive quantisation, its `qvbr.params`: on x264 `rc-lookahead=60:aq-mode=3:mbtree=1`, on x265
  `rc-lookahead=60:aq-mode=3:cutree=1`. AQ mode 3 moves bits within a picture towards flat and dark areas, where
  banding shows; the macroblock tree and cutree move them across pictures towards what later pictures reference; 60
  frames of lookahead let both see a scene's motion before spending on it. Each states itself in the encoder's settings
  SEI. SVT-AV1 keeps its own defaults, which already run temporal filtering and delta-q. A rung's own `encoder.options`
  are merged after these, so a host may override any of them.
- With `maxAverageBitrate` a number, the rung is first encoded with its CRF to a target that only counts its bytes,
  before the ladder's own encode. A rung at or under the cap is then encoded with its CRF again, to the same bytes; one
  over it is encoded in two passes at `maxAverageBitrate`, the same VBV peak and buffer kept. A capped rung costs one
  extra encode, and one more where the cap binds, and `targetOf` is called once per rung. x264 and x265 have the second
  pass; an average cap on AV1 is refused.
- The level stays on the rung, `rendition.quality.level`, for a host to store beside the file.

VBV is the peak's contract, as MediaConvert's HRD is: the bits of any window are at most the window at `maxBitrate`
plus the buffer. Over a whole file the rate holds to the peak, and a one-second window on noise under a 1 Mb/s peak
measured 1.33 Mb/s. Without lookahead the cap binds later and harder.

QVBR needs a software encoder: `hardwareAcceleration` must be `REPRODUCIBLE`. The fork's capped quality mode on
hardware encoders is a constant quantizer, or NVENC's `cq` with no buffer, so neither the calibration nor the peak
would hold. `encodeLive` takes a QVBR rung with `maxAverageBitrate: null`; a live channel has no file to measure and
encode again.

## Calibrating

```sh
pnpm qvbr-calibrate
```

`tools/conformance/qvbr-calibrate.ts` writes three 10-second 1080p clips losslessly through the fork — easy (a slow
gradient with a small moving picture over it, a talking head's statistics), medium (`assets/uhd-2160p.mp4`, a
Mandelbrot zoom, scaled to 1080p) and hard (a moving test card with temporal noise) — and encodes each through `encode` over a CRF grid per
codec, as a QVBR rung is encoded but under a ceiling that never binds. Each encode is scored against its source in-process by
`beeframe/encoder/Vmaf` (libvmaf 3.2 compiled to WebAssembly), each picture decoded by the fork. Per codec it fits the integer CRF whose mean score over the three
clips is nearest each level's target, interpolating between grid points, and prints the scores, the bitrates and the
rows to paste into `CODECS` in `src/stream/encoder/Coding.ts`. It takes about fifteen minutes. Re-run it after changing a codec's `qvbr.params`, a codec's preset, or the fork's encoder.

## Measured

Fork 1.65.0-beta.309, libx264 and libx265 at the fork's default preset, SVT-AV1 at its own; each cell is the CRF
fitted and the mean VMAF of the three clips there.

| level | target | AVC CRF | VMAF | HEVC CRF | VMAF | AV1 CRF | VMAF |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 60 | 44 | 60.1 | 43 | 60.6 | 63 | 76.5 |
| 2 | 70 | 41 | 70.9 | 40 | 71.1 | 63 | 76.5 |
| 3 | 75 | 40 | 73.8 | 39 | 74.6 | 63 | 76.5 |
| 4 | 80 | 38 | 79.6 | 37 | 80.0 | 61 | 80.9 |
| 5 | 85 | 35 | 84.6 | 34 | 85.9 | 59 | 85.3 |
| 6 | 88 | 32 | 88.2 | 32 | 88.1 | 57 | 88.0 |
| 7 | 91 | 29 | 90.8 | 29 | 91.0 | 49 | 91.0 |
| 8 | 93 | 25 | 93.2 | 26 | 92.8 | 37 | 93.0 |
| 9 | 95 | 22 | 95.0 | 22 | 94.8 | 26 | 95.0 |
| 10 | 97 | 17 | 96.9 | 17 | 96.9 | 17 | 97.0 |

SVT-AV1's highest CRF, 63, still scores 76.5, so on AV1 levels 1 to 3 are one encode; a rung that needs less goes
down in height. Per clip the spread is wide — at CRF 30 on AVC the easy clip scores 96.1, the Mandelbrot zoom 85.8
and the noise 88.5 — which is the point of a level: the same CRF spends 0.39, 1.79 and 3.13 Mb/s on them.
