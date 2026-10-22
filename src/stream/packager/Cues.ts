/** A cue as a caption or subtitle states it: seconds from the start of the stream. */
export interface Cue {
  readonly timestamp: number
  readonly duration: number
  readonly text: string
  readonly identifier?: string
  readonly settings?: string
}

const PLACEMENTS = ["", "line:10% align:start position:20%", "line:90% align:end position:80%", "align:center"]

/** One cue per segment-length span, placed in turn, and every fourth followed by one spanning the next boundary. */
export const cuesFor = (startAt: number, duration: number, segment: number): Array<Cue> => {
  const cues: Array<Cue> = []
  const count = Math.max(1, Math.floor(duration / segment))
  for (let index = 0; index < count; index++) {
    const from = startAt + index * segment
    const settings = PLACEMENTS[index % PLACEMENTS.length]!
    const cue = { identifier: `${index + 1}`, timestamp: from + 0.05, duration: segment - 0.1, text: `cue ${index + 1} at ${Math.round(from)}s` }
    cues.push(settings === "" ? cue : { ...cue, settings })
    if (index % 4 === 3 && index < count - 1) {
      const boundary = startAt + (index + 1) * segment
      cues.push({
        identifier: `${index + 1}b`,
        timestamp: boundary - segment / 4,
        duration: segment / 2,
        text: `spanning the boundary at ${Math.round(boundary)}s`,
        settings: "line:50%"
      })
    }
  }
  return cues
}
