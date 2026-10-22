# beeframe/studio/proxy

Relay a real HLS or DASH stream the way [beeframe](https://github.com/ahmedrowaihi/beeframe) does, without becoming an open proxy. Every upstream fetch refuses loopback, private, link-local, multicast and cloud metadata addresses (IPv4, IPv6 and IPv4 reached through IPv6), on the first request, on every redirect hop and on the address each connection actually uses. Playlists are read whole up to 4 MiB and cached on their live refresh rules; media bytes stream through with only the player's Range and conditional headers, never its cookies, authorization or CMCD.

```sh
npm install beeframe
```

```ts
import { run, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { LISTED_MAX } from "beeframe/studio/manifest/MpdWalk"
import { nodeSend, PROXY_DEFAULTS, remoteOf } from "beeframe/studio/proxy/Remote"
import { upstreamOf } from "beeframe/studio/proxy/Upstream"
import { ProxySource } from "beeframe/spec/media/Spec"
import { decodeOrThrow } from "beeframe/schema/Schema"

const source = decodeOrThrow(ProxySource, { kind: "proxy", url: "https://cdn.example/live/master.m3u8" })
const upstream = upstreamOf(remoteOf(PROXY_DEFAULTS, LISTED_MAX, SYSTEM_CLOCK, nodeSend(PROXY_DEFAULTS)), PROXY_DEFAULTS.classifyTimeoutMs, SYSTEM_CLOCK)

function* program() {
  const kind = yield* upstream.classify(source, []) // "hls"; refused for a private address, URL credentials, or not a playlist
  const media = yield* upstream.media(source, new URL("video/seg-1.m4s", source.url), "GET", { range: "bytes=0-99", cookie: "not sent" }, { ignoreRange: false, conditional: true })
  return { kind, status: media.status, bytes: (yield* media.whole()).length }
}

run(program(), AbortSignal.timeout(30_000)).then(console.log) // { ok: true, value } or { ok: false, error }
```

`allowHosts` names hosts that may resolve to a private address, for a CDN on your own network. `Remote` is the fetcher underneath: it is named for what it reads, since this folder fetches from someone else's origin rather than being one: `playlist`, `init`, `media`, and `segmentStart` (a segment's first `tfdt` in seconds, from its head and its init). What a playlist lists, its faults and ad stitching are `beeframe/studio/manifest`'s; `beeframe/studio/core` keeps each run's state.

`remoteOf` takes `ProxyOptions`, `listedMax` (how many segments of a live MPD timeline time its reuse), a `Clock` and `send`, the one request it makes, and `upstreamOf` the remote, `classifyTimeoutMs` and the clock; `PROXY_DEFAULTS` holds a value for each option, and a caller
overrides what it decides: `remoteOf(options, LISTED_MAX, SYSTEM_CLOCK, nodeSend(options))` over `{ ...PROXY_DEFAULTS, allowHosts: ["127.0.0.1"] }`. `nodeSend(options)` is the `send` that checks the address each connection uses and times out idle sockets; a test passes its own.

| option | default | meaning |
| --- | --- | --- |
| `allowHosts` | `[]` | hosts a proxy scenario may reach on a private address, e.g. `127.0.0.1` |
| `maxRedirects` | `5` | |
| `headersTimeoutMs` | `15000` | upstream response headers |
| `playlistTimeoutMs` | `15000` | a whole upstream playlist |
| `classifyTimeoutMs` | `10000` | create's first look at an upstream |
| `idleTimeoutMs` | `30000` | an upstream socket that sends nothing this long fails |
| `playlistBytes` | `4194304` | larger playlists fail |
| `initBytes` | `1048576` | larger init segments fail |
| `headBytes` | `8192` | bytes of a segment's head read for its `tfdt` |
| `wholeBytes` | `67108864` | a truncated body with no length, or a segment an `emsg` is inserted into, is read whole up to this |
| `playlistsCached` | `1024` | |
| `initsCached` | `256` | init segment timescales kept |
| `startsCached` | `1024` | segment start times kept |
| `masterTtlMs` | `60000` | how long a cached master playlist or static MPD is reused; a live window's own timing decides the rest |

`mediabunny` is an npm alias to the `@ahmedrowaihi/mediabunny` fork, as in `beeframe/packager`.

Docs: [architecture](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/architecture.md), [integrate a player](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/integrate-a-player.md), [findings](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/findings.md).

MIT.
