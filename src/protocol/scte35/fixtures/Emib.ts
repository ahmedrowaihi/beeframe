import type { TrackedEvent } from "../Emsg.ts"

/** An `emib` written as MediaLive's CMAF ingest sends it. */
export const emibOf = ({ delta, duration, id, message, scheme, value }: TrackedEvent, timescale: number): Uint8Array => {
  const strings = Uint8Array.from(`${scheme}\0${value}\0`, (char) => char.charCodeAt(0))
  const box = new Uint8Array(32 + strings.length + message.length)
  const view = new DataView(box.buffer)
  view.setUint32(0, box.length)
  box.set([0x65, 0x6d, 0x69, 0x62, 0], 4)
  view.setBigInt64(16, BigInt(Math.round(delta * timescale)))
  view.setUint32(24, Math.round(duration * timescale))
  view.setUint32(28, id)
  box.set(strings, 32)
  box.set(message, 32 + strings.length)
  return box
}

/** A sample of an event message track where nothing is active (ISO/IEC 23001-18 6.2). */
export const emebOf = (): Uint8Array => Uint8Array.from([0, 0, 0, 8, 0x65, 0x6d, 0x65, 0x62])
