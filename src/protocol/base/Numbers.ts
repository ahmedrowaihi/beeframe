/** The MPEG-2 system clock PTS, DTS and SCTE-35 count in, and the timescale a DASH EventStream of them states. */
export const TICKS_PER_SECOND = 90_000

/** ISO/IEC 13818-1: PTS and DTS are 33 bits, so their clock wraps every 2^33 ticks. */
export const PTS_WRAP = 2 ** 33

/** Seconds closer than this are the same time: what float arithmetic on media times leaves behind. */
export const EPSILON = 1e-6

/** Seconds to the millisecond, as every manifest, playlist and tracking document writes them. */
export const round3 = (value: number) => Number(value.toFixed(3))

export const sum = (values: Iterable<number>) => {
  let total = 0
  for (const value of values) total += value
  return total
}

/** A live window's DVR depth, its DASH `timeShiftBufferDepth`: how long the shortest rendition's listed segments last. */
export const windowDepthOf = (renditions: ReadonlyArray<{ readonly segments: ReadonlyArray<{ readonly duration: number }> }>) =>
  Math.min(...renditions.map(({ segments }) => sum(segments.map(({ duration }) => duration))))
