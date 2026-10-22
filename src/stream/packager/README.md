# beeframe/packager

The packaging engine of [beeframe](https://github.com/ahmedrowaihi/beeframe): one segment index, read from files,
an upstream or a live source, and every HLS and DASH manifest, init and segment written from it — per request by
`serve`, a just-in-time origin's request handling with no transport of its own, or for every file at once to your
storage by `packageStatic`.

You write one function: what a stream name is. Its files, packaged per request from fragmented CMAF or
progressive MP4; an upstream that already packaged it as HLS or DASH; or a live source from any backend.
You pass one more: the `fetch` every source byte is read through, so your storage, auth and retries are yours.
The origin serves HLS and DASH manifests, init segments and encrypted media segments derived from that —
nothing is packaged ahead of time, and one clear copy serves every DRM system. It speaks the WHATWG fetch
contract, `(request: Request) => Promise<Response>`, which every JavaScript runtime and router already serves,
so it brings no server and chooses no deployment.

```sh
npm install beeframe
```

```ts
import { bytesOfHex } from "beeframe/base/Bytes"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { staticKeys } from "beeframe/packager/drm/Keys"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import type { StreamRule } from "beeframe/packager/Stream"

const protection = staticProtection({
  scheme: "cbcs",
  kid: bytesOfHex("101112131415161718191a1b1c1d1e1f")!,
  key: bytesOfHex("202122232425262728292a2b2c2d2e2f")!,
  systems: ["clearkey", "widevine"]
})

/** `undefined` is a 404 a CDN may keep; a rejection is a 502 it must not. */
const streamOf: StreamRule = ({ name }) =>
  name !== "sintel" ? undefined : {
    /** One URL per rendition file, read by `Range` requests: its tracks name it `v0`, `a0`. */
    source: { files: ["https://media.example/sintel/video-720.cmfv", "https://media.example/sintel/audio.cmfa"] },
    protection: (tracks, period) => staticKeys(protection)("sintel", tracks, period)
  }

/** Every stream is served as `/<stream name>/<file>`, and every link the origin writes is relative. */
export const origin = serve({ ...SERVE_DEFAULTS, fetch, streamOf })

const response = await origin.fetch(new Request("https://cdn.example/sintel/master.m3u8"))
```

`streamOf({ name, variant, request })` is called on every request: `name` is the stream name in the URL,
`variant` the watermarking variant the path named (`""` for none), and `request` the web `Request`, so the
stream may depend on its headers — a device, a CDN's region header, a tenant by `Host`, an entitlement. Live or
VOD is the stream's source, never a second origin. Every `ETag` is derived from the sources each response
names and, for a manifest, from everything else the stream states that shapes it, so one name resolved to two
streams is two streams, and a rule over a slow catalogue keeps its own cache. Build it once at startup and `close()` it on shutdown. A failure is a response, never a rejection.
`streamsOf({ sintel: { … } })` turns a fixed record into a rule, for a catalogue listed in code. A path that is
not a streaming file — no manifest, segment, init, key, caption or sheet extension — is a 404 before the rule is
called, so a guessed path never costs your catalogue a lookup. `GET` and `HEAD` are served; any other method is a
`405`.

### Mounting it

```ts
Bun.serve({ fetch: origin.fetch })                    // Bun
Deno.serve(origin.fetch)                              // Deno
export default { fetch: origin.fetch }                // Cloudflare Workers, with nodejs_compat for node:crypto
```

The path the origin reads starts at the stream name. A host serving streams under a prefix strips it in its own
router — Hono's `app.mount("/v", origin.fetch)`, Express's `app.use("/v", …)` — and states the prefix in a
steering pathway's base.

Node 24 has no built-in fetch-shaped server, so a host bridges its own in a dozen lines —
[`examples/origin-in-your-backend`](https://github.com/ahmedrowaihi/beeframe/tree/main/examples/origin-in-your-backend#readme)
is that bridge — or mounts `origin.fetch` in a router that takes one (Hono, Next.js route handlers). On AWS
Lambda, AWS's own [Lambda Web Adapter](https://github.com/awslabs/aws-lambda-web-adapter) runs any of these
with response streaming. A body still being written is a `ReadableStream` that errors if the segment stops
being held; a transport that pipes it breaks the connection then, rather than ending a body that is missing
bytes.

A refusal is JSON, `{ "_tag", "error" }`, with `no-store`: `error` is the reason with every URL reduced to its path, so a
source's host, credentials and query never reach a viewer (the log keeps the full text). A defect in the origin or in
the host's own rule resolves as a `500` `{ "_tag": "Defect" }`, never a rejection.

## A stream

```ts
interface Stream {
  readonly source:
    | { readonly files: ReadonlyArray<string> }
    | { readonly upstream: string }
    | { readonly live: LiveSource; readonly manifests: LiveManifests }
  readonly segments?: "ts"
  readonly protection?: (tracks: ReadonlyArray<number>) => Protection | Promise<Protection>
  readonly keyUri?: (kid: Uint8Array) => string
  readonly breaks?: (requested: BreakRequest, signal: AbortSignal) => ReadonlyArray<PlannedBreak> | Promise<ReadonlyArray<PlannedBreak>>
  readonly slate?: Readonly<Record<string, ServedAd>>
  readonly thumbnails?: ReadonlyArray<ThumbnailSpec>
  readonly steering?: Steering
  readonly captions?: ReadonlyArray<Cue>
  readonly subtitles?: ReadonlyArray<Subtitles>
  readonly adMarkers?: AdMarkers
  readonly dashProfile?: "dvb-dash" | "hbbtv-1.5"
  readonly compactness?: "standard"
  readonly drmSignaling?: "referenced"
  readonly audioDescriptions?: ReadonlyArray<string>
  readonly segmentTemplateFormat?: "number-with-timeline" | "time-with-timeline"
  readonly periodTriggers?: ReadonlyArray<"drm-key-rotation" | "avails">
  readonly mssManifestLayout?: "full" | "compact"
  readonly audioOnlyImage?: AudioOnlyImage
  readonly startTag?: StartTag
  readonly mpd?: MpdSettings
  readonly iFrames?: boolean
  readonly timedMetadata?: "passthrough" | "none"
}
```

Every file name is fixed: `master.m3u8`, `manifest.mpd`, and per rendition `index.m3u8`, `init.mp4`,
`<n>.m4s`. Finished or live is the source's state, never a kind of URL: the same paths, cache rules, DRM and
CMSD serve both, and `CMSD-Static` states `st=l` for a live source. A live segment whose publisher stated a media
quality confidence score (the `LiveChannel`'s `qualityOf`) carries it on as MediaPackage's PublishMQCS does,
`com.amazonaws-mqcs="90"`, on GET and HEAD, so a CDN choosing between two origins by score can.

Each video variant states `FRAME-RATE` (three decimals) and DASH `@frameRate` (an integer, or `30000/1001` for an NTSC
rate), both as a source's samples time it or as an upstream states it, and `AVERAGE-BANDWIDTH`: a rendition's bytes over
its duration, video plus its audio group's first rendition as `BANDWIDTH` is. `BANDWIDTH` and `@bandwidth` are the peak
segment's bits over its own duration, which, with `minBufferTime` the longest segment, is what ISO/IEC 23009-1 asks of
`@bandwidth`. A field-coded rendition, as its SPS states it or an upstream MPD's `@scanType` does, is DASH
`@scanType="interlaced"`; HLS has no attribute for it. A live source's average is its window's; a progressive source's counts the samples, not the `moof`s
written around them.

`files` is one URL per rendition file, fragmented CMAF or progressive MP4. The origin probes each for its
tracks and names its video and audio renditions `v0`, `v1`… and `a0`, `a1`… in the order given — a file
muxing both is one of each — and reads every byte through the `fetch` you passed, as `Range` requests.

## Your fetch

`fetch: (request: Request) => Promise<Response>` is how the origin reads files, an upstream's playlists and
segments, and trick-play sheets: `globalThis.fetch`, or your own over an S3 SDK, signed URLs, auth or
retries. HTTP is the whole contract:

| your fetch responds | the origin |
| --- | --- |
| `206` with `Content-Range: bytes a-b/<size>` | the bytes requested; the first read of a file states its size |
| `200` to a ranged request | slices it, at the cost of the whole body |
| `404` or `410` | `SourceMissing`, a `404` a CDN may keep |
| any other status, or a rejection | `SourceUnreadable`, a `502` it must not |

No `HEAD` is sent. Timeouts and retries are your fetch's: the origin waits as long as it does.

**Identity.** A stream's identity is each source's URL with its validator — its `ETag`, else its
`Last-Modified`, else its size — read on the first read of each file and of an upstream's top document; a live
source's is its stream name. Every `ETag`, index and protection is keyed by it, so two names over one set of
URLs share a licence and a republish under new validators is a new stream at new addresses. A file that
responds to a later read with another validator fails that read (`502`) rather than cutting new bytes at the old
offsets, and the next request probes and indexes it again.

`protection` is your key provider — any `KeyRule` from `beeframe/packager/drm` (`staticKeys`, `mintedKeys`,
`cpixKeys` or your own), stated as `(tracks) => rule(name, tracks)`; absent serves the stream clear, and a rejection
is a `KeyError` (`502`). It is called on every request that needs it, so one set of files can be served under a
different scheme per request; `cpixKeys` and `mintedKeys` hold a stream's key after the first request, and a rule
of your own over a slow key server holds keys in it.

A protection with an `audio` of its own keys every audio rendition under it, as SPEKE v2's separate
`PRESET-VIDEO-1`/`PRESET-AUDIO-1` presets do; without one, audio shares the video's key (`SHARED`). Each init's
`tenc` and PSSH, each HLS media playlist's `EXT-X-KEY` (CMAF under `cbcs` or `cenc`, or MPEG-TS by `keyUri`) and
each MPD AdaptationSet's `cenc:default_KID` name its own kind's key; MSS, whose one `ProtectionHeader` names every
track's key, refuses it (`501`).

A protected stream's master states an `EXT-X-SESSION-KEY` (RFC 8216bis 4.4.6.5) for each `EXT-X-KEY` its media
playlists open under, one per system and `KEYFORMAT` and each kind's under separate keys, a rotating stream's those
of its first listed crypto period, so a player can fetch its licences before it picks a variant. MediaPackage's
`aws.drmsettings=exclude_session_keys` (`DRM_SETTINGS_PARAM`; `exclude_session_keys:true` and `:false` too, anything
else a `400`) asks for a master without them, its own `ETag`; the media playlists keep their `EXT-X-KEY`s and an MPD
ignores it.

`clearLeadSegments: n` serves a finished stream's first `n` CMAF segments clear under its encrypted init (clear lead):
each sample in a `seig` group whose `isProtected` is 0 (ISO/IEC 23001-7), with no `senc`, so a player starts before
its licence arrives; manifests are unchanged and MPEG-TS segments stay encrypted. It needs the mediabunny fork's
`clear` option to `encryptCmafSegment`.

```ts
const protection = { ...staticProtection({ scheme: "cbcs", kid: videoKid, key: videoKey, systems }), audio: staticProtection({ scheme: "cbcs", kid: audioKid, key: audioKey, systems }) }
```

`dashProfile: "dvb-dash"` writes the MPD under DVB-DASH (ETSI TS 103 285): `@profiles`
`urn:dvb:dash:profile:dvb-dash:2014` with `isoff-ext-live:2014` (`isoff-ext-on-demand:2014` over single files),
segments by `SegmentTemplate`, and each video and audio AdaptationSet `@segmentAlignment`, `@startWithSAP="1"` and a
`Role`, `main` for the first of its kind; a video one states `@maxWidth` and `@maxHeight`. `dashProfile: "hbbtv-1.5"`
is MediaPackage's `HBBTV_1_5`: the same templated, aligned AdaptationSets under `@profiles`
`urn:hbbtv:dash:profile:isoff-live:2012` (ETSI TS 102 796 E.2.1).

`drmSignaling: "referenced"` is MediaPackage's DASH `DrmSignaling` `REFERENCED` (`DrmSignaling`): each protection
system's `<ContentProtection>` states its `pssh` once per Period, declared on the `<Period>` under `@refId="cp<n>"`
(unique in the MPD), and every AdaptationSet's and Representation's names it by `@ref` alone (ISO/IEC 23009-1 5th edition
5.8.4.1), so each `drm-key-rotation` Period declares its own; absent states each whole.

`audioDescriptions: ["a1"]` names the audio renditions that describe the picture (MediaConvert's and MediaPackage's
`AUDIO_DESCRIPTION`): HLS `DEFAULT=NO` with `CHARACTERISTICS="public.accessibility.describes-video"`, a DASH
AdaptationSet of their own with a `description` `Role` (`alternate` under `dvb-dash`, ETSI TS 103 285 6.1.2) and
`<Accessibility schemeIdUri="urn:tva:metadata:cs:AudioPurposeCS:2007" value="1"/>`, and in MPEG-TS an
ISO_639_language_descriptor of `audio_type` 0x03, visual impaired commentary (ISO/IEC 13818-1 2.6.18).

`segmentTemplateFormat` is MediaPackage's DASH `SegmentTemplateFormat`: every video and audio Representation addressed
by a `SegmentTemplate` with its `SegmentTimeline`, named by `$Number$` (`number-with-timeline`) or by `$Time$`
(`time-with-timeline`, `TIME_WITH_TIMELINE`), each segment's `S@t` on its Period's own sample timeline, served at
`<rendition>/t<time>.m4s`, the path `serve/Route` reads back; a low-latency MPD's segment still being written is the
one at the last listed segment's end. `compactness: "standard"` (MediaPackage's `Compactness`) states one
`SegmentTemplate` per AdaptationSet whose Representations' agree once each names its own id as `$RepresentationID$`,
and none on the Representations.

`periodTriggers: ["avails"]` (MediaPackage's `AVAILS`) opens an MPD Period where each SCTE-35 avail `adMarkers`
signals starts and where it ends, at the leading rendition's first segment there, with no ad inserted; it combines
with `drm-key-rotation`.

`mssManifestLayout` is MediaPackage's MSS `ManifestLayout`: `compact`, the default, joins each run of equal chunks into
one `c` with an `r`; `full` states every chunk's `t` and `d`.

`audioOnlyImage: { data, mimeType }` is MediaConvert's audio-only image: a stream of audio alone listed as MPEG-TS
carries the JPEG or PNG in every segment as an ID3v2.4 `APIC` tag on the timed metadata PES where it starts (Apple's
Timed Metadata for HTTP Live Streaming), its bytes part of the segment's `ETag`.

A TTML subtitle track's `profile` signals it: `imsc1` as `stpp.ttml.im1t`, `ebu-tt-d` as `stpp.ttml.etd1`, in the HLS
`CODECS` and the MPD's `@codecs` (MediaPackage's `TtmlProfile`); absent is plain `stpp`.

`LiveManifests.playlistType: "event"` (MediaPackage's HLS `PlaylistType` `EVENT`) states `EXT-X-PLAYLIST-TYPE:EVENT` on
every live media playlist listed whole (`windowSeconds: null`), for a source that keeps every segment it was pushed; a
request narrowing the window states none.

`startTag: { timeOffset, precise }` is MediaPackage's `StartTag`: an `EXT-X-START` in the HLS master and every media
playlist, `timeOffset` seconds from the start, or before the end when negative.

`mpd` is MediaPackage's DASH manifest settings: `{ minBufferTime, minimumUpdatePeriod, programInformation }`, seconds
or `null` to derive (the longest segment; the live source's own update period, which an ended stream drops), and a
`ProgramInformation` (`title`, `source`, `copyright`, `moreInformationUrl`, `lang`, each `null` where unstated) or
`null` for none. Its `baseUrls` (MediaPackage's `BaseUrls`, each a `DashBaseUrl`) are MPD-level `<BaseURL>`s, each with
its `serviceLocation`, `dvb:priority` and `dvb:weight` (ETSI TS 103 285 10.8.2.1) where stated. Its `dvb`
(MediaPackage's `DvbSettings`, a `DvbSettings` or `null`) states a `fontDownload` (`DvbFontDownload`: a
`<SupplementalProperty schemeIdUri="urn:dvb:dash:fontdownload:2014" value="1">` with `dvb:url`, `dvb:fontFamily` and
`dvb:mimeType` on every subtitle AdaptationSet, 7.2.1) and `errorMetrics` (each a `DvbErrorMetric`: a `<Reporting
schemeIdUri="urn:dvb:dash:reporting:2014" value="1">` with `dvb:reportingUrl` and `dvb:probability` under `<Metrics
metrics="DVBErrors">`, 10.12.3).

## Ad markers

A finished stream's own signals (an upstream's markers) are marked in its HLS media playlists too, on the segments they
fall on; under `daterange` an undated finished playlist is dated from `1970-01-01T00:00:00Z` at its second 0, as an
interstitial's `START-DATE` is, since an `EXT-X-DATERANGE` needs a program date time to fall on.

A live source's SCTE-35 signals are marked as `adMarkers` says, MediaPackage's `AdMarkerHls`, `AdMarkerDash` and
`ScteFilter` in one value:

```ts
import { AD_MARKERS, scteTypesOf } from "beeframe/packager/Markers"

const stream: Stream = {
  source: { live, manifests: LIVE_MANIFESTS },
  adMarkers: { hls: "scte35-enhanced", dash: "xml", signals: scteTypesOf(["SPLICE_INSERT", "PROVIDER_PLACEMENT_OPPORTUNITY"]) }
}
```

| `hls` | each media playlist |
| --- | --- |
| `daterange` (`AD_MARKERS`) | one `EXT-X-DATERANGE` per signal, its section as `SCTE35-OUT`, `CUE=OUT` and `PLANNED-DURATION` when it lasts |
| `scte35-enhanced` | AWS Elemental's: `#EXT-OATCLS-SCTE35` and `#EXT-X-CUE-OUT` where a break opens, `#EXT-X-CUE-OUT-CONT` on each segment it covers, `#EXT-X-CUE-IN` where it ends |
| `none` | nothing |

`dash: "binary"` carries each section base64 under the scheme it arrived in; `dash: "xml"` as a
`<scte35:SpliceInfoSection>` under `urn:scte:scte35:2013:xml`, of the fields `decodeCue` reads. `signals` decides
which sections become markers in both, from their decoded fields (`null` for one that does not decode):
`scteTypesOf` keeps MediaPackage's `ScteFilter` names — `SPLICE_INSERT`, or a `time_signal` by its segmentation type:
`BREAK`, `PROGRAM`, `PROVIDER_ADVERTISEMENT`, `DISTRIBUTOR_ADVERTISEMENT`, `PROVIDER_PLACEMENT_OPPORTUNITY`,
`DISTRIBUTOR_PLACEMENT_OPPORTUNITY` and the two overlay placement opportunities — and `ALL_SIGNALS` keeps every one.

## Timed metadata

A live source's ID3 tags (`SegmentIndex.id3`: MediaLive's `id3` timed-metadata track, read by `beeframe/ingest`) are
passed through as MediaPackage passes them, unless `timedMetadata: "none"`. Each tag goes in the segment of every video
rendition (every audio one, where there is no video) whose span covers its time, once that segment is whole:

| output | carriage |
| --- | --- |
| DASH and HLS CMAF | an `emsg` version 1 of `https://aomedia.org/emsg/ID3` before the first `moof` (AOM's Carriage of ID3 Timed Metadata in CMAF), the MPD's AdaptationSet stating `<InbandEventStream schemeIdUri="https://aomedia.org/emsg/ID3" value="0"/>` |
| HLS MPEG-TS | a timed ID3 PES on PID 502, stream type `0x15` with an `ID3 ` metadata_descriptor (Apple's Timed Metadata for HTTP Live Streaming) |

A segment's `ETag` follows the tags it carries, so a tag that lands after its segment changes the segment. A body that
began while its segment was written stays as pushed to its end, so its later bytes never shift under the tags. An
MPEG-TS part carries the tags its segment does (RFC 8216bis 3.2), so on a channel carrying ID3 it is `no-store` until
its segment is whole. ID3 a publisher wrote into the media segments themselves is served as pushed either way.

## Live

A live source is the minimal read side the origin needs from a growing stream:

```ts
interface LiveSource {
  window(): Promise<LiveWindow>
  latestWindow(): Promise<LiveWindow>
  bytesOf(key: string): Promise<Uint8Array | undefined>
  objectOf(path: string): Promise<PushedObject | undefined>
}
```

A rejection is served as `SourceUnreadable` (502) naming the stream, unless it is one of the origin's own failures,
which is served as itself.

`window` is as fresh as the source keeps it; `latestWindow` reads past any cache the source holds, and is what a
held reload polls. A window states its `revision` (what a live manifest's `ETag` follows), whether its publisher packages its own
playlists (`passedThrough`, then every path is served from `objectOf`), and what a manifest lists of it.
[`beeframe/ingest`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/ingest#readme)'s
`Ingest.liveSourceOf(channel)` is one, over the window its DASH-IF receiver keeps in a `Store`; a backend with
its own packager writes another. The origin never imports it.

`manifests` is what a live stream's manifests state: `joinedSegments`, pushed segments joined end to end into each
served one (MediaPackage's `SegmentDurationSeconds` as a multiple of the input's; served segment `g` is pushed `g * n`
to `g * n + n - 1`, listed once whole and within one Period, a group a source change falls inside left out, with no
parts; `1` serves them as pushed), `windowSeconds` listed back from the edge,
`lowLatency` (parts where the source has them), `programDateTimeInterval`, DASH `presentationDelay`, the MPD's
`utcTiming` (`{ method: "http-head" | "http-iso" | "http-xsdate", uri }`, a `<UTCTiming>` its player reads the clock
by, or `null`), and `timeDelaySeconds`: every format — HLS, DASH and MSS — lists only the segments whose program
date-time ended that long ago, the window measured back from there, on the same `availabilityStartTime` and program
date-times, with no parts (MediaPackage's `TimeDelaySeconds`), and `endpointErrors`, MediaPackage's force endpoint
error: `{ staleSeconds, incomplete, slate }` refuses every manifest (HLS, DASH and MSS) with `EndpointError`, a 404 unless
your `status` maps it otherwise, once a listed rendition's publisher has delivered nothing for `staleSeconds`
(`STALE_MANIFEST`), or, with `incomplete`, while a listed segment states a `gap`, media missing before it, which a
new init or a restart alone never is (`INCOMPLETE_MANIFEST`), or, with `slate`, while a listed segment was pushed
with a media quality confidence score of 0 (`SLATE_INPUT`): MediaLive's score for the fill it encodes once its input
is lost, and `encodeLive`'s for its slate, so a CDN with
origin failover switches to the redundant origin rather than hold a frozen manifest; an ended stream is never refused.
`ENDPOINT_ERRORS` is all three at `STALE_SECONDS`; a live source states when it was last heard in its channel's `heardAt`
(`null`: never stale) and each segment's score in `qualityOf` (`null`: never slate). `LIVE_MANIFESTS` lists everything retained, offers
parts, dates every two seconds, states no `UTCTiming`, no delay and no endpoint errors. A blocking reload
(`_HLS_msn`/`_HLS_part`) is held until the source reaches it, a hinted part until it lands, and the segment
being written streams as it grows; each playlist offering parts reports every other rendition's newest part
(`EXT-X-RENDITION-REPORT`).

A request time-shifts a live stream with MediaPackage's query: `start` and `end`, on their own or in
`aws.manifestsettings` beside `manifest_window_seconds`, `time_delay` and `clip_start_time` (`name:value`, joined by
`;`), each time epoch seconds or ISO 8601, or on a live stream a negative number of seconds before now
(`?start=-3600`, MediaTailor's channel time shift), which a master resolves once and carries as epoch seconds. A range whose `end` the media has reached is served finished
(`EXT-X-ENDLIST`, no `minimumUpdatePeriod`); `time_delay` may only lengthen `timeDelaySeconds`, and a master carries
the time shift onto each media playlist it lists. See [filters, ads and a trim window](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md#filters-ads-and-a-trim-window).

A live source's index lists its text tracks in `text`, each with its `codecs` (`wvtt`, or `stpp` with its TTML
profile, `stpp.ttml.im1t` or `stpp.ttml.etd1`), beside its `renditions` and never among them, so a text track is no
rung of the ladder and `aws.manifestfilter`'s video and audio axes leave it alone. Each is a subtitle rendition: in
DASH a `text` AdaptationSet in the `subtitle` role, `mimeType="application/mp4"` under its own `codecs`, its pushed
fragments served as they are at `<id>/<n>.m4s` under `<id>/init.mp4`; in HLS a `SUBTITLES` group every variant
names, whose `<id>/index.m3u8` lists each pushed `wvtt` fragment as `<id>/<n>.vtt`, the WebVTT of the cues it carries
on the media timeline, and each `stpp` fragment as it was pushed, an IMSC segment `<id>/<n>.m4s` after an
`EXT-X-MAP` of its init (RFC 8216bis 3.1.5), its codecs in every variant's `CODECS` — beside MPEG-TS media
(`segments: "ts"`) a `stpp` track is listed as a `wvtt` one is, its cues' WebVTT on the TS remux's clock. On a low-latency channel that
playlist blocks its reload and lists no parts.

A live rendition whose publisher changed codec, timescale or picture keeps its id: its segments state the init they
decode under (`period.init`, served as `<id>/init.<n>.mp4`) and `earlier` the facts of each earlier identity still
held, the rendition's own being the newest's. DASH writes a Period at the change, each stating its identity's codecs,
timescale and init; HLS keeps one variant whose `CODECS` lists every identity's codecs the window holds, its media
playlist breaking with `EXT-X-DISCONTINUITY` and a new `EXT-X-MAP` there. [Why](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md).

A subtitle track, stated or pushed, is cut where the first video rendition's segments are, and its HLS playlist is
listed beside that rendition's as its breaks left it (`subtitlesBeside`): an ad segment is an `EXT-X-GAP` of the ad's
length under the same discontinuities, so a spliced break silences the programme's cues; each content Period of an
MPD split around an ad Period lists only the subtitle segments it presents.

## Colour

A video rendition's colour is read from its init — a file's, an upstream's, or the one a publisher pushed to a live
channel — and stated where a player chooses a rendition before fetching any
media: HLS's `VIDEO-RANGE` (`SDR`, `PQ`, `HLG`) and the DASH AdaptationSet's CICP `SupplementalProperty`s (matrix,
primaries, transfer). A Dolby Vision track keeps its configuration record (`dvcC`, `dvvC` or `dvwC`) in the init and
its RPU in every frame. Over a base layer a player without Dolby Vision decodes (profile 8.1 over HDR10, 8.4 over HLG,
9 over SDR AVC), `CODECS` names the base and `SUPPLEMENTAL-CODECS` the Dolby Vision layer with its compatible brand
(`dvh1.08.01/db1p`), and the DASH Representation its `scte214:supplementalCodecs` and `scte214:supplementalProfiles`, so
either kind of player picks the stream. Profile 5, whose base no other player decodes, is named by its Dolby Vision codec
alone (`dvh1.05.01`). An MV-HEVC track — stereo, as Apple Vision Pro plays it, its VPS extension declaring two views
and its frames carrying the second — is served with its init (`lhvC`, `vexu`, `hfov`, the three visionOS needs to present it as spatial) and segments as
they are, a progressive one written per segment with all three in its init and both layers in every frame, and each HLS variant and I-frame
stream states `REQ-VIDEO-LAYOUT` (version 12) with `CODECS` its base layer's `hvc1`, as Apple's own spatial streams do:
`CH-STEREO`, joined by the projection its `vexu` states (`CH-STEREO/PROJ-EQUI`, `CH-STEREO/PROJ-HEQU`, `CH-STEREO/PROJ-PRIM`), rectilinear being
the default no specifier restates and fisheye having none. DASH states nothing more, since no MPD descriptor signals two
views in one Representation. Its MPEG-TS segments carry both layers on one H.265 PID (stream type `0x24`), every
frame whole, and each key frame its base layer's VPS, SPS and PPS with layer 1's SPS and PPS beside them. An init that states encryption (`tenc`), from any source, is refused with `SourceUnsupported`
(`501`): this origin cannot decrypt media to re-package it.

## MPEG-TS

`segments: "ts"` makes a stream's HLS list `<n>.ts`, each remuxed per request from the CMAF segment the
segment index addresses, through the mediabunny fork's MPEG-TS muxer with every packet's timestamp kept. A `.ts`
has its own cache address and `ETag`. DASH is CMAF either way; a stream that serves both containers is two ids.

`tsAudio: "muxed"` beside it is MediaPackage's TS with `TsUseAudioRenditionGroup` off, for set-top boxes that play
one transport stream: a finished stream's master lists each video rendition with the first audio rendition's codec
and bandwidth added and no audio group, and each video `.ts` carries that audio's frames presented from where the
segment starts to where the next one does, so every frame is muxed once, encrypted as the video's `.ts` is. A live
stream keeps its audio group.

A protected stream over TS is encrypted one of two ways: SAMPLE-AES when its protection signals FairPlay or
states `sampleAes: true`, and HLS AES-128 otherwise. Under AES-128 each `.ts` is encrypted whole, every segment
stating `EXT-X-KEY:METHOD=AES-128` with its key's `URI` and no `IV`, so a player takes the media sequence
number. Where that URI points is the
stream's `keyUri` — `(kid) => \`https://keys.example.com/aes/${hexOf(kid)}\`` — and the origin never serves a
key. Without one, a protected TS stream responds `ProtectedTs` (`501`). Under SAMPLE-AES the muxer encrypts each
H.264 slice and AAC frame as it muxes, and every segment states `EXT-X-KEY:METHOD=SAMPLE-AES` with the
protection's constant IV: for FairPlay its `skd:` URI, otherwise the `keyUri` in the `identity` key format.
An AC-3 or E-AC-3 track under SAMPLE-AES responds `SourceUnsupported` (`501`). Audio renditions of different codecs
(`mp4a`, `ac-3`, `ec-3`, `opus`) are offered apart, since a player cannot switch between them seamlessly: an HLS
audio group each (`audio`, then `audio-<codec>`), with a variant per video rendition per group, and a DASH
AdaptationSet each under the same ids; AC-3 and E-AC-3 state their channels in Dolby's scheme. On a low-latency live stream a
TS playlist lists parts as the CMAF one does, each `<n>.<k>.ts` the CMAF chunk `k` remuxed once, and every part
decrypts alone ([MPEG-TS](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md#mpeg-ts)).

## Smooth Streaming

Every stream is also Microsoft Smooth Streaming at `<stream>/index.ism/Manifest`, VOD or live, written from the
same segment index, with each fragment at `index.ism/QualityLevels(<bitrate>)/Fragments(<name>=<start time>)`:
the segment's `moof` and `mdat`. A protected stream is served when it is under `cenc` with PlayReady, whose PlayReady
Object the manifest carries as its `ProtectionHeader`; `cbcs` responds `SourceUnsupported` (`501`). Each fragment
carries its `tfxd`, and a live one a `tfrf` of the fragments after it ([MSS](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md#mss)).

## Ad breaks

`breaks` is how ad breaks reach a player: HLS Interstitials, announced in a media playlist as an
`EXT-X-DATERANGE` naming the ad's own `X-ASSET-URI` or `X-ASSET-LIST`, or a break spliced from an ad already
packaged at its own absolute URLs — into an HLS media playlist's segments, and into an MPD as an ad Period with the
content split around it, each piece on its own sample times, static or dynamic. An MPD asks once per rendition it
lists, so a decision per session is the one both formats share. This origin serves no ad bytes. A `BreakRequest`
carries the viewer's `sessionId` and each `playerParams.<name>` of the query (`PLAYER_PARAM_PREFIX`, at most
`PLAYER_PARAMS_MAX`), both carried from the master into every playlist it lists, and a finished stream's segment
`boundaries`, where an inserted break lands. It carries the stream's own SCTE-35 cue-outs as `avails` (`CueBreak`s
on the request's timeline, each with its `scte.*` `variables`), what MediaTailor reads its avails from, and the
`viewer` its headers name (`viewerOfHeaders`, which a stitcher reads its own requests with) — `X-Forwarded-For`'s first address, `User-Agent`, `Referer`, `Accept-Language`. Its `format` is `"hls"` for a media playlist and `"dash"` for an MPD. A spliced break's `signaling` is carried as an Event of its MPD ad Period, and a `creative-signaling` break as an HLS `EXT-X-DATERANGE`. An overlay break (`delivery: "overlay"`) is an HLS `EXT-X-DATERANGE` of
`OVERLAY_CLASS`, and in an MPD an SCTE-35 Provider Overlay Placement Opportunity event (`overlayEventsOf`).

```ts
const breaks: Stream["breaks"] = ({ id, window }) =>
  [{
    asset: `https://ads.example/${id}/pre-roll/index.m3u8`,
    plan: {
      /** Seconds into a finished stream, or epoch seconds on a live one; `window` says which stretch was requested. */
      at: window === null ? 10 : window.start + 10,
      every: null,
      duration: 15,
      delivery: "interstitial" as const,
      signal: "none" as const,
      scte35: { command: "time_signal" as const, hls: [] }
    }
  }]
```

A stream without `breaks` serves exactly the manifests it would, byte for byte and under the same `ETag`. A
decision that rejects, throws or has not answered within `decisionTimeoutSeconds` — when its `signal` aborts — is not fatal: it is logged, and the
media playlist goes out with the last decision this instance got for the same request, else without ads — the
content plays where the ad would have. A repeating break, or a spliced one this playlist cannot carry, is logged and
left out, never half spliced: the playlist carries the last breaks it carried whole for the same request, else the
content in its place, and every other break still plays. An MPD does the same with the ad Periods it last carried;
it carries no interstitial, and a spliced ad it carries states its `codecs` and its sample `timeline`, which an ad
Period's `@presentationTimeOffset` is. The plan is part of a manifest's cache address and of a live stream's `ETag`.
[The production origin](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md#ads-in-an-mpd)
has how an ad Period is placed and timed, and why the session rides in URLs.

## Captions and subtitles

`captions` writes CEA-608 roll-up captions into the video of a stream packaged from progressive files, each in the
first frame at or after its time; a fragmented file is served as it was cut, so it refuses them. They are part of
every written segment's address. `subtitles: [{ format: "webvtt" | "ttml", cues, language, name, kind }, …]` lists
subtitle tracks `t0`, `t1`… beside the media of a finished stream, each its own `EXT-X-MEDIA:TYPE=SUBTITLES` in one
`subtitles` group in HLS and its own `text` AdaptationSet in DASH, cut on its segment length: WebVTT as `t<i>/<n>.vtt`,
TTML as `stpp` in `t<i>/init.mp4` and `t<i>/<n>.m4s`. `kind: "captions"` is subtitles for the deaf and hard of
hearing, as MediaLive's `ACCESSIBILITY_CAPTIONS`: HLS states `CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound"`
(`CAPTION_CHARACTERISTICS`), DASH a `caption` `Role` and `<Accessibility schemeIdUri="urn:tva:metadata:cs:AudioPurposeCS:2007" value="2"/>`
(ETSI TS 103 285 7.1.2); `kind: "subtitles"` states neither.

## Upstream streams

A stream an upstream already packaged is a source like files: `{ upstream: "<its master playlist or MPD>", readsFrom: [] }`,
read through your `fetch` like everything else. Every URI the upstream lists must be on its own origin or on one of
`readsFrom` (origins such as `"https://cdn.example"`); any other origin, and any scheme but http and https (`file:`
only for a `file:` upstream), is refused with `SourceUnsupported` before it is fetched. A playlist or MPD larger than
`playlistBytes` (`PLAYLIST_BYTES`, 4 MiB) is refused too, and a segment read from a server that ignores `Range` is
read only as far as the segment ends. The origin reads the upstream's HLS media playlists
(`EXT-X-MAP` CMAF, `EXT-X-BYTERANGE` honoured) or its MPD (`SegmentTemplate` with `$Number$`/`$Time$` and a
`SegmentTimeline` or `@duration`, or a `SegmentList`), describes each rendition from its init, and fetches every
segment through `fetch` from wherever the upstream lists it — the player only ever sees this origin. Everything a
files stream gets, it gets: its own HLS and DASH whatever the upstream wrote, the filter, a trim window,
encryption, MPEG-TS, watermarking variants (a variant's stream names its own upstream, laid out the same),
trick play, breaks and steering. Renditions are named `v0`, `v1`… and `a0`, `a1`… in the upstream's order.

A finished upstream's own subtitle and caption tracks are carried through, read whole once it is indexed and listed
after the stream's stated `subtitles`, each re-cut on the media's segments: an HLS `SUBTITLES` rendition (WebVTT
segments placed by their `X-TIMESTAMP-MAP`, or `wvtt`/`stpp` fragments after an `EXT-X-MAP`), and a DASH `text`
AdaptationSet (WebVTT or `stpp`/`wvtt` segments by `SegmentTemplate` or `SegmentList`, or a WebVTT sidecar at its
`BaseURL`; one indexed by its own `sidx` is not carried). Its `NAME` or `Label`, its language, and `captions` where
its `CHARACTERISTICS` transcribe dialogue or its `Role` is `caption` come with it. An audio rendition the upstream
states as an audio description (`CHARACTERISTICS="public.accessibility.describes-video"`, or a `description` `Role`
or AudioPurposeCS `1`) is one here: `DEFAULT=NO` with the same `CHARACTERISTICS` in HLS, its own AdaptationSet with a
`description` `Role` and AudioPurposeCS `1` in DASH. Its CEA-608 channels (`EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS`, or the
video's `urn:scte:dash:cc:cea-608:2015` `Accessibility`) are stated both ways: a `CLOSED-CAPTIONS` group, and the
video AdaptationSet's `Accessibility`, `CC1=eng;CC3=spa`. A growing upstream's text is not carried.

An upstream's own ad markers are its index's SCTE-35 events, as `beeframe/breaks/Cues`' `cueSectionsOf` reads them
off its first variant's media playlist or its MPD: `EXT-X-DATERANGE`, `EXT-OATCLS-SCTE35`, `EXT-X-SPLICEPOINT-SCTE35`
and `EXT-X-CUE-OUT`/`-IN` (a bare `EXT-X-CUE-OUT` written as a `splice_insert` lasting to its `EXT-X-CUE-IN`), and
`urn:scte:scte35` `EventStream` events. So they are a break rule's `avails`, as MediaTailor reads its avails off its
origin's markers, and are written again in this origin's HLS and DASH as `adMarkers` states.

A static MPD may state several Periods: a Representation's `@id` names one rendition across them, each Period's
segments are placed by its `@start` and `@presentationTimeOffset`, and each later Period opens with an HLS
discontinuity, as does an `S@t` past where the `S` before it ends.

An upstream playlist without `EXT-X-ENDLIST`, or an MPD of `type="dynamic"`, is served as a live stream, read again
every half target duration, and as a finished one once it ends. Refused with `SourceUnsupported` (`501`), saying
why: an encrypted upstream (`EXT-X-KEY`, `EXT-X-SESSION-KEY`, `ContentProtection`, or an init whose `tenc` says so
whatever the manifest states), whose media this origin cannot decrypt to re-package; MPEG-TS segments, which carry no init to cut CMAF from; an init muxing more than
one track, or one that changes between HLS segments or DASH Periods; more than one Period in a dynamic MPD; and a
dynamic MPD whose segments are numbered by the wall clock.

See [the production origin](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md) for
the trim window, the rendition filter, the cache rules and low latency, and why it is built this way.

## Harvest

`harvest` in `beeframe/packager/Harvest` writes a range of a live source as a VOD, as a MediaPackage harvest job
does: every rendition's init and the whole segments overlapping `[from, to)`, byte for byte, then a static
`manifest.mpd` over them, each through your `write`. Serve it as any upstream:

```ts
const harvested = await harvest({
  live: ingest.liveSourceOf("ch1"),
  from: new Date("2026-11-01T20:00:00Z"),
  to: new Date("2026-11-01T21:00:00Z"),
  maxSeconds: HARVEST_MAX_SECONDS,
  write: (path, bytes) => bucket.put(`vod/match-42/${path}`, bytes),
  signal
})
const stream: Stream = { source: { upstream: "https://bucket.example/vod/match-42/manifest.mpd", readsFrom: [] } }
```

A range the window does not hold for every rendition is `HarvestOutsideWindow`; one longer than `maxSeconds` is
`InvalidHarvestRange`. A Period the publisher opened in the range stays a Period, opening where the one before it
ends, and a failover is already one timeline. `events` are the signals the range carried, on the VOD's timeline,
for the stream's `breaks`; the MPD states none.

## Playout

`playoutOf` in `beeframe/packager/Playout` plays a linear channel out from VOD programs and live events on a schedule, with no
encoding, as a broadcast playout server or MediaTailor's channel assembly does. Each channel is a live source:

```ts
const playout = playoutOf({
  ...PLAYOUT_DEFAULTS,
  fetch,
  epoch: new Date("2026-11-01T00:00:00Z"),
  progressiveSegmentSeconds: 2,
  scheduleOf: (channel, now) => catalogue.programsAround(channel, now)
})
const stream: Stream = { source: { live: playout.liveSourceOf("movies"), manifests: LIVE_MANIFESTS }, breaks: ads.breaks }
```

`scheduleOf(channel, now)` is the one function you write, returning or resolving to the programs around `now` (a
rejection is `SourceUnreadable`), in order, each a `files` or
`upstream` source with a `start` or `null` to follow the one before, an optional `clip: { start, end }` (channel
assembly's clip range: the seconds of it that air, cut at the nearest segment boundaries, `end` `null` for its end), and
its `avails`, each a second into the program (into its clip), the slate that plays there unless an ad does, and its `signal`: the SCTE-35 the channel marks the avail with
where its slate starts, lasting it, as channel assembly's ad break message — `SPLICE_INSERT_SIGNAL`, or
`{ command: "time_signal", segmentation: { typeId, upid, numbering } }` (MediaTailor's default type is `0x30`), written as the
stream's `adMarkers` say. A `splice_insert` may state its `insert` (`uniqueProgramId`, `availNum`, `availsExpected`), a
segmentation its `numbering` (`segmentNum`, `segmentsExpected`, `subSegmentNum`, `subSegmentsExpected`) and its UPID's
type, and either its `eventId` (channel assembly's `SpliceEventId` and `SegmentationEventId`), else the avail's start
(`eventIdOf`). An avail's `metadata` is channel assembly's `AdBreakMetadata`: each key and value, URL-encoded, an
`X-<KEY>` attribute of its `EXT-X-DATERANGE`, or under enhanced markers an `EXT-X-ASSET` on its opening segment (an
`asset.<KEY>` variable of its event, as `beeframe/breaks/Cues` reads one back). A program's `fillerSlate` (channel
assembly's `FillerSlate`) airs from the end of the program before until its stated `start`, repeated end to end in its
whole segments, each repeat a Period and a dated discontinuity; without one the gap is unaired. A program may instead be a live event, as channel
assembly's live sources are: `{ live, name, seconds }`, any `LiveSource` (an ingest receiver's channel, another
playout's) aired for `seconds` from its start. The channel lists the live segments that fall wholly within the program
on the wall clock as they arrive, each served as its source serves it and keyed by `name`, then cuts back at the next
program; a segment the source delivers after that program has begun to air is not listed. A live program signals its
own breaks: its SCTE-35 events and ID3 tags air on the channel where they fall, and it refuses `avails`. A program's segments are its own, renumbered onto the
channel; every program and slate is a Period with its own `init.<n>.mp4`, and in HLS a dated discontinuity.
`availsOf(channel)` is what `vastBreaks`' `scheduleOf` fills: `{ avails: playout.availsOf(name).map((avail) => ({ ...avail, vast })) }`.
The channel airs by `clock`, a `beeframe/gen` `Clock` (`SYSTEM_CLOCK` in `PLAYOUT_DEFAULTS`). Every program must have the channel's renditions — the same ids, codecs, timescales, sizes, colour and Dolby Vision — or the channel is
refused. A change to the schedule applies after what the channel has begun to air.

`loopedSchedule(epoch, programs)` is channel assembly's LOOP playback mode as a `scheduleOf`: each `{ program, seconds }`
(the seconds it airs, its avails' slates included) end to end and repeated from the channel's `epoch`, each stated at the
start its place in the loop gives it, so a program that falls short leaves a gap its `fillerSlate` fills.

```ts
const scheduleOf = loopedSchedule(epoch, [{ program: { source: { files: [movie] }, avails: [] }, seconds: 5400 }])
```

## Trick play

`thumbnails` publishes thumbnail tracks: the images a player draws while scrubbing, packed as a grid into one
sheet, one track per size or density, as MediaPackage offers several image streams. Each is **stated, never
probed** — a sheet is a JPEG, so there is no layout in it to read.

```ts
const thumbnails: Stream["thumbnails"] = [{
  id: "thumbs",
  tile: { width: 160, height: 90 },
  layout: { columns: 5, rows: 2 },
  secondsPerTile: 2,
  contentType: "image/jpeg",
  bandwidth: 12_000,
  sheet: (n) => `https://media.example/sintel/thumbs/${n}.jpg`
}]
```

**How many sheets there are is never stated.** A finished stream publishes as many as its duration covers; a
live one the whole ones its media reaches, bounded by what its window retains, so two instances derive the same
window without sharing anything. HLS gets an `EXT-X-IMAGE-STREAM-INF` per track whose `RESOLUTION` is one tile; DASH an
`image` AdaptationSet per content type, a Representation per track carrying the DASH-IF `thumbnail_tile` grid. Sheets are served at `<id>/<n>.jpg` under the
stream and are **never encrypted**; their address is the stream's identity and the number. A sheet your fetch
responds `404` for is a `404`.

### I-frame playlists

`iFrames: true` is MediaPackage's `IncludeIframeOnlyStreams`: the HLS master lists an `EXT-X-I-FRAME-STREAM-INF` per
video rendition (`CODECS`, `RESOLUTION`, `VIDEO-RANGE`, `URI="<id>/iframes.m3u8"`, and a `BANDWIDTH` that is RFC 8216bis
4.4.6.2's peak over the key frames' own bytes), and `<id>/iframes.m3u8` is an `EXT-X-I-FRAMES-ONLY` playlist (4.4.3.6):
one `EXT-X-BYTERANGE` per chunk that opens on a key frame, the range its `moof` and first sample in the segment as
served, its `EXTINF` the time to the next key frame, under the rendition's `EXT-X-MAP`. The ranges come from the fork's
`keyFrame` on each chunk, so every segment is read to list them — a progressive source's written — and a finished
stream's are measured once per index the origin holds. An encrypted stream's ranges are measured on the encrypted
layout, without running the cipher. A live stream lists its window's, read on each request. A stream that lists
MPEG-TS refuses `iFrames` (`501`): its key frames would be cut from a remux, not addressed in a segment.

## Content steering

`steering: { serverUri, pathways }` publishes one manifest naming every CDN the same media is reachable from.
HLS gets `EXT-X-CONTENT-STEERING` and one variant per pathway, tied by `STABLE-VARIANT-ID`; DASH gets
`<ContentSteering>` and a `<BaseURL @serviceLocation>` per pathway. A pathway's base is where another CDN serves
the paths this origin is handed, so its links are the base and the directory of the URL the manifest was
requested at. A base must end in a slash, ids
must be unique, an empty base is this origin's own URLs, and one pathway is refused (`SourceUnsupported`): it is
a base URL, not a choice. This origin serves no steering request.

## Options

`serve` takes `ServeOptions`: the host's `streamOf` and `fetch`, and the limits below.
`SERVE_DEFAULTS` holds a value for each limit, and a host overrides what it decides: `serve({ ...SERVE_DEFAULTS,
manifestMaxAgeSeconds: 10 * 60, fetch, streamOf })`.

| option | default | meaning |
| --- | --- | --- |
| `filterOf` | `awsManifestFilter` | the renditions a master or MPD is narrowed to, read off the request: a `FilterSpec`, `undefined` for none, or a `FilterError` (`400`). The default reads MediaPackage's `aws.manifestfilter` query (`beeframe/ladder/Aws`); a host's own rule reads a header, a token or its own grammar. It is asked only for `master.m3u8` and `manifest.mpd`, the documents a filter narrows. |
| `manifestMaxAgeSeconds` | `3600` | how long a finished stream's manifest may be held |
| `progressiveSegmentSeconds` | `6` (`PROGRESSIVE_SEGMENT_SECONDS`) | what a progressive (non-fragmented) MP4 is cut to: a segment opens at the first sync sample on or after each multiple of it |
| `variants` | `[]` | the watermarking variants this origin publishes, `{ variant, subPath }` each (`[{ variant: 0, subPath: "a" }, { variant: 1, subPath: "b" }]`). Bits and sub-paths must each be unique and `WMPaceInfo` is reserved; empty publishes none |
| `sourceCacheBytes` | `8388608` | what one file's bytes may come to in memory; per file, so it multiplies by the 256 streams an origin holds (`STREAMS_CAPACITY`); every miss is a range request through `fetch` |
| `breaksInBuffer` | `32` | how many ad breaks one media playlist or MPD may carry; past it the splice is refused whole rather than listed half |
| `decisionTimeoutSeconds` | `2` (`DECISION_SECONDS`) | how long a media playlist or an MPD waits on a stream's `breaks`; past it the document is served as a failed decision is |
| `status` | `statusOf` | how a failure becomes a status; a host's own `Statuses` may fall through to `statusOf` |
| `slateAfterSeconds` | `10` (`SLATE_AFTER_SECONDS`) | how late a live stream's media may be before its MPD plays the stream's `slate` in its place; at least the ingest's `jumpSeconds` |
| `clock` | `SYSTEM_CLOCK` | every time the origin reads or waits on: a held reload, a hinted part, a growing body, a decision's bound, a live delay; `beeframe/gen/Testing`'s `testClock` in a test |

## What the host does

The origin computes every response from the stream, the same bytes on every request and every instance, and states
its `Cache-Control` and `ETag`; it keeps no responses. Holding them is the CDN's job, guided by those headers. Who may
read a stream, which browsers may (CORS), and what is counted are the host's: its router, its CDN, its middleware.
That includes the `WMPaceInfo` sidecar, which ETSI TS 104 002 reserves for the edge: the host refuses a device's
read of it.

## Static packaging

`packageStatic` in `beeframe/packager/Static` writes a finished stream to storage with no origin running, as
MediaConvert's HLS, DASH, CMAF and MSS output groups and MediaPackage's VOD packaging do: every file its HLS, DASH and
MSS presentations name — masters, media and I-frame playlists, the MPD, inits, segments, subtitles, trick-play sheets,
and under `manifests: ["mss"]` `index.ism/Manifest` with every QualityLevel's `Fragments(...)` —
each to the `Target` your `targetOf(path)` returns. Every file is what `serve` answers for its path, links relative,
so the directory written is the stream; a link outside it (a key URI, an ad, a steering server) is not written.

```ts
const written = await packageStatic({
  ...SERVE_DEFAULTS,
  fetch,
  name: "sintel",
  stream: { source: { files: ["https://media.example/sintel/video-720.mp4", "https://media.example/sintel/audio.mp4"] } },
  manifests: ["hls", "dash"],
  targetOf: (path) => new StreamTarget(bucketWritable(`vod/sintel/${path}`))
})
```

A live stream is refused: harvest it, then package what it wrote.

## The engine

`Serve` is built from the same public functions a developer can build any other server or cache on:

```ts
indexOf(files: StreamFiles, segmentSeconds: number, writing: Writing): Gen<SegmentIndex, SourceUnreadable | SourceMissing | SourceMalformed | SourceUnsupported>
initOf(index, rendition, period: number | undefined, source: RenditionBytes, protection: Protection | undefined): Gen<Uint8Array, …>   // `period`: a later Period's own init
segmentOf(index, rendition, n, source: RenditionBytes, protection: Protection | undefined): Gen<Uint8Array, …>
tsSegmentOf(index, rendition, n, source: RenditionBytes, protection: Protection | undefined, opening: Uint8Array | undefined): Gen<Uint8Array, …>
manifestOf(index, "hls" | "dash", options: ManifestOptions): Manifest   // every field stated: `{ ...PLAIN_MANIFEST, naming }`
hlsMediaOf(index, rendition: IndexedRendition, options: MediaPlaylistOptions): Manifest   // every field stated
```

`beeframe/packager/Engine` indexes: a fragmented CMAF file is cut by its `sidx`, or by a `moof` scan; a
progressive MP4 is cut at the first sync sample on or after each multiple of `segmentSeconds` (audio at the frame
straddling it), and each segment is written when it is requested through the mediabunny fork's segmented writer,
with the captions and low-latency chunks `writing` states, each on the timeline of the one init served for the
rendition: the writer moves a decode timeline that starts below zero (B-frames, AAC priming) up and states the shift in
its init's `elst`, which only the segment holding the first sample sees, so every other segment's `tfdt` is moved by
the difference between its own init's edit and the served one's. `fileOf(source)` reads a rendition from a mediabunny
`Source`; `fileOver(fetch, url, cacheBytes)` in `beeframe/packager/Stream` is one read by `Range` through a
`fetch`, and `feedOf` in `beeframe/packager/Upstream` an upstream's HLS or DASH read into the same index. A live
source's window states its index itself. `beeframe/packager/Manifest` writes the manifests, under the origin's `SERVE_NAMING` (which `beeframe/packager/serve/Route` reads back by the same table)
or any `Naming`.

## Requires the mediabunny fork

`mediabunny` is an npm alias to `@ahmedrowaihi/mediabunny`. Packaging relies on fork-only APIs (the segmented
writer, CMAF encryption, low-latency parts, the ISO BMFF box helpers), so overriding the alias with upstream
mediabunny breaks it. A project that also installs upstream `mediabunny` gets two copies whose types do not mix.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [the production origin](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md).

MIT.
