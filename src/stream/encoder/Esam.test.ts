import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { FilePathSource, FilePathTarget, Quality, readScte35Sections } from "mediabunny"
import { base64Of } from "beeframe/base/Bytes"
import { decodeCue, encodeCue, ticks } from "beeframe/scte35"
import { REPRODUCIBLE } from "./Coding.ts"
import { encode, TS_SCTE35_PID } from "./Encode.ts"
import { esamSplicesOf } from "./Esam.ts"
import { LOSSLESS, solid, writeVideo } from "./fixtures/Media.ts"

const notificationOf = (signals: string) => `<?xml version="1.0" encoding="UTF-8"?>
<SignalProcessingNotification xmlns="urn:cablelabs:iptvservices:esam:xsd:signal:1" xmlns:sig="urn:cablelabs:md:xsd:signaling:3.0" xmlns:common="urn:cablelabs:iptvservices:esam:xsd:common:1">
  <common:BatchInfo batchId="1"/>
${signals}
</SignalProcessingNotification>`

const INSERT = `<ResponseSignal action="create" acquisitionPointIdentity="ESAM" acquisitionSignalID="a1" signalPointID="sp1">
    <sig:NPTPoint nptPoint="2.000"/>
    <sig:SCTE35PointDescriptor spliceCommandType="5"><sig:SpliceInsert spliceEventID="1001" outOfNetworkIndicator="true" uniqueProgramID="1" duration="PT1.5S"/></sig:SCTE35PointDescriptor>
  </ResponseSignal>`

const SIGNAL = `<ResponseSignal action="create" acquisitionPointIdentity="ESAM" acquisitionSignalID="a2" signalPointID="sp2">
    <sig:NPTPoint nptPoint="10"/>
    <sig:SCTE35PointDescriptor spliceCommandType="6"><sig:SegmentationDescriptorInfo segmentEventId="77" segmentTypeId="52" upidType="9" upid="5349474E414C" duration="PT1M"/></sig:SCTE35PointDescriptor>
  </ResponseSignal>`

describe("esamSplicesOf", () => {
  it("writes a splice_insert and a time_signal with its segmentation descriptor at their NPT points, moved by the ad avail offset", () => {
    const [insert, signal] = esamSplicesOf(notificationOf(`${INSERT}\n${SIGNAL}\n<ResponseSignal action="delete" signalPointID="sp3"><sig:NPTPoint nptPoint="20"/></ResponseSignal>`), -500)
    assert.deepStrictEqual([insert!.time, signal!.time], [1.5, 9.5])
    assert.deepInclude(decodeCue(insert!.section)!, { command: 5, id: 1001, out: true, ptsTime: ticks(1.5), duration: ticks(1.5), crcValid: true })
    const decoded = decodeCue(signal!.section)!
    assert.deepInclude(decoded, { command: 6, ptsTime: ticks(9.5), segmentationTypeId: 0x34, crcValid: true })
    assert.deepInclude(decoded.segmentations[0]!, { eventId: 77, typeId: 0x34, duration: ticks(60) })
    assert.strictEqual(new TextDecoder().decode(decoded.segmentations[0]!.upid.bytes), "SIGNAL")
  })

  it("restamps a BinaryData section onto its NPT point by its pts_adjustment, the rest of it as sent", () => {
    const sent = encodeCue({ command: "splice_insert", id: 9, out: true, pts: ticks(100), duration: null }, {})
    const [splice] = esamSplicesOf(notificationOf(`<ResponseSignal action="create" signalPointID="b"><sig:NPTPoint nptPoint="4"/><sig:BinaryData signalType="SCTE35">${base64Of(sent)}</sig:BinaryData></ResponseSignal>`), 0)
    const decoded = decodeCue(splice!.section)!
    assert.strictEqual((decoded.ptsTime! + decoded.ptsAdjustment) % 2 ** 33, ticks(4))
    assert.deepInclude(decoded, { id: 9, crcValid: true })
  })

  it("refuses a signal with no NPT point and an offset past MediaConvert's", () => {
    assert.throws(() => esamSplicesOf(notificationOf(`<ResponseSignal action="create" signalPointID="live"><sig:UTCPoint utcPoint="2026-11-16T10:00:00Z"/></ResponseSignal>`), 0), /no NPTPoint/)
    assert.throws(() => esamSplicesOf(notificationOf(INSERT), 1500), /-1000 to 1000/)
  })

  it("writes ESAM's splices into an mpegts rendition's SCTE-35 PID from a source that carries none", { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-esam-"))
    try {
      const source = await writeVideo(join(dir, "source.mp4"), { ...LOSSLESS, width: 320, height: 180, frames: 100, frameRate: 25, paint: solid([0, 0, 0]) })
      await encode({
        source: new FilePathSource(source),
        renditions: [{ type: "video", codec: "avc", height: 180, quality: new Quality({ bitrate: 500_000 }), container: "mpegts", scte35Pid: TS_SCTE35_PID }],
        keyFrameInterval: 1,
        targetOf: () => new FilePathTarget(join(dir, "out.ts")),
        hardwareAcceleration: REPRODUCIBLE,
        wholeIntervals: false,
        esam: { signalProcessingNotification: notificationOf(INSERT), adAvailOffsetMs: 0 },
        signal: AbortSignal.timeout(100_000)
      })
      const bytes = readFileSync(join(dir, "out.ts"))
      const sections = readScte35Sections(bytes)
      assert.lengthOf(sections, 1)
      assert.closeTo(sections[0]!.time!, 2, 0.001)
      assert.deepInclude(decodeCue(sections[0]!.section)!, { id: 1001, out: true, duration: ticks(1.5) })
      const streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,id", "-of", "csv=p=0", join(dir, "out.ts")]).toString()
      assert.match(streams, new RegExp(`,0x${TS_SCTE35_PID.toString(16)}\\n`), "the PID ffprobe lists beside the video")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
