/** Frame numbers SMPTE 12M drop-frame skips at each minute but every tenth at `frameRate`: 2 at 29.97, 4 at 59.94. @internal */
export const droppedPerMinute = (frameRate: number) => Math.round(frameRate / 15)

/**
 * The frame numbers `timecode` skips each minute at `frameRate`: `droppedPerMinute` for `HH:MM:SS;FF`, 0 for `HH:MM:SS:FF`.
 *
 * @throws for a drop-frame timecode at a whole frame rate, which counts every frame.
 * @internal
 */
export const droppedOf = (timecode: string, frameRate: number) => {
  if (!timecode.includes(";")) return 0
  if (Number.isInteger(frameRate)) throw new Error(`a drop-frame timecode (${timecode}) counts 29.97 or 59.94 frames a second, not ${frameRate}`)
  return droppedPerMinute(frameRate)
}

/** The frames a SMPTE timecode counts at `frameRate`: `HH:MM:SS:FF`, or `HH:MM:SS;FF` drop-frame at 29.97 or 59.94. @internal */
export const framesOfTimecode = (timecode: string, frameRate: number) => {
  const match = /^(\d{2}):(\d{2}):(\d{2})[:;](\d{2,3})$/.exec(timecode)
  if (match === null) throw new Error(`${timecode} is not a timecode: HH:MM:SS:FF, or HH:MM:SS;FF for drop-frame`)
  const [, hours, minutes, seconds, frames] = match
  const elapsedMinutes = Number(hours) * 60 + Number(minutes)
  const counted = (elapsedMinutes * 60 + Number(seconds)) * Math.round(frameRate) + Number(frames)
  return counted - droppedOf(timecode, frameRate) * (elapsedMinutes - Math.floor(elapsedMinutes / 10))
}

const pad = (value: number) => String(value).padStart(2, "0")

/** The timecode of `frame` at `frameRate`, `dropped` frame numbers skipped each minute but every tenth (`;` when any are). @internal */
export const timecodeOfFrames = (frame: number, frameRate: number, dropped: number) => {
  const nominal = Math.round(frameRate)
  const perTenMinutes = nominal * 600 - dropped * 9
  const remainder = frame % perTenMinutes
  const skipped = remainder > dropped ? dropped * Math.floor((remainder - dropped) / (nominal * 60 - dropped)) : 0
  const counted = frame + dropped * 9 * Math.floor(frame / perTenMinutes) + skipped
  const seconds = Math.floor(counted / nominal)
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}${dropped === 0 ? ":" : ";"}${pad(counted % nominal)}`
}
