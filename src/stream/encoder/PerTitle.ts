import { sum } from "beeframe/base/Numbers"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ALL_FORMATS, Conversion, FilePathSource, FilePathTarget, Input, type InputVideoTrack, Mp4OutputFormat, Output, Quality, type Source } from "mediabunny"
import { COMPLEXITY_DEFAULTS, complexityCurveOf, type ComplexityPoint, type CurveOptions } from "./Complexity.ts"
import { cappedCrfOf, QVBR_VMAF, type QvbrCodec, qvbrCapOf, REPRODUCIBLE, reproducibleControlsOf, UNCAPPED } from "./Coding.ts"
import { executed } from "./Conversions.ts"
import { encode, type QvbrLevel, type VideoRendition } from "./Encode.ts"

/** VMAF of each `distorted` file against `reference`, both scaled to `width`×`height`. */
export type VmafScorer = (scored: {
  readonly reference: string
  readonly distorted: ReadonlyArray<string>
  readonly width: number
  readonly height: number
  readonly signal: AbortSignal
}) => Promise<ReadonlyArray<number>>

/** One probe encode: a candidate height at one CRF, its bitrate (bits per second) and VMAF the mean over the samples. */
export interface Probe {
  readonly height: number
  readonly crf: number
  readonly bitrate: number
  readonly vmaf: number
}

/** A clip the probes encode, and its `hardness`: the mean `bitrate` of the curve's points it overlaps. */
export interface ProbeSpan {
  readonly start: number
  readonly end: number
  readonly hardness: number
}

/** A rung `ladderOf` picked: a capped-CRF rendition `encode` takes as it is, with what the probes predict it spends and scores. */
export interface PerTitleRendition extends VideoRendition {
  readonly estimate: { readonly bitrate: number; readonly vmaf: number }
}

export interface PerTitleLadder {
  /** Tallest and most expensive first, each height below the one before. */
  readonly renditions: ReadonlyArray<PerTitleRendition>
  readonly probes: ReadonlyArray<Probe>
  /** The probes on the rate–quality convex hull, cheapest first: the heights this source favours, and where. */
  readonly hull: ReadonlyArray<Probe>
  readonly scoredHeight: number
  /** The source's complexity curve, which placed the probes. */
  readonly complexity: ReadonlyArray<ComplexityPoint>
  /** The clips probed, hardest first. */
  readonly spans: ReadonlyArray<ProbeSpan>
}

export interface PerTitleOptions {
  readonly source: Source
  readonly codec: QvbrCodec
  /** The top rung's quality: the VMAF `QVBR_VMAF` gives the level. */
  readonly level: QvbrLevel
  /** Candidate heights; those taller than the source are dropped. */
  readonly heights: ReadonlyArray<number>
  /** The CRFs each height is probed at, on the codec's own scale (SVT-AV1's 0–63). */
  readonly crfs: ReadonlyArray<number>
  /** How many clips each probe encodes, placed by the source's complexity: the hardest, then evenly down the ranking (`spansOf`). */
  readonly samples: number
  readonly sampleSeconds: number
  /** The complexity curve's analysis encodes, at `scoreHeight`. */
  readonly complexity: Pick<CurveOptions, "frames" | "crf" | "interval" | "concurrency">
  /** Each rung's bitrate is the one above's divided by this. */
  readonly stepRatio: number
  readonly maxRungs: number
  /**
   * The least VMAF between a rung and the one above it: one just-noticeable difference, about 6, so no two rungs look
   * the same to a viewer.
   */
  readonly qualityGap: number
  readonly minBitrate: number
  /** The ceiling of every rung's VBV peak. */
  readonly maxBitrate: number
  /** A rung's VBV peak is its estimated bitrate times this, under `maxBitrate`. */
  readonly peakRatio: number
  readonly keyFrameInterval: number
  /**
   * The height every probe and its reference are scaled to for scoring: 1080 for `vmaf_v0.6.1`, the model and display
   * `QVBR_VMAF` is stated in, whatever the source's height.
   */
  readonly scoreHeight: number
  readonly vmafOf: VmafScorer
  /**
   * The most pixels a height's probes encode at once, summed over its CRFs: they run in batches under it, so a tall
   * height's encoders, each holding frames in every thread, never need more memory than six 1080p ones.
   */
  readonly pixelsAtOnce: number
  readonly signal: AbortSignal
}

/** The CRFs a height is probed at by default, per codec. */
export const PER_TITLE_CRFS = {
  avc: [18, 24, 30, 36, 42, 48],
  hevc: [18, 24, 30, 36, 42, 48],
  av1: [20, 32, 44, 52, 58, 63]
} satisfies Record<QvbrCodec, ReadonlyArray<number>>

export const PER_TITLE_DEFAULTS = {
  heights: [2160, 1440, 1080, 720, 540, 360, 240],
  samples: 3,
  sampleSeconds: 4,
  stepRatio: 1.8,
  maxRungs: 6,
  minBitrate: 150_000,
  qualityGap: 6,
  peakRatio: 2,
  scoreHeight: 1080,
  pixelsAtOnce: 6 * 1920 * 1080,
  complexity: COMPLEXITY_DEFAULTS
} as const

const lerp = (from: number, to: number, at: number) => from + (to - from) * at

/** Where `value` falls between two points' `of`, as a fraction, when it falls between them. */
const between = <P>(points: ReadonlyArray<P>, of: (point: P) => number, value: number) => {
  for (let at = 1; at < points.length; at++) {
    const [a, b] = [of(points[at - 1]!), of(points[at]!)]
    if (value >= Math.min(a, b) && value <= Math.max(a, b)) return { a: points[at - 1]!, b: points[at]!, at: a === b ? 0 : (value - a) / (b - a) }
  }
  return undefined
}

/** A height's probes interpolated, in log bitrate, at `bitrate`. */
const atBitrate = (curve: ReadonlyArray<Probe>, bitrate: number): Probe | undefined => {
  const found = between(curve, (point) => Math.log(point.bitrate), Math.log(bitrate))
  return found === undefined ? undefined : { height: found.a.height, bitrate, crf: lerp(found.a.crf, found.b.crf, found.at), vmaf: lerp(found.a.vmaf, found.b.vmaf, found.at) }
}

/** A height's probes interpolated where they first reach `vmaf`, cheapest first. */
const atVmaf = (curve: ReadonlyArray<Probe>, vmaf: number): Probe | undefined => {
  const found = between(curve, (point) => point.vmaf, vmaf)
  return found === undefined ? undefined : { height: found.a.height, vmaf, crf: lerp(found.a.crf, found.b.crf, found.at), bitrate: Math.exp(lerp(Math.log(found.a.bitrate), Math.log(found.b.bitrate), found.at)) }
}

/** A height's best probe when even it spends less than `bitrate`. */
const bestUnder = (curve: ReadonlyArray<Probe>, bitrate: number) => {
  const best = curve.at(-1)
  return best !== undefined && best.bitrate < bitrate ? best : undefined
}

/** The upper convex hull of the probes in log bitrate against VMAF, cheapest first. @internal */
export const hullOf = (probes: ReadonlyArray<Probe>): ReadonlyArray<Probe> => {
  const hull: Array<Probe> = []
  const turns = (a: Probe, b: Probe, c: Probe) =>
    (Math.log(b.bitrate) - Math.log(a.bitrate)) * (c.vmaf - a.vmaf) - (b.vmaf - a.vmaf) * (Math.log(c.bitrate) - Math.log(a.bitrate)) >= 0
  for (const probe of [...probes].sort((a, b) => a.bitrate - b.bitrate)) {
    while (hull.length >= 2 && turns(hull.at(-2)!, hull.at(-1)!, probe)) hull.pop()
    hull.push(probe)
  }
  const top = hull.reduce((best, probe) => (probe.vmaf > best.vmaf ? probe : best))
  return hull.slice(0, hull.indexOf(top) + 1)
}

/**
 * The rungs from the probes: the top one where a height first reaches `target` at the least bitrate (or the best probe,
 * when none does), and each below it at the bitrate above divided by `stepRatio`, on whichever shorter height scores
 * best there, a height that cannot spend that much at its best probe; a step that would score within `qualityGap` of
 * the rung above is stepped again, once, so no two rungs are more than two steps apart.
 * @internal
 */
export const rungsOf = (probes: ReadonlyArray<Probe>, target: number, limits: Pick<PerTitleOptions, "stepRatio" | "maxRungs" | "minBitrate" | "qualityGap">): ReadonlyArray<Probe> => {
  const heights = [...new Set(probes.map((probe) => probe.height))]
  const curves = new Map(heights.map((height) => [height, probes.filter((probe) => probe.height === height).sort((a, b) => a.bitrate - b.bitrate)]))
  const bestOf = (candidates: ReadonlyArray<Probe | undefined>, better: (a: Probe, b: Probe) => boolean) =>
    candidates.filter((probe) => probe !== undefined).reduce<Probe | undefined>((best, probe) => (best === undefined || better(probe, best) ? probe : best), undefined)
  const top = bestOf([...curves.values()].flatMap((curve) => [atVmaf(curve, target), ...curve.filter((probe) => probe.vmaf >= target)]), (a, b) => a.bitrate < b.bitrate)
    ?? probes.reduce((best, probe) => (probe.vmaf > best.vmaf ? probe : best))
  const rungs = [top]
  let bitrate = top.bitrate
  let skipped = false
  while (rungs.length < limits.maxRungs) {
    const above = rungs.at(-1)!
    bitrate /= limits.stepRatio
    if (bitrate < limits.minBitrate) break
    const next = bestOf(heights.filter((height) => height < above.height).map((height) => atBitrate(curves.get(height)!, bitrate) ?? bestUnder(curves.get(height)!, bitrate)), (a, b) => a.vmaf > b.vmaf)
    if (next === undefined) break
    if (above.vmaf - next.vmaf < limits.qualityGap && !skipped) {
      skipped = true
      continue
    }
    skipped = false
    rungs.push(next)
    bitrate = next.bitrate
  }
  return rungs
}

/**
 * `samples` clips of `sampleSeconds`, never overlapping, each starting at a point of `curve`: the hardest window, then
 * windows ranked evenly below it, the n-th of `samples` at the (samples − n)/samples quantile, each the free one nearest
 * its rank; or the whole of `[start, end)` when it is shorter. The easiest stretch is never taken: black or credits
 * score near 100 for no bits, and their mean with a hard clip tops the ladder below what either needs.
 */
export const spansOf = (curve: ReadonlyArray<ComplexityPoint>, start: number, end: number, samples: number, sampleSeconds: number): ReadonlyArray<ProbeSpan> => {
  const spanOf = (from: number, to: number): ProbeSpan => {
    const inside = curve.filter((point) => point.end > from && point.start < to)
    return { start: from, end: to, hardness: sum(inside.map(({ bitrate }) => bitrate)) / inside.length }
  }
  if (end - start <= sampleSeconds) return [spanOf(start, end)]
  const windows = curve
    .map((point) => Math.max(point.start, start))
    .filter((from) => from + sampleSeconds <= end)
    .map((from) => spanOf(from, from + sampleSeconds))
    .sort((a, b) => a.hardness - b.hardness)
  const spans: Array<ProbeSpan> = []
  for (let at = 0; at < samples; at++) {
    const rank = ((windows.length - 1) * (samples - at)) / samples
    const free = windows.map((window, ranked) => ({ window, ranked })).filter(({ window }) => spans.every((span) => window.end <= span.start || window.start >= span.end))
    const nearest = free.reduce<typeof free[number] | undefined>((best, each) => (best === undefined || Math.abs(each.ranked - rank) < Math.abs(best.ranked - rank) ? each : best), undefined)
    if (nearest === undefined) break
    spans.push(nearest.window)
  }
  return spans
}

/**
 * A per-title ABR ladder for `source`: its complexity curve (`complexityCurveOf`) places `samples` clips (`spansOf`),
 * the hardest stretch first, and each is written losslessly at the tallest
 * candidate height it holds, encoded at every candidate height and CRF as `encode` would (CRF with QVBR's lookahead and
 * adaptive quantisation), and scored by `vmafOf` with it, both scaled to `scoreHeight`. The rungs are picked from each height's curve
 * of mean bitrate against mean VMAF: the top where the level's `QVBR_VMAF` is reached for the fewest bits, each
 * below it `stepRatio` cheaper on the shorter height that scores best there. Each rung is a capped CRF,
 * its VBV peak `peakRatio` times its estimated bitrate, which `encode` takes unchanged; the probes come back too, for a
 * host to keep beside the title.
 *
 * @example
 * ```ts
 * const ladder = await ladderOf({ ...PER_TITLE_DEFAULTS, source, codec: "avc", crfs: PER_TITLE_CRFS.avc, level: 8, maxBitrate: 12_000_000, keyFrameInterval: 2, vmafOf: scorerOf({ model: "vmaf_v0.6.1", threads: VMAF_THREADS, subsample: VMAF_PROBE_SUBSAMPLE }), signal })
 * await encode({ source, renditions: ladder.renditions, keyFrameInterval: 2, targetOf, hardwareAcceleration: REPRODUCIBLE, wholeIntervals: false, signal })
 * ```
 */
export const ladderOf = (options: PerTitleOptions): Promise<PerTitleLadder> =>
  probedLadderOf(options, async (track, start, end) => {
    const complexity = await complexityCurveOf({ ...options.complexity, height: options.scoreHeight, track, signal: options.signal })
    return { complexity, spans: spansOf(complexity, start, end, options.samples, options.sampleSeconds) }
  })

/** @internal */
export const probedLadderOf = async (options: PerTitleOptions, placed: (track: InputVideoTrack, start: number, end: number) => Promise<Pick<PerTitleLadder, "complexity" | "spans">>): Promise<PerTitleLadder> => {
  const dir = await mkdtemp(join(tmpdir(), "beeframe-per-title-"))
  try {
    using input = new Input({ source: options.source, formats: ALL_FORMATS })
    const track = await input.getPrimaryVideoTrack()
    if (track === null) throw new Error("cannot probe a ladder: no video track")
    const sourceHeight = await track.getDisplayHeight()
    const heights = options.heights.filter((height) => height <= sourceHeight).sort((a, b) => b - a)
    const referenceHeight = heights[0]
    if (referenceHeight === undefined) throw new Error(`cannot probe a ladder: every candidate height is taller than the source's ${sourceHeight}`)
    const { complexity, spans } = await placed(track, Math.max(await track.getFirstTimestamp(), 0), await track.computeDuration())
    const scores = new Map<string, Array<{ readonly bitrate: number; readonly vmaf: number }>>()
    for (const [index, span] of spans.entries()) {
      const reference = join(dir, `${index}.mp4`)
      const conversion = await Conversion.init({
        input,
        output: new Output({ format: new Mp4OutputFormat(), target: new FilePathTarget(reference) }),
        tracks: "primary",
        video: { codec: "avc", height: referenceHeight, quality: new Quality({ quantizer: 0 }), forceTranscode: true, hardwareAcceleration: REPRODUCIBLE, encoderControls: reproducibleControlsOf("avc", { options: { "x264-params": "qp=0" } }, REPRODUCIBLE) },
        audio: { discard: true },
        subtitle: { discard: true },
        trim: { start: span.start, end: span.end }
      })
      await executed(conversion, "cannot write a probe's reference", options.signal)
      using written = new Input({ source: new FilePathSource(reference), formats: ALL_FORMATS })
      const writtenTrack = (await written.getPrimaryVideoTrack())!
      const width = Math.round((await writtenTrack.getDisplayWidth()) * options.scoreHeight / referenceHeight / 2) * 2
      const seconds = (await writtenTrack.computeDuration()) - (await writtenTrack.getFirstTimestamp())
      for (const height of heights) {
        const fileOf = (crf: number) => join(dir, `${index}-${height}-${crf}.mp4`)
        const atOnce = Math.max(1, Math.floor(options.pixelsAtOnce / (height * Math.round((width * height) / options.scoreHeight))))
        for (let from = 0; from < options.crfs.length; from += atOnce) {
          const crfs = options.crfs.slice(from, from + atOnce)
          await encode({
            source: new FilePathSource(reference),
            renditions: crfs.map((crf) => ({
              type: "video" as const,
              codec: options.codec,
              height,
              ...cappedCrfOf(options.codec, crf, UNCAPPED),
              crf
            })),
            keyFrameInterval: options.keyFrameInterval,
            targetOf: ({ crf }) => new FilePathTarget(fileOf(crf)),
            hardwareAcceleration: REPRODUCIBLE,
            wholeIntervals: false,
            signal: options.signal
          })
          const vmafs = await options.vmafOf({ reference, distorted: crfs.map(fileOf), width, height: options.scoreHeight, signal: options.signal })
          for (const [at, crf] of crfs.entries()) {
            const key = `${height} ${crf}`
            scores.set(key, [...(scores.get(key) ?? []), { bitrate: ((await stat(fileOf(crf))).size * 8) / seconds, vmaf: vmafs[at]! }])
            await rm(fileOf(crf))
          }
        }
      }
      await rm(reference)
    }
    const mean = (values: ReadonlyArray<number>) => sum(values) / values.length
    const probes = [...scores].map(([key, each]): Probe => {
      const [height, crf] = key.split(" ").map(Number)
      return { height: height!, crf: crf!, bitrate: mean(each.map(({ bitrate }) => bitrate)), vmaf: mean(each.map(({ vmaf }) => vmaf)) }
    })
    const renditions = rungsOf(probes, QVBR_VMAF[options.level - 1]!, options).map((rung): PerTitleRendition => ({
      type: "video",
      codec: options.codec,
      height: rung.height,
      ...cappedCrfOf(options.codec, Math.round(rung.crf), qvbrCapOf(Math.min(options.maxBitrate, Math.round(rung.bitrate * options.peakRatio)))),
      estimate: { bitrate: rung.bitrate, vmaf: rung.vmaf }
    }))
    return { renditions, probes, hull: hullOf(probes), scoredHeight: options.scoreHeight, complexity, spans }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
