import { readFileSync } from "node:fs"
import { assert, describe, it } from "vitest"
import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  Conversion,
  EncodedPacketSink,
  HlsOutputFormat,
  Input,
  MpegTsOutputFormat,
  Output,
  PathedTarget,
  parseLhvcConfigRecord,
  parseVexuBox
} from "mediabunny"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { trackIn } from "beeframe/ingest/Window"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { liveOriginOf, served } from "./Served.ts"

const SPATIAL = new Uint8Array(readFileSync(new URL("../../../assets/spatial-mv-hevc.mp4", import.meta.url)))

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** The spatial video as the fork's HLS output writes it over MPEG-TS: each segment's bytes and its EXTINF, in order. */
const pushedAsTs = async () => {
  const files = new Map<string, BufferTarget>()
  let playlist = ""
  const input = new Input({ source: new BufferSource(SPATIAL), formats: ALL_FORMATS })
  const output = new Output({
    format: new HlsOutputFormat({ segmentFormat: new MpegTsOutputFormat(), targetDuration: 1, onPlaylist: (content) => { playlist = content } }),
    target: new PathedTarget("index.m3u8", ({ path }) => {
      const target = new BufferTarget()
      files.set(path, target)
      return target
    })
  })
  const conversion = await Conversion.init({ input, output })
  await conversion.execute()
  const lines = playlist.split("\n")
  return lines.flatMap((line, at) => (line.startsWith("#EXTINF:") ? [{ extinf: line, bytes: new Uint8Array([...files.entries()].find(([path]) => path.endsWith(lines[at + 1]!))![1].buffer!) }] : []))
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")

/** The `nuh_layer_id` of each picture (VCL, H.265 types 0 to 31) of a length-prefixed sample, ascending: a layer's parameter sets name a layer without carrying its picture. */
const pictureLayersOf = (sample: Uint8Array) => {
  const layers = new Set<number>()
  for (let at = 0; at + 6 <= sample.length; at += 4 + new DataView(sample.buffer, sample.byteOffset + at).getUint32(0)) {
    if (((sample[at + 4]! >> 1) & 0x3f) < 32) layers.add(((sample[at + 4]! & 1) << 5) | (sample[at + 5]! >> 3))
  }
  return [...layers].toSorted((a, b) => a - b)
}

const multiviewOf = async (bytes: Uint8Array) => {
  using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  const video = (await input.getPrimaryVideoTrack())!
  const config = (await video.getDecoderConfig())!
  const layers = []
  for await (const packet of new EncodedPacketSink(video).packets()) layers.push(pictureLayersOf(packet.data))
  return { multiview: config.multiview!, layers }
}

const setsOf = (layerConfiguration: Uint8Array) =>
  parseLhvcConfigRecord(layerConfiguration)!.arrays.map(({ nalUnitType, nalUnits }) => ({ nalUnitType, nalUnits: nalUnits.map(hex) }))

describe("an MV-HEVC channel pushed as HLS over MPEG-TS", () => {
  it("is ingested with the source's lhvC and a vexu of both eyes, layer 1 in its fragments, and served as CH-STEREO", async () => {
    const segments = await pushedAsTs()
    await using live = liveOriginOf({
      ingest: { ...INGEST_DEFAULTS, windowSeconds: 600 },
      streamOf: (name, { ingest }) => ({ source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } } })
    })
    for (const [n, segment] of segments.entries()) {
      await live.receiver.receive(new Request(`http://receiver.test/ch1/mv_${n}.ts`, { method: "PUT", body: segment.bytes }))
      const listed = segments.slice(0, n + 1).flatMap(({ extinf }, at) => [extinf, `mv_${at}.ts`])
      const playlist = ["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:0", ...listed, ""].join("\n")
      const response = await live.receiver.receive(new Request("http://receiver.test/ch1/mv.m3u8", { method: "PUT", body: playlist }))
      assert.isBelow(response.status, 300, await response.text())
    }
    assert.isAbove(segments.length, 1)

    const track = trackIn(await live.receiver.ingest.windowOf("ch1"), "mv")!
    assert.deepStrictEqual([track.views, track.projection], [2, null], "the views its VPS declares; the projection no MPEG-TS states")

    const init = (await served(live.origin, "ch1", "mv/init.mp4")).body
    const source = await multiviewOf(SPATIAL)
    const { multiview } = await multiviewOf(init)
    assert.deepStrictEqual(setsOf(multiview.layerConfiguration), setsOf(source.multiview.layerConfiguration), "layer 1's SPS and PPS, as the source's lhvC holds them")
    const vexu = parseVexuBox(multiview.viewExtension!)!
    assert.deepStrictEqual([vexu.hasLeftEye, vexu.hasRightEye, vexu.heroEye, vexu.baselineMicrometres, vexu.projection], [true, true, "none", null, null])

    for (const n of segments.keys()) {
      const fragment = await served(live.origin, "ch1", `mv/${n}.m4s`)
      assert.strictEqual(fragment.status, 200, text(fragment.body))
      const { layers } = await multiviewOf(new Uint8Array([...init, ...fragment.body]))
      assert.isAbove(layers.length, 1)
      assert.deepStrictEqual(layers, layers.map(() => [0, 1]), `fragment ${n}: a picture of each view in every frame`)
    }

    const master = text((await served(live.origin, "ch1", "master.m3u8")).body)
    const [variant] = master.split("\n").filter((line) => line.startsWith("#EXT-X-STREAM-INF:"))
    assert.include(variant, 'REQ-VIDEO-LAYOUT="CH-STEREO"')
    assert.include(variant, 'CODECS="hvc1.2.4.L93.B0"')
  })
})
