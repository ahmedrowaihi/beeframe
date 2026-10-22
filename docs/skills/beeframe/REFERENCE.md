# beeframe reference

- [Player knobs](#player-knobs): shaka-player, Media3, AVPlayer
- [Playlist faults](#playlist-faults): what each proxy-only playlist fault tests
- [Ad stitching](#ad-stitching): proxied and generated streams
- [Time-bounded live](#time-bounded-live): a generated live stream that ends
- [the API](#the-api): every call, with curl

## Player knobs

Change one per run. Every value below is quoted from the linked source; where a default is not
documented, none is given.

### shaka-player 5.2.10 (web)

From [`externs/shaka/player.js`](https://github.com/shaka-project/shaka-player/blob/v5.2.10/externs/shaka/player.js),
[`lib/util/player_configuration.js`](https://github.com/shaka-project/shaka-player/blob/v5.2.10/lib/util/player_configuration.js)
and [`lib/net/backoff.js`](https://github.com/shaka-project/shaka-player/blob/v5.2.10/lib/net/backoff.js).
The [hosted API docs](https://shaka-project.github.io/shaka-player/docs/api/shaka.extern.html)
follow the latest release and list different retry defaults: read the externs of the version the
repo ships.

| setting | documented meaning | 5.2.10 default | fault to test |
| --- | --- | --- | --- |
| `streaming.retryParameters.maxAttempts` | maximum times a segment request is attempted; 1 means no retries | 2 | `status`, `truncate` |
| `streaming.retryParameters.baseDelay` | delay before the first retry, ms | 1000 | `status` |
| `streaming.retryParameters.backoffFactor` | multiplier for successive retry delays | 2 | `status` |
| `streaming.retryParameters.fuzzFactor` | max fuzz per delay; 0.5 is ±50% | 0.5 | `status` |
| `streaming.retryParameters.timeout` | request timeout, ms; 0 unlimited | 30000 | `delay` |
| `streaming.retryParameters.stallTimeout` | request stall timeout, ms; 0 unlimited | 5000 | `delay` |
| `streaming.retryParameters.connectionTimeout` | connection timeout, ms; 0 unlimited | 10000 | `delay` |
| `streaming.bufferingGoal` | seconds buffered ahead of the playhead; must be ≥ `rebufferingGoal` | 10 | `delay` |
| `streaming.rebufferingGoal` | minimum seconds buffered before playback starts or resumes after buffering | 0 | `delay` |
| `streaming.lowLatencyMode` | low-latency mode; on streams that support it, changes other defaults | `true` | `live.lowLatency` |

On a low-latency stream with `lowLatencyMode` on, 5.2.10 applies `createDefaultForLL`:
`inaccurateManifestTolerance: 0`, `segmentPrefetchLimit: 2`, `updateIntervalSeconds: 0.1`,
`maxDisabledTime: 1`, and `retryParameters.baseDelay: 100` for streaming, manifest and DRM.

```js
player.configure({
  streaming: { retryParameters: { maxAttempts: 4 }, bufferingGoal: 20, rebufferingGoal: 2 },
});
```

### Media3 ExoPlayer (Android)

From the androidx/media `release` branch:
[`DefaultLoadControl.java`](https://github.com/androidx/media/blob/release/libraries/exoplayer/src/main/java/androidx/media3/exoplayer/DefaultLoadControl.java),
[`DefaultLoadErrorHandlingPolicy.java`](https://github.com/androidx/media/blob/release/libraries/exoplayer/src/main/java/androidx/media3/exoplayer/upstream/DefaultLoadErrorHandlingPolicy.java),
[`DefaultMediaSourceFactory.java`](https://github.com/androidx/media/blob/release/libraries/exoplayer/src/main/java/androidx/media3/exoplayer/source/DefaultMediaSourceFactory.java),
[`ExoPlayer.java`](https://github.com/androidx/media/blob/release/libraries/exoplayer/src/main/java/androidx/media3/exoplayer/ExoPlayer.java).
All are `@UnstableApi`.

`DefaultLoadControl.Builder().setBufferDurationsMs(minBufferMs, maxBufferMs, bufferForPlaybackMs, bufferForPlaybackAfterRebufferMs)`,
fault to test: `delay`.

| parameter | documented meaning | default |
| --- | --- | --- |
| `minBufferMs` | minimum media the player tries to keep buffered at all times | 50000 |
| `maxBufferMs` | maximum media the player tries to buffer | 50000 |
| `bufferForPlaybackMs` | buffered media needed to start or resume after a user action such as a seek | 1000 |
| `bufferForPlaybackAfterRebufferMs` | buffered media needed to resume after a rebuffer (buffer depletion) | 2000 |

`DefaultLoadErrorHandlingPolicy(minimumLoadableRetryCount)`, fault to test: `status`, `truncate`.

- Retries before propagating the error: `DEFAULT_MIN_LOADABLE_RETRY_COUNT = 3` (6 for progressive live).
- Retry delay: `min((errorCount - 1) * 1000, 5000)` ms.
- Not retried: `ParserException`, `FileNotFoundException`, `CleartextNotPermittedException`,
  `UnexpectedLoaderException`, and `DataSourceException` with `ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE`.
- HTTP 403, 404, 410, 416, 500 and 503 fall back to another track (excluded 60 s) or location
  (5 min) when one is available.

```kotlin
val player = ExoPlayer.Builder(context)
    .setLoadControl(DefaultLoadControl.Builder().setBufferDurationsMs(50_000, 50_000, 2_500, 5_000).build())
    .setMediaSourceFactory(
        DefaultMediaSourceFactory(context)
            .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(6))
            .setCmcdConfigurationFactory(CmcdConfiguration.Factory.DEFAULT)
    )
    .build()
```

CMCD ([CMCD | Android media](https://developer.android.com/media/media3/exoplayer/cmcd)):
`setCmcdConfigurationFactory(CmcdConfiguration.Factory.DEFAULT)` sends CMCD as HTTP headers,
for DASH, HLS and SmoothStreaming only. It adds `bl`/`br` per request; play states need the
listener in beeframe's `docs/integrate-a-player.md`.

### AVPlayer (iOS, tvOS)

| setting | documented meaning | fault to test |
| --- | --- | --- |
| [`AVPlayerItem.preferredForwardBufferDuration`](https://developer.apple.com/documentation/avfoundation/avplayeritem/preferredforwardbufferduration) (`TimeInterval`, seconds; iOS/tvOS 10) | buffer ahead of the playhead. 0 lets the player choose; low values raise the chance of stalls, high values raise resource use | `delay` |
| [`AVPlayer.automaticallyWaitsToMinimizeStalling`](https://developer.apple.com/documentation/avfoundation/avplayer/automaticallywaitstominimizestalling) (`Bool`; iOS/tvOS 10) | when true, going from paused to playing waits (`timeControlStatus` `waitingToPlayAtSpecifiedRate`) until a stall is unlikely, and playback resumes on its own after the buffer runs out | `delay` |

```swift
item.preferredForwardBufferDuration = 10
player.automaticallyWaitsToMinimizeStalling = true
```

No AVPlayer retry setting was verified. AVPlayer sends no play states, so its metrics stay
`null`: compare `counts` and `notable` requests instead.

## Stream shape

| field | values (default) | rule it follows |
| --- | --- | --- |
| `segmentSeconds` | `1`, `2`, `4`, `6` (`2`), VOD and live | also the key-frame interval, so every segment opens on a key frame (RFC 8216bis B.1, Apple HLS Authoring 7.4); `EXT-X-TARGETDURATION` is the length (RFC 8216bis 4.4.3.1), also where 23.976 or 29.97 fps segments run 4.004 s |
| `live.window` | 3-30 (`6`) | segments per live playlist and the MPD's `timeShiftBufferDepth`: Apple HLS Authoring 8.11 wants at least 6, RFC 8216bis 6.2.2 at least three target durations. Under 6 is accepted |
| `live.partSeconds` | `0.5`, `1` (`0.5`), only with `lowLatency` | LL-HLS `PART-TARGET` in every rendition and refresh, no part longer, with `PART-HOLD-BACK` three of it (Apple HLS Authoring 14.3, RFC 8216bis 4.4.3.8); LL-DASH chunks, `availabilityTimeOffset` = segment − part (DASH-IF Low-Latency Modes 9.X.4.5 (5a)) |

The LL-DASH `Latency@target` is 2 × segment + 3 × part, so the longest segment stays under half of it (DASH-IF Low-Latency
Modes 9.X.4.5 (7a)): 5.5 s at the defaults, 15 s at `segmentSeconds: 6, partSeconds: 1`. A blocking reload not servable
within three target durations is 503 (RFC 8216bis 6.2.5.2).

Refused at create: `part-must-be-shorter-than-segment` (`lowLatency` with `partSeconds` at least `segmentSeconds`) and
`live-duration-under-three-segments` (`duration` under 3 × `segmentSeconds`, RFC 8216bis 6.2.2).

## Playlist faults

Proxy only (`"stream": { "kind": "proxy", ... }`), except `missing-segment`, which changes no playlist and so plays on
a generated stream too; a generated stream with any of the others is refused at decode (400). Sections are RFC
8216bis (draft-pantos-hls-rfc8216bis-17).

A run's segment numbering, break pins, frozen and ended playlists live in the origin's memory. Restarting the origin
loses them: segment n counts again from the next load, breaks move and a frozen playlist thaws. Start it with
`RUN_STATE=disk` to keep them across restarts.

| fault | player behaviour it tests | section |
| --- | --- | --- |
| `{ "kind": "drop-segment", "segment": 3 }` | later segments inherit shifted sequence numbers: does the player halt, skip or play a hole? | 6.3.4 same URI per number, 6.2.2 |
| `{ "kind": "gap", "segment": 3 }` | skips an `EXT-X-GAP` segment without loading it, and bridges it without stalling | 4.4.4.7, 6.2.1 |
| `{ "kind": "missing-segment", "segment": 3 }` | retry, skip-ahead and fatal-error policy on a listed segment that is gone; compare with the `gap` run | 6.2.1 |
| `{ "kind": "stale-playlist", "segment": 3, "seconds": 5 }` | reload cadence (half a target duration after an unchanged reload) and stale detection after 1.5 target durations; try `seconds` under and over 1.5 x target. Refused at create on a VOD playlist (`EXT-X-ENDLIST`), which is never reloaded | 6.3.4, 6.2.1 |
| `{ "kind": "sequence-shift", "segment": 3, "by": 3 }` | picks the next segment by number alone, so a jump skips `by` segments; `by` < 0 rewinds, which MUST NOT happen | 6.3.5, 6.2.2 |
| `{ "kind": "hide-discontinuity" }` | a timestamp or format change with no signal: buffered-range holes, A/V desync, a stall | 4.4.4.3 |
| `{ "kind": "extinf", "factor": 1.5 }` | timeline and media drift, seek accuracy, live-edge distance, buffer goals | 4.4.4.1, 4.4.3.1 |
| `{ "kind": "endlist-early", "segment": 10 }` | the live-to-VOD end: does playback end cleanly, and does reloading stop? | 4.4.3.4, 6.3.4 |
| `{ "kind": "endlist-remove" }` | an ended stream that never says so: endless reloads, no `ended` | 6.2.1 |

A proxied playlist's segment, map, part and playlist URIs point under the run, and the run serves only what one of
its playlists listed. A freeze or an early end holds the whole track: a variant first loaded during a freeze is cut
where the track froze, and every variant ends at the same segment. Key URIs, `EXT-X-CONTENT-STEERING` `SERVER-URI` and
interstitial `X-ASSET-URI`/`X-ASSET-LIST` stay upstream, made absolute: a steering manifest names upstream pathways and
an interstitial is another stream, so neither is proxied or faulted. A proxy URL with `user:pass@` is refused; send
credentials in `stream.headers`.

Against a DASH upstream the same faults edit the MPD. Segment n counts, by start time, from the oldest segment
the run's first MPD load listed, continuing across Periods. Segment faults address each track's main AdaptationSet:
the first that is not trick mode (`EssentialProperty` `http://dashif.org/guidelines/trickmode`), preferring
`Role` main; other AdaptationSets are served but never faulted.
A fault the MPD cannot express is refused at create with the reason. Sections are the DASH-IF
Timing Model (TM, https://dashif.org/Guidelines-TimingModel/) and DASH-IF IOP v4.3 (IOP); both cite
ISO/IEC 23009-1, which was not read.

| fault | MPD edit | player behaviour it tests | section |
| --- | --- | --- | --- |
| `drop-segment` | removes the `S` from every `$Time$` SegmentTimeline of the track; later entries keep `@t`, leaving a hole. Refused for `$Number$`, where a hole renumbers every later segment | bridging a timeline hole without stalling: TM forbids gaps, IOP expects clients to handle them | TM 9.2, IOP 4.6.3 |
| `missing-segment` | none; the listed segment returns 404 | retry, skip-ahead and fatal-error policy on a listed segment that is missing | TM 9.2, TM 14 |
| `gap` | refused: DASH has no per-segment gap marker | | |
| `stale-playlist` | the same MPD bytes, `@publishTime` included, for `seconds`. Refused for a static MPD, a dynamic one without `@minimumUpdatePeriod`, or one whose `@minimumUpdatePeriod` is longer than `seconds` (BBC LL-DASH sends `P1D`): the player would not reload during the freeze | refetching while an unchanged MPD extends its own validity | TM 13.6.1, TM 13.7 |
| `sequence-shift` | `@startNumber += by` on the track's `$Number$` templates; refused for `$Time$` only | numbers that do not continue across updates: the player fetches the wrong or missing segments | TM 18.3, IOP 4.4.3.3 |
| `extinf` | `S@d × factor` for segment n (or all); the next entry keeps `@t`. Refused without a SegmentTimeline | timeline and media drift, seek accuracy, buffer goals | TM 11, TM 18.3 |
| `endlist-early` | `@minimumUpdatePeriod` removed and `@mediaPresentationDuration` set to the end of segment n from the first Period's start, the timeline cut after it; `type` and the availability timeline stay, since a static MPD of a live window would start at 0; held for the run | the end of a live stream: does playback end cleanly, and does MPD refetching stop? | TM 13.6.1, IOP 4.4.3.1, IOP 4.6.4 |
| `endlist-remove`, `hide-discontinuity` | refused | | |

A proxied MPD's top BaseURLs, templates, SegmentURLs and `Location` point under the run; BaseURLs below the top
stay relative, so each alternative still resolves on its own. `PatchLocation` is removed: the run serves whole MPDs.
Periods, EventStreams and unknown elements pass through. ContentProtection license URLs, UTCTiming, `xlink:href`,
`ContentSteering` and the `urn:mpeg:dash:chaining:2016` and `urn:mpeg:dash:fallback:2016` properties stay upstream,
made absolute: licence requests carry the player's entitlement, a clock read through the proxy would add its own
latency to the offset (TM 13.1), and the rest lead out of this MPD. An upstream MPD that stops parsing is served 502.

## Ad stitching

`"stitches": [{ "at": 20, "duration": 10, "every": 60, "clip": null, "timestamps": "reset", "signal": "none" }]` on a
proxied HLS stream (DASH: [below](#dash); generated streams: [below](#generated-streams)). A break replaces the fewest upstream segments whose EXTINFs cover `duration`. Each slot serves the
clip segments (with `styp` and `sidx` stripped, several concatenated when a slot is longer) whose running end lands
nearest the slot's end. The break is pinned per track, once per run, at the first segment starting at or after its
time. Slots keep upstream's sequence numbers, so `segment` n in a fault hits a slot as the upstream segment it replaced.
Sections are RFC 8216bis (draft-pantos-hls-rfc8216bis-17).

| tag | where | section |
| --- | --- | --- |
| `EXT-X-DISCONTINUITY` | before the first slot and before the return segment, in both timestamp modes (the return point shifts either way) | 4.4.4.3, 6.3.3 |
| `EXT-X-MAP` | the clip's init before the first slot, and before the first listed slot when the window starts mid-break; upstream's map in effect at the return | 4.4.4.5 |
| `EXTINF` | per slot, the clip pieces' sum, never rounding above `EXT-X-TARGETDURATION` | 4.4.4.1, 4.4.3.1 |
| `EXT-X-PROGRAM-DATE-TIME` | on every slot and at the return, from the nearest upstream date plus EXTINFs; only when upstream sends a date (generated HLS always does) | 4.4.4.6, 6.2.1 |
| `EXT-X-DISCONTINUITY-SEQUENCE` | upstream's value plus one per stitch DISCONTINUITY that slid out of the window | 4.4.3.3, 6.2.2 |
| `EXT-X-DATERANGE` (`signal: "daterange"`) | `ID="cb-<stitch>.<k>"`, `CLASS="com.beeframe.ad"`, `START-DATE` and `PLANNED-DURATION` before the first slot; at the return a second tag with the same ID and `START-DATE` and the actual `DURATION`. Values never change, IDs are never reused, and both stay while the range maps into the window. With `signal: "scte35"` the first also carries `SCTE35-OUT=0x…` and the second `SCTE35-IN=0x…`; a break whose splice time is not read yet has no DATERANGE on that load, so no attribute of an ID ever changes | 4.4.5.1, 4.4.5.1.1, 6.2.1 |
| `EXT-X-CUE-OUT:<duration>`, `EXT-X-CUE-IN` (`signal: "scte35"`) | right before the first slot's `EXTINF`, and before the return's `EXTINF`; not RFC tags, sent as USP, AWS Elemental and Google DAI do | |

- `timestamps: "reset"` starts the clip at 0; `continuous` reads the replaced segment's first `tfdt` with one Range
  request per break and playlist, and rebases each piece in the clip's own timescale.
- `signal: "scte35"`: see [SCTE-35](#scte-35).
- **Clips** (`scenario.clips[].streams`): with `clip: null`, one generated clip per video codec family the upstream
  carries (avc1, hvc1, av01), each rendition playing its own family at the nearest height, and AAC audio playing the
  clip's AAC. A rendition with no generated family (VP9 video; Opus, AC-3 or FLAC audio) is left as upstream sent it and
  listed in `scenario.clips[].skipped`; with every rendition skipped the scenario is refused. A given `clip` plays in
  every rendition.
- **Clip segments**: a proxied clip is built with the `segmentSeconds` (1, 2, 4 or 6) nearest the upstream's median
  EXTINF, or DASH segment duration, that no `EXT-X-TARGETDURATION` is shorter than, and `scenario.clips[].streams` reports
  it: USP's 1.92 s gives 2, a 4 s upstream 4, a 6 s upstream 6. A generated stream's clip keeps the stream's own.
- **CODECS**: a variant's `CODECS` gains each clip codec in a family it already lists (§4.4.6.2), so `avc1.42c01f`
  gains `avc1.64001f`. A codec of another family is never added: Shaka takes a stream's codec from the whole list,
  and an Opus variant that also listed `mp4a.40.2` failed its own segments with 3014.
- **Mismatches** (`scenario.clips[].mismatches`) compare each upstream rendition with the clip rendition it plays during
  a break. Profile and level come from `CODECS`, resolution and frame rate from the master, timescale and channels from
  the init segments. A mismatch is not refused: it is what decoder re-initialisation at the DISCONTINUITY is tested against.
- Break times sit on one timeline per run; each track's first load joins it by `EXT-X-PROGRAM-DATE-TIME`, else by
  another track listing the same media sequence numbers, else by the wall clock. Tracks numbered apart without dates
  can cut up to a segment apart. Every rendition shares each break's DATERANGE values. A break due at or inside
  another's return, or due while the player was not reloading, is skipped.
- Refused at create with `422`: MPEG-TS (no `EXT-X-MAP`), `EXT-X-BYTERANGE`, `EXT-X-SESSION-KEY`
  encryption, LL-HLS, `every` on VOD, an `every` that puts more than 32 breaks in the live window (the media
  playlist's EXTINFs at create), since every break in the window is rewritten on each reload, as on DASH, `signal` without `EXT-X-PROGRAM-DATE-TIME`, `EXT-X-TARGETDURATION` under the
  clip's segments, a `duration` the 60 s clip cannot fill without repeating, and one whose clip segments would run
  more than half a clip segment past the upstream segments they replace (dates overlapping at the return).
- Findings: `stitch-init-not-requested` (4.4.4.5), `stitch-slots-skipped`, `stitch-return-not-requested`.

### DASH

On a proxied MPD a break is an ad Period, as DASH-IF IOP Part 5 places a Period at each splice point. Sections are the
DASH-IF Timing Model (TM) and IOP v4.3 (IOP).

| MPD element | what the stitch writes | section |
| --- | --- | --- |
| upstream `Period` | kept up to the break, its SegmentTimeline cut before it; `@start` written when upstream left it out | TM 13.6.2, 13.6.3 |
| ad `Period` | `id="cb-<stitch>.<k>"`, `@start` at the break, listed once each track has a segment available (shaka takes its live edge from the latest segment end listed, so a future segment would move it). Until then the last Period listed has no `@duration`: dash.js ends the stream at the end of a last Period that has one, and fails at the next Period. Per upstream video AdaptationSet, the clip's AdaptationSet of its codec family; per upstream audio AdaptationSet, a copy of the clip's audio. Each keeps upstream's `Role` and `lang`, with a `BaseURL` of `/play/<run>/~ad/<stitch>.<k>/<clip>/` and its SegmentTimeline cut to the segments that end by the return: dash.js 4.7.4 never finishes buffering a Period whose last segment runs into the next, so it never preloads the return and freezes at it. Text AdaptationSets are left out: the clip has no text, and upstream's would caption the programme the ad replaced | IOP Part 5, TM 13.6.3 |
| return `Period` | a copy of the upstream Period, `id="<upstream id>-cb-<stitch>.<k>"`, `@start` at the return. Each SegmentTemplate's `@presentationTimeOffset` moves to upstream's sample time there and `@startNumber` to the first segment kept, so every segment keeps its time and URL | TM 9.1, 18.3, 18.4.2 |
| `EventStream` | upstream Events stay in the piece their start falls in, `presentationTime` shifted with it. With `signal: "daterange"` the ad Period gets `schemeIdUri="urn:com:beeframe:ad"` with one Event spanning it; with `signal: "scte35"`, `urn:scte:scte35:2014:xml+bin` ([SCTE-35](#scte-35)) | IOP 5.1.3.4, SCTE 214-1 7.7.2.1 |

- A break starts at the first main-track segment boundary at or after its time, 0 s being the end of the last segment
  the run's first MPD load listed, and replaces the fewest segments covering `duration`. It is announced up to three
  segments ahead of the listed edge, so no Period changes over media already available (TM 13.6.3). A break due
  behind the edge, because the player stopped reloading, is skipped.
- Period ids come from break ids, and a return keeps the id it was first served with, so a Period never changes id or
  start across reloads (TM 13.6: "Period@id does not change"; shaka keys Periods by id). When a multi-period upstream
  adds a Period inside a break, the return addresses that Period's segments under the same id and start. Pieces ending
  before the time-shift buffer, or with no segment left in it, are removed (TM 13.6.3); a later Period stays.
- While stitching, `MPD@minimumUpdatePeriod` is served no longer than a segment, so a player sees the ad Period, and
  the return, within a segment of either being listed.
- Period connectivity and continuity are not signalled: the ad's Representations differ (TM 12), and the return does
  not continue the ad.
- Ad segments count in segment n like upstream's once due, so a fault's `segment` can hit them. `sequence-shift`
  moves upstream's `@startNumber` only; `endlist-early` also drops the Periods after its end and ends every track's
  SegmentTimeline there. A Period a fault leaves with an empty SegmentTimeline (`drop-segment` on a return's only
  segment) is left out until it has a segment.
- Clips and mismatches are the HLS ones, per Representation (`rendition` is `Representation@id`). The ad Period ends
  where upstream resumes, so a clip a little longer than the replaced segments is cut there.
- An encrypted MPD's ad Period is clear: the clip's AdaptationSets carry no `ContentProtection`, which makes them
  unprotected (ISO/IEC 23009-1 5.8.4.1; DASH-IF IOP Part 5 5.3), and each content Period keeps upstream's
  `ContentProtection` elements as it wrote them, `cenc:pssh`, `@default_KID` and key system ids included.
- Refused at create with `422`: LL-DASH (`availabilityTimeOffset`,
  `availabilityTimeComplete="false"`); `SegmentBase` or `SegmentList`; `$Time$` without a SegmentTimeline; `$Number$`
  templates of different `@duration` (no return starts a segment in every track, TM 18.4.2); remote Periods
  (`xlink:href`); `every` on a static MPD; an `every` that puts more than 32 breaks in the time-shift buffer, or any
  `every` without `@timeShiftBufferDepth`, since every break in the buffer is split on each refresh;
  `timestamps: "continuous"`, since each Period maps its samples through its own `@presentationTimeOffset` (TM 9.1)
  and a rebased clip plays exactly as a reset one.
- Findings are the HLS ones, citing the ad Period's init and the return Period's `@presentationTimeOffset`. They read
  each break's return from the run's break plan (`breaks` in the run detail, per break and track), so an audio break
  counts even when no audio request carried the return.
- A player that freezes after the return while it keeps requesting is not a finding. Requests say nothing of the
  playhead, and shaka's CMCD v2 reports carry no `pt` (none in 66 reports across three stitched runs), so no recorded
  signal separates a frozen player from a playing one. Watch `video.currentTime` in the page.

### Generated streams

`"stream": { "kind": "generated", ... }` takes the same `stitches`. Its playlists and MPD are read from its build, never
fetched from the origin itself, and pass through the same stitching, break plan, markers and findings as a proxied
upstream's. Its files keep their names (`/play/<run>/segment-1-42.m4s`); ad files are under `/play/<run>/~ad/`.

- **Clips**: with `clip: null`, the stream's own codec, renditions, frame rate, audio layout (`muxed` included) and
  dynamic range, so `mismatches` is empty. A named `clip` is built as named, and its mismatches are listed per HLS media
  playlist and per DASH Representation.
- **Formats**: a generated run serves HLS and DASH, so each stitch is planned in both. When only one can carry them,
  `scenario.format` names it, `/runs/<id>/play` plays it, and the other entry point returns `422` with that format's
  `reasons`. `timestamps: "continuous"` plays only in HLS (a slot starts at the replaced segment's `tfdt`). `signal` plays in
  both: every generated live media playlist dates each segment, and a VOD one its first, with `EXT-X-PROGRAM-DATE-TIME` on
  the clock the MPD's `@availabilityStartTime` names (RFC 8216bis 4.4.4.6). A scenario neither can carry is refused at
  create with `422 UnsupportedUpstream` and both formats' reasons.
- **Refused in both**: `live.lowLatency` (LL-HLS `EXT-X-PART-INF`, LL-DASH `availabilityTimeOffset`), `byterange-indexed`
  and `byterange-listed` addressing (`EXT-X-BYTERANGE`, `SegmentBase`/`SegmentList`), and `every` on VOD. A `drm`
  stream plays its ad in the clear in both: under `EXT-X-KEY:METHOD=NONE`, and as a clear ad Period.
- **Numbering**: `segment` n counts as on a proxied stream, from the run's first playlist load, so a fault's `segment` hits
  a slot as the segment it replaced. A run's break plan and numbering are shared by its formats: play HLS and DASH in
  separate runs.
- With `live.duration`, a break whose return would not be listed by the end is not started: in HLS its return segment is
  after the final window's last, in DASH its return segment ends after `@mediaPresentationDuration`.

### SCTE-35

`"signal": "scte35"` (optionally `"scte35": { "command": "time_signal", "hls": ["daterange", "cue", "oatcls"] }`) sends real `splice_info_section`s. Sources: ANSI/SCTE
35 2023r1 (S35), SCTE 214-1 2024 (S214), RFC 8216bis-17, DASH-IF IOP Part 10 (IOP10).

| field | value | section |
| --- | --- | --- |
| section | `table_id` 0xFC, `sap_type` 3, `pts_adjustment` 0, tier 0xFFF, unencrypted, `CRC_32` CRC-32/MPEG-2 | S35 9.6 |
| `splice_insert` OUT | `splice_event_id` = `k × stitches.length + stitch`, out 1, program 1, immediate 0, `pts_time` = ticks(P), `break_duration` auto-return with `duration` | S35 9.7.3, 9.8 |
| `splice_insert` IN | same id, out 0, no duration, `pts_time` = ticks(P + replaced seconds) | S35 9.7.3, 9.9.2.2 |
| `time_signal` | `pts_time` as above, one `segmentation_descriptor` "CUEI": 0x34 Provider Placement Opportunity Start with `segmentation_duration`, then 0x35 End | S35 9.7.4, 10.3.3 |

P is the replaced upstream segment's `tfdt` in seconds, in both `timestamps` modes (the sections describe the network
feed); ticks(x) = round(x · 90000) mod 2^33. On proxied HLS it is read with one Range request per break for the run, which
the first playlist that would list the break waits for, bounded by `STITCH_SPLICE_TIMEOUT`; a read that times out or fails
makes every section of that break `splice_immediate` (no `pts_time`), as USP sends, so the break's tags are complete on the
first playlist that lists it and never change. On DASH it is the main Representation's S@t at the break.

| carriage | what is sent | section |
| --- | --- | --- |
| HLS `daterange` | DATERANGE `SCTE35-OUT` (with `PLANNED-DURATION`) and `SCTE35-IN` (with `DURATION`) under one ID and START-DATE | RFC 8216bis 4.4.5.1.1 |
| HLS `cue` | `#EXT-X-CUE-OUT:<duration>` before the first slot, `#EXT-X-CUE-IN` before the return, as USP sends | S35 12.2.3 |
| HLS `oatcls` | `#EXT-OATCLS-SCTE35:<base64 OUT>` on the first slot, then `#EXT-X-CUE-OUT-CONT:ElapsedTime=<clip seconds since the break began, 3 decimals>,Duration=<duration>,SCTE35=<base64 OUT>` on every later slot, as AWS Elemental sends: a window opening mid-break carries the CONT of the slot it opens on, so ElapsedTime is right wherever the player joins. Off by default, since USP, the reference origin, sends neither | AWS Elemental MediaLive and MediaConvert ad markers |
| DASH MPD | ad Period `EventStream schemeIdUri="urn:scte:scte35:2014:xml+bin" timescale="90000" presentationTimeOffset="round(P·90000)"`, one `Event presentationTime` = the offset, `duration` = the ad Period's, `id` = `splice_event_id`, `<Signal xmlns="http://www.scte.org/schemas/35/2016"><Binary>` base64 OUT | S214 7.7.2.1 |
| DASH emsg | `emsg` v1 `urn:scte:scte35:2013:bin`, value empty, in each video segment starting in the `segmentSeconds × (1 + ceil(4 / segmentSeconds))` s before the break (6 s at 2 s segments), so one is whole 4 s ahead, before its `moof` (a `sidx` ahead keeps referencing the `moof`); `presentation_time` is the replaced segment's `tfdt` in the carrying track's `mdhd` timescale, `event_duration` the planned duration; the video AdaptationSets declare `InbandEventStream` | S214 7.7.3, IOP10 6.2.3.1 |

On a proxied stream `segment` is the upstream timeline's, and a lead segment is the one thing beeframe rewrites: it is
read whole (capped by `PROXY_WHOLE_BYTES`, so it starts reaching the player only once upstream finished sending it), its
timescale comes from the init the MPD names for that Representation, and Range, `If-None-Match`, `truncate` and
`omit-length` apply to the rewritten bytes. Every other proxied segment passes through byte for byte. Faults, refused unless a stitch has
`signal: "scte35"`, and recorded on each playlist or MPD whose sections they shaped (so `fault-never-fired` works):

| fault | effect | seen on |
| --- | --- | --- |
| `scte35-bad-crc` | every `CRC_32` is wrong | USP 1.15.13 HLS and DASH (0xE4612424 sent, 0xE9AEE2A6 correct) |
| `scte35-pts-wrap` | `pts_adjustment` = 2^33 − `pts_time`: the adjusted time is 0 | livesim2 `scte35_2` emsg |

| player | reads |
| --- | --- |
| hls.js 1.7.3 | DATERANGE `SCTE35-*` (`enableDateRangeMetadataCues`); CUE tags only as raw `tagList` text |
| shaka-player 5.2.10 | HLS `SCTE35-*` and DASH Events via `timelineregionadded`/`metadata`; `emsg` for declared schemes; no CUE tags |
| dash.js 5.2.1 | MPD and declared inband events via `player.on(scheme)` |
| Media3 1.11.1 | HLS: only `com.apple.hls.interstitial` DATERANGE; DASH: `onMetadata` `EventMessage` |
| AVPlayer | DATERANGE through its metadata collector |

None decodes the section, and no player request or CMCD v2 key says a cue arrived, so no finding claims receipt. The
`/runs/<id>/play` page (shaka only) posts `timelineregionadded` and `emsg` for `urn:scte:scte35:*` schemes to the run's
events as CMCD `e=ce`, shown as `cue` entries in the timeline.

## Time-bounded live

`"live": { "duration": 20 }` on a generated stream ends the live event 20 s (10 to 86400) after the run was created.
The run's `createdAt` is stored, so every request and a restarted origin agree on the end without new state; create the
run right before playing it.

| format | at the end | section |
| --- | --- | --- |
| HLS | each media playlist is its window at the end plus `EXT-X-ENDLIST`, and never changes again. "If the Media Playlist contains the final Media Segment of the presentation, then the Playlist file MUST contain the EXT-X-ENDLIST tag" | RFC 8216bis 4.4.3.4, 6.2.1 |
| HLS | the final window's segments, and those retained behind it, stay available | 6.2.2 |
| LL-HLS | no `EXT-X-PART`, `EXT-X-PRELOAD-HINT` or segment in production is listed. A blocking reload returns the final playlist at once, one held from before the end included: "A Server MUST ignore _HLS_msn and _HLS_part if the Playlist contains an EXT-X-ENDLIST tag" | 6.2.5.2 |
| DASH | the MPD ends as `endlist-early` ends one: `type` stays `dynamic`, `@minimumUpdatePeriod` is removed and `@mediaPresentationDuration` is where every track's final window still has media (demuxed audio drifts around video, and a player waits for a track that ends short) | TM 13.6.1, IOP 4.4.3.1, IOP 4.6.4 |
| LL-DASH | `availabilityTimeOffset`, `availabilityTimeComplete` and the `ServiceDescription` latency go | IOP 4.6.4 |

- Each playlist or MPD served after the end is recorded with `ended: true`, and reloading one is `reload-after-endlist`.
- shaka-player 5.2.10 stops reloading the ended MPD but never fires `ended` on it: its StreamingEngine ends only a static
  presentation (`timeUntilEnd` is `Infinity` while `isDynamic()`), so it stalls at `@mediaPresentationDuration`. On shaka,
  judge a DASH end by the reloads stopping. HLS ends.

## the API

An invalid stream is `422 { error, reasons }`; a body that does not match the spec is
`400 { _tag: "InvalidRequest", error, issues: [{ path, message }] }`. Playback URLs use the Host you
called unless `publicUrl` is set.

| what | call |
| --- | --- |
| create a scenario | `curl -X POST localhost:41773/v1/scenarios -H 'Content-Type: application/json' -d '{"stream":{"kind":"generated"},"faults":[{"kind":"status","status":404,"segment":3}]}'` |
| another run of it | `curl -X POST localhost:41773/v1/scenarios/<scenarioId>/runs` |
| what a run recorded | `curl localhost:41773/v1/runs/<runId>` (`requests`, `reports`, `timeline`, `metrics`, `findings`) |
| compare its runs | `curl localhost:41773/v1/scenarios/<scenarioId>/runs` |
| every field and fault | `curl localhost:41773/openapi.json` |


