# A live origin in one Cloudflare Worker

A browser broadcasts its camera, and one Worker takes the pushes and serves the channel as live HLS and DASH. It
assembles [`beeframe/ingest`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/ingest#readme)'s
receiver and [`beeframe/packager`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/stream/packager#readme)'s
`serve` over one [`beeframe/store`](https://github.com/ahmedrowaihi/beeframe/tree/main/src/runtime/store#readme)
on an R2 bucket, so every Worker instance reads the same window.

```ts
import { INGEST_DEFAULTS, receiverOf } from "beeframe/ingest/Ingest"
import { SERVE_DEFAULTS, serve } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { type R2Bucket, r2Store } from "./src/R2Store.ts"

declare const bucket: R2Bucket

const receiver = receiverOf({ ...INGEST_DEFAULTS, store: r2Store(bucket) })
const origin = serve({
  ...SERVE_DEFAULTS,
  fetch,
  streamOf: ({ name }) => ({ source: { live: receiver.liveSourceOf(name), manifests: LIVE_MANIFESTS } })
})
```

- [`src/Worker.ts`](https://github.com/ahmedrowaihi/beeframe/blob/main/examples/cloudflare-live/src/Worker.ts) is the
  module: `PUT /ingest/<channel>/<track>/<file>` goes to the receiver, everything else to the origin
  (`/<channel>/master.m3u8`, `/<channel>/manifest.mpd`).
- [`src/R2Store.ts`](https://github.com/ahmedrowaihi/beeframe/blob/main/examples/cloudflare-live/src/R2Store.ts) is
  the `Store` over the binding: the version is `httpEtag`, a create is `onlyIf` `If-None-Match: *`, a replace
  `If-Match`. The binding is typed by the four methods it calls, so nothing here needs `@cloudflare/workers-types`.
- [`src/Publisher.ts`](https://github.com/ahmedrowaihi/beeframe/blob/main/examples/cloudflare-live/src/Publisher.ts)
  is `publish({ stream, origin, channel })`: a `getUserMedia` stream encoded by mediabunny, one fragmented MP4 per
  track, its init and each `moof`+`mdat` pushed as they are written. It encodes in software
  (`hardwareAcceleration: "prefer-software"`): Chrome's hardware H.264 encoder held the first frames about seven
  seconds. A track turned off with `enabled` keeps sending black or silence, so the timeline never breaks.

## Deploying it

Nothing here is a deployment. A host writes its own `wrangler.jsonc` with `"main": "src/Worker.ts"`, a recent
`compatibility_date` (no `nodejs_compat` flag is needed: `serve` hashes with Web Crypto by default), and one R2 binding
named `LIVE`, then runs `wrangler deploy`. Who may push to `/ingest/*`, and CORS for a publisher on another origin,
are the host's router's: put them in front of the Worker's `fetch`.

| setting | meaning |
| --- | --- |
| `LIVE` | the R2 bucket binding every channel's window, segments and inits are kept in |

## The test

`src/Main.test.ts` runs the Worker's `fetch` in Node over an in-memory bucket that keeps R2's behaviour (an MD5
`httpEtag`, a refused `onlyIf` resolving `null`, a paged listing). It pushes the recorded Interface-1 sequence in
[`pushed/`](https://github.com/ahmedrowaihi/beeframe/tree/main/examples/cloudflare-live/pushed) and asserts the HLS
master and media playlists list the segments, the MPD is dynamic, and a served segment is the pushed bytes; and it
holds `r2Store` to the `Store` contract. The publisher needs a browser, so it is type-checked only, under
`tsconfig.json`'s DOM lib (`pnpm typecheck`).

MIT.
