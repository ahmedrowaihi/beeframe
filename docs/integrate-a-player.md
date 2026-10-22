# Point your player at the origin

You run the origin on your laptop, create a scenario, play the run's URL in **your own app on
your own device**, and open the run's page to see every request the origin served next to what
the player reported. No SDK.

1. [Run the origin and reach it from the device](#1-run-the-origin-and-reach-it-from-the-device)
2. [Allow plain HTTP in a debug build](#2-allow-plain-http-in-a-debug-build-only)
3. [Create a run and play it](#3-create-a-run-and-play-it)
4. [Configure your player](#4-configure-your-player) (CMCD is optional)
5. [What each platform can show](#5-what-each-platform-can-show)
6. [Drive it from an agent](#6-drive-it-from-an-agent)

Platform settings link to the official page they came from. Where something could not be
confirmed from official documentation, the guide says so.

---

## 1. Run the origin and reach it from the device

### Start it

Node 24:

Start the published studio:

```ts
// server.mjs
import { STUDIO_DEFAULTS, studio } from "beeframe/studio/platform/Http"

const { port } = await (await studio(STUDIO_DEFAULTS)).listen()
console.log(`Listening on http://localhost:${port}`)
```

```sh
npm install beeframe @mediabunny/server@npm:@ahmedrowaihi/mediabunny-server@<version>
PORT=41773 node server.mjs
```

It listens on all interfaces on `PORT`, 41773 by default. The studio reads its settings once from
the `env` the host passes — `STUDIO_DEFAULTS` passes `process.env`. A generated
stream is encoded from a synthetic source video in `ASSETS_DIR`, generated there on its first play; a proxy stream needs none.
From a checkout: `pnpm install && pnpm dev`, which launches the same layer from source; there,
`PUBLIC_URL=… pnpm dev` stands for `PUBLIC_URL=… node server.mjs` below.

### Find the laptop's LAN address (macOS)

```sh
networksetup -listallhardwareports   # find the "Wi-Fi" port's device, e.g. en0
ipconfig getifaddr en0               # prints e.g. 192.168.1.23
```

Both are documented in their man pages. In System Settings,
[Apple's guide](https://support.apple.com/guide/mac-help/find-your-computers-name-and-network-address-mchlp1177/mac)
shows the address under General › Sharing. The rest of this guide uses `192.168.1.23`.

### Check the device can reach it

On the device, open `http://192.168.1.23:41773/health` in a browser. An empty `204`
means it is reachable.

A headless emulator has no browser. Request from its shell; `nc` prints nothing unless its input
stays open, hence the `sleep`:

```sh
adb shell "(printf 'GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n'; sleep 2) | nc localhost 41773"
```

A status line starting `HTTP/1.1 2` means it is reachable. If not:

- The laptop and device must be on the same network. Guest Wi-Fi and some office networks
  isolate clients.
- The macOS firewall may block incoming connections: System Settings › Network › Firewall ›
  Options, allow `node`
  ([Apple: change Firewall settings](https://support.apple.com/guide/mac-help/change-firewall-settings-on-mac-mh11783/mac)).

### Android over USB, or an emulator: `adb reverse`

This skips the network. The device's `localhost:41773` becomes the laptop's:

```sh
adb reverse tcp:41773 tcp:41773
adb reverse --list                   # confirm
```

Use `http://localhost:41773` on the device. The mapping is lost when the device disconnects.
`adb reverse` is not on the [adb documentation page](https://developer.android.com/tools/adb);
the syntax is from `adb help` (`reverse [--no-rebind] REMOTE LOCAL`).

---

## 2. Allow plain HTTP in a debug build only

The origin serves `http://`. Change this only in debug builds.

### Android

Android 9 (API 28) and higher block cleartext HTTP by default
([Network security configuration](https://developer.android.com/privacy-and-security/security-config)).
Put the exception in the **debug source set**, which Gradle packages only into the debug build
([Build variants: source sets](https://developer.android.com/build/build-variants)).

`app/src/debug/res/xml/network_security_config_debug.xml`:

```xml
<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">localhost</domain>
    </domain-config>
</network-security-config>
```

`app/src/debug/AndroidManifest.xml`:

```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools">
    <application
        android:networkSecurityConfig="@xml/network_security_config_debug"
        tools:replace="android:networkSecurityConfig" />
</manifest>
```

- It allows cleartext to `localhost` only, which is what `adb reverse` needs.
- `tools:replace` is needed only if `src/main` already sets `android:networkSecurityConfig`;
  the debug file then *replaces* it
  ([Merge manifest files](https://developer.android.com/build/manage-manifests)), so copy any
  rules your app relies on (trust anchors, pins).
- Android 17 (API 37) and higher allow cleartext to localhost implicitly when you define no
  localhost config ([same page](https://developer.android.com/privacy-and-security/security-config)).
  Older devices still need the file.
- `<debug-overrides>` does not help: it only adds trust anchors.

**Over Wi-Fi instead of USB.** The documentation does not say whether an IP literal matches
`<domain>`. The option that certainly works is a debug-only base config, which allows
cleartext to every destination in that build:

```xml
<network-security-config>
    <base-config cleartextTrafficPermitted="true" />
</network-security-config>
```

The documentation says this "should be avoided whenever possible"; it is acceptable only in
`src/debug/`. Prefer `adb reverse`.

### iOS / tvOS (App Transport Security)

ATS requires HTTPS
([NSAppTransportSecurity](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity)).
Add the narrowest exception to the debug Info.plist:

```xml
<key>NSAppTransportSecurity</key>
<dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
</dict>
```

[`NSAllowsLocalNetworking`](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsallowslocalnetworking)
allows unqualified domains, `.local` domains and IP addresses, and no public hostname.

If `http://192.168.1.23:41773` is still refused on iOS 17 or later (Apple: ATS "no longer
allows connections to IP addresses by default"), add a per-address exception:

```xml
<key>NSAppTransportSecurity</key>
<dict>
    <key>NSExceptionDomains</key>
    <dict>
        <key>192.168.1.23</key>
        <dict>
            <key>NSExceptionAllowsInsecureHTTPLoads</key>
            <true/>
        </dict>
    </dict>
</dict>
```

([NSExceptionDomains](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsexceptiondomains):
no port number; IP addresses from iOS 17 / macOS 14.)

Also add an
[`NSLocalNetworkUsageDescription`](https://developer.apple.com/documentation/bundleresources/information-property-list/nslocalnetworkusagedescription)
string (iOS 14+, tvOS 14+). If the user denies the local network prompt, requests fail.

Not verified: Apple's pages for these keys do not list tvOS; and
`NSExceptionAllowsInsecureHTTPLoads` needs an App Store justification, so keep these keys in a
Debug-only Info.plist.

### Web

No setting is needed if the page hosting the player is on `http://` or `localhost`. A page on
`https://` has its requests to `http://…` blocked as mixed content; loopback addresses are
exempt ([MDN: Mixed content](https://developer.mozilla.org/en-US/docs/Web/Security/Mixed_content)).
The origin sends open CORS headers, including the `CMCD-*` request headers and `Range`.

---

## 3. Create a run and play it

On the laptop, against the address the device will use:

```sh
curl -X POST http://192.168.1.23:41773/v1/scenarios \
  -H 'Content-Type: application/json' \
  -d '{ "name": "clean 360p", "stream": { "kind": "generated", "renditions": ["360p"] } }'
```

The response's `run.playback` holds everything the device needs, built from the host you
called, so call it with the LAN address (or `localhost` with `adb reverse`):

| field | use |
| --- | --- |
| `hls` | `…/play/<runId>/master.m3u8`: AVPlayer, Media3, shaka |
| `dash` | `…/play/<runId>/master.mpd`: Media3, shaka |
| `events` | `…/v1/runs/<runId>/events`: where Event Mode reports go |
| `watch` | `…/runs/<runId>`: the run's page |
| `play` | `…/runs/<runId>/play`: shaka with CMCD in the browser, no app needed |

Play a clean scenario first to prove the path, then add `faults`. The first request for a new
stream builds the media on the laptop, so it is slower than later ones.

After changing your player's config, play again on a fresh run of the same scenario:
`POST /v1/scenarios/<scenarioId>/runs`. Compare them with `GET /v1/scenarios/<scenarioId>/runs`.

### Reading a run

`/runs/<runId>` shows metrics, findings and the timeline; `GET /v1/runs/<runId>` returns the
same as JSON (`requests`, `reports`, `timeline`, `metrics`, `findings`). A request in the timeline
points into `requests` by index rather than repeating it:

```json
{ "kind": "request", "at": 1764269150213, "requestIndex": 3 }
```

That entry is `requests[3]`.

The timeline is on the **origin's** clock; a device clock that is off does not reorder
anything. Each request row shows file, status, any injected fault and, with CMCD, the player's
`bl` (buffer) and `br` (bitrate).

**Metrics** come from the play states the player stated, and are named and computed as
[CTA-2066](https://shop.cta.tech/products/cta-2066) Standardized Playback Session Metrics defines
them, so the same session measures the same here as in any analytics that speaks the standard.
Without play states the value is `null` (`not measured`), never `0`.

CTA-2066 writes its rules against player events; CMCD v2 is how they reach us. `playbackRequest`
is `sta="s"` or `"d"`, `playbackStart` is `"p"`, `playbackStall` is `"r"`, `playbackPause` is
`"a"`, `playbackFinish` is `"e"`, `playbackFail` is `"f"`.

Those states arrive either way CMCD offers. Where a player posts Event Mode reports they are read
from those, which carry the device's own clock and states a request cannot express, such as
`ended`. Where a player posts none — which is most of them — they are read from `sta` on the
requests themselves, since CMCD v2 carries it in request mode too; a player that sends `su` but no
`sta` gives up startup and stalls through that instead. Nothing is derived from a run that never
reached `playing`: a startup marker alone is not a measurement.

| metric | meaning |
| --- | --- |
| `initialStartupTime` | milliseconds between the first `playbackRequest` and the first `playbackStart`. `startupFrom: "playbackRequest"` is the standard measurement; `"first-request"` is our fallback, from the first request the origin served, for a player that reported no starting state (shaka 5.2.10 reports none) |
| `playbackStallCount` | `playbackStall` events after first play. A seek's buffering is not a stall (CTA-2066), consecutive reports count once, and nothing counts after `fatal`, `ended` or `quit` |
| `playbackStallDuration` | milliseconds summed from each stall to the next `playbackStart`, `playbackPause` or the session's end |
| `playingDuration` | milliseconds in `playbackStart`. Not CTA-2066's `watchedTime`, which runs from `playbackRequest` and so counts the stalls too |
| `rebufferRatio` | stall time ÷ (stall + playing); `null` if never played |
| `failure` | CTA-2066 `playbackFailed`, and which side of first play it fell: `startup` before, `playback` after |
| `renditionSwitches` | `renditionUpdate` events whose bitrate differs from the one before; `null` without any |
| `errors` | reported error codes; a report without a code is `unspecified` |

CTA-2066's `watchedTime` and `bitsPlayed` are not computed: both measure how much a viewer
watched, which a fault run does not need.

### Reading a run somewhere else

`POST /v1/runs/:id/trace` emits the run as one OpenTelemetry trace — a span per request the origin
served, carrying its status, bytes and the faults that shaped it; the player's CMCD as events under
their CTA-2066 names; the metrics above on the root span. Point the server at a collector and a run
is something to read in Jaeger, Tempo or Grafana:

```
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 OTEL_TRACES_EXPORTER=otlp node server.mjs
```

Both variables are needed — an endpoint alone exports nowhere. Without them the endpoint responds
how many spans the run came to and sends them nowhere.

**Findings** mark where the player's account and the origin's record disagree. Window 10 s,
tolerance 2 s.

| rule | fires when |
| --- | --- |
| `playing-without-segments` | the player played more than 2 s past the buffer it last reported (`bl` + `d`) while the origin served no media segment. Needs play states and `bl` |
| `fault-without-reaction` | a faulted request (400+) got no state change, error or retry of the same file within 10 s. Without event reports only a retry is visible, so it fires only if the file was never retried |
| `gap-segment-requested` | the player requested a segment the playlist tagged `EXT-X-GAP` (RFC 8216bis 4.4.4.7: SHOULD NOT be loaded) |
| `dropped-segment-requested` | the player requested a segment `drop-segment` removed from every playlist it was served |
| `stale-playlist-reload` | during `stale-playlist`, two reloads of the unchanged playlist were less than half a target duration apart, or more than 1.5 target durations (6.3.4) |
| `reload-after-endlist` | the player reloaded a playlist after `endlist-early` served it with `EXT-X-ENDLIST` |
| `error-without-delivery-cause` | the player reported an error and every request in the 10 s before both succeeded and was shaped by no fault: the cause is the player, decoder or DRM, not http. A window any fault touched — a playlist fault such as `extinf` or `stale-playlist` included — is never blamed on the player, so the rule stays silent there and the run's faults name the cause |

---

## 4. Configure your player

The run's URL already attributes every request, so **CMCD is optional**. Turn on CMCD request
mode to also get buffer and bitrate per request. For play states (startup, rebuffers,
failures), send CMCD v2 Event Mode records to `run.playback.events`
([CTA-5004-B](https://cta-wave.github.io/Resources/common-media-client-data--cta-5004-b.html)).
The events endpoint accepts `application/cmcd` or `text/cmcd`, one record per line, responds
`204`, `415` for another content type and `404` for an unknown run.

### shaka-player 5.x (web)

Checked against `externs/shaka/player.js` and `lib/util/cmcd_manager.js` at
[v5.2.10](https://github.com/shaka-project/shaka-player/blob/v5.2.10/externs/shaka/player.js).
Use the **debug bundle** (`shaka-player.compiled.debug.js`): the production bundle sends no
play-state events ([findings](findings.md)).

```js
const { run } = await (await fetch(`${ORIGIN}/v1/scenarios`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ stream: { kind: 'generated', renditions: ['360p', '720p'] } }),
})).json();

player.configure({
  cmcd: {
    enabled: true,
    version: 2,
    sessionId: run.id,
    eventTargets: [{
      enabled: true,
      url: run.playback.events,
      events: ['ps', 'e', 'bc'],
      batchSize: 1,
    }],
  },
});

await player.load(run.playback.dash);
```

| key | meaning |
| --- | --- |
| `cmcd.enabled` | send CMCD with media requests (default `false`) |
| `cmcd.version` | Event Mode needs `2`, which shaka calls "an unfinished, work-in-progress draft" |
| `cmcd.sessionId` | optional; the run id reads well in the records |
| `cmcd.useHeaders` | `false` (default) query parameter, `true` `CMCD-*` headers. The origin reads both |
| `…eventTargets[].url` | `run.playback.events` |
| `…eventTargets[].events` | **required**, or "no event reports will be sent". `ps` play state, `e` error, `bc` bitrate change |
| `…eventTargets[].batchSize` | events per POST; `1` so reports arrive as they happen |

**4.x names are silently wrong in 5.x.** `cmcd.targets` logs
`Invalid config, unrecognized key .cmcd.targets` and is ignored. Keys inside an `eventTargets`
entry are not checked at all: a misspelled key is ignored, and a target with no `url` or no
`events` is dropped (`toReporterConfig_`).

### Android: Media3 ExoPlayer

Play `run.playback.hls` or `.dash`; that alone records every request. CMCD adds `bl`/`br` per
segment. From [CMCD | Android media](https://developer.android.com/media/media3/exoplayer/cmcd),
[`DefaultMediaSourceFactory.setCmcdConfigurationFactory`](https://developer.android.com/reference/androidx/media3/exoplayer/source/DefaultMediaSourceFactory)
(`@UnstableApi`) and
[`CmcdConfiguration`](https://developer.android.com/reference/androidx/media3/exoplayer/upstream/CmcdConfiguration):

```kotlin
val mediaSourceFactory = DefaultMediaSourceFactory(context)
    .setCmcdConfigurationFactory(CmcdConfiguration.Factory.DEFAULT)
```

The default factory sends headers with a random session id, which is fine: the run is in the
URL. To set `sid` to the run id, use a custom factory (next section).

- The four-argument constructor takes `MODE_REQUEST_HEADER` (default) or `MODE_QUERY_PARAMETER`;
  the origin reads both.
- Set the factory on the `DefaultMediaSourceFactory` the player actually uses. In a library
  module, gate it at runtime with `ApplicationInfo.FLAG_DEBUGGABLE`.
- Turn off any CMCD your own code adds (an OkHttp interceptor): two conflicting `CMCD-Session`
  values otherwise.
- CMCD works only for adaptive formats (DASH, HLS, SmoothStreaming).

### Android: forward play states (optional)

Media3 has no Event Mode, so a `Player.Listener` posts records to the run's events URL, derived
from the playback URL (`/play/<runId>/…` → `/v1/runs/<runId>/events`). This listener was proven
on a Media3 1.5.1 emulator. Call `start(uri)` before `setMediaItem`.

```kotlin
import android.net.Uri
import android.util.Log
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class CmcdEventReporter : Player.Listener {
    lateinit var player: Player

    @Volatile
    var runId: String? = null
        private set

    private val executor = Executors.newSingleThreadExecutor()
    private var endpoint: String? = null
    private var lastState: String? = null
    private var played = false

    fun start(uri: Uri?) {
        val segments = uri?.pathSegments.orEmpty()
        val play = segments.indexOf("play")
        runId = if (play >= 0) segments.getOrNull(play + 1) else null
        endpoint = runId?.let { "${uri!!.scheme}://${uri.authority}/v1/runs/$it/events" }
        lastState = null
        played = false
        Log.i("beeframe", "run $runId")
        state("s")
    }

    fun shutdown() = executor.shutdown()

    override fun onIsPlayingChanged(isPlaying: Boolean) {
        if (isPlaying) {
            played = true
            state("p")
        } else if (player.playbackState == Player.STATE_READY && !player.playWhenReady) {
            state("a")
        }
    }

    override fun onPlaybackStateChanged(playbackState: Int) {
        when (playbackState) {
            Player.STATE_BUFFERING -> if (played) state("r")
            Player.STATE_ENDED -> state("e")
        }
    }

    override fun onPositionDiscontinuity(
        oldPosition: Player.PositionInfo,
        newPosition: Player.PositionInfo,
        reason: Int,
    ) {
        if (reason == Player.DISCONTINUITY_REASON_SEEK) state("k")
    }

    override fun onPlayerError(error: PlaybackException) {
        val sid = runId ?: return
        send("e=e,ec=(\"${error.errorCode}\"),pt=${player.currentPosition},sid=\"$sid\",ts=${System.currentTimeMillis()},v=2")
        state("f")
    }

    private fun state(sta: String) {
        if (sta == lastState) return
        lastState = sta
        val sid = runId ?: return
        send("e=ps,pt=${player.currentPosition},sid=\"$sid\",sta=$sta,ts=${System.currentTimeMillis()},v=2")
    }

    private fun send(record: String) {
        val target = endpoint ?: return
        executor.execute {
            try {
                val connection = URL(target).openConnection() as HttpURLConnection
                try {
                    connection.requestMethod = "POST"
                    connection.doOutput = true
                    connection.connectTimeout = 5_000
                    connection.readTimeout = 5_000
                    connection.setRequestProperty("Content-Type", "application/cmcd")
                    connection.outputStream.use { it.write(record.toByteArray(Charsets.UTF_8)) }
                    connection.responseCode
                } finally {
                    connection.disconnect()
                }
            } catch (e: Exception) {
                Log.w("beeframe", "dropped $record: ${e.message}")
            }
        }
    }
}
```

Wire it in a debug build, with the CMCD `sid` set to the same run id:

```kotlin
val events = CmcdEventReporter()
val mediaSourceFactory = DefaultMediaSourceFactory(context)
    .setCmcdConfigurationFactory { _ ->
        CmcdConfiguration(
            events.runId, null,
            object : CmcdConfiguration.RequestConfig {},
            CmcdConfiguration.MODE_QUERY_PARAMETER,
        )
    }
val player = ExoPlayer.Builder(context).setMediaSourceFactory(mediaSourceFactory).build()
events.player = player
player.addListener(events)

fun play(url: String) {
    val item = MediaItem.fromUri(url)
    events.start(item.localConfiguration?.uri)
    player.setMediaItem(item)
    player.prepare()
    player.playWhenReady = true
}
```

- One record per POST, keys alphabetical, `v=2`; `sid` quoted, `e`/`sta` tokens, `ts`/`pt`
  integer ms, `ec` an inner list of strings, as CTA-5004-B defines them.
- States: `s` on load; `p` when playing; `r` for buffering after the first `p`; `k` on seek;
  `a` when paused; `e` at the end; on error `e=e` with `PlaybackException.errorCode`, then `f`.
  Only changes are sent.
- Media3 seeks go `k`, `r`, `p`; the origin counts that buffering as the seek, not a rebuffer.
- Records are POSTed in order on one background thread; a failed POST is logged as `dropped`.
- `HttpURLConnection` needs the cleartext config from section 2.

On the emulator, a clean 360p stream with a pause and a seek gave states `starting, playing,
paused, playing, seeking, rebuffering, playing, ended`, a player-measured startup and no
rebuffers. A 404 on an audio segment gave `starting, playing, rebuffering`, error `2004`,
`fatal`, and `failure: "playback"`.

### iOS / tvOS 18+: AVPlayer

Play `run.playback.hls`; that alone records every request.
[`AVAssetResourceLoader.sendsCommonMediaClientDataAsHTTPHeaders`](https://developer.apple.com/documentation/avfoundation/avassetresourceloader/sendscommonmediaclientdataashttpheaders)
(iOS 18, tvOS 18, macOS 15; default `false`) adds CMCD headers:

```swift
import AVFoundation

let asset = AVURLAsset(url: URL(string: run.playback.hls)!)
if #available(iOS 18.0, tvOS 18.0, *) {
    asset.resourceLoader.sendsCommonMediaClientDataAsHTTPHeaders = true
}
let player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
player.play()
```

Apple documents only the Boolean: not which keys are sent, nor how `sid` is chosen. Look at
`requests[].cmcd` in `GET /v1/runs/<runId>` to see what your OS version sent. Forwarding play
states from AVPlayer is not covered yet.

---

## 5. What each platform can show

| | shaka 5.x (web) | Media3 (Android) | AVPlayer (iOS / tvOS 18+) |
| --- | --- | --- | --- |
| every request, with status and fault | yes | yes | yes |
| `bl` / `br` per request (CMCD request mode) | yes | segments only, not HLS playlists (1.5.1: `bl br d dl nor nrr ot sf sid st su tb`; init segments carry no `bl`/`br`/`d`) | keys the OS sends (not documented) |
| play states, errors (Event Mode) | yes, debug bundle | with the listener; no bitrate changes | no |
| startup, rebuffers, playing, ratio | yes | with the listener; otherwise `null` | `null` |
| failure, errors | yes | with the listener; otherwise `null` / empty, meaning nothing was reported | `null` / empty, meaning nothing was reported |
| `playing-without-segments` | yes | with the listener | never |
| `fault-without-reaction` | yes | with the listener, retry, state change or error counts; without it, only a missing retry fires (Media3 retries a 404 three times, then stops) | only a missing retry fires |
| `error-without-delivery-cause` | yes | with the listener | never |

shaka 4.x's event targets used different names and are not verified here; treat 4.x as request
mode only.

Two more players send no Event Mode data at all. A run of one is not a healthy run just because
nothing was reported — read its requests, not its metrics:

| player | what a run shows |
| --- | --- |
| hls.js (web) | every request, with status, fault and `Range` (`pnpm verify` plays a low-latency run in it). It sends no CMCD, so `bl` / `br` are absent and startup, rebuffers, playing, ratio and failure all read `null`, with no errors listed |
| Safari native HLS (macOS / iOS) | every request, with status and fault, plus whichever CMCD keys the OS sends. No play states or errors, so every metric reads `null` |

With either, `playing-without-segments` and `error-without-delivery-cause` never fire, and
`fault-without-reaction` fires only on a fault the player never retried.

---

## 6. Drive it from an agent

The agent skill in `docs/skills/beeframe` drives the HTTP API, so any agent that can call a URL can use
it; copy it into the repo's `./.claude/skills`:

| what | call |
| --- | --- |
| create a scenario | `POST /v1/scenarios` with a `ScenarioSpec`; an unbuildable stream is `422` listing the reasons |
| another run of it | `POST /v1/scenarios/<scenarioId>/runs` |
| what a run recorded | `GET /v1/runs/<runId>`: requests, reports, timeline, metrics, findings |
| compare its runs | `GET /v1/scenarios/<scenarioId>/runs`, newest first |
| every field and fault | `GET /openapi.json` |

**Set `publicUrl` for a device.** Playback URLs use the Host the API was called on, which is right
for a browser or emulator on the laptop and for Android over `adb reverse`. A phone or TV on Wi-Fi
needs the LAN address from section 1:

```sh
PUBLIC_URL=http://192.168.1.23:41773 node server.mjs
```

Browsers on other origins are refused with `403`; agents and curl send no `Origin` and are allowed.
The skill in [`docs/skills/beeframe`](skills/beeframe/SKILL.md) covers the
tuning loop and where each player's retry and buffer settings are documented.

---

## Troubleshooting

### The run page shows no requests

- The player loaded a different URL. Each run has its own `/play/<runId>/…`; check the one in
  the player is the run you opened.
- The URL points at a host the device cannot reach (you created the run against `localhost`
  but the device uses the LAN address, or the reverse). Create it against the address the
  device uses.
- Nothing reached the origin: see below.

### Requests are blocked before they leave the device

- Android: logcat shows `CLEARTEXT communication … not permitted`. The debug network security
  config is missing from the installed build or does not cover the host; `localhost` alone does
  not cover `192.168.1.23`.
- iOS / tvOS: an App Transport Security error. Add `NSAllowsLocalNetworking`, on iOS 17+ the
  per-IP exception, and check local network access was allowed.
- Web: "Mixed Content" in the console; the page is on `https://`.

### The device cannot reach the laptop

- Open `/health` in the device's browser. If that fails, it is the network, not the app.
- Same Wi-Fi, not a guest or isolated network; the macOS firewall allows `node`.
- The laptop's address changes with the network: `ipconfig getifaddr en0` again.
- Android over USB: rerun `adb reverse tcp:41773 tcp:41773` after reconnecting, and use `localhost`.

### Requests but no metrics

Expected for AVPlayer, and for Media3 without the listener: no play states were sent. With the
listener, look for `dropped` in logcat. On shaka 5.x:

- `cmcd.version` is `2` and you load the debug bundle.
- The `eventTargets` entry has both `url` and `events`.
- No 4.x names (`targets`, `timeInterval`): look for `Invalid config, unrecognized key`.
- The network panel shows `POST …/v1/runs/<runId>/events` responded `204`. `415` means the
  content type was not `application/cmcd` or `text/cmcd`; `404` means the run id is wrong.
