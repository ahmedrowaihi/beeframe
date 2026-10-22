# beeframe/relay

An MPEG-TS transport relay, in the place of AWS Elemental MediaConnect's flows: one live input, read over SRT or RIST
through the [mediabunny fork](https://github.com/ahmedrowaihi/mediabunny) (`@mediabunny/server`: SRT, and
RIST simple and main profile in TypeScript over `node:dgram`) or over RTP with SMPTE 2022-1 FEC and SMPTE 2022-7 seamless protection,
sent byte for byte to several outputs. Every
PID passes untouched (SCTE-35, teletext, DVB subtitles, private streams) and nothing is remuxed. The inputs are in
order of preference, and the relay fails over between them.

```sh
npm install beeframe @mediabunny/server@npm:@ahmedrowaihi/mediabunny-server@<version>
```

```ts
import { NetworkSource, RistTarget, SrtTarget } from "@mediabunny/server"
import { noInputErrors, noInputPackets, RELAY_DEFAULTS, relayOf } from "beeframe/relay/Relay"

const stopping = new AbortController()

const relay = relayOf<RistTarget | SrtTarget>({
  ...RELAY_DEFAULTS,
  inputs: [
    { name: "primary", sourceOf: () => new NetworkSource("srt://0.0.0.0:9000?mode=listener", { readTimeout: 5 }) },
    { name: "backup", sourceOf: () => new NetworkSource("srt://0.0.0.0:9001?mode=listener", { readTimeout: 5 }) }
  ],
  outputs: [
    { name: "cdn", targetOf: () => new SrtTarget("srt://ingest.example:7000", { connectTimeout: 2, latencyMs: 120 }) },
    { name: "partner", targetOf: () => new RistTarget("rist://partner.example:8000", { profile: "main" }) }
  ],
  onInputError: noInputErrors,
  onInputStatus: (input, { bitsPerSecond, errors }) => console.log(input, bitsPerSecond, errors),
  onInputPackets: noInputPackets,
  onOutputError: (output, error) => console.error(output, error.message),
  signal: stopping.signal
})

setInterval(() => console.log(relay.onAir(), relay.targetOf("cdn")?.sentBytes), 10_000).unref()
process.once("SIGTERM", () => stopping.abort())
await relay.ended
```

Each callback is the host's to state: `noInputErrors`, `noInputStatus` and `noOutputErrors` are the ones that ignore what they are told.

## Failover

An input that delivers nothing for `lossSeconds` is lost: the relay reports `InputLost`, lets its source go and asks
`sourceOf` for another, and the next live input goes on air. The cut lands on a packet boundary at the new input's next
PAT, and the input on air until then carries on to it, so a planned return loses nothing. Across the cut every PID's
continuity counter runs on from the last one sent, and the first PCR on each of the new input's PCR PIDs, one a program of an MPTS, carries the
discontinuity_indicator for its new time base. An input preferred to the one on air returns once it has delivered for
`revertSeconds`. At start, only the primary may go on air until `lossSeconds` have passed.

MediaConnect names two failover modes. `FAILOVER` with a primary source returns to it as soon as it delivers again:
`revertSeconds: 0`. `FAILOVER` with no primary keeps whichever input is on air while it lasts: `revertSeconds:
Infinity`. `MERGE` is an RTP input with two paths, under Seamless protection below. MediaConnect switches after
500 ms without data, `lossSeconds: 0.5`; `RELAY_DEFAULTS` waits a second and ten seconds of the primary's return,
which rides out a flapping link.

An input must repeat its PAT and PMT, as every broadcast encoder does (about every 100 ms): the relay cuts only at a
PAT, and reads each program's PCR PID from its PMT.

## Outputs

Each output is its own: it opens at the next PAT, holds at most `backlogBytes` its target has not taken, and past that
fails with `OutputBehind`; when its target fails, it waits `reconnectSeconds` and asks `targetOf` for another. A slow
or dead output never holds up the input or the others. `outputLinksOf` is that link — backlog, reconnect, cancel, read through `entries`, `queue`, `afterQueued`, `admits` and `release` — and
`beeframe/encoder/Live`'s outputs are its too, with the same `OUTPUT_BACKLOG_BYTES`, `OUTPUT_RECONNECT_SECONDS`,
`OUTPUT_DRAIN_SECONDS` and `LOSS_SECONDS` `RELAY_DEFAULTS` spreads. Every loss, revert, status, reconnect and drain is timed by
the `clock` `RELAY_DEFAULTS` states as `MONOTONIC_CLOCK`, so a test moves it as `beeframe/gen`'s `testClock` does; `RTP_DEFAULTS`
and `RTP_TARGET_DEFAULTS` state the same for an RTP input's recovery window and an RTP output's timestamps. `SrtTarget` and `RistTarget` drop what their own queue cannot hold.
`targetOf(output)` is the target the output is connected to now, `undefined` while it reconnects, so a host reads the
counters of the target it made (`SrtTarget`'s `sentBytes`, `queuedBytes` and `droppedBytes`, `RistTarget`'s
`sentBytes`, `sentPackets`, `retransmittedPackets` and `droppedBytes`); they restart with each reconnect. Both ends of a RIST link
state the same `profile`: a main profile receiver delivers nothing until an RTCP report with SDES has named the flow, and nothing across a mismatch.

`@mediabunny/server`'s `SrtBondedTarget([url, url], { groupType })` sends one output down a bonded SRT group (libsrt's
socket groups, `broadcast` or `backup`), which survives a link lost outright; `linkStates` says what each link does. It
runs on the libsrt the package ships for each platform, built with bonding. Every link
addresses one `SrtBondedSource`, the group's listener (`groupconnect=1`), which a relay reads as any input; two
listeners would be two groups.

Aborting `signal` ends the relay: each output is closed, which sends what it holds; one that has not taken it within `drainSeconds` is reported as `OutputUndrained` and cancelled.

## Changing a running relay

`addInput` and `addOutput` add one while the relay runs, an input the least preferred and an output opening at the
next PAT; `removeInput` lets an input go, the next live one going on air if it was, and `removeOutput` closes an
output, drains it within `drainSeconds` and never reconnects it. Nothing else is interrupted: every other output's
bytes and counters run on. MediaConnect's `AddFlowOutputs`, `RemoveFlowOutput`, `AddFlowSources` and
`RemoveFlowSource`, as methods; an output to pause is removed and added again.

## RTMP and other containers

A relay carries MPEG-TS, and `Remux` puts other containers on either side of it, every frame copied and none decoded.
`remuxedSourceOf(source)` reads any live `Source` a mediabunny `Input` reads, the fork's `RtmpSource` for an RTMP
push, as the MPEG-TS an input takes, so an RTMP contribution fails over and fans out like any other. `RemuxedTarget`
is the other way: the TS an output writes copied into `format` and on to `target`, the fork's `RtmpTarget` with
fragmented MP4, so an RTMP destination is fed without a re-encode, every frame at its source time to the millisecond. It holds at most `bufferBytes` its far side has not
taken (`REMUX_BUFFER_BYTES`), so a stuck destination falls behind as `OutputBehind` like any other.

```ts
import { RtmpSource, RtmpTarget } from "@mediabunny/server"
import { Mp4OutputFormat } from "mediabunny"
import { REMUX_BUFFER_BYTES, RemuxedTarget, remuxedSourceOf } from "beeframe/relay/Remux"

const input = { name: "rtmp", sourceOf: () => remuxedSourceOf(new RtmpSource("rtmp://0.0.0.0:1935/live/key", { mode: "listener" })) }
const output = { name: "social", targetOf: () => new RemuxedTarget({ target: new RtmpTarget("rtmp://live.example/app/key"), format: new Mp4OutputFormat({ fastStart: "fragmented" }), bufferBytes: REMUX_BUFFER_BYTES }) }
```

## Smoothing and plain UDP

An input arrives in bursts, as its network delivered it, and the relay passes them on as they come. `PacedTarget` in
front of any target sends at the stream's own rate instead, read from its PCRs: MediaConnect's output smoothing, for
an IRD or a hardware receiver with a small buffer. Each packet is held up to `smoothingLatencyMs`
(`SMOOTHING_LATENCY_MS`), the packets between two PCRs spread evenly between them `datagramPackets` at a time, and a
PCR that jumps, as at a failover, starts a new time base. `targetOf` returns the `PacedTarget`; its `target` is the
one it paces, whose counters a host reads. `UdpTarget` sends plain UDP, seven TS packets to a datagram and no RTP
header, to the host's socket as `RtpTarget` does.

```ts
import { PACED_DEFAULTS, PacedTarget } from "beeframe/relay/Pace"
import { DATAGRAM_PACKETS } from "beeframe/relay/Rtp"
import { UdpTarget } from "beeframe/relay/UdpTarget"

declare const socket: WritableStream<Uint8Array>
const output = { name: "ird", targetOf: () => new PacedTarget({ ...PACED_DEFAULTS, target: new UdpTarget({ datagrams: socket, datagramPackets: DATAGRAM_PACKETS }) }) }
```

## RTP and FEC

`RtpSource`'s `rtpSourceOf` and `RtpTarget` carry MPEG-TS over RTP (RFC 3550, RFC 2250): `DATAGRAM_PACKETS` (seven) TS
packets to a datagram, payload type 33, sequence numbers and a 90 kHz timestamp. The UDP sockets are the host's, a
`ReadableStream` or `WritableStream` whose every chunk is one datagram, so the relay imports no socket; the source is a
`Source` and the target a `Target` like any other, and the relay itself does not change.

```ts
import { createSocket } from "node:dgram"
import { RTP_DEFAULTS, rtpSourceOf } from "beeframe/relay/RtpSource"
import { RTP_TARGET_DEFAULTS, RtpTarget } from "beeframe/relay/RtpTarget"

const udpIn = (port: number) => {
  const socket = createSocket("udp4")
  return new ReadableStream<Uint8Array>({
    start: (controller) => {
      socket.on("message", (datagram) => controller.enqueue(new Uint8Array(datagram)))
      return new Promise<void>((bound) => socket.bind(port, bound))
    },
    cancel: () => new Promise<void>((closed) => socket.close(closed))
  })
}
const udpOut = (host: string, port: number) => {
  const socket = createSocket("udp4")
  return new WritableStream<Uint8Array>({
    write: (datagram) => new Promise<void>((sent, failed) => socket.send(datagram, port, host, (error) => (error ? failed(error) : sent()))),
    close: () => new Promise<void>((closed) => socket.close(() => closed()))
  })
}

const input = { name: "rtp", sourceOf: () => rtpSourceOf({ ...RTP_DEFAULTS, paths: [{ media: udpIn(5000), fec: [udpIn(5002), udpIn(5004)] }] }) }
const output = {
  name: "partner",
  targetOf: () => new RtpTarget({ media: udpOut("partner.example", 6000), fec: { l: 10, d: 10, columns: udpOut("partner.example", 6002), rows: udpOut("partner.example", 6004) }, ...RTP_TARGET_DEFAULTS })
}
```

An output's FEC is an L x D matrix (L 1 to 20, D 4 to 20, L x D at most 100): a column FEC packet for each of its L
columns, by convention to the media port plus 2, and when `rows` is given a row FEC packet for each of its D rows, to the
port plus 4. Its counters are `sentDatagrams` and `fecDatagrams`. An input takes any FEC streams it is given, column and
row alike, and recovers a lost datagram when exactly one of those a FEC packet protects is missing, a row's recovery
letting a column's go on: column FEC alone recovers a burst of up to L, row FEC beside it two losses in one column. A
gap is waited on for `recoveryMs` after the first datagram beyond it, then skipped, so loss adds that latency and
nothing else does. FEC packets must arrive within it.

## Seamless protection

An RTP input with two `paths` is SMPTE 2022-7: two networks carrying the same RTP stream, its sequence numbers the
same on both, merged into one by sequence number. A datagram lost on one path is taken from the other, the first copy
of each is kept, and nothing is switched, so a loss on either path never reaches the outputs; FEC from either path
recovers what both lost. A merged input is one input to the relay, MediaConnect's `MERGE` failover mode; listing the
paths as separate inputs instead is its `FAILOVER` mode, the cut at a PAT described above. The host chooses per relay
by how it states its inputs, and may do both: a merged pair as the primary, another input as its backup. The input
ends once every path's media stream has ended.

## Encryption

RIST main profile's pre-shared key encryption is `@mediabunny/server`'s own: `RistSource` and `RistTarget` take `secret`
and `aesType` (128 or 256). MediaConnect's static-key and SPEKE encryption apply to Zixi and entitlements, neither of
which a relay here speaks. An SRT `streamid` is an option of FFmpeg's libsrt URL (`srt://host:9000?streamid=...`),
which `NetworkSource` and `SrtTarget` open as given.

SRT's AES encryption is the targets' and sources' own: `SrtTarget` and `NetworkSource` each take `passphrase` (10 to 79
characters) and `keyLength` (128, 192 or 256) as options, beside the URL rather than in it. Each link has its own
passphrase: the relay decrypts what it reads and each output encrypts what it sends. A sender with the wrong passphrase
is refused at the handshake and delivers nothing, and an encrypted caller is refused by a listener without one. No
message either throws carries the passphrase, so `onInputError` and `onOutputError` may be logged as they are; FFmpeg's
own `[srt]` line for a connection that fails, written to stderr by the native library, still names it.

```ts
import { NetworkSource } from "@mediabunny/server"

const input = { name: "primary", sourceOf: () => new NetworkSource("srt://0.0.0.0:9000?mode=listener", { passphrase: "a-long-secret", keyLength: 256 }) }
```

## Source monitoring

Every `statusSeconds`, and as an input's source ends or is lost, `onInputStatus` is called with the input's name, the
transport stream's bitrate over the period (`bitsPerSecond`, every packet counted) and the ETSI TR 101 290 first
priority errors it showed (`Tr101290`): `tsSyncLoss` (two consecutive corrupted sync bytes; sync is found again on five),
`syncByteError`, `patError` (no PAT for 0.5 s, a section on PID 0 of another table, or a scrambled PID 0),
`continuityCountError` (a counter out of order, or a packet repeated more than once), `pmtError` (a PMT the PAT lists
missing for 0.5 s, or scrambled) and `pidError` (a PID a PMT lists absent for `pidErrorSeconds`). Each period that
passes without a table counts once, so an input connected but silent shows a `patError` every 0.5 s. Every input is
monitored, on air or not, as MediaConnect monitors each source of a flow.

Beside them, in the same `errors`, the second priority errors: `transportError` (a packet that sets the
transport_error_indicator), `crcError` (a PAT, CAT, PMT, NIT, SDT, BAT, EIT or TOT section, reassembled across packets,
whose CRC-32 fails), `pcrRepetitionError` (two PCRs on a PID more than 40 ms apart) and `pcrDiscontinuityIndicatorError`
(a step outside 0 to 100 ms without the discontinuity_indicator), TR 101 290's PCR_error, `pcrAccuracyError` (a PCR more
than 500 ns from the one the two before it and the bytes between them imply; TR 101 290 performs it only on a
constant-rate stream, so a PCR PID whose rate changes by more than 0.1 % between two intervals is judged variable-rate
and its accuracy no longer counted), `ptsError` (an audio or video PID with no PTS for 0.7 s) and `catError` (a
scrambled packet before any CAT, or a section of another table on PID 1). PCR timing is read on the stream's own clock;
the PAT, PMT, PID and PTS periods on arrival.

`programs` is what the input carries, as its PMTs last stated it: each program's `programNumber`, `pmtPid`, `pcrPid`
and `streams`, each a `pid`, its `streamType` and its `codec` (`beeframe/ts`'s `codecOf`: `avc`, `hevc`, `aac`, `ac3`,
`eac3`, `opus`, `scte35`, `teletext`, `dvb-subtitles` and the rest, or `undefined` for one nothing names), read from the
tables alone, so no frame is decoded.

`transportStreamId` is the PAT's, and each program's `service` its SDT service_descriptor's `serviceName` and
`providerName` once an SDT has named it; each stream's `language` is its ISO 639 language descriptor's, or its
teletext or subtitling descriptor's first. Each AVC, HEVC, AAC, AC-3 and E-AC-3 stream's `facts` are read from its
own bytes as they pass, once a status period, nothing decoded (`beeframe/ts/Elementary`): a picture's `width`, `height`,
`frameRate` and `scan` from its SPS, the frame rate from its frames' times where the SPS states no fixed one; a sound's
`channels` and `sampleRate` from its ADTS or syncframe header. `undefined` until the bytes have stated them.

Black, frozen and silent detection needs the frames decoded, which a relay that never remuxes never does. It taps
instead: `onInputPackets` is called with every input's packets as they are read, on air or not, so a host feeds a
standby input to `beeframe/encoder/ContentQuality`'s `contentQualityOf` and knows it is black before a failover puts
it on air. The tap is called in line, so it hands the packets on and returns.

```ts
import { CONTENT_QUALITY_DEFAULTS, contentQualityOf } from "beeframe/encoder/ContentQuality"
import { ReadableStreamSource } from "mediabunny"

let tap: ReadableStreamDefaultController<Uint8Array> | undefined
const backup = new ReadableStream<Uint8Array>({ start: (controller) => void (tap = controller) })
const onInputPackets = (input: string, packets: Uint8Array) => (input === "backup" && (tap?.desiredSize ?? 0) > 0 ? tap?.enqueue(packets) : undefined)
void contentQualityOf({ ...CONTENT_QUALITY_DEFAULTS, source: new ReadableStreamSource(backup), onAlert: (alert) => console.log("backup", alert), signal: AbortSignal.timeout(3_600_000) })
```

`beeframe/encoder/Live`'s `blackSeconds` and `silenceSeconds` decode a live input to fail over on them.

MERGE of two SRT or two RIST links needs SRT connection bonding or RIST's multiple peers, which the fork's sources and
targets do not take: an SRT or RIST pair fails over at a PAT as two inputs.
