import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, assert, beforeAll, describe, it } from "vitest"
import { FilePathSource, FilePathTarget } from "mediabunny"
import { encode } from "./Encode.ts"
import { QVBR_VMAF, REPRODUCIBLE } from "./Coding.ts"
import type { ComplexityPoint } from "./Complexity.ts"
import { card, enlarged, LOSSLESS, noisy, shots, solid, videoOf, VMAF_TEST_THREADS, writeVideo } from "./fixtures/Media.ts"
import { hullOf, ladderOf, PER_TITLE_CRFS, PER_TITLE_DEFAULTS, type PerTitleLadder, type PerTitleOptions, type Probe, probedLadderOf, rungsOf, spansOf } from "./PerTitle.ts"
import { scorerOf, VMAF_PROBE_SUBSAMPLE } from "./Vmaf.ts"

const vmafOf = scorerOf({ model: "vmaf_v0.6.1", threads: VMAF_TEST_THREADS, subsample: VMAF_PROBE_SUBSAMPLE })

const LIMITS = { stepRatio: 1.8, maxRungs: 6, minBitrate: 50_000, qualityGap: 0 }

/** Three heights whose VMAF rises with log bitrate; 270 beats 180 at some bitrates but is never on the hull. */
const PROBES: ReadonlyArray<Probe> = [
  ...[[100_000, 70], [200_000, 80], [400_000, 85], [800_000, 87]].map(([bitrate, vmaf]) => ({ height: 180, crf: 0, bitrate: bitrate!, vmaf: vmaf! })),
  ...[[400_000, 85.5], [600_000, 87.5]].map(([bitrate, vmaf]) => ({ height: 270, crf: 0, bitrate: bitrate!, vmaf: vmaf! })),
  ...[[300_000, 82], [600_000, 90], [1_200_000, 95]].map(([bitrate, vmaf], at) => ({ height: 360, crf: 30 - 4 * at, bitrate: bitrate!, vmaf: vmaf! }))
]

describe("hullOf and rungsOf", () => {
  it("keeps only the probes on the upper convex hull, cheapest first, up to the best", () => {
    assert.deepStrictEqual(hullOf(PROBES).map(({ height, bitrate }) => `${height}@${bitrate}`), ["180@100000", "180@200000", "360@600000", "360@1200000"])
  })

  it("puts the top rung where a height first reaches the target, interpolated, and steps down onto the shorter height that scores best there", () => {
    const rungs = rungsOf(PROBES, 93, LIMITS)
    assert.strictEqual(rungs[0]!.height, 360)
    assert.closeTo(rungs[0]!.vmaf, 93, 1e-9)
    assert.closeTo(rungs[0]!.crf, 26 - 4 * (3 / 5), 1e-9)
    assert.deepStrictEqual(rungs.map(({ height }) => height), [360, 270, 180], "270 is off the hull but beats 180 at the second rung's bitrate")
    assert.closeTo(rungs[1]!.bitrate, rungs[0]!.bitrate / LIMITS.stepRatio, 1e-6)
    assert.closeTo(rungs[2]!.bitrate, rungs[1]!.bitrate / LIMITS.stepRatio, 1e-6)
  })

  it("stops at maxRungs and minBitrate", () => {
    assert.strictEqual(rungsOf(PROBES, 93, { ...LIMITS, maxRungs: 1 }).length, 1)
    assert.strictEqual(rungsOf(PROBES, 93, { ...LIMITS, minBitrate: 600_000 }).length, 1)
    assert.strictEqual(rungsOf(PROBES, 93, { ...LIMITS, minBitrate: 400_000 }).length, 2)
  })

  it("takes a shorter height's best probe when even it spends less than the stepped bitrate", () => {
    const probes = [...PROBES.filter(({ height }) => height === 360), { height: 180, crf: 18, bitrate: 200_000, vmaf: 80 }]
    assert.deepStrictEqual(rungsOf(probes, 93, LIMITS).slice(1), [probes.at(-1)])
  })

  it("steps again past a rung a viewer could not tell from the one above", () => {
    const gaps = (rungs: ReadonlyArray<Probe>) => rungs.slice(1).map((rung, at) => rungs[at]!.vmaf - rung.vmaf)
    assert.isBelow(Math.min(...gaps(rungsOf(PROBES, 93, LIMITS))), 6, "without a gap two rungs are closer than a JND")
    const rungs = rungsOf(PROBES, 93, { ...LIMITS, qualityGap: 6 })
    assert.isAtLeast(rungs.length, 3)
    for (const gap of gaps(rungs)) assert.isAtLeast(gap, 6)
    const flat = PROBES.map((probe) => ({ ...probe, vmaf: 80 + (probe.vmaf - 70) / 5 }))
    const steps = rungsOf(flat, 85, { ...LIMITS, qualityGap: 6 })
    assert.isAtLeast(steps.length, 2)
    for (const [at, rung] of steps.slice(1).entries()) assert.closeTo(steps[at]!.bitrate / rung.bitrate, LIMITS.stepRatio ** 2, 1e-6, "on a flat curve it skips one step, never two")
  })

  it("takes the best probe when no height reaches the target", () => {
    assert.deepStrictEqual(rungsOf(PROBES, 99, LIMITS)[0], PROBES.at(-1))
  })
})

describe("spansOf", () => {
  const curveOf = (values: ReadonlyArray<number>): ReadonlyArray<ComplexityPoint> => values.map((bitrate, at) => ({ start: at, end: at + 1, bitrate }))

  it("takes the hardest window, then windows at the 2/3 and 1/3 quantiles, none overlapping", () => {
    const spans = spansOf(curveOf([5, 5, 6, 1, 1, 7, 50, 60, 7, 5, 4, 5]), 0, 12, 3, 2)
    assert.deepStrictEqual(spans.map(({ start, end }) => [start, end]), [[6, 8], [8, 10], [10, 12]])
    assert.isAbove(spans[0]!.hardness, spans[1]!.hardness)
    assert.isAbove(spans[1]!.hardness, spans[2]!.hardness)
  })

  it("probes the whole source when it is no longer than a clip, and stops when no window is left free", () => {
    assert.deepStrictEqual(spansOf(curveOf([3, 4]), 0, 2, 3, 4).map(({ start, end }) => [start, end]), [[0, 2]])
    assert.strictEqual(spansOf(curveOf([1, 2, 3, 4, 5]), 0, 5, 3, 2).length, 2)
  })
})

describe("ladderOf", { timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-per-title-test-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const LEVEL = 8
  const SOURCES = { easy: join(dir, "easy.mp4"), hard: join(dir, "hard.mp4") }
  beforeAll(async () => {
    const clip = { width: 640, height: 360, frames: 150, frameRate: 25 }
    await writeVideo(SOURCES.easy, { ...LOSSLESS, ...clip, paint: enlarged(card(1), 4) })
    await writeVideo(SOURCES.hard, { ...LOSSLESS, ...clip, paint: noisy(card(2), 8, 3) })
  }, 120_000)
  const ladders = new Map<string, Promise<PerTitleLadder>>()
  const ladderFor = (name: keyof typeof SOURCES) => {
    const ladder = ladders.get(name) ?? ladderOf({
      ...PER_TITLE_DEFAULTS,
      heights: [360, 270, 180],
      samples: 2,
      sampleSeconds: 2,
      minBitrate: 50_000,
      source: new FilePathSource(SOURCES[name]),
      codec: "avc",
      crfs: PER_TITLE_CRFS.avc,
      level: LEVEL,
      maxBitrate: 20_000_000,
      keyFrameInterval: 2,
      scoreHeight: 360,
      vmafOf,
      signal: AbortSignal.timeout(600_000)
    })
    ladders.set(name, ladder)
    return ladder
  }

  it("spends far less on an easy source than a hard one at the same level, in fewer or as many rungs", async () => {
    const [easy, hard] = [await ladderFor("easy"), await ladderFor("hard")]
    assert.isBelow(easy.renditions[0]!.estimate.bitrate, hard.renditions[0]!.estimate.bitrate / 2)
    assert.isAtMost(easy.renditions.length, hard.renditions.length)
    assert.isAbove(hard.renditions.length, 1, "the hard source needs a ladder")
  })

  it("decreases height strictly with bitrate down the ladder", async () => {
    for (const name of ["easy", "hard"] as const) {
      const { renditions } = await ladderFor(name)
      for (const [at, rung] of renditions.entries()) {
        if (at === 0) continue
        assert.isBelow(rung.height, renditions[at - 1]!.height, `${name} rung ${at}`)
        assert.isBelow(rung.estimate.bitrate, renditions[at - 1]!.estimate.bitrate, `${name} rung ${at}`)
      }
    }
  })

  it("encodes every rung through encode as it is, the top one within 3 VMAF of the level's target", async () => {
    for (const name of ["easy", "hard"] as const) {
      const { renditions, scoredHeight } = await ladderFor(name)
      const fileOf = (at: number) => join(dir, `${name}-rung-${at}.mp4`)
      await encode({
        source: new FilePathSource(SOURCES[name]),
        renditions,
        keyFrameInterval: 2,
        targetOf: (rendition) => new FilePathTarget(fileOf(renditions.indexOf(rendition))),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        signal: AbortSignal.timeout(300_000)
      })
      for (const [at, rung] of renditions.entries()) {
        assert.strictEqual((await videoOf(fileOf(at))).height, rung.height, `${name} rung ${at}`)
      }
      const [top] = await vmafOf({ reference: SOURCES[name], distorted: [fileOf(0)], width: 640, height: scoredHeight, signal: AbortSignal.timeout(120_000) })
      assert.closeTo(top!, QVBR_VMAF[LEVEL - 1]!, 3)
    }
  })
})

describe("ladderOf on a calm source with one hard scene", { timeout: 900_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "beeframe-per-title-hidden-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, "hidden.mp4")
  const HARD = { start: 5, end: 7 }
  beforeAll(async () => {
    await writeVideo(source, {
      ...LOSSLESS,
      keyFrameInterval: 1,
      width: 640,
      height: 360,
      frames: 300,
      frameRate: 25,
      paint: shots([[solid([16, 16, 16]), 50], [enlarged(card(1), 4), 75], [noisy(card(2), 8, 3), 50], [enlarged(card(3), 4), 125]])
    })
  }, 120_000)
  const optionsOf = (): PerTitleOptions => ({
    ...PER_TITLE_DEFAULTS,
    heights: [360, 270, 180],
    samples: 2,
    sampleSeconds: 2,
    minBitrate: 50_000,
    source: new FilePathSource(source),
    codec: "avc",
    crfs: PER_TITLE_CRFS.avc,
    level: 8,
    maxBitrate: 20_000_000,
    keyFrameInterval: 2,
    scoreHeight: 360,
    vmafOf,
    signal: AbortSignal.timeout(900_000)
  })

  it("places a probe on the hard scene that evenly placed clips miss, and tops the ladder higher for it", async () => {
    const even = await probedLadderOf(optionsOf(), async (_, start, end) => ({
      complexity: [],
      spans: [0, 1].map((at) => ({ start: start + ((end - start - 2) * (at + 0.5)) / 2, end: start + ((end - start - 2) * (at + 0.5)) / 2 + 2, hardness: 0 }))
    }))
    const placed = await ladderOf(optionsOf())
    for (const span of even.spans) assert.isTrue(span.end <= HARD.start || span.start >= HARD.end, "even placement misses the hard scene")
    assert.deepStrictEqual([placed.spans[0]!.start, placed.spans[0]!.end], [HARD.start, HARD.end])
    assert.strictEqual(placed.complexity.length, 12, "a point at every key frame, one a second")
    assert.isAbove(placed.renditions[0]!.estimate.bitrate, 2 * even.renditions[0]!.estimate.bitrate, "the hard scene needs bits the calm ones never ask for")
  })

  it("probes the same whether a height's CRFs are encoded all at once or one at a time under pixelsAtOnce", async () => {
    const spans = async () => ({ complexity: [], spans: [{ start: 1, end: 3, hardness: 0 }] })
    const together = await probedLadderOf(optionsOf(), spans)
    const apart = await probedLadderOf({ ...optionsOf(), pixelsAtOnce: 1 }, spans)
    assert.lengthOf(together.probes, 3 * PER_TITLE_CRFS.avc.length)
    assert.deepStrictEqual(apart.probes, together.probes)
  })
})
