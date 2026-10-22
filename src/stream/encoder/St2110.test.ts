import { buildSdp, DEFAULT_TAI_OFFSET_SECONDS, parseSt2110Packet, rtpTimestampAt, type St2110VideoFormat, unpackPgroups } from "@mediabunny/server"
import { VideoSample } from "mediabunny"
import { assert, describe, it } from "vitest"
import { NEVER, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { testClock } from "beeframe/gen/Testing"
import { LOCAL_CLOCK, ST2110_CLOCK_HZ, ST2110_MTU, ST2110_PAYLOAD_TYPE, st2110PicturesOf, st2110SenderOf } from "./St2110.ts"

const BT709 = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false } as const

/** A 64x36 I420 picture of one BT.709 limited-range colour. */
const pictureOf = ([y, cb, cr]: readonly [number, number, number], timestamp: number) => {
  const [width, height] = [64, 36]
  const planes = new Uint8Array((width * height * 3) / 2)
  planes.fill(y, 0, width * height)
  planes.fill(cb, width * height, (width * height * 5) / 4)
  planes.fill(cr, (width * height * 5) / 4)
  return new VideoSample(planes, { format: "I420", codedWidth: width, codedHeight: height, timestamp, duration: 0.04, colorSpace: BT709 })
}

/** What the centre pixel of each plane of `sample` holds: each component of an RGBX one. */
const centreOf = async (sample: VideoSample) => {
  const bytes = new Uint8Array(sample.allocationSize())
  const layout = await sample.copyTo(bytes)
  const { codedHeight: height, codedWidth: width, format } = sample
  if (format === "RGBX") {
    const at = layout[0]!.offset + (height >> 1) * layout[0]!.stride + (width >> 1) * 4
    return [bytes[at]!, bytes[at + 1]!, bytes[at + 2]!]
  }
  const wide = format!.includes("P1")
  return layout.slice(0, 3).map(({ offset, stride }, plane) => {
    const at = offset + (height >> 1) * stride + ((plane === 0 || format!.startsWith("I444") ? width >> 1 : width >> 2) * (wide ? 2 : 1))
    return wide ? bytes[at]! | (bytes[at + 1]! << 8) : bytes[at]!
  })
}

describe("St2110", () => {
  const formats: ReadonlyArray<readonly [St2110VideoFormat, ReadonlyArray<number>, ReadonlyArray<number>]> = [
    [{ width: 256, height: 144, sampling: "YCbCr-4:2:2", depth: 8, exactFrameRate: { numerator: 25, denominator: 1 } }, [60, 90, 170], [1, 0, 2, 0]],
    [{ width: 256, height: 144, sampling: "YCbCr-4:2:2", depth: 10, exactFrameRate: { numerator: 25, denominator: 1 } }, [240, 360, 680], [1, 0, 2, 0]],
    [{ width: 256, height: 144, sampling: "YCbCr-4:4:4", depth: 12, exactFrameRate: { numerator: 25, denominator: 1 } }, [960, 1440, 2720], [1, 0, 2]],
    [{ width: 256, height: 144, sampling: "RGB", depth: 8, exactFrameRate: { numerator: 25, denominator: 1 } }, [127, 37, 0], [0, 1, 2]]
  ]
  for (const [format, expected, wire] of formats) {
    it(`carries a picture through its sender and back through an input as ${format.sampling} at ${format.depth} bits, each component in its place`, async () => {
      const pipe = new TransformStream<Uint8Array, Uint8Array>()
      const [heard, read] = pipe.readable.tee()
      const pictures = st2110PicturesOf({ datagrams: read, sdp: buildSdp({ format, address: "239.0.0.1", port: 5004, payloadType: ST2110_PAYLOAD_TYPE, localMac: "00-11-22-33-44-55" }) })
      const received = (async () => {
        const samples: Array<VideoSample> = []
        for await (const sample of pictures.samples()) samples.push(sample)
        return samples
      })()
      const sender = st2110SenderOf({ name: "2110", container: "st2110", format, payloadType: ST2110_PAYLOAD_TYPE, mtu: ST2110_MTU, media: pipe.writable, referenceClock: LOCAL_CLOCK }, SYSTEM_CLOCK, NEVER)
      for (const timestamp of [0, 0.04]) {
        using picture = pictureOf([60, 90, 170], timestamp)
        await sender.send(picture)
      }
      await sender.close()
      const samples = await received
      const first = parseSt2110Packet((await heard.getReader().read()).value!)!.runs[0]!.data
      const tolerance = 2 ** (format.depth - 8) * 3
      const group = [...unpackPgroups(first, format.sampling, format.depth)].slice(0, wire.length)
      assert.isTrue(group.every((value, at) => Math.abs(value - expected[wire[at]!]!) <= tolerance), `the first pixel group on the wire, in RFC 4175's order: ${group.join(", ")}`)
      assert.deepStrictEqual(samples.map(({ codedHeight, codedWidth, timestamp }) => [codedWidth, codedHeight, timestamp]), [[256, 144, 0], [256, 144, 0.04]])
      const centre = await centreOf(samples[0]!)
      assert.isTrue(centre.every((value, at) => Math.abs(value - expected[at]!) <= tolerance), `${centre.join(", ")} for ${expected.join(", ")}`)
      for (const sample of samples) sample.close()
    })
  }

  it("times each frame on the PTP media clock at the UTC instant it aired under a PtpLock, so senders locked to one grandmaster agree", async () => {
    const format: St2110VideoFormat = { width: 64, height: 36, sampling: "YCbCr-4:2:2", depth: 8, exactFrameRate: { numerator: 25, denominator: 1 } }
    const aired = 1_800_000_000
    const pipe = new TransformStream<Uint8Array, Uint8Array>()
    const timestamps = (async () => {
      const seen = new Set<number>()
      for await (const datagram of pipe.readable) seen.add(new DataView(datagram.buffer, datagram.byteOffset).getUint32(4))
      return [...seen]
    })()
    const referenceClock = { utc: testClock(aired * 1000), taiOffsetSeconds: DEFAULT_TAI_OFFSET_SECONDS }
    const sender = st2110SenderOf({ name: "2110", container: "st2110", format, payloadType: ST2110_PAYLOAD_TYPE, mtu: ST2110_MTU, media: pipe.writable, referenceClock }, SYSTEM_CLOCK, NEVER)
    for (const timestamp of [5, 5.04]) {
      using picture = pictureOf([60, 90, 170], timestamp)
      await sender.send(picture)
    }
    await sender.close()
    assert.deepStrictEqual(await timestamps, [rtpTimestampAt(aired, ST2110_CLOCK_HZ, DEFAULT_TAI_OFFSET_SECONDS), rtpTimestampAt(aired + 0.04, ST2110_CLOCK_HZ, DEFAULT_TAI_OFFSET_SECONDS)])
  })

  it("refuses an input whose SDP states 4:2:0, whose pixel groups span two lines", () => {
    const format: St2110VideoFormat = { width: 256, height: 144, sampling: "YCbCr-4:2:0", depth: 8, exactFrameRate: { numerator: 25, denominator: 1 } }
    assert.throws(() => st2110PicturesOf({ datagrams: new ReadableStream(), sdp: buildSdp({ format, address: "239.0.0.1", port: 5004 }) }), /not YCbCr-4:2:0/)
  })
})
