/** Seconds within which two times are one: a track's timescale (57600 for 25 fps) rounds where a segment opens by microseconds, so a splice there or a cue cut there is that close. @internal */
export const NEAR = 0.001

/** Times summed frame by frame drift below a key frame's second; held to the microseconds the encoder counts in, they land on it. @internal */
export const microsecondOf = (seconds: number) => Math.round(seconds * 1e6) / 1e6

/** A time to the millisecond, a microsecond's rounding either way still the same one. @internal */
export const millisecondOf = (seconds: number) => Math.floor(seconds * 1000 + 0.001)
