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

export const serializeCmsdStatic = ({ mqcs, objectType, streamType }: CmsdStatic) =>
  [
    ...(objectType === undefined ? [] : [`ot=${objectType}`]),
    `st=${streamType}`,
    ...(mqcs === undefined ? [] : [`${MQCS_KEY}="${mqcs}"`])
  ].join(",")
