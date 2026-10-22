---
"beeframe": patch
---

Untangled: each fact written once (SCTE-35 parsing, the bit reader, the key period of a segment, live outputs behind one interface per container, the caption reader, timecode arithmetic), `Decision` split by job, the testing tool's URLs out of `beeframe/breaks`.

Fixed: a manifest could announce a key its segment was not under; a growing live segment shifted under ID3 and a TS part changed under an immutable header; a variant `.ts`'s ETag named a picture its body lacked; an unpublished sheet answered 304; a protected TS part with no key URI was served sealed; muxed MPEG-TS dropped ID3 and audio description; live outputs dropped an audio track's language and an fMP4 input's ID3; a table split across TS packets was cut short; a thumbnails-only filter differed between HLS and DASH.

Changed: `POST /v1/scenarios` refuses an unbuildable stream as `UnsupportedStream` (was `InvalidStream`); `receiverOf` is the one ingest constructor, events through `onEvent`; ads events through `onEvent` (no console output).
