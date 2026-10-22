---
name: beeframe
description: Tests a video player (shaka-player on the web, Media3 ExoPlayer on Android, AVPlayer on iOS/tvOS) against a local fault-injecting HLS/DASH origin over its HTTP API, reads back startup, rebuffer and error metrics plus findings, and compares runs while changing one player setting at a time. Use when a player buffers or stalls, shows playback errors, retries or gives up on segment 404s or 5xx, breaks on truncated responses or servers that ignore Range, starts slowly, needs low-latency live tuning, or when asked to "test my player against faults".
compatibility: Needs Node 24 and a running beeframe origin.
---

# beeframe

beeframe serves a generated stream with faults you choose. Each play of a scenario is a
run; the origin records every request, and the player can add CMCD reports. You read how the
player handled it, change one setting, play again and compare.

## Quick start

1. Start the origin: start `beeframe/studio`'s `studio`, which listens on `PORT`
   (41773 by default). The source videos it serves are generated once, which takes minutes.

   ```js
   // server.mjs — npm install beeframe @mediabunny/server@npm:@ahmedrowaihi/mediabunny-server@<version>
   import { STUDIO_DEFAULTS, studio } from "beeframe/studio/platform/Http"

   const { port } = await (await studio(STUDIO_DEFAULTS)).listen()
   console.log(`Listening on http://localhost:${port}`)
   ```

   From a beeframe checkout: `pnpm install && pnpm dev`.
2. `POST /v1/scenarios` with a stream and faults, e.g.
   `{ "name": "404 on seg 3", "stream": { "kind": "generated", "renditions": ["360p", "720p"] }, "faults": [{ "kind": "status", "status": 404, "segment": 3 }] }`.
   It responds `201 { scenario, run }`. `GET /openapi.json` is the schema of every stream field and fault.
   A key the spec does not name is `400`, with its path.
3. Point the player at `run.playback.hls` (AVPlayer, Media3, shaka) or `run.playback.dash`
   (Media3, shaka), and play long enough to pass the faulted segment.
4. `GET /v1/runs/<run.id>` for its timeline, metrics and findings.

A phone, TV or emulator cannot reach `localhost`: start the origin with
`PUBLIC_URL=http://<laptop LAN IP>:41773`, or `adb reverse tcp:41773 tcp:41773`
on Android. Debug builds must allow cleartext HTTP; see beeframe's
`docs/integrate-a-player.md`.

## Workflow

Copy this checklist and tick it off:

- [ ] Reproduce the symptom: pick faults from the table below, `POST /v1/scenarios`, play, `GET /v1/runs/<id>`. Confirm the metrics show the problem.
- [ ] Read the player's current config for the relevant knob ([REFERENCE.md](REFERENCE.md)).
- [ ] Change ONE setting in the player repo.
- [ ] `POST /v1/scenarios/<id>/runs` for the next attempt, play the new URLs (old run URLs keep recording to the old run).
- [ ] `GET /v1/scenarios/<id>/runs`: newest first, metrics and findings side by side.
- [ ] Keep the change if it improved the metric without new failures or findings; otherwise revert it.
- [ ] Repeat with the next setting. Report what changed, with numbers from both runs.

Keep the spec identical between attempts: the same spec gives the same scenario id; a
different spec is a different scenario and its runs cannot be compared.

## Symptom → fault

| symptom | faults / stream |
| --- | --- |
| stalls, rebuffering, slow startup | `{ "kind": "delay", "ms": 8000 }` (every segment) or with `"segment": n` |
| segment 404 / 5xx recovery, retries | `{ "kind": "status", "status": 404, "segment": 3 }`; try 500, 503; `{ "kind": "missing-segment", "segment": 3 }` for a listed segment that is gone |
| truncated or corrupt responses | `{ "kind": "truncate", "segment": 3 }` |
| servers or CDNs that ignore Range | `{ "kind": "ignore-range" }` with `"stream": { "kind": "generated", "addressing": "byterange-indexed" }` |
| unknown response length | `{ "kind": "omit-length" }` |
| audio-only failures | add `"track": "audio"` to a segment fault |
| low-latency live behaviour | `"stream": { "kind": "generated", "live": { "lowLatency": true } }`, optionally with a delay |
| live window edge | `"stream": { "kind": "generated", "live": { "window": 3 } }` (segments per playlist, 3-30, default 6) |
| segment or part length | `"stream": { "kind": "generated", "segmentSeconds": 6, "live": { "lowLatency": true, "partSeconds": 1 } }`: see [REFERENCE.md](REFERENCE.md#stream-shape) |
| a live event that ends | `"stream": { "kind": "generated", "live": { "duration": 20 } }`: `EXT-X-ENDLIST` or an ended MPD 20 s after the run is created; create the run right before playing |
| the bug only shows on the real stream | `"stream": { "kind": "proxy", "url": "<the player's HLS url>" }` with any fault above |
| ad markers: SCTE-35 cue parsing, bad CRCs, wrapped pts | `"stitches": [{ "at": 20, "duration": 10, "signal": "scte35" }]` with `{ "kind": "scte35-bad-crc" }` or `{ "kind": "scte35-pts-wrap" }`: see [REFERENCE.md](REFERENCE.md#scte-35) |
| live playlist edge cases (proxy only) | `drop-segment`, `gap`, `stale-playlist`, `sequence-shift`, `hide-discontinuity`, `extinf`, `endlist-early`, `endlist-remove`: see [REFERENCE.md](REFERENCE.md#playlist-faults) |

`stream.kind` is required: `generated`, or `proxy` to pass a real HLS stream through the same faults
(`headers` go only to its origin; a private or loopback upstream needs `PROXY_ALLOW_HOSTS`). On a proxied
live stream, `segment` n counts from the oldest segment listed when the run first loads the playlist.
`segment` counts from 1 within `track` (`video` by default). `POST /v1/scenarios` returns a
tool error listing reasons when a stream cannot be built (e.g. `fairplay-needs-cbcs`,
`part-must-be-shorter-than-segment`, `live-duration-under-three-segments`).

## Reading a run

`null` means not measured, never zero. Startup, rebuffers and failure need play states from
the player (CMCD v2 Event Mode to `run.playback.events`); without them only requests are known.
shaka 5.x sends them with the debug bundle; Media3 needs a listener; AVPlayer sends none.

- `metrics.initialStartupTime`: to first `playing`, from `startupFrom` (`player` or `first-request`).
- `playbackStallCount` / `playbackStallDuration` / `rebufferRatio`: stalls after first play; seeks excluded.
- `failure`: `startup` (fatal before first play) or `playback` (after). `errors`: reported codes.
- `renditionSwitches`: bitrate changes the player reported.
- `notable`: player states and errors, and faulted or failed requests, in order. `counts`
  tells you if it was cut off.

Findings (window 10 s, tolerance 2 s):

- `fault-without-reaction`: a faulted request got no retry, state change or error. The player
  ignored the failure; look at retry and error handling.
- `fault-never-fired`: a segment fault no request carried; the run never listed or requested
  that segment, so it tested nothing. Play longer or pick a segment the run reaches.
- `playing-without-segments`: the player claimed to play past its reported buffer while no
  segment was served. Its reports are wrong, or it plays from a stale buffer.
- `error-without-delivery-cause`: an error while every recent request succeeded and no fault
  shaped one. The cause is the player, decoder or DRM, not the network.
- `gap-segment-requested` / `dropped-segment-requested`: the player loaded a segment tagged
  `EXT-X-GAP`, or one no served playlist listed.
- `stale-playlist-reload`: the player reloaded an unchanged playlist sooner than half a target
  duration, or waited longer than 1.5 target durations.
- `reload-after-endlist`: the player kept reloading a playlist that had `EXT-X-ENDLIST` (or an ended MPD), from `endlist-early` or `live.duration`.
- `stitch-init-not-requested`: the player played ad slots without fetching the clip's init after the DISCONTINUITY
  (HLS) or at the ad Period (DASH). It decodes the ad with the upstream's decoder setup.
- `stitch-slots-skipped`: the player requested upstream segments after an ad break without any of its slots.
- `stitch-return-not-requested`: after the last ad slot, the player requested nothing from the return on for 10 s.

For ad breaks, add `"stitches": [{ "at": 20, "duration": 10 }]` to a proxied or generated HLS or DASH scenario (see REFERENCE.md). Then
check `scenario.clips[].mismatches` before blaming the player: a profile or timescale change is the point of the test. A
generated stream's default clip is its own, so it has none; name a `clip` to test a different codec or frame rate, and
check `scenario.format`: a stitch only one format can carry plays in that one. Play HLS and DASH in separate runs.
`signal: "scte35"` serves real SCTE-35 sections; no request shows the player received one, so only the shaka harness page
reports it (`cue` timeline entries).

Player tuning knobs and a curl fallback for every tool: [REFERENCE.md](REFERENCE.md).
