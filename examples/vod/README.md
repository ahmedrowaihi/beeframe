# VOD from a video file

Any video file in, an ABR ladder out, served as HLS and DASH. It assembles
[`beeframe/encoder`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/encoder#readme)'s `encode`
and [`beeframe/packager`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/packager#readme)'s
`serve`, and nothing else.

```sh
node examples/vod/src/Main.ts assets/long.mp4
```

## What it assembles

The encode writes one mp4 per rendition — three AVC rungs and the AAC audio on its own — wherever the host's
`targetOf` says, here a temp directory. Its key-frame interval is the segment length the origin serves with,
since the origin cuts only at key frames:

```ts
import { encode, type Rendition } from "beeframe/encoder/Encode"
import { REPRODUCIBLE } from "beeframe/encoder/Coding"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { streamsOf } from "beeframe/packager/Stream"
import { FilePathSource, FilePathTarget, Quality } from "mediabunny"

declare const media: string
declare const fromDisk: (request: Request) => Promise<Response>

const SEGMENT_SECONDS = 2

const LADDER = [
  { name: "360p", type: "video", codec: "avc", height: 360, quality: new Quality({ bitrate: 800_000 }) },
  { name: "240p", type: "video", codec: "avc", height: 240, quality: new Quality({ bitrate: 400_000 }) },
  { name: "144p", type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
  { name: "aac", type: "audio", codec: "aac", quality: new Quality({ bitrate: 128_000 }) }
] as const satisfies ReadonlyArray<Rendition & { readonly name: string }>

const fileOf = (rendition: (typeof LADDER)[number]) => `${media}/${rendition.name}.mp4`

await encode({
  source: new FilePathSource("assets/long.mp4"),
  renditions: LADDER,
  keyFrameInterval: SEGMENT_SECONDS,
  targetOf: (rendition) => new FilePathTarget(fileOf(rendition)),
  hardwareAcceleration: REPRODUCIBLE,
  wholeIntervals: false,
  signal: AbortSignal.timeout(10 * 60_000)
})

const origin = serve({
  ...SERVE_DEFAULTS,
  progressiveSegmentSeconds: SEGMENT_SECONDS,
  fetch: fromDisk,
  streamOf: streamsOf({ movie: { source: { files: LADDER.map((rendition) => `file://${fileOf(rendition)}`) } } })
})
```

The stream names its files by `file:` URL, and `fromDisk` is the host's fetch over them, answering a `Range`
with a `206` and a missing file with a `404`, as
[`origin-in-your-backend`](https://github.com/ahmedrowaihi/beeframe/tree/main/examples/origin-in-your-backend#readme)'s
does over its storage. Nothing is packaged in advance: the origin probes each file, names the video `v0`…`v2`
and the audio `a0`, and writes every playlist and segment per request. The source is 360p, so the ladder
tops out there rather than upscaling.

## What it prints

The encode, then the stream's addresses on Node's own `http` server, which serves until it is stopped and then
removes the directory:

```
encoded 360p, 240p, 144p, aac into /tmp/beeframe-vod-Xx7Q2a
HLS  http://127.0.0.1:53761/movie/master.m3u8
DASH http://127.0.0.1:53761/movie/manifest.mpd
```

The master playlist lists the three rungs over one audio group:

```
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a0",URI="a0/index.m3u8",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="1"
#EXT-X-STREAM-INF:BANDWIDTH=1063568,AVERAGE-BANDWIDTH=936343,CODECS="avc1.64001e,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=25.000,VIDEO-RANGE=SDR,AUDIO="audio"
v0/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=592672,AVERAGE-BANDWIDTH=531814,CODECS="avc1.640015,mp4a.40.2",RESOLUTION=428x240,FRAME-RATE=25.000,VIDEO-RANGE=SDR,AUDIO="audio"
v1/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=306428,AVERAGE-BANDWIDTH=278081,CODECS="avc1.64000c,mp4a.40.2",RESOLUTION=256x144,FRAME-RATE=25.000,VIDEO-RANGE=SDR,AUDIO="audio"
v2/index.m3u8
```

`src/Main.test.ts` runs the entry point twice at once and asserts that both encodes wrote byte-identical
files, that the HLS master and the MPD list the three video renditions and the audio, each rung near its bitrate, and that the third
segment of every rendition opens on a key frame at 4 seconds.

MIT.
