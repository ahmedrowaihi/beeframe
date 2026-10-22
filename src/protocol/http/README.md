# beeframe/http

How media bytes are delivered over HTTP, as plain functions: RFC 9110 byte ranges with the 206 and 416
that follow, the cache-control contract, and RFC 8216bis delivery directives, blocking reload and part
retention, and `Body`'s `cappedBytesOf`, a body it is handed read to a byte bound. No transport — a caller
turns these into whatever it speaks.

It does **not** handle requests: routing, conditional requests, status mapping and CORS belong to
whatever is serving, and both origins in this repository respond with a WHATWG `Response`. These are the
delivery rules they must agree on.

```ts
import { directiveOf, type PlaylistEdge, queryOf, reloadStateOf } from "beeframe/http/Reload"

/** What the server already knows before it writes the playlist: four segments, two parts into the next. */
const edge: PlaylistEdge = { mediaSequence: 2, segments: 4, trailingParts: 2, partTarget: 0.5 }

const directive = directiveOf(queryOf("live.m3u8?_HLS_msn=6&_HLS_part=1"))

export const held = directive === null || directive === "invalid"
  ? "serve it now"
  : reloadStateOf(edge, directive, 4) // "ready" | "wait" | "too-far"
```

## Why it is its own folder

A blocking reload is a promise about *time*: a player requests a part that does not exist yet and the
server holds the request open until it does. Two things decide when to release it — the playlist a client
can read, and the numbers a server holds before it writes one — and they must agree on every directive,
or a reload releases at a moment the playlist does not justify. That rule belongs in one place.

The two origins in this repository share it with `beeframe/packager` and `beeframe/packager/drm`. One
injects faults into the media it serves; the other serves media for real traffic and optimises for a CDN.
Both respond by these rules, so it is a folder of its own: it imports only `beeframe/gen` and `beeframe/base`, and nothing here reads a
socket or a file; the one loop, `heldUntil`, polls on the `Clock` its caller passes.

## What it holds

| module | holds |
| --- | --- |
| `Range` | `rangeOf` (RFC 9110 9.3.1), `rangedFor` (the status, headers and byte window a range response carries, under `If-Range`), `contentRangeOf` (14.4: what a 206 sent) |
| `Conditional` | `notModified` (13.1.2: `If-None-Match` by weak comparison over a list or `*`), `rangeHonoured` (13.1.5: `If-Range` by strong comparison) |
| `MediaType` | `MEDIA_TYPES` and `mediaTypeOf`: the media type a stream file's extension names; `UNKNOWN_MEDIA_TYPE`; `TTML_CODECS`, a `stpp` track's codecs by TTML profile |
| `Cache` | `IMMUTABLE`, `NO_STORE`, `manifestCache` and `liveManifestCache` — the cache-control contract both origins hand a CDN |
| `Reload` | `directiveOf` and `queryOf` (RFC 8216bis 6.2.5.2 delivery directives), `reloadStateOf` (the blocking-reload rule: hold, release or refuse), `heldUntil` (any hold polled every `HOLD_POLL` ms on a `Clock` for at most `HOLD_TARGETS` target durations, `holdLimitMs` of a target), `holdReload` (a blocking reload held by it: the window it is ready in, or why it is refused), `retainsParts` and `retainsSegments` (6.2.2 part and segment retention), `listedWindowOf` and `inWindow` (the epoch seconds a live listing covers, and what falls in them) |

`rangedFor` discriminates its result by status, so a caller cannot read a byte window out of a response
that sends none — a `416` states the length a range could have addressed and is never cached, whatever
policy the response it refuses would have carried.

`reloadStateOf` weighs a directive against a `PlaylistEdge` — the numbers themselves. For the same rule
against a playlist already written, `beeframe/studio/livesim/Bundle`'s `reloadState` parses one and applies this.

Docs: [the production origin](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/production-origin.md).

MIT.
