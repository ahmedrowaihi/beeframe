import { describe, expect, it } from "vitest";
import { BUNDLE_EPOCH } from "./Bundle.ts";
import { bundleIndexOf, durationOf, producingAt, startOf } from "./Clock.ts";

const RAGGED = [...Array(29).fill(2), 2.0133, 0.008];

const timeline = (over: Partial<Parameters<typeof producingAt>[0]> = {}) => {
  const durations = over.durations ?? Array<number>(30).fill(2);
  return { durations, now: BUNDLE_EPOCH + 100, period: durations.reduce((sum, seconds) => sum + seconds, 0), ...over };
};

describe("live edge", () => {
  it("the segment in production follows the newest complete one", () => {
    expect(producingAt(timeline({ now: BUNDLE_EPOCH + 10 }))).toEqual({ number: 5, seconds: 0 });
    expect(producingAt(timeline({ now: BUNDLE_EPOCH + 11.5 }))).toEqual({ number: 5, seconds: 1.5 });
  });

  it("the edge advances one segment per segment duration", () => {
    const early = producingAt(timeline({ now: BUNDLE_EPOCH + 20 }));
    const later = producingAt(timeline({ now: BUNDLE_EPOCH + 30 }));

    expect(later.number - early.number).toBe(5);
  });

  it("a stream that has not produced a segment is producing its first", () => {
    expect(producingAt(timeline({ now: BUNDLE_EPOCH + 1 })).number).toBe(0);
    expect(producingAt(timeline({ now: BUNDLE_EPOCH - 60 })).number).toBe(0);
  });

  it("segment numbers keep climbing while the media loops", () => {
    expect(producingAt(timeline({ now: BUNDLE_EPOCH + 3600 })).number).toBe(1800);
    expect(bundleIndexOf(1799, 30)).toBe(29)
    expect(bundleIndexOf(-1, 30)).toBe(29);
    expect(durationOf(1799, Array(30).fill(2))).toBe(2);
    expect(bundleIndexOf(30, 30)).toBe(0);
    expect(bundleIndexOf(0, 30)).toBe(0);
  });
});

describe("ragged passes", () => {
  it("the edge tracks the real pass length, not a nominal one", () => {
    const pass = RAGGED.reduce((sum, seconds) => sum + seconds, 0);
    const tenPasses = producingAt(timeline({ durations: RAGGED, now: BUNDLE_EPOCH + pass * 10 }));

    expect(tenPasses.number).toBe(RAGGED.length * 10);
  });

  it("a segment keeps the duration of its place in the pass", () => {
    expect(durationOf(RAGGED.length, RAGGED)).toBe(RAGGED[0]!);
    expect(durationOf(RAGGED.length * 3 - 1, RAGGED)).toBe(RAGGED.at(-1)!);
  });
});

it("a segment's start is whole passes of the period plus the durations before it in its pass", () => {
  const durations = [2, 2, 2.013, 0.008];
  expect(startOf(0, durations, 6.021)).toBe(0);
  expect(startOf(4, durations, 6.021)).toBeCloseTo(6.021, 6);
  expect(startOf(6, durations, 6.021)).toBeCloseTo(10.021, 6);
});

it("renditions that tile a pass differently still land on one clock", () => {
  const video = [2, 2, 2];
  const audio = [1.5, 1.5, 1.5, 1.6];
  const period = 6;

  for (const loop of [0, 1, 1000, 14189839]) {
    expect(startOf(loop * video.length, video, period)).toBeCloseTo(loop * period, 6);
    expect(startOf(loop * audio.length, audio, period)).toBeCloseTo(loop * period, 6);
  }
});
