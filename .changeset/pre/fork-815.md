---
"beeframe": patch
---

On mediabunny fork 1.66.2-beta.815. A `cenc` stream's HLS states `METHOD=SAMPLE-AES-CTR` (no `IV`) and agrees with its MPD; a scheme HLS has no method for (`cbc1`, `cens`) and FairPlay under `cenc` are refused as `KeyError`. HLS keys come from the fork's `hlsKeysOf`. MV-HEVC spatial video keeps its `hfov` through what the origin serves and ingest re-packages.
