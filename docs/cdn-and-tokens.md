# The CDN, the token, and the origin

How a viewer gets a playback link, how the CDN decides whether to honour it, and what reaches this
origin. Written for someone wiring a CDN in front of `beeframe/packager`'s `serve` for video on demand.

Everything this needs from the origin is implemented. The token is what your backend mints and your edge
checks, and this describes the shape that fits;
[`examples/cdn-edge`](https://github.com/ahmedrowaihi/beeframe/tree/main/examples/cdn-edge#readme) is an edge
that checks one once the edge's own crypto has verified it.
[What this needs from the origin](#what-the-origin-does-for-the-cdn) lists what the origin does.

## There are two tokens, doing two different jobs

Most confusion about CDN security comes from using one word for both of these.

```
   viewer                     CDN edge                      origin
     │                           │                             │
     │  TOKEN A                  │                             │
     │  "this person may watch"  │                             │
     ├──────────────────────────▶│  1. is the signature good?   │
     │  short-lived, per-viewer  │  2. is it in date?           │
     │  minted by your backend   │  3. does it cover this path? │
     │                           │  4. right country?           │
     │                           │  5. drop the token           │
     │                           │  6. add its own proof ───────┤
     │                           │                             │
     │                           │  TOKEN B                     │
     │                           │  "I am the CDN"              │
     │                           │  one static secret,          │
     │◀──────────────────────────┤  the same for every viewer   │
     │                                                          │
                                                          serves bytes
```

**Token A** never reaches the origin. **Token B** says nothing about which viewer, and the origin library
never reads it: the host's router checks it in front of the origin, or the network makes the origin unreachable
except from the CDN. An origin that
tried to read Token A would need the viewer-signing key, and would have to vary its response per
viewer — which, as the next section shows, is the one thing it must never do.

## The rule everything else follows

```
   Does it change the BYTES we send?

        YES ──▶ it must be in the cache key ──▶ PATH or QUERY
                version, DRM on/off, stitched or not, quality cap

        NO  ──▶ keep it out of the cache key ──▶ HEADER
                who the viewer is, who the CDN is, where the bytes live
```

Break it one way and two viewers share a cache entry that should differ, so one of them gets the
wrong bytes. Break it the other way and the cache holds a copy per viewer:

```
   per-viewer IDENTITY in the key           per-entitlement CLASS in the key
   (a user id, a session id)                (a quality ceiling, a language set)

   viewer 1 ─▶ entry 1                      720p viewers ─┐
   viewer 2 ─▶ entry 2                      720p viewers ─┼─▶ entry A
   viewer 3 ─▶ entry 3                      720p viewers ─┘
        │                                   1080p viewers ─┬─▶ entry B
        └─ one origin fetch per VIEWER      1080p viewers ─┘
           instead of per segment.                │
           cache hit ratio ≈ 0.                   └─ one entry per class.
           FATAL                                     bounded. INTENDED
```

Entitlement classes are not free: each one is another copy of every manifest in every cache. Two or
three classes is a cache. Twenty is a cache you do not have.

## The flow, end to end

```
 1. client → your backend:   "play movie-7"

 2. your backend:
      ├─ checks the account:   subscriber, 720p tier, no ads, in SA
      ├─ reads the catalogue:   movie-7 is currently at version 3
      ├─ builds the URL with what the bytes are ALREADY IN IT:
      │
      │      https://cdn.example/v/movie-7.v3/master.m3u8
      │
      └─ mints a token that covers /v/movie-7.v3/ and nothing else,
         with the 720p class as its filter: video_height:0-720

 3. client → CDN edge: the five checks above, the filter narrowed, then forward

 4. the host's router:
      └─ from the CDN?    the header matches, or 403

 5. origin:
      ├─ WHAT content?    the path says movie-7, version 3
      ├─ WHERE are bytes? a naming rule, or a header the edge set
      └─ WHAT shape?      the query the edge wrote says cap at 720p
```

The link is minted **per playback request**, which is what keeps it honest. The client never holds a
long-lived URL, so it can never hold a stale one.

## Why the policy goes in the URL and not in the token

The token's job is to say which URLs it covers. If it says that, then what the bytes are can live in the
URL and nothing has to translate anything.

```
   POLICY IN THE TOKEN                     POLICY IN THE URL

   token: { tier: "basic" }                url:   /v/movie-7.v3/…
   edge:  tier → which filter?             token: covers that path
          a mapping table, kept in         edge:  does the token cover the
          step across every CDN                   path requested?
   origin: applies the filter                     yes → forward. no → 403
                                           origin: reads the path

   two places to get wrong                 one place
   one table per CDN to keep in step       the same logic everywhere
```

A viewer who edits the URL to `/v/movie-7.v2/` is now requesting a path the token does not cover, so the
edge refuses it. The URL restriction is the enforcement; the path is just data the origin reads.

This is what makes a single edge function enough: validate, check the URL restriction, strip, forward.
No lookup, no table, no per-CDN logic.

### The one policy a URL restriction cannot pin

A quality ceiling written as `?aws.manifestfilter=video_height:0-720` is on the master and nowhere else: a
player sends a master's query on none of the playlists and segments it lists, and the origin refuses a filter
on anything but a top document. So a token that pins the master's query covers nothing the player requests
next, and a token that covers the whole stream lets a viewer drop the query from the master.

The ceiling therefore rides in the token as a `filter` claim, in the same `aws.manifestfilter` grammar the
origin reads by default (its `filterOf` is `awsManifestFilter`) — not a tier, so there is still no table — and the edge narrows the request's own filter to it:

```
   token   filter: video_height:0-720
   request /streams/ch1/master.m3u8?aws.manifestfilter=video_height:480-1080;video_codec:h264
   sent    /streams/ch1/master.m3u8?aws.manifestfilter=video_height:480-720;video_codec:h264

   request video_height:1080-2160      nothing both allow  →  403
   request no filter                   the token's filter is the request's
```

What reaches the origin and the cache is still policy in the URL. The narrowed filter is written in one fixed
order, so every viewer of one class shares one cache entry.

A rendition's own playlist and segments carry no query, so the edge holds them to the class by their path: the
directory a request is under is the rendition, and the `master.m3u8` one level up, filtered to the token's
`filter`, must still list it. The edge reads that master unfiltered, one cached response shared by every viewer
of the channel, so a viewer who names a 1080p rung under a 720p token is refused:

```
   token   filter: video_height:0-720
   request /streams/ch1/v2/42.m4s      the 720p master does not list v2   →  403
   request /streams/ch1/v1/42.m4s      it lists v1                        →  forwarded
```

## What the token carries

Use [CAT, Common Access Token (CTA-5007-B)](https://shop.cta.tech/products/cta-5007-b), rather than a
format of our own. It is a signed token built on CBOR Web Token with claims meant for exactly this,
and it is deliberately not tied to one CDN vendor — which matters the moment there is a second CDN.

| claim | what it holds | who enforces it |
| --- | --- | --- |
| `iss` | who minted it | the edge, against a configured issuer |
| `aud` | which CDN and deployment may accept it | the edge |
| `exp` / `nbf` | the window it is valid in | the edge |
| `cti` | a token id, for logs and counting | your systems |
| **`catu`** | **which URLs it covers** | **the edge — this is the enforcement** |
| `catm` | which methods, so `GET` and `HEAD` only | the edge |
| `catgeoiso3166` | which countries | the edge, against its own location |
| `filter` | the quality class, in the `aws.manifestfilter` grammar | the edge, by narrowing a top document's filter to it and holding every rendition to it |

What is **not** in it is as important:

- **No DRM or ads claims.** They are in the path, and `catu` pins the token to that path. Put them in
  both places and the two will disagree one day. The quality class is the one policy in the token, as
  `filter`, for [the reason above](#the-one-policy-a-url-restriction-cannot-pin).
- **No user id or email.** It would end up in CDN access logs.
- **No source location.** Where the bytes live is the origin's business, and a viewer who can name it
  is a viewer who can aim the origin somewhere else.
- **Nothing that changes the bytes but is absent from the URL.** That is the rule above, and the cache
  cannot see claims.

## The addresses a token names are URLs

`catu` is already an address claim: the URL is what the origin derives every address from. A storage
address in its place would cost more than it says:

```
   a content address        sha256 of what the bytes are, and of the key that sealed them
   ─────────────────        ──────────────────────────────────────────────────────────────
   no prefix                a stream's segments share none, so catu must list every one:
                            2 hours of 4 s segments in 5 renditions is 9000 of them
   not there yet            a live segment's address is fixed when it is pushed, after the token
   a secret in it           the key digest, which an edge must not be able to compute
   a location               which this token must never carry, as above
```

So the token names URLs. An edge that has checked one forwards the request to the origin, and the CDN caches
the response by its `cache-control` ([offloading to a CDN](production-origin.md#offloading-to-a-cdn)): a segment
is immutable, so every viewer after the first is the CDN's, and a live manifest is held for half a target duration, a low-latency one for a second.
Staying available while the origin is down is the CDN's `stale-if-error`.

## Expiry, and the one genuinely awkward part

A two-hour film outlives any sensible token lifetime. CAT has a renewal claim, `catr`: when a token
nears its deadline the edge validates it anyway and returns a **fresh token in a response header**.

The catch, plainly: that requires the client to read a response header and use the new token from then
on. A plain HLS or DASH player will not do that by itself. It needs a hook in the player — which you
have in your own apps and do not have in a browser `<video>` element or on most television platforms.

```
   A. renewal (catr)                    B. one long-lived token
      exp ≈ minutes, rolling               exp = film length + margin
      needs a player hook                  no player changes
      a leaked link dies quickly           a leaked link is good for
      bookkeeping at the edge              one film, one sitting
```

**Start with B, scoped tightly by `catu`.** A leaked link then buys one stream at one version for one
sitting, not a library. Move to A for content where that is not good enough, and only on platforms
whose player you control. Do not build the renewal path before a stream needs it.

Two features to leave alone until there is a reason:

- **`catnip`**, which binds a token to an IP address. Akamai's own guidance is to avoid it unless every
  request comes from one address: dual-stack and mobile network changes break playback mid-film, and the
  failure presents as a stall rather than an error, which is expensive to diagnose.
- **Revocation lists.** `cti` gives a token an id, but revoking one means state at the edge consulted on
  every request. Short lifetimes are the cheap approximation. A real revocation list is a distributed
  system, and should be a deliberate decision rather than a claim switched on.

## How the CDN proves it is the CDN

One static secret in a request header, compared in constant time, `403` on mismatch. This is what
AWS Elemental MediaPackage v1 does, and it is enough **provided the origin is unreachable any other
way** — a private network, or the CDN's own origin access control. A static secret is identity, not
authorisation, and it leaks eventually, so it is a second lock and never the only one.

MediaPackage v2 moved to signing each request with AWS credentials instead, which is stronger and
needs the CDN to support AWS request signing. Worth doing if the CDN does; the header is the version
that works everywhere.

Either check is the host's. `beeframe/packager`'s `serve` is a library and checks no credential: the host's router
compares the header (or verifies the signature) before it hands the request to the origin's `fetch`, as it
strips a prefix. The same goes for CORS, for request metrics, and for the `WMPaceInfo` sidecar ETSI TS 104 002
reserves for the edge, which the router refuses to anything but the CDN.

## Replacing a video without stale links

Put the version in the path and the problem disappears, with nothing to purge.

```
   Monday      catalogue says movie-7 is v1
               link minted:  /v/movie-7.v1/…        CDN fills under .v1

   Tuesday     you re-encode; catalogue says v3
               link minted:  /v/movie-7.v3/…        CDN fills under .v3, fresh

   the v1 URLs are DIFFERENT URLs.
   they keep working while the old bytes exist,
   and return 404 cleanly once you delete them.
   nothing is purged, and nothing is ever silently wrong.
```

Without a version in the path, the CDN cannot republish a stream: segments are labelled `immutable`, so
new bytes behind an old URL are invisible in every cache, permanently. The origin itself follows the content
key the rule states, so it would serve the new bytes; the URLs in front of it would not.

## What the origin keeps, for video on demand

No response. With a CDN in front the CDN does all delivery caching, guided by the `cache-control` and `etag`
every response carries, and the origin computes each response from the stream, the same bytes on every request and
every instance. What it holds in memory, per instance, is what it reads to respond: each stream's segment index,
read once per stream, its open sources and its protection. Minted keys are the one thing in a shared store
(`beeframe/packager/drm/Minted`), so every instance encrypts a stream identically.

## Running it

Containers behind a load balancer, with autoscaling. The reason is the traffic shape rather than a
preference:

```
   with a CDN in front, origin traffic is LOW BUT BURSTY

     low        → serverless instances keep going cold
     bursty     → the burst arrives at cold instances
     cold start → a real viewer waits for the first manifest
```

That is the worst shape for serverless. `serve(...).fetch` is a fetch handler, so AWS's own Lambda
Web Adapter runs it with response streaming — but making it comfortable there means provisioned
concurrency, which is paying for warm capacity anyway.

One thing matters more than the compute choice: **turn on the CDN's origin shield or tiered cache.**
Without it, fifty edge locations miss to the origin independently, and each miss is packaged and encrypted
again; with it, they collapse into one.

Health probes, readiness and draining belong to the host's server, which owns the process; the origin is a
`fetch` it mounts, and `close()` lets go of what its sources hold once the server has stopped taking requests.

## What the origin does for the CDN

1. **States how long each response may be kept, and keeps none itself.** A segment is `immutable`, a manifest is
   held for its age, a live one for half a target (a second when low-latency), and a refusal is `no-store`; every response has an `ETag`
   and a conditional request is a `304`.
2. **Reads a stream's segment index once per instance.** It is on the path of every request a stream serves, so
   it is held in memory per stream rather than read from the source per segment per viewer.
3. **Keys everything by what the sources are, not by stream name.** A cache in front keys on the URL, so a
   versioned stream name is what makes the CDN fetch again. Behind it, a stream's identity is each source's
   URL with the validator its store returned (`ETag`, else `Last-Modified`, else size), and the segment index,
   the DRM identity and every `ETag` derive from that: a republish under one name is never served from what
   was minted for the old bytes, two names over one set of files share a segment index and a licence, and one
   name the rule resolves by request to two streams is two streams.
4. **Resolves a path to bytes through one function the deployment writes.** `serve({ ...SERVE_DEFAULTS, fetch, streamOf })`, called with the request: a
   stream plays as soon as its bytes are in place, whether they are files, an upstream or a live source. A file is a
   URL, read through the deployment's `fetch` with its own client and credentials. Absence stays distinct from
   failure: `undefined` from the rule and a `404` from the fetch are 404s, and a rejection or any other status is a
   502; both are `no-store`, and how long a CDN keeps a 404 is the CDN's to say.

Nothing here requires the origin to understand CAT, parse a viewer's token, or hold a signing key, and
it should not grow the ability to. The edge decides who may watch; the origin decides what the bytes
are.
