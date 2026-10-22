# The production origin

`serve` in `beeframe/packager` is a just-in-time origin for real traffic. It is the same engine the
fault-injecting origin packages its streams with — read an MP4, describe it as a segment index, write a manifest,
write and encrypt a segment — serving one file per request instead of every file at once, so an origin can be
fault-tested by the studio it ships beside.

## What just-in-time means here

A just-in-time origin keeps **one clear copy** of each rendition, as fragmented CMAF or a progressive MP4, and
produces everything else per request. The deployment writes one function, `streamOf({ name, variant, request })`,
saying what a stream name is — its files, an upstream that already packaged it, or a live source — and every path
is derived from that:

```
GET /<stream>/master.m3u8        ->  written from the segment index
GET /<stream>/manifest.mpd       ->  written from the segment index
GET /<stream>/<rid>/init.mp4     ->  the source's init (or the one written for a progressive source), transformed for encryption
GET /<stream>/<rid>/<n>.m4s      ->  that segment's bytes (or its samples written as one fragment), encrypted on the way out
GET /<stream>/<rid>/<n>.ts       ->  that segment remuxed into MPEG-TS, for a stream stating `segments: "ts"`
GET /<stream>/<rid>/<n>.<k>.ts   ->  part k of a live stream's segment n, remuxed into MPEG-TS
```

The path starts at the stream name: a host serving streams under a prefix strips it in its own router, and
everything the origin writes is relative. Finished or live is the source's state, never a kind of URL, so one
origin and one `streamOf` serve both. A path that is no streaming file is a 404 before the rule is called.

The rule is called on every request, with the web `Request`, so the `Stream` it returns may depend on the request's headers — a
device, a CDN's region header, a tenant by `Host`, an entitlement. What the origin holds and every `ETag` is keyed
by the sources each `Stream` names, never by the name, so one name resolved to two streams serves each its own
bytes.

Every source byte is read through the one `fetch` the deployment passes, over HTTP's contract: a file by `Range`
requests, a `404` or `410` as absence (a `404` to the player), any other status or a rejection as a source that
could not be read (a `502`), and its timeouts and retries as the fetch's own. A stream's identity is each source's
URL with its validator — its `ETag`, else its `Last-Modified`, else its size — read on the first read of each file
and of an upstream's top document; a live source's is its stream name. Size alone is the weakest of the three: a
replacement of the same length under a store that states neither is the same identity until a read sees the
difference. A file that serves a later read with another validator fails that read rather than cutting new
bytes at old offsets, and the next request probes and indexes it again.

An upstream is a source of the same segment index, not a path beside it. The origin reads its HLS media playlists or
its MPD and each rendition's init, and indexes every segment by its number, its start and duration as the playlist
states them (an HLS playlist states durations only, so the first segment's `tfdt` anchors them), and where its bytes
are: its own URL and byte range, fetched through the deployment's `fetch`, where a files source's segment is a range of
one file. Cutting, encryption, the MPEG-TS remux, windows, filters, variants, trick play, breaks and steering then
run over that index exactly as they do for files. An upstream that is still growing is served as a live source over
the same reads, re-read every half target duration, and as a finished one once it ends. What it cannot be is
encrypted (this origin would have to decrypt it to re-package it) or MPEG-TS (there is no init to cut CMAF from);
both are refused when the index is built, saying why. A static MPD's Periods are one rendition per Representation
`@id`, each Period's segments placed at `Period@start + (t - @presentationTimeOffset) / @timescale` (DASH-IF Timing
Model 9.1) and served as Periods again, and as HLS discontinuities, since the samples keep their own times; the init
must be the same in every Period, as an HLS upstream's `EXT-X-MAP` must be the same on every segment.

The origin is the WHATWG fetch contract: `serve({ ...SERVE_DEFAULTS, fetch, streamOf })` gives `fetch(request): Promise<Response>`.
It brings no server and chooses no
deployment, because every runtime already serves that shape — Bun, Deno and Workers as it is, Node through a
dozen lines of its own `http` server, AWS Lambda through AWS's own Lambda Web Adapter. A body the origin knows whole
states its `content-length`; a body-less response (`304`, `404`, `405`) has `null` for a body, which is not the empty
body a `416` carries; and a segment still being written is a `ReadableStream` with no length that errors if the
segment stops being held, so a transport that pipes it breaks the connection rather than ending a body that is
quietly missing bytes.

A new format, a new DRM system or a rotated key changes what the origin writes, not what is stored.

## The segment index

Everything per-request depends on knowing, without reading the media again, where each segment's bytes are
and what time it covers. That is the segment index, built once per stream:

- each rendition's track id, media timescale and codec;
- the byte range of its init segment;
- the byte range, start time, duration and decode time of every media segment.

A source with a `sidx` gives the ranges and times from the index, and each segment's decode time from a read of
its head (`readSegmentHead`). A source without one is read once and its `moof` boxes scanned. Either way a
segment's start is its **presentation** time: a `tfdt` is the decode time of the first sample, and the scan adds
the fragment's composition offset (`getSegmentCompositionOffset` in the mediabunny fork), so indexed and
unindexed renditions of one ladder sit on one timeline. The decode time is the `tfdt` itself, which a key period
stated in time is matched against, over CMAF and TS alike.

A progressive (non-fragmented) MP4 has no segments to range into. It is told apart by its top-level box headers
(an `mdat` before any `moof`), and its track's packets are listed from the `moov` sample table without reading
their media. Each rendition is cut at the first sync sample on or after each multiple of
`progressiveSegmentSeconds` (6), so renditions of one stream are cut alike, and the segment index holds the
init the mediabunny fork writes for the track, once, and per segment its time in the source. Its content is
`<content>@<ms>ms`, the cut in every address derived from it, so a changed setting describes the stream again; a
fragmented source is cut by its own fragments whatever the setting.

A segment request writes that time as one `moof` + `mdat` through the fork's `muxSegment` route — a `Conversion`
trimmed to the segment, copying packets and shrinking to the sync samples inside it — with the file's other
tracks discarded, then numbers the fragment `n` (`renumberFragments`) and moves its `tfdt` back onto the source's
timeline (`rebaseSegmentDecodeTime`). It reads the sample table and that segment's samples; the sample table comes
from the rendition's source cache (`sourceCacheBytes`) after the first request. What it serves is then
a CMAF segment like any other: the manifests, encryption, ranges, caching and filters that follow are the
fragmented path's. A progressive segment has no byte range of its own, so it carries no `wmpi` box for the
`WMPaceInfo` sidecar. `pnpm verify-origin` has shaka play one, ffmpeg's copy of the fixtures cut in two-second
segments.

The segment index is a plain Schema value and **never holds key material**. It is held in memory per stream,
for up to `STREAMS_CAPACITY` (256) streams per instance: it is on the path of every request a stream serves, and
reading a source's boxes per segment request would be the engine being wasteful.

## VOD from a video file

A host that holds only a mezzanine — an upload, a camera file — encodes the ladder once with
`beeframe/encoder/Encode` and serves the files it wrote:

```
video file ──encode──▶ 1080p.mp4  720p.mp4  360p.mp4  aac.mp4 ──streamOf { files }──▶ serve ──▶ HLS, DASH
               │                                  ▲
               └── targetOf(rendition) → Target ──┘   the host's disk, bucket or memory
```

`encode` reads any mediabunny `Source` and writes each rendition to the `Target` the host's `targetOf` returns:
the library chooses no storage. Every file holds one track, so the audio is a rendition of its own and the origin
serves it demuxed beside every video rung, as `a0` under `v0`, `v1`… The files are progressive MP4, cut by
`progressiveSegmentSeconds` at their sync samples, and `encode`'s required `keyFrameInterval` puts a key frame at every
multiple of it: the two are one number the host states twice, so every rung's segments open on a key frame at
the same instant. The encode is deterministic — a fixed creation time and `hardwareAcceleration: REPRODUCIBLE`, a software encoder whose threading `CODECS` fixes — so the same
source writes the same bytes on every machine, and a host whose storage states a content hash as the `ETag`
gets one stream identity for every encode of it. [`examples/vod`](https://github.com/ahmedrowaihi/beeframe/tree/main/examples/vod#readme) is the whole
path in one file.

## Protection

One `Protection` value says how bytes are encrypted and how manifests announce it: the scheme (`cbcs` or
`cenc`), a key per track, the IV, and the DRM systems with their PSSH boxes. Each PSSH is written from that one
value into both places a player may read it: the manifest (`<cenc:pssh>` in DASH, Widevine's `EXT-X-KEY` in HLS)
and the `moov` of every protected init, on demand and live, one `pssh` box per signalled system, ClearKey's
common-system box among them. FairPlay has no PSSH, so its init carries none.

`cbcs` encrypts every sample under one constant IV, so two requests for the same segment produce the same
bytes — which is what makes a segment cacheable and content-addressable at all.

`cenc` counts its IV up once per sample, so each segment must start where no other segment reaches. Segment
`n` starts one counter span above segment `n − 1`, measured from the stream's own IV — `iv + n · 2³²` for an
8-byte IV — and each rendition takes its own lane, (its position among the stream's rendition ids sorted lexicographically, so the order an index
lists them in does not matter, up to 32 renditions), of 2²⁷ segments for an 8-byte IV (2⁵⁹ for 16), so no two segments of a stream share a
keystream. A segment or rendition past those limits fails with `KeyError` instead of wrapping. A live channel whose set of renditions changes mid-stream reassigns lanes, which can reuse a counter range for
one segment number: keep the set fixed under cenc. Because the counter is derived from the segment number, a growing segment cannot be encrypted
incrementally under `cenc`: a low-latency segment is re-encrypted whole at each length it is served at. Under `cbcs` the two are byte-identical.

A licence server may bind the IV it hands back, so an explicit IV from a key exchange is followed under both
schemes, and one whose length is not the scheme's (16 bytes for `cbcs`, 8 for `cenc`) is refused at the
exchange.

A CMAF HLS playlist states the scheme as its `EXT-X-KEY` METHOD, as the MPD states it as `value`: `cenc` is
`SAMPLE-AES-CTR`, with no `IV` (RFC 8216bis 4.4.4.4), and `cbcs` is `SAMPLE-AES`. A protection under `cbc1` or
`cens`, which HLS names no method for, or one signalling FairPlay, which decrypts `cbcs` only, under `cenc`, is a
`KeyError` (`502`) on every request of its stream.

FairPlay signalling is written (`skd:` key URIs in HLS) but **not player-proven**: a FairPlay licence response
needs credentials only the operator holds. Which systems a stream signals is not cosmetic — shaka's HLS parser
does not accept a ClearKey-only playlist ([findings](findings.md#shaka-player-5210-cannot-parse-a-clearkey-only-hls-playlist)),
so signal the systems players use and keep ClearKey for DASH and the test harness.

## MPEG-TS

An HLS manifest states `segments: "cmaf"` or `segments: "ts"`. A TS manifest's media playlists list `<n>.ts`
with no `EXT-X-MAP`, and a `.ts` is the CMAF segment `n` the segment index already addresses, read with its init
and remuxed through the fork's `MpegTsOutputFormat`. Packets are copied, never decoded, each with its own
timestamp stated `TS_TIMESTAMP_OFFSET` (10 s) later, so the first PES of segment `n` states the PTS its CMAF segment
starts at plus that, and renditions stay on one timeline. The offset is one constant because a source with negative
composition offsets decodes before zero, which 33-bit TS time can only state by wrapping, and a shift chosen per
remux would put each segment on a timeline of its own. The remux runs per request, and the ETag differs from the
CMAF segment's.

A protected stream or channel reached through a TS manifest is encrypted one of two ways, decided by its
protection: one that signals FairPlay (the FairPlay system) or states `sampleAes: true` is
SAMPLE-AES, and any other is AES-128. Either way each segment is under the key of its track in force at it. A segment is placed by its
number and its decode time in the whole stream, the `tfdt` its CMAF segment is placed by; a segment no period
covers, or periods that leave a gap, are a `KeyError` (`502`) as they are over CMAF. Every segment of the media playlist is under an `EXT-X-KEY` naming
its key.

**AES-128** (RFC 8216bis 5.2): each `.ts` is remuxed clear and then encrypted whole with `crypto.subtle`'s
AES-128-CBC and PKCS7 padding. Its `EXT-X-KEY:METHOD=AES-128` states its `URI` and no `IV`, so a player takes
the segment's media sequence number as a 128-bit big-endian IV, which is what each is sealed under. An `IV`
stated on the last segment would hold for the trailing parts listed after it as well, which belong to the next
segment.

**SAMPLE-AES** (Apple's MPEG-2 Stream Encryption Format for HLS): the fork's muxer encrypts as it muxes,
`MpegTsOutputFormat({ sampleAesEncryption: { key, iv } })`, so a SAMPLE-AES `.ts` is one muxer pass. It encrypts
H.264 slices (NAL types 1 and 5) over 48 bytes from byte 32 in a one-block-in-ten pattern, emulation
prevention re-applied, and each AAC frame after its ADTS header and a 16-byte clear leader; parameter sets,
access unit delimiters and every header stay clear. The PMT is one packet and says so: stream type `0xDB` with
a `zavc` private-data descriptor for video, and `0xCF` with `aacd` and an `apad` registration descriptor whose
`zaac` audio setup carries the AudioSpecificConfig. The key is the period's, as above, and the IV is the
constant IV the `cbcs` protection carries, stated on the key:

```
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://<kid>",IV=0x<iv>,KEYFORMATVERSIONS="1",KEYFORMAT="com.apple.streamingkeydelivery"
```

A protection that states `sampleAes: true` and signals no FairPlay is muxed the same way and names its key by
the stream's `keyUri`, with no `KEYFORMAT`, so `identity`: a key the player fetches, as hls.js does.

```
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="<keyUri of the kid>",IV=0x<iv>
```

The `URI` is the protection's `fairplayKeyUri` for its default kid, as the CMAF playlist signals it, and
any other kid, or the default without one, is named `skd://<kid hex>`, so a rotation changes the URI a player requests the key by. A
protection that signals FairPlay under `cenc` is a `KeyError` (`502`), as above. The fork's muxer carries no AC-3 or E-AC-3 under SAMPLE-AES, so such a track returns
`SourceUnsupported` (`501`) over TS — never clear bytes — and plays over CMAF.

The encrypted bytes' `ETag` also covers the protection's digest and, for SAMPLE-AES, the method, so a clear, an
AES-128 and a SAMPLE-AES `.ts` of one stream never share one, and neither do their playlists; a key the rule
replaces is never served again under the old one's validator.

A low-latency channel's TS playlist lists parts as the CMAF one does, each a TS resource of its own
([Low latency](#low-latency)). A player fetches and decrypts a part alone. Under AES-128 each part is sealed
alone under its segment's key and IV, and the segment being written streams as the whole AES-128 blocks of
its parts so far, which CBC keeps as the first bytes of the segment sealed whole once it completes. Under
SAMPLE-AES the cipher restarts at the IV for every NAL unit and audio frame, so the parts are cut from one
encrypted mux exactly as clear ones are: each decrypts alone, they join into the segment, and the segment being
written streams as those parts. The segment being written is keyed as the one after the last listed, opening
where it closes. Its trailing parts follow the last segment's `EXT-X-KEY`, so while it rotates to a key that
segment is not under, the playlist lists no trailing parts and no hint until it completes and states its own
key.

Where a player fetches an AES-128 key is the deployment's to say, and the origin never serves one: a stream's
`keyUri: (kid) => uri` states the `URI`, for a key server that serves a key by its id. Without one, an AES-128 stream
listing MPEG-TS responds `ProtectedTs` (`501`) for the master, the media playlists and the segments, rather than
serving clear what the deployment protects. FairPlay's SAMPLE-AES needs none: its `skd:` URI is the protection's.
A protection that signals no FairPlay and states `sampleAes: true` is SAMPLE-AES in the `identity` key format
instead, its key fetched from `keyUri` as an AES-128 key is, which is how hls.js plays SAMPLE-AES without a CDM.
DASH is CMAF.

```ts
keyUri: (kid) => `https://keys.example.com/aes/${hexOf(kid)}`
```

## MSS

Every stream is also served as Microsoft Smooth Streaming (MS-SSTR), where MediaPackage puts it:
`<stream>/index.ism/Manifest` is the client manifest, written from the same segment index HLS and DASH are. It
states one `StreamIndex` for video and one per audio language (`audio`, or `audio_<lang>` when there are
several), a `QualityLevel` per rendition with its `Bitrate`, FourCC (`H264`, `AVC1`, `HVC1`, `HEV1`, `AACL`,
`EC-3`, `AC-3`) and `CodecPrivateData` — a video rendition's SPS and PPS (and VPS) from its init's `avcC` or
`hvcC` behind start codes, an audio rendition's own record — and its chunks as `c` elements (`t`, `d`, `r`) in
`TimeScale` 10,000,000. A live stream states `IsLive="TRUE"`, `DVRWindowLength` from its time-shift depth, and
`LookAheadFragmentCount` of `LOOKAHEAD_FRAGMENTS` (2, as IIS).

A fragment is `QualityLevels(<bitrate>)/Fragments(<name>=<start time>)`: the bitrate names the rendition within
its `StreamIndex` and the start time the segment, and the bytes are that segment's `moof` and `mdat`, with no
`styp` or `sidx`, and in its `traf` a `tfxd` (MS-SSTR 2.2.4.4) of its start and duration in the manifest's ticks. It is addressed apart from `<n>.m4s` and is otherwise served under the same `cache-control` and
`ETag` contract. A live fragment also carries a `tfrf` (2.2.4.5) naming the `LOOKAHEAD_FRAGMENTS` after it, so a
player follows the stream without reloading the manifest. A live fragment is listed and served only once those
after it are written, so its bytes are the same on every request; until then it is `404`.

MSS is encrypted under `cenc` only and signals PlayReady only: a protected stream's manifest carries
`Protection`/`ProtectionHeader` with the PlayReady Object of its PlayReady PSSH, and a stream under `cbcs`, or
with no PlayReady system, responds `SourceUnsupported` (`501`). So does one MSS cannot state: renditions of one
kind cut at different times, two sharing a bitrate, video carrying its own audio, or a codec with no FourCC.

## Where keys come from

A stream's `protection` is `(tracks, period) => Protection | Promise<Protection>`: absent serves it clear, and a rejection is
a `KeyError` (`502`). `beeframe/packager/drm`'s `KeyRule` is one function — `(contentId, tracks, period)` to a protection —
and a stream calls it as `protection: (tracks, period) => rule(content, tracks, period)`. `period` is `null` unless the
stream states `keyRotationSeconds`, MediaPackage's `KeyRotationIntervalSeconds`: then the rule is asked for each
crypto period the stream or live window spans, each segment is encrypted under its period's key and names it in a
`seig` group, and HLS writes each period's `EXT-X-KEY`s where the key changes. An MPD rotates in band under one Period unless the stream states `periodTriggers: ["drm-key-rotation"]`, MediaPackage's `DRM_KEY_ROTATION`, which opens a Period per key. These rules need no code of yours:

| rule | keys from | for |
| --- | --- | --- |
| `staticKeys(protection)` | one protection, given to it | development, and a fixed key an operator holds |
| `licenceKeys(options)` | a key a licence server already knows | a licence server, including a public test one |
| `noKeys` | nowhere — it refuses by name | a wholly clear catalogue |
| `cpixKeys(options)` (`beeframe/packager/cpix`) | a CPIX/SPEKE key server | a key server that already owns the keys |
| `mintedKeys(options)` (`beeframe/packager/drm/Minted`) | minted here, once per stream | an origin that owns its own keys |

`cpixKeys` speaks SPEKE 1.0 and 2.0 as one provider with an option, and derives the kid from the content id,
so protection is keyed by stream without a catalogue of kids, and one exchange per stream answers every later
request for it. The response's own PSSH is signalled where it
carries one. A key wrapped under a document key is unwrapped with the operator's; a wrapped key with no
document key configured, and a plain key when one is configured, are both refused rather than guessed at.

`mintedKeys` mints a key and kid once per stream and keeps them, wrapped, in the store, and holds what it read
in memory, so a stream's later requests reach neither the store nor the wrapper. Given a deployment
secret it derives them from that and the stream, so instances minting one stream at once mint the same key.

## Key rotation

A track can carry key periods: each period's samples are encrypted under its key, with a `seig` sample
group naming it in every fragment past the first period, and one IV sequence runs across the boundary.

A deployment's key rule states a track key's `keyPeriods` one of two ways:

- **by segment**, `{ by: "segment", periods: [{ kid, key, segment }] }`: the period opens at that segment's first fragment and runs until
  the next one opens, the last for as long as the track goes on. Each opens after the one before, and one
  must be in force at every segment served and listed — a stream counts from 1, a channel from 0 — or the request, a
  playlist or MPD listing that segment among them, is a `KeyError`. Encrypting a segment, the origin opens the period in force at that segment's own `tfdt`, read
  from the bytes it is encrypting, so the `seig` switch lands exactly on segment N's first fragment and
  segment N - 1 is still encrypted under the key before it. A segment's bytes depend only on the first
  period and its own, so this holds on a channel too: a period that opened at a segment the window has let
  go of stays in force, one opening at a segment not yet pushed changes nothing already served, and a
  segment still being written is placed like any other. A channel's segment N is the one its playlist and
  MPD number N: the count its window has evicted plus the segment's place in what remains. A stream's are
  its own numbers.
- **in decode time**, `{ by: "decode-time", periods: [{ kid, key, start, duration }] }` in seconds: a fragment's `tfdt`, not the presentation
  time a manifest shows. The two differ by the composition offset (0.08 s in the test fixture), so a boundary
  copied from a manifest can land inside a segment. A `.ts` is encrypted whole, under the period its segment's
  first `tfdt` falls in.

The init's `tenc` names the first period's kid and each later fragment's `seig` names its own. The init,
playlist and MPD carry the systems the key rule states as it states them, so a rule that signals every
period's kid states a `pssh` naming each.

## Keys at rest

A provider that stores a key wraps it first, through the `Wrapper` it is given: `wrap` and `unwrap`, each a promise.
`plainWrapper` stores keys as they are and is for development only; a deployment passes its own (a KMS, an HSM)
without changing a caller.

## State and caching

The origin keeps no responses. Every manifest, init and segment is computed from the stream on the request
for it, the same bytes on every request and every instance, and states its `Cache-Control` and `ETag`;
holding responses is the CDN's job ([offloading to a CDN](#offloading-to-a-cdn)). An `ETag` is content-addressed:
it covers the stream, rendition, segment number, scheme, IV, each key id, a digest of each key and where each key
period opens, so a rotated key or a moved period boundary gives every segment a new one and it reveals no key. A
query is client input, so a trim window is quantised to whole milliseconds and a non-finite `end` is refused:
near-identical windows are one document, not one per fraction.

What an instance holds in memory is what it reads to respond, per stream, for up to `STREAMS_CAPACITY` (256)
streams: the segment index and the open sources (`sourceCacheBytes` of each rendition's bytes). A stream's
`protection` is called on every request that needs it, and the origin keeps nothing it returns, so a rule that rotates
keys over time states its periods afresh on each call. The shipped providers hold what a stream's key costs them:
`cpixKeys` makes one exchange per stream and `mintedKeys` one store read (and one unwrap), each for `keysKept`
streams (`KEYS_KEPT`, 256), since neither key ever changes for its stream; a failure is not held, so the next request
asks again. A host's own rule over a key server that is a round trip holds keys in its own function.

## Several instances

Nothing an instance holds decides what a client receives, so instances serve the same bytes under the same
`ETag` and a CDN treats them as one origin. The one thing they share is a minted key (`beeframe/packager/drm/Minted`),
through `beeframe/store`'s `Store`: `memoryStore()` for one instance, `beeframe/store/BucketStore`'s `bucketStore(options)` for several.
The `streamOf` rule, the key provider and `manifestMaxAgeSeconds` are arguments rather than state, and
must be the same on every instance.

The `Store` port carries a version: `read` returns one and `write` requires one — `"any"`, `"absent"`, or the version
it was read at — and returns `false` when another writer got there first. Two writes need it:

- **A minted key** is written `"absent"`: created, never replaced. Two instances minting one stream race, and
  the loser reads what the winner wrote rather than serving under a key no manifest announces.
- **A channel's window**, which every receiver of the channel appends to (below).

Writes are conditional per push rather than fenced by an owner per channel. Ownership — an epoch taken once,
then free writes — is cheaper per push, but it is correct only where the deployment routes a channel to one
receiver, and a MediaLive `STANDARD` channel pushes both pipelines, seventeen seconds apart in one capture, to
the two URLs of its destination. Behind an ordinary load balancer those land on different receivers, and
fencing either would discard the redundancy the broadcaster pays for. A conditional write is correct under
any routing.

## The channel window

A channel is `ingest-window/<channel>/snapshot`, one `r/<number>` record per push, written `"absent"`, so
two receivers cannot take one number, and `ingest-window/<channel>/at`, the highest snapshot whose records
compaction may have removed. A push writes its record and nothing else; a reader folds the snapshot
and the records after it; a writer that has just written record `n` knows the window at `n` without reading.
Every `compactEvery` pushes one writer folds the log into a new snapshot and removes the records it
folded. A receiver that loses a number applies its push to the log as it now stands, and one that cannot land
after `windowAttempts` tries fails, so the publisher is told.

Three orderings are invariants:

- **A reader lists the records before it reads the snapshot.** Compaction writes a snapshot and then removes
  what it folded, so a listing taken first can only name records that snapshot holds.
- **Compaction raises `at` before it removes a record, and a push is accepted only once `at` is below its
  number.** Removing a record makes its number absent again, so a writer that read the window before a
  compaction can create record `n` after it, and every reader starts from a snapshot past `n` and skips it.
  `at` only rises: compaction reads it with its version and writes its own snapshot's number expecting that
  version, stopping once it reads one at least as high. A record `n` can be created a second time only once
  the first is removed, and that happens only after `at` reached `n`, so with read-after-write consistency the
  writer's read of `at` after its create sees it; a writer that finds `at >= n` removes its record and applies
  its push to the log as it now stands. That is one read of a few bytes per push, never the snapshot. For the
  same reason a compactor that finds a snapshot at or past its own leaves it: the records between the two may
  already be gone.
- **A base is trusted only while the log still holds the record it stands on.** Where a base and the log do
  not meet, the snapshot is read once more, and a second gap is refused rather than folded around.

An ordinary read is served from what the process last folded, at most `windowRefreshSeconds` (0.5) old;
a blocking reload folds the log through. The age is checked **where the window is read**, so the bound holds
on a server that runs for weeks and on a host that freezes the process between requests alike. Request handling
starts no background work.

Six hours of two-second segments, 10,800 pushes, one video track, over a memory store:

```
one push        1 read of `at` (a few bytes), 1 KiB written, 1 listing
a cold read     1674 KiB over 3 reads and 1 listing, 31 ms — once per process per channel
```

`pnpm verify-store` runs the same against a real bucket:

```
4, 8, 16 writers on one channel           20, 40, 80 accepted; all held; none refused
8 writers, 200 pushes, ~4 compactions     200 accepted, 200 held, none refused; 77 ms a push, contended
a cold reader folding the channel         7 ms
through Toxiproxy: 120 ± 80 ms each way,  20 accepted, none refused, none lost
  one connection in eight reset
```

A request whose socket failed is sent again (`attempts`, exponential backoff from `backoff`), and only
then: every request is safe to repeat — a conditional `PUT` that already landed returns `412`, which its
caller reads as the lost race it is — and a response, a `412` included, is never resent.

A store that misbehaves is tested without a bucket, by a wrapper that spoils every seventh call of each kind:
a read dropped, a listing a beat behind, and a write that lands while its caller is told it did not. Four
receivers over it hold every push they accepted, each once.

## Growth is bounded by operations, not time

Every per-process map is bounded by `tracked`, every window by retention, and the log by compaction,
so what grows them is the count of operations. `pnpm soak` pushes one channel in two batches, the second four
times the first; a per-push leak shows as the second costing four times the first:

```
   2,000 then   8,000 pushes     +0.3 MiB, then +0.2 MiB
  20,000 then  80,000 pushes     +0.5 MiB, then −4.0 MiB
```

A hundred thousand pushes is two and a half days of a two-second channel. What this does not reach is what is
tied to the wall clock — a running server's own sockets and file descriptors.

## Offloading to a CDN

A CDN in front of the origin caches its responses by their `cache-control`, from `beeframe/http/Cache`:

```
GET /streams/ch1/master.m3u8    public, max-age=<target / 2>, stale-while-revalidate=0   half the playlist's own target, at least 1 s
GET /streams/ch1/v0/index.m3u8  public, max-age=1, stale-while-revalidate=0            when it lists parts, and every blocking reload
GET /streams/ch1/v0/42.m4s      public, max-age=31536000, immutable
GET /streams/ch1/v0/43.m4s      public, max-age=31536000, immutable                  requested whole while it is written: it ends as the finished segment
GET /streams/ch1/v0/43.m4s      no-store                                             a range of it while it is written
```

A segment's bytes never change under its name, so every viewer after the first is the CDN's; a live manifest is
fetched from the origin about twice a segment per edge, once a second when it is low-latency, whatever the audience. The origin keeps no responses, so a
CDN miss is packaged and encrypted again: put an origin shield or tiered cache in front so misses collapse into
one. Staying available while the origin is down is the CDN's `stale-if-error`, not the origin's.

What sits in front of the origin is the host's, never the library's: who may read (a CDN's proof, a token, the
network the origin is reachable from), which browsers may (CORS), and what is counted (requests, bytes, latency)
are the host's router, CDN and middleware, around the origin's `fetch`.

The host's server also owns its connections. A client reuses an idle connection until shortly before the
`Keep-Alive: timeout` the server advertises, so a request can arrive while the server's own idle timer is firing;
on a busy event loop the server then closes a connection with a request on it unread, and the client reads
`ECONNRESET` for a segment the origin listed (RFC 9112 9.6). A server keeps an idle connection open well past what
it advertises: on Node, `createServer({ keepAliveTimeoutBuffer: 120_000 })`, as every example does.

## Changing a stream under a running session

A live stream's `manifests` come from the rule, which is called on every request, so a changed rule reaches a
stream on its next request. Two changes are visible to a player already playing:

| changed on a stream a session is playing | what a player sees |
| --- | --- |
| `manifests.windowSeconds` **narrowed** | segments leave the front; the media sequence advances |
| `manifests.windowSeconds` **widened** | they come back, and **the media sequence goes backwards** |
| `programDateTimeInterval`, `presentationDelay` | restated on the next reload; nothing is renumbered |
| `segments` switched between CMAF and `"ts"` | the next reload lists the other container with no discontinuity between them, which no player is required to survive |

RFC 8216bis 6.2.1 forbids a media sequence going backwards, so widen at a boundary nobody is playing across, and
publish a container switch under a new id.

## What a CDN needs

How a CDN authorises itself to the host and what a viewer's token carries: [the CDN, the token and the origin](cdn-and-tokens.md).

| response | `Cache-Control` | and |
| --- | --- | --- |
| a segment or an init | `immutable`, a year | `ETag`, `Accept-Ranges: bytes` |
| a stream's manifest | `max-age`, `manifestMaxAgeSeconds` | `ETag` |
| a live manifest | `max-age` half the target duration it measured (1 s listing parts, or a blocking reload; never under 1 s), and `stale-while-revalidate=0` | `ETag` |
| a refusal | `no-store`; how long a CDN keeps a 404 is the CDN's to say | no `ETag` |

The `ETag` covers everything that decides the bytes: the stream, kind, rendition, the window and filter a
manifest is written for, a segment's number in the whole stream, a digest of the key, and on a live channel its
push count. `If-None-Match` is served `304` before a source is read or
anything encrypted. A byte range is `206`, one past the end `416`; a malformed or multi-range header is
served whole, which RFC 9110 permits. Nothing varies by a request header: a filter or a window is part of the
URL a cache already keys on. No header describes a single request, since a
cache replays the headers it stored with the body; `CMSD-Static` describes the object and is the same for
every viewer.

`pnpm verify-cdn` holds each of these against Varnish and nginx in Docker, counting what reached the origin;
[behind a shared cache](cdn.md) is what it measured and the operator configuration each cache needs.

## Filters, ads and a trim window

**A filter** picks which renditions a manifest offers. What it is comes from one function, `ServeOptions.filterOf`,
which reads the request and returns a `FilterSpec` (`beeframe/ladder`), nothing, or a `FilterError`; by default
it is `awsManifestFilter`, the
[`aws.manifestfilter`](https://docs.aws.amazon.com/mediapackage/latest/ug/manifest-filtering.html) query grammar
(`beeframe/ladder/Aws`), which refuses the parameter malformed or given twice. A host reads its own query syntax,
a header or an entitlement instead. A filter applies to `master.m3u8` and `manifest.mpd` and is part of their
`ETag`; on a media playlist or a segment it is `400`, and so is a filter that leaves no rendition. HLS signals no audio bitrate or sample rate, so those axes
filter nothing there. Every range axis takes several ranges and single values, any of which keeps a
rendition (`video_height:240-360,720-1080,2160`, `audio_sample_rate:48000`), and a single frame rate matches within
`FRAMERATE_EPSILON` (0.0005), as MediaPackage's does. `trickplay_type` (`iframe`, `image`, `none`) keeps the trick-play tracks of the types it names —
I-frame playlists, and in an MPD a DASH-IF `trickmode` AdaptationSet; image streams and `image` AdaptationSets —
and `trickplay_height` those whose picture, or one thumbnail of a sheet, is that high; neither touches a rendition
of the ladder, and `video_height` drops an I-frame playlist of a height it drops, as MediaPackage's does. An MPD may state a resolution once per AdaptationSet, so a filtered MPD may repeat
`@width`/`@height` on each Representation it kept.

**A trim window** serves `[start, end)` of a stream — startover, catch-up, a clip. It is a query on a manifest
or a media playlist, and it lists the segments the window overlaps under the stream's own numbers and media times:
a segment the window only overlaps is kept, so a cut mid-segment still starts on a keyframe. A segment or an init
has one URL whichever window lists it, so a CDN holds it once, and `start` or `end` on one is `400`. The master
links each media playlist with the window's query; a media playlist's `EXT-X-MEDIA-SEQUENCE` and an MPD's
`startNumber` are the first listed segment's own number, so a TS segment's IV is its own number too. The MPD keeps
the stream's media times and states the window's first segment as its `presentationTimeOffset`, so presentation
opens at the window, and `mediaPresentationDuration` is the window's. A window holding no segment of some
rendition is `400`.

**Time shift on a live stream** takes MediaPackage's query: `start` and `end` as parameters of their own or inside
`aws.manifestsettings`, beside `manifest_window_seconds`, `time_delay` and `clip_start_time`, each `name:value`
joined by `;` (`?aws.manifestsettings=time_delay%3A10%3Bmanifest_window_seconds%3A30`), names in any case. A time is
epoch seconds or an ISO 8601 date-time with its zone (`2025-02-03T17:08:49Z`, `…%2B08:00`; an unencoded `+` reads as
a space and is taken back). A range whose `end` the media has reached is a finished presentation: `EXT-X-ENDLIST`, an
MPD with `mediaPresentationDuration` and no `minimumUpdatePeriod`, no parts; one whose `end` it has not reached grows
until it does, as MediaPackage's event manifest becomes VOD at its end time. `time_delay` lists the channel that far
behind the wall clock as the stream's `timeDelaySeconds` does, and may only lengthen it; `clip_start_time` lists
nothing before it while the window slides on as ever, and cannot be combined with `start` or `end`;
`manifest_window_seconds` may only narrow the window. A master carries the request's time shift onto every media
playlist it lists, as MediaPackage appends it to each child manifest URL.

**Ads** are a stream's `breaks`: a function that says which breaks a media playlist or an MPD carries. The origin announces them as HLS Interstitials, splices them through `beeframe/breaks`, and writes a spliced one into an MPD as an ad Period (see [Ads in an MPD](#ads-in-an-mpd)); an ad
whose codec family or timescale is not the stream's is announced rather than spliced, because a player keeps
one decoder per track. An ad decision that fails, throws, or has not answered within `decisionTimeoutSeconds` (`DECISION_SECONDS`, 2) is
logged and served as the last decision this instance got for the same `BreakRequest`, else as no ads — the content
plays where the ad would have, as MediaTailor fills an avail its ad server did not answer. The bound holds a refresh
to one 2 s segment where MediaTailor waits 3 s on an ad server; the last decision is kept because a live
refresh may not change a segment an earlier one listed (RFC 8216bis 6.2.1), so a break already spliced or announced
stays while the ad server is down. A break the origin cannot honour — one that repeats, or a spliced ad this
playlist cannot carry: its parts, its byteranges, an ad not cut one segment per segment it replaces — is one
more way of having no ad. It is logged and left out, never half spliced, and every other break still plays; the
media playlist goes out with the last breaks it carried whole for the same `BreakRequest`, else with the content in
the refused break's place, so a refresh never drops an ad an earlier one listed. Instances do not share either: a host whose instances must agree across a failure
caches its own decision behind `breaks`. An interstitial lists every content segment beneath it (`X-RESUME-OFFSET` the
seconds a live avail replaces, `0` for an inserted VOD break), so a player whose `X-ASSET-URI` or `X-ASSET-LIST` fails plays the content beneath it.

**An encrypted stream's ad plays in the clear.** A spliced or inserted ad opens under `#EXT-X-KEY:METHOD=NONE`, and
where the content resumes every `EXT-X-KEY` it was under, the last of each `KEYFORMAT`, is restated before its map
(RFC 8216bis 4.4.4.4), as MediaTailor writes an encrypted stream's ads. The ad is not encrypted under the stream's
key: a conformed ad is one set of files at one set of URLs for every stream that plays it, which a CDN holds once,
and encrypting it per stream would make it a copy per key, to keep a protection rule's key on bytes that are an
advertiser's to begin with. Players already play clear and protected content in sequence: CTA-5003 8.14, which
DASH-IF IOP Part 5 5.3 assumes of a playback platform, and shaka keeps its license session across the clear ad.

### Ads in an MPD

A spliced break is an ad Period of the MPD, the content split around it (DASH-IF IOP Part 5, as MediaTailor
writes one), in a finished stream's static MPD and a live one's dynamic MPD alike. An MPD asks `breaks` once for each
rendition it lists, with the request a media playlist of that rendition would make, so a decision kept per session
is the one every rendition and both formats share, and the ad each rendition plays is the one its HLS playlist
splices: the same absolute segment URLs. A break is read off the first video rendition's decision and matched in
every other by its second, its length and its place among breaks at that second.

- **Placement.** A finished stream's break starts at its first segment starting at or after `at` — a post-roll at
  the end — as an HLS insertion places it; a VMAP break inserts its ad there, lengthening the presentation, and an
  avail replaces its seconds. A live break starts at `at` itself on the MPD timeline (its epoch second less
  `availabilityStartTime`), which an avail's splice point already is, so it never moves as the window slides off the
  segment it fell on.
- **Timing.** Every piece of content keeps its own sample times: its `@presentationTimeOffset` is the content's
  sample time where it resumes and its `@start` that second plus the ad seconds inserted before it, and its
  `startNumber` its first segment's own number (ISO/IEC 23009-1 5.3.9.6, DASH-IF Timing Model 9.1). The ad Period's
  `@presentationTimeOffset` is the ad's own first sample time, from the ad's sample timeline (`ServedAd.timeline`,
  which `vastBreaks` states from the conformed file's first `tfdt`, an AAC track's priming written from 0), and its Representations are the stream's own — the same ids, bandwidths and sizes, so a
  player keeps its ABR choice across the Period — each playing that rendition's ad from a `SegmentList` of its
  absolute URLs.
- **Live.** A Period's `@id` is its break's second (`<ms>-ad<n>`) or the content's (`<period ms>-<resumed ms>`) and
  its `@start` follows from them, so a refresh never changes one it listed (DASH-IF Timing Model 13.6). An ad
  Period is listed once an ad segment is as old as the content edge, with the segments that are, and nothing after it
  until then; it leaves with the content before it once it is behind the window. What a break leaves of a Period some
  rendition lists nothing of — the sliver of a slate an ad rounded to whole segments is shorter than — is no Period,
  since shaka joins Periods by their tracks (its `PERIOD_FLATTENING_FAILED`), and the next one starts where it would have. A signalled event (SCTE 214-1
  7.7.2) stays in the Period its second falls in, an ad Period included.
- **Protection.** Each Period states its own (ISO/IEC 23009-1 5.8.4.1, where an Adaptation Set with no
  `ContentProtection` is unprotected): the content Periods of an encrypted MPD are signalled as the stream's
  protection says, and an ad Period, which plays the conformed ad in the clear, carries no `ContentProtection`, its
  timings those of the same MPD unencrypted.
- **Low latency.** An ad Period of a low-latency MPD states the content's own `@availabilityTimeOffset`, so a
  player's segment availability holds across the Period (ISO/IEC 23009-1 5.3.9.2; a client fetches at the adjusted
  availability, DASH-IF Low-latency Modes for DASH 9.X.5 6), and no `@availabilityTimeComplete`, since its segments
  are whole files once available, as a Low-Latency Segment Adaptation Set's are (9.X.4.4 3): chunked delivery is the
  content's, and a Media Presentation needs a chunked Adaptation Set per media type (9.X.4.2 5), not every Period.
  Only a `SegmentTemplate` states the offset, so the ad's numbered URLs are written as a `$Number$` template with the
  session in its `@media`; an ad whose URLs are no numbered pattern is a `SegmentList` available as each segment ends,
  which a player nearer the edge than one segment waits at. The ad lists each segment once it is available, as far as
  the content is listed — to the end of the segment being written — and every piece of the content around the break
  lists the segment being written that overlaps it, as the edge of any piece does. shaka crosses such an avail with no
  freeze when it opens on a segment boundary. One opening mid-segment freezes it for the rest of that segment, since a
  player reads a growing segment to its end before it requests the next (9.X.5 6): a splice point is where an encoder
  conditioned for splicing cuts a segment.
- **The session** reaches a DASH player the way it reaches an HLS one: in the MPD's URL, which the player
  refreshes a dynamic MPD from (ISO/IEC 23009-1 5.4) with its query, and in every ad segment's URL, written
  absolute. No `BaseURL` carries it — a relative reference resolves without its base's query (RFC 3986 5.2.2) —
  and a `$Number$` template carries it only in its own `@media`, as a low-latency ad Period's does. The content's segments need none,
  as an HLS playlist's do not, so a CDN holds them once for every viewer; beacons are sent as an HLS session's are,
  when a session fetches the ad's segments.
- **What an MPD cannot carry** is logged and plays the content, never a `5xx`, as in a media playlist: an ad missing
  from any listed rendition, one stating no codecs or sample timeline or a URL that is not absolute, one shorter than
  the seconds it replaces, a break overlapping one before it or past `breaksInBuffer`, and an insert into a live
  stream. The MPD then carries the ad Periods it last carried whole for the same request, else the content. An
  announced break is an HLS Interstitial, which an MPD carries none of.

### Deciding ads with VAST

`beeframe/ads/Decision`'s `vastBreaks` is the usual `breaks`: an ad decision client in MediaTailor's place, built
from one function, `scheduleOf(request)`, which names a VMAP for a finished stream or the avails the deployment knows
of (a live stream's splice points), each with its VAST tag. It is a function, not a mode of the origin. The request
carries the stream's own SCTE-35 cue-outs (`BreakRequest.avails`, from the index's events, each a `CueBreak` with
its `scte.*` variables), so a schedule over the stream's markers is MediaTailor's live flow without parsing the stream
again: `avails: request.avails.map(({ at, duration, variables }) => ({ at, duration: duration ?? 300, vast, variables }))`.
Its `onEvent` hears MediaTailor's ADS interaction log, each an `AdsEvent` of `beeframe/ads/Events` (`NO_ADS_EVENTS`
hears none).

- **Wrappers** are followed to `wrapperDepth` (`WRAPPER_DEPTH`, 5, VAST 4.3 2.3.5.1); a sixth is refused with error
  302 to every wrapper in the chain, and the break plays the content. A wrapper's impressions, errors and tracking are
  folded into the ad it leads to (3.4.4), `followAdditionalWrappers` and `allowMultipleAds` are honoured (3.19), and
  no-ad after a wrapper is error 303. One decision follows at most `wrappersFollowed` (`WRAPPERS_FOLLOWED`, 32)
  Wrappers across all its chains, since each Ad of a multi-ad wrapper fans out; past it they are refused with 302.
  Every response is read to a bound: a VAST or VMAP over `vastBytes` (`VAST_BYTES`, 1 MiB) is unreadable, a
  creative over `mediaBytes` (`MEDIA_BYTES`, 512 MiB) fails to conform.
- **Pods** play in `sequence` order and are truncated at their end to fit the avail (3.3.1); without a pod the
  stand-alone ads fill it. With a pod, its stand-alone ads are a buffet, as MediaTailor's `FOLLOW_AD_SEQUENCE`: a pod
  ad that yields none, has no usable file, is not conformed when its break settles or does not fit what is left takes
  the first unused stand-alone ad that is conformed and fits in its place, so the slot is filled rather than lost. A VMAP break (1.0.1 2.3.1: `start`, `end`, a clock, `n%`) is inserted into the finished
  playlist at that second, replacing nothing, as MediaTailor inserts into VOD; an avail replaces its seconds of a
  live stream. `#m` positions are not placed, since only a live stream numbers its opportunities.
- **Conforming.** A spliced ad must be the stream's codecs, ladder and timescale, so the Mezzanine (3.9.2), else the
  smallest progressive MediaFile at least as tall as the ladder, is encoded with `beeframe/encoder` into the
  stream's own `ladder` at its `segmentSeconds`, keyed by the file's URL, the ladder and the segment length, and
  written through the host's `targetOf`. A live avail is decided, and its creatives start conforming, as soon as
  `scheduleOf` lists it, so listing an avail ahead prefetches it; `prefetches` below decide a session's ads in a window
  of their own. A session's break settles when the playlist it asks for reaches it (`BreakRequest.edge`, the end of
  the newest segment listed, so a window behind the wall clock waits with it) or once every ad in it is
  conformed, and is not announced before; an ad still not conformed then is skipped with error 407 and the break plays the content — VAST 4.3
  1.1.2's stitcher, and MediaTailor's skip of an ad it has not transcoded. A finished stream's break settles on the
  session's first request. The files are read back
  through `urlOf` with the host's `fetch`, so another instance, or a restart, finds them already conformed; an
  instance never reads a file it is still writing. A creative is claimed before it is probed, so sessions deciding it
  together conform it once, and one that failed is tried again by a decision `retryAfterSeconds` (`RETRY_SECONDS`, 60) later. The conformed ad is served by this origin under `AD_STREAM`
  names, which `streamOf(rule)` adds beside the host's catalogue.
- **A session** is the `sessionId` query parameter (`SESSION_PARAM`). The master
  playlist requested with one writes it into every playlist URI it lists, since a player resolves a relative URI
  without the query it came with; a media playlist writes it into the spliced ad's segment URIs. It is in the query
  rather than a header because the fetch contract carries a URL from player to origin and through every CDN, and a
  header such as `X-PLAYBACK-SESSION-ID` only some players send. The origin never invents one, since a session is the
  host's to issue and an invented one would make the same request serve different documents. A decision is kept
  per session, so every rendition of one viewer plays the same ads. `vastBreaks` issues them as MediaTailor does
  when the host asks: `sessionInit(request)` answers a `POST` of `{ adsParams, reportingMode, adSignaling }` with a
  `manifestUrl` naming a newly minted 128-bit session and its `adsParams` as `playerParams.<name>`, and the
  `trackingUrl` under `trackingOrigin`; `implicitSessions(origin.fetch)` mints one for a master or MPD requested
  without, answered `private, no-store` since the URL a CDN keys it by names no session. Under `sessionIds: "minted"`
  an id this instance did not mint is no session: it plays its ads unbeaconed and its tracking is a 404, so no one
  reads another viewer's tracking by guessing its id. Minted sessions are per instance, as decisions are.
- **The request's format.** `BreakRequest.format` is `"hls"` for a media playlist and `"dash"` for an MPD, so one
  session's schedule may announce interstitials to HLS and splice ad Periods into its MPD, which carries no
  interstitial.
- **Server-side beacons.** When a session requests a stitched ad's segment, every `<Impression>` and `start` of the
  ad, then `firstQuartile`, `midpoint`, `thirdQuartile`, `complete` and any `progress` offset, are sent at the segment
  whose time crosses each point (`Stream.beacons`), once per session and in the order played, through the host's
  `fetch` with `X-Device-User-Agent` and `X-Device-IP` (1.1.3). The segment never waits on them, and a failure is
  logged. Which beacons a session sent is per instance (`beaconsKept`), so a session whose segment requests are
  spread over instances may be counted by each; a host that load-balances one session to one instance, as a CDN
  hashing on the query does, counts each viewer once.
- **Interstitials.** An `interstitial-list` schedule announces the pod as an HLS Interstitial whose asset list names
  each ad's own HLS at this origin. Under `reporting: "server"` each asset carries the session, the ad's media
  playlist carries it into every segment URI, and the origin beacons as the player fetches them, as MediaTailor's SGAI
  server-side tracking does; the asset list then states no tracking. Under `"client"`, or for a request naming no
  session, it carries each ad's tracking as SVTA2053-2 Ad Creative Signaling under `X-AD-CREATIVE-SIGNALING`, the
  client-side tracking a player such as shaka reads beside the `ASSETS` and `SKIP-CONTROL` RFC 8216bis Appendix D.2
  defines. The asset list is a `data:` URI, so no instance has to remember it. Under `assetListOrigin`, MediaTailor's
  server-guided ad insertion, the playlist is decided for no session — the same bytes for every viewer, so a CDN
  holds one — and `X-ASSET-LIST` is a URL under it, which the host routes to `assetList(request)`: the break is
  decided when the player fetches it, for the session its `sessionId`, else the `_HLS_primary_id` an HLS client adds
  (RFC 8216bis Appendix D), names, and the viewer its headers state, and settles then whatever its ads' conforms. The
  break's ad tag is filled when the playlist names it, so its `[session.*]` variables are empty; the device headers
  are the asset list request's. The announced breaks are per instance: a list fetched from an instance that never
  served its playlist is a 404, so a host routes a session to one instance, as it does for beacons.
- **Ad ID decoration.** A schedule's `adSignaling` (or a session initialization's `adSignaling.enabled`), as
  MediaTailor's, states each spliced ad's SVTA2053-2 Ad Creative Signaling: in HLS an `EXT-X-DATERANGE` of
  `CLASS="urn:svta:advertising-wg:ad-creative-signaling"` (`CREATIVE_SIGNALING_CLASS`) over the ad's seconds whose `X-AD-CREATIVE-SIGNALING` is the slot as base64
  JSON (`delivery: "creative-signaling"` in `beeframe/breaks`), and in the MPD an Event of that scheme over the whole
  of the ad's Period; under `reporting: "server"` the slot lists no tracking, as the asset list's does not.
- **Client-side tracking.** `tracking(request)` answers MediaTailor's client-side tracking document for the session
  its URL's last segment names, wherever the host routes it (`/v1/tracking/<sessionId>`): `avails`, each with its ads,
  their media files and every `trackingEvents` beacon at its `startTimeInSeconds`, and the VMAP break's own events
  under `adBreakTrackingEvents`; `nonLinearAvails` for overlays. Times are on the session's playback timeline: seconds
  into a finished stream, every inserted break before counted, an inserted one at the segment boundary its splice lands
  on (`BreakRequest.boundaries`), the first at or after its planned second; epoch seconds on a live
  one, with `dateTime`. The events are the ones `X-AD-CREATIVE-SIGNALING` carries (`trackedEventsOf`). A schedule's
  `reporting: "client"` stops the origin sending a spliced ad's beacons, so a player beaconing from this document is
  counted once. A session's tracking is per instance, as its decision is.
- **What a schedule states.** A schedule (`beeframe/ads/Schedule`) spreads `SCHEDULE_DEFAULTS` (a VMAP) or `AVAIL_SCHEDULE_DEFAULTS` (avails)
  and overrides what the stream needs, MediaTailor's playback configuration per stream rather than per account:
  - `bumpers` (`{ start, end }`, MediaTailor's Bumper) are media files played before and after every break that has an
    ad, conformed like a creative, their length from the file itself; they take their seconds of a replacing avail
    before the pod is fitted, send no beacon, and are no ad of the tracking document.
  - `personalizationThreshold` (seconds, `null` for none): a replacing break whose conformed ads fall short of it by
    more plays its content, as MediaTailor's PersonalizationThresholdSeconds; an inserted break replaces nothing to
    fall short of.
  - `slate` (a media file URL, `null` for none), MediaTailor's slate: the seconds of a spliced avail its ads leave
    unfilled — all of it when the ad server answers none, or none of its ads is conformed when it settles — play the
    slate instead of the content, conformed to the ladder like a creative and looped, whole segments one per
    segment replaced, so the content resumes where the avail ends, in HLS and in the MPD's ad Periods alike. It sends
    no beacon and is no ad of the tracking document. An avail whose ads fall more than `personalizationThreshold`
    short plays its content, not the slate, and a `preRoll` is never slated. It is the schedule's, as `bumpers` are,
    because `scheduleOf` is already the per-stream playback configuration, and a slate is conformed like a creative,
    which `Stream.slate` (a live MPD's slate for missing media, already packaged per rendition) is not.
  - `suppression`, live only, measured from where the session joined, its playlist's live edge at its first request:
    `BEHIND_LIVE_EDGE` leaves every break starting on or before `value` seconds behind that unfilled, the whole of one
    in progress; `AFTER_LIVE_EDGE` every break starting on or before `value` after it, or with `PARTIAL_AVAIL` fills
    the part of one after that — MediaTailor's AvailSuppression and its two fill policies (`BEHIND_LIVE_EDGE` is
    always `FULL_AVAIL_ONLY`).
  - `preRoll` (`{ vast, maxDuration }`), live only: an avail of `maxDuration` seconds `PRE_ROLL_SEGMENTS` (2)
    segments behind the edge the session joined at, where MediaTailor's HLS pre-roll starts
    (`2 × EXT-X-TARGETDURATION`), filled with the ads that fit and replacing only what they fill. An avail starting
    under it is not filled. Like a finished stream's break it settles on the session's first request, so a creative
    not yet conformed then is skipped for that session, with error 407, and plays for later ones: the first
    playlist is never held on a conform, which takes longer than `decisionTimeoutSeconds` and than a player waits on a live
    reload; listing the pre-roll's tag as a `prefetches` entry conforms it ahead.
  - `prefetches` (MediaTailor's PrefetchSchedule): each is retrieved — its tag asked and its creatives conformed — on
    a request of the session inside its `retrieval` window, and played by the first avail starting inside its
    `consumption` window whose `variables` hold every `availMatching` pair; an avail it would fill waits while it may
    still be retrieved, and asks its own tag once it no longer can. `recurringPrefetchesOf` writes MediaTailor's
    RECURRING schedule as such prefetches: one at its start and one `delayAfterAvailEnd` after each avail ends, each
    kept `retrievedAdExpiration` seconds.
- **Overlays.** A VAST ad's `<NonLinear>` creatives (3.13) in a break whose VMAP `breakType` admits `nonlinear`, or in
  any avail's VAST, are announced in HLS as an `EXT-X-DATERANGE` of `CLASS="com.beeframe.overlay"` (`OVERLAY_CLASS`)
  at the break, `DURATION` the longest `minSuggestedDuration`, else the avail's, and `X-ASSET-LIST` a `data:` document
  `{ "OVERLAYS": [...] }` of each creative's resource, size and click-through, which a player renders over content
  that plays on; in an MPD as an SCTE-35 event (SCTE 214-1's `urn:scte:scte35:2013:bin`, or its XML under `adMarkers.dash: "xml"`): a `time_signal` whose segmentation descriptor is a Provider Overlay Placement Opportunity Start (`0x38`) lasting the overlay, as MediaTailor signals its overlay ads, its segmentation_event_id the break's millisecond, which is the `availId` the player finds its creatives under in `tracking`'s `nonLinearAvails`; and under the tracking document's
  `nonLinearAvails`, MediaTailor's own channel for them.
- **Dynamic ad variables.** `adTagOf(template, variables)` (`beeframe/ads/Vast`) fills a tag's `[session.id]`,
  `[player_params.<name>]`, `[avail.index]` or any `[name]` the host states, URL-encoded, and empties one it does not,
  as MediaTailor's; `availVariablesOf(avail, index)` states the avail ones. `vastBreaks` fills
  every VMAP and avail tag `scheduleOf` returns itself: `[session.id]`, an avail's `session.avail_duration_*` and
  `[avail.index]` (its place in the schedule's avails by time, from 1; a pre-roll 0), and each `[player_params.<name>]`
  from the `playerParams.<name>` the request's query states (`BreakRequest.playerParams`), which a master carries with
  the session into every playlist it lists, at most `PLAYER_PARAMS_MAX` (16) of them. `[session.uuid]` is the
  session, and `[session.client_ip]`, `[session.user_agent]`, `[session.referer]` and `[session.accept_language]`
  are the headers of the request that first named it (`BreakRequest.viewer`), as MediaTailor reads them at session
  initialization; a live avail's `[avail.source_content_time_epoch_ms]` is its start. Each VAST and VMAP request
  carries that viewer's `User-Agent` and `X-Forwarded-For`, and VAST 4.3's `X-Device-User-Agent` and `X-Device-IP`.
  `[avail.random]` is not filled: a decision is kept per session and avail, and a fresh number per request would make
  every refresh a new one. An avail's own `variables` fill
  its tag too: `scteVariablesOf(decodeCue(section))` (`beeframe/scte35/Segmentation`) states MediaTailor's `scte.*`
  ones of the cue that marks it — `scte.event_id`, `scte.segmentation_type_id`, `scte.segmentation_upid`,
  `scte.segment_num`, `scte.segments_expected`, the sub-segments, the delivery restriction flags, a splice_insert's
  `scte.avail_num`, `scte.avails_expected` and `scte.unique_program_id`, and an MPU's podbuster `assetId` and `cueData`
  — and `cueBreaksOf` states them on every `CueBreak`.

Each of these is part of a manifest's `ETag`. A segment's is its number in the stream, and covers neither the
window nor the filter, since neither changes its bytes.

## Watermarking variants

`ServeOptions.variants` publishes A/B variants as ETSI TS 104 002 sub-paths (`A/v0/1.m4s`), each with the bit it
encodes stated (`{ variant: 0, subPath: "A" }`) rather than taken from the list's order, so reordering the list cannot
remap a forensic trail. A variant's own bytes are served
only when it stands in for the neutral content: its stream's rule holds it, and its first rendition is byte-range
aligned with the neutral one (so one manifest and one `sidx` address either), derived once per variant and stream and
held in memory, like the segment index. Each of its segments is then served only if that segment decodes: its slice
headers parse — the CMAF encryptor reads them on a protected CMAF response, and the fork's `checkSliceHeaders` on every
other (clear CMAF, and MPEG-TS, whose AES-128 seal and SAMPLE-AES mux read no slice header) —
and every sample's NAL length prefixes tile it exactly. That verdict is derived on every request for a segment, as
the response is. The check reads the init and the segment once and the response is built from those bytes, so a request
costs one demux (which an MPEG-TS response remuxes from) and one slice-header read (the encryption itself on a protected
CMAF response), plus the remux of an MPEG-TS response, encrypted in it under SAMPLE-AES or sealed after it under AES-128. A
variant that is not held or not aligned is served with the neutral content, and a segment that does not decode with
the neutral content's segment while the variant's good segments are still its own, each with a warning naming why,
since an error would be a black screen; a segment that cannot be read is a `502` a CDN does not keep. The manifest is the neutral one's in every case. What each check catches is measured in
[findings](findings.md#an-aligned-variant-is-not-a-valid-one-and-each-segment-is-checked-for-the-difference).

Both variants sit under one content key so a single licence decrypts either, which leaves the IV as their only
separator. Separate IVs are necessary but, under `cbcs`, not sufficient: `cbcs` encrypts one block in ten for video, so
most of a protected range is clear by construction and byte-identical between variants, and anyone holding the two can
locate the mark without a key. Measured with `tools/conformance/rendition.ts` across a ladder, as the share of `mdat`
payload travelling in the clear:

| B/frame | `cenc` | `cbcs` |
| --- | --- | --- |
| 9449 | 0.8% | 89.9% |
| 2090 | 1.2% | 89.8% |
| 1502 | 1.5% | 89.7% |
| 754 | 2.6% | 89.3% |
| 378 | 4.8% | 88.0% |

`cbcs` is flat at the 1:9 pattern; `cenc` climbs as rungs shrink, since each NAL's clear header and the 16-byte
alignment of its encrypted range are a larger fraction of a short slice. Prefer `cenc` for watermarked content, which
costs FairPlay (`cbcs`-only) rather than multi-DRM at large. This is concealment from a keyless observer, defence in
depth: two colluding subscribers can diff decrypted content under any scheme, and anti-collusion coding carries the
real guarantee.

## Live

A channel is pushed here. `beeframe/ingest` receives
[DASH-IF Live Media Ingest](https://dashif.org/Ingest/) **Interface-1** — a publisher `PUT`s whole CMAF objects,
one init per track and then its segments — and keeps each channel's window. It opens no socket: its receiver is
the same fetch contract, `receiverOf({ ...INGEST_DEFAULTS, store })`, whose `fetch` takes `PUT`, `POST` and `DELETE` to
`/<channel>/<track>/<file>` and returns the DASH-IF statuses a publisher acts on; a host taking pushes under a
prefix strips it in its own router.

`liveSourceOf(channel)` is the window as a reader is served it, and a stream rule returns it as the
stream's `live` source. Everything after is a finished stream's path: the same manifest code, the same
`protection`, the same filters and cache rules. Neither folder imports the other; any backend that states a
`LiveSource` — its window with a revision, bytes by key, and objects a publisher packaged itself — is served the
same way.

```
PUT    /ingest/ch1/v0/42.cmfv     ->  204, the object joins the window
GET    /streams/ch1/master.m3u8   ->  the stream's HLS, held for its target duration
GET    /streams/ch1/manifest.mpd  ->  a dynamic MPD: availabilityStartTime, minimumUpdatePeriod, timeShiftBufferDepth
GET    /streams/ch1/v0/42.m4s     ->  that object's bytes, encrypted on the way out when the stream is protected
```

What a pushed feed needs, each a test:

- **A segment's duration is the next segment's decode time less its own.** A fragment states where it starts,
  not how long it lasts; the newest repeats the last measured duration, and one before a discontinuity lasts what
  its samples add up to, so a hole is in no segment's duration.
- **The timescale comes from the init's `mdhd`**, and is one of the facts of a track's identity, below.
- **A channel two pipelines push serves one of them.** `publisherOf` names the pipeline a push came from; the
  first to describe a track serves it, and every other pipeline's pushes are held in standby. Once the serving one has
  delivered nothing for `failoverSegments` of its segments, the next segment another pushes past the served newest is
  served, with what it held before it, and the track stays on that pipeline until it stops in turn, as MediaPackage
  v2's input redundancy switches inputs and stays. DASH-IF Live Media Ingest 6.9 has redundant sources epoch-locked,
  so the switch keeps the numbering, the timeline and the Period. Both pipelines write one channel's log under the
  same conditional create a second instance does, and their objects under their own pushed names.
- **Timed metadata is held, never offered, and what it carries is passed through.** id3 and SCTE-35 carriage tracks are
  not playable on HLS or DASH. Their ID3 tags are served in the media, as MediaPackage passes them through: an `emsg` of
  `https://aomedia.org/emsg/ID3` in each CMAF segment that covers one, signalled by an MPD `InbandEventStream`, and a
  timed ID3 PES on PID 502 in each MPEG-TS one. `timedMetadata: "none"` serves none.
- **A pushed WebVTT track is a subtitle rendition.** A `.cmft` track carrying `wvtt` is listed beside the ladder,
  never in it: DASH offers it as a `text` AdaptationSet in the `subtitle` role, `mimeType="application/mp4"` and
  `codecs="wvtt"`, its pushed fragments served as they are; HLS as a `SUBTITLES` group every variant names, whose
  media playlist lists each pushed fragment as a WebVTT segment of the same number, its cues read out of the fragment
  on the media timeline (`X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0`, the TS offset under `segments: "ts"`). A
  low-latency channel's subtitle playlist blocks its reload as the media's do and lists no parts, since a text
  fragment is pushed whole. `aws.manifestfilter`'s video and audio axes leave it alone, and `subtitle_language`
  filters it. It is served in the clear on a protected channel.
- **Subtitles carry the media's breaks.** A finished stream's subtitle track is cut where its first video rendition's
  segments are, numbered as they are, and a WebVTT segment timed against the media as a pushed one is (`MPEGTS:0`,
  the TS offset under `segments: "ts"`), as a pushed text track already is. An HLS subtitle playlist is listed beside that
  rendition's playlist as its breaks left it: each of its segments as the subtitle segment of the same number, each ad
  segment an `EXT-X-GAP` of the ad's length, under the same discontinuities, dates and date ranges, so a player never
  shows the programme's cues over an ad (RFC 8216bis 6.2.4). In an MPD split around ad Periods, each content Period
  lists only the subtitle segments it presents.
- **Each subtitle track is a rendition of its own.** A stream states a list, and a finished upstream's own text
  renditions follow it, so a stream with several languages, or subtitles beside captions for the deaf and hard of
  hearing, is several `SUBTITLES` renditions in one group and several `text` AdaptationSets, each re-cut on the media's
  segments; one track is `t0` and served byte for byte as it was. Captions are told apart as MediaLive's
  `ACCESSIBILITY_CAPTIONS` does: Apple's `transcribes-spoken-dialog,describes-music-and-sound` characteristics in HLS,
  and in DASH a `caption` `Role` with DVB's AudioPurposeCS `2`, the descriptor dash.js and shaka read. An audio
  description an upstream states is an AdaptationSet of its own (a player selects it rather than switching to it) under
  a `description` `Role` and AudioPurposeCS `1`, and `DEFAULT=NO` beside `describes-video` in HLS; its CEA-608 channels
  are a `CLOSED-CAPTIONS` group and the video's `urn:scte:dash:cc:cea-608:2015` descriptor, since the bytes already
  carry them.
- **The media sequence is the evicted count**, so a segment keeps its number as the window slides.
- **A gap is a discontinuity.** Where a push never arrived — later than `gapRatio` times the cadence —
  the next segment opens one, and the DASH timeline states the gap.
- **A discontinuity is not always a gap.** A new init, a timescale change or a restarted timeline breaks the
  timeline, but only a segment that starts on the channel's timeline more than `gapRatio` cadences after the one
  before it — a missed push, an outage's hole, a restart that opens later than the old timeline ends — skips media.
  `endpointErrors.incomplete` (MediaPackage's `INCOMPLETE_MANIFEST`, "a gap in the manifest") refuses only that, so
  an input switch is served.
- **An outage the encoder skipped is a hole, not a new timeline.** A live encoder's media runs no faster than the
  wall clock, so a push that starts past where the track's newest ends by at most `jumpSeconds` plus the seconds since
  that newest arrived is the same timeline resumed at the live edge (DASH-IF Live Media Ingest 5.3), as MediaLive
  resumes after an outage. It keeps the timeline's shift, so the resumed media is dated by its own times and not by
  when it arrived. HLS breaks it with `EXT-X-DISCONTINUITY` dated by `EXT-X-PROGRAM-DATE-TIME` (RFC 8216bis 4.4.4.3
  requires one for a timestamp change, 6.2.1 dates it). DASH opens a Period where the media resumes, with a
  `@presentationTimeOffset` on the same sample timeline, and plays the stream's `slate` over the hole: once the media
  is `slateAfterSeconds` late (`SLATE_AFTER_SECONDS`, ingest's `jumpSeconds`), by the wall clock, a Period a pass, each on
  the slate's own sample times, the last cut where the media resumes. The DASH-IF Timing Model has Periods
  consecutive (8), no gaps between a Representation's segments (9.2), no Period published with missing segments
  (14), and lost content replaced with valid content (16); DASH-IF IOP 4.3 4.8.3 prefers the same, dummy content in
  a Period of its own, to the gaps it lists after it. Those gaps are what players stop at: an `S@t` jump inside the
  Period stalls shaka 5.3 and dash.js 5.2.1, and an early terminated Period whose `@duration` ends at its last segment
  stops dash.js. A Period with no AdaptationSet, Timing Model 14's remedy when every Representation is affected, shaka
  refuses (4004), and moving the resumed Period back to where the media stopped states each later segment available
  before it was pushed (13.3). A slate listed only once the media resumes leaves a player that waited out the outage
  that far behind the live edge, and past the time-shift buffer of an outage longer than it dash.js loses the Period
  it is in. Without a `slate` the Period before runs on over the hole, which shaka crosses and dash.js waits at. The
  same fills the wall clock a restarted encoder was down for, below. RFC 8216bis 6.2.1 would rather list `EXT-X-GAP`
  segments over the hole, but each takes a media sequence number
  (section 3) that DASH's `$Number$` timeline does not, and one segment has one number in both here.
- **A restarted encoder starts a new Period.** A track's `tfdt`s arrive increasing (DASH-IF Live Media Ingest
  6.2), so a push at or before the track's newest, or further past where it ends than the hole above allows, is a
  new timeline. The first track to jump opens a Period at the wall clock it arrived on, or where the window's media
  ends if that is later; every other track's jump joins it, and none of it is listed until every track has
  jumped. The old Period's segments stay listed and addressable until they leave the window. HLS opens the
  new Period with `EXT-X-DISCONTINUITY` and an `EXT-X-PROGRAM-DATE-TIME`, and counts every discontinuity that
  leaves the window into `EXT-X-DISCONTINUITY-SEQUENCE` (RFC 8216bis 4.4.3.3, 6.2.1, 6.2.2); DASH states a
  `Period` with that `@start` and a `@presentationTimeOffset` that keeps the segments' own sample times
  (ISO/IEC 23009-1 5.3.2, 5.3.9.2; DASH-IF Timing Model 9.1).
- **A track's identity is immutable.** An init's facts — codecs, timescale, coded size, colour, Dolby Vision,
  channels and sample rate — are read from the init when it is pushed. An init stating other facts than a track
  that holds segments, as an encoder restarted on another profile or failed over to an input that differs pushes,
  opens the track's next identity rather than rewriting the one it has: AWS Elemental MediaPackage refuses a mixed
  codec, and a manifest that kept the first `CODECS` over the new media would have players fail to decode it. The
  closed identity keeps its init and its segments, ends at the last one it holds, and is served with its own facts
  until it leaves the window; the next is numbered on from it, its first segment a discontinuity, and one DVR depth
  (`windowSeconds`, `windowBytes`) spans both, the closed one's segments going first. An init stating the same facts
  replaces the one before in place. DASH opens a Period at the change, since a Representation's codecs and timescale
  hold for its Period (ISO/IEC 23009-1 5.3.5), each Period stating its identity's facts and init (`init.<n>.mp4`, `n`
  the identity's first segment); every other track's next segment joins it, as at a hole. HLS keeps one variant,
  since a player stays on the variant it plays and one whose playlist stopped growing stalls it: its media playlist
  breaks with `EXT-X-DISCONTINUITY` and a new `EXT-X-MAP`, and its `CODECS` lists every identity's codecs the window
  holds (RFC 8216bis 4.4.6.2: every format in any of its segments), its `RESOLUTION` and `VIDEO-RANGE` the newest's.
  A harvest across the change keeps it as two Periods, each under its own init.
- **A track the publisher stopped sending stays offered**, holding what it had, because withdrawing a rendition
  under a player is worse than offering it something stale. `trackBehindBy` withdraws one that falls
  that many pushes behind.
- **A pushed path is clamped under the store root.** Percent escapes are resolved first, and an empty,
  traversing or separator-carrying part is refused; a read URL is held to the same guard.
- **Who may push is the host's.** The receiver checks no credential; the host's router does, in front of
  `fetch`, and strips a token a URL-only publisher carries as a path segment as it strips a prefix.

`timeShiftBufferDepth` is the **shortest** track's depth, since audio and video evict independently, and counts
only listed segments. `minimumUpdatePeriod` is a segment. A live manifest is written per request, with an
`ETag` over what it is made of — channel, kind, rendition, filter, key digest and push count — so a revalidation
is `304` before anything is built. A live segment's validator follows the **push** that wrote it, never its
length, because a publisher reuses object names. Encrypted live segments are encrypted per request and never
written back, so a channel's storage is bounded by its window.

### Low latency

A publisher makes a channel low-latency by **pushing a segment in pieces**: the same object name, re-`PUT` as it
grows. Each CMAF chunk is a part; a re-push whose bytes do not continue what the object held is refused, because a
part a player was told to fetch by byte range must not move.

A chunk's length is known only once the next arrives, so the newest chunk is **hinted, not listed**, and a segment
is complete when its successor arrives. A chunk is `INDEPENDENT=YES` when its first sample decodes alone, read from
its `trun`, its `tfhd` defaults or the init's `trex`. Parts stay listed under their segment until they are three
target durations from the end of the playlist (RFC 8216bis 6.2.2), because a player compares its buffer against the
first part listed ([findings](findings.md)).

Each playlist offering parts reports every other rendition's newest part as `EXT-X-RENDITION-REPORT` (`LAST-MSN`,
`LAST-PART`; RFC 8216bis 4.4.5.4), so a player switches rendition at the edge without first holding a reload of the
other playlist; a rendition with no part yet is not reported.

A blocking reload (`_HLS_msn`, `_HLS_part`) is served by `beeframe/http/Reload`, the same implementation
`/play` uses, with readiness read off the playlist built unprotected: a key never decides whether a part exists.

A part is a byte range of the segment **as served**, so on a protected channel the ranges are measured on the
encrypted bytes. A range of the segment being written is `no-store`; the segment requested whole, and a complete one, are `immutable`.

Requested whole and without a range, the segment being written is **delivered as it grows**: a chunked body that
emits each chunk as it is stored and ends when the segment completes. The reader polls the window every 100 ms
rather than subscribing, since the live source is the only thing two instances share. Each poll that finds the
segment grown is encrypted whole again, as `cenc` requires. A segment whose publisher
stops, or whose object stops being held, ends its body in **failure** after three target durations, so a client
sees a broken transfer rather than a prefix presented as the whole.

A manifest stating `lowLatency: false` lists no parts, whatever the publisher pushes.

#### MPEG-TS parts

A TS playlist lists the same parts, with the same durations, `INDEPENDENT` flags, `PART-INF`, retention and
blocking reload, but a TS part is not a byte range: `<n>.<k>.ts` is CMAF chunk `k` of segment `n` remuxed. Part `k`
goes through one muxer with chunks `0` to `k` of its segment, which opens on a key frame, and the output is cut
where each chunk's first frame begins: one PES per frame, so the cut is exact, and each piece's PTS is where its
chunk starts, `TS_TIMESTAMP_OFFSET` on. Every piece opens with the PAT and PMT, since a player joins at any
independent part, and every PID's continuity counters run on from the piece before. Muxing from where the segment
opens is what makes a part the same bytes on every request and every instance with nothing held between them, and
a segment's parts concatenate into one stream. A part costs one muxer run over the chunks before it in its
segment.

The preload hint names the next part by its own URI, and a request for it is **held** until it lands — polled every
100 ms, and `PartIncomplete` (`503`) after three target durations; a part past the hint is a `404` at once. Requested
whole, the TS segment being written is a growing body as the CMAF one is, made of its parts end to end and
ending, once the segment completes, with every part — so it trails the CMAF body by the chunk still being measured.
A complete segment's `<n>.ts` is its parts
joined when it was pushed in pieces, whether or not its playlist still lists them, and its own remux when it
arrived whole.

## Harvest

`harvest` writes a range of a channel as a VOD the origin serves for good, as a MediaPackage harvest job does. It
reads a `LiveSource` — `Ingest.liveSourceOf(channel)`, or any backend's — rather than the ingest store, so it works
over whatever the origin serves live, and the packager still imports nothing of ingest. What it writes goes
through the host's `write(path, bytes)`, never to a place the library picks:

```
v0/init.mp4, a0/init.mp4      each rendition's init, as the window holds it, or v0/init.<n>.mp4 per Period where they differ
v0/<n>.m4s, a0/<n>.m4s        every whole segment overlapping [from, to), byte for byte, under its live number
manifest.mpd                  a static MPD over them, written last, so its presence means the rest is there
```

The VOD is served as `{ upstream: "<where the host put manifest.mpd>", readsFrom: [] }`: the origin writes its HLS and DASH from it
and encrypts, remuxes, filters and trims it as any upstream. That is the least new surface — no new source kind,
and a static multi-Period MPD is what an upstream already reads.

- **Whole segments, never trimmed.** A segment opens on a key frame and is the bytes the live stream served, so
  nothing is re-encoded and no edit list is written for a player to honour or ignore. The VOD starts at the start of
  the segment `from` falls in and ends at the end of the one `to` falls in: it covers the range, a segment either
  side at most. A host wanting an exact cut serves the VOD with a trim window.
- **A restart stays a Period.** A publisher that reconnected on a new timeline left a Period in the window, and the
  VOD keeps it, with a `@presentationTimeOffset` that keeps every `tfdt`; HLS breaks there with a discontinuity.
  The Period opens where the one before it ends, since the wall clock an encoder was down for is no part of a VOD.
  A failover is one timeline already (DASH-IF Live Media Ingest 6.9), so it is neither.
- **An init per Period where they differ**, as the window serves them: one `init.mp4` when every Period of a rendition
  opened the same bytes, else each Period's own `init.<n>.mp4`, which an upstream serves back under its own Period.
- **Signals are not cue points in the VOD's manifests.** The `emsg` boxes stay in the segments, since the bytes are
  the live ones, but the MPD states no `EventStream`: a live `splice_insert` is an avail in a broadcast that a VOD
  player has nothing to splice into, and neither shaka nor hls.js splices on one. `harvest` returns them as `events` on
  the VOD's timeline, and a stream's `breaks` turns them into HLS Interstitials a player does play.
- **Bounded.** `maxSeconds` is required; `HARVEST_MAX_SECONDS` is a day, about forty thousand two-second segments a
  rendition in one MPD. A range longer is `InvalidHarvestRange`; one the window does not hold for every rendition, or
  that loses a segment to eviction while it is copied, is `HarvestOutsideWindow`.

## Playout

`playoutOf` plays a linear channel out from VOD programs and live events on a schedule, as MediaTailor's channel
assembly does with its VOD and live sources, with no encoding: the channel is a `LiveSource`, so a stream states it as `{ live, manifests }` and the origin serves it
as any live stream — HLS and DASH, encryption, MPEG-TS, filters and breaks. That is the least new surface: no new
kind of `Stream.source`, and nothing in `Serve` knows a channel from an ingest window. No channel, program or source
location is provisioned: `scheduleOf(channel, now)` is the one function a deployment writes.

- **Segments are the programs' own**, cut as the program's own stream cuts them and read through the host's `fetch`,
  renumbered onto the channel's timeline. A segment is listed once the wall clock has passed its end, and the window
  is `windowSeconds` back from the newest.
- **Every program and slate is a Period** (`Period@start` where the one before ends, `@presentationTimeOffset`
  keeping its own `tfdt`s) and, in HLS, an `EXT-X-DISCONTINUITY` dated by `EXT-X-PROGRAM-DATE-TIME`, with
  `EXT-X-DISCONTINUITY-SEQUENCE` counting the boundaries the window let go of. Each has an init of its own,
  `<rendition>/init.<n>.mp4` by the segment it opens at, since two programs' `avcC` need not agree:
  `IndexedSegment.period.init` says so, and a live source's `initKeyOf(rendition, n)` names the init segment `n`
  decodes under.
- **Programs share the channel's ladder.** A rendition's id, kind, codecs, timescale, track id and size must match the
  first program's, or the channel is refused (`SourceUnsupported`, `501`), rather than matched across ladders by a
  rule: a player keeps one decoder and one buffer per rendition across a discontinuity or a Period, a master lists
  one ladder, and `vastBreaks` already conforms each ad to that one ladder, so programs
  conformed the same way are what a channel needs. A mismatch is the deployment's packaging, said loudly rather than
  played as a stall. `BANDWIDTH` is the highest a listed program states.
- **A live program cuts to a live source and back.** `{ live, name, seconds }` airs any `LiveSource` for `seconds`:
  each of its segments that falls wholly within the program on the wall clock is listed as it arrives, at its own wall
  clock time and decode time, under the live source's own keys, in a Period of its own that opens where the program
  does. The program's length is stated, not read, since a live event has none to read; the next program starts at its
  end, and what the source delivers after then is not listed, since that program's numbers have been handed out. Its
  breaks are its own SCTE-35, so it refuses `avails`: its events and ID3 tags that fall within the program air on the
  channel where they fall, its ID3 as an `emsg` in the channel's segment that covers it.
- **Avails.** A program's `avails` cut it at the segment boundary nearest each second (at or past its end, after it),
  and the slate plays through each, marked where it starts by the avail's `signal`, as channel assembly writes its ad
  breaks: a `splice_insert` (`SPLICE_INSERT_SIGNAL`) or a `time_signal` with the segmentation descriptor it states,
  either lasting the avail, its event id the avail's millisecond, written as the stream's `adMarkers` say, so a
  downstream stitcher, CDN or player SDK sees the break. `availsOf(channel)` lists them in epoch seconds with the slate's length, which a
  stream's `breaks` fills: with `vastBreaks`, `{ ...AVAIL_SCHEDULE_DEFAULTS, avails: playout.availsOf(name).map((avail) => ({ ...avail, vast, variables: {} })),
  delivery: "spliced" }` replaces the slate's segments with the ad's in HLS, each `at` where the slate's Period starts,
  at or before every rendition's first segment of it, and in DASH with an ad Period at that second. With no ad, the slate plays. A spliced ad replaces
  live segments one for one, audio as well as video (`splicedRefusalsOf`), so `vastBreaks` conforms each creative with
  `wholeIntervals`: its length rounded to whole segments, every rendition from the same start, audio trimmed or
  padded with silence, the last video frame held. Each ad segment then stands in for one of the slate's, and the
  audio frame that straddles the ad's end is left out, so audio ends within a frame of the video, as the content's
  own segments do. A live break is dated alike in every rendition, at its `at` held between the content before it
  and the segment it replaces, so the ad's audio and video start together. This is MediaTailor's live behaviour too:
  ads conditioned to the stream's template, whole ads that fit the avail, and the remainder the slate or the content.
  A break that cannot be spliced is logged and plays the content, never a `5xx` (see below).
- **A schedule change applies after what has begun to air.** A stretch that began is kept, whole, and never
  rewritten (RFC 8216bis 6.2.1); after it, the channel follows the schedule as it stands, joining a program at the
  segment the wall clock has reached. A start later than the program before ends leaves a gap; earlier, the program
  waits for it.
- **Numbering.** The first stretch an instance airs is numbered by the seconds from `epoch` to its start, and each
  later one counts on from it, so a restart never reuses a segment's URL. cenc counts each rendition's IVs in a lane
  of 2^27 segments, so an epoch serves 4 years of 1 s segments, and a segment past it fails with `KeyError`.
- **One instance's.** What a channel has aired, and so its numbers, is this instance's memory: two instances agree
  while they read the same schedule from the same first program. A deployment with several routes a channel's
  playlists to one, or keeps a single playout.

## What a request may arrive before

- **A segment before its init.** Building a segment reads the init itself, so the first request after a restart,
  or behind a CDN already holding the init, responds `200`.
- **A short read** raises before anything is encrypted or served, so truncated bytes are never served as
  `immutable`.

## Frame order

`decode-order` is the testing tool's fault for a packager that stamps a segment's samples in decode order: it zeroes
the segment's composition offsets in place, leaving the samples and the length untouched, so a player presenting by
PTS swaps B and P frames. It rewrites fragmented MP4, generated or proxied; a generated stream of `container: "ts"`
refuses it.

```
{ "kind": "decode-order", "segment": 2, "track": "video" }
```

`pnpm reordering <media playlist url|file>` reads a stream's segments and reports where its composition order
**changed**, and exits non-zero on that, so it can run as a monitor against any HLS media playlist:

```
   0 reordered      segment-1-1.m4s
   …
   5 decode order   segment-1-6.m4s

CHANGED at segment 5: now presented in decode order.
```

A stream that never states composition offsets may carry no B-frames, so a state alone says nothing; a change does.

## What is proven

- Segments decrypt back to the source's own bytes under an independent tool, and a wrong key does not reproduce them.
- Two requests for the same `cbcs` segment are byte-identical.
- Under `cenc`, the IVs read back out of the served `senc` boxes put segment 1 and segment 2 in disjoint counter
  ranges, each where its seed says.
- A CPIX exchange against a real SPEKE handler: the request names the stream's kid, the response's keys and PSSH
  become the protection, and a wrong document key fails as a typed error.
- A minted key survives a fresh provider over the same store, and the raw key is in neither the stored bytes nor
  the segment index.
- A segment past a rotation boundary carries a `seig` group naming the second key and does not decrypt under the first.
  A rotation stated at segment N encrypts N byte for byte as a period stated at N's `tfdt` does, from a `sidx` and
  from a scan; N - 1 carries no `seig` and decrypts to the source's bytes under the first key, a trim window
  switches at the same bytes, and a channel keeps a period in force after the segment that opened it is evicted.
  On a channel, every fragment of segment N carries the `seig` naming the second key, N decrypts under it and
  N - 1 under the first, a period stated at N's `tfdt` encrypts the same bytes, and the init, playlist and MPD
  carry a `pssh` naming both kids.
- A trim window that moves a segment's start across a rotation boundary, stated by segment or in decode time,
  serves its init and its `cenc` segments byte for byte as the stream serves them at the stream's number, and seals
  each `.ts` under the stream's key and the IV its playlist states, so it decrypts to the stream's clear `.ts`.
- A boundary stated in decode time inside a segment's composition offset keys its `.ts`, windowed or not, under
  the period its `tfdt` falls in, as its CMAF segment is keyed.
- Encrypting leaves the bytes it read as they were, a Node `Buffer` included.
- Two instances over one shared key store serve a minted stream's manifests, init and segments byte for byte as
  one instance does, under the same `ETag`s, and a low-latency channel's TS parts are the same bytes whichever part
  a remux reached first.
- `304`, ranges and per-query `ETag`s hold for every kind of response, and a refusal has no `ETag`.
- A clear stream is served the neutral content for a variant that is misaligned, and the neutral content's segment for
  any variant segment whose slice headers do not parse or whose NAL length prefixes overrun a sample, from the
  first segment or the third, as CMAF, as MPEG-TS, encrypted on a protected stream and written from a progressive
  variant; a variant's good segments are its own, and a variant segment that cannot be read is a `502` rather than
  the neutral content.
- shaka plays the origin's DASH and HLS, clear and protected, a filtered ladder, a trimmed window and a mid-roll ad,
  each checked against what was requested before it is played; with no keys it decodes nothing.
- shaka plays a VAST-decided mid-roll inserted as an ad Period of a static MPD and a played-out channel's avail
  replaced by an ad Period of its dynamic MPD, into the next program, the ad server sent the impression and complete
  once for the session; the ad Period's `@presentationTimeOffset` is each conformed rendition's first `tfdt`, and a
  refresh lists a listed ad Period with the same `@id`, `@start` and segments.
- Widevine decrypts origin-encrypted `cenc` under a real CDM in `pnpm verify-drm`, against Axinom's public test
  licence, with a corrupted token as a control
  ([findings](findings.md#a-real-widevine-licence-decrypts-origin-encrypted-content)). It needs the public internet,
  so it is opt-in.

## What is not proven

- **PlayReady and FairPlay under a real CDM.** PlayReady needs Windows Edge, FairPlay an Apple FPS deployment package.
  `DRM_KID=… DRM_KEY=… DRM_LICENCE_URL=… pnpm licence-origin` serves one stream from a licence server's key and
  prints the URLs to open.
- **Rotation through Bento4.** `mp4decrypt` ignores `seig` groups, so the rotation proof is at the box level.

## Against a MediaPackage endpoint, item by item

What a CMAF endpoint's configuration requests, and where this origin stands:

| what the endpoint states | here |
| --- | --- |
| CMAF container, HLS and DASH of one ingest | yes; `Live.test.ts` "offers the pushed audio and video ... on HLS and on DASH alike" |
| low-latency HLS: parts, blocking reload | yes; `LowLatency.test.ts` "a low-latency live playlist", and hls.js is driven over it in `pnpm verify-origin` |
| a manifest window, narrowable per request | yes, a stream's `manifests.windowSeconds`; `Live.test.ts` "lets a request narrow the manifest window, and never widen it" |
| `minimumUpdatePeriod`, `minBufferTime`, `availabilityStartTime` | yes; `Live.test.ts` "states the window it serves in the MPD: dynamic, its time-shift depth and how soon to come back" |
| `ProgramDateTimeIntervalSeconds` | yes, a stream's `manifests.programDateTimeInterval` |
| `SuggestedPresentationDelaySeconds` | yes, a stream's `manifests.presentationDelay` |
| named endpoints, several manifests of one ingest | as several streams over one ingested channel, each its own id and `manifests`; no endpoint segment in the path |
| manifest filtering by the `aws.manifestfilter` grammar | yes; `Ladder.test.ts`, and `Serve.test.ts` and `Live.test.ts` for streams and channels |
| DRM: `cenc`/`cbcs`, SPEKE/CPIX, PSSH in the manifest and the init, per-segment IV | yes; `Cpix.test.ts`, `Iv.test.ts`, `Engine.test.ts` "pssh boxes in an encrypted init", `Live.test.ts` "a protected live channel", and `pnpm verify-drm` |
| egress and ingress metrics per channel | the host's, around the origin's and the receiver's `fetch` |
| SCTE-35 read from the ingest and signalled in manifests | yes: `emsg` boxes off pushed CMAF (SCTE 214-1 7.7.3) become `EXT-X-DATERANGE` with `SCTE35-OUT` in HLS and an `EventStream` in DASH. HLS states every signal as `SCTE35-OUT`, and announces only `urn:scte:scte35:*` |
| a startover window of hours | yes: `windowSeconds` and `windowBytes`, whichever is tighter, selected by the wall clock with `?start=&end=` |
| CDN authorization on egress | the host's: its router checks the CDN's header in front of the origin's `fetch` |
| MPEG-TS output | yes, HLS, clear, under AES-128 with the stream's `keyUri`, or under SAMPLE-AES for a FairPlay stream or channel or one whose protection states `sampleAes`: a stream states `segments: "ts"`, and a low-latency channel offers TS parts; `MpegTs.test.ts` (a SAMPLE-AES segment and each part decrypted under Apple's rules to the clear remux), and hls.js plays an AES-128 stream, an `identity` SAMPLE-AES stream and a low-latency TS channel in `pnpm verify-origin` |
| harvest jobs: a live range kept as VOD | yes, `harvest` in `beeframe/packager/Harvest`, served as an upstream; `Harvest.test.ts`, and shaka and hls.js play one to its end across a failover and a restart in `pnpm verify-origin` |
| VOD packaging to storage (and MediaConvert's HLS, DASH and CMAF output groups) | yes, `packageStatic` in `beeframe/packager/Static`: every file a stream's HLS, DASH and MSS (`manifests: ["mss"]`) name, to the host's `Target`s, each what `serve` answers for its path; `Static.test.ts` |
| force endpoint error: `STALE_MANIFEST`, `INCOMPLETE_MANIFEST`, `SLATE_INPUT` | yes, a live stream's `manifests.endpointErrors` (`ENDPOINT_ERRORS`, `STALE_SECONDS`): its manifests refused with `EndpointError`, a 404 by default, while its publisher has been silent past the bound, the window lists a gap, or it lists a segment pushed with an MQCS of 0, MediaLive's score for input-loss fill and `encodeLive`'s for its slate; ingest's channel states `heardAt` and `qualityOf`; `EndpointErrors.test.ts`, and conformance's `Live.test.ts` through the receiver. `MISSING_DRM_KEY` is a key rule's own failure, served as `KeyError` |
| `EXT-X-SESSION-KEY` in the master | yes, each `EXT-X-KEY` a protected stream's media playlists open under, the first crypto period's under rotation, none under `aws.drmsettings=exclude_session_keys`; `SessionKeys.test.ts` |
| manifest filtering by `trickplay_type` and `trickplay_height` | yes, I-frame playlists and image streams in HLS, `trickmode` and `image` AdaptationSets in DASH; `Ladder.test.ts` "filtering trick play", `Serve.test.ts` |
| Microsoft Smooth Streaming | yes, at `<stream>/index.ism/Manifest`, VOD and live, clear or PlayReady under `cenc` ([MSS](#mss)), `tfxd` in every fragment and `tfrf` in live ones; `Smooth.test.ts`, `Serve.test.ts` "MSS" |
| DVB subtitles | no |

Request handling measures in the tens of thousands of manifests a second on one core (`pnpm bench-origin`); no
comparison against MediaPackage has been run, and a CPU profile puts this repository's own code at about a tenth of
a response's time, behind the generator runtime and garbage collection.
