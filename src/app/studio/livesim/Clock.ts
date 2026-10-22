import { BUNDLE_EPOCH } from "./Bundle.ts"

/** The epoch a simulated stream starts at, in epoch seconds: the bundle's own, so its VOD and live dates agree. */
export const AVAILABILITY_START = BUNDLE_EPOCH

export interface SimulatedWindow {
  readonly mediaSequence: number
  readonly numbers: ReadonlyArray<number>
}

export interface LiveTimeline {
  readonly period: number
  readonly durations: ReadonlyArray<number>
  readonly depth: number
  readonly now: number
}

const completeBy = (elapsed: number, durations: ReadonlyArray<number>, period: number) => {
  if (period <= 0 || durations.length === 0) return { count: 0, endsAt: 0 }

  const loops = Math.floor(elapsed / period)
  let count = loops * durations.length
  let endsAt = loops * period

  for (const seconds of durations) {
    if (endsAt + seconds > elapsed) break
    endsAt += seconds
    count++
  }
  return { count, endsAt }
}

export const durationOf = (number: number, durations: ReadonlyArray<number>): number =>
  durations[bundleIndexOf(number, durations.length)]!

export const windowAt = (timeline: LiveTimeline): SimulatedWindow => {
  const elapsed = Math.max(0, timeline.now - AVAILABILITY_START)
  const { count } = completeBy(elapsed, timeline.durations, timeline.period)

  if (count === 0 || timeline.durations.length === 0) {
    return { mediaSequence: 0, numbers: [] }
  }

  const newest = count - 1
  const oldest = Math.max(0, newest - timeline.depth + 1)
  const numbers: Array<number> = []
  for (let number = oldest; number <= newest; number++) numbers.push(number)

  return { mediaSequence: oldest, numbers }
}

export interface SimulatedEdge {
  readonly number: number
  readonly seconds: number
}

export const producingAt = (timeline: Omit<LiveTimeline, "depth">): SimulatedEdge => {
  const elapsed = Math.max(0, timeline.now - AVAILABILITY_START)
  const { count } = completeBy(elapsed, timeline.durations, timeline.period)
  return { number: count, seconds: elapsed - startOf(count, timeline.durations, timeline.period) }
}

export const startOf = (number: number, durations: ReadonlyArray<number>, period: number): number => {
  const count = durations.length
  if (count === 0) return 0
  const loops = Math.floor(number / count)
  let seconds = loops * period
  for (let at = 0; at < number - loops * count; at++) seconds += durations[at]!
  return seconds
}

export const bundleIndexOf = (number: number, count: number): number => ((number % count) + count) % count
