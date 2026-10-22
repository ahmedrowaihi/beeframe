# beeframe/breaks

Ad breaks in HLS playlists and DASH MPDs, whatever made them: read the SCTE-35 cues a stream already carries, splice an ad where they say, and announce a break as an HLS interstitial instead. Pure functions over text and bytes, no I/O, and nothing here knows what a scenario is — a break is a `BreakPlan`, so a production origin can splice one without installing a testing contract. Part of [beeframe](https://github.com/ahmedrowaihi/beeframe).

```sh
npm install beeframe
```

```ts
import { cueBreaksOf } from "beeframe/breaks/Cues"
import { BREAKS_IN_BUFFER, DATES_KEPT, HORIZON } from "beeframe/breaks/Domain"
import { parsedOf } from "beeframe/breaks/Hls"
import { pinnedTo, type ServedAd, splicedMediaPlaylist } from "beeframe/breaks/HlsSplice"
import type { BreakPlan } from "beeframe/breaks/Plan"

/** The stream's media playlist as text, the ad at its own URLs, and how a break plays. */
declare const playlistText: string
declare const ad: ServedAd
declare const spliced: Omit<BreakPlan, "at" | "duration">

/** Where the stream's own cues say a break is. */
const cues = cueBreaksOf(playlistText)
if (!cues.ok) throw cues.error
const stitches = cues.value.flatMap(({ at, duration }) => (duration === null ? [] : [{ ...spliced, at, duration }]))
const parsed = parsedOf(playlistText)
const { dates, track } = pinnedTo(parsed, stitches, 0, { horizon: HORIZON, datesKept: DATES_KEPT })

splicedMediaPlaylist(parsed, { track, dates, stitches, ads: stitches.map(() => ad), breaksInBuffer: BREAKS_IN_BUFFER }).text
```

`cueBreaksOf` reads HLS `EXT-X-DATERANGE` `SCTE35-OUT`, `EXT-OATCLS-SCTE35`, `EXT-X-SPLICEPOINT-SCTE35` and `EXT-X-CUE-OUT`, and DASH `urn:scte:scte35` `EventStream` events, base64 or `<scte35:SpliceInfoSection>` XML. A section marks a break when it opens a linear ad avail (`decodeCue`'s `out`: a splice_insert out of network, or a time_signal of `AVAIL_STARTS`), never a Program, Chapter, Content Identification or overlay type; in HLS an IN (`EXT-X-CUE-IN`, a section of `AVAIL_ENDS`) ends every break still open at it, the earlier end winning, so a bare `EXT-X-CUE-OUT` lasts until its `EXT-X-CUE-IN`. A break is placed even when the section's own `CRC_32` is wrong — origins in the field serve those and the break is still real — and each `CueBreak` carries `crcValid` so you can refuse it yourself, and `variables`, the section's MediaTailor `scte.*` ad variables (`scteVariablesOf` from `beeframe/scte35/Segmentation`), ready to be an avail's, with an `EXT-X-ASSET`'s attributes on the break's segment as MediaTailor's `asset.<NAME>` (each value as the origin wrote it, URL-encoded). `cueSectionsOf` states each break with the section that marks it, one written for a bare `EXT-X-CUE-OUT`: the manifest's markers as in-band events. A text that is no playlist, or an MPD that does not parse, fails with a `CueError`.

`HlsSplice` splices an ad that plays from its own URLs: `pinnedTo` pins each `BreakPlan` to the segments the playlist lists, `splicedMediaPlaylist` replaces the segments a break covers with the ad's, one ad segment a slot, behind an `EXT-X-DISCONTINUITY` each way, and `insertedMediaPlaylist` lengthens a finished playlist with the ad instead. Either gives the playlist back unchanged with its `refusals` when it cannot carry the break: a player keeps one decoder per track across a discontinuity, so a codec family it did not start with stalls it.

## A stream that is still growing

`HlsStitch` splices into a *stream that is still growing*, keeping per-load state (`noteStitches`, `StitchTrack`): each spliced break's ad is a `StitchedClip` (its stream, its id, its segment durations) and each ad file it lists is named by the caller's `uriOf`, so the URL space is the caller's and nothing here assumes who packaged the ad.

A break is a `BreakPlan` (`Plan.ts`): where it starts, how long of the stream it replaces, how the ad reaches the player, and what is signalled at the splice; the testing tool's own fields (its generated clip, its timestamps, its asset list's `DURATION` type) are spec's `Stitch`'s, never the plan's. Every field is stated, since a break with a field missing is a decision nobody made. `beeframe/spec`'s scenario `Stitch` is one, which is how the testing tool hands a scenario's break to the same code.

A break can be announced rather than spliced. With `delivery: "interstitial"`, `HlsStitch` leaves the primary timeline untouched and writes one `EXT-X-DATERANGE` with `CLASS="com.apple.hls.interstitial"`, `X-ASSET-URI`, and `X-RESUME-OFFSET` and `X-PLAYOUT-LIMIT` both the plan's `duration`, for the player to fetch and schedule the asset itself and skip the content it replaces, so a live player stays at the edge; a plan of `duration` `0` inserts, `X-RESUME-OFFSET=0` and no `X-PLAYOUT-LIMIT`. It carries no `DURATION`, since every segment of the primary timeline stays listed. HLS only: `deliveryRefusalsOf(stitches, "dash")` refuses it and every other announced delivery, since only HLS has the tag. With `delivery: "interstitial-list"` the tag names a JSON document instead, which `assetListOf` writes: `{"ASSETS":[{"URI":…,"DURATION":…}]}`. With `delivery: "overlay"` the break is a non-linear ad over content that plays on, so no interstitial: one `EXT-X-DATERANGE` of `CLASS="com.beeframe.overlay"` (`OVERLAY_CLASS`), its `X-ASSET-LIST` the document of creatives the player renders and its `DURATION` how long, none when the plan's is `0`. With `delivery: "creative-signaling"` the break plays nothing and states the SVTA2053-2 Ad Creative Signaling of an ad spliced over the same seconds: one `EXT-X-DATERANGE` of `CLASS="urn:svta:advertising-wg:ad-creative-signaling"` (`CREATIVE_SIGNALING_CLASS`), its `DURATION` the ad's and its `X-AD-CREATIVE-SIGNALING` the asset, the slot as base64 JSON; an MPD carries it as an Event of the spliced ad's own Period instead.

`Scte35` writes a break's SCTE-35 OUT and IN sections, always well-formed: nothing here can write one wrong. `planRefusalOf` says why a break cannot play an ad's segments, `Hls` and `Url` read the playlists themselves, `Mpd` an MPD's Periods and the time of each EventStream Event, read one way for every caller, `Xml` an XML document for any reader of one (VAST and VMAP among them), and `trimmedTo` cuts a media playlist to its first `seconds`, whole segments only, writing `EXT-X-ENDLIST` at the cut.

It reads no configuration, and nothing it needs is optional: every bound a deployment owns is a required argument, so a caller cannot take a judgement by omission. `stitchRefusalsOf` takes `breaksInBuffer` (the repeating breaks a live window may hold), and `noteStitches` takes `datesKept` and `horizon`. Each exports the value beeframe uses — `BREAKS_IN_BUFFER`, `DATES_KEPT`, `HORIZON`, all in `Domain` — so a deployment can start there and move it.

Every writer, HLS or DASH, live or finished, here or in the testing tool, places a break through one core in `Domain`: it lands on the first segment starting at or after its second, within `SNAP_SECONDS` of drift (`landingOf`, and `withinListing` for a listing's ends), a constant every path reads; every format pins due breaks through one loop (`pinDue`); it is skipped, or refused, when it `overlaps` another — each starts before the other ends, so breaks back to back and inserts at one point, as a pod's, are not overlapping, and in HLS a break holds through its return segment, whose tags close it, except to the next break of its pod — one planned to start where it is planned to end — which starts on that segment and shares it, one discontinuity between them; `deliveryRefusalsOf` says which format carries each delivery; `breakIdOf`, `markerIdOf`, `beeframe/scte35`'s `eventIdOf`, `AD_CLASS`, `OVERLAY_CLASS` and `AD_SCHEME` are what it is named; and one codec table names every codec's kind and decoder family (`codecKindOf`, `codecFamilyOf`). `Cues`' `cueBreakOf` is the one reading of a decoded cue-out as a `CueBreak`, the packager's in-band avails among its callers: the section's `break_duration` first, then the event's own duration when positive. The HLS writers take a playlist parsed once (`parsedOf`).

Fault injection is not here, nor what only the testing tool does with a stream it relays — rewriting every link to a local path, listing what a copy lets the player fetch, splicing ad Periods into an upstream MPD, a run's clock, its ad URL space (`AD_PATH`, `INTERSTITIAL_PATH`), matching a generated clip to the upstream (`Clips`, `AdAsset`) and how long a fetched playlist is cached (`ttlMsOf`): those are [`beeframe/studio/manifest`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/app/studio/manifest), which stands on this folder. `mediabunny` is an npm alias to the `@ahmedrowaihi/mediabunny` fork, as in `beeframe/packager`.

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
