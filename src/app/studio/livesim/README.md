# beeframe/studio/livesim

The optional LIVE step of [beeframe](https://github.com/ahmedrowaihi/beeframe): package a VOD bundle with `beeframe/packager`'s engine and make it behave like a live stream. At any wall-clock instant it gives the HLS media playlists and the dynamic MPD of a sliding window, which segment file each live segment name serves with its time rebased, low-latency parts and preload hints, and from an end time a final window with EXT-X-ENDLIST and an ended MPD.

```sh
npm install beeframe
```

```ts
import { liveAt, liveBytes } from "beeframe/studio/livesim/Live"
import { bundleOf } from "beeframe/studio/livesim/Package"
import { StreamSpec } from "beeframe/spec/media/Spec"
import { decodeOrThrow } from "beeframe/schema/Schema"

const stream = decodeOrThrow(StreamSpec, { renditions: ["720p"], live: { lowLatency: true } })
const bundle = await bundleOf(stream, ["./encoded-720p.mp4"], AbortSignal.timeout(60_000))

const instant = liveAt(bundle, Date.now() / 1000, { lowLatency: true, window: stream.live!.window, endsAt: null })
instant.manifests.get("master.mpd") // <MPD type="dynamic" ...>; also master.m3u8, playlist-1.m3u8, playlist-2.m3u8
const [name, segment] = [...instant.segments][0]!
liveBytes(bundle, name, segment)    // segment-1-44137729.m4s: the bytes of segment-1-23.m4s, its tfdt moved to startsAt
```

Nothing is kept per viewer: the same bundle and instant give the same bytes, so any number of players see one live edge. Times are epoch seconds; the stream starts at `BUNDLE_EPOCH` (2024-01-01) and loops the bundle.

The window is the production origin's. `bundleWindowAt(bundle, now, windowSeconds)` is the bundle on the clock as `beeframe/packager`'s `LiveWindow`: one edge where the newest whole segment of any rendition ends, every track listed by `beeframe/http`'s `listedWindowOf` and `inWindow` (`window` video segments, and the audio segments that overlap them), a segment held after it leaves the playlist for as long as `retainsSegments` (RFC 8216bis 6.2.2) keeps it, and the presentation delay `LIVE_MANIFESTS` advises, none. The manifests are written under `BUNDLE_NAMING` rather than served by `serve`, whose `SERVE_NAMING` the studio's faults, links and runs do not read.

## A bundle

`bundleOf(stream, sources, signal)` in `Package` is the packager's engine looped over every file: one
source per rendition, already encoded at its height with a key frame every `stream.segmentSeconds`
(`beeframe/encoder` makes them), indexed once, and every manifest, init and segment written into memory under
`BUNDLE_NAMING` (`master.m3u8`, `master.mpd`, `playlist-<n>.m3u8`, `init-<n>.m4s`, `segment-<n>-<m>.m4s`; `Bundle`, whose `bundleFileOf` reads a name back). CMAF or
MPEG-TS segments, or one byte-range file per rendition (`byterange-listed`, or `byterange-indexed` through a `sidx`),
demuxed or muxed audio, low-latency parts, ClearKey/Widevine/PlayReady (cenc or cbcs) and FairPlay encryption, and
WebVTT, TTML or CEA-608 captions. The `Bundle` holds each file with its `ETag`, the parts each segment was written
in, ClearKey keys, its `cadence`, and what they were written from: the `index`, its `protection` and the `subtitles` track. Media playlists date their first segment at `BUNDLE_EPOCH`. `stream` is a `BundleSpec`, which a scenario's own stream satisfies, and `Encrypt` is the fixed key ring its DRM is written under.

`mediabunny` is an npm alias to the `@ahmedrowaihi/mediabunny` fork, as in `beeframe/packager`.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

MIT.
