import { assert, describe, it } from "vitest"
import { Limiter, type Loudness, LoudnessMeter, weightsOf } from "./Loudness.ts"

const RATE = 48_000

const amplitude = (dbfs: number) => 10 ** (dbfs / 20)

/** A 1 kHz sine at `dbfs` peak in every channel, as Tech 3341's tones are, continuing the phase where the last left off. */
const tones = (segments: ReadonlyArray<readonly [seconds: number, dbfs: number]>, levels: (dbfs: number) => ReadonlyArray<number> = (dbfs) => [dbfs, dbfs]) => {
  const total = Math.round(segments.reduce((sum, [seconds]) => sum + seconds, 0) * RATE)
  const channels = levels(0).length
  const planes = Array.from({ length: channels }, () => new Float32Array(total))
  let at = 0
  for (const [seconds, dbfs] of segments) {
    const gains = levels(dbfs).map(amplitude)
    for (let n = 0; n < Math.round(seconds * RATE); n++, at++) {
      const value = Math.sin((2 * Math.PI * 1000 * at) / RATE)
      for (let channel = 0; channel < channels; channel++) planes[channel]![at] = gains[channel]! * value
    }
  }
  return planes
}

const measured = (planes: ReadonlyArray<Float32Array>): Loudness => {
  const meter = new LoudnessMeter(RATE, weightsOf(planes.length))
  for (let at = 0; at < planes[0]!.length; at += 1024) meter.add(planes.map((plane) => plane.subarray(at, at + 1024)))
  return meter.result()
}

const within = (actual: number, expected: number, below: number, above: number, what: string) =>
  assert.isTrue(actual >= expected - below && actual <= expected + above, `${what}: ${actual.toFixed(3)}, expected ${expected} +${above}/-${below}`)

/** EBU Tech 3341 (2023) Table 1, cases 1 to 6: the integrated loudness, ±0.1 LU. */
describe("integrated loudness against EBU Tech 3341", { timeout: 300_000 }, () => {
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<Float32Array>, number]> = [
    ["1: stereo 1 kHz at -23 dBFS, 20 s", tones([[20, -23]]), -23],
    ["2: as 1 at -33 dBFS", tones([[20, -33]]), -33],
    ["3: -36, -23, -36 dBFS for 10, 60, 10 s", tones([[10, -36], [60, -23], [10, -36]]), -23],
    ["4: -72, -36, -23, -36, -72 dBFS for 10, 10, 60, 10, 10 s", tones([[10, -72], [10, -36], [60, -23], [10, -36], [10, -72]]), -23],
    ["5: -26, -20, -26 dBFS for 20, 20.1, 20 s", tones([[20, -26], [20.1, -20], [20, -26]]), -23],
    ["6: 5.0 at -28 dBFS in L and R, -24 in C, -30 in Ls and Rs", tones([[20, 0]], (dbfs) => [dbfs - 28, dbfs - 28, dbfs - 24, dbfs - 30, dbfs - 30]), -23]
  ]
  for (const [name, planes, expected] of cases) {
    it(name, () => within(measured(planes).integrated, expected, 0.1, 0.1, "I"))
  }
})

/** EBU Tech 3342 (2023) Table 1, cases 1 to 4: the loudness range, ±1 LU. */
describe("loudness range against EBU Tech 3342", { timeout: 300_000 }, () => {
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<readonly [number, number]>, number]> = [
    ["1: -20 then -30 dBFS, 20 s each", [[20, -20], [20, -30]], 10],
    ["2: -20 then -15 dBFS", [[20, -20], [20, -15]], 5],
    ["3: -40 then -20 dBFS", [[20, -40], [20, -20]], 20],
    ["4: -50, -35, -20, -35, -50 dBFS, 20 s each", [[20, -50], [20, -35], [20, -20], [20, -35], [20, -50]], 15]
  ]
  for (const [name, segments, expected] of cases) {
    it(name, () => within(measured(tones(segments)).range, expected, 1, 1, "LRA"))
  }
})

/** A stereo sine at `frequency`, `peak` of full scale, from `phase` degrees, faded in and out over 10 ms. */
const sine = (frequency: number, peak: number, phase: number) => {
  const length = RATE * 2
  const fade = RATE / 100
  const plane = Float32Array.from({ length }, (_, n) => {
    const taper = Math.min(1, n / fade, (length - 1 - n) / fade)
    return taper * peak * Math.sin(2 * Math.PI * (frequency / RATE) * n + (phase * Math.PI) / 180)
  })
  return [plane, plane.slice()]
}

/**
 * Case 20: fs/6 at 0.5 with one period of fs/4 at 1.0 spliced in phase, synthesised at 4 fs, low-passed
 * below the target's Nyquist and taken every fourth sample from `offset`, so the peak falls between samples.
 */
const burst = (offset: number) => {
  const high = RATE * 4
  const before = high / 10
  const period = high / (RATE / 4)
  const length = high / 5
  const source = Float64Array.from({ length }, (_, n) => {
    if (n >= before && n < before + period) return Math.sin((2 * Math.PI * (n - before)) / period)
    const shifted = n < before ? n : n - period
    return 0.5 * Math.sin((2 * Math.PI * (RATE / 6) * (shifted - before)) / high)
  })
  const taps = 511
  const cutoff = 21_000 / high
  const kernel = Float64Array.from({ length: taps }, (_, k) => {
    const at = k - (taps - 1) / 2
    const sinc = at === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * at) / (Math.PI * at)
    return sinc * (0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * k) / (taps - 1)))
  })
  const gain = kernel.reduce((sum, tap) => sum + tap, 0)
  const plane = Float32Array.from({ length: Math.floor((length - offset) / 4) }, (_, n) => {
    let value = 0
    for (let k = 0; k < taps; k++) value += kernel[k]! * (source[4 * n + offset - k + (taps - 1) / 2] ?? 0)
    return value / gain
  })
  return [plane, plane.slice()]
}

/** EBU Tech 3341 (2023) Table 1, cases 15 to 23: the maximum true-peak level, +0.2/-0.4 dB. */
describe("true peak against EBU Tech 3341", { timeout: 300_000 }, () => {
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<Float32Array>, number]> = [
    ["15: fs/4 at 0.5, 0 degrees", sine(RATE / 4, 0.5, 0), -6],
    ["16: fs/4 at 0.5, 45 degrees", sine(RATE / 4, 0.5, 45), -6],
    ["17: fs/6 at 0.5, 60 degrees", sine(RATE / 6, 0.5, 60), -6],
    ["18: fs/8 at 0.5, 67.5 degrees", sine(RATE / 8, 0.5, 67.5), -6],
    ["19: fs/4 at 1.41, 45 degrees", sine(RATE / 4, 1.41, 45), 3],
    ["20: an fs/4 period at 1.0 inside fs/6 at 0.5, offset 0", burst(0), 0],
    ["21: as 20, offset 1", burst(1), 0],
    ["22: as 20, offset 2", burst(2), 0],
    ["23: as 20, offset 3", burst(3), 0]
  ]
  for (const [name, planes, expected] of cases) {
    it(name, () => within(measured(planes).truePeak, expected, 0.4, 0.2, "true peak"))
  }

  /** The case a sample-peak meter fails: every sample of fs/4 at 45 degrees is 3 dB below the wave. */
  it("reads the peak between samples, not the samples", () => {
    const [plane] = sine(RATE / 4, 1.41, 45)
    const samplePeak = 20 * Math.log10(Math.max(...plane!.map(Math.abs)))
    assert.isBelow(samplePeak, 0.1)
    assert.isAbove(measured(sine(RATE / 4, 1.41, 45)).truePeak, 2.8)
  })
})

describe("Limiter", { timeout: 300_000 }, () => {
  const limited = (planes: ReadonlyArray<Float32Array>, gain: number, ceiling: number) => {
    const limiter = new Limiter(planes.length, RATE, gain, ceiling)
    const parts = [limiter.push(planes), limiter.flush()]
    return planes.map((_, channel) => Float32Array.from(parts.flatMap((part) => [...part[channel]!])))
  }

  it("keeps every frame, in order, delayed by nothing once flushed", () => {
    const planes = tones([[1, -30]])
    const out = limited(planes, 1, 1)
    assert.strictEqual(out[0]!.length, planes[0]!.length)
    assert.deepStrictEqual([...out[0]!.subarray(1000, 1010)], [...planes[0]!.subarray(1000, 1010)])
  })

  it("applies the gain alone where nothing reaches the ceiling", () => {
    const planes = tones([[1, -30]])
    const out = limited(planes, 2, 1)
    assert.closeTo(out[0]![12_345]!, planes[0]![12_345]! * 2, 1e-6)
  })

  it("holds the true peak at the ceiling, and leaves the quiet part alone", () => {
    const planes = tones([[2, -20], [0.5, -2], [2, -20]])
    const out = limited(planes, amplitude(10), amplitude(-1))
    within(measured(out).truePeak, -1, 0.5, 0.05, "the limited burst's true peak")
    assert.closeTo(out[0]![4 * RATE]!, planes[0]![4 * RATE]! * amplitude(10), 1e-3, "released a second and a half after")
  })
})
