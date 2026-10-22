import { isText } from "beeframe/base/Json"
import { parseCmcd } from "./Cmcd.ts"

/** CTA-5006 object type, as in CMCD's `ot`. */
export type CmsdObjectType = "a" | "v" | "av" | "i" | "c" | "tt" | "k" | "o" | "m"

/** The `CMSD-Static` key AWS states a segment's media quality confidence score under, 0 to 100: MediaLive on a push, MediaPackage on a response. */
export const MQCS_KEY = "com.amazonaws-mqcs"

/**
 * `CMSD-Static` (CTA-5006): what the object is, the same for every viewer of it, so it is safe on a
 * response a CDN holds. Nothing here may vary per request.
 */
export interface CmsdStatic {
  readonly objectType: CmsdObjectType | undefined
  readonly streamType: "v" | "l"
  /** The segment's media quality confidence score, written under `MQCS_KEY`. */
  readonly mqcs: number | undefined
}

/** A media quality confidence score as its `CMSD-Static` entry, a string as AWS writes it: `com.amazonaws-mqcs="90"`. */
export const mqcsEntryOf = (score: number) => `${MQCS_KEY}="${score}"`

/** The 0 to 100 score a `CMSD-Static` header states under `MQCS_KEY`, as a string or an integer; `null` for none or any other value. */
export const mqcsOf = (header: string | null): number | null => {
  const score = header === null ? undefined : parseCmcd(header)?.[MQCS_KEY]
  const value = isText(score) && score.trim() !== "" ? Number(score) : score
  const number = Number(value)
  return value === number && Number.isInteger(number) && number >= 0 && number <= 100 ? number : null
}

export const serializeCmsdStatic = ({ mqcs, objectType, streamType }: CmsdStatic) =>
  [
    ...(objectType === undefined ? [] : [`ot=${objectType}`]),
    `st=${streamType}`,
    ...(mqcs === undefined ? [] : [mqcsEntryOf(mqcs)])
  ].join(",")
