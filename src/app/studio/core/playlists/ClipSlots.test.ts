import { NEVER } from "beeframe/gen/Gen"
import { describe, expect, it } from "vitest"
import { getInitSegmentTracks, iterateIsobmffBoxes, readSegmentHead } from "mediabunny"
import { readFileSync } from "node:fs"
import { clipSlotBytes } from "./ClipSlots.ts"
import { clipPlaylistsOf } from "beeframe/studio/manifest/Clips"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { StreamSpec } from "beeframe/spec/media/Spec"
import { bundleAsset } from "beeframe/studio/livesim/Bundle"
import { bundleOf } from "beeframe/studio/livesim/Package"
import { asset } from "../platform/Testing.testing.ts"

const bytes = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)))

describe("clipSlotBytes", { timeout: 120_000 }, () => {
  it("strips styp and sidx and rebases each piece exactly onto the upstream splice in the clip's timescale", async () => {
      const stream = decodeOrThrow(StreamSpec, {})
      const bundle = await bundleOf(stream, [asset("long.mp4")], NEVER)
      const clips = clipPlaylistsOf([{ codec: "avc1", frameRate: "25" }], [bundle].map(bundleAsset))
      const video = clips.video[0]!
      const scales = new Map(getInitSegmentTracks(bundle.files.get(`init-${video.id}.m4s`)!.bytes).map(({ timescale }, index) => [index + 1, timescale]))
      const upstreamTicks = readSegmentHead(bytes("usp-video.m4s"))!.ticks!
      const splice = upstreamTicks / 600
      const piece = (n: number) => bundle.files.get(`segment-${video.id}-${n}.m4s`)!.bytes
      expect([...iterateIsobmffBoxes(piece(1))].map(({ type }) => type).slice(0, 2)).toEqual(["styp", "sidx"])

      const out = clipSlotBytes([{ bytes: piece(1), seconds: splice, sequence: 3 }, { bytes: piece(2), seconds: splice + video.durations[0]!, sequence: 4 }], (id) => scales.get(id))
      const boxes = [...iterateIsobmffBoxes(out)]
      expect(boxes.map(({ type }) => type)).toEqual(["moof", "mdat", "moof", "mdat"])
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
      const sequences = boxes.filter(({ type }) => type === "moof").flatMap((moof) =>
        [...iterateIsobmffBoxes(out, moof.start + moof.headerSize, moof.start + moof.size)].filter(({ type }) => type === "mfhd").map(({ headerSize, start }) => view.getUint32(start + headerSize + 4)))
      expect(sequences).toEqual([3, 4])
      const scale = scales.get(1)!
      expect(scale).toBe(57600)
      const ticks = boxes.filter(({ type }) => type === "moof").map(({ size, start }) => readSegmentHead(out.subarray(start, start + size))!.ticks!)
      expect(BigInt(ticks[0]!)).toBe((BigInt(upstreamTicks) * BigInt(scale)) / 600n)
      expect(ticks[1]! - ticks[0]!).toBe(video.durations[0]! * scale)
      expect(clips.audio?.durations[0]).toBeCloseTo(1.984, 3)
  })
})
