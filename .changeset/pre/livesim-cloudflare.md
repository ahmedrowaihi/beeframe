---
"beeframe": patch
---

The studio's livesim takes its live window, edge, retention and presentation delay from the packager's live rules (RFC 8216bis 6.2.2 retention, `retainsSegments` in `beeframe/http`), so the studio and the origin agree on one stream. `serve` and `playoutOf` hash with Web Crypto by default, so a Worker without DRM bundles no `node:crypto`; `finishedSegmentsChannelOf` is public. New example, `examples/cloudflare-live`: a browser broadcaster pushing to a Cloudflare Worker that ingests and serves HLS and DASH over R2.
