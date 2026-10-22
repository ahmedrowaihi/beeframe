import { type BitReader, bitReaderOf } from "beeframe/base/Bits"

/** A video stream's picture as its sequence parameter set states it. */
export interface VideoFacts {
  readonly kind: "video"
  /** Displayed pixels, past the SPS's cropping. */
  readonly width: number
  readonly height: number
  /** Frames per second from the SPS's VUI timing, or `undefined` where it states no fixed rate: `frameRateOf` reads one from the stream's times. */
  readonly frameRate: number | undefined
  readonly scan: "progressive" | "interlaced"
}

/** An audio stream's channels and sample rate as its frame header states them. */
export interface AudioFacts {
  readonly kind: "audio"
  readonly channels: number
  readonly sampleRate: number
}

export type StreamFacts = VideoFacts | AudioFacts

/** Frames per second from the presentation times of frames read in a row, in seconds: the shortest step between two once sorted, as B-frames reorder them; `undefined` from fewer than two. */
export const frameRateOf = (times: ReadonlyArray<number>): number | undefined => {
  const sorted = [...times].sort((a, b) => a - b)
  const steps = sorted.slice(1).map((time, at) => time - sorted[at]!).filter((step) => step > 1e-4)
  return steps.length === 0 ? undefined : Math.round(1000 / Math.min(...steps)) / 1000
}

const rbspOf = (nal: Uint8Array) => {
  const out: Array<number> = []
  let zeros = 0
  for (const byte of nal) {
    if (byte === 3 && zeros >= 2) {
      zeros = 0
      continue
    }
    zeros = byte === 0 ? zeros + 1 : 0
    out.push(byte)
  }
  return Uint8Array.from(out)
}

const nalsOf = (data: Uint8Array) => {
  const starts: Array<number> = []
  for (let at = 0; at + 2 < data.length; at++) if (data[at] === 0 && data[at + 1] === 0 && data[at + 2] === 1) starts.push(at + 3)
  return starts.map((start, n) => {
    let end = n + 1 < starts.length ? starts[n + 1]! - 3 : data.length
    while (end > start && data[end - 1] === 0) end--
    return data.subarray(start, end)
  })
}

const scalingListsSkipped = (bits: BitReader, count: number) => {
  for (let list = 0; list < count; list++) {
    if (bits.bit() === 0) continue
    const size = list < 6 ? 16 : 64
    for (let n = 0, last = 8, next = 8; n < size; n++) {
      if (next !== 0) next = (last + bits.se() + 256) % 256
      last = next === 0 ? last : next
    }
  }
}

const aspectAndSignalSkipped = (bits: BitReader) => {
  if (bits.bit() === 1 && bits.bits(8) === 255) bits.skip(32)
  if (bits.bit() === 1) bits.skip(1)
  if (bits.bit() === 1) {
    bits.skip(4)
    if (bits.bit() === 1) bits.skip(24)
  }
  if (bits.bit() === 1) {
    bits.ue()
    bits.ue()
  }
}

/** SubWidthC and SubHeightC by chroma_format_idc, monochrome cropping in single samples. */
const CHROMA_SUBSAMPLING = [[1, 1], [2, 2], [2, 1], [1, 1]] as const

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135])

/** ITU-T H.264 E.1.1: the VUI's timing, as a frame rate. */
const avcFrameRateOf = (bits: BitReader) => {
  if (bits.bit() === 0) return undefined
  aspectAndSignalSkipped(bits)
  if (bits.bit() === 0) return undefined
  const tick = bits.bits(32)
  const scale = bits.bits(32)
  return tick > 0 && bits.bit() === 1 ? scale / (2 * tick) : undefined
}

/** ITU-T H.264 7.3.2.1.1 and E.1.1. */
const avcFactsOf = (sps: Uint8Array): VideoFacts | undefined => {
  const bits = bitReaderOf(sps, 0)
  const profile = bits.bits(8)
  bits.skip(16)
  bits.ue()
  let chroma = 1
  if (HIGH_PROFILES.has(profile)) {
    chroma = bits.ue()
    if (chroma === 3) bits.skip(1)
    bits.ue()
    bits.ue()
    bits.skip(1)
    if (bits.bit() === 1) scalingListsSkipped(bits, chroma === 3 ? 12 : 8)
  }
  bits.ue()
  const order = bits.ue()
  if (order === 0) bits.ue()
  else if (order === 1) {
    bits.skip(1)
    bits.se()
    bits.se()
    for (let cycle = bits.ue(); cycle > 0 && !bits.exhausted; cycle--) bits.se()
  }
  bits.ue()
  bits.skip(1)
  const widthMbs = bits.ue() + 1
  const heightUnits = bits.ue() + 1
  const frameMbsOnly = bits.bit()
  if (frameMbsOnly === 0) bits.skip(1)
  bits.skip(1)
  const crop = bits.bit() === 1 ? [bits.ue(), bits.ue(), bits.ue(), bits.ue()] : [0, 0, 0, 0]
  const [cropX, cropY] = CHROMA_SUBSAMPLING[chroma] ?? [1, 1]
  const width = widthMbs * 16 - cropX * (crop[0]! + crop[1]!)
  const height = (2 - frameMbsOnly) * (heightUnits * 16 - cropY * (crop[2]! + crop[3]!))
  if (bits.exhausted) return undefined
  const frameRate = avcFrameRateOf(bits)
  return { kind: "video", width, height, frameRate: bits.exhausted ? undefined : frameRate, scan: frameMbsOnly === 1 ? "progressive" : "interlaced" }
}

const profileTierLevelSkipped = (bits: BitReader, subLayers: number) => {
  bits.skip(96)
  const present: Array<readonly [number, number]> = []
  for (let layer = 0; layer < subLayers; layer++) present.push([bits.bit(), bits.bit()])
  if (subLayers > 0) bits.skip(2 * (8 - subLayers))
  for (const [profile, level] of present) bits.skip(profile * 88 + level * 8)
}

const hevcScalingSkipped = (bits: BitReader) => {
  for (let size = 0; size < 4; size++) {
    for (let matrix = 0; matrix < 6; matrix += size === 3 ? 3 : 1) {
      if (bits.bit() === 0) bits.ue()
      else {
        if (size > 1) bits.se()
        for (let n = Math.min(64, 1 << (4 + (size << 1))); n > 0; n--) bits.se()
      }
    }
  }
}

/** H.265 7.3.7: each set's count of delta pictures, read as later sets predict from earlier ones. */
const shortTermSetsSkipped = (bits: BitReader, count: number) => {
  const deltas: Array<number> = []
  for (let set = 0; set < count && !bits.exhausted; set++) {
    if (set > 0 && bits.bit() === 1) {
      bits.skip(1)
      bits.ue()
      let used = 0
      for (let n = 0; n <= deltas[set - 1]!; n++) {
        const usedByCurrent = bits.bit()
        const useDelta = usedByCurrent === 1 ? 1 : bits.bit()
        if (useDelta === 1) used++
      }
      deltas.push(used)
    } else {
      const negative = bits.ue()
      const positive = bits.ue()
      for (let n = 0; n < negative + positive && !bits.exhausted; n++) {
        bits.ue()
        bits.skip(1)
      }
      deltas.push(negative + positive)
    }
  }
}

/** ITU-T H.265 7.3.2.2.1 and E.2.1, `sps` past its two-byte NAL header. */
const hevcFactsOf = (sps: Uint8Array): VideoFacts | undefined => {
  const bits = bitReaderOf(sps, 0)
  bits.skip(4)
  const subLayers = bits.bits(3)
  bits.skip(1)
  profileTierLevelSkipped(bits, subLayers)
  bits.ue()
  const chroma = bits.ue()
  if (chroma === 3) bits.skip(1)
  let width = bits.ue()
  let height = bits.ue()
  if (bits.bit() === 1) {
    const [x, y] = CHROMA_SUBSAMPLING[chroma] ?? [1, 1]
    width -= x * (bits.ue() + bits.ue())
    height -= y * (bits.ue() + bits.ue())
  }
  if (bits.exhausted) return undefined
  const timing = hevcTimingOf(bits, subLayers)
  const { fields, frameRate } = bits.exhausted ? { frameRate: undefined, fields: false } : timing
  return { kind: "video", width, height, frameRate, scan: fields ? "interlaced" : "progressive" }
}

/** ITU-T H.265 7.3.2.2.1 and E.2.1: the SPS past its picture size to its VUI's field and timing flags. */
const hevcTimingOf = (bits: BitReader, subLayers: number) => {
  bits.ue()
  bits.ue()
  const pocBits = bits.ue() + 4
  const ordering = bits.bit()
  for (let layer = ordering === 1 ? 0 : subLayers; layer <= subLayers; layer++) {
    bits.ue()
    bits.ue()
    bits.ue()
  }
  for (let n = 0; n < 6; n++) bits.ue()
  if (bits.bit() === 1 && bits.bit() === 1) hevcScalingSkipped(bits)
  bits.skip(2)
  if (bits.bit() === 1) {
    bits.skip(8)
    bits.ue()
    bits.ue()
    bits.skip(1)
  }
  shortTermSetsSkipped(bits, bits.ue())
  if (bits.bit() === 1) {
    for (let n = bits.ue(); n > 0; n--) bits.skip(pocBits + 1)
  }
  bits.skip(2)
  if (bits.bit() === 0) return { frameRate: undefined, fields: false }
  aspectAndSignalSkipped(bits)
  bits.skip(1)
  const fields = bits.bit() === 1
  bits.skip(1)
  if (bits.bit() === 1) for (let n = 0; n < 4; n++) bits.ue()
  if (bits.bit() === 0) return { frameRate: undefined, fields }
  const tick = bits.bits(32)
  const scale = bits.bits(32)
  return { frameRate: tick > 0 ? scale / tick : undefined, fields }
}

const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]
const ADTS_CHANNELS = [0, 1, 2, 3, 4, 5, 6, 8]

/** ISO/IEC 13818-7 6.2: the first ADTS header in `data`. */
const adtsFactsOf = (data: Uint8Array): AudioFacts | undefined => {
  for (let at = 0; at + 7 <= data.length; at++) {
    if (data[at] !== 0xff || (data[at + 1]! & 0xf6) !== 0xf0) continue
    const sampleRate = ADTS_RATES[(data[at + 2]! >> 2) & 0xf]
    const channels = ADTS_CHANNELS[((data[at + 2]! & 1) << 2) | (data[at + 3]! >> 6)]
    if (sampleRate !== undefined && channels !== undefined && channels > 0) return { kind: "audio", channels, sampleRate }
  }
  return undefined
}

const AC3_RATES = [48000, 44100, 32000]
const AC3_CHANNELS = [2, 1, 2, 3, 3, 4, 4, 5]

/** ATSC A/52 5.3 and E.1.2: the first AC-3 or E-AC-3 syncframe header in `data`. */
const ac3FactsOf = (data: Uint8Array): AudioFacts | undefined => {
  for (let at = 0; at + 8 <= data.length; at++) {
    if (data[at] !== 0x0b || data[at + 1] !== 0x77) continue
    const bsid = data[at + 5]! >> 3
    if (bsid > 10) {
      const fscod = data[at + 4]! >> 6
      const sampleRate = fscod === 3 ? AC3_RATES[(data[at + 4]! >> 4) & 3]! / 2 : AC3_RATES[fscod]
      const acmod = (data[at + 4]! >> 1) & 7
      if (sampleRate === undefined) continue
      return { kind: "audio", channels: AC3_CHANNELS[acmod]! + (data[at + 4]! & 1), sampleRate }
    }
    const sampleRate = AC3_RATES[data[at + 4]! >> 6]
    if (sampleRate === undefined) continue
    const bits = bitReaderOf(data, at + 6)
    const acmod = bits.bits(3)
    if ((acmod & 1) === 1 && acmod !== 1) bits.skip(2)
    if ((acmod & 4) !== 0) bits.skip(2)
    if (acmod === 2) bits.skip(2)
    return { kind: "audio", channels: AC3_CHANNELS[acmod]! + bits.bit(), sampleRate }
  }
  return undefined
}

const SPS = {
  avc: { header: 1, type: 7, typeOf: (nal: Uint8Array) => nal[0]! & 0x1f, factsOf: avcFactsOf },
  hevc: { header: 2, type: 33, typeOf: (nal: Uint8Array) => (nal[0]! >> 1) & 0x3f, factsOf: hevcFactsOf }
} as const

type VideoCodec = keyof typeof SPS

const isSps = (codec: VideoCodec, nal: Uint8Array) => SPS[codec].typeOf(nal) === SPS[codec].type

const spsFactsOf = (codec: VideoCodec, nal: Uint8Array) => SPS[codec].factsOf(rbspOf(nal.subarray(SPS[codec].header)))

const videoFactsOf = (codec: VideoCodec) => (data: Uint8Array) => {
  const sps = nalsOf(data).find((nal) => isSps(codec, nal))
  return sps === undefined ? undefined : spsFactsOf(codec, sps)
}

const READERS = new Map<string, (data: Uint8Array) => StreamFacts | undefined>([
  ["avc", videoFactsOf("avc")],
  ["hevc", videoFactsOf("hevc")],
  ["aac", adtsFactsOf],
  ["ac3", ac3FactsOf],
  ["eac3", ac3FactsOf]
])

/** The codecs `streamFactsOf` reads. */
export const FACT_CODECS: ReadonlySet<string> = new Set(READERS.keys())

/**
 * What a PES payload states of its stream, for a codec `FACT_CODECS` names: an AVC or HEVC picture's size, frame rate
 * and scan from the SPS it carries, an AAC, AC-3 or E-AC-3 stream's channels and sample rate from its frame header;
 * `undefined` for a payload that carries none.
 */
export const streamFactsOf = (codec: string, data: Uint8Array): StreamFacts | undefined => READERS.get(codec)?.(data)

const u16 = (bytes: Uint8Array, at: number) => (bytes[at]! << 8) | bytes[at + 1]!

const HEVC_VPS = 32

/** The first NAL unit of `type` in an `hvcC` (ISO/IEC 14496-15 8.3.3.1), its NAL header kept. */
const hvccNalOf = (record: Uint8Array, type: number) => {
  let at = 23
  for (let arrays = record[22]!; arrays > 0; arrays--) {
    const arrayType = record[at]! & 0x3f
    let count = u16(record, at + 1)
    at += 3
    for (; count > 0; count--) {
      const size = u16(record, at)
      if (arrayType === type) return record.subarray(at + 2, at + 2 + size)
      at += 2 + size
    }
  }
  return undefined
}

/** The first SPS NAL unit of an `avcC` (ISO/IEC 14496-15 5.3.3.1) or an `hvcC` (8.3.3.1), its NAL header kept. */
const recordSpsOf = (codec: VideoCodec, record: Uint8Array) => {
  if (codec === "hevc") return hvccNalOf(record, SPS.hevc.type)
  return (record[5]! & 0x1f) === 0 ? undefined : record.subarray(8, 8 + u16(record, 6))
}

/** The first VPS NAL unit of an `hvcC`, its NAL header kept, which a layered stream's VPS extension is read from. */
export const recordVpsOf = (record: Uint8Array): Uint8Array | undefined => hvccNalOf(record, HEVC_VPS)

/** What the first SPS of an AVC or HEVC decoder configuration record states, as `streamFactsOf` reads one from a PES payload. */
export const recordFactsOf = (codec: VideoCodec, record: Uint8Array): VideoFacts | undefined => {
  const sps = recordSpsOf(codec, record)
  return sps === undefined ? undefined : spsFactsOf(codec, sps)
}

/** Whether a track's decoder configuration `description` is an AVC or HEVC record whose first SPS states an interlaced picture. */
export const isInterlacedRecord = (codec: string | null, description: ArrayBufferLike | ArrayBufferView | undefined): boolean =>
  (codec === "avc" || codec === "hevc") && description instanceof Uint8Array && recordFactsOf(codec, description)?.scan === "interlaced"
