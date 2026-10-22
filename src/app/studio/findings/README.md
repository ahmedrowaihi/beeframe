# beeframe/studio/findings

What a [beeframe](https://github.com/ahmedrowaihi/beeframe) run recorded, read back: the served requests and the player's CMCD reports on one clock (`timelineOf`), CTA-2066-style metrics (`metricsOf`), and findings about how the player handled the run's faults and ad breaks (`findingsOf`). Pure functions over `beeframe/spec`'s `Recording`; `beeframe/studio/core` stores runs and calls them.

```sh
npm install beeframe
```

```ts
import {
  FINDINGS_FROZEN_MS,
  FINDINGS_TOLERANCE_MS,
  FINDINGS_WINDOW_MS,
  findingsOf
} from "beeframe/studio/findings/Findings"
import { metricsOf } from "beeframe/studio/findings/Metrics"
import { reportsFromEventBody, timelineOf } from "beeframe/studio/findings/Timeline"
import type { Recording, ServedRequest } from "beeframe/spec/sessions/Domain"

const served = (at: number, file: string, status: number): ServedRequest => ({
  at, handledMs: 2, method: "GET", file, status, bytes: null, range: null, faults: [], segment: {}, cmcd: null,
  upstreamMs: null, upstreamStatus: null, targetDuration: null, blocking: false, ended: false, cut: null, stitch: null
})

const recording: Recording = {
  requests: [served(1_000, "master.m3u8", 200), served(1_200, "playlist-360p.m3u8", 200)],
  reports: reportsFromEventBody("e=ps,sta=s,ts=900\ne=ps,sta=p,ts=1300\ne=e,ec=(\"DECODE\"),ts=9000", 9_100),
  breaks: []
}

const timeline = timelineOf(recording)
metricsOf(recording.requests, timeline)   // { initialStartupTime: 400, startupFrom: "player", playbackStallCount: 0, playingDuration: 7700, failure: "playback", errors: [{ at: 9100, code: "DECODE" }], ... }
findingsOf(recording.requests, timeline, {
  windowMs: FINDINGS_WINDOW_MS,
  toleranceMs: FINDINGS_TOLERANCE_MS,
  frozenMs: FINDINGS_FROZEN_MS,
  format: "hls",
  faults: [],
  breaks: [],
  silenced: []
})
// [{ rule: "error-without-delivery-cause", at: 9100, claimed: "player reported error DECODE", observed: "origin served all 2 requests in the preceding 10000ms successfully" }]
```

The device clock is aligned to the origin's by the smallest `receivedAt - ts`, so give each report the time it arrived. Every finding kind is described in [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

MIT.
