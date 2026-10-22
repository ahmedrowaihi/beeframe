# beeframe/ingest

A [DASH-IF Live Media Ingest](https://dashif.org/Ingest/) **Interface-1** and **HLS** receiver, as a library. A
publisher `PUT`s whole CMAF objects — one init per track, then its segments — or HLS segments and the playlists that
list them, and this keeps each channel's sliding window: which track each object belongs to, what time every segment
covers, which ones have rolled off, and the bytes themselves.

It opens no socket. It takes pushes over the WHATWG fetch contract, `(request: Request) => Promise<Response>`, which
Node, Bun, Deno, a Worker and every fetch-shaped router mount; a queue or a bucket notification hands the service a
path and bytes instead.

```sh
npm install beeframe
```

```ts
import { INGEST_DEFAULTS, receiverOf } from "beeframe/ingest/Ingest"
import { memoryStore } from "beeframe/store/Store"

/** Publishers push to `/<channel>/<track>/<file>`; one process, so the windows live in memory. */
export const receiver = receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })

export const fetch = receiver.fetch
```

`Bun.serve({ fetch })`, `Deno.serve(fetch)` or `export default { fetch }` mounts it. Build it once; it holds nothing
that needs closing. The path it reads starts at the channel: a host taking pushes under a prefix strips it in its own
router.

## Receiving

`receiverOf({ ...INGEST_DEFAULTS, store })` gives `fetch`, `liveSourceOf(channel)`, and `put` and `remove`, the same
receiver called without HTTP, whose promises reject with the error `PUSH_STATUS` names. Reading a body stops when its request is aborted; a push's write, once its channel's lock is
taken, runs to its end whatever becomes of the request, so a compare-and-set is never left half done. `PUT` and `POST` alike take an object at
`<channel>/<track>/<file>` (the protocol states no difference, and ffmpeg posts); a push to
`<channel>/Streams(<track>)` is a whole track down one open request, each object published the moment it is
complete. Neither relies on `Content-Length`, which a chunked request legally lacks. `DELETE` lets an object go.
A push responds `204` (HLS ingest's statuses are [below](#hls-ingest)), or the DASH-IF status a publisher acts on (`PUSH_STATUS`): `403` for a bad path, `412` for a
segment before its init (the publisher resends the init), `415` for media it does not take (an encrypted init among it), `400` for bytes that
do not parse (an init it cannot read for encryption among them, which is never served as clear), `413` for an object past `objectBytes`, `502` when the store fails (the response says only that the window could not be written; `onEvent` hears the detail).
What no response states — a refusal's failure, a defect, clean-up left in the store, a segment listed and not held,
a publisher's drifting timeline — is a `ReceiverEvent` to `onEvent`, which `NO_RECEIVER_EVENTS` ignores. A URL that names no object is `404` and any other method `405`.

## HLS ingest

What MediaLive's HLS output group and ffmpeg's `-f hls -method PUT` push, and what MediaPackage takes as an HLS input:
segments (`.ts`, or `.m4s`/`.mp4` with the init an `EXT-X-MAP` names), media playlists re-`PUT` as they slide, a
master, and a `DELETE` for each expired segment, all under the channel. A segment is held as pushed until a media
playlist lists it — MediaLive pushes several before its first playlist. A media playlist then registers each segment
past the newest its rendition holds: remuxed through mediabunny's segmented CMAF writer into one track per elementary
stream, on the timeline the push stated, and pushed into the window as Interface-1 objects — `<playlist>` for the
video and `<playlist>-audio` for the audio, each numbered by its media sequence, an init only when its bytes change.
`beeframe/packager` serves the channel as it serves a CMAF-pushed one: HLS and DASH over CMAF, or MPEG-TS again.

SCTE-35 rides along as `emsg` in the video segment, so it becomes the window's events as an Interface-1 publisher's
do: the `splice_info_section`s on a TS segment's SCTE-35 PID at their own splice times, `#EXT-OATCLS-SCTE35` verbatim,
a bare `#EXT-X-CUE-OUT`/`#EXT-X-CUE-IN` as the `splice_insert` it stands for, and an `#EXT-X-DATERANGE` carrying
`SCTE35-OUT`/`-CMD`/`-IN` in the segment whose program date time span holds its `START-DATE`.

Timed ID3 rides along too: each PES of a TS segment's elementary stream of stream type 0x15 whose metadata_descriptor
names `ID3 ` (MediaLive's `TimedMetadataPid`, ffmpeg's `timed_id3`) is pushed at its PTS into `<playlist>-id3`, an
event message track of AOM's ID3 scheme as MediaLive's CMAF ingest pushes its `id3` track, so the window's `id3` holds
it and the packager serves it as for a CMAF push: an `emsg` and `InbandEventStream` over CMAF, a timed ID3 PES over TS.

| push | status |
| --- | --- |
| `PUT` of a segment or playlist under a name nothing held | `201` |
| `PUT` replacing one, and a `DELETE` | `204` |
| `DELETE` of a segment or playlist not held | `404` |
| a playlist that does not open with `#EXTM3U`, or MPEG-TS cut short of whole packets | `400` |
| a playlist listing a segment that does not demux, after the rest it lists are taken | `400` |
| a segment neither MPEG-TS nor fragmented MP4 (packed `.aac` among them) | `415` |

A segment listed and not held is heard as `unheld` and left out, as a lost push is, and one that does not demux is left out too. Expiry is the
publisher's: a raw segment stays in the store until its `DELETE`, while the window evicts its own copies by
`windowSeconds`. A publisher whose `Publisher.servesPlaylists` is set (`servedAsPushed`) owns its manifests instead
(Interface-2): every object is kept as pushed and served back under its own name.

H.264 and HEVC from MPEG-TS are copied, never re-encoded, into an `avc1`/`hvc1` sample entry: the fork's writer moves
the Annex B packets' parameter sets and AUDs into it (`parameterSets: "outOfBand"`). MPEG-TS carries no decoder
configuration, so a layered HEVC stream (MV-HEVC) is given an `lhvC` of the parameter sets its bitstream carries above
the base layer (the fork's `lhvcConfigFromBitstream`) and, where its VPS extension declares two views, a `vexu` saying
both eyes are present (`vexuInfoFromVpsExtension`): which is the hero eye, the baseline and the projection come from the
camera and are left unstated. An init that states its own `vexu` or `hfov` keeps them. The track's `views` and `projection` are read from that init, so the origin serves it
`REQ-VIDEO-LAYOUT="CH-STEREO"`. Known edges: only the primary
video and primary audio of a segment are taken; and a publisher that restarts its media
sequence below the newest the window holds is not registered again until it passes it.

**Who may push is the host's.** The receiver checks no credential: the host's router does, in front of `fetch`.
A publisher that can only be given a URL — MediaLive's CMAF output group has no credential field — carries a
token as a path segment, which the router checks and strips as it strips a prefix.

## The service

| method | does |
| --- | --- |
| `put(path, bytes, quality)` | registers one pushed object, `quality` the MQCS score the push stated (which `pipelineChoice` weighs) or `null`: an init describes its track (codecs, size, language, colour and Dolby Vision, channels and sample rate), and one stating other facts than a track holding segments opens its next identity, a segment joins the window, an HLS media playlist registers what it lists; `created` where an HLS name held nothing |
| `remove(path)` | forgets one object, as a publisher's `DELETE` requests |
| `liveSourceOf(channel)` | the channel as a reader is served it: its window, folded within `windowRefreshSeconds` or from the log as it stands, and each held object's bytes |
| `fetch(request)` | the same over the fetch contract |

`Path.ts`, `Window.ts` and `Live.ts` are pure. `pathOf` reads `<channel>/<track>/<file>` and the CMAF extension that
names what the file carries (`.cmfv`, `.cmfa`, `.cmft`, `.cmfm`); `Window.ts` appends, evicts and measures, and almost
all of it is `@internal` — one function reads a window back.

## Reading the window back

A window's `listed(listing)` is the channel a manifest is written from: the playable renditions with each segment's
number, start and duration, the live edge a `dynamic` MPD states, the segment a publisher is still writing with its
parts and preload hint, and where every object's bytes are held. A caller never combines the measuring functions
itself.

```ts
import type { Receiver } from "beeframe/ingest/Ingest"

/** The last 30 seconds of the channel, or `undefined` while nothing whole has arrived. */
const channel = async (receiver: Receiver) =>
  (await receiver.liveSourceOf("ch1").window()).listed({ seconds: 30, within: null })
```

## What it gets right

- **Durations come from decode-time deltas.** A single live fragment states where it starts, not how long it lasts, so
  reading a duration from it returns its base-relative start instead. Each segment's length is the next segment's
  `tfdt` less its own, over the track's timescale — and the newest segment, which has no successor yet, repeats the last
  measured one.
- **The timescale comes from the init.** It is read out of the `mdhd` of the pushed init segment, not derived from a
  decode time and a duration, which is only as good as the duration it divides by.
- **A track's identity never changes.** Its codecs, timescale, size, colour, Dolby Vision, channels and sample rate
  are read from each init as it is pushed. An init stating others than a track holding segments opens the track's
  next identity (`identity` 2, 3, …, `opensAt` its first segment's number) under the same track id, and closes the
  one before, which keeps its init and segments as they were and ends at the last one it holds. Numbering, the
  discontinuity sequence and one window's depth run on across both; the closed identity leaves with its last segment,
  and its init with it. `liveSourceOf` serves the identities as one rendition: each segment under its own identity's
  init (`period.init`) and facts (`earlier`), so the origin opens a DASH Period and an HLS discontinuity at the change.
  An init stating the same facts replaces the one before in place. [Why](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md).
- **Each init is kept under its push.** A pushed init is stored at `<object key>%<unique id>` (`%` is refused in a path, so
  no pushed name equals it) and the track's `initStoredAt` names it, while `initKey` stays the object name. Bytes at a
  key never change, so a window recorded against one init is never read with another's bytes. The superseded init is
  deleted only once the record naming the new one lands; a record that never lands deletes the new bytes.
- **Timed metadata is not playable.** A publisher pushes id3 and SCTE-35 carriage tracks (`.cmfm`) alongside the media.
  They are left out of both HLS and DASH: a manifest that maps every pushed track will otherwise offer a metadata
  track where the video should be. What they carry is read: each `emib` (ISO/IEC 23001-18) at the time of the sample
  that holds it, an SCTE-35 one among the index's `events` and an ID3 one in its `id3`, which the packager passes
  through in the media segments.
- **A WebVTT or TTML text track is offered beside the media.** A `.cmft` track whose init holds a `wvtt` sample entry
  (ISO/IEC 14496-30) is kind `text`, codecs `wvtt`; one holding a `stpp` entry is codecs `stpp.ttml.im1t` where the
  init states CMAF's `im1t` brand, `stpp.ttml.etd1` where the entry's `namespace` or `schema_location` lists an EBU-TT
  one (`urn:ebu:tt:`), and plain `stpp` otherwise. Either is in the language its `mdhd` states, and is held, slid and written
  against the window's version as every other track is. `liveSourceOf` lists it in the index's `text`, never among
  its `renditions`, so it is no rung of the ladder, never decides the window's depth or its end, and a channel of
  text alone offers nothing. Any other text track is held and not offered.
- **The media sequence is the evicted count.** What has rolled off the front of the window is exactly what a player's
  `#EXT-X-MEDIA-SEQUENCE` states, so a reload picks up where the last one left off.
- **A path cannot escape its channel.** Percent escapes are resolved first, and an empty, traversing or
  separator-carrying part is refused rather than normalised, so a `PUT` can never write outside the store root.
- **A push that was accepted is held.** The window is one document, so two receivers over one shared store could
  each read it, each append their own segment, and let the later write drop the other's — a segment in the store,
  in no manifest, for good. The window is written on the version it was read at, so a receiver that lost a race
  is told so and applies its push to what is there now; a push that cannot land after `windowAttempts`
  attempts fails rather than going quiet. One push at a time touches a channel, and a channel waits only on itself.
- **An object name is not an identity.** A publisher reuses names, and an evicted object's bytes are dropped, so
  the same name can carry different media of the same length. Each channel counts its pushes and stamps every
  object with the count that wrote it, which is what a validator downstream can follow.

A push that lands out of order, or far later than the ones before it, marks the segment that follows the break — which
is what becomes an `EXT-X-DISCONTINUITY` in a playlist and a gap in a DASH timeline.

A segment whose `styp` carries the `lmsg` brand is its track's last, as the protocol has a publisher end a stream.
Once every playable track's newest segment is one, the channel's live edge states `minimumUpdatePeriod: null`: the
origin's media playlists gain `EXT-X-ENDLIST` and its MPD `@mediaPresentationDuration` without
`@minimumUpdatePeriod`, over the window as it stands. A new init and segment on the track reopen it.

A publisher that reconnects on a new timeline is taken under new object names, and refused under names the window
still holds with other bytes. Its new timeline is a new Period, placed on the wall clock it arrived on and never
over the old one, which stays listed behind a discontinuity until it leaves the window; a track whose own jump has
not arrived yet holds the new Period back for every track. `jumpSeconds` is how far past a track's newest segment
the next may start and still continue its timeline, on top of however long the publisher was silent: an encoder that
could not reach the origin and resumes at the live edge on the same clock, as MediaLive does after an outage, leaves a
hole in its timeline rather than starting a new one: an `EXT-X-DISCONTINUITY` dated by `EXT-X-PROGRAM-DATE-TIME`, and a
DASH Period opening where the media resumes, keeping the timeline's own times rather than the wall clock it arrived on.

A channel may have several publishers. `publisherOf` is the deployment's rule from the channel name a push carries to
the channel it publishes and the pipeline that pushed it, so a MediaLive `STANDARD` channel's two destinations land on
one channel:

```ts
const receiver = receiverOf({
  ...INGEST_DEFAULTS,
  store: memoryStore(),
  publisherOf: (pushed) => {
    const [channel, pipeline] = pushed.split("~")
    return pipeline === undefined ? ownChannel(pushed) : { channel: channel!, pipeline, servesPlaylists: false }
  }
})
```

The channel serves the first pipeline to describe a track and holds every other pipeline's pushes of it in standby.
Once the serving pipeline has delivered nothing for `failoverSegments` of its own segments, the next segment another
pipeline pushes past the served newest is served, with any it held before it, and the track is that pipeline's until it
stops in turn: a pipeline that comes back is not switched back to. Epoch-locked pipelines number the same media the
same, so the switch keeps the numbering, the timeline and the Period.

Per segment, the channel also weighs each pipeline's copy by the media quality confidence score (MQCS, 0 to 100) its
publisher stated: MediaLive sends one in a `CMSD-Static` header on every CMAF push, under `com.amazonaws-mqcs`, the key
MediaPackage states it under to a CDN. `pipelineChoice(served, other)` is the deployment's rule; the default,
`higherQuality`, serves `other`'s copy where both stated a score and `other`'s is higher, as MediaPackage's MQCS input
selection does, and keeps the served copy on a tie. A copy that wins takes the served segment's slot — its number, its
Period and its placement — whichever pipeline pushed first. A rule that prefers an input on a tie, as MediaPackage's
preferred input does, is one line:

```ts
const pipelineChoice: PipelineChoice = (served, other) =>
  higherQuality(served, other) || (served.quality === other.quality && other.pipeline === "1")
```

Copies decode under the served pipeline's init, which epoch-locked MediaLive pipelines push byte for byte the same.

## State

Everything goes through [`beeframe/store`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/store#readme)'s `Store`, memory by default:

- `ingest/<channel>/<track>/<file>`: one pushed object's bytes, dropped when it leaves the window;
- `ingest-window/<channel>/r/<n>`: push `n`'s record, created `absent`, so two receivers cannot both take one number;
- `ingest-window/<channel>/snapshot`: the window folded up to a push — its tracks, what each has evicted, and the count
  of every push the channel has taken — and `ingest-window/<channel>/at`, the highest push compaction has folded, whose
  records it removes.

The receiver owns those two prefixes and relies on nothing of a `Store` beyond the port's contract: a removed record's
number is absent again, which `at` accounts for, and a listing's order is its own to sort. A snapshot or a record that
does not decode fails the read; a removal or a compaction that fails after its push landed is logged with its cause and
the push still succeeds, since what it leaves is named by no window.

Give it the bucket's, [`beeframe/store/BucketStore`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/store#over-a-bucket), or your own implementation of the port's four methods, and the window survives a restart and is shared.

## Options

`receiverOf` and `receiverOf` take `IngestOptions`; `INGEST_DEFAULTS` holds a value for each, and a host
overrides what it decides: `receiverOf({ ...INGEST_DEFAULTS, windowSeconds: 2 * 60, store })`.

| option | default | meaning |
| --- | --- | --- |
| `objectBytes` | `268435456` | bytes one pushed object may come to, in a request of its own or cut from a track's body; past it the push is refused with `413`. An event message past 4096 bytes is dropped from the window |
| `windowSeconds` | `20` | how far back a channel's window reaches per track; the oldest is evicted past it |
| `windowBytes` | `268435456` | bytes that window may come to per track, whatever its span |
| `publisherOf` | `ownChannel` | the channel a pushed channel name publishes, and which of its pipelines pushed it; `ownChannel` makes every name a channel with one publisher whose HLS is re-packaged, `servedAsPushed` one whose HLS playlists are served as pushed |
| `pipelineChoice` | `higherQuality` | which pipeline's copy of one segment the channel serves where two pushed the same media, from the score each push's `CMSD-Static` stated under `com.amazonaws-mqcs` (`qualityOf`); see below |
| `failoverSegments` | `3` | segments of its own length a channel's serving pipeline may deliver nothing for before another pipeline is served |
| `jumpSeconds` | `10` | how far past where a track's newest segment ends the next may start, beyond the seconds its publisher was silent, and still continue its timeline; further, or at or before the newest, opens a new Period |
| `gapRatio` | `1.5` | how late a push may land, as a multiple of the cadence before it, before a discontinuity and a gap are announced (a gap is what `endpointErrors.incomplete` refuses); a publisher with jittery output wants a wider one |
| `windowAttempts` | `20` | how often a push re-applies itself after losing a race to another writer before the publisher is told it could not land |
| `windowRefreshSeconds` | `0.5` | how stale an ordinary read of a channel's window may be; a blocking reload reads the log through and is never behind |
| `compactEvery` | `50` | pushes a channel's log takes before it is folded into a snapshot, which bounds what a cold reader folds |
| `tracked` | `256` | channels' and tracks' bookkeeping one process keeps — the per-channel lock, init bytes read once per init, and which tracks it has probed; nothing says a channel is finished, so this is bounded by count |
| `trackBehindBy` | `Infinity` | pushes a channel may take without a track before a reader stops offering that track; `Infinity` never withdraws one |
| `clock` | `SYSTEM_CLOCK` | what every push, failover and refresh is timed by: `beeframe/gen`'s `Clock`, a test's `testClock` |
| `onEvent` | `NO_RECEIVER_EVENTS` | hears each `ReceiverEvent`: a refusal, a defect, clean-up left behind, a listed segment not held, a drifting timeline |

`liveSourceOf(channel)` is the channel as a reader is served it: its
window (`window()`, at most `windowRefreshSeconds` old, and `latestWindow()`, which a held reload polls), its
objects' bytes, and what a publisher packaged itself. [`beeframe/packager`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/packager#readme)
takes it as a stream's `live` source — `{ live: receiver.liveSourceOf(id), manifests: LIVE_MANIFESTS }` — and serves
HLS and DASH built per request through the same request handling a finished stream takes, so DRM, rendition filters
and caching work the same way live. Neither folder imports the other: a process that only serves builds this over
the same `Store` and never receives a push.

Docs: [the production origin](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md).

MIT.
