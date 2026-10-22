import { sum } from "beeframe/base/Numbers"
/** EBU R 128's target programme loudness, in LUFS. */
export const EBU_R128 = -23

/** ATSC A/85's target loudness, in LKFS (the same scale as LUFS). */
export const ATSC_A85 = -24

/** EBU R 128's maximum true-peak level, in dBTP. */
export const EBU_R128_TRUE_PEAK = -1

/** ATSC A/85's recommended maximum true-peak level, in dBTP. */
export const ATSC_A85_TRUE_PEAK = -2

/** A programme's loudness: `integrated` in LUFS, `range` (LRA, EBU Tech 3342) in LU, `truePeak` in dBTP. */
export interface Loudness {
  readonly integrated: number
  readonly range: number
  readonly truePeak: number
}

/**
 * BS.1770-4 Table 3's channel weights, in the order a decoder lays channels out: mono, stereo (L R), 5.0
 * (L R C Ls Rs) and 5.1 (L R C LFE Ls Rs), the LFE weighed at nothing.
 */
export const weightsOf = (channels: number): ReadonlyArray<number> => {
  const weights = new Map<number, ReadonlyArray<number>>([[1, [1]], [2, [1, 1]], [5, [1, 1, 1, 1.41, 1.41]], [6, [1, 1, 1, 0, 1.41, 1.41]]]).get(channels)
  if (weights === undefined) throw new Error(`BS.1770-4 states no weights for ${channels} channels`)
  return weights
}

interface Biquad {
  readonly b0: number
  readonly b1: number
  readonly b2: number
  readonly a1: number
  readonly a2: number
}

/** @internal */
export const linearOf = (db: number) => 10 ** (db / 20)

/**
 * The K-weighting pre-filter's two stages at any sample rate: BS.1770-4 states them at 48 kHz only, and
 * these are its analogue prototypes (a high shelf and a high pass) through the bilinear transform,
 * which reproduce its coefficients at 48 kHz.
 */
const kWeightingOf = (sampleRate: number): readonly [Biquad, Biquad] => {
  const shelf = Math.tan((Math.PI * 1681.974450955533) / sampleRate)
  const vh = linearOf(3.999843853973347)
  const vb = vh ** 0.4996667741545416
  const q1 = 0.7071752369554196
  const a0 = 1 + shelf / q1 + shelf * shelf
  const highPass = Math.tan((Math.PI * 38.13547087602444) / sampleRate)
  const q2 = 0.5003270373238773
  const c0 = 1 + highPass / q2 + highPass * highPass
  return [
    {
      b0: (vh + (vb * shelf) / q1 + shelf * shelf) / a0,
      b1: (2 * (shelf * shelf - vh)) / a0,
      b2: (vh - (vb * shelf) / q1 + shelf * shelf) / a0,
      a1: (2 * (shelf * shelf - 1)) / a0,
      a2: (1 - shelf / q1 + shelf * shelf) / a0
    },
    { b0: 1, b1: -2, b2: 1, a1: (2 * (highPass * highPass - 1)) / c0, a2: (1 - highPass / q2 + highPass * highPass) / c0 }
  ]
}

const oversamplingOf = (sampleRate: number) => {
  if (sampleRate < 96_000) return 4
  return sampleRate < 192_000 ? 2 : 1
}

/** Taps in each polyphase branch of the true-peak interpolator: 64 at 4x, past BS.1770-4 Annex 2's 48, so case 22 of Tech 3341 under-reads by 0.2 dB rather than 0.3. */
const TAPS = 16

/**
 * A Blackman-windowed sinc interpolator over `TAPS` samples, one branch per phase between the two middle
 * samples, each normalised to unity gain at DC; branch 0 is the earlier middle sample itself.
 */
const phasesOf = (factor: number): ReadonlyArray<Float64Array> =>
  Array.from({ length: factor }, (_, phase) => {
    const taps = Float64Array.from({ length: TAPS }, (_, tap) => {
      const distance = TAPS / 2 - 1 + phase / factor - tap
      const sinc = distance === 0 ? 1 : Math.sin(Math.PI * distance) / (Math.PI * distance)
      const window = 0.42 + 0.5 * Math.cos((Math.PI * distance) / (TAPS / 2)) + 0.08 * Math.cos((2 * Math.PI * distance) / (TAPS / 2))
      return sinc * window
    })
    const total = sum(taps)
    return taps.map((tap) => tap / total)
  })

/**
 * True peak (BS.1770-4 Annex 2): each channel interpolated `oversamplingOf(sampleRate)` times between its
 * samples. `push` takes one frame and answers the highest absolute value across channels in the span
 * starting `delay` samples back, which is how far the interpolator has to look ahead.
 */
class TruePeak {
  readonly delay = TAPS / 2
  private readonly phases: ReadonlyArray<Float64Array>
  private readonly history: ReadonlyArray<Float64Array>
  private at = 0

  constructor(channels: number, sampleRate: number) {
    this.phases = phasesOf(oversamplingOf(sampleRate))
    this.history = Array.from({ length: channels }, () => new Float64Array(TAPS))
  }

  push(frame: ArrayLike<number>): number {
    let peak = 0
    for (let channel = 0; channel < this.history.length; channel++) {
      const history = this.history[channel]!
      history[this.at] = frame[channel]!
      for (const phase of this.phases) {
        let value = 0
        for (let tap = 0; tap < TAPS; tap++) value += phase[tap]! * history[(this.at + 1 + tap) % TAPS]!
        peak = Math.max(peak, Math.abs(value))
      }
    }
    this.at = (this.at + 1) % TAPS
    return peak
  }
}

const dB = (power: number) => 10 * Math.log10(power)

const loudnessOfPower = (power: number) => -0.691 + dB(power)

const ABSOLUTE_GATE = -70

const meanPower = (powers: ReadonlyArray<number>) => sum(powers) / powers.length

/** BS.1770-4 2.8: gated at -70 LUFS, then at 10 LU below the loudness of what passed. */
const integratedOf = (blocks: ReadonlyArray<number>) => {
  const audible = blocks.filter((power) => loudnessOfPower(power) > ABSOLUTE_GATE)
  if (audible.length === 0) return -Infinity
  const relative = loudnessOfPower(meanPower(audible)) - 10
  return loudnessOfPower(meanPower(audible.filter((power) => loudnessOfPower(power) > relative)))
}

/** EBU Tech 3342: short-term loudness gated at -70 LUFS and 20 LU below the gated mean, then the 10th to 95th percentile. */
const rangeOf = (shortTerm: ReadonlyArray<number>) => {
  const audible = shortTerm.filter((power) => loudnessOfPower(power) >= ABSOLUTE_GATE)
  if (audible.length === 0) return 0
  const relative = loudnessOfPower(meanPower(audible)) - 20
  const gated = audible.map(loudnessOfPower).filter((loudness) => loudness >= relative).sort((a, b) => a - b)
  const percentile = (p: number) => gated[Math.round(((gated.length - 1) * p) / 100)]!
  return percentile(95) - percentile(10)
}

/**
 * A BS.1770-4 loudness meter: K-weighted mean square over 400 ms blocks every 100 ms for the integrated
 * loudness, over 3 s windows every 100 ms for the loudness range, and the true peak. Feed it every frame
 * of a programme, planar, then read `result`.
 */
export class LoudnessMeter {
  private readonly filters: readonly [Biquad, Biquad]
  private readonly state: ReadonlyArray<Float64Array>
  private readonly truePeak: TruePeak
  private readonly subBlock: number
  private readonly subBlocks: Array<number> = []
  private sum = 0
  private filled = 0
  private peak = 0
  private readonly weights: ReadonlyArray<number>

  constructor(sampleRate: number, weights: ReadonlyArray<number>) {
    this.weights = weights
    this.filters = kWeightingOf(sampleRate)
    this.state = weights.map(() => new Float64Array(8))
    this.truePeak = new TruePeak(weights.length, sampleRate)
    this.subBlock = Math.round(sampleRate / 10)
  }

  add(planes: ReadonlyArray<Float32Array>) {
    const frames = planes[0]?.length ?? 0
    const frame = new Float64Array(planes.length)
    const [first, second] = this.filters
    for (let at = 0; at < frames; at++) {
      let energy = 0
      for (let channel = 0; channel < planes.length; channel++) {
        const x = planes[channel]![at]!
        frame[channel] = x
        const s = this.state[channel]!
        const y1 = first.b0 * x + first.b1 * s[0]! + first.b2 * s[1]! - first.a1 * s[2]! - first.a2 * s[3]!
        s[1] = s[0]!
        s[0] = x
        s[3] = s[2]!
        s[2] = y1
        const y2 = second.b0 * y1 + second.b1 * s[4]! + second.b2 * s[5]! - second.a1 * s[6]! - second.a2 * s[7]!
        s[5] = s[4]!
        s[4] = y1
        s[7] = s[6]!
        s[6] = y2
        energy += this.weights[channel]! * y2 * y2
      }
      this.peak = Math.max(this.peak, this.truePeak.push(frame))
      this.sum += energy
      this.filled += 1
      if (this.filled === this.subBlock) {
        this.subBlocks.push(this.sum / this.subBlock)
        this.sum = 0
        this.filled = 0
      }
    }
  }

  private windowed(length: number) {
    return Array.from({ length: Math.max(0, this.subBlocks.length - length + 1) }, (_, at) => meanPower(this.subBlocks.slice(at, at + length)))
  }

  /** The gated loudness (BS.1770-4 2.8) of the last `seconds` added, what came before them forgotten: a running meter's, after which `result` covers only those. */
  recent(seconds: number): number {
    this.subBlocks.splice(0, Math.max(0, this.subBlocks.length - Math.round(seconds * 10)))
    return integratedOf(this.windowed(4))
  }

  result(): Loudness {
    const tail = new Float64Array(this.weights.length)
    let peak = this.peak
    for (let at = 0; at < this.truePeak.delay; at++) peak = Math.max(peak, this.truePeak.push(tail))
    return { integrated: integratedOf(this.windowed(4)), range: rangeOf(this.windowed(30)), truePeak: 20 * Math.log10(peak) }
  }
}

/** How far ahead the limiter sees a peak coming, and so how long its gain takes to reach it. */
export const LOOKAHEAD_SECONDS = 0.005

/** How long the limiter's gain takes to recover 63% of the way after a peak. */
const RELEASE_SECONDS = 0.05

/**
 * A look-ahead true-peak limiter after a linear `gain`: no interpolated value of the output exceeds
 * `ceiling` (linear, of full scale). The gain each span needs is held over the look-ahead and averaged
 * over it, so the reduction ramps down to its depth by the time the peak arrives, then recovers over
 * `RELEASE_SECONDS`. Audio leaves `latency` frames after it enters, and `flush` drains the rest.
 */
export class Limiter {
  readonly latency: number
  private readonly lookahead: number
  private readonly release: number
  private readonly truePeak: TruePeak
  private readonly delayed: ReadonlyArray<Float64Array>
  private readonly held: Float64Array
  private readonly window: Array<{ readonly at: number; readonly gain: number }> = []
  private entered = 0
  private emitted = 0
  private smoothed = 0
  private holding = 1
  private readonly gain: number
  private readonly ceiling: number

  constructor(channels: number, sampleRate: number, gain: number, ceiling: number) {
    this.gain = gain
    this.ceiling = ceiling
    this.lookahead = Math.round(sampleRate * LOOKAHEAD_SECONDS)
    this.release = 1 - Math.exp(-1 / (sampleRate * RELEASE_SECONDS))
    this.truePeak = new TruePeak(channels, sampleRate)
    this.latency = this.truePeak.delay + this.lookahead
    this.delayed = Array.from({ length: channels }, () => new Float64Array(this.latency + 1))
    this.held = new Float64Array(this.lookahead)
  }

  private step(frame: Float64Array, out: ReadonlyArray<Float32Array>, written: number): number {
    const slot = this.entered % (this.latency + 1)
    for (let channel = 0; channel < frame.length; channel++) this.delayed[channel]![slot] = frame[channel]!
    this.entered += 1
    const peak = this.truePeak.push(frame)
    const at = this.entered - 1 - this.truePeak.delay
    if (at < 0) return written
    const required = peak > this.ceiling ? this.ceiling / peak : 1
    while (this.window.length > 0 && this.window.at(-1)!.gain >= required) this.window.pop()
    this.window.push({ at, gain: required })
    if (this.window[0]!.at < at - this.lookahead) this.window.shift()
    this.holding = Math.min(this.window[0]!.gain, this.holding + (1 - this.holding) * this.release)
    this.smoothed += this.holding - this.held[at % this.lookahead]!
    this.held[at % this.lookahead] = this.holding
    if (at < this.lookahead) return written
    const gain = this.smoothed / this.lookahead
    const from = this.emitted % (this.latency + 1)
    for (let channel = 0; channel < frame.length; channel++) out[channel]![written] = this.delayed[channel]![from]! * gain
    this.emitted += 1
    return written + 1
  }

  push(planes: ReadonlyArray<Float32Array>): ReadonlyArray<Float32Array> {
    const frames = planes[0]?.length ?? 0
    const out = planes.map(() => new Float32Array(frames))
    const frame = new Float64Array(planes.length)
    let written = 0
    for (let at = 0; at < frames; at++) {
      for (let channel = 0; channel < planes.length; channel++) frame[channel] = planes[channel]![at]! * this.gain
      written = this.step(frame, out, written)
    }
    return out.map((plane) => plane.subarray(0, written))
  }

  flush(): ReadonlyArray<Float32Array> {
    const out = this.delayed.map(() => new Float32Array(this.latency))
    const silence = new Float64Array(this.delayed.length)
    let written = 0
    for (let at = 0; at < this.latency; at++) written = this.step(silence, out, written)
    return out.map((plane) => plane.subarray(0, written))
  }
}
