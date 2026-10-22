/** A cue as a caption or subtitle states it: seconds from the start of the stream. */
export interface Cue {
  readonly timestamp: number
  readonly duration: number
  readonly text: string
  readonly identifier?: string
  readonly settings?: string
}
