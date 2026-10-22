/** RFC 9110 8.3: what a recipient may take a body of unknown type to be. */
export const UNKNOWN_MEDIA_TYPE = "application/octet-stream"

/**
 * The media type each extension a stream's files carry names: RFC 8216bis 4 for playlists, ISO/IEC 23009-1 C for an
 * MPD, RFC 4337 and ISO/IEC 23000-19 for MP4 files and CMAF segments (`video/iso.segment`).
 */
export const MEDIA_TYPES = {
  m3u8: "application/vnd.apple.mpegurl",
  mpd: "application/dash+xml",
  mp4: "video/mp4",
  m4v: "video/mp4",
  m4a: "audio/mp4",
  m4s: "video/iso.segment",
  ts: "video/mp2t",
  aac: "audio/aac",
  mp3: "audio/mpeg",
  vtt: "text/vtt",
  ttml: "application/ttml+xml",
  xml: "application/ttml+xml",
  json: "application/json"
} as const

const BY_EXTENSION: ReadonlyMap<string, string> = new Map(Object.entries(MEDIA_TYPES))

/** The media type a file's extension names, or `undefined` for one `MEDIA_TYPES` does not list. */
export const mediaTypeOf = (file: string): string | undefined => {
  const dot = file.lastIndexOf(".")
  return dot < 0 ? undefined : BY_EXTENSION.get(file.slice(dot + 1).toLowerCase())
}

/** RFC 6381: the `codecs` parameter of a media type, as a reader states a track's, or `null` where it states none. */
export const codecsOf = (mediaType: string): string | null => /codecs="([^"]+)"/.exec(mediaType)?.[1] ?? null

/**
 * The `codecs` of a TTML track in ISOBMFF (`stpp`, ISO/IEC 14496-30) by the profile its documents conform to: W3C IMSC1
 * Text (`im1t`, ISO/IEC 23000-19 A.4) or EBU-TT-D (EBU Tech 3380, `etd1`); a track of neither is plain `stpp`.
 */
export const TTML_CODECS = { imsc1: "stpp.ttml.im1t", "ebu-tt-d": "stpp.ttml.etd1" } as const
