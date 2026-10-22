# Behind a shared cache

The origin states every response's `Cache-Control` and `ETag` ([what a CDN needs](production-origin.md#what-a-cdn-needs));
what caches them is the host's. `pnpm verify-cdn` puts two real caches in Docker in front of an origin and ingest
receiver of their own — the official `varnish:9.0.3` image with its stock VCL, and `nginx:1.29.3` with the
`proxy_cache` block below — and counts, at a port only the cache fills from, every request that reached the
origin. VOD is `assets/long.mp4` packaged per request (the filter claims use a two-rung fixture ladder); live is a
channel pushed to the receiver as the conformance live tests push it.

## Configuration

**Varnish** needs nothing: the stock VCL, `VARNISH_BACKEND_HOST` pointing at the origin. Its default ten seconds
of grace is turned off by the `stale-while-revalidate=0` every live manifest states.

**nginx** caches only what `proxy_cache` names, revalidates only with `proxy_cache_revalidate`, and collapses
concurrent misses only with `proxy_cache_lock`:

```nginx
proxy_cache_path /var/cache/nginx/beeframe keys_zone=beeframe:10m;

server {
  listen 80;
  proxy_http_version 1.1;
  proxy_cache beeframe;
  proxy_cache_revalidate on;
  proxy_cache_lock on;

  location / {
    proxy_pass http://origin;
  }

  # Live channels: a byte range of a segment still being written goes to the origin.
  location /live/ {
    proxy_pass http://origin;
    proxy_cache_bypass $http_range;
    proxy_no_cache $http_range;
    proxy_set_header Range $http_range;
    proxy_set_header If-Range $http_if_range;
  }
}
```

The live location is there for LL-HLS byte-range parts. nginx drops a client's `Range` on the way to the origin
and serves ranges from the object it fetches whole, but a segment requested while it is written has no length
yet, and nginx serves a range of an object without a `Content-Length` as `200` and the whole body, for as long as
it keeps it (a year, `immutable`). Passing ranges on a live path through to the origin gives a `206` of exactly the
part; the origin marks a range of a growing segment `no-store`, so nothing of it is kept, and the segment requested
whole is still cached once.

The default cache key, `$scheme$proxy_host$request_uri`, keeps the query, which is what a filter, a trim window
and an ad session need. A player's own query (CMCD) is another object under the same `ETag`: folding it is the
cache key's job, in either cache.

## What was measured

| claim | Varnish | nginx |
| --- | --- | --- |
| a segment and an init (`immutable`, a year), six requests each | one origin request each, five hits, the origin's bytes | the same |
| a finished master and MPD past their `max-age` | served once from grace while Varnish sent `If-None-Match`; a second origin instance answered `304`; hits again after | revalidated in line (`REVALIDATED`): `If-None-Match` to the second instance, `304`, then `HIT` |
| `ETag` of master, MPD, media playlist, init and segment on two origin instances | equal | equal |
| the client's own `If-None-Match` on a cached segment | `304` from the cache, no origin request | the same |
| a `404` refusal (`no-store`), three times | three origin requests, never kept | the same |
| `bytes=0-99`, `bytes=1000-1999`, `bytes=-50`, one past the end, then whole, of a 580 kB segment | `206`, `206`, `206`, `416 bytes */<size>`, `200` hit; byte for byte the origin's; one origin request without `Range` | the same |
| master and MPD with and without `aws.manifestfilter`, masters under two `sessionId`s | six objects, each filled once and the origin's on repeat; each session's master links its own session; the links under them are query-less and filled once for all; no `Vary` | the same |
| `CMSD-Static`, `ETag`, `Cache-Control`, `Content-Type`, `Content-Length` on a hit | the origin's, on every kind of response; no `CMSD-Dynamic` | the same |
| a live playlist and MPD (`max-age=2` of a 4 s target), a segment pushed just after the cache filled it | the new one served about 2.0 s after the push, never graced | about 3.0 s after: see below |
| a low-latency playlist (`max-age=1`) | about 1.0 s after a part is pushed | about 2.0 s after |
| 6 players on one `_HLS_msn`/`_HLS_part` | one held origin request; all answered 15 ms after the part was pushed | one held origin request; the other five answered about 300 ms later |
| another `_HLS_msn`/`_HLS_part` | its own origin request, the origin's playlist | the same |
| a part of the segment being written, by range | `206` from the one whole transfer, before the segment completed | `206` from the origin itself (the live location), before it completed |
| the parts of the completed segment | `206` from the one cached object | `206` from the origin; the segment whole filled once |
| 4 viewers of the segment being written, whole | one origin transfer, every viewer receiving bytes as it grows | one origin transfer; the filling viewer streams, the other three wait for it to complete |

## What a cache does differently

**nginx's clock is whole seconds.** It stores an object's expiry as a second and serves it until that second has
passed, so an object is held for up to a second past its `max-age`: a 4 s target's playlist up to 3 s, a
low-latency one up to 2 s. The origin's `max-age=1` is already the floor; nginx offers no finer one. A player's
blocking reloads are other cache keys, answered when the part they ask for exists, so a low-latency player is not
held back by it.

**`proxy_cache_lock` makes waiters poll.** The request that fills an object streams it; the others look again
about every 500 ms, so a blocking reload shared by several players is answered up to half a second later for all
but the first, and a viewer of a segment being written receives it only when it completes. Varnish streams one
fill to every waiter.

**nginx sends no `Age`.** A player's age arithmetic sees every response as new.

A playlist held for a whole target can reach a player a segment late, which adds latency and trips its
unchanged-playlist backoff, so the origin holds a live one for half.
