# beeframe/studio/manifest

Make HLS playlists and DASH MPDs misbehave on purpose: stale reloads, sequence shifts, EXTINF drift, a dropped or gapped segment, a missing or early `EXT-X-ENDLIST`, and SCTE-35 sections served with a wrong `CRC_32` or a wrapped `pts_time`. Pure functions over text, no I/O; this is the Chaos Monkey half of [beeframe](https://github.com/ahmedrowaihi/beeframe), and it stands on [`beeframe/breaks`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/breaks), which reads the playlists and splices the ads. `Paths` is a run's ad URL space (`AD_PATH`, `INTERSTITIAL_PATH`, `ASSET_LIST`, `adFileOf`), `Clips` matches a generated clip's renditions to the upstream's through an `AdAsset` and widens a master's `CODECS` for them (`withClipCodecs`), and `Ttl` says how long a fetched playlist is cached (`ttlMsOf`, `MASTER_TTL_MS`).

```sh
npm install beeframe
```

```ts
import { kindOf } from "beeframe/breaks/Hls"
import { linksOf } from "beeframe/studio/manifest/Links"
import { NOTHING_HELD } from "beeframe/studio/manifest/Held"
import { faultPlaylist } from "beeframe/studio/manifest/HlsFaults"
import { Fault } from "beeframe/spec/media/Spec"
import { array, decodeOrThrow } from "beeframe/schema/Schema"

const upstream = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:2,\ns-100.m4s\n#EXTINF:2,\ns-101.m4s\n"

kindOf(upstream) // "hls"

const links = linksOf({
  prefix: "/play/run_1",
  localOf: (url, playlist) => ({ key: url.pathname, base: url.origin, path: url.pathname, playlist }),
  known: () => false
})
const local = links.hls(upstream, new URL("https://cdn.example/live/video.m3u8"))
const faults = decodeOrThrow(array(Fault), [{ kind: "extinf", segment: 2, factor: 2 }])

faultPlaylist({ text: local, faults, tracks: ["video"], msn0: { video: 100 }, held: NOTHING_HELD, now: Date.now(), key: "video" }).text
// ...#EXTINF:2,\n/play/run_1/live/s-100.m4s\n#EXTINF:4,\n/play/run_1/live/s-101.m4s\n
```

`faultPlaylist` returns the faults that fired and the `held` state to pass to the next load of that playlist, so a stale or ended copy is served again until its fault lets go. `faultMpd` does the same for an MPD, and takes the break state of `MpdStitch` as `stitching`, so Periods are split around each break before the faults land. `mpdRefusals` says why a playlist fault cannot be expressed in a given MPD — an MPD has no per-segment gap marker, a static one is never reloaded — which a caller reports before a run starts rather than serving something that proves nothing; an MPD that is malformed fails with mediabunny's `MalformedInputError` instead, since that is the upstream's fault and not the scenario's. `hlsRefusals` says the same for HLS, from the media playlist of each track a fault names: a VOD playlist is never reloaded.

`Links` rewrites every link of a relayed copy to `<prefix>~<key>/<file>` and lists what that copy lets the player fetch, so a later request resolves back to its upstream URL; `MpdWalk` does the same for an MPD's BaseURLs and templates, and reads what each Representation lists. `MpdStitch` splices ad Periods into an upstream MPD around each break, and `StitchClock` is the run's timeline every track's breaks are pinned on. `Segments` numbers a run's segments across reloads, renditions and DASH templates, so a request for a file is attributed to segment n of its track.

`Scte35` reads the scenario's SCTE-35 faults as the `CueFlaws` a break's sections are written with — `flawedMediaPlaylist` and `flawedSectionsOf` are `beeframe/breaks`' stitch and sections with those flaws, which only this folder can ask for — and `GeneratedClips` turns an upstream's renditions into the ad clips a scenario generates: the nearest codec family, a rung per height the upstream actually stated, and the segment length nearest its median.

Every bound a deployment owns is a required argument, never an optional one with a fallback: `faultMpd` takes `horizon`, `listedMax` and `templatesKept`, whose defaults are `beeframe/breaks`' `HORIZON` and `MpdWalk`'s `LISTED_MAX` and `TEMPLATES_KEPT`. `beeframe/studio/core` reads each from its own environment.

Faults are the testing tool's alone: a production origin imports `beeframe/breaks` for its ads and never this folder, which `tools/conformance/Packages.test.ts` holds it to.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

## What is public

What a consumer may rely on is every name not tagged `/** @internal */`. The tagged ones are helpers
that cross files inside the folder; they may change or disappear in a patch release.

`tools/conformance/Packages.test.ts` enforces both halves of that, so the tag is a boundary rather than
a note. A folder that imports a name another one documents as internal fails the build — and so does a
public signature that states an internal name, because a type you are given but told not to rely on is
not a surface: you could pass an object literal to it and never be able to declare a variable for it,
write a function returning one, or catch the error by name.

MIT.
