/** A most-significant-first bit reader. */
export interface BitReader {
  bit(): number
  bits(width: number): number
  /** ITU-T H.264 9.1: an unsigned exp-Golomb code. */
  ue(): number
  /** ITU-T H.264 9.1.1: a signed exp-Golomb code. */
  se(): number
  skip(width: number): BitReader
  /** Bits read so far. */
  readonly at: number
  /** Whether a read went past the end or met an exp-Golomb code longer than 32 bits; every read from then on is 0. */
  readonly exhausted: boolean
}

/** A reader over `bytes` from byte `from`. */
export const bitReaderOf = (bytes: Uint8Array, from: number): BitReader => {
  let at = from * 8
  let exhausted = false
  const bit = () => {
    const byte = bytes[at >> 3]
    if (byte === undefined) {
      exhausted = true
      return 0
    }
    return (byte >> (7 - (at++ & 7))) & 1
  }
  const bits = (width: number) => {
    let value = 0
    for (let n = 0; n < width; n++) value = value * 2 + bit()
    return value
  }
  const ue = () => {
    let zeros = 0
    while (!exhausted && bit() === 0) {
      if (++zeros > 31) exhausted = true
    }
    return exhausted ? 0 : 2 ** zeros - 1 + bits(zeros)
  }
  const reader: BitReader = {
    bit,
    bits,
    ue,
    se: () => {
      const code = ue()
      return code % 2 === 1 ? (code + 1) / 2 : -code / 2
    },
    skip: (width) => {
      at += width
      return reader
    },
    get at() {
      return at
    },
    get exhausted() {
      return exhausted
    }
  }
  return reader
}

/** A most-significant-first bit writer; `bytes` pads the last byte with zeros. */
export const bitWriterOf = () => {
  const written: Array<number> = []
  let byte = 0
  let used = 0
  const writer = {
    put: (value: number, width: number) => {
      for (let bit = width - 1; bit >= 0; bit--) {
        byte = byte * 2 + (Math.floor(value / 2 ** bit) % 2)
        if (++used === 8) {
          written.push(byte)
          byte = 0
          used = 0
        }
      }
      return writer
    },
    bytes: (): Array<number> => (used === 0 ? [...written] : [...written, byte * 2 ** (8 - used)])
  }
  return writer
}
