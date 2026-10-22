# beeframe/studio

The HTTP origin of [beeframe](https://github.com/ahmedrowaihi/beeframe) over `beeframe/studio/core`: the `/v1` API with its OpenAPI document, `/play/:runId/*`, the `/scenarios/:id` and `/runs/:id` pages, and the shaka harness at `/runs/:id/play`. It is a library a host starts, as below: `studio(options)` builds core's services and returns `{ fetch, listen, close }`. A generated stream is encoded from a synthetic source video in `ASSETS_DIR`, generated there on its first play; a proxy stream needs none.

```sh
npm install beeframe
```

The studio also needs `@mediabunny/server` at the alias `beeframe`' `peerDependencies` name (`npm:@ahmedrowaihi/mediabunny-server@<version>`), an optional peer of beeframe, which only the testing tool imports: an origin that never imports `beeframe/studio`, `beeframe/studio/core` or `beeframe/encoder` never installs them.

```ts
import { STUDIO_DEFAULTS, studio } from "beeframe/studio/platform/Http"

const { port } = await (await studio(STUDIO_DEFAULTS)).listen()
console.log(`Listening on http://localhost:${port}`)
```

`STUDIO_DEFAULTS` names the OpenAPI info and telemetry service after beeframe's package.json and reads `process.env`; pass your own `brand` or `env` over it. `fetch` is the studio on the fetch contract, for a host that mounts it beside its own routes in the server it already has; `listen` serves it on Node's own `http` server instead (bodies streamed up to `BODY_BYTES`, 413 past it; a request aborted when its client goes). Runs and scenarios are folders under `DATA_DIR` (default `./data`), and it listens on `PORT` (41773). The studio is the program: its `serverConfigOf` reads every variable below once, from the `env` the host passes, and passes the values to core, media and proxy as arguments.

| variable | default | meaning |
| --- | --- | --- |
| `PORT` | `41773` | port `listen` listens on; `0` takes any free one, which its result states |
| `PUBLIC_URL` | the request's own scheme and `Host` | base of the playback URLs the API hands out |
| `DATA_DIR` | `./data` | |
| `OTEL_TRACES_EXPORTER` | unset | `otlp` exports each run's trace as OTLP/HTTP JSON to `OTEL_EXPORTER_OTLP_ENDPOINT`; anything else exports nothing |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | where traces go under `OTEL_TRACES_EXPORTER=otlp` |
| `BODY_BYTES` | `1048576` | largest request body (a scenario, a CMCD event batch) the API reads; a larger one is refused 413 |
| `SERVER_IDLE_TIMEOUT` | `2 minutes` | an idle connection closes; refused unless it outlasts the longest delay fault, `DELAY_MS_MAX` (110 s). A kept-alive connection advertises `Keep-Alive: timeout=5` and stays open this long past it, so a request sent as a client's idle timer runs out is still read |
| `ASSETS_DIR` | `./assets` | the synthetic source videos (encoder's `SOURCES`) a generated stream is encoded from; one that is absent is generated there on first use |
| `CACHE_DIR` | `./cache` | encoded renditions, kept across restarts |
| `MEDIA_WORKERS` | `1` | worker threads for encoding and packaging |
| `CACHE_BYTES` | `536870912` | built bundles kept in memory, least recently used evicted first |
| `CONCURRENT_BUILDS` | `3` | builds encoding and packaging at once |
| `QUEUED_BUILDS` | `32` | builds waiting beyond those; one more is refused 503 |
| `REQUESTS_PER_WORKER` | `32` | requests each media worker takes at once |
| `ENCODES_CACHED` | `1024` | mezzanine encodes whose path is kept in memory |
| `ANALYSED_ROWS` | `200000` | recorded requests + reports whose run analysis stays cached, oldest run evicted first |
| `RUNS_CACHED` | `10000` | runs looked up by id kept in memory |
| `RUN_STATE` | `memory` | or `disk` to keep each proxied run's segment numbering, break pins and held playlists across a restart |
| `RUN_STATES_KEPT` | `1000` | proxied runs whose working state stays in memory |
| `RUN_STATES_STORED` | `10000` | proxied runs whose working state the run state store keeps, least recently saved removed first |
| `RUN_STATE_SAVE_EVERY` | `1 second` | how soon a changed run is saved |
| `RUN_MAPPINGS_KEPT` | `1000` | upstream directories mapped per run |
| `RUN_ADS_KEPT` | `1000` | ad slots, break plan entries and splice anchors per run |
| `LOCAL_KEYS_KEPT` | `4096` | local path keys remembered across runs, least recently used forgotten first |
| `STITCH_INSPECT_TIMEOUT` | `20 seconds` | a stitched create's media playlists and init segments must all arrive within it |
| `STITCH_SPLICE_TIMEOUT` | `10 seconds` | the upstream segment an ad slot or SCTE-35 break continues from |
| `BREAKS_IN_BUFFER` | `32` | repeating breaks a live window may hold; more is refused |
| `LISTINGS_KEPT` | `3` | how many of a playlist's listings stay resolvable, which is how far a paused player may lag |
| `SEGMENT_HORIZON` | `64` | per run and track, segments kept behind the oldest a window lists, so a player seeking back still resolves them |
| `LISTED_MAX` | `4096` | segment indices one `$Number$` range or `r="-1"` MPD timeline expands to; a longer time-shift buffer needs more |
| `TEMPLATES_KEPT` | `32` | per run, `$Number$`/`$Time$` templates kept across an MPD's periods |
| `INBAND_LEAD_SECONDS` | `4` | seconds of lead an in-band `emsg` carries; IOP Part 10 6.2.3.1 sets 4 as the floor, and a player that needs longer to fetch an ad wants more |
| `DATES_KEPT` | `256` | per run, breaks whose `DATERANGE` values are remembered |
| `FINDINGS_WINDOW` | `10 seconds` | how far back a finding's rule looks for a cause of what the player reported |
| `FINDINGS_TOLERANCE` | `2 seconds` | how late a response may be before a rule calls it that cause |
| `FINDINGS_FROZEN` | `10 seconds` | how long the decoded-frame count may stay flat while the player says it is playing before the picture is called frozen |
| `SILENCED_FINDINGS` | `""` | comma-separated rule names (a finding's `rule`) not to report; each rule still runs, and its findings are dropped; an unknown name is a `ConfigError` |
| `PROXY_ALLOW_HOSTS` | empty | comma-separated hosts a proxy scenario may reach on a private address, e.g. `127.0.0.1` |
| `PROXY_MAX_REDIRECTS` | `5` | may be `0` |
| `PROXY_HEADERS_TIMEOUT` | `15 seconds` | upstream response headers |
| `PROXY_PLAYLIST_TIMEOUT` | `15 seconds` | a whole upstream playlist |
| `PROXY_CLASSIFY_TIMEOUT` | `10 seconds` | create's first look at an upstream |
| `PROXY_IDLE_TIMEOUT` | `30 seconds` | an upstream socket that sends nothing this long fails |
| `PROXY_PLAYLIST_BYTES` | `4194304` | larger playlists fail |
| `PROXY_INIT_BYTES` | `1048576` | larger init segments fail |
| `PROXY_HEAD_BYTES` | `8192` | bytes of a segment's head read for its `tfdt` |
| `PROXY_WHOLE_BYTES` | `67108864` | a truncated body with no length, or a segment an `emsg` is inserted into, is read whole up to this |
| `PROXY_PLAYLISTS_CACHED` | `1024` | |
| `PROXY_INITS_CACHED` | `256` | init segment timescales kept |
| `PROXY_STARTS_CACHED` | `1024` | segment start times kept |
| `PROXY_MASTER_TTL` | `1 minute` | how long a cached master playlist or static MPD is reused |

Counts are positive integers, durations are text such as `10 seconds`, and an invalid value rejects `studio` with a `ConfigError`.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

MIT.
