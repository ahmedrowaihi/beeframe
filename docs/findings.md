# Findings

What players, browsers and libraries do, measured here, each pinned to the build it was measured on. The
shaka-player 5.2.10 findings have not been re-run on 5.3.0, which the harness ships.

## shaka-player 5.2.10's production bundle sends no play-state events

Same page, stream and browser, only the bundle swapped:

| bundle | Event Mode reports | `e=ps` (play-state change) | reports carrying `sta` |
| --- | --- | --- | --- |
| `shaka-player.compiled.js` | 5 | 0 | 0 |
| `shaka-player.compiled.debug.js` | 8 | 3 | 7 |

The production bundle still sends its heartbeat (`e=t`) and bitrate changes (`e=bc`), and the `["ps","sta"]`
mapping is in its text, so the key is not renamed by minification; the play-state path does not run in that
build. Only the behaviour is confirmed, not the mechanism.

Play state is still measured, because CMCD v2 carries `sta` in request mode and shaka sets it on every request:
41 of 41 requests in a real Chrome run carried it, and `su` was true for the 18 before playback began. Metrics
read reports where a player sends them and requests where it does not, and the harness serves the debug bundle
so Event Mode stays covered.

## HLS Interstitials, as shaka-player 5.2.10 plays them

- **A tag above `#EXTM3U` is a refused reload.** shaka responds to it with `RECOVERABLE MANIFEST
  HLS_PLAYLIST_HEADER_MISSING` and recovers on the next reload, so the media element never faults: a run that
  plays, reporting failure. An interstitial's `EXT-X-DATERANGE` goes before its segment's own `#EXTINF`.
- **`X-PLAYOUT-LIMIT` does not stop fetching.** It tells a player to stop playing early, and the player still
  fetches what the asset playlist lists: an uncut 60 s clip for a 6 s break was fetched to its last segment. An
  asset playlist is cut to whole segments covering the break.
- **The asset's end reads as the stream's.** shaka plays the asset in the same media element and its CMCD
  session does not separate the two, so it reports `sta=e` when the *asset* ends. A metric derived from `sta`
  attributes the ad's playback to the stream, which is why the interstitial scenario checks the origin's side:
  the asset fetched, the primary's own segments served after it, nothing refused.
- **Its error reports carry no `ec`.** A run records *that* an error happened and not which, so the harness posts
  its own record with the code, severity and category from shaka's error event.

## shaka-player 5.2.10 never ends a dynamic MPD

At the end the origin serves the MPD `type="dynamic"` with `@mediaPresentationDuration` and no
`@minimumUpdatePeriod` (DASH-IF Timing Model 13.6.1). shaka fetches it once, stops reloading, buffers up to
`@mediaPresentationDuration` and stalls there: `video.duration` stays `Infinity` and `ended` never fires. The
same stream as HLS ends.

In [`lib/media/streaming_engine.js`](https://github.com/shaka-project/shaka-player/blob/v5.2.10/lib/media/streaming_engine.js),
`timeUntilEnd = presentationTimeline.isDynamic() ? Infinity : getDuration() - timeNeeded`, and `isDynamic()` is
`!this.static_`, so no track of a dynamic MPD is marked `endOfStream`. On shaka a DASH live end shows as
reloads stopping, and `tools/conformance/verify.ts` checks that.

`@mediaPresentationDuration` is the earliest track end: demuxed audio drifts around video and can end a segment
short, and a duration at the video's end leaves a player waiting for audio that never comes.

## shaka-player 5.2.10 cannot parse a ClearKey-only HLS playlist

A cbcs stream signalling only the W3C common system (`urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b`), which is
what ClearKey uses, fails with 4026 (`HLS_KEYFORMATS_NOT_SUPPORTED`) before any licence step. The same stream as
DASH plays. [`lib/hls/hls_parser.js`](https://github.com/shaka-project/shaka-player/blob/v5.2.10/lib/hls/hls_parser.js)
knows `identity`, `com.apple.streamingkeydelivery`, Widevine's `urn:uuid:edef8ba9-…` and `com.microsoft.playready`,
and throws when a playlist is encrypted and none of them is present.

So ClearKey cannot be signalled to shaka through HLS. `pnpm verify-origin` signals Widevine and hands shaka the key
through `drm.clearKeys`, which decrypts the same cbcs bytes; on DASH, ClearKey is signalled and played directly.

## hls.js 1.7.3 fetches parts only when parts outlive their segment

hls.js loads an `EXT-X-PART` by byte range only when `shouldLoadParts` in
[`src/controller/base-stream-controller.ts`](https://github.com/video-dev/hls.js/blob/v1.7.3/src/controller/base-stream-controller.ts)
holds:

```
const firstPart = details.partList[0];
const safePartStart = firstPart.end + (details.fragmentHint?.duration || 0);
if (bufferEnd >= safePartStart) { ... return true }
```

Blocking reloads are gated separately, on `canBlockReload` alone. If parts are listed only for the segment being
written, `partList[0]` and `fragmentHint` are the same segment, and `safePartStart` sits one part target past
anything a caught-up player can have buffered: hls.js reloads with `_HLS_msn` and `_HLS_part` and fetches every
segment whole. RFC 8216bis 6.2.2 keeps an `EXT-X-PART` until it is three target durations from the end of the
playlist, and the origin and `/play` do exactly that (`retainsParts`, `beeframe/http/Reload`). On a four-chunk
publisher hls.js then fetches 18 parts by byte range, with up to 11 listed and 11 blocking reloads served, while
playback advances from 10.15 s to 24.20 s across four evictions. `verify-origin` and `verify` assert the ranged
fetches.

shaka fetches whole segments against the same playlist, and proves the LL-DASH side instead.

## dash.js 5.2.1 holds its default live delay on LL-DASH

dash.js enters its low-latency mode from `availabilityTimeComplete="false"` and `availabilityTimeOffset`, and loads
each segment as its chunks land. Its target delay comes from the MPD's `ServiceDescription` `Latency@target`, which
the DASH-IF low-latency guidelines require of a low-latency MPD and the mediabunny fork's MPD writer has no field for.
Without it dash.js holds `liveDelayFragmentCount` segments clamped to the time-shift buffer: 12 s on a 4 s segment
channel. `verify-origin` asserts that it holds that target.

## dash.js 5.2.1 preloads a live MPD's next Period into the SourceBuffers of the one playing

The played-out channel with a VAST-decided ad Period (`playout-dashjs-dash` in `verify-origin`), Chrome 156, measured
with dash.js's events and every `SourceBuffer.appendBuffer` the page made. dash.js stops at the end of the ad Period,
two seconds before its next program, with no error, in one of two ways. In seconds since the page loaded:

**The ad's last segment lands on the next Period's timeline.**

| s | dash.js | MSE (video) | `currentTime` |
| --- | --- | --- | --- |
| 10.8 | ad segment 2 loaded | appended at `timestampOffset` 3605.108, the ad Period's | 3607.10 |
| 12.8 | `PLAYBACK_WAITING` at the end of ad segment 2 | | 3609.00 |
| 12.9 | `MANIFEST_LOADED`: the next program's Period is listed; `STREAM_INITIALIZED` for it | | 3609.00 |
| 13.0 | ad segment 3 loaded | appended at 3611.188, the next Period's; buffered `3599.108-3609.108,3615.188-3617.188` | 3609.00 |
| 13.0 | the next Period's init loaded | appended at 3611.188 | 3609.00 |
| 30 | no `PERIOD_SWITCH_STARTED`, no error | the next Period's video arrives; its audio never does | 3609.00 |

The segment lands one Period (6.08 s) late, over the next Period's own, and leaves a 2.16 s hole in video. When the
next Period's audio arrives in time, the GapController jumps the hole ("Jumping by: 2.16") and playback goes on.
Holding the ad's last segment 2.5 s at the network reproduces the misplaced append every time.

**The next Period's init goes in while the element waits, and Chrome does not resume it.**

| s | dash.js | MSE | `currentTime`, `readyState` |
| --- | --- | --- | --- |
| 12.56 | `MANIFEST_LOADED`: the next program's Period is listed | | 3608.49, playing |
| 12.58 | `PLAYBACK_WAITING` at the end of ad segment 2 | | 3608.52, 2 |
| 12.65 | ad segment 3 loaded; `STREAM_INITIALIZED` for the next Period, whose inits load at 12.66 | | 3608.52, 2 |
| 12.73 | | ad segment 3 appended at the ad Period's offset; buffered to 3610.623 (video), 3610.567 (audio) | 3608.52, 2 |
| 12.74 | | the next Period's inits appended at 3610.703 | 3608.52, 2 |
| 30 | no `PERIOD_SWITCH_STARTED`, no error | the next Period's segments arrive | 3608.52, 2 |

Every byte is where it belongs and 2 s are buffered ahead, and the element never leaves `HAVE_CURRENT_DATA`. The full
suite's failure at `currentTime` 3682.28 is this form. So is a stall of the same channel without the ad, at the end of
its slate's Period (`currentTime` 3607.61), where every Period's init is the same rendition's: the codec does not
change across that boundary.

Both start at the same place. Under the same load (six busy cores, the case alone), the case stalls in 9 of 12 runs;
with `streaming.buffer.reuseExistingSourceBuffers: false`, which makes dash.js switch Periods without preloading into
the playing SourceBuffers, in 0 of 12.

1. [`StreamController.js` L825-833](https://github.com/Dash-Industry-Forum/dash.js/blob/v5.2.1/src/streaming/controllers/StreamController.js#L825-L833):
   once the playing Period counts as buffered, dash.js preloads the next one into the same SourceBuffers whenever
   `changeType` exists and the Periods' protection is compatible: it aborts them, moves their append window, sets
   their `timestampOffset` to the next Period's
   ([`BufferController.js` L244-256](https://github.com/Dash-Industry-Forum/dash.js/blob/v5.2.1/src/streaming/controllers/BufferController.js#L244-L256))
   and appends the next Period's init, whatever the element is doing.
2. [`BufferController.js` L887](https://github.com/Dash-Industry-Forum/dash.js/blob/v5.2.1/src/streaming/controllers/BufferController.js#L887):
   `isLastIdxAppended = maxAppendedIndex >= maximumIndex - 1`, where `maximumIndex` is the index of the last segment
   *requested* (`DashHandler.getCurrentIndex()`), so a Period counts as buffered once its second-to-last segment is
   appended, while its last may still be loading: the first form. In a dynamic MPD the last segment counts as
   requested once the next Period is listed
   ([`DashHandler.js` L182](https://github.com/Dash-Industry-Forum/dash.js/blob/v5.2.1/src/dash/DashHandler.js#L182)).
   `development` has the same check.

Whether the next Period is listed before or after the playing Period's last segment arrives turns on where dash.js's
MPD refresh (`@minimumUpdatePeriod` 2.043 s) falls against its 2 s segment fetches, which drift against each other,
so the case fails only sometimes, and more under load. The content-to-ad boundary preloads too, but while the element
plays. The join puts dash.js at the edge: a channel three seconds old states a 2 s `@timeShiftBufferDepth`, which
clamps dash.js's live delay to 2 s, so it waits for every segment; a channel older than its 60 s window states 60 s,
and dash.js sits 8 s back.

The MPD at that boundary, by clause:

- `Period@start` continuous: 3599.028 + 6.08 = 3605.108, + 6.08 = 3611.188 (ISO/IEC 23009-1 5.3.2.1).
- `@presentationTimeOffset`: the ad's first sample time, 0, and the program's absent (0) with `S@t` at its own
  samples (DASH-IF Timing Model 9.1).
- availability: no `@availabilityTimeOffset`; each segment is listed after its end is past on the wall clock.
- each Period carries AdaptationSets `video` and `audio` with matching ids and the same codec families (`avc1.64000c`
  in the ad, `avc1.64000b` in the programs, so dash.js needs no `changeType` between them); `startNumber` continues
  across the programs and is 1 in the ad Period.
- a 6.08 s Period of three 2 s segments; no EventStream.

The ad's conformed 6.0 s of video, and the program's video starting 0.08 s into its Period, leave 0.16 s at that
boundary, under `smallGapLimit` (1.5 s): both players jump it, and the stalls are two seconds before it. shaka plays the
same MPD across the same boundary, with the ad's last segment held the same 2.5 s. A `verify-origin` row dash.js
plays passes when dash.js reaches what the row asks, and otherwise only when its page recorded one of the two preloads
at the `currentTime` playback then stopped at, naming it.

## A second init that does not match its segments: hls.js 1.7.3 stops painting and never reports it; shaka 5.3.2 says 3016

The `init-mismatch` fault opens segment 3 of each video playlist with `EXT-X-DISCONTINUITY` and an `EXT-X-MAP` naming
the next rendition's init (generated VOD, 720p and 360p, Chrome, both players on the same run's HLS). In-place edits
of an init's `avcC`, dimensions or `avc1` to `avc3` change nothing in Chrome, because the decoder reads the SPS, and a
different `hvc1` or `av01` init is refused at append. Only a different SPS in the same codec family gets through the
append and breaks decoding, so the second init is a real rendition's.

| | hls.js 1.7.3 | shaka-player 5.3.2 |
|---|---|---|
| kept fetching | yes: every segment and both inits, 67 to 69 requests | yes |
| stopped painting | yes, flat at 96 to 98 decoded frames from t=4.4 s | yes, at 89 to 97 frames |
| application-level error | **none for the decode**: no fatal `Hls.Events.ERROR`; at most its gap controller's non-fatal `bufferNudgeOnStall` and `bufferSeekOverHole` | error 3016 at +3.9 s, then 3015 repeatedly as it reloads |
| `video.error` | 3 (MEDIA_ERR_DECODE), `paused` true afterwards | 3 |
| CMCD play state | none: hls.js sends request-mode v1 and no `sta` | `sta=p`, then `f`, `a`, `k`, `r`, `p` and `f` again |
| the run's own reading | `failure=none`, no findings | `failure=playback`, errors 3016 and 3015 |

Segment 2 is frames 51 to 100 (25 fps, 2 s segments, two B-frames of reorder). The count at the error is not one
number for the same bytes, because the frames still in the decoder's reorder queue are lost with the pipeline, so
`pnpm verify` holds the failure to segment 2's frames and no count past them. hls.js's media `error` listener
(`BufferController._onMediaError`) only logs; its gap controller raises the stall recoveries when the element fires
`waiting` before the decode error pauses it, which is a race. An integrator on hls.js 1.7.3 sees a dead picture and
an error channel that never names the decode; only `video.error` and a flat
`getVideoPlaybackQuality().totalVideoFrames` reveal it.

### `frozen-picture` does not fire on these builds

The rule needs a stated or inferred `playing`, a frame count flat for `FINDINGS_FROZEN`, and a media segment served
after the flat run began. shaka leaves `playing` for `fatal` the moment it fails. `pnpm verify`'s hls.js page posts
the element's own state beside the frame count (`sta=p` when `!paused && !ended && readyState > 2`), which meets the
`playing` precondition; the duration is what is missing. Proxy over a generated VOD, `gap` on video segments from 3
on, hls.js 1.7.3 in Chrome:

| consecutive gapped video segments | frames flat at 98 | `currentTime` while flat | then |
|---|---|---|---|
| 1 | t=5 to 8 s | 4.3 to 7.3 | resumes |
| 2 | t=5 to 8 s | 4.4 to 6.4 | `bufferNudgeOnStall`, resumes at 8.5 |
| 3 | t=5 to 8 s | 4.2 to 6.2 | `bufferSeekOverHole`, jumps to 10.3 |
| 4 | t=4 to 5 s | | jumps to 12.4 |
| 8 | t=5 to 9 s | stuck at 3.9 | jumps to 20.1 |

The freeze is bounded by hls.js's stall detection and its seek over the hole, not by the hole, so it stays near 3 s
against a 10 s threshold. shaka 5.3.0 skips the same hole and keeps decoding.

## A real Widevine licence decrypts origin-encrypted content

Playwright's default `--disable-component-update` is what hides Widevine: with it Chrome registers no Widevine
component and `requestMediaKeySystemAccess("com.widevine.alpha")` rejects with `NotSupportedError`. Without it,
headless Chrome (`channel: "chrome"`) registers Widevine CDM 4.10.3112.0 and decodes; neither a headed window nor a
persistent profile matters.

`pnpm verify-drm` encrypts a fixture under Axinom's public test vector — key, key id and a pre-signed
`X-AxDRM-Message` token from one file — so their licence server returns the key that decrypts our bytes (`cenc`,
Widevine only, software CDM, L3). What `chrome://media-internals` records, in order:

```
kSetCdm { key_system: "com.widevine.alpha", use_hw_secure_codecs: false }
kIsCdmAttached true
kVideoTracks [{ codec: h264, encryption scheme: CENC, coded size: 160x90 }]
kAudioTracks [{ codec: aac,  encryption scheme: CENC }]
DecryptingDemuxerStream: no key for key ID 4060A865887842679CBF91AE5BAE1E72
DecryptingVideoDecoder:  no key for key ID 4060A865887842679CBF91AE5BAE1E72
DecryptingDemuxerStream: key was added, resuming decrypt
DecryptingVideoDecoder:  key added, resuming decode
pipeline_state kPlaying
```

The decoder reporting **no key**, then decoding **after** the licence arrived, is what distinguishes a real round
trip from content that was never encrypted. Each run asserts that the key system is granted, the licence `POST`
returned 200, a `MediaKeySession` reached `usable`, the `encrypted` event carried `cenc`, and `totalVideoFrames` and
`currentTime` advanced. The control plays the same stream with a corrupted token: Axinom returns 400, no key status is
reached, nothing decodes, and shaka fails with 6007 (`LICENSE_REQUEST_FAILED`). It needs the public internet, so it is
opt-in and reports itself skipped offline.

shaka 5.2.10 obtains its CDM through `navigator.mediaCapabilities.decodingInfo()`, not `requestMediaKeySystemAccess`,
so the key-status hook goes on `MediaKeys.prototype.createSession`, which every path reaches.

## mediabunny's `UrlSource` retries an unreachable upstream for as long as the client waits

Its retry policy is "an exponential backoff algorithm that never gives up unless a CORS error is suspected", and a
server cannot suspect one:

| source | response | waited |
| --- | --- | --- |
| `http://127.0.0.1:1/nope.mp4`, default policy | none | still none at 60 s |
| the same, with a 10 s budget | `502 SourceUnreadable` | 10.5 s |

So the origin reads no byte through `UrlSource`: every file, upstream playlist, segment and sheet goes through the
deployment's `fetch`, and how long a read may take is that fetch's timeout. A `404` from it is a cacheable
`404 SourceMissing`; a rejection or any other status is a `502` a CDN must not keep.

## An aligned variant is not a valid one, and each segment is checked for the difference

Measured in the mediabunny fork (1.62.1-beta.167): a watermarking patch that breaks slice-header parsing or NAL
framing is **structurally** aligned, so `layoutsAligned` accepts it. The encryptor refuses broken slice headers, with
"Failed to read slice header", under both schemes and whatever the key. It does not refuse broken framing: its NAL
iterator never reports a unit past its sample, so a length prefix that overruns one ends the walk and the sample
encrypts without complaint. The fork exports no NAL iterator, so the origin demuxes the segment's samples with
`EncodedPacketSink` and requires each sample's length prefixes (sized by its `avcC` or `hvcC`) to tile it exactly.

Damage can start in any segment, so the check runs per segment, whenever a variant's segment is
requested: the framing, and the slice headers — through the CMAF encryptor on a protected CMAF response, and the fork's
`checkSliceHeaders` on every other: clear CMAF, and MPEG-TS, protected or not, since neither the AES-128 seal nor the SAMPLE-AES
mux reads a slice header. A progressive variant's segment is checked as the fragment written from it. A read that fails is a
`502`, since it says nothing about the bytes. The check runs on every request for a segment, as the response is built
from the bytes it read; a CDN in front holds the response:

| variant (90p fixture, three segments) | `layoutsAligned` | encryptor, `cenc` and `cbcs` | origin responds |
| --- | --- | --- | --- |
| slice data past the first 16 bytes of each slice flipped | aligned | encrypts | the variant |
| first 8 bytes after each slice's NAL header zeroed | aligned | "Failed to read slice header." | the neutral content, logged |
| the flip above, with segment 3's slice headers also zeroed | aligned | segment 3: "Failed to read slice header." | the variant for segments 1 and 2, the neutral content for 3, logged |
| every slice's length prefix set to `0x00ffffff` | aligned | encrypts | the neutral content, logged |
| a 180p encode of the same source | not aligned | not reached | the neutral content, logged |

The same release plays variant-encrypted output through a real Chrome CDM under cenc and cbcs with one key opening both
variants, so the per-variant `tenc` constant IV is accepted by a CDM.

## Rate control decides whether an encode is reproducible

Measured in the mediabunny fork (1.62.0-beta.150), one machine, one fixture, hashing each whole output:

| what the caller requested | encoder chosen | distinct digests |
| --- | --- | --- |
| `bitrate: 300e3` (a number) | `h264_videotoolbox` | 3 in 3 runs |
| `bitrate: QUALITY_MEDIUM` | `libx264` | 1 in 3 runs |
| no bitrate at all | `libx264` | 1 in 3 runs |

A numeric bitrate leaves the hardware codec in place; a `Quality` — including the default — resolves to a quantizer,
and the server keeps only `_nvenc` among hardware codecs in constant-quantizer mode. A hardware encode differs run to
run by up to 176,346 of 564,676 bytes, starting inside `moov` and sometimes at an identical length, so neither a length
check nor the first bytes would show it. A mezzanine is cached by a hash of its settings and a bundle's files are
content-addressed, so `transcode` states `hardwareAcceleration: "prefer-software"`; on an NVIDIA host a `Quality` alone
can still select hardware.

A muxed file's chunk order is not the fork's alone to keep: its MPEG-TS muxer writes in the order packets arrive, so
an MPEG-2 and MP2 file differed 1 run in 9 with its two encoders racing, while MP4, MOV and Matroska wrote the same
bytes whichever arrived first. `encode` encodes each track of a muxed file apart and feeds the muxer in timestamp order
(`Interleave`), so two encodes of one input are byte-identical in every container, and neither track is fed more than
`LEAD_SECONDS` ahead: feeding all the audio first did the same for the order but held a 5-minute 7.1 PCM track, 282 MB,
until the video caught up.

## A host's own fetch plays in a browser, and absence stays a 404

A stream whose files are `store:` URLs only the deployment's fetch resolves — a ranged `node:fs` read standing in
for an S3 `GetObject` — so no byte reaches the origin any other way (`pnpm verify-origin`):

| what | result |
| --- | --- |
| Chrome, shaka-player 5.3.0, HLS over the host's fetch | 18 frames decoded, `currentTime` 0.62 s, no error |
| a key the store returns `404` for | `404 SourceMissing` |

Origin's own tests hold the rest of the contract: a fetch that rejects or returns `503` is `502 SourceUnreadable`,
and a file whose validator changes between reads fails that read with a `502` and is indexed again on the next
request. This is a file read, not an S3 client — no network, latency, TLS, retry or credential expiry — and the
stream is clear and VOD.

## Key frames and segment lengths

- **The key-frame interval is the segment duration**, and part of the encode's hash. At 23.976 fps the fork's key
  frames fall on the first frame at or after each interval (2.002, 4.004 s, …), and the muxer ends a segment at the
  latest key frame at or before its target, so a 2 s encode cut into "4 s" segments comes out `2.002, 2.002, …`.
- **`EXT-X-TARGETDURATION` is the rounded longest `EXTINF`** (RFC 8216bis 4.4.3.1): 4 for 4.004 s segments.
- **A part never exceeds `partSeconds`**, the last part of a segment included, so `PART-TARGET` is `partSeconds` in
  every rendition and refresh, and `PART-HOLD-BACK` three of it. A part that is not a whole number of frames comes out
  shorter (0.48 s at 25 fps for 0.5 s), and `INDEPENDENT=YES` marks only parts that open on a key frame.
- **LL-DASH `Latency@target` is 2 × segment + 3 × part**: DASH-IF Low-Latency Modes 9.X.4.5 (7a) requires the
  longest segment under the target and recommends under half of it. `availabilityTimeOffset` is segment − part.
- **A DASH `emsg` lead is `segment × (1 + ceil(4 / segment))`**: a live segment is available only once whole, so for an
  OUT section to arrive 4 s early (IOP Part 10 6.2.3.1) it must ride a segment that ends 4 s before the break — 6 s
  at 2 s segments, 12 s at 6 s.

## The fork pin

A result is true of a build, and the mediabunny fork is pinned in `package.json`. Two wrappers stay on this
side: `readRange` returns `null` outside a source and returns whatever a source hands back, so a short read is turned
into a failure here rather than served as a segment; and `beeframe/scte35` writes its own `emsg`, field for field
what the fork's `buildEmsgBox` writes, because it is published with no dependencies. The fork's handling of a
fragment with no `tfdt` is held only by a fixture in this repository, so a rebase of the fork is re-checked against it.
