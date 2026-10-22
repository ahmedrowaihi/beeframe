import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { type Cue, type Decoded, encodeCue, SPLICE_COMMANDS, withPtsAdjustment } from "./Scte35.ts"

/** SCTE 35 13: the namespace a section stated as XML is written in. */
export const SCTE35_NAMESPACE = "http://www.scte.org/schemas/35/2016"

/** The part of a DOM `Element` a `<scte35:SpliceInfoSection>` is read through, which the caller's XML parser gives. */
export interface XmlElement {
  getAttribute(name: string): string | null
  getElementsByTagNameNS(namespace: string, localName: string): ArrayLike<XmlElement>
  readonly textContent: string | null
}

/**
 * SCTE 35 13: a decoded section as `<scte35:SpliceInfoSection>`, a time_signal with its first segmentation_descriptor
 * and its UPID as hexBinary, as `sectionOfXml` reads one back; `null` for a time_signal with no segmentation_descriptor
 * or a cancelled one, and any other command.
 */
export const spliceInfoXmlOf = (decoded: Decoded): string | null => {
  const time = decoded.ptsTime === null ? "" : `<scte35:SpliceTime ptsTime="${decoded.ptsTime}"/>`
  const open = `<scte35:SpliceInfoSection xmlns:scte35="${SCTE35_NAMESPACE}" ptsAdjustment="${decoded.ptsAdjustment}">`
  if (decoded.command === SPLICE_COMMANDS.spliceInsert) {
    const cancelled = decoded.out === null
    const attributes = cancelled
      ? `spliceEventId="${decoded.id}" spliceEventCancelIndicator="true"`
      : `spliceEventId="${decoded.id}" spliceEventCancelIndicator="false" outOfNetworkIndicator="${decoded.out}" spliceImmediateFlag="${decoded.ptsTime === null}"`
    const program = cancelled || decoded.ptsTime === null ? "" : `<scte35:Program>${time}</scte35:Program>`
    const duration = decoded.duration === null ? "" : `<scte35:BreakDuration autoReturn="${decoded.autoReturn}" duration="${decoded.duration}"/>`
    return `${open}<scte35:SpliceInsert ${attributes}>${program}${duration}</scte35:SpliceInsert></scte35:SpliceInfoSection>`
  }
  const [segmentation] = decoded.segmentations
  if (decoded.command !== SPLICE_COMMANDS.timeSignal || segmentation === undefined || segmentation.cancelled) return null
  const { duration, eventId, segmentNum, segmentsExpected, subSegment, typeId, upid } = segmentation
  const stated = [
    `segmentationEventId="${eventId}"`,
    `segmentationEventCancelIndicator="false"`,
    ...(duration === null ? [] : [`segmentationDuration="${duration}"`]),
    `segmentationTypeId="${typeId}"`,
    `segmentNum="${segmentNum}"`,
    `segmentsExpected="${segmentsExpected}"`,
    ...(subSegment === null ? [] : [`subSegmentNum="${subSegment.num}"`, `subSegmentsExpected="${subSegment.expected}"`])
  ]
  const upidXml = upid.bytes.length === 0 ? "" : `<scte35:SegmentationUpid segmentationUpidType="${upid.type}">${hexOf(upid.bytes)}</scte35:SegmentationUpid>`
  return `${open}<scte35:TimeSignal>${time}</scte35:TimeSignal><scte35:SegmentationDescriptor ${stated.join(" ")}>${upidXml}</scte35:SegmentationDescriptor></scte35:SpliceInfoSection>`
}

/** SCTE 35 13: a `<scte35:SpliceInfoSection>` as the section it states, its UPID hexBinary; `null` for a cancelled event or a command it cannot state. */
export const sectionOfXml = (info: XmlElement): Uint8Array | null => {
  const first = (name: string): XmlElement | undefined => info.getElementsByTagNameNS("*", name)[0]
  const number = (element: XmlElement | undefined, name: string) => {
    const stated = element?.getAttribute(name) ?? ""
    return stated === "" ? null : Number(stated)
  }
  const cue = ((): Cue | null => {
    const pts = number(first("SpliceTime"), "ptsTime")
    const insert = first("SpliceInsert")
    if (insert !== undefined) {
      if (insert.getAttribute("spliceEventCancelIndicator") === "true") return null
      const immediate = insert.getAttribute("spliceImmediateFlag") === "true"
      const out = insert.getAttribute("outOfNetworkIndicator") === "true"
      return { command: "splice_insert", id: number(insert, "spliceEventId") ?? 0, out, pts: immediate ? null : pts, duration: number(first("BreakDuration"), "duration") }
    }
    const descriptor = first("SegmentationDescriptor")
    const typeId = number(descriptor, "segmentationTypeId")
    if (first("TimeSignal") === undefined || descriptor === undefined || typeId === null || descriptor.getAttribute("segmentationEventCancelIndicator") === "true") return null
    const upid = first("SegmentationUpid")
    const bytes = (upid === undefined ? undefined : bytesOfHex((upid.textContent ?? "").trim())) ?? new Uint8Array()
    const numbering = {
      segmentNum: number(descriptor, "segmentNum") ?? 0,
      segmentsExpected: number(descriptor, "segmentsExpected") ?? 0,
      subSegmentNum: number(descriptor, "subSegmentNum") ?? 0,
      subSegmentsExpected: number(descriptor, "subSegmentsExpected") ?? 0
    }
    const segmentation = { typeId, upid: { type: number(upid, "segmentationUpidType") ?? 0, bytes }, numbering }
    return { command: "time_signal", id: number(descriptor, "segmentationEventId") ?? 0, out: true, pts, duration: number(descriptor, "segmentationDuration"), segmentation }
  })()
  return cue === null ? null : withPtsAdjustment(encodeCue(cue), number(info, "ptsAdjustment") ?? 0)
}
