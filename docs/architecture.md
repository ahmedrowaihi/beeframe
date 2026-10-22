# Architecture

## Flow

```
POST /v1/scenarios  ScenarioSpec (beeframe/spec) -> scenario (id = hash of spec) + run
                    proxy: Upstream (beeframe/studio/proxy) classifies it; stitches: Playlists plans their clips
GET /play/:runId/*  server hands the request to core's Playback
                    generated: Builds encodes (encoder) and packages (packager) the stream once, on worker
                    threads; a live stream plays the bundle on the clock (live)
                    proxy: Upstream relays upstream's bytes
                    either source's playlists: Playlists runs them through manifest with the run's state
                    -> applies the scenario's faults, Range and live timing
                    -> records each served request against the run
POST /v1/runs/:id/events   CMCD v2 Event Mode reports (cmcd), recorded against the run
GET /v1/runs/:id    Sessions turns requests + reports into timeline -> metrics, findings (findings)
```

A run's id is in every playback URL, so requests are attributed without the player sending
anything. CMCD, when present, adds buffer and bitrate per request (request mode) and play
states, errors and bitrate changes (Event Mode).

## Modules

A source video goes through ENCODE, then PACKAGE, then, for a live stream, LIVE. A proxied stream is relayed instead.
Playlists from either are changed by manifest, and core conducts.

```
beeframe/spec      Api.ts, media/Spec.ts (the scenario contract), sessions/ and scenarios/ Domain, every Errors.ts on the wire
beeframe/scte35    splice_info_section encode/decode, CRC-32/MPEG-2, the emsg box (no dependencies)
beeframe/cmcd      CMCD v2: the RFC 8941 parser, request mode, Event Mode records (no dependencies)
beeframe/http      how a media request is served: byte ranges, cache policy, the blocking-reload rule
beeframe/ladder    the rendition filter (FilterSpec) and the transforms it means; Aws: the aws.manifestfilter grammar
beeframe/store     the versioned state several instances share: memory, or an S3-compatible bucket (BucketStore)
beeframe/studio/findings  Timeline, Metrics, Findings over what a run recorded
beeframe/encoder   ENCODE: transcode a source into one rendition's mp4 (@mediabunny/server)
beeframe/packager  PACKAGE, one engine: Engine (a SegmentIndex from files, written per segment, or cut by sidx),
                      Manifest (HLS and DASH from it), Upstream, LiveSource, Stream (the one rule a deployment
                      writes: files, an upstream or a LiveSource), Serve (the just-in-time origin: manifests and
                      encrypted segments per request, filters and a trim window per query), Subtitles, Captions
beeframe/breaks    the ad half: break plans, clip matching, HLS stitching and splicing, SCTE-35 placement, cues
beeframe/studio/livesim   Package (bundleOf: the packager's engine looped over every file), Encrypt, Bundle (segment
                      lookup, reloadState); LIVE: liveAt, liveBytes, in-band events over a bundle, its window written
                      by the packager; Clock
beeframe/studio/manifest  playlist and MPD transforms: link rewriting, faults, MPD ad stitching, flawed SCTE-35
beeframe/studio/proxy     Origin (SSRF-safe fetch), Upstream (classify, media), ProxyOptions
beeframe/packager/drm   Protection (scheme, per-track keys, IV, systems, rotation), Keys (static, minted,
                      licence-server), the per-segment cenc IV, KeyWrap
beeframe/packager/cpix  cpixKeys: CPIX/SPEKE as a Keys rule, through the optional cpixts
beeframe/ingest    DASH-IF Live Media Ingest Interface-1 as a library: Path, Window (pure), Ingest (and IngestOptions)
beeframe/studio/core      platform/   Options (CoreOptions, MediaOptions), RunState (where run state is saved), Brand
                      media/      Builds, Encoder (mezzanine cache), MediaWorker (encode + package off the main thread)
                      sessions/   Sessions over findings
                      playlists/  Playlists (manifest over any source, ads, the stitch plan), Runs (per-run state), RunSnapshot
                      scenarios/  Scenarios and runs: repository, service
                      playback/   Playback: a run's stream for any transport
beeframe/studio    platform/   routes, the Node adapter, ServerConfig, Html
                      scenarios/  the /v1 handlers over spec's route table, /scenarios/:id and /runs/:id pages
                      playback/   /play/:runId/* over Playback
                      harness/    /runs/:id/play (shaka with CMCD) and /harness/shaka.js
tools/conformance        e2e verification (Playwright), bench, pack-check, make-assets, the embed test
```

The source videos in `assets/` are synthetic, written by `beeframe/encoder/Sources`. Core's `Encoder` generates one
the first time a stream needs it and it is absent, on a media worker, into a partial file it renames; `pnpm make-assets`
calls the same `Encoder` for every one ahead of time.

`beeframe/packager`'s `Serve` and `beeframe/packager/drm` are the other direction: a just-in-time origin for real
traffic, over the same engine livesim's `bundleOf` loops for the testing tool. It filters a manifest through
`beeframe/ladder`, so the origin imports neither `manifest` nor `spec`. The two products share
`beeframe/packager`, `beeframe/http`, `beeframe/packager/drm` and `beeframe/scte35`, and the origin imports
`breaks` to announce ad breaks. It is deliberately outside `studio`, which pulls in `core`, so `conformance` can put the fault-injecting proxy in front of it and
beeframe can fault-test its own origin. See [the production origin](production-origin.md).

Imports point one way, and `Packages.test.ts` holds each folder to its row:

```
spec, scte35, cmcd, http, ladder, store   nothing
packager/drm                              store
packager/cpix                             packager/drm
ingest                                    store, scte35, http
encoder                                   relay, scte35, ts
findings                                  cmcd, spec
packager                                  breaks, cmcd, packager/drm, packager/cpix, http, ladder; never spec, manifest, ingest, core or studio
livesim                                   http, packager, scte35
breaks                                    scte35
manifest                                  breaks, spec
proxy                                     breaks, manifest, spec
core                                      breaks, cmcd, encoder, findings, http, livesim, manifest, packager, proxy, scte35, spec
studio                                    core, findings, proxy, spec
conformance                               anything
inside core: platform <- media <- sessions <- playlists <- scenarios <- playback
```

- Only studio and conformance use core; no folder imports proxy but core and studio.
- encoder and packager never depend on each other: the key-frame interval they must agree on is `Mezzanine.keyFrameInterval`, which core sets from the stream's `segmentSeconds`.
- `Runs` is core's, not proxy's: it is every run's served-playlist state whatever the source, in memory or under `RUN_STATE=disk`.
- A feature uses another only through its service (`Builds`, `Playlists`, `Sessions`, `Scenarios`).
- spec, scte35, cmcd, http, ladder, findings, breaks and manifest, livesim's `Live`/`Clock`, packager's `Domain`/`Encrypt`/`Captions`/`Cues`/`Route`/`Request`/`Errors`/`LiveSource`/`Manifest`, ingest's `Path`/`Window`/`Objects`/`Live` and every `Domain.ts` are pure: no HTTP, SQL, file system or processes.
- core's `platform/Check.ts` `check` decides which streams are refused, as a list of reasons.

## Transports

Core holds every decision about a run; the studio only translates. Core speaks the WHATWG fetch contract and opens
no socket; the studio's `platform/Node.ts` serves it on Node's own `http` server, chosen by the program that runs.

- **Playback.** `Playback.fetch(request)` answers `/play/<runId>/<path>` with a web `Response`. Core decodes the file
  name, reads `_HLS_msn`/`_HLS_part` and CMCD from the query, and takes Range, If-None-Match and If-Range from the
  request's headers, which are passed whole because a proxied request forwards a set of them upstream. Faults, delays,
  blocking reloads, streaming and recording happen inside, so any transport gets the same run. A streamed body errors
  only when a proxied upstream cuts it midway, after core has marked the recorded request cut; the transport must then
  end the connection instead of the body (the Node adapter destroys the socket), or the player sees a clean short
  response.
- **Recording.** A run is a folder under `DATA_DIR`: `runs/<id>/log.jsonl` holds every fact it recorded, appended and
  never changed, and the reader folds it — a cut names the request it belongs to, a break plan replaces an earlier one
  field by field. The log's size is the revision, so checking whether a run is stale costs a `stat`. A scenario is
  `scenarios/<id>.json` with a `.runs` list beside it, which is what newest-first reads.
  `RUN_STATE=disk` keeps a proxied run's snapshots as files under the same folder.
- **Configuration.** A library takes arguments: `coreOf` takes `CoreOptions` (run state, stitch limits, findings,
  and `media` and `proxy` within it), the packager's `serve` takes `ServeOptions`, ingest `IngestOptions`, the bucket store `BucketOptions`, each
  with exported defaults a caller spreads. Only a program reads the environment: studio's `ServerConfig` reads `PORT`,
  `PUBLIC_URL`, `SERVER_IDLE_TIMEOUT` and every core, media and proxy setting (`DATA_DIR`, `RUN_STATE`,
  `PROXY_ALLOW_HOSTS`, …) once, from the `env` the host passes `studio` (`process.env` by default), and passes plain values down.
  `PUBLIC_URL` is the only absolute URL: HTTP handlers otherwise link from the request's Host. The studio README lists
  every variable.
  A pure folder takes a limit as a *required* argument and exports the value it uses as a named constant, which
  the library's defaults use — `breaksInBuffer` against
  `BREAKS_IN_BUFFER`, `horizon` against `HORIZON`, `listedMax` against `LISTED_MAX`. Never optional with a fallback:
  an omitted argument reads as a judgement nobody made, and the path from entry to origin stops agreeing with itself.
  Spec and format constants stay constants.
- **Brand.** The OpenAPI info and the telemetry service name come from the `brand` `studio` takes;
  `STUDIO_DEFAULTS` states beeframe's package.json, and a host that wants its own name passes its own.

## Proxy

A proxy scenario (`stream.kind: "proxy"`) serves a real HLS stream or DASH MPD through the same faults, and can
stitch generated ad clips into it.

```
beeframe/studio/proxy     Remote.ts     SSRF guard, redirects, playlist, init and segment-start caches
                      Upstream.ts   classify at create, media relay
                      Domain.ts     forwarded and passed headers
beeframe/breaks    Url.ts        a path's file, a URL without its query, a reference resolved
                      Hls.ts        tag regexes, segment numbering, renditions, TTL
                      Plan.ts       BreakPlan, the break a caller states
                      Domain.ts     the format-neutral break core: where a break lands (landingOf, SNAP_SECONDS), the one
                                    overlap rule (overlaps), which format carries each delivery (deliveryRefusalsOf), what a
                                    break is named (breakIdOf, markerIdOf, AD_CLASS, OVERLAY_CLASS, AD_SCHEME); Plan, Slot,
                                    Break, the stitch track
                      HlsSplice.ts  pinning breaks to a playlist; splicing or inserting an ad at its own URLs
                      HlsStitch.ts  stitchMediaPlaylist, clip CODECS, stitch refusals
                      Clips.ts      decoder facts, clip playlists, plan refusals
                      Cues.ts       breaks from upstream cues
                      Mpd.ts        mpdRootOf, Periods, EventStream timing (eventsOf)
                      Xml.ts        XML root, children by name, text
                      Scte35.ts     the SCTE-35 OUT and IN sections a break writes
beeframe/studio/manifest  Held.ts       frozen and ended tracks: holdOf, settle
                      HlsFaults.ts  faultPlaylist, one function per fault kind
                      MpdFaults.ts  faultMpd, mpdRefusals, one function per fault kind
                      Media.ts      segment faults: decode order
                      InitMismatch.ts  an init that does not match its segments
                      GeneratedClips.ts  the clips a scenario generates, and the stream they are encoded as
                      Scte35.ts     which faults change a section, and the stitch and sections with them
                      Links.ts      link rewriting, directives, comparable paths, escapes, listing lookup, keyed local paths
                      MpdWalk.ts    walk, listings, numbering, refusals, TTL
                      MpdStitch.ts  stitchMpd over a parsed MPD: pin, split, cut, ad Periods
                      StitchClock.ts  a run's timeline, its markers, where a track's first load is anchored
beeframe/studio/core      playlists/Playlists.ts  plan, playlist, ad, locate: manifest over a proxied or generated source
                      playlists/ClipSlots.ts  ISO BMFF: a spliced slot's clip pieces, re-timed and renumbered
                      playlists/Runs.ts       per-run state (listings, numbering, stitch tracks, held copies), RUN_STATE
beeframe/spec      proxy/Errors.ts
```

All of breaks and manifest is pure; proxy's `Remote` does the fetching and core's `Runs` keeps the state.

- **Paths.** Every upstream URL is served as `/play/<runId>/~<key>/<file and query>`, where the key hashes the
  run, the upstream directory and whether it holds playlists. The directory stops before a DASH `$` identifier, so
  `$RepresentationID$/$Number$.m4s` stays in the tail. Relative tails and tokens in queries survive unchanged. The
  key-to-directory map is in memory: after a restart the player's next playlist reload refills it.
- **HLS rewriting is line-based** (`Hls.ts`): URI lines and `URI="…"` attributes are rewritten, resolved
  against the URL the playlist was retrieved from after redirects (RFC 3986 5.1.3), and every other line passes
  through byte for byte. The fork's HLS parser drops unknown tags (a live Unified Streaming playlist carries
  `#USP-X-TIMESTAMP-MAP`), so it is used only to read values. Key URIs, content steering and interstitial assets
  are made absolute to upstream, never proxied: key and licence requests carry the player's entitlement.
- **MPD rewriting** (`Mpd.ts`): the top BaseURLs (ISO/IEC 23009-1 5.6.4) and any absolute or dotted one below are
  rewritten, and one is inserted at the top when there is none. Relative BaseURLs below stay as written, so each
  alternative still resolves on its own. An inherited template that escapes its key is made local per
  Representation, with a copy where Representations resolve it differently. Licence URLs, UTCTiming, xlink,
  content steering, chaining and fallback go absolute to upstream. An MPD that does not parse is a failure value
  (`mpdRootOf`), which `Playlists` returns as `UpstreamInvalid`.
- **Cache.** Upstream playlists are cached per URL and headers for half a target duration while live (a live
  playlist must change within 1.5 target durations, RFC 8216bis 6.2.1), forever once `ENDLIST`, never with
  `_HLS_msn`/`_HLS_part`/`_HLS_skip`. A dynamic MPD is cached for half its `@minimumUpdatePeriod`, capped by a
  segment (DASH-IF Timing Model 13.6.1). Segments are never cached; bodies stream from upstream to the player.
- **Segment n** on a proxied stream is media sequence number `msn0 + n - 1`, where `msn0` is the oldest segment
  listed the first time the run loads a playlist of that track. Renditions share sequence numbers. On DASH, n
  counts the main AdaptationSet's segments by start time from the run's first load. A `status` fault serves
  without fetching; `delay` sleeps before fetching; `ignore-range` does not forward `Range`; `truncate` halves the
  upstream resource as a generated one is halved.
- **Playlist faults.** Only a faulted segment's own lines, EXT-X-MEDIA-SEQUENCE and the targeted tags change;
  EXT-X-KEY, EXT-X-MAP, EXT-X-DISCONTINUITY and unknown tags in a dropped segment's group stay, since they may
  apply beyond it. A frozen or ended track is held per track, so a variant switch neither re-freezes nor reveals
  what the hold hides: each playlist URL keeps its own copy, cut where the track froze or ended.
- **HLS stitching.** A break replaces the fewest upstream segments whose EXTINFs cover it, each slot keeping
  upstream's sequence number, with DISCONTINUITY, the clip's EXT-X-MAP, a computed PROGRAM-DATE-TIME and, with
  `signal`, a DATERANGE (with `scte35`, `SCTE35-OUT`/`SCTE35-IN` from `beeframe/studio/manifest/Scte35` and, as `scte35.hls`
  picks, CUE tags and AWS OATCLS and CUE-OUT-CONT); the return gets the same with upstream's MAP. DISCONTINUITY-SEQUENCE counts the stitch
  tags that slid out (RFC 8216bis 6.2.2). Breaks are pinned on the run's timeline, whose 0 s is the live edge of
  its first load, from PDT, another track's sequence numbers or the wall clock, so every track replaces the same
  segments. A reload gap longer than the window extrapolates starts from the first EXTINF. A variant's CODECS gains
  only clip codecs of a family it already lists: another family makes Shaka give the rendition's own segments that
  codec's SourceBuffer, and they fail to append.
- **DASH stitching.** Each Period is split around the breaks it overlaps (DASH-IF IOP Part 5), with an ad Period
  per break. A live break is pinned once due within three segments of the listed edge, so its Periods are announced
  before their media is available (Timing Model 13.6.3). A return copy keeps upstream's samples where they were:
  `@presentationTimeOffset` moves with the start (Timing Model 9.1) and `@startNumber` to the first segment kept.
  Ids derive from break ids and a return keeps the id it was first served with, so a Period keeps its id and start
  across reloads. A Period is listed only once every track has a segment available: Shaka takes its live edge
  from the latest segment end listed, so a future one moves it. Until then the last Period listed has no
  `@duration`, because dash.js ends the stream at the end of a last Period that has one. An ad Period's timelines
  end by the return: dash.js never finishes buffering a Period whose last segment overhangs the next. Return copies
  and ad AdaptationSets are parsed from their own text, never from the whole MPD. With `signal: "scte35"` the ad Period
  carries an `xml+bin` Event, and playback adds `emsg` boxes (`withBoxesBeforeMoof` from `beeframe/studio/livesim`, written by
  `beeframe/scte35/Emsg`) to the video segments in the lead before a break: a generated stream's from its bundle, a
  proxied one's by reading the upstream segment whole and inserting the box before its first `moof`, the only place a
  relayed body is rewritten. Its timescale is the `mdhd` of the init the upstream MPD names for that Representation
  (`mpdInitOf`, timescales cached in `Origin`), and the served bytes serve Range themselves.
- **Generated streams with stitches** go through the same step, with no HTTP to the origin itself: `Playlists` reads a
  generated stream's playlists and MPD from its build (`liveAt` at the request's time), and every other file is served
  from the bundle as without stitches. Only where manifests come from differs, so the pure stitch modules, `Runs` state
  and findings are shared. A generated run serves both formats, so it is planned in each and plays in those that can
  carry its stitches.
- **Safety.** http and https only. Loopback, private, CGNAT, link-local and metadata addresses (IPv4, IPv6 and
  IPv4-mapped) are refused unless `PROXY_ALLOW_HOSTS` names the host. The check runs before every hop of a
  manually followed redirect and again in the connection's DNS lookup, so a name cannot rebind after the check.
  Spec headers go only to the scenario URL's origin. Only `Range` and conditional headers are forwarded from the
  player, and only content headers come back (no `set-cookie`, CORS or hop-by-hop headers). Playlists are capped
  at 4 MiB, and response headers must arrive within 15 s.

## Storage

Folders under `DATA_DIR`, and nothing else. Every fact a run records is appended and never changed,
so a store that can only read by id and by insertion order is all this needs.

```
data/
  scenarios/<scenarioId>.json      the spec, as posted
  scenarios/<scenarioId>.runs      its run ids, one per line, appended
  runs/<runId>/run.json            the run
  runs/<runId>/log.jsonl           every request, report, cut and break plan, in the order they happened
```

A line is `{ kind: "request" | "report" | "cut" | "break", ... }` and the reader folds them: a cut
names the request it belongs to by position, a break plan replaces an earlier one for the same break
and track field by field. Line order is the order things happened, which is what a timeline needs —
the tables this replaced had to mint a shared id sequence to get it back. A run's revision is its
log's **size**, so checking whether an analysis is stale costs a `stat` and no read.

The timeline, metrics and findings are computed on read, never stored. A timeline request entry
carries `requestIndex` into `requests` instead of a copy, so each request is encoded once.

## Why

- **The device clock is aligned by the minimum `receivedAt - ts`**, not the median. Delivery
  delay is never negative, so the smallest value is the closest estimate; a median can place a
  report after it was received.
- **Not measured is `null`, never `0`.** A run without play states has `null` rebuffering and
  playing time, not a zero that reads as a pass.
- **`fatal`, `ended` and `quit` close playback**: stalls reported after them are not rebuffering.
- **A seek's buffering is not a rebuffer.** Buffering between a seek and the next `playing` belongs to the seek.
- **`fault-without-reaction` judges retry chains.** Without event reports a retry is the only
  visible reaction, so a chain that retries and gives up is not flagged. A real player (Media3
  retrying a 404 three times) showed the per-request version was wrong.
  A fault is judged only once the recording covers its window, and an error or fatal state after
  a fault's first hit serves its later retries: shaka's last retry often lands just before the
  page closes, long after it reported the failure.
- **Startup has a labelled fallback.** shaka reports neither `starting` nor `preloading`, so
  `startupFrom: "first-request"` measures from the first request the origin served.
- **The harness serves shaka's debug bundle.** shaka 5.2.10's production bundle sends no CMCD
  play-state events ([findings](findings.md)).
- **The media work is the mediabunny fork's**, at the build `package.json` pins: `@mediabunny/server` encodes,
  the muxer writes and reports low-latency parts, and live playlists and `tfdt` rebasing use
  its builders and ISO BMFF helpers ([the fork pin](findings.md#the-fork-pin)).
- **HEVC is `hvc1`, not `hev1`.** Apple's players expect parameter sets in the sample entry.
- **Audio segments are not aligned with video.** 2 s at 48 kHz is 93.75 AAC frames, so audio
  drifts 16 ms per segment; a segment number is per track, which is why a fault names its `track`.
- **Video key-frame interval equals the segment duration** (`segmentSeconds`, part of the encode key), so renditions
  switch cleanly and a 23.976 fps key frame never cuts a 4 s segment at 2 s ([findings](findings.md#key-frames-and-segment-lengths)).
- **One bundle per shape, every window.** The build key drops `live.window` and `live.duration`, and `partSeconds` without
  low latency; `liveAt` takes the window per call and caches its instant under it.
- **LL-DASH latency follows the segment.** `Latency@target` is 2 × segment + 3 × part (DASH-IF Low-Latency Modes 9.X.4.5 (7a)).
