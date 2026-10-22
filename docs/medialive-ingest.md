# What AWS Elemental MediaLive pushes

Everything here was taken off the wire from a real MediaLive channel pushing at this origin, except
where it says otherwise. Two runs on 21 September 2026: 3364 requests over CMAF ingest through a
tunnel, then 549 requests over CMAF ingest **and** HLS straight at an EC2 box with nothing in the
path, which is what makes the framing below trustworthy.

Claims are marked **observed** (we watched it happen), **documented** (AWS says so), or **unknown**
(neither). A reading of the spec is not evidence, and neither is a reading of this page: the captures
are in `capture/runs/`, and `pnpm replay-ingest <run>` pushes one back through the origin.

## Neither protocol is AWS's

Both are the DASH-IF Live Media Ingest Protocol, v1.2:

- **CMAF ingest is Interface-1**;
- **HLS over `PUT`/`DELETE` is Interface-2**, which the specification is candid about: it *"simply
  documents what is considered an industry best practice"*. The industry name for it is **WebDAV
  ingest**, and MediaLive's own interface offers "HTTP PUT / WebDAV / Akamai".

Two things follow, and they shaped this receiver.

**The spec refuses to prescribe object naming.** `Streams(…)` is Microsoft Smooth Streaming heritage
and appears in the spec only as **deprecated**; `InitializationSegment` and `Segment(<epoch>)` appear
nowhere in it at all, being an Elemental extension permitted by a clause saying a source MAY append
relative paths. The intended way to identify a track is from the media itself — `moov`/`trackID`, the
`kind` box — treating path names as hints. This origin currently reads the path, which works for every
encoder seen so far and is the weaker mechanism; the reference open-source receiver
([nagare-media/ingest](https://github.com/nagare-media/ingest)) routes a catch-all and reads the boxes.

**The failure statuses are normative, and sources act on them.** The receiving entity must respond
`403` for a bad path or permission, `404` for a publishing point that is not available, `412` for a
fragment whose initialization segment is missing, `415` for media it does not take, `5xx` for its own
faults, and `400` for anything else — this origin's `400` for bytes that claim to be CMAF and do not parse. That is why this origin responds as it does — and it matters,
because a source retries on `4xx` within a fraction of a second.

Two further rules worth holding on to: **`POST` and `PUT` are interchangeable** (*"this specification
does not imply any functional differentiation"*), so routing only one refuses conformant encoders such
as ffmpeg; and a receiver **may not rely on `Content-Length`**, since a chunked request legally has
none. Both short-running posts (one segment per request) and long-running ones (a whole track down one
request) are legal, and this origin currently assumes the former.

Sources: the spec at [Dash-Industry-Forum/Ingest](https://github.com/Dash-Industry-Forum/Ingest)
(`DASH-IF-Ingest.bs.md` v1.2) and [dashif.org/Ingest](https://dashif.org/Ingest/).

## The two ways in

MediaLive reaches a packager through an output group, and which one you pick decides the protocol:

| output group | protocol | what beeframe does |
| --- | --- | --- |
| **CMAF Ingest** | DASH-IF Live Media Ingest v1.2, Interface-1 | implemented |
| **HLS** | segments and playlists over `PUT`, expiry over `DELETE` | implemented: re-packaged, or served as pushed under `servesPlaylists` |
| MediaPackage | the managed path to MediaPackage v1/v2 | out of reach, see below |

The MediaPackage output group signs with SigV4 against a MediaPackage endpoint, so pointing it at our
own URL is not possible: everything below is what the other two groups send. Anyone plugging MediaLive
into this origin uses CMAF Ingest or HLS, which is why those are the ones that matter.

## CMAF ingest

**Paths** (observed). The destination URL is a prefix the operator gives MediaLive, and it **must end
in `/`** — MediaLive refuses the channel otherwise, with `CMAF output group destination URL path must
end with '/'`. Under it:

```
PUT <base>/Streams(<track>.<ext>)/InitializationSegment
PUT <base>/Streams(<track>.<ext>)/Segment(<epoch seconds>)
```

`<ext>` is the CMAF one — `cmfv` video, `cmfa` audio, `cmfm` timed metadata. **The extension is inside
the parentheses, not on the object**, so a receiver that reads the file name alone calls every track
unknown and offers a player nothing. That is a real failure and this origin had it until the capture
found it; `src/runtime/ingest/Path.ts` reads the track out of `Streams(…)`.

**Segment numbers are Unix epoch seconds**, not an index: `Segment(1789989155)`, stepping by exactly 1
for one-second segments. Observed with no gaps across 428 consecutive segments. That is epoch-locked
output; a non-epoch-locked channel is **unknown** here.

**Tracks are named by the operator** through each output's `NameModifier`, plus two MediaLive adds on
its own when `Id3Behavior` and `Scte35Type` are enabled:

```
<video output name>.cmfv     named by the output's NameModifier
<audio output name>.cmfa     likewise
id3.cmfm                     timed metadata, added without being requested
scte.cmfm                    SCTE-35, added without being requested
```

Both metadata tracks arrive with their own initialization segment and a segment per period. They are
received and held, never offered to a player: `playableIn` keeps video, audio and WebVTT text (`cmft` whose
init holds a `wvtt` sample entry), which the packager offers as a subtitle rendition.

**Order** (observed): every track's `InitializationSegment` first, inside a millisecond of each other,
then segments. A receiver that needs an init before it can read a segment will always have one.

**Headers** (observed), and there are no others:

```
PUT /…/Segment(1789989155) HTTP/1.1
user-agent: AWSElementalMediaLive
cache-control: max-age=21600
content-length: 254466
connection: keep-alive
accept: */*
host: <the destination host>
```

**There is no credential of any kind.** `CmafIngestGroupSettings` has no field for one — not a header,
not a user, not a token (checked against the API model, not guessed). An origin that demands
`Authorization` refuses every push. This origin takes the token as the first path part instead, since
the URL is all MediaLive gives us.

**Framing** (observed, no proxy in the path): **`Content-Length`, never chunked.** At
`SegmentLength: 1 SECONDS` MediaLive sends each segment whole, after it is whole. 344 of 344 requests.
It follows that this origin's growing-segment streaming and its `EXT-X-PART` machinery are **not**
exercised by MediaLive in this configuration — they are for publishers that do chunk. Nor is there a
setting that would change it: the CMAF ingest group and its outputs expose eighteen fields between
them, and not one concerns chunking, latency or transfer encoding. MediaLive sends whole segments.

**Connections** are reused: 345 requests over 9 connections, the busiest carrying 55.

**No `DELETE`.** In 3364 pushes, not one. A CMAF ingest receiver expires its own window.

## HLS

**Paths** (observed). Here the destination is a base *filename*, not a directory, and MediaLive builds
every name from it plus each output's `NameModifier`:

```
PUT    <base>_<mod>_00001.ts     a segment          cache-control: max-age=21600
PUT    <base>_<mod>.m3u8         the media playlist cache-control: max-age=1
PUT    <base>.m3u8               the master         cache-control: max-age=1
DELETE <base>_<mod>_00001.ts     an expired segment
```

Segments are **MPEG-TS**, numbered from `00001`, five digits, monotonic — nothing epoch about it. The receiver holds
each until a media playlist lists it, remuxes it into one CMAF track per elementary stream, and windows those as it
windows a CMAF push, numbered by media sequence ([HLS ingest](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/ingest#hls-ingest)).
A segment's timed ID3 PES (stream type 0x15, an `ID3 ` metadata_descriptor) becomes an `id3` event message track
beside them, each tag at its PTS, which is what the CMAF output's `id3` track carries.

**Order at startup** (observed, and it surprised us): MediaLive pushed **three segments before it
wrote any playlist**.

```
11:12:38.708  PUT index_720p_00001.ts
11:12:39.701  PUT index_720p_00002.ts
11:12:40.703  PUT index_720p_00003.ts
11:12:40.706  PUT index_720p.m3u8      <- the first playlist
11:12:41.202  PUT index.m3u8           <- the master, last
```

So a channel is unplayable for the first few seconds by design, and a receiver must not treat a
segment arriving before any playlist as an error.

**The media playlist is re-`PUT` on every segment**, carrying the whole window each time. A WebDAV origin serves the
file it was last given; MediaPackage, and this receiver by default, reads it for what it lists and builds its own:

```
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:1
#EXTINF:1.96000,
index_720p_00001.ts
#EXTINF:1.00000,
index_720p_00002.ts
```

Two things to note: `TARGETDURATION` is 2 for one-second segments, and the first segment is 1.96 s
while the rest are 1.00 s — MediaLive opens on a longer segment to reach a key frame.

**The master** is written once per pipeline and carries what a player needs to choose:

```
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=14924800,AVERAGE-BANDWIDTH=6740800,VIDEO-RANGE=SDR,
  CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=25.000,HDCP-LEVEL=NONE
index_720p.m3u8
```

**Expiry is the publisher's job here**, unlike CMAF: MediaLive `DELETE`s each segment once it falls out
of `KeepSegments`, a median of 260 requests behind the edge in this run. A receiver must accept
`DELETE` on an object it is serving.

`encodeLive`'s HLS output (`container: "hls"`, over `putTo`) pushes the same way — segments, then each media playlist,
then the master, rewritten every segment, and a `DELETE` for each expired segment — but under the fork's
names (`master.m3u8`, `playlist-<n>.m3u8`, `segment-<n>-<m>.m4s` or `.ts`), each segment deleted once `keepSegments`
newer ones of its playlist are written, as MediaLive's `KeepSegments`.

**Connections** are reused harder than CMAF: 204 requests over 4 connections, the busiest carrying 137.

## The metadata tracks carry CMAF event boxes, not `emsg`

`id3.cmfm` and `scte.cmfm` are ordinary CMAF tracks — `styp prft moof mfhd traf tfhd tfdt trun mdat`,
`prft` in every segment as the protocol requires. What is new is the `mdat`, which holds the event
boxes of ISO/IEC 23001-18 rather than the `emsg` boxes an older stack would put in the media:

| box | meaning | seen |
| --- | --- | --- |
| `emeb` | an empty event box: nothing signalled in this segment | 470 of `id3`, **all 428** of `scte` |
| `emib` | an event message instance, carrying the payload | 43 of `id3` |

An `emib` from the run, decoded:

```
scheme  https://aomedia.org/emsg/ID3
value   OPRIV
         com.elementaltechnologies.timestamp.utc
         2026-09-21T00:00:00.080+00:00
```

So the ID3 track carries MediaLive's own UTC timestamps at the `TimedMetadataId3Period` of 10 s, and
the SCTE track carried **only empty boxes** — nothing was spliced during the capture, so what a real
`splice_info_section` looks like on this path is still unseen.

Two consequences. A receiver reading these tracks must walk `emeb`/`emib` inside `mdat`, sample by
sample, not look for `emsg` in the media segments: an `emib`'s delta is from the sample that holds it, and
MediaLive's tag is the second sample of its segment, 3600 ticks in (`beeframe/scte35`'s `trackedEventsIn`). And a segment full of `emeb` is the normal, common case: it means *nothing happened*, not
that something is missing.

## A standard channel pushes twice

A `STANDARD` channel runs two pipelines and pushes **both**, to the two URLs of its destination. They
carry the same content and are not in lockstep: at the end of run 1, pipeline 0 had reached
`Segment(1789983852)` while pipeline 1 was at `Segment(1789983835)`, seventeen seconds behind. A
receiver taking both must treat them as two publishers of one channel, not as one stream.

They are interchangeable segment for segment (observed): every `tfdt` is the epoch second of its name less one,
`Segment(1789983937)` starting at `1789983936.0` s on both pipelines, and each track's initialization segment is the
same bytes on both. Only the media bytes differ, two encodes of one input. The one exception is each pipeline's very
first segment, which pipeline 0 opened 40 ms earlier than pipeline 1.

So the receiver takes both as one channel. `publisherOf` maps the two destinations' channel names to one channel and
a pipeline each; the channel serves one pipeline and holds the other's pushes, and when the served one has delivered
nothing for `failoverSegments` (3) of its segments, the other's next segment past the served newest is served, and the
channel stays on it. `pnpm replay-ingest` replays this session into one channel with pipeline 0 dead after
`Segment(1789983922)`: pipeline 1 is served from `Segment(1789983923)`, both tracks' playlists number their 40 segments
without a skip or an `EXT-X-DISCONTINUITY`, the MPD states one Period, and shaka plays it over HLS and DASH.

`beeframe/encoder`'s `encodeLive` pushes the same way under `outputLocking: PIPELINE_LOCKING`: each pipeline opens on
the input's own segment grid and numbers segments by it, every track, audio included, cut at the first packet at or
after each grid line, so two started apart push interchangeable segments under one name (past the late one's partial
first audio segment), and `tools/conformance/live/Encoded.test.ts` serves one channel from both, each segment the copy its
pipeline scored higher on `CMSD-Static`. `encodeLive` states that score on every segment it pushes, as MediaLive does:
the share of the segment's pictures that came from an input and were neither black nor under a silence, so a pipeline
showing its slate after a loss scores 0 against one still on its input.

**Quality scores** (documented, not yet captured). With MQCS, MediaLive scores each segment of a CMAF ingest push 0
to 100 from the health of its source and its own error recovery, and sends the score *"in a Common Media Server Data
(CMSD) header with each HTTP PUT request"*
([AWS Media blog](https://aws.amazon.com/blogs/media/improve-your-viewers-live-streaming-experience-with-media-quality-aware-resiliency/));
MediaPackage, given two equally healthy inputs, serves the higher-scoring one
([MediaPackage MQCS](https://docs.aws.amazon.com/mediapackage/latest/userguide/mqcs.html)) and states the score
downstream as `CMSD-Static: com.amazonaws-mqcs="90"`
([MediaPackage CMSD](https://docs.aws.amazon.com/mediapackage/latest/userguide/cmsd.html)). AWS names no key for the
ingest leg, so the receiver reads that same key off a push's `CMSD-Static`, as a string or an integer, and weighs each
pipeline's copy of a segment by it through `pipelineChoice`; the origin states the served copy's score back on that
segment's response under the same key, as MediaPackage's PublishMQCS does (its `-seq` and `-seq-tracks` aggregates are
not written). The captures above predate MQCS, so the key MediaLive
actually sends is still **unknown**: the next capture should confirm it.

## What produced this

A `STANDARD` channel in eu-central-1, trimmed to one video output (h264, 6 Mbps, 25 fps, 720p) and one
audio (AAC 128 kbps) from the twenty-four it normally carries. `CmafIngestGroupSettings`: `SegmentLength: 1 SECONDS`, `Scte35Type:
SCTE_35_WITHOUT_SEGMENTATION`, `Id3Behavior: ENABLED`, `TimedMetadataPassthrough: ENABLED`.
`HlsGroupSettings`: `SegmentLength: 1`, `KeepSegments: 20`, `Mode: LIVE`, `TsFileMode:
SEGMENTED_FILES`, `StandardHlsSettings`.

`http://` destinations are accepted — no certificate is needed to receive a push, which is what let us
measure framing on a plain EC2 box.

## What it does when the origin refuses, and when it disappears

Both measured, by refusing some pushes with `503` on purpose and by cutting the network.

**A refused push is retried at once, and the two protocols do not agree on how hard.** Of 205
refusals over 10,270 requests, refused with `503` on purpose:

| protocol | refused | retried | dropped |
| --- | --- | --- | --- |
| CMAF ingest | 104 | **104** | 0 |
| HLS | 101 | 71 | **30** |

CMAF ingest resent every single one; HLS gave up on nearly a third. The retry is **immediate** —
median 0.15 s, never more than 0.30 s, so there is no back-off to wait out — it carries the same
bytes, and every retry we saw was then accepted. A receiver must therefore expect the same object again
within a fraction of a second, and must not treat the repeat as a different object.

**An outage longer than the window is not made up.** With the origin unreachable for 92 seconds:

- the CMAF timeline **skipped 82 seconds** of segments — `Segment(1789992450)` then
  `Segment(1789992533)` — and **nothing from before the cut was resent**;
- HLS skipped 20 segments the same way;
- on recovery it **re-sent every initialization segment** (8 of them, across both pipelines) before
  resuming media.

So MediaLive resumes at the live edge rather than back-filling, and a receiver gets a fresh init
before the stream continues. A gap in the epoch numbering is the encoder telling you it could not
reach you, not a fault in what it sent.

The timeline it resumes on is the same one: the epoch numbers, and the `tfdt`s they track, ran on by the 82 s it skipped
in the 92 s it was away. That is what the receiver tells a hole from a new timeline by: media cannot run ahead of the
wall clock, so a push that starts no further past the track's newest than `jumpSeconds` plus the time since that newest
arrived continues the timeline, and is served as a hole — an `EXT-X-DISCONTINUITY` dated by
`EXT-X-PROGRAM-DATE-TIME`, and a DASH Period opening where the media resumes on the same sample timeline, dated by
the media rather than by when it arrived. A replay pushes faster than the
wall clock, so a recorded outage replayed is a new timeline; `tools/conformance/live/Hole.test.ts` holds the 82 s skip
to the clock it happened on.

## Encrypting a real session

`PROTECT=1 pnpm replay-ingest <run>` replays a recorded session through a protected channel. What the
origin serves is then no longer the bytes the encoder pushed — a 224,679 byte segment comes back as
225,082, the `cbcs` overhead — and shaka decodes both the HLS and the DASH with a clear key.

One thing that cost an hour and is worth writing down: signalling **`clearkey` alone makes the HLS
unplayable**. shaka fails with `4026 HLS_KEYFORMATS_NOT_SUPPORTED`, because its HLS parser does not
accept the ClearKey `KEYFORMAT`. The DASH of the same channel plays. Signalling `widevine` alongside
it — which is what `verify-origin` does — makes both play, with the clear key still doing the
decryption. So a protected channel meant to be played by shaka over HLS must signal a real system,
even when the key is handed over in the clear for testing.

## Still unknown

Worth saying plainly, because a gap nobody names becomes an assumption:

- **Non-epoch-locked numbering.**
- **The MediaPackage output group**, which signs with SigV4 and cannot be pointed here.
- **What a real SCTE-35 marker looks like on this path.** The `scte.cmfm` track ran for 428 segments
  and every one of them was an empty `emeb`: nothing was spliced while we watched. The carriage is
  known, the payload is not.

## Reproducing it

```sh
pnpm capture-ingest              # records every byte; CAPTURE_SECRET gates it when exposed
pnpm replay-ingest capture/runs/<run>   # pushes a recorded session back through the origin
```

`replay-ingest` is the one that matters: it asserts that every recorded push is accepted, that each
track the encoder named is offered, that a segment comes back byte for byte as the object that was
pushed, and that shaka decodes the result over HLS and DASH. `PROTECT=1` runs the same session through
a protected channel.

**The captures are not in this repository and cannot be**, since they hold a broadcaster's pictures.
They live under `capture/`, which is ignored, so `replay-ingest` runs where a capture was taken and
nowhere else, so nothing automated ever checks it. What *is* committed is everything derived from them: this
page, and the tests that fail if the receiver stops honouring it —
`src/runtime/ingest/Path.test.ts` for the path dialect and its traversal guard,
`src/runtime/ingest/Ingest.test.ts` for `400`, `412` and `415`, and
`src/runtime/ingest/Receiver.test.ts` for the statuses over `fetch` and the token in the path.

A note for whoever records the next one: a real segment carries boxes this project's own fixtures do
not. MediaLive sends `styp` (`cmfc`, compatible `cmff cmfs`) and a `prft` mapping media time to a wall
clock, and its `tfhd` sets only `default-sample-flags` and `default-base-is-moof` where ours also set
default sample duration and size. A fixture made from our media therefore exercises a different parse
than a real encoder produces, which is why the real captures are worth keeping locally rather than
replacing with something synthetic.
