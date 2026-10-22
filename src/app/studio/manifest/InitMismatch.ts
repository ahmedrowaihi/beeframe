import { crOf, parsedOf } from "beeframe/breaks/Hls"

/** Opens segment `segment` (counted from 1) of a media playlist with EXT-X-DISCONTINUITY and an EXT-X-MAP naming `init`. */
export const initMismatch = (playlist: string, segment: number, init: string): string => {
  const { groups, lines } = parsedOf(playlist)
  const opened = groups[segment - 1]
  if (opened === undefined) return playlist
  const cr = crOf(playlist)
  return [...lines.slice(0, opened.from), `#EXT-X-DISCONTINUITY${cr}`, `#EXT-X-MAP:URI="${init}"${cr}`, ...lines.slice(opened.from)].join("\n")
}
