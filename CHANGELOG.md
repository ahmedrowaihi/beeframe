# beeframe

## 0.1.0-alpha.8

### Patch Changes

- The `examples/` folder is gone: usage lives in each folder's README and in `docs/`, whose code type-checks. `docs/prior-art.md` states what livesim2 does today.

## 0.1.0-alpha.7

### Patch Changes

- On mediabunny fork 1.66.2-beta.822. The ST 2110-20 sender packs a frame in under a millisecond (it read a native stride per sample, so it fell behind real time at 25 fps), and flushes what it holds within `outputDrainSeconds` at the stop. On arm64, x264's 10-bit code is documented as not byte-repeatable; the MXF repeat check runs on ProRes.

## 0.1.0-alpha.6

### Patch Changes

- The studio's livesim takes its live window, edge, retention and presentation delay from the packager's live rules (RFC 8216bis 6.2.2 retention, `retainsSegments` in `beeframe/http`), so the studio and the origin agree on one stream. `serve` and `playoutOf` hash with Web Crypto by default, so a Worker without DRM bundles no `node:crypto`; `finishedSegmentsChannelOf` is public. New example, `examples/cloudflare-live`: a browser broadcaster pushing to a Cloudflare Worker that ingests and serves HLS and DASH over R2.

## 0.1.0-alpha.5

### Patch Changes

- On mediabunny fork 1.66.2-beta.820, its MXF reader release: D-10 audio read from MXF is PCM (it was AES3 framing read as PCM, four times its length for four channels), clip-wrapped sound comes in grouped packets, durations follow the index rate, and DNxHD and vendor MXF files open and name their codecs.

## 0.1.0-alpha.4

### Patch Changes

- On mediabunny fork 1.66.2-beta.815. A `cenc` stream's HLS states `METHOD=SAMPLE-AES-CTR` (no `IV`) and agrees with its MPD; a scheme HLS has no method for (`cbc1`, `cens`) and FairPlay under `cenc` are refused as `KeyError`. HLS keys come from the fork's `hlsKeysOf`. MV-HEVC spatial video keeps its `hfov` through what the origin serves and ingest re-packages.

## 0.1.0-alpha.3

### Patch Changes

- Untangled: each fact written once (SCTE-35 parsing, the bit reader, the key period of a segment, live outputs behind one interface per container, the caption reader, timecode arithmetic), `Decision` split by job, the testing tool's URLs out of `beeframe/breaks`.
  
  Fixed: a manifest could announce a key its segment was not under; a growing live segment shifted under ID3 and a TS part changed under an immutable header; a variant `.ts`'s ETag named a picture its body lacked; an unpublished sheet answered 304; a protected TS part with no key URI was served sealed; muxed MPEG-TS dropped ID3 and audio description; live outputs dropped an audio track's language and an fMP4 input's ID3; a table split across TS packets was cut short; a thumbnails-only filter differed between HLS and DASH.
  
  Changed: `POST /v1/scenarios` refuses an unbuildable stream as `UnsupportedStream` (was `InvalidStream`); `receiverOf` is the one ingest constructor, events through `onEvent`; ads events through `onEvent` (no console output).

## 0.1.0-alpha.2

### Patch Changes

- On mediabunny fork 1.66.1-beta.809, whose packages state their `mediabunny` peer optional: `beeframe` installs beside `@mediabunny/server` without `legacy-peer-deps`, one copy of the core in the tree.

## 0.1.0-alpha.1

### Patch Changes

- Publish the tarball pnpm packs, so `exports` resolve to `dist/*.js`.

## 0.1.0-alpha.0

### Minor Changes

- First alpha: a just-in-time HLS and DASH origin, live encoding and DASH-IF ingest, ad decisions and stitching, DRM, and a fault-injecting studio for testing players, as libraries on the WHATWG fetch contract.
