# Per-title ladders

`beeframe/encoder/PerTitle`'s `ladderOf` decides an ABR ladder from the source itself, as MediaConvert's automated
ABR and Netflix's per-title encoding do, instead of a fixed table: a cartoon and a grainy film at the same quality get
different heights and bitrates.

## How

1. The source's complexity curve comes first (`beeframe/encoder/Complexity`'s `complexityCurveOf`): at the first
   key frame, and then at the first key frame at least `complexity.interval` (1 s) after the one before, that frame
   and the `complexity.frames` (3) after it are decoded, scaled to `scoreHeight` (never above the source's height) and
   encoded by x264 at `ultrafast` and CRF `complexity.crf` (23); the bits per second it spends on the frames it
   predicts from the key frame are the point's `bitrate` (below). Nothing between two points is decoded. Each point
   stands for the source until the next. `complexity.concurrency` (8) points are read and encoded at once, so a remote
   source's round trips overlap; the curve is the same at any concurrency.
2. `samples` clips of `sampleSeconds` are placed on the curve, never overlapping, each starting at a point (`spansOf`):
   the window whose mean `bitrate` is highest, then windows at evenly spaced ranks below it, each the free window
   nearest its rank — for 3 clips the hardest and the 2/3 and 1/3 quantiles. The easiest stretch is never taken:
   black or credits score near 100 for no bits and pull the mean onto a ladder below what the content needs. Each is written losslessly (x264 CRF 0) at
   the tallest candidate height the source holds. Every probe is scored against its clip with both scaled to
   `scoreHeight`, 1080 by default: the screen `vmaf_v0.6.1` was trained for and the height `QVBR_VMAF` is stated in,
   whatever the source's height. The source is read through its `Source`, so a `UrlSource` reads the index, the
   curve's frames and each clip's range, never the whole file.
3. Each clip is encoded through `encode` at every candidate height and every CRF of the grid, as a QVBR rung is
   (each codec's `qvbr.params` in `CODECS`: lookahead and adaptive quantisation), under a ceiling that never binds.
4. The host's `vmafOf` scores each probe against its clip, both scaled bicubically to `scoreHeight`.
   `beeframe/encoder/Vmaf`'s `scorerOf({ model, threads, subsample })` scores in the host's own process: libvmaf 3.2
   compiled to WebAssembly, each picture decoded by the fork and scaled by node-av. A host with a scoring service of
   its own passes that instead. Probes score every 5th frame (`VMAF_PROBE_SUBSAMPLE`, below).
5. Per height and CRF the bitrate and VMAF are the mean over the clips. The top rung is where a height first reaches
   the level's `QVBR_VMAF` for the fewest bits, interpolated in log bitrate between grid points. Each rung below it
   is at the bitrate above divided by `stepRatio`, on whichever shorter height scores best there (or a shorter
   height's best probe, when even it spends less), until `maxRungs` or `minBitrate`. A step that would score within
   `qualityGap` (6, one just-noticeable difference) of the rung above is stepped once more, so no two rungs look alike
   and none are more than two steps apart.
6. Each rung is a capped CRF: the interpolated CRF rounded, under VBV at `peakRatio` times its estimated bitrate (at
   most `maxBitrate`), with a buffer of `QVBR_BUFFER_SECONDS` at that peak.

The convex hull of every probe in log bitrate against VMAF comes back as `hull`, with every probe, the curve
(`complexity`) and the clips (`spans`), for a host to store beside the title. Rungs are not restricted to the hull's heights: measured, the hull's vertices skip heights
that are still the best a shorter rung can do (on the Mandelbrot zoom the hull holds only 1080, 720 and 240), and a
ladder whose heights must fall would then stop at 720p and 3.4 Mb/s.

## Scoring every 5th frame

`scorerOf` and `vmafFramesOf` take `subsample`, as libvmaf's `--subsample` does: frame pair n is scored when n is a
multiple of it, and the mean is over those. libvmaf's motion feature is the only one that reads the frame before, and
it still runs on every frame (`VMAF_FEATURE_EXTRACTOR_PREV_REF`); a scored frame's `motion2` is the lesser of its own
motion and the next frame's, so of the frames not scored only the reference frame either side of a scored one is
scaled and handed to libvmaf, the rest decoded and passed over. The scores equal `vmaf --subsample N` (3.2.0, native)
to 5·10⁻⁷ for N = 1, 5 and 8, and every 5th frame of an unsubsampled run exactly (`Vmaf.test.ts`).

Over 24 probe pairs — four 1080p 4-second clips (the easy and hard clips below, `moving(1)` and `uhd-2160p.mp4`'s 4–8 s
scaled to 1080p), each encoded at 1080, 540 and 360 at CRF 24 and 36 and scored at 1080:

| subsample | max \|Δ\| from every frame | mean \|Δ\| | mean Δ | s per 100-frame probe |
| --- | --- | --- | --- | --- |
| 1 | 0 | 0 | 0 | 2.88 |
| 2 | 1.71 | 0.49 | +0.40 | 1.79 |
| 3 | 1.67 | 0.25 | −0.06 | 1.44 |
| 5 | 0.77 | 0.31 | −0.03 | 1.03 |
| 8 | 1.23 | 0.53 | −0.09 | 0.82 |

The ladder at 5 against every frame, on the medium and hard clips: the same heights, each rung's CRF the same or one
apart, and each bitrate within 3% (medium 1080p 4.55 against 4.69 Mb/s, hard 52.5 against 54.3 Mb/s, the rungs below
identical or within 3%), for 1,263 s of CPU against 3,221 s on the medium clip (Cost, below). `VMAF_PROBE_SUBSAMPLE` is 5; the
calibration (`tools/conformance/qvbr-calibrate.ts`) scores every frame.

## Complexity

`complexityCurveOf` measures what probing pays for: the bits an encoder spends on frames it predicts from a key frame,
at the height the ladder is scored at. It was chosen against the ground truth of 68 windows: the bitrate each needs to
reach VMAF 93 (level 8) at its own height, measured by the probe machinery itself (`probedLadderOf` on the one window,
encoded at CRF 8, 14, 20, 26, 32, 38, 44 and 51 at the window's height, scored there every 5th frame, interpolated
in log bitrate; 5 windows reach 93 even at CRF 51 and 2 not at CRF 8, and take the end of the grid). The windows are 32
painted 2-second 1080p shots (flat, still bars and text, test cards at four scales, noise of ±2 to ±16 on cards,
bars, flat grey and an enlarged card, `moving` at 1 to 8 pixels a frame and with noise, scrolling tiles, zone plates,
and shots cut every 6, 10 and 12 frames), 6 of `uhd-2160p.mp4` and 15 of `vfr-1080p.mp4` at 1080, and 15 of
`long.mp4` at 360. Each candidate is computed per window as the curve would (two or four frames a second) or, where
marked, over every frame. Pearson r is on log bitrate against log(1 + signal), ρ is Spearman's; costs are on
`uhd-2160p.mp4` (12 s at 2160p) and `vfr-1080p.mp4` (60 s at 1080p).

| signal | 1080p, 53 windows: r / ρ | painted, 32: r / ρ | `long.mp4` at 360, 15: r / ρ | cost, uhd / vfr (s) |
| --- | --- | --- | --- | --- |
| VCA E (key frame and next, at 360) | 0.09 / −0.05 | 0.09 / −0.16 | −0.94 / −0.91 | 0.25 / 0.40 |
| VCA h | 0.04 / −0.21 | 0.06 / −0.14 | −0.88 / −0.83 | same |
| VCA E·√h | 0.13 / −0.08 | 0.13 / −0.12 | −0.94 / −0.90 | same |
| VCA E·h, E + h, √E·h | ≤ 0.10 / ≤ −0.15 | ≤ 0.11 / ≤ −0.12 | ≤ −0.93 / ≤ −0.88 | same |
| VCA E·√h, every frame | 0.11 / −0.08 | 0.11 / −0.09 | −0.95 / −0.92 | 2.3 / 7.3 |
| DCT energy of the frame difference R | 0.17 / −0.05 | 0.19 / 0.02 | −0.90 / −0.94 | +0.02 / +0.09 |
| R, every frame | 0.17 / −0.06 | 0.19 / 0.03 | −0.91 / −0.96 | 2.3 / 7.3 |
| √E·R, E·√R, R·√h | ≤ 0.18 / ≤ 0.03 | ≤ 0.18 / ≤ 0.01 | ≤ −0.92 / ≤ −0.90 | same |
| the source's own bits per second | 0.68 / 0.43 | 0.78 / 0.77 | −0.46 / −0.47 | 0 |
| analysis encode at 360, x264 `ultrafast` CRF 23, every frame | 0.08 / 0.08 | 0.05 / 0.03 | −0.80 / −0.87 | 0.81 / 0.75 |
| the same at 540 | 0.32 / 0.37 | 0.28 / 0.24 | −0.80 / −0.82 | 0.93 / 0.95 |
| the same at the window's height | 0.72 / 0.60 | 0.71 / 0.66 | −0.80 / −0.82 | 1.23 / 1.52 |
| the same at CRF 32 | 0.23 / 0.43 | 0.17 / 0.41 | −0.88 / −0.89 | 1.14 / 1.46 |
| its key frame and 3 after it, a second apart | 0.62 / 0.33 | 0.63 / 0.45 | −0.79 / −0.81 | — |
| **its 3 predicted frames a second apart (`bitrate`)** | **0.75 / 0.76** | **0.74 / 0.74** | **−0.04 / −0.10** | **0.41 / 0.56** |
| the same at CRF 32 | 0.34 / 0.52 | 0.29 / 0.51 | −0.10 / −0.19 | — |

No measure of VCA's predicts what a window costs at VMAF 93, and on `long.mp4` every one runs backwards. VCA's
energies are of texture, which VMAF does not charge for: a scrolling field of 8-pixel noise blocks has E 350 and
needs 574 kb/s, a clean test card has E 10 and needs 890 kb/s, and the card under ±8 noise redrawn every frame needs
61 Mb/s at E 22. Noise at 1080 is what costs, and a picture at 360 averages it away: the analysis encode at 360
spends less on the noisy card than on the clean one, and R puts it below anything that moves. The frame difference sees noise but not motion compensation: anything
moving reads as hard. The source's own bits follow the truth on the painted shots, which are lossless, and not on the
assets, which are encoded to a bitrate the encoder chose for their size (`Quality("medium")`); a mezzanine of
intra-only frames or at a constant bitrate says as little.

An encode at the scored height sees both noise and motion as an encoder does, and what it spends predicting frames
from a key frame drops what VMAF ignores: the key frame's own bits are detail, which costs nothing once it is coded
(keeping them lowers ρ from 0.76 to 0.33). Three predicted frames a second do as well as encoding everything, for a
third of the time; CRF 23 sees more than CRF 32, which quantises noise and fine motion to the same skipped blocks.
On `long.mp4`, whose 15 windows are one painter's five scenes at 360, nothing cheap ranks them: the windows whose
moving rings and noise cost the most bits at any CRF are the ones VMAF forgives most (218 kb/s at 56 s against
1.89 Mb/s at 4 s), and `bitrate` is uncorrelated there where VCA's measures order them backwards.

The curve's cost is the decode of each key frame and the three after it, and an `ultrafast` encode of four frames at
`scoreHeight`: 0.41 s on `uhd-2160p.mp4`, against 0.25 s for VCA's two frames at 360.

The source's own bits, each packet's weighted by its quantizer step (2^((QP − 4) / 6), read from the slice headers
without decoding), were measured as a cheaper signal for AVC and HEVC and rejected. Frame size alone fails on a capped
encode, where VBV holds a hard stretch to the bits of an easy one at a higher QP, and the weighting corrects for that
only as far as the source's encoder spent by content. On two real programmes, a capped 1080p50 delivery encode and a
2160p60 one whose encoder holds QP nearly fixed per frame type, it placed probes on windows needing less than the
analysis encode's picks: on the first its hardest window needs 9.5 Mb/s at VMAF 93 where the analysis encode's needs
11.7, and on the second it ranks the window that needs the most among its easiest.

### Reading sparsely

The curve reads only each point's key frame and the frames after it, so a source with an index is read in part: MP4
and MOV with a `moov` sample table, fragmented MP4 and CMAF through `sidx` and each fragment's `moof`, Matroska and
WebM through their Cues. MPEG-TS and Ogg have no index, and finding the key frames reads most of the file.

A `UrlSource` needs two options for it: `prefetchProfile: "fileSystem"`, which reads around what is asked rather than
streaming ahead (the default `"network"` reads the whole file; `"none"` reads in pieces too small, hundreds of requests
for one 4-second clip), and `parallelism` of at least `complexity.concurrency`, since its default of 2 requests in
flight serialises the points.

```ts
const source = new UrlSource(url, { prefetchProfile: "fileSystem", parallelism: COMPLEXITY_DEFAULTS.concurrency })
```

## Measured

Fork 1.65.1-beta.312, AVC, level 8 (VMAF 93), `PER_TITLE_DEFAULTS` (3 clips of 4 s placed by complexity, step 1.8, gap
6, at least 150 kb/s, scored at 1080 by the in-process scorer every 5th frame, `CODECS` QVBR CRFs as re-calibrated), on an
Apple M3 Pro. The three 1080p clips are 12 seconds each, lossless AVC with a key frame every 2 s, painted by
`fixtures/Media.ts`: easy is `enlarged(card(1), 4)` (the test card drawn at 480×270 and scaled up), medium is
`assets/uhd-2160p.mp4` (a Mandelbrot zoom) scaled to 1080p, hard is `noisy(card(2), 8, 3)` (the card under per-pixel
noise of ±8 redrawn every frame). Each cell is a rung's height, estimated bitrate and VMAF; clips are the spans
probed, hardest first.

| clip | clips (s) | rungs |
| --- | --- | --- |
| easy | 6–10 · 0–4 | 1080p 572 kb/s 93.0 · 540p 318 kb/s 84.8 · 360p 176 kb/s 63.0 |
| medium | 8–12 · 4–8 · 0–4 | 1080p 4.55 Mb/s 93.0 · 720p 2.53 Mb/s 85.4 · 540p 1.41 Mb/s 77.0 · 360p 781 kb/s 62.4 · 240p 434 kb/s 41.3 |
| hard | 6–10 · 2–6 | 1080p 61.7 Mb/s 93.0 · 720p 23.8 Mb/s 85.6 · 540p 8.51 Mb/s 79.3 · 360p 1.01 Mb/s 69.0 · 240p 277 kb/s 54.4 |
| `uhd-2160p.mp4`, 2160 to 240 | 8–12 · 4–8 · 0–4 | 1080p 4.55 Mb/s 93.0 · 720p 2.53 Mb/s 85.4 · 540p 1.41 Mb/s 76.9 · 360p 781 kb/s 62.3 · 240p 434 kb/s 41.2 |

On a 12-second clip the curve's points are 2 s apart and its hardest 4-second window may start mid-source: easy's
and hard's hardest is 6–10, which leaves one free window, so they are probed on two clips. On a longer source the
curve chooses among many. The Mandelbrot zoom is hardest at the end (its `bitrate` rises from 7.8 Mb/s at 0 s to
15.4 Mb/s at 6–12 s).

The same level costs 572 kb/s on the easy clip and 61.7 Mb/s on the noise, which hides compression only at heights
that average it away: its 1080p rung needs nearly the whole noise, its 360p rung 1 Mb/s.

Scored at 1080, the 4K source tops out at 1080p with the medium clip's ladder to 0.1 VMAF: on a 1080p screen a 2160p
rung is never cheaper for the same score. A ladder for 4K screens scores at 2160 with
`scorerOf({ model: "vmaf_4k_v0.6.1", threads, subsample })`, whose scores are not on `QVBR_VMAF`'s scale.

The tests (`PerTitle.test.ts`) probe 640×360 clips at 360, 270 and 180, scored at 360, two 2-second clips each: the
top rung encoded whole lands within 3 VMAF of the target. A calm 12-second source with two seconds of the noisy card
at 5–7 s is probed on 5–7 and 8–10 by complexity, and its ladder tops out at 1.07 Mb/s; two clips placed evenly
(2.5–4.5 and 7.5–9.5) miss the scene and top it out at 213 kb/s.

## Cost

Every probe is an encode and a score: heights × CRFs × clips, 5 × 6 × 3 = 90 for a 1080p source and 7 × 6 × 3 = 126
for a 4K one. The probing is the same whatever the source's length. CPU time is user and system over every thread of
the process (`process.cpuUsage()`: the encoders and libvmaf run in it), which is what a host pays whatever else the
machine runs; wall time and the one-minute load average at the start and end of each run are beside it, since the
machine's own background work kept its load at 5–10 with nothing of ours running.

| source | probes | CPU (s) | wall (s) | load, start → end |
| --- | --- | --- | --- | --- |
| medium, every frame scored | 90 | 3,221 | 321 | 7.2 → 22.4 |
| medium | 90 | 1,263 | 150 | 5.1 → 15.8 |
| hard | 60 | 1,629 | 172 | 17.5 → 20.3 |
| easy | 60 | 546 | 70 | 19.8 → 16.0 |
| `uhd-2160p.mp4`, 2160 to 240 | 126 | 3,957 | 421 | 20.3 → 19.8 |

A 4K source spends most of its time on the 2160 and 1440 probes; a host that tops its ladder at 1080p leaves them out
of `heights`.

The complexity curve on `uhd-2160p.mp4` takes 3.3 s of CPU and 0.5–0.6 s of wall time (load 5.1): six key frames and
the three frames after each, decoded at 2160, scaled to 1080 and encoded at `ultrafast`, under a thousandth of the
probing's CPU. A two-hour 4K film with a key frame every 2 s is 3,600 points, about 33 minutes of CPU and 6 of wall
at that rate. Over HTTP, on a 17-minute 1080p50 programme of 4 GB (513 points), the curve read 1.2 GB for 109 s of
wall time and 152 s of CPU eight points at a time, against 490 s and 183 s one at a time; on a 12-minute 2160p60
programme of 4.6 GB (750 points), 3.0 GB for 236 s of wall time and 904 s of CPU.

### Cores and memory

One height's probes of one clip — its six CRF encodes of a 4-second clip of a 2160p60 programme, run together, and
their scores at 1080 — measured in a fresh process each, in a Linux arm64 container limited to a set of cores
(`--cpuset-cpus`) with 7 GB of memory, on an M3 Pro of five performance and six efficiency cores. Wall and CPU in
seconds, peak resident memory in GB; a blank is a run the 7 GB limit killed.

| height | 2 cores | 4 cores | 8 cores | 11 cores |
| --- | --- | --- | --- | --- |
| 1440 | 120 / 236 / 6.4 | 64 / 247 / 7.2 | | |
| 1080 | 77 / 152 / 4.0 | 40 / 155 / 4.6 | 28 / 202 / 5.9 | 24 / 226 / 6.7 |
| 720 | 52 / 103 / 2.2 | 29 / 106 / 2.5 | 19 / 130 / 3.4 | 18 / 150 / 4.0 |
| 540 | 43 / 84 / 1.5 | 25 / 86 / 1.9 | 16 / 102 / 2.5 | 15 / 118 / 3.0 |
| 360 | 36 / 70 / 1.1 | 22 / 73 / 1.3 | 14 / 83 / 1.9 | 13 / 96 / 2.2 |
| 240 | 34 / 64 / 0.9 | 21 / 66 / 1.1 | 14 / 75 / 1.6 | 12 / 88 / 1.9 |

On up to four cores the CPU of a height's probes is 59 s plus 48 s per megapixel of the height (1080 is 2.07 MP,
2160 8.29), to within 5% from 240 to 1440: about 10 s plus 8 s per megapixel for each probe. The fixed part is the
clip's decode and the scoring at 1080, which every height pays, and is most of a short height's cost. Past four cores
the same work costs more CPU, up to a third more at eight, since the cores past five are the efficiency ones and the
encoders split into more threads: wall time is the CPU on two cores divided by 3.8 at four cores, 4.7–5.5 at eight
and 5.2–6.3 at eleven, the five performance cores and a little of each efficiency core.

Memory, not CPU, bounds a 4K ladder. A height's six encoders run at once, so its peak grows with its pixels and,
through each encoder's threads, with the cores: 0.8 GB plus 1.5 GB per megapixel on two cores, 1.7 GB plus 2.0–2.4 GB per
megapixel on eleven, which puts the 2160 probes at about 13 GB on two cores and 18–22 GB on eleven. Natively on eleven cores with 18 GB of memory, the 1440
probes peaked at 9.3 GB in 31 s, and the 2160 probes took 186–192 s for 596–618 s of CPU, about three cores busy,
while the machine paged out what they held. The complexity curve over three minutes of the programme (188 points,
eight at a time) took 38 / 22 / 19 / 13 s of wall time at 2 / 4 / 8 / 11 cores, 0.41 s of CPU per point on two, and
peaked at 3.7–7.5 GB.

So a height's probes run in batches whose pixels, summed, stay under `pixelsAtOnce`: `PER_TITLE_DEFAULTS` allows six
1080p encodes, which leaves 1080 and below as they were, runs 1440 three CRFs at a time and 2160 one, and scores each
batch as it is encoded. The probes come out the same either way. Natively on eleven cores, the 2160 probes then
peaked at 4.8 GB in 86 s for 719 s of CPU, with nothing paged out, and the 1440 probes at 5.0 GB in 41 s; a host with
the memory to spare raises `pixelsAtOnce` and gets the 1440 probes' 31 s back.
