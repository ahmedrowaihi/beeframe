import { ALL_FORMATS, EncodedPacketSink, FilePathSource, Input } from "mediabunny"

const RPU = 62

/** A video file's Dolby Vision record and each frame's RPU NAL units, hex, in display order; lengths are 4 bytes. */
export const rpusOf = async (file: string) => {
  using input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  const track = (await input.getPrimaryVideoTrack())!
  const frames: Array<{ readonly at: number; readonly rpus: ReadonlyArray<string> }> = []
  for await (const packet of new EncodedPacketSink(track).packets()) {
    const rpus: Array<string> = []
    for (let at = 0; at + 4 < packet.data.length; at += 4 + new DataView(packet.data.buffer, packet.data.byteOffset + at).getUint32(0)) {
      const size = new DataView(packet.data.buffer, packet.data.byteOffset + at).getUint32(0)
      if (((packet.data[at + 4]! >> 1) & 0x3f) === RPU) rpus.push(Buffer.from(packet.data.subarray(at + 4, at + 4 + size)).toString("hex"))
    }
    frames.push({ at: packet.timestamp, rpus })
  }
  return { dolbyVision: (await track.getDecoderConfig())!.dolbyVision, rpus: frames.sort((a, b) => a.at - b.at).map(({ rpus }) => rpus) }
}
