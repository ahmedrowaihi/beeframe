import type { ClosedCaptionBytePair } from "mediabunny"

const CONTROL = 0x14
const ROLL_UP_2 = 0x25
const CARRIAGE_RETURN = 0x2d

const parity = (byte: number): number => {
  let bits = byte & 0x7f
  let ones = 0
  while (bits) {
    ones += bits & 1
    bits >>= 1
  }
  return (byte & 0x7f) | (ones % 2 === 0 ? 0x80 : 0)
}

const pair = (byte0: number, byte1: number): ClosedCaptionBytePair => ({
  type: 0,
  byte0: parity(byte0),
  byte1: parity(byte1)
})

export const rollUpLine = (text: string): Array<ClosedCaptionBytePair> => {
  const pairs: Array<ClosedCaptionBytePair> = [
    pair(CONTROL, ROLL_UP_2),
    pair(CONTROL, ROLL_UP_2),
    pair(CONTROL, CARRIAGE_RETURN),
    pair(CONTROL, CARRIAGE_RETURN)
  ]
  const characters = text.replace(/[^\x20-\x7e]/g, " ").toUpperCase()
  for (let at = 0; at < characters.length; at += 2) {
    pairs.push(pair(characters.charCodeAt(at), characters.charCodeAt(at + 1) || 0x80))
  }
  return pairs
}
