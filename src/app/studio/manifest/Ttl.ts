import { parseHlsPlaylist } from "mediabunny"
import { isMaster } from "beeframe/breaks/Hls"

/** How long a master stays cached by default: it names renditions, which change far more rarely than a window does. */
export const MASTER_TTL_MS = 60_000

/**
 * Milliseconds a fetched playlist stays cached: `masterTtlMs` for a master, forever once a media playlist has ended,
 * half a target duration while live (RFC 8216bis 6.2.1), and `0` for a text that is neither. `null` for a live media
 * playlist without the EXT-X-TARGETDURATION RFC 8216bis 4.4.3.1 requires.
 */
export const ttlMsOf = (text: string, masterTtlMs: number): number | null => {
  if (isMaster(text)) return masterTtlMs
  const playlist = parseHlsPlaylist(text)
  if (playlist.kind !== "media") return 0
  if (playlist.endlist) return Infinity
  return playlist.targetDuration === null ? null : (playlist.targetDuration * 1000) / 2
}
