# Ad stitching, with no origin at all

Take a media playlist another service serves, splice an ad where the stream's own SCTE-35 cue says a break
is, and print the playlist you would serve instead. The only beeframe folder it imports is
[`beeframe/breaks`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/breaks#readme),
which reaches only `beeframe/scte35` and `beeframe/gen`: no origin, no packager, and no testing contract — the ad
machinery is a library over playlist text.

```sh
node examples/ad-stitcher/src/Main.ts
```

## What it assembles

`cueBreaksOf` reads the `EXT-X-CUE-OUT` the upstream already carries, `pinnedTo` pins the break it marked to the
playlist's segments, and `splicedMediaPlaylist` replaces exactly those segments with the ad's own, one for one, fenced by
`EXT-X-DISCONTINUITY`. An ad decision service that responds with its own placements plans those instead.

```ts
import { cueBreaksOf } from "beeframe/breaks/Cues"
import { BREAKS_IN_BUFFER, DATES_KEPT, HORIZON } from "beeframe/breaks/Domain"
import { parsedOf } from "beeframe/breaks/Hls"
import { pinnedTo, type ServedAd, splicedMediaPlaylist } from "beeframe/breaks/HlsSplice"
import type { BreakPlan } from "beeframe/breaks/Plan"

/** The upstream media playlist as text, the ad at its own URLs, and how a break plays: what this example is handed. */
declare const upstream: string
declare const ad: ServedAd
declare const spliced: Omit<BreakPlan, "at" | "duration">

const parsed = parsedOf(upstream)
const cues = cueBreaksOf(upstream)
if (!cues.ok) throw cues.error
const stitches = cues.value.flatMap(({ at, duration }) => (duration === null ? [] : [{ ...spliced, at, duration }]))
const { dates, track } = pinnedTo(parsed, stitches, 0, { horizon: HORIZON, datesKept: DATES_KEPT })
const playlist = splicedMediaPlaylist(parsed, { track, dates, stitches, ads: stitches.map(() => ad), breaksInBuffer: BREAKS_IN_BUFFER }).text
```

The playlist and the ad are values in [`src/Main.ts`](https://github.com/ahmedrowaihi/beeframe/blob/main/examples/ad-stitcher/src/Main.ts): nothing here reads a file or opens a socket.

## What it prints

The spliced playlist. The upstream's five segments become three of its own and two of the ad's, with the
ad's `EXT-X-MAP` and a discontinuity on each side of it:

```
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-TARGETDURATION:2
#EXT-X-MAP:URI="init.m4s"
#EXTINF:2,
1.m4s
#EXTINF:2,
2.m4s
#EXT-X-CUE-OUT:4
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="https://ads.example/a/init.m4s"
#EXTINF:2,
https://ads.example/a/1.m4s
#EXTINF:2,
https://ads.example/a/2.m4s
#EXT-X-CUE-IN
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init.m4s"
#EXTINF:2,
5.m4s
#EXT-X-ENDLIST
```

The upstream's own `EXT-X-CUE-OUT` and `EXT-X-CUE-IN` stay where they were, now around the ad that fills the break.

`src/Main.test.ts` runs this entry point and asserts the URIs, the two discontinuities and the ad's map.

MIT.
