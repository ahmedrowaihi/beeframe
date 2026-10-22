import { hexOf } from "beeframe/base/Bytes"
import { isNumber, isRecord, isText, type Json, parseJson } from "beeframe/base/Json"
import type { Decoded, Segmentation } from "./Scte35.ts"

/** SCTE 35 Table 22: each segmentation_upid_type. */
export const UPID_TYPES = {
  notUsed: 0x00,
  userDefined: 0x01,
  isci: 0x02,
  adId: 0x03,
  umid: 0x04,
  isanDeprecated: 0x05,
  isan: 0x06,
  tid: 0x07,
  ti: 0x08,
  adi: 0x09,
  eidr: 0x0a,
  atsc: 0x0b,
  mpu: 0x0c,
  mid: 0x0d,
  ads: 0x0e,
  uri: 0x0f,
  uuid: 0x10,
  scr: 0x11
} as const

/** A segmentation_upid as a section carries it: its type and its bytes. */
export interface UpidBytes {
  readonly type: number
  readonly bytes: Uint8Array
}

/**
 * A segmentation_upid read (SCTE 35 10.3.3.1, Table 22). `text` is how it is printed: the ASCII kinds (ISCI, Ad-ID, TID,
 * ADI, ADS, URI, SCR) as their characters, EIDR as its DOI with its ISO 7064 check character, an ATSC Content Identifier
 * as its content_id, an MPU as its private_data, a UUID in its 8-4-4-4-12 form, a UMID in SMPTE 330's dotted hex, a MID
 * as its UPIDs' texts joined by `,`, and the rest as hex.
 */
export interface Upid extends UpidBytes {
  readonly text: string
  /** An MPU's format_identifier (a 32-bit registered code); `null` for any other kind. */
  readonly formatIdentifier: number | null
  /** A MID's UPIDs, in order; empty for any other kind. */
  readonly upids: ReadonlyArray<Upid>
}

const ASCII_KINDS: ReadonlySet<number> = new Set([UPID_TYPES.isci, UPID_TYPES.adId, UPID_TYPES.tid, UPID_TYPES.adi, UPID_TYPES.ads, UPID_TYPES.uri, UPID_TYPES.scr])

const asciiOf = (bytes: Uint8Array) => String.fromCharCode(...bytes)

const ALPHANUMERIC = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"

/** ISO 7064 MOD 37,36, the check character an EIDR's suffix ends in. */
const mod3736 = (text: string) => {
  let product = 36
  for (const char of text) product = (2 * ((product + ALPHANUMERIC.indexOf(char)) % 36 || 36)) % 37
  return ALPHANUMERIC[(37 - product) % 36]!
}

const eidrOf = (bytes: Uint8Array) => {
  const suffix = hexOf(bytes.subarray(2)).toUpperCase()
  const groups = suffix.match(/.{4}/g)!
  return `10.${(bytes[0]! << 8) | bytes[1]!}/${groups.join("-")}-${mod3736(suffix)}`
}

const textOf = (type: number, bytes: Uint8Array, upids: ReadonlyArray<Upid>): string => {
  if (ASCII_KINDS.has(type)) return asciiOf(bytes)
  if (type === UPID_TYPES.eidr && bytes.length === 12) return eidrOf(bytes)
  if (type === UPID_TYPES.atsc && bytes.length >= 4) return asciiOf(bytes.subarray(4))
  if (type === UPID_TYPES.mpu && bytes.length >= 4) return asciiOf(bytes.subarray(4))
  if (type === UPID_TYPES.mid) return upids.map(({ text }) => text).join(",")
  const hex = hexOf(bytes)
  if (type === UPID_TYPES.uuid && bytes.length === 16) return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
  if (type === UPID_TYPES.umid && bytes.length === 32) return hex.match(/.{8}/g)!.join(".")
  return hex
}

const midOf = (bytes: Uint8Array): ReadonlyArray<Upid> => {
  const upids: Array<Upid> = []
  for (let at = 0; at + 2 <= bytes.length;) {
    const length = bytes[at + 1]!
    upids.push(upidOf({ type: bytes[at]!, bytes: bytes.slice(at + 2, at + 2 + length) }))
    at += 2 + length
  }
  return upids
}

/** A segmentation_upid's type and bytes read as Table 22 defines its kind. */
export const upidOf = ({ bytes, type }: UpidBytes): Upid => {
  const upids = type === UPID_TYPES.mid ? midOf(bytes) : []
  const formatIdentifier = type === UPID_TYPES.mpu && bytes.length >= 4 ? new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) : null
  return { type, bytes, text: textOf(type, bytes, upids), formatIdentifier, upids }
}

/** A MID's bytes (SCTE 35 10.3.3.3): each UPID's type, length and bytes in turn. */
export const midUpidOf = (upids: ReadonlyArray<UpidBytes>): UpidBytes => ({
  type: UPID_TYPES.mid,
  bytes: Uint8Array.from(upids.flatMap(({ bytes, type }) => [type, bytes.length, ...bytes]))
})

/** An ASCII kind's bytes: an Ad-ID, ISCI, TID, ADI, ADS, URI or SCR as its characters. */
export const textUpidOf = (type: number, text: string): UpidBytes => ({ type, bytes: Uint8Array.from(text, (char) => char.charCodeAt(0)) })

const flag = (value: boolean) => (value ? "1" : "0")

const stated = (name: string, value: Json | undefined): ReadonlyArray<readonly [string, string]> =>
  (isText(value) || isNumber(value) ? [[name, String(value)]] : [])

/** MediaTailor's podbuster private_data: a JSON object of an `assetId` and a `cueData` of a `key` and a `value`. */
const podbusterOf = (privateData: string): ScteVariables => {
  const parsed = parseJson(privateData.slice(privateData.indexOf("{")))
  if (!parsed.ok || !isRecord(parsed.value)) return {}
  const { assetId, cueData } = parsed.value
  const cue = isRecord(cueData) ? cueData : {}
  return Object.fromEntries([
    ...stated("scte.segmentation_upid.assetId", assetId),
    ...stated("scte.segmentation_upid.cueData.key", cue["key"]),
    ...stated("scte.segmentation_upid.cueData.value", cue["value"])
  ])
}

/** Ad variables by name, as `adTagOf` fills a tag's `[name]`s. */
export type ScteVariables = Readonly<Record<string, string>>

/**
 * MediaTailor's `scte.*` dynamic ad variables of a section (its splice_insert's, and its first segmentation
 * descriptor's): `scte.event_id`, `scte.segmentation_type_id`, `scte.segmentation_upid` (the UPID's `text`),
 * `scte.segment_num`, `scte.segments_expected`, `scte.sub_segment_num`, `scte.sub_segments_expected`, the delivery
 * restriction flags, `scte.avail_num`, `scte.avails_expected`, `scte.unique_program_id` and, for an MPU, the podbuster
 * `scte.segmentation_upid.assetId`, `.cueData.key`, `.cueData.value` and each colon-separated `.private_data.<n>`. A field
 * the section does not state is left out.
 */
export const scteVariablesOf = ({ id, insert, segmentations }: Pick<Decoded, "id" | "insert" | "segmentations">): ScteVariables =>
  Object.fromEntries([
    ...(id === null ? [] : [["scte.event_id", String(id)]]),
    ...(insert === null ? [] : [
      ["scte.unique_program_id", String(insert.uniqueProgramId)],
      ["scte.avail_num", String(insert.availNum)],
      ["scte.avails_expected", String(insert.availsExpected)]
    ]),
    ...segmentations.slice(0, 1).flatMap(segmentationVariablesOf)
  ])

const segmentationVariablesOf = ({ cancelled, eventId, restrictions, segmentNum, segmentsExpected, subSegment, typeId, upid }: Segmentation): ReadonlyArray<readonly [string, string]> => {
  const event = [["scte.segmentation_event_id", String(eventId)]] as const
  if (cancelled) return event
  return [
    ...event,
    ["scte.segmentation_type_id", String(typeId)],
    ["scte.segmentation_upid", upid.text],
    ["scte.segment_num", String(segmentNum)],
    ["scte.segments_expected", String(segmentsExpected)],
    ["scte.delivery_not_restricted_flag", flag(restrictions === null)],
    ...(subSegment === null ? [] : [["scte.sub_segment_num", String(subSegment.num)], ["scte.sub_segments_expected", String(subSegment.expected)]] as const),
    ...(restrictions === null ? [] : [
      ["scte.web_delivery_allowed_flag", flag(restrictions.webDeliveryAllowed)],
      ["scte.no_regional_blackout_flag", flag(restrictions.noRegionalBlackout)],
      ["scte.archive_allowed_flag", flag(restrictions.archiveAllowed)],
      ["scte.device_restrictions", String(restrictions.deviceRestrictions)]
    ] as const),
    ...(upid.type === UPID_TYPES.mpu
      ? [
        ...Object.entries(podbusterOf(upid.text)),
        ...upid.text.replace(/^\s*:/, "").split(":").map((token, at) => [`scte.segmentation_upid.private_data.${at}`, token] as const)
      ]
      : [])
  ]
}
