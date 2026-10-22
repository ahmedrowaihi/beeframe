import { bytesOfBase64, bytesOfHex } from "beeframe/base/Bytes"
import { PTS_WRAP } from "beeframe/base/Numbers"
import { type Cue, decodeCue, encodeCue, ticks, withPtsAdjustment } from "beeframe/scte35"
import { DOMParser, type Element } from "@xmldom/xmldom"

/** A splice_info_section and the second of the output's timeline it splices at. */
export interface EsamSplice {
  readonly section: Uint8Array
  readonly time: number
}

const SPLICE_INSERT = 5
const TIME_SIGNAL = 6

/** An `xs:duration` of hours, minutes and seconds (`PT1M30.5S`) in seconds. */
const secondsOf = (duration: string | null) => {
  if (duration === null || duration === "") return null
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(duration.trim())
  if (match === null) throw new Error(`not an xs:duration of time: ${duration}`)
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
}

const named = (element: Element, name: string) => Array.from(element.getElementsByTagNameNS("*", name))

const flag = (element: Element, name: string) => element.getAttribute(name) === "true" || element.getAttribute(name) === "1"

const durationTicksOf = (element: Element) => {
  const seconds = secondsOf(element.getAttribute("duration"))
  return seconds === null ? null : ticks(seconds)
}

/** A `BinaryData` section as it is, its splice time moved onto `time` by its pts_adjustment. */
const binaryOf = (text: string, time: number) => {
  const section = bytesOfBase64(text.trim())
  const decoded = section === undefined ? null : decodeCue(section)
  if (section === undefined || decoded === null) throw new Error("an ESAM BinaryData is not a base64 splice_info_section")
  return decoded.ptsTime === null ? section : withPtsAdjustment(section, (((ticks(time) - decoded.ptsTime) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP)
}

const cueOf = (descriptor: Element, pts: number): Cue => {
  const command = Number(descriptor.getAttribute("spliceCommandType"))
  if (command === SPLICE_INSERT) {
    const [insert] = named(descriptor, "SpliceInsert")
    if (insert === undefined) throw new Error("an ESAM splice_insert states no SpliceInsert")
    return { command: "splice_insert", id: Number(insert.getAttribute("spliceEventID")), out: flag(insert, "outOfNetworkIndicator"), pts, duration: durationTicksOf(insert) }
  }
  if (command !== TIME_SIGNAL) throw new Error(`ESAM spliceCommandType ${command} is neither splice_insert (5) nor time_signal (6)`)
  const [segmentation] = named(descriptor, "SegmentationDescriptorInfo")
  if (segmentation === undefined) return { command: "time_signal", id: 0, out: true, pts, duration: null }
  const stated = segmentation.getAttribute("upid")
  const upid = stated === null ? new Uint8Array(0) : bytesOfHex(stated.toLowerCase())
  if (upid === undefined) throw new Error("an ESAM segmentation upid is not hex")
  return {
    command: "time_signal",
    id: Number(segmentation.getAttribute("segmentEventId")),
    out: true,
    pts,
    duration: durationTicksOf(segmentation),
    segmentation: { typeId: Number(segmentation.getAttribute("segmentTypeId")), upid: { type: Number(segmentation.getAttribute("upidType")), bytes: upid } }
  }
}

/**
 * The splices an ESAM Signal Processing Notification (SCTE 250, OpenCable ESAM) states, as MediaConvert's ESAM signal
 * processing: each `ResponseSignal` not deleted, at its `NPTPoint` seconds into the output moved by `adAvailOffsetMs`
 * (MediaConvert's ad avail offset, -1000 to 1000), its `SCTE35PointDescriptor` (a splice_insert or a time_signal with its
 * segmentation descriptor) written as a section, or its `BinaryData` section restamped to that time. A signal with no
 * NPT point, as a live UTC one, is refused.
 */
export const esamSplicesOf = (notification: string, adAvailOffsetMs: number): ReadonlyArray<EsamSplice> => {
  if (adAvailOffsetMs < -1000 || adAvailOffsetMs > 1000) throw new Error(`an ad avail offset is -1000 to 1000 ms, not ${adAvailOffsetMs}`)
  const document = new DOMParser().parseFromString(notification, "text/xml")
  return named(document.documentElement!, "ResponseSignal").flatMap((signal): Array<EsamSplice> => {
    if (signal.getAttribute("action") === "delete" || signal.getAttribute("action") === "drop") return []
    const [point] = named(signal, "NPTPoint")
    if (point === undefined) throw new Error(`ESAM signal ${String(signal.getAttribute("signalPointID"))} states no NPTPoint: encode splices on the output's own timeline`)
    const time = Math.max(0, Number(point.getAttribute("nptPoint")) + adAvailOffsetMs / 1000)
    const [binary] = named(signal, "BinaryData")
    if (binary !== undefined) return [{ section: binaryOf(String(binary.textContent), time), time }]
    const [descriptor] = named(signal, "SCTE35PointDescriptor")
    if (descriptor === undefined) throw new Error("an ESAM signal states neither a SCTE35PointDescriptor nor BinaryData")
    return [{ section: encodeCue(cueOf(descriptor, ticks(time)), {}), time }]
  })
}
