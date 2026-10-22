import { packPgroups, PGROUPS, rtpTimestampAt, samplesInPgroups, type St2110Depth, St2110Packetizer, type St2110Sampling, St2110Source, type St2110VideoFormat, unpackPgroups } from "@mediabunny/server"
import { VideoSample, type VideoSamplePixelFormat } from "mediabunny"
import { FilterAPI, type Frame } from "node-av"
import { type Clock, slept } from "beeframe/gen/Gen"
import { avFrameOf } from "./Conversions.ts"

/** RFC 4175's RTP clock: every packet of a frame carries its sampling instant at 90 kHz. */
export const ST2110_CLOCK_HZ = 90_000

/** The dynamic payload type ST 2110-20 senders bind by convention. */
export const ST2110_PAYLOAD_TYPE = 96

/** An Ethernet path's MTU, which each RTP datagram fills with whole pixel groups. */
export const ST2110_MTU = 1500

/**
 * MediaLive's SMPTE 2110 output: the picture on air, uncompressed, scaled to `format` and packed as ST 2110-20 (RFC
 * 4175 RTP, `ST2110_CLOCK_HZ` timestamps) by the fork's `packPgroups`, each frame's packets spread across its frame
 * interval on the channel's `clock`, so as `2110TPW` wide senders. The SDP a receiver needs is the fork's `buildSdp({
 * format, address, port, payloadType, ptpGrandmaster, localMac })`, since the packets state neither the picture's shape
 * nor the reference clock (`ts-refclk`) their timestamps count on.
 */
export interface St2110Output {
  /** What `onOutputError` reports it by. */
  readonly name: string
  readonly container: "st2110"
  /** Progressive `YCbCr-4:2:2` or `YCbCr-4:4:4` (BT.709 limited range) or `RGB` (full range), at any depth `PGROUPS` packs, whole pixel groups wide. */
  readonly format: St2110VideoFormat
  /** `ST2110_PAYLOAD_TYPE`. */
  readonly payloadType: number
  /** `ST2110_MTU`. */
  readonly mtu: number
  /** RTP datagrams, each chunk one UDP datagram: the host's socket. */
  readonly media: WritableStream<Uint8Array>
  /** What its RTP timestamps count on: `LOCAL_CLOCK`, or a `PtpLock` when the host's clock is disciplined to a grandmaster. */
  readonly referenceClock: typeof LOCAL_CLOCK | PtpLock
}

/**
 * A host clock locked to PTP (SMPTE ST 2059-1): each frame's RTP timestamp is the media clock at the UTC instant
 * `utc` stated when the first frame aired plus the frame's own media time, counted from the PTP epoch in TAI, so two
 * senders locked to one grandmaster agree on when a frame was sampled. The SDP's `ptpGrandmaster` names it.
 */
export interface PtpLock {
  readonly utc: Clock
  /** TAI − UTC, the fork's `DEFAULT_TAI_OFFSET_SECONDS` while it stands. */
  readonly taiOffsetSeconds: number
}

/** RTP timestamps counted from a random start, as a stream that lines up with nothing else does; the SDP's `localMac`. */
export const LOCAL_CLOCK = "local"

/**
 * MediaLive's SMPTE 2110 input, what a `LiveInput`'s `open` gives for one: ST 2110-20 video read by the fork's
 * `St2110Source` from `datagrams` (the host's socket, one datagram per chunk) as `sdp`, the sender's, describes it. Each
 * frame is a picture at its RTP timestamp, one that lost packets with their octets zero. It carries no sound.
 * Progressive `YCbCr-4:2:2` or `YCbCr-4:4:4` at 8, 10 or 12 bits (BT.709 limited range), or `RGB` at 8 (full range).
 */
export interface St2110Input {
  readonly datagrams: ReadableStream<Uint8Array>
  readonly sdp: string
}

type Wired = Exclude<St2110Sampling, "YCbCr-4:2:0">

/**
 * Per sampling, the pixels one unit spans, each plane's columns in it (Y, Cb, Cr, or G, B, R as FFmpeg's planar
 * formats order them) and its samples in RFC 4175 4.3's order on the wire, each `[plane, column]`.
 */
const WIRE = {
  "YCbCr-4:2:2": { pixels: 2, columns: [2, 1, 1], order: [[1, 0], [0, 0], [2, 0], [0, 1]] },
  "YCbCr-4:4:4": { pixels: 1, columns: [1, 1, 1], order: [[1, 0], [0, 0], [2, 0]] },
  RGB: { pixels: 1, columns: [1, 1, 1], order: [[2, 0], [0, 0], [1, 0]] }
} as const satisfies Record<Wired, { readonly pixels: number; readonly columns: readonly [number, number, number]; readonly order: ReadonlyArray<readonly [number, number]> }>

const PLANAR = { "YCbCr-4:2:2": "yuv422p", "YCbCr-4:4:4": "yuv444p", RGB: "gbrp" } as const satisfies Record<Wired, string>

/** The `VideoSample` format each sampling and depth unpacks into. */
const PICTURES = new Map<`${Wired}/${St2110Depth}`, VideoSamplePixelFormat>([
  ["YCbCr-4:2:2/8", "I422"],
  ["YCbCr-4:2:2/10", "I422P10"],
  ["YCbCr-4:2:2/12", "I422P12"],
  ["YCbCr-4:4:4/8", "I444"],
  ["YCbCr-4:4:4/10", "I444P10"],
  ["YCbCr-4:4:4/12", "I444P12"],
  ["RGB/8", "RGBX"]
])

/** Where G, B and R land in an RGBX pixel. */
const RGBX_SLOTS = [1, 2, 0] as const

const random32 = () => crypto.getRandomValues(new Uint32Array(1))[0]!

/** @throws when `format` is interlaced, `YCbCr-4:2:0` (whose pixel groups span two lines) or not whole pixel groups wide. */
const wiredOf = (what: string, { depth, interlaced, sampling, width }: St2110VideoFormat): Wired => {
  if (sampling === "YCbCr-4:2:0") throw new Error(`${what} carries YCbCr-4:2:2, YCbCr-4:4:4 or RGB, not ${sampling}`)
  if (interlaced === true) throw new Error(`${what} is progressive`)
  if (width % PGROUPS[sampling][depth].pixels !== 0) throw new Error(`${what} is ${width} wide, not whole pixel groups`)
  return sampling
}

const sampleOf = (plane: Uint8Array, at: number, wide: boolean) => (wide ? plane[at]! | (plane[at + 1]! << 8) : plane[at]!)

/** The graph scaling every picture to `format`, built again only when a picture of another size or pixel format arrives. */
const scalerOf = ({ depth, height, width }: St2110VideoFormat, sampling: Wired) => {
  const graph = `scale=${width}:${height}:out_color_matrix=bt709:out_range=${sampling === "RGB" ? "pc" : "tv"},format=${PLANAR[sampling]}${depth === 8 ? "" : `${depth}le`}`
  let built: { readonly key: string; readonly filter: FilterAPI } | undefined
  return {
    scaled: async (frame: Frame) => {
      const key = `${frame.width}x${frame.height}:${frame.format}`
      if (built?.key !== key) {
        built?.filter.close()
        built = { key, filter: FilterAPI.create(graph, {}) }
      }
      const [scaled] = await built.filter.processAll(frame)
      if (scaled === undefined) throw new Error("the ST 2110 scaler gave no picture for a frame")
      return scaled
    },
    close: () => {
      built?.filter.close()
      built = undefined
    }
  }
}

/** `picture` scaled by `scaler`, its samples in wire order packed into `format`'s pixel groups by the fork's `packPgroups`. */
const packedOf = async (picture: VideoSample, format: St2110VideoFormat, sampling: Wired, scaler: ReturnType<typeof scalerOf>) => {
  const { depth, height, width } = format
  const { columns, order, pixels } = WIRE[sampling]
  using frame = await avFrameOf(picture)
  using planar = await scaler.scaled(frame)
  const planes = planar.data!
  const wide = depth > 8
  const samples = new Uint16Array(samplesInPgroups(sampling, depth, (width / PGROUPS[sampling][depth].pixels) * height))
  let at = 0
  for (let row = 0; row < height; row++) {
    for (let unit = 0; unit < width / pixels; unit++) {
      for (const [plane, column] of order) samples[at++] = sampleOf(planes[plane]!, row * planar.linesize[plane]! + (unit * columns[plane]! + column) * (wide ? 2 : 1), wide)
    }
  }
  return packPgroups(samples, sampling, depth)
}

/**
 * `output`'s sender: each picture packed, packetized and written spread across one frame interval of `clock` after the
 * last; `signal` ends the spreading. `close` closes the host's stream and `abort` aborts it, each releasing its writer.
 * @throws when `output.format` is not one it packs.
 * @internal
 */
export const st2110SenderOf = (output: St2110Output, clock: Clock, signal: AbortSignal) => {
  const { format, mtu, payloadType } = output
  const sampling = wiredOf(`the ST 2110 output ${output.name}`, format)
  const packetizer = new St2110Packetizer({ format, ssrc: random32(), payloadType, mtu, initialSequenceNumber: random32() })
  const scaler = scalerOf(format, sampling)
  const writer = output.media.getWriter()
  const start = random32()
  const { referenceClock } = output
  let anchor: number | undefined
  const timestampOf = (picture: VideoSample) => {
    if (referenceClock === LOCAL_CLOCK) return (start + Math.round(picture.timestamp * ST2110_CLOCK_HZ)) >>> 0
    anchor ??= referenceClock.utc.now() / 1000 - picture.timestamp
    return rtpTimestampAt(anchor + picture.timestamp, ST2110_CLOCK_HZ, referenceClock.taiOffsetSeconds)
  }
  const intervalMs = (1000 * format.exactFrameRate.denominator) / format.exactFrameRate.numerator
  let due = -Infinity
  return {
    send: async (picture: VideoSample) => {
      const packets = packetizer.packetize(await packedOf(picture, format, sampling, scaler), timestampOf(picture))
      due = Math.max(due, clock.now())
      for (const [at, packet] of packets.entries()) {
        const ahead = due + (at * intervalMs) / packets.length - clock.now()
        if (ahead >= 1) await slept(clock, ahead, signal)
        await writer.write(packet)
      }
      due += intervalMs
    },
    close: async () => {
      scaler.close()
      try {
        await writer.close()
      } finally {
        writer.releaseLock()
      }
    },
    abort: (reason: Error) => {
      scaler.close()
      writer.abort(reason).catch(() => undefined)
      writer.releaseLock()
    }
  }
}

/** @internal */
export type St2110Sender = ReturnType<typeof st2110SenderOf>

/**
 * `input`'s pictures: each frame `St2110Source` reassembles unpacked by the fork's `unpackPgroups` into a `VideoSample`
 * timed from the first frame's RTP timestamp. `dispose` cancels the host's stream and ends `samples`.
 * @throws when the SDP is not one `parseSt2110Sdp` reads, or states a format it does not unpack.
 * @internal
 */
export const st2110PicturesOf = ({ datagrams, sdp }: St2110Input) => {
  const ended = new AbortController()
  const source = new St2110Source({ datagrams: datagrams.pipeThrough(new TransformStream(), { signal: ended.signal }), sdp })
  const { depth, exactFrameRate, height, width } = source.format
  const sampling = wiredOf("the ST 2110 input", source.format)
  const format = PICTURES.get(`${sampling}/${depth}`)
  if (format === undefined) throw new Error(`the ST 2110 input carries ${[...PICTURES.keys()].join(", ")}, not ${sampling}/${depth}`)
  const { columns, order, pixels } = WIRE[sampling]
  const rgb = sampling === "RGB"
  const rows = columns.map((perUnit) => (width / pixels) * perUnit)
  const offsets = [0, rows[0]! * height, (rows[0]! + rows[1]!) * height]
  const placed = (plane: number, row: number, column: number) => (rgb ? (row * width + column) * 4 + RGBX_SLOTS[plane]! : offsets[plane]! + row * rows[plane]! + column)
  const size = rgb ? width * height * 4 : offsets[2]! + rows[2]! * height
  const pictureOf = (data: Uint8Array, timestamp: number) => {
    const samples = unpackPgroups(data, sampling, depth)
    const picture = depth === 8 ? new Uint8Array(size).fill(255) : new Uint16Array(size)
    let at = 0
    for (let row = 0; row < height; row++) {
      for (let unit = 0; unit < width / pixels; unit++) {
        for (const [plane, column] of order) picture[placed(plane, row, unit * columns[plane]! + column)] = samples[at++]!
      }
    }
    return new VideoSample(picture, {
      format,
      codedWidth: width,
      codedHeight: height,
      timestamp,
      duration: exactFrameRate.denominator / exactFrameRate.numerator,
      colorSpace: rgb ? { primaries: "bt709", transfer: "iec61966-2-1", matrix: "rgb", fullRange: true } : { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false }
    })
  }
  return { dispose: () => ended.abort(), samples: () => picturesOf(source, ended.signal, pictureOf) }
}

/** Each of `source`'s frames as `pictureOf` makes it, read as they are asked for and timed from the first frame's RTP timestamp; ended without failing once `ended` aborts. */
const picturesOf = (source: St2110Source, ended: AbortSignal, pictureOf: (data: Uint8Array, timestamp: number) => VideoSample) => {
  const frames = source.frames()
  let elapsed = 0
  let last: number | undefined
  return new ReadableStream<VideoSample>({
    pull: async (controller) => {
      const next = await frames.next().catch((error: Error) => {
        if (ended.aborted) return { done: true, value: undefined } as const
        throw error
      })
      if (next.done === true) return controller.close()
      elapsed += last === undefined ? 0 : (next.value.timestamp - last) >>> 0
      last = next.value.timestamp
      controller.enqueue(pictureOf(next.value.data, elapsed / ST2110_CLOCK_HZ))
    }
  }, { highWaterMark: 0 })
}

/** @internal */
export type St2110Pictures = ReturnType<typeof st2110PicturesOf>
