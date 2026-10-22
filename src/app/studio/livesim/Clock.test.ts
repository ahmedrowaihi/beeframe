import { describe, expect, it } from "vitest";
import { AVAILABILITY_START, bundleIndexOf, durationOf, windowAt, startOf } from "./Clock.ts";

const RAGGED = [...Array(29).fill(2), 2.0133, 0.008];

const timeline = (over: Partial<Parameters<typeof windowAt>[0]> = {}) => {
  const durations = over.durations ?? Array<number>(30).fill(2);
  return { durations, depth: 5, now: AVAILABILITY_START + 100, period: durations.reduce((sum, seconds) => sum + seconds, 0), ...over };
};

describe("live window", () => {
  it("the newest listed segment is complete, not the one in progress", () => {
    const window = windowAt(timeline({ now: AVAILABILITY_START + 10 }));

    expect(window.numbers.at(-1)).toBe(4);
    expect(window.numbers).toEqual([0, 1, 2, 3, 4]);
  });

  it("the window slides and keeps its depth", () => {
    const early = windowAt(timeline({ now: AVAILABILITY_START + 20 }));
    const later = windowAt(timeline({ now: AVAILABILITY_START + 30 }));

    expect(early.numbers.length).toBe(5);
    expect(later.numbers.length).toBe(5);
    expect(later.mediaSequence).toBeGreaterThan(early.mediaSequence);
    expect(later.numbers.at(-1)! - early.numbers.at(-1)!).toBe(5);
  });

  it("a stream that has not produced a segment lists none", () => {
    const window = windowAt(timeline({ now: AVAILABILITY_START + 1 }));

    expect(window.numbers).toEqual([]);
    expect(window.mediaSequence).toBe(0);
  });

  it("the window does not reach back before the stream began", () => {
    const window = windowAt(timeline({ now: AVAILABILITY_START + 6 }));

    expect(window.numbers).toEqual([0, 1, 2]);
    expect(window.mediaSequence).toBe(0);
  });

  it("segment numbers keep climbing while the media loops", () => {
    const window = windowAt(timeline({ now: AVAILABILITY_START + 3600 }));

    expect(window.numbers.at(-1)).toBe(1799);
    expect(bundleIndexOf(1799, 30)).toBe(1799 % 30);
    expect(durationOf(1799, Array(30).fill(2))).toBe(2);
    expect(bundleIndexOf(30, 30)).toBe(0);
    expect(bundleIndexOf(0, 30)).toBe(0);
  });
});

describe("ragged passes", () => {
  it("the edge tracks the real pass length, not a nominal one", () => {
    const pass = RAGGED.reduce((sum, seconds) => sum + seconds, 0);
    const tenPasses = windowAt(timeline({ durations: RAGGED, now: AVAILABILITY_START + pass * 10 }));

    expect(tenPasses.numbers.at(-1)).toBe(RAGGED.length * 10 - 1);

    const nominal = windowAt(timeline({ durations: Array(31).fill(2), now: AVAILABILITY_START + pass * 10 }));
    expect(nominal.numbers.at(-1)).not.toBe(tenPasses.numbers.at(-1));
  });

  it("a segment keeps the duration of its place in the pass", () => {
    expect(durationOf(RAGGED.length, RAGGED)).toBe(RAGGED[0]!);
    expect(durationOf(RAGGED.length * 3 - 1, RAGGED)).toBe(RAGGED.at(-1)!);
  });
});

it("a segment's start is the same whether the manifest or the media requests it", () => {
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

it("without a shared period the same two renditions drift without bound", () => {
  const video = [2, 2, 2];
  const audio = [1.5, 1.5, 1.5, 1.6];

  expect(Math.abs(startOf(30_000, video, 6) - startOf(40_000, audio, 6.1))).toBeGreaterThan(900);
  expect(Math.abs(startOf(30_000, video, 6) - startOf(40_000, audio, 6))).toBeCloseTo(0, 6);
});

