# beeframe/ts

MPEG-TS transport packets (ISO/IEC 13818-1) read in place: the packet header fields and the PCR, PAT, PMT and SDT tables (the transport_stream_id, each program's streams and PCR PID (`pcrPidsOf`) with the codec `codecOf` names and each stream's language, each service's name and provider), PSI and SI sections reassembled across packets (`sectionReaderOf`, which `readTables` reads its tables through, so a table spanning packets or calls is read whole, and `readSection` one whole section), where a PES opens and its PTS and DTS, whole PES packets reassembled as their bytes arrive (`pesReaderOf`, each `{ pid, time, data }`), the teletext and subtitling descriptors EN 300 468 lists a PMT's pages and services in and the ID3 metadata descriptor, and the continuity counter restamp a splice or a remux needs so a joined stream's counters never jump. `beeframe/ts/Elementary`'s `streamFactsOf(codec, pesData)` reads an AVC or HEVC picture's size, frame rate and scan from its SPS and an AAC, AC-3 or E-AC-3 stream's channels and sample rate from its frame header, `frameRateOf` a frame rate from presentation times, and `recordFactsOf(codec, record)` a picture's facts from an `avcC` or `hvcC`, `isInterlacedRecord` whether one is interlaced and `recordVpsOf` an `hvcC`'s VPS. `PCR_HZ` and `PCR_WRAP` are the PCR's clock and wrap. No dependencies and no Node globals, so it runs in browsers too. Part of [beeframe](https://github.com/ahmedrowaihi/beeframe).

```sh
npm install beeframe
```

```ts
import { aligned, continuityOf, isMpegTs, pcrPidsOf, pidOf, readTables, restamp, tablesOf, TS_PACKET_BYTES } from "beeframe/ts"

declare const chunk: Uint8Array

const { packets, rest } = aligned(new Uint8Array(0), chunk) // whole packets, and the one still arriving
isMpegTs(packets)
pidOf(packets, TS_PACKET_BYTES) // the second packet's PID

const tables = tablesOf()
readTables(tables, packets) // tables.pmts, tables.programs, tables.services, tables.transportStreamId

const continuity = continuityOf()
restamp(continuity, packets, "keep") // counters run on from what was sent on each PID
continuity.offsets.clear() // a cut: the next packets run on from here
restamp(continuity, rest, { pcrs: pcrPidsOf(tables), marked: new Set() }) // and each program's first PCR marks a discontinuity
```
