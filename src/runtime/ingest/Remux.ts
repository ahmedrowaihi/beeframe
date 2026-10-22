import { concat } from "beeframe/base/Bytes"
import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  buildLhvcConfigRecord,
  buildVexuBox,
  CmafOutputFormat,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  HlsOutputFormat,
  Input,
  type InputAudioTrack,
  type InputVideoTrack,
  lhvcConfigFromBitstream,
  Output,
  parseHevcVpsExtension,
  parseHvccConfigRecord,
  PathedTarget,
  type Target,
  vexuInfoFromVpsExtension,
  type VideoDecoderConfigWithHdr
} from "mediabunny"

/** One elementary stream of a pushed HLS segment, written as a CMAF track of its own: its init and the one segment. */
export interface RemuxedTrack {
  readonly kind: "video" | "audio"
  readonly init: Uint8Array
  readonly segment: Uint8Array
}

const packetsOf = async (track: InputVideoTrack | InputAudioTrack) => {
  const packets: Array<EncodedPacket> = []
  for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet)
  return packets
}

const codecOf = async <C>(track: { readonly id: number; getCodec(): Promise<C | null> }): Promise<C> => {
  const codec = await track.getCodec()
  if (codec === null) throw new Error(`track ${track.id} has no identifiable codec`)
  return codec
}

const startCodeAt = (unit: Uint8Array, from: number) => {
  for (let at = from; at + 2 < unit.length; at++) if (unit[at] === 0 && unit[at + 1] === 0 && unit[at + 2] === 1) return at
  return -1
}

/** The base layer's VPS (NAL unit type 32, `nuh_layer_id` 0) an Annex B access unit carries in band, without its start code. */
const inBandVpsOf = (unit: Uint8Array) => {
  for (let at = startCodeAt(unit, 0); at !== -1; at = startCodeAt(unit, at + 3)) {
    const [first, second] = [unit[at + 3] ?? 0, unit[at + 4] ?? 0]
    if (((first >> 1) & 0x3f) !== 32 || (first & 1) !== 0 || second >> 3 !== 0) continue
    const next = startCodeAt(unit, at + 3)
    let end = next === -1 ? unit.length : next
    while (end > at + 3 && unit[end - 1] === 0) end--
    return unit.subarray(at + 3, end)
  }
  return undefined
}

const vpsOf = (decoderConfig: VideoDecoderConfigWithHdr, packets: ReadonlyArray<EncodedPacket>) => {
  const described = decoderConfig.description instanceof Uint8Array
    ? parseHvccConfigRecord(decoderConfig.description)?.find(({ nalUnitType }) => nalUnitType === 32)?.nalUnits[0]
    : undefined
  return described ?? packets.map(({ data }) => inBandVpsOf(data)).find((vps) => vps !== undefined)
}

/**
 * A layered HEVC stream that arrived with no `lhvC` (MPEG-TS carries none) is given one from its own layer-1+
 * parameter sets, and a `vexu` stating both eyes where its VPS declares two views; nothing the camera states is guessed.
 */
const withMultiview = (decoderConfig: VideoDecoderConfigWithHdr, packets: ReadonlyArray<EncodedPacket>): VideoDecoderConfigWithHdr => {
  if (decoderConfig.multiview !== undefined) return decoderConfig
  const layered = lhvcConfigFromBitstream({ packets: packets.map(({ data }) => data), decoderConfig })
  if (layered === null) return decoderConfig
  const vps = vpsOf(decoderConfig, packets)
  const layers = vps === undefined ? null : parseHevcVpsExtension(vps)
  const info = layers === null ? null : vexuInfoFromVpsExtension(layers)
  const viewExtension = info === null ? null : buildVexuBox(info)
  const layerConfiguration = buildLhvcConfigRecord(layered)
  return { ...decoderConfig, multiview: viewExtension === null ? { layerConfiguration } : { layerConfiguration, viewExtension } }
}

/** Annex B from MPEG-TS has its parameter sets and AUDs moved into the sample entry, so H.264 and HEVC are copied as `avc1`/`hvc1`. */
const videoSourceOf = async (output: Output, track: InputVideoTrack, packets: ReadonlyArray<EncodedPacket>) => {
  const codec = await codecOf(track)
  const source = new EncodedVideoPacketSource(codec)
  output.addVideoTrack(source, { parameterSets: "outOfBand" })
  const read = await track.getDecoderConfig()
  const decoderConfig = read !== null && codec === "hevc" ? withMultiview(read, packets) : read
  return (packet: EncodedPacket, first: boolean) => source.add(packet, first && decoderConfig !== null ? { decoderConfig } : undefined)
}

const audioSourceOf = async (output: Output, track: InputAudioTrack) => {
  const source = new EncodedAudioPacketSource(await codecOf(track))
  output.addAudioTrack(source)
  const decoderConfig = await track.getDecoderConfig()
  return (packet: EncodedPacket, first: boolean) => source.add(packet, first && decoderConfig !== null ? { decoderConfig } : undefined)
}

const bytesOf = (target: Target) => {
  if (!(target instanceof BufferTarget) || target.buffer === null) throw new Error("the writer wrote to no buffer")
  return new Uint8Array(target.buffer)
}

/**
 * One track's packets through the fork's segmented CMAF writer, as one segment. `mediaTimestampBase` is the first
 * packet's own time, so the `tfdt` is the decode time the push stated and consecutive segments continue one timeline;
 * `creationTime` is the epoch, so every segment of a track writes the same init.
 */
const writtenOf = async <T extends InputVideoTrack | InputAudioTrack>(
  track: T,
  sourceOf: (output: Output, track: T, packets: ReadonlyArray<EncodedPacket>) => Promise<(packet: EncodedPacket, first: boolean) => Promise<void>>
): Promise<RemuxedTrack | undefined> => {
  const packets = await packetsOf(track)
  const [first] = packets
  if (first === undefined) return undefined
  const span = packets.at(-1)!.timestamp - first.timestamp + 1
  const written: Array<Uint8Array> = []
  let init: Uint8Array | undefined
  const output = new Output({
    format: new HlsOutputFormat({
      segmentFormat: new CmafOutputFormat(),
      targetDuration: 2 * span,
      mediaTimestampBase: first.timestamp,
      onInit: (target) => {
        init = bytesOf(target)
      },
      onSegment: (target) => {
        written.push(bytesOf(target))
      }
    }),
    target: new PathedTarget("index.m3u8", () => new BufferTarget())
  })
  output.setMetadataTags({ creationTime: new Date(0) })
  try {
    const add = await sourceOf(output, track, packets)
    await output.start()
    for (const [at, packet] of packets.entries()) await add(packet, at === 0)
    await output.finalize()
  } catch (error) {
    await output.cancel().catch(() => undefined)
    throw error
  }
  if (init === undefined || written.length !== 1) throw new Error(`track ${track.id} was written as ${written.length} segments`)
  return { kind: track.isVideoTrack() ? "video" : "audio", init, segment: written[0]! }
}

/**
 * A pushed HLS segment — MPEG-TS, or fragmented MP4 after the init its `EXT-X-MAP` names — as one CMAF track per
 * elementary stream: its primary video and primary audio, each on the timeline the push states.
 */
export const remuxed = (init: Uint8Array | undefined, segment: Uint8Array): Promise<ReadonlyArray<RemuxedTrack>> =>
  readInput(init === undefined ? segment : concat(init, segment), async (input) => {
    const video = await input.getPrimaryVideoTrack()
    const audio = await input.getPrimaryAudioTrack()
    const written = [
      video === null ? undefined : await writtenOf(video, videoSourceOf),
      audio === null ? undefined : await writtenOf(audio, audioSourceOf)
    ]
    return written.filter((track) => track !== undefined)
  })

/** `read` over `bytes` opened as any format mediabunny reads, the input and its source let go of after. @internal */
export const readInput = async <A>(bytes: Uint8Array, read: (input: Input) => Promise<A>): Promise<A> => {
  const source = new BufferSource(bytes)
  const ref = source.ref()
  const input = new Input({ source, formats: ALL_FORMATS })
  try {
    return await read(input)
  } finally {
    input.dispose()
    ref.free()
  }
}
