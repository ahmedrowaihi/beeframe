# beeframe/scte35

Encode and decode SCTE-35 `splice_info_section`s (ANSI/SCTE 35 9.6): `splice_insert`, or `time_signal` with a Provider Placement Opportunity start or end, with CRC-32/MPEG-2. No dependencies and no Node globals, so it runs in browsers too. Part of [beeframe](https://github.com/ahmedrowaihi/beeframe).

```sh
npm install beeframe
```

```ts
import { base64Of, hexOf } from "beeframe/base/Bytes"
import { decodeCue, encodeCue, ptsAdjustmentTo, ticks, withPtsAdjustment } from "beeframe/scte35"

const out = encodeCue({ command: "splice_insert", id: 42, out: true, pts: ticks(30), duration: ticks(20.02) })

hexOf(out)     // "fc302500000000000000fff014050000002a7feffe002932e0fe001b7e48000000000000298ea6e9", behind `0x` in an HLS SCTE35-OUT
base64Of(out)  // for a DASH <Signal><Binary>
decodeCue(out) // { tableId: 252, command: 5, id: 42, out: true, ptsTime: 2700000, ptsAdjustment: 0, duration: 1801800, autoReturn: true, insert: { uniqueProgramId: 0, availNum: 0, availsExpected: 0 }, segmentations: [], crcValid: true }

withPtsAdjustment(out, ptsAdjustmentTo(ticks(30), 60)) // the same splice moved to 60 s on a splicer's output, its CRC restated
```

`decodeCue` reads every `segmentation_descriptor` (SCTE 35 10.3.3.1) into `segmentations`, whatever the command: its event id, cancellation, `segmentation_type_id`, duration, delivery restrictions, `segment_num`/`segments_expected`, sub-segments where Table 23 gives them, and its UPID, read by `beeframe/scte35/Segmentation`'s `upidOf` as Table 22 defines each kind — the ASCII ones (ISCI, Ad-ID, TID, ADI, ADS, URI, SCR) as text, EIDR as its DOI with its check character, ATSC as its content_id, MPU as its format_identifier and private_data, a MID as the UPIDs it holds, UUID and UMID in their printed forms, the rest as hex. `scteVariablesOf` states a section as MediaTailor's `scte.*` dynamic ad variables. A time_signal `Cue` may state its own `segmentation: { typeId, upid }`, which `encodeCue` writes in place of the opportunity's type and an empty UPID; `textUpidOf(type, text)` and `midUpidOf(upids)` write an ASCII kind's and a MID's bytes:

```ts
import { textUpidOf, UPID_TYPES, scteVariablesOf } from "beeframe/scte35/Segmentation"

const start = encodeCue({ command: "time_signal", id: 7, out: true, pts: ticks(30), duration: ticks(30), segmentation: { typeId: 0x30, upid: textUpidOf(UPID_TYPES.adId, "ABCD0001000H") } })
scteVariablesOf(decodeCue(start)!) // { "scte.event_id": "7", "scte.segmentation_type_id": "48", "scte.segmentation_upid": "ABCD0001000H", ... }
```

`beeframe/scte35/Emsg` writes and reads the ISO/IEC 23009-1 `emsg` box SCTE 214-1 carries a section in for DASH in-band events. It writes version 1, and reads both versions — version 0 orders its fields differently and states the time as a delta from the segment start:

```ts
import { emsgOf, eventsIn } from "beeframe/scte35/Emsg"

emsgOf({ scheme: "urn:scte:scte35:2013:bin", id: 42, presentation: 30, duration: 20.02, message: out }, 90_000) // times in the track's timescale

/** Back the other way, for a segment a publisher pushed: every event it carries, in seconds. */
eventsIn(segment).flatMap((event) => decodeCue(event.message) ?? [])
```

A time_signal's `id`, `out` and `duration` are its first segmentation_descriptor's. `SEGMENTATION_TYPES` names each
Table 23 start and end beeframe reads, and `SPLICE_COMMANDS` the commands it writes. `ptsAdjustmentTo(ptsTime, seconds)`
is the pts_adjustment that puts a splice at `seconds` and `ptsAdjustmentShifted(adjustment, seconds)` one moved on by
`seconds`, either written by `withPtsAdjustment`.

`beeframe/scte35/Xml` is SCTE 35 13's XML form: `spliceInfoXmlOf(decoded)` writes a `<scte35:SpliceInfoSection>` (a
time_signal's first segmentation descriptor with its UPID as hexBinary and its segment numbers) and `sectionOfXml(element)`
reads one back to the section's bytes through any DOM `Element`; `SCTE35_NAMESPACE` is its namespace.

A section's `out` says whether it opens (`true`) or closes (`false`) a linear ad avail, the one rule every reader in beeframe follows: a splice_insert's out_of_network_indicator, and a time_signal's segmentation type as MediaTailor and MediaLive read it — `AVAIL_STARTS` (Break 0x22, Provider and Distributor Advertisement 0x30/0x32, Provider and Distributor Placement Opportunity 0x34/0x36) and `AVAIL_ENDS`, their ends. Any other type, Program, Chapter, Content Identification and Network among them, and a cancelled event, is `null`; so are the overlays, `OVERLAY_STARTS` (0x38, 0x3A) and `OVERLAY_ENDS`, which are non-linear ads over content that plays on.

Times and durations are 90 kHz ticks; `ticks(seconds)` rounds and wraps at 2^33. `decodeCue` returns `null` for a section shorter than its own length, and reports a wrong CRC as `crcValid: false` instead of throwing.

An event message **track** (ISO/IEC 23001-18) carries the same events as samples instead of in the media,
which is what an AWS Elemental MediaLive CMAF ingest sends: `emib` per event, `emeb` for a sample where
nothing is active. Its time is a delta from the enclosing sample, in the track's own timescale, so it is
read separately from `emsg`:

```ts
import { instancesIn, trackedEventsIn } from "beeframe/scte35/Emsg"

instancesIn(sample, trackTimescale) // [{ scheme, value, id, delta, duration, message }]; [] for an `emeb`
trackedEventsIn(segment, trackTimescale) // the same for every sample of a segment, each with `at`, its sample's time
```

`ID3_SCHEME` is AOM's `https://aomedia.org/emsg/ID3`, an event whose message is a whole ID3v2 tag.

Neither reader touches the payload. Forwarding SCTE-35 into a manifest needs the times and the bytes,
both of which the box states; what the section means is the player's business.

`beeframe/scte35/HlsTags` reads the HLS tags a splice travels in, one line at a time: `EXT-X-DATERANGE`'s
`SCTE35-OUT`/`-CMD`/`-IN`, `EXT-OATCLS-SCTE35`, and `EXT-X-CUE-OUT` (bare, `:30` or `:DURATION=30`) and `EXT-X-CUE-IN`:

```ts
import { hlsSpliceTagOf } from "beeframe/scte35/HlsTags"

hlsSpliceTagOf("#EXT-X-CUE-OUT:DURATION=30") // { tag: "cue-out", duration: 30 }
```

`cueOutTagsOf` writes AWS Elemental's `#EXT-OATCLS-SCTE35`/`#EXT-X-CUE-OUT`/`-CONT` for a break, which
`hlsSpliceTagOf` reads back. Every reader of these tags places and times a splice the same way: `segmentSplicesOf`
reads each segment's `EXT-OATCLS-SCTE35`, `EXT-X-SPLICEPOINT-SCTE35` and `EXT-X-CUE-OUT`/`-IN` and puts each date range
in the segment its `START-DATE` falls in (RFC 8216bis 4.4.5.1, `segmentDatesOf` and `dateRangeOffsetOf`), and
`spliceSecondsOf` takes the tag's seconds before the section's `break_duration`. `eventIdOf` is the 32-bit event id
of a time, its millisecond wrapped unsigned.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

MIT.
