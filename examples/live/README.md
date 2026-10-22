# A live channel from a live feed

A live feed in, an ABR ladder encoded live, pushed to an ingest receiver and served as live HLS and DASH: what
AWS Elemental MediaLive and an origin do, in one process. It assembles
[`beeframe/encoder`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/encoder#readme)'s `encodeLive`,
[`beeframe/ingest`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/ingest#readme)'s receiver over
[`beeframe/store`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/store#readme)'s memory `Store`,
and [`beeframe/packager`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/packager#readme)'s `serve`.

```sh
node examples/live/src/Main.ts assets/long.mp4
```

or, from a contribution encoder publishing MPEG-TS over SRT, with a backup the channel fails over to:

```sh
node examples/live/src/Main.ts "srt://127.0.0.1:9000?mode=listener" "srt://127.0.0.1:9001?mode=listener"
node examples/live/src/Publish.ts assets/long.mp4 "srt://127.0.0.1:9000?mode=caller"
node examples/live/src/Publish.ts assets/long.mp4 "srt://127.0.0.1:9001?mode=caller"
```

or from one publishing FLV over RTMP, as OBS or the ffmpeg CLI does:

```sh
node examples/live/src/Main.ts rtmp://127.0.0.1:1935/live/key
ffmpeg -i assets/long.mp4 -c copy long.ts
ffmpeg -re -i long.ts -c:v copy -c:a aac -f flv rtmp://127.0.0.1:1935/live/key
```

`ffmpeg -re` reads in file order, and `long.mp4` stores about a second of one track per chunk, which holds the other
back past the loss bound; MPEG-TS interleaves its tracks packet by packet.

## What it assembles

Each argument is an input, the first preferred. An input is the file remuxed to MPEG-TS and released at its own bitrate,
an SRT listener read through `@mediabunny/server`'s `NetworkSource` (which also takes `udp`, `rtp`, `tcp` and `http(s)`
URLs, as listener or caller, and waits 30 s by default for a sender to connect and for each read), or an
`rtmp://host:port/app/playpath` URL read through its `RtmpSource` with `mode: "listener"`, since it calls out by
default: an RTMP server an encoder publishes to, whose AVC or HEVC (enhanced RTMP) and AAC are stream-copied. A
`rist://host:port` URL is read through `@mediabunny/server`'s `RistSource`: a RIST main profile (VSF TR-06-2) receiver in
TypeScript, asking the sender again for what it lost within its 1000 ms `bufferMs`, the latency it adds;
librist's `ristsender` feeds it at its default profile. It delivers nothing across a profile mismatch, and ffmpeg's bare `-f rtp_mpegts` cannot feed it, since it waits
for the RTCP report with SDES a RIST sender opens with. An `http(s)://…m3u8` URL, another origin's HLS stream (this
example's own `master.m3u8` among them), is read through mediabunny's `UrlSource` as MediaLive's HLS pull input does,
and `encodeLive` plays it out on the clock `hlsBufferSeconds` behind. Each is a
mediabunny `Input` whose packets arrive in real time. A read waits a second past the loss bound, since `encodeLive`
disposes a lost input and it closes once its read in flight settles; an RTMP read ends within about twice its timeout,
and one that ends while a publisher is merely slow drops what it was reading, so it fires only once the feed is lost
already. An RTMP listener still waiting for a publisher holds the process until its `connectTimeout` (30 s), `SIGTERM`
included. `src/Publish.ts` is the encoder publishing to it: the file's own packets muxed to MPEG-TS by
node-av and sent at their own pace, and on `SIGINT` it drains for a second, since SRT discards what it still holds
when the connection closes, and exits, which is what closes its connection. `encodeLive` encodes each rung from it and pushes
every init and segment with DASH-IF Live Media Ingest Interface-1 through the host's `fetch`, to the receiver Node's
`http` server takes pushes for under `/ingest/`; the origin serves the channel from the receiver's window:

```ts
import { NEVER } from "beeframe/encoder/Detect"
import { PRIMARY_AUDIO } from "beeframe/encoder/Audio"
import { M2TS_DEFAULTS, type Rendition } from "beeframe/encoder/Encode"
import { SrtTarget } from "@mediabunny/server"
import { LIVE_DEFAULTS, NO_AUDIO_NORMALISATION, BLACK, encodeLive, noActions } from "beeframe/encoder/Live"
import { NO_DVB_SUBTITLES, NO_TELETEXT, NO_TEXT_TRACK } from "beeframe/encoder/LiveInputs"
import { NO_PASSTHROUGH, TS_SCTE35_PID } from "beeframe/encoder/LiveOutputs"
import { noInputErrors } from "beeframe/relay/Relay"
import { INGEST_DEFAULTS, receiverOf } from "beeframe/ingest/Ingest"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { memoryStore } from "beeframe/store/Store"
import { type Input, Quality } from "mediabunny"

declare const primary: () => Promise<Input>
declare const backup: () => Promise<Input>
declare const base: string

const LADDER = [
  { type: "video", codec: "avc", height: 360, quality: new Quality({ bitrate: 800_000 }) },
  { type: "video", codec: "avc", height: 240, quality: new Quality({ bitrate: 400_000 }) },
  { type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
  { type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }
] as const satisfies ReadonlyArray<Rendition>

const receiver = receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })
const origin = serve({
  ...SERVE_DEFAULTS,
  fetch,
  streamOf: ({ name }) => ({ source: { live: receiver.liveSourceOf(name), manifests: LIVE_MANIFESTS } })
})

const stopping = new AbortController()
await encodeLive({
  inputs: [{ name: "primary", open: primary, teletextPage: 888, textTrackPage: 888, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }, { name: "backup", open: backup, teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }],
  ...LIVE_DEFAULTS,
  blackSeconds: NEVER,
  silenceSeconds: NEVER,
  audioNormalisation: NO_AUDIO_NORMALISATION,
  frameCaptures: [],
  onInputError: noInputErrors,
  outputs: [{ name: "srt://127.0.0.1:9100", tracks: ["v0", "a0"], container: "mpegts", scte35Pid: TS_SCTE35_PID, teletextPid: NO_PASSTHROUGH, dvbSubtitlesPid: NO_PASSTHROUGH, timedMetadataPid: NO_PASSTHROUGH, m2ts: M2TS_DEFAULTS, targetOf: () => new SrtTarget("srt://127.0.0.1:9100") }],
  onOutputError: (output, error) => console.error(`${output}: ${error.message}`),
  slate: BLACK,
  renditions: LADDER,
  segmentSeconds: 2,
  hardwareAcceleration: "prefer-hardware",
  actionsOf: noActions,
  push: fetch,
  receiver: `${base}/ingest/`,
  channel: "ch1",
  signal: stopping.signal
})
```

With `SRT_OUTPUT` set, the channel's 360p rung and its audio also go out as MPEG-TS over SRT to that URL, the very
packets the push carries, reconnecting `OUTPUT_RECONNECT_SECONDS` after its receiver goes away:

```sh
SRT_OUTPUT="srt://127.0.0.1:9100" node examples/live/src/Main.ts assets/long.mp4
ffplay "srt://127.0.0.1:9100?mode=listener"
```

With `RTMP_OUTPUT` set, they also go out over RTMP to that URL as fragmented MP4 the fork publishes as FLV:

```sh
ffmpeg -listen 1 -i rtmp://127.0.0.1:1935/live/channel -c copy channel.flv &
RTMP_OUTPUT="rtmp://127.0.0.1:1935/live/channel" node examples/live/src/Main.ts assets/long.mp4
```

With `TELETEXT_PAGE` set (`888`, say), each MPEG-TS input's teletext subtitles on that page are carried as CEA-608
CC1 captions on every rung, as MediaLive's teletext-to-embedded captions are, unless the input carries captions in its
SEI already:

```sh
TELETEXT_PAGE=888 node examples/live/src/Main.ts "srt://127.0.0.1:9000?mode=listener"
```

With `TEXT_TRACK_PAGE` set (`888`, say), that teletext page is pushed as WebVTT text track `t0` too, which the
origin serves as a subtitle rendition: a `SUBTITLES` group in `master.m3u8` and a `wvtt` text AdaptationSet in
`manifest.mpd`:

```sh
TEXT_TRACK_PAGE=888 node examples/live/src/Main.ts "srt://127.0.0.1:9000?mode=listener"
```

With `DVB_SUBTITLES` set to a language (`eng`, say), each MPEG-TS input's DVB subtitle service in that language is
burned into the picture of every video rung, as MediaLive's DVB-Sub source to a burn-in destination is. `DVB_FONT` is
the TrueType or OpenType font a service's character-coded objects are drawn in, 24 pixels of the subtitle display high;
bitmap objects need none, but which a service sends is not known until it sends it:

```sh
DVB_SUBTITLES=eng DVB_FONT="$(fc-match --format=%{file} sans)" node examples/live/src/Main.ts "srt://127.0.0.1:9000?mode=listener"
```

| setting | meaning |
| --- | --- |
| `SRT_OUTPUT` | an SRT URL the 360p rung and its audio also go out to as MPEG-TS |
| `RTMP_OUTPUT` | an RTMP URL they also go out to as fragmented MP4 |
| `TELETEXT_PAGE` | the teletext page carried as CEA-608 CC1 on every rung |
| `TEXT_TRACK_PAGE` | the teletext page pushed as WebVTT text track `t0` |
| `DVB_SUBTITLES` | the language of the DVB subtitle service burned into every video rung |
| `DVB_FONT` | the font a DVB service's character-coded objects are drawn in; required with `DVB_SUBTITLES` |

`hardwareAcceleration` is `"prefer-hardware"`: a live segment is encoded once and must keep up, and nothing
addresses it by its bytes. On an Apple M3 Pro this ladder encodes a 2 s segment in 0.10 s on `h264_videotoolbox`
and 0.16 s on `libx264`, so either keeps up with room to spare.

## What it prints

```
encoding v0 360p, v1 240p, v2 144p and a0 aac with prefer-hardware from 2 inputs, the first preferred, pushing to http://127.0.0.1:54830/ingest/ch1/
HLS  http://127.0.0.1:54830/ch1/master.m3u8
DASH http://127.0.0.1:54830/ch1/manifest.mpd
ended
```

The channel outlives its inputs. When the primary is lost — its SRT sender goes away, or sends nothing for a second —
the encoder moves to the backup; when both are, it encodes a black slate and silence; a primary that publishes again
is taken back where a segment opens. A file that runs out is played again from its start. Through all of it the
playlists number their segments on with no `EXT-X-DISCONTINUITY` and the MPD keeps one Period. `ended` comes only on
`SIGINT`: each track's last segment goes with the `lmsg` brand, its media playlist gains `EXT-X-ENDLIST` and the MPD
states `@mediaPresentationDuration` with no `@minimumUpdatePeriod`, and the origin keeps serving that final window
until `SIGTERM`.

`src/Main.test.ts` runs the entry point on the file, on an SRT listener `src/Publish.ts` publishes to over loopback, on a RIST listener librist's `ristsender` relays the ffmpeg CLI's UDP to,
on two SRT listeners, on an RTMP listener the ffmpeg CLI publishes to, and on an RTMP primary with an SRT backup, and asserts for each that the media playlist grows without `EXT-X-ENDLIST`, that the MPD is
dynamic with every rung, that the newest segment of each rung opens on a key frame at the time the MPD places it, and
that `SIGINT` ends both manifests. A publisher stopping leaves the channel growing on the slate; with two, the
channel keeps growing with no discontinuity and one Period as the primary's publisher stops, then the backup's, and
then the primary's starts again; with an RTMP primary, its publisher stops and starts again over the SRT backup. The
RTMP publisher reads the file remuxed to MPEG-TS, as above.

MIT.
