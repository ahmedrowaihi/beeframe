import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { assert, describe, it } from "vitest"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input, inspectHevcLayers, iterateIsobmffBoxes } from "mediabunny"
import { readTables, tablesOf } from "beeframe/ts"
import { pictureOf } from "./Engine.ts"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture, responseOf, within } from "./fixtures/Served.ts"
import { type Stream, streamsOf } from "./Stream.ts"

/** Apple's spatial video example, its init and first segment: `hvc1` with `lhvC` and `vexu`, two views (make-assets). */
const asset = (name: string) => join(import.meta.dirname, "../../../assets", name)
const SPATIAL = asset("spatial-mv-hevc.mp4")
const spatial = new Uint8Array(readFileSync(SPATIAL))
const initEnd = [...iterateIsobmffBoxes(spatial)].find(({ type }) => type === "moov")!
const sourceInit = spatial.subarray(0, initEnd.start + initEnd.size)

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const servedOf = (stream: Stream, paths: ReadonlyArray<string>) =>
  within(serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ s: stream }) }), (origin) => Promise.all(paths.map((path) => responseOf(origin, "s", path))))

const PARAMETER_SETS = new Map([[32, "VPS"], [33, "SPS"], [34, "PPS"]])

/** Each parameter set an Annex B access unit carries, as `<nuh_layer_id>:<kind>`. */
const parameterSetsOf = (unit: Uint8Array) =>
  [...unit].flatMap((byte, at) => {
    if (byte !== 1 || unit[at - 1] !== 0 || unit[at - 2] !== 0) return []
    const kind = PARAMETER_SETS.get((unit[at + 1]! >> 1) & 0x3f)
    return kind === undefined ? [] : [`${((unit[at + 1]! & 1) << 5) | (unit[at + 2]! >> 3)}:${kind}`]
  })

const tagsOf = (master: string, tag: string) => master.split("\n").filter((line) => line.startsWith(tag))

describe("an MV-HEVC stream", () => {
  const stream = { source: { files: [pathToFileURL(SPATIAL).href] }, iFrames: true }

  it("states each variant and I-frame stream stereoscopic, with CODECS its base layer's hvc1, at version 12", async () => {
    const [master] = await servedOf(stream, ["master.m3u8"])
    const playlist = text(master!.body)
    assert.include(playlist, "#EXT-X-VERSION:12")
    for (const tag of [...tagsOf(playlist, "#EXT-X-STREAM-INF:"), ...tagsOf(playlist, "#EXT-X-I-FRAME-STREAM-INF:")]) {
      assert.include(tag, 'REQ-VIDEO-LAYOUT="CH-STEREO"')
      assert.include(tag, 'CODECS="hvc1.2.4.L93.B0"')
    }
    assert.lengthOf(tagsOf(playlist, "#EXT-X-I-FRAME-STREAM-INF:"), 1)
  })

  it("leaves DASH plain, since no MPD descriptor signals two views in one Representation", async () => {
    const [mpd] = await servedOf(stream, ["manifest.mpd"])
    const representation = /<Representation [^>]*>/.exec(text(mpd!.body))![0]
    assert.include(representation, 'codecs="hvc1.2.4.L93.B0"')
    assert.notMatch(text(mpd!.body), /EssentialProperty|FramePacking/)
  })

  it("serves the source's init byte for byte, lhvC and vexu in its sample entry, and segments whose every frame carries both layers", async () => {
    const [init, media] = await servedOf(stream, ["v0/init.mp4", "v0/index.m3u8"])
    assert.deepStrictEqual(init!.body, sourceInit)
    assert.include(Buffer.from(init!.body).toString("latin1"), "lhvC")
    const uris = text(media!.body).split("\n").filter((line) => line !== "" && !line.startsWith("#"))
    const segments = await servedOf(stream, uris.map((uri) => `v0/${uri}`))
    const served = new Uint8Array(Buffer.concat([init!.body, ...segments.map(({ body }) => body)]))
    assert.deepStrictEqual(served, spatial)
    using input = new Input({ source: new BufferSource(served), formats: ALL_FORMATS })
    const track = (await input.getPrimaryVideoTrack())!
    const config = (await track.getDecoderConfig())!
    const layers: Array<ReadonlyArray<number>> = []
    for await (const packet of new EncodedPacketSink(track).packets()) layers.push(inspectHevcLayers(packet.data, config).layerIds)
    assert.isAbove(layers.length, 1)
    assert.deepStrictEqual(layers, layers.map(() => [0, 1]))
  })

  it("is read as two views from its init alone, as an upstream's is", async () => {
    using input = new Input({ source: new BufferSource(sourceInit), formats: ALL_FORMATS })
    assert.strictEqual((await pictureOf((await input.getPrimaryVideoTrack())!)).views, 2)
  })

  it("serves MPEG-TS segments on one H.265 PID carrying both layers, layer 1's SPS and PPS beside the base layer's at each key frame", async () => {
    const ts = { ...stream, iFrames: false, segments: "ts" as const }
    const [master, media] = await servedOf(ts, ["master.m3u8", "v0/index.m3u8"])
    assert.include(text(master!.body), 'REQ-VIDEO-LAYOUT="CH-STEREO"')
    const uris = text(media!.body).split("\n").filter((line) => line !== "" && !line.startsWith("#"))
    const segments = await servedOf(ts, uris.map((uri) => `v0/${uri}`))
    const tables = tablesOf()
    for (const segment of segments) {
      assert.strictEqual(segment.status, 200)
      readTables(tables, segment.body)
    }
    assert.deepStrictEqual([...tables.programs.values()].flatMap(({ streams }) => streams.map(({ streamType }) => streamType)), [0x24])
    using input = new Input({ source: new BufferSource(new Uint8Array(Buffer.concat(segments.map(({ body }) => body)))), formats: ALL_FORMATS })
    const track = (await input.getPrimaryVideoTrack())!
    const config = (await track.getDecoderConfig())!
    const layers: Array<ReadonlyArray<number>> = []
    const keyFrameSets: Array<Array<string>> = []
    for await (const packet of new EncodedPacketSink(track).packets()) {
      layers.push(inspectHevcLayers(packet.data, config).layerIds)
      if (packet.type === "key") keyFrameSets.push(parameterSetsOf(packet.data))
    }
    assert.strictEqual(layers.length, 81)
    assert.deepStrictEqual(layers, layers.map(() => [0, 1]))
    assert.isNotEmpty(keyFrameSets)
    for (const sets of keyFrameSets) assert.includeMembers(sets, ["0:VPS", "0:SPS", "0:PPS", "1:SPS", "1:PPS"])
  })
})

describe("a progressive MV-HEVC source", () => {
  const PROGRESSIVE = asset("spatial-mv-hevc-progressive.mp4")
  const stream = { source: { files: [pathToFileURL(PROGRESSIVE).href] } }
  const boxesOf = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1")

  it("is served per segment with lhvC and vexu in its init and both layers in every frame", async () => {
    const [master, init, media] = await servedOf(stream, ["master.m3u8", "v0/init.mp4", "v0/index.m3u8"])
    assert.include(text(master!.body), 'REQ-VIDEO-LAYOUT="CH-STEREO"')
    assert.include(boxesOf(init!.body), "lhvC")
    assert.include(boxesOf(init!.body), "vexu")
    const uris = text(media!.body).split("\n").filter((line) => line !== "" && !line.startsWith("#"))
    const segments = await servedOf(stream, uris.map((uri) => `v0/${uri}`))
    using input = new Input({ source: new BufferSource(new Uint8Array(Buffer.concat([init!.body, ...segments.map(({ body }) => body)]))), formats: ALL_FORMATS })
    const track = (await input.getPrimaryVideoTrack())!
    const config = (await track.getDecoderConfig())!
    assert.isDefined(config.multiview)
    const layers: Array<ReadonlyArray<number>> = []
    for await (const packet of new EncodedPacketSink(track).packets()) layers.push(inspectHevcLayers(packet.data, config).layerIds)
    assert.isAbove(layers.length, 1)
    assert.deepStrictEqual(layers, layers.map(() => [0, 1]))
  })

  it("is read as two rectilinear views", async () => {
    using input = new Input({ source: new BufferSource(new Uint8Array(readFileSync(PROGRESSIVE))), formats: ALL_FORMATS })
    const picture = await pictureOf((await input.getPrimaryVideoTrack())!)
    assert.strictEqual(picture.views, 2)
    assert.strictEqual(picture.projection, "rect")
  })
})

describe("a single-layer HEVC stream", () => {
  it("states no REQ-VIDEO-LAYOUT and no views", async () => {
    const stream = { source: { files: [fixture("dolby-vision-8.1.mp4")] }, iFrames: true }
    const [master] = await servedOf(stream, ["master.m3u8"])
    assert.include(text(master!.body), 'CODECS="hvc1.')
    assert.notInclude(text(master!.body), "REQ-VIDEO-LAYOUT")
    using input = new Input({ source: new BufferSource(new Uint8Array(readFileSync(new URL(fixture("dolby-vision-8.1.mp4"))))), formats: ALL_FORMATS })
    assert.isUndefined((await pictureOf((await input.getPrimaryVideoTrack())!)).views)
  })
})
