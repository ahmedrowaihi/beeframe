# A CDN edge in front of the origin

What an edge function does with a viewer's [CAT](https://shop.cta.tech/products/cta-5007-b) token once its own
crypto has verified the signature: check the claims against the request, hold the request's filter to the
viewer's entitlement, and forward what it lets through to the origin, whose responses the CDN caches.
`src/Edge.ts` is the part an edge bundles; it reads no network and holds no key.
[`src/Main.ts`](https://github.com/ahmedrowaihi/beeframe/blob/main/examples/cdn-edge/src/Main.ts) puts it in
front of [`beeframe/packager`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/packager#readme)'s
`serve(...).fetch`, pushes a channel through
[`beeframe/ingest`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/ingest#readme)'s
receiver over a memory store, and plays it.

```sh
node examples/cdn-edge/src/Main.ts
```

## What it assembles

```ts
import type { Json } from "beeframe/base/Json"
import { claimsOf, decide, keeps, TOP_DOCUMENTS } from "./src/Edge.ts"

/** The claims your CAT library decoded after checking the signature. */
declare const verified: { readonly [claim: string]: Json }
/** The unfiltered master a held request names, read through the CDN's cache. */
declare const master: (path: string) => string

const claims = claimsOf(verified)
const decision = claims.ok ? decide(claims.value, {
  method: "GET",
  url: "https://cdn.example/streams/ch1/v0/42.m4s",
  country: "SA",
  now: Math.floor(Date.now() / 1000)
}, { issuer: "https://backend.example", audience: "cdn.example", topDocuments: TOP_DOCUMENTS }) : undefined

if (decision === undefined || decision._tag === "Refused") {
  // respond 401 or decision.status, and never reach the origin
} else if (decision.held !== undefined && !keeps(master(decision.held.master), decision.held)) {
  // respond 403: the token's filter does not keep this rendition
} else {
  // fetch decision.forward from the origin, through the CDN's cache
}
```

The claims are the ones CTA-5007-B names, plus one of ours:

| claim | the edge |
| --- | --- |
| `iss`, `aud` | must name this edge's issuer and audience |
| `exp`, `nbf` | must hold the request's time |
| `catm` | must list the method |
| `catgeoiso3166` | must list the viewer's country |
| `catu` | each component it restricts — `scheme`, `host`, `path`, `query`, `parentpath`, `filename` — must match by `exact`, `prefix`, `suffix` or `contains` |
| `filter` | an `aws.manifestfilter` the request's filter on a top document is narrowed to, and every other request's rendition is held to |

A restriction the edge cannot read — another `catu` component, a regex or hash match — is a refusal, never
skipped. Claims it does not enforce, such as `cti`, are left to whoever reads them. A top document is the one a player starts from (`master.m3u8`, `manifest.mpd`). A playlist or segment under
it is held: its directory is the rendition, and `keeps` says whether the `master.m3u8` one level up, filtered
to the token's `filter`, still lists it. That master is one cached response shared by every viewer of the channel,
and a viewer who names a rung above the ceiling is refused.

A covered request goes to the origin as `decision.forward` — here a call to `origin.fetch`, at the edge a fetch to
the origin's URL — and the CDN caches the response by the origin's `cache-control`.
[The CDN, the token, and the origin](https://github.com/ahmedrowaihi/beeframe/blob/main/docs/cdn-and-tokens.md)
says why the token names URLs and not storage addresses.

## What it prints

```
/streams/ch1/master.m3u8  origin /streams/ch1/master.m3u8?aws.manifestfilter=video_height%3A0-720 200
/streams/ch1/a0/index.m3u8  origin /streams/ch1/a0/index.m3u8 200
/streams/ch1/a0/init.mp4  origin /streams/ch1/a0/init.mp4 200
/streams/ch1/a0/0.m4s  origin /streams/ch1/a0/0.m4s 200
...
/streams/ch1/v0/2.m4s  origin /streams/ch1/v0/2.m4s 200
/streams/ch2/master.m3u8  403 the token does not cover this URL's path
/streams/ch1/master.m3u8  403 the filter requests nothing the token is entitled to
/streams/ch1/master.m3u8  401 the token has expired
/streams/ch1/master.m3u8  403 the token does not cover US
/streams/ch1/v0/0.m4s  403 the token's filter does not keep v0
/streams/ch1/a0/0.m4s  origin /streams/ch1/a0/0.m4s 200
```

The master carries the viewer's filter in its query, so the CDN caches it per filter; every playlist and
segment it lists has no query and is one cached response for every viewer. The last two are a token whose filter starts above the channel's one
video rung: its segments are refused, and the audio it still keeps is served. `src/Main.test.ts` runs this entry point and asserts what it printed,
and holds each claim to a refusal.

MIT.
