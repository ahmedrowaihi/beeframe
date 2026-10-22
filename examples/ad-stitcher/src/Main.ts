import { cueBreaksOf } from "beeframe/breaks/Cues"
import { BREAKS_IN_BUFFER, DATES_KEPT } from "beeframe/breaks/Domain"
import { HORIZON, parsedOf } from "beeframe/breaks/Hls"
import { pinnedTo, type ServedAd, splicedMediaPlaylist } from "beeframe/breaks/HlsSplice"
import type { BreakPlan } from "beeframe/breaks/Plan"

/** A media playlist another service serves, carrying the cue its own encoder placed. */
export const UPSTREAM = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXT-X-TARGETDURATION:2",
  `#EXT-X-MAP:URI="init.m4s"`,
  "#EXTINF:2,",
  "1.m4s",
  "#EXTINF:2,",
  "2.m4s",
  "#EXT-X-CUE-OUT:4",
  "#EXTINF:2,",
  "3.m4s",
  "#EXTINF:2,",
  "4.m4s",
  "#EXT-X-CUE-IN",
  "#EXTINF:2,",
  "5.m4s",
  "#EXT-X-ENDLIST",
  ""
].join("\n")

/** The ad, already packaged by whoever packaged it: two segments of its own, at its own URLs. */
export const AD: ServedAd = {
  map: "https://ads.example/a/init.m4s",
  segments: [{ uri: "https://ads.example/a/1.m4s", seconds: 2 }, { uri: "https://ads.example/a/2.m4s", seconds: 2 }],
  codecs: null,
  timeline: null
}

const SPLICED: Omit<BreakPlan, "at" | "duration"> = {
  every: null,
  clip: null,
  delivery: "spliced",
  assetList: { duration: "number" },
  timestamps: "continuous",
  signal: "none",
  scte35: { command: "time_signal", hls: [] }
}

/**
 * The playlist with the ad in place of what the cue marked, as text ready to serve.
 *
 * `cueBreaksOf` reads the cues the upstream already carries, and a cue that plans no duration has no break to fill; a
 * decision service that responds with its own placements would plan those instead.
 */
export const spliced = (upstream: string, ad: ServedAd): string => {
  const parsed = parsedOf(upstream)
  const cues = cueBreaksOf(upstream)
  if (!cues.ok) throw cues.error
  const stitches = cues.value.flatMap(({ at, duration }) => (duration === null ? [] : [{ ...SPLICED, at, duration }]))
  const { dates, track } = pinnedTo(parsed, stitches, 0, { horizon: HORIZON, datesKept: DATES_KEPT })
  const { refusals, text } = splicedMediaPlaylist(parsed, { track, dates, stitches, ads: stitches.map(() => ad), breaksInBuffer: BREAKS_IN_BUFFER })
  if (refusals.length > 0) throw new Error(refusals.join("; "))
  return text
}

console.log(spliced(UPSTREAM, AD))
