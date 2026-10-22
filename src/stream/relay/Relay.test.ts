import { createSocket } from "node:dgram"
import { setTimeout as sleep } from "node:timers/promises"
import { assert, describe, it } from "vitest"
import { NetworkSource, registerMediabunnyServer, RtmpSource, RtmpTarget, SrtBondedSource, SrtBondedTarget, SrtTarget } from "@mediabunny/server"
import { encodeCue, ticks } from "beeframe/scte35"
import { addScte35Section, ALL_FORMATS, AudioSample, AudioSampleSource, BufferSource, BufferTarget, Conversion, EncodedPacketSink, Input, type InputTrack, Mp4OutputFormat, MpegTsOutputFormat, Output, Quality, ReadableStreamSource, type Source, StreamTarget, TargetWriter, VideoSample, VideoSampleSource } from "mediabunny"
import { ran, settled, testClock, until as held } from "beeframe/gen/Testing"
import { InputLost, noInputErrors, noInputPackets, noInputStatus, noOutputErrors, OutputBehind, OutputUndrained, RELAY_DEFAULTS, relayOf, type RelayOutput } from "./Relay.ts"
import { PACED_DEFAULTS, PacedTarget } from "./Pace.ts"
import { UdpTarget } from "./UdpTarget.ts"
import { REMUX_BUFFER_BYTES, RemuxedTarget, remuxedSourceOf } from "./Remux.ts"
import { DATAGRAM_PACKETS } from "./Rtp.ts"
import { RTP_DEFAULTS, type RtpPath, rtpSourceOf } from "./RtpSource.ts"
import { RTP_TARGET_DEFAULTS, RtpTarget } from "./RtpTarget.ts"
import type { InputStatus } from "./Tr101290.ts"
import { ccOf, patAt, pcrOf, pcrPidsOf, pidOf, readTables, tablesOf, TS_PACKET_BYTES } from "beeframe/ts"
import { freeUdpPort } from "./fixtures/Ports.testing.ts"
import { type AddressInfo, createServer } from "node:net"

const freeTcpPort = async () => {
  const server = createServer()
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
  /** SAFETY: a TCP server listening on a host and port has an AddressInfo, never a pipe name or null. */
  const { port } = server.address() as AddressInfo
  await new Promise<void>((closed) => server.close(() => closed()))
  return port
}

const SCTE35_PID = 0x1f0
const FPS = 25
const SAMPLE_RATE = 48_000
/** SRT carries seven packets to a datagram, and an SRT target holds a shorter tail until more comes or it closes: a program is padded to whole datagrams, so every byte of it reaches the far end. */
const DATAGRAM = 7 * TS_PACKET_BYTES
/** `ts` padded with null packets to whole datagrams. */
const padded = (ts: Uint8Array) => {
  const packets = [ts]
  for (let count = ts.length / TS_PACKET_BYTES; count % (DATAGRAM / TS_PACKET_BYTES) !== 0; count++) packets.push(Uint8Array.from({ length: TS_PACKET_BYTES }, (_, at) => [0x47, 0x1f, 0xff, 0x10][at] ?? 0xff))
  return new Uint8Array(Buffer.concat(packets))
}

/** `seconds` of a 64x64 AVC picture that changes every frame and an AAC tone, muxed with a SCTE-35 PID that carries a cue every second, its PAT and PMT repeated as the fork's muxer does. */
const programOf = async (seconds: number) => {
  registerMediabunnyServer()
  const target = new BufferTarget()
  const output = new Output({ format: new MpegTsOutputFormat({ scte35Pid: SCTE35_PID }), target })
  const video = new VideoSampleSource({ codec: "avc", quality: new Quality({ bitrate: 300_000 }), keyFrameInterval: 1, hardwareAcceleration: "prefer-software" })
  const audio = new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 64_000 }) })
  output.addVideoTrack(video, { frameRate: FPS })
  output.addAudioTrack(audio)
  await output.start()
  const picture = new Uint8Array(64 * 64 * 3 / 2)
  for (let frame = 0; frame < seconds * FPS; frame++) {
    picture.fill(frame * 7 & 0xff)
    using sample = new VideoSample(picture, { format: "I420", codedWidth: 64, codedHeight: 64, timestamp: frame / FPS, duration: 1 / FPS })
    await video.add(sample)
    const tone = Float32Array.from({ length: SAMPLE_RATE / FPS }, (_, at) => 0.3 * Math.sin((2 * Math.PI * 440 * (frame * SAMPLE_RATE / FPS + at)) / SAMPLE_RATE))
    using sound = new AudioSample({ data: tone, format: "f32-planar", numberOfChannels: 1, sampleRate: SAMPLE_RATE, timestamp: frame / FPS })
    await audio.add(sound)
    if (frame % FPS === 12) addScte35Section(output, encodeCue({ command: "splice_insert", id: frame, out: true, pts: ticks(frame / FPS), duration: ticks(10) }))
  }
  await output.finalize()
  return { bytes: padded(new Uint8Array(target.buffer!)), seconds }
}

/** Every frame's type and time, video and audio, in decode order. */
const framesOf = async (source: Source) => {
  using input = new Input({ source, formats: ALL_FORMATS })
  const frames = async (track: InputTrack | null) => {
    const times: Array<{ readonly type: string; readonly timestamp: number }> = []
    if (track !== null) for await (const { timestamp, type } of new EncodedPacketSink(track).packets()) times.push({ type, timestamp })
    return times
  }
  const [video, audio] = await Promise.all([frames(await input.getPrimaryVideoTrack()), frames(await input.getPrimaryAudioTrack())])
  return { video, audio }
}

/** A relay binds its RTMP or UDP listener when it first asks for the input and states no event when it has: real sockets, so the time a loopback bind takes. */
const LISTENING_MS = 500

/** An RTMP link states no bytes sent: the time the last frames take through the loopback remux and RTMP link once the input has them all. */
const RTMP_FLUSH_MS = 2000

const until = async (holds: () => boolean, seconds: number) => assert.isTrue(await held(holds, { timeoutMs: seconds * 1000, everyMs: 20 }), `not within ${seconds} s`)

/** An SRT caller sending `program` to `port` at its own pace from `began`, connecting again whenever it fails (`refused` counts those), until `silence()` stops it writing or `close()` ends it. */
const senderOf = (port: number, { bytes, seconds }: { readonly bytes: Uint8Array; readonly seconds: number }, transtype: "file" | "live", began = performance.now(), passphrase?: string) => {
  let silent = false
  let closed = false
  let sent = 0
  let firstAt = 0
  let lastAt = 0
  let refused = 0
  const due = () => (performance.now() - began >= seconds * 1000 ? bytes.length : Math.floor((bytes.length * (performance.now() - began)) / (seconds * 1000) / DATAGRAM) * DATAGRAM)
  sent = due()
  const sending = (async () => {
    while (!closed) {
      const target = new SrtTarget(`srt://127.0.0.1:${port}?transtype=${transtype}`, passphrase === undefined ? { connectTimeout: 1, latencyMs: 120 } : { connectTimeout: 1, latencyMs: 120, passphrase, keyLength: 256 })
      const writer = new TargetWriter(target)
      const ended = await (async () => {
        for (;;) {
          if (closed) return true
          if (silent) {
            await sleep(20)
            continue
          }
          const upto = due()
          if (upto > sent) {
            writer.write(bytes.subarray(sent, upto))
            await writer.flush()
            sent = upto
            lastAt = performance.now()
            if (target.sentBytes > 0) firstAt ||= lastAt
          }
          await sleep(5)
        }
      })().catch(() => false)
      if (ended) {
        if (!silent) await writer.close().catch(() => undefined)
        return
      }
      refused++
      await sleep(100)
      sent = Math.max(sent, due())
    }
  })()
  return {
    sent: () => sent,
    firstAt: () => firstAt,
    lastAt: () => lastAt,
    refused: () => refused,
    silence: () => {
      silent = true
    },
    close: async () => {
      closed = true
      await sending
    }
  }
}

const encrypted = (passphrase: string | undefined) => (passphrase === undefined ? { readTimeout: 30 } : { readTimeout: 30, passphrase, keyLength: 256 as const })

/** An SRT listener on `port` keeping every byte it is handed, until `stop()`. */

const receiverOf = (port: number, transtype: "file" | "live", passphrase?: string) =>
  readerOf(new NetworkSource(`srt://127.0.0.1:${port}?mode=listener&transtype=${transtype}`, encrypted(passphrase)))

const readerOf = (source: Source) => {
  const ref = source.ref()
  const chunks: Array<Uint8Array> = []
  let received = 0
  const reading = (async () => {
    for (;;) {
      const bytes = await ref.source.readRange(received, received + TS_PACKET_BYTES)
      if (bytes === null) return
      chunks.push(bytes.slice())
      received += bytes.length
    }
  })().catch(() => undefined)
  return {
    received: () => received,
    bytes: () => Buffer.concat(chunks),
    stop: async () => {
      if (!ref.freed) ref.free()
      await reading
      return Buffer.concat(chunks)
    }
  }
}

const srtOutput = (name: string, port: number, transtype: "file" | "live", passphrase?: string): RelayOutput<SrtTarget> => ({
  name,
  targetOf: () => new SrtTarget(`srt://127.0.0.1:${port}?transtype=${transtype}`, passphrase === undefined ? { connectTimeout: 1, latencyMs: 120 } : { connectTimeout: 1, latencyMs: 120, passphrase, keyLength: 256 })
})
const srtInput = (name: string, port: number, transtype: "file" | "live", passphrase?: string) => ({
  name,
  sourceOf: () => new NetworkSource(`srt://127.0.0.1:${port}?mode=listener&transtype=${transtype}`, encrypted(passphrase))
})

/** A UDP socket on `port` as a stream of its datagrams, `keeps` deciding by their count which are let through, closed when the stream is cancelled. */
const udpIn = (port: number, keeps: (index: number) => boolean = () => true): ReadableStream<Uint8Array> => {
  const socket = createSocket("udp4")
  let index = 0
  return new ReadableStream({
    start: (controller) => {
      socket.on("message", (datagram) => {
        if (keeps(index++)) controller.enqueue(new Uint8Array(datagram))
      })
      return new Promise<void>((bound) => socket.bind(port, "127.0.0.1", bound))
    },
    cancel: () => new Promise<void>((closed) => socket.close(closed))
  })
}

/** Each chunk sent as one datagram to every port in `ports`, `keeps` deciding by port and count which are sent. */
const udpOut = (ports: ReadonlyArray<number>, keeps: (port: number, index: number) => boolean = () => true): WritableStream<Uint8Array> => {
  const socket = createSocket("udp4")
  let index = 0
  return new WritableStream({
    write: async (datagram) => {
      const at = index++
      await Promise.all(ports.filter((port) => keeps(port, at)).map((port) => new Promise<void>((sent, failed) => socket.send(datagram, port, "127.0.0.1", (error) => (error ? failed(error) : sent())))))
    },
    close: () => new Promise<void>((closed) => socket.close(() => closed()))
  })
}

/** An RTP sender of `program` over `seconds`, pacing whole datagrams. */
const rtpSend = async (target: RtpTarget, { bytes, seconds }: { readonly bytes: Uint8Array; readonly seconds: number }) => {
  const writer = new TargetWriter(target)
  const datagram = DATAGRAM_PACKETS * TS_PACKET_BYTES
  const began = performance.now()
  for (let sent = 0; sent < bytes.length;) {
    const upto = Math.min(bytes.length, Math.ceil((bytes.length * Math.min(1, (performance.now() - began) / (seconds * 1000))) / datagram) * datagram)
    if (upto > sent) {
      writer.write(bytes.subarray(sent, upto))
      await writer.flush()
      sent = upto
    }
    await sleep(2)
  }
  await writer.close()
}

/** Every byte a `Source` delivers until `stop()`. */
const drained = (source: ReturnType<typeof rtpSourceOf>) => {
  const ref = source.ref()
  const chunks: Array<Uint8Array> = []
  let received = 0
  const reading = (async () => {
    for (;;) {
      const bytes = await ref.source.readRange(received, received + TS_PACKET_BYTES)
      if (bytes === null) return
      chunks.push(bytes.slice())
      received += bytes.length
    }
  })().catch(() => undefined)
  return {
    received: () => received,
    stop: async () => {
      if (!ref.freed) ref.free()
      await reading
      return Buffer.concat(chunks)
    }
  }
}

const packetsOf = (bytes: Uint8Array) => Array.from({ length: bytes.length / TS_PACKET_BYTES }, (_, index) => index * TS_PACKET_BYTES)
const pidsOf = (bytes: Uint8Array) => [...new Set(packetsOf(bytes).map((at) => pidOf(bytes, at)))].sort((a, b) => a - b)
const markedOf = (bytes: Uint8Array) => packetsOf(bytes).filter((at) => (bytes[at + 3]! & 0x20) !== 0 && bytes[at + 4]! > 0 && (bytes[at + 5]! & 0x80) !== 0)

/** Where each PID's counter fails to run on by one, or to repeat on a packet with no payload. */
const jumpsOf = (bytes: Uint8Array) => {
  const last = new Map<number, number>()
  const jumps: Array<string> = []
  for (const at of packetsOf(bytes)) {
    const pid = pidOf(bytes, at)
    if (pid === 0x1fff) continue
    const cc = ccOf(bytes, at)
    const before = last.get(pid)
    const payload = (bytes[at + 3]! & 0x10) !== 0
    if (before !== undefined && cc !== ((before + Number(payload)) & 0xf)) jumps.push(`PID ${pid} at ${at}: ${before} -> ${cc}`)
    last.set(pid, cc)
  }
  return jumps
}

const pcrPidOf = (ts: Uint8Array) => {
  const tables = tablesOf()
  readTables(tables, ts.subarray(0, 2 * TS_PACKET_BYTES))
  return [...pcrPidsOf(tables)][0]
}

const contains = (whole: Uint8Array, part: Uint8Array) => Buffer.from(whole).indexOf(Buffer.from(part)) >= 0

describe("relayOf", { timeout: 60_000 }, () => {
  it("sends the bytes it reads to every output untouched, every PID kept, SCTE-35 among them", async () => {
    const program = await programOf(4)
    const [input, output] = [await freeUdpPort(), await freeUdpPort()]
    const receiver = receiverOf(output, "file")
    const stopping = new AbortController()
    const errors: Array<string> = []
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      inputs: [srtInput("primary", input, "file")],
      outputs: [srtOutput("out", output, "file")],
      onInputError: (name, error) => void errors.push(`${name}: ${error.message}`),
      onInputStatus: noInputStatus,
      onInputPackets: noInputPackets,
      onOutputError: (name, error) => void errors.push(`${name}: ${error.message}`),
      signal: stopping.signal
    })
    const sender = senderOf(input, { bytes: program.bytes, seconds: 1 }, "file")
    await until(() => receiver.received() === program.bytes.length, 30)
    const counters = relay.targetOf("out")
    stopping.abort()
    await relay.ended
    await sender.close()
    const received = await receiver.stop()
    assert.deepStrictEqual(errors, [])
    assert.strictEqual(patAt(program.bytes), 0, "the program opens on its PAT")
    assert.include(pidsOf(program.bytes), SCTE35_PID)
    assert.isAtLeast(packetsOf(program.bytes).filter((at) => pidOf(program.bytes, at) === SCTE35_PID).length, 3)
    assert.isTrue(Buffer.from(received).equals(Buffer.from(program.bytes)), "byte for byte")
    assert.isAtLeast(counters!.sentBytes, program.bytes.length)
    assert.strictEqual(counters!.droppedBytes, 0)
  })

  it("reconnects an output whose receiver was killed while another output's bytes run on unbroken", async () => {
    const program = await programOf(10)
    const [input, killedPort, steadyPort] = [await freeUdpPort(), await freeUdpPort(), await freeUdpPort()]
    const killed = receiverOf(killedPort, "file")
    const steady = receiverOf(steadyPort, "file")
    const stopping = new AbortController()
    const outputErrors: Array<string> = []
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      reconnectSeconds: 0.5,
      inputs: [srtInput("primary", input, "file")],
      outputs: [srtOutput("killed", killedPort, "file"), srtOutput("steady", steadyPort, "file")],
      onInputError: noInputErrors,
      onInputStatus: noInputStatus,
      onInputPackets: noInputPackets,
      onOutputError: (name, error) => void outputErrors.push(`${name}: ${error.message}`),
      signal: stopping.signal
    })
    const sender = senderOf(input, program, "file")
    await until(() => killed.received() > 50_000, 10)
    await killed.stop()
    await until(() => outputErrors.length > 0, 20)
    const again = receiverOf(killedPort, "file")
    await until(() => again.received() > 50_000, 20)
    await until(() => steady.received() === program.bytes.length, 30)
    stopping.abort()
    await relay.ended
    await sender.close()
    const [after, unbroken] = await Promise.all([again.stop(), steady.stop()])
    assert.isTrue(outputErrors.every((error) => error.startsWith("killed: ")), outputErrors.join("\n"))
    assert.isTrue(Buffer.from(unbroken).equals(Buffer.from(program.bytes)), "the steady output carried every byte")
    assert.strictEqual(patAt(after), 0, "the reconnected output opens on a PAT")
    assert.isTrue(contains(program.bytes, after), "with the program's own bytes from there on")
    assert.isAbove(after.length, 50_000)
  })

  it("sends over a bonded SRT group of two links, every byte arriving once at the group's one listener", async () => {
    const program = await programOf(6)
    const [input, group] = [await freeUdpPort(), await freeUdpPort()]
    const listener = readerOf(new SrtBondedSource(`srt://127.0.0.1:${group}`))
    const stopping = new AbortController()
    const errors: Array<string> = []
    let target: SrtBondedTarget | undefined
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      inputs: [srtInput("primary", input, "live")],
      outputs: [{ name: "bonded", targetOf: () => (target = new SrtBondedTarget([`srt://127.0.0.1:${group}`, `srt://127.0.0.1:${group}`], { latencyMs: 120 })) }],
      onInputError: (name, error) => void errors.push(`${name}: ${error.message}`),
      onInputStatus: noInputStatus,
      onInputPackets: noInputPackets,
      onOutputError: (name, error) => void errors.push(`${name}: ${error.message}`),
      signal: stopping.signal
    })
    const sender = senderOf(input, program, "live")
    await until(() => listener.received() === program.bytes.length || errors.length > 0, 30)
    const states = target?.linkStates.map(({ state }) => state)
    stopping.abort()
    await relay.ended
    await sender.close()
    const received = await listener.stop()
    assert.deepStrictEqual(errors, [])
    assert.deepStrictEqual(states, ["running", "running"], "both members joined the group")
    assert.isTrue(Buffer.from(received).equals(Buffer.from(program.bytes)), "every byte, once, in order")
  })

  it("relays an RTMP push to an RTMP destination, every frame copied and none re-encoded", async () => {
    const program = await programOf(4)
    const [inPort, outPort] = [await freeTcpPort(), await freeTcpPort()]
    const received = framesOf(new RtmpSource(`rtmp://127.0.0.1:${outPort}/live/out`, { mode: "listener" }))
    const stopping = new AbortController()
    const errors: Array<string> = []
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      inputs: [{ name: "rtmp", sourceOf: () => remuxedSourceOf(new RtmpSource(`rtmp://127.0.0.1:${inPort}/live/in`, { mode: "listener" })) }],
      outputs: [{ name: "rtmp", targetOf: () => new RemuxedTarget({ target: new RtmpTarget(`rtmp://127.0.0.1:${outPort}/live/out`), format: new Mp4OutputFormat({ fastStart: "fragmented" }), bufferBytes: REMUX_BUFFER_BYTES }) }],
      onInputError: (name, error) => void errors.push(`${name}: ${error.message}`),
      onInputStatus: noInputStatus,
      onInputPackets: noInputPackets,
      onOutputError: (name, error) => void errors.push(`${name}: ${error.message}`),
      signal: stopping.signal
    })
    await sleep(LISTENING_MS)
    using published = new Input({ source: new BufferSource(program.bytes), formats: ALL_FORMATS })
    await (await Conversion.init({ input: published, output: new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target: new RtmpTarget(`rtmp://127.0.0.1:${inPort}/live/in`) }) })).execute()
    await until(() => relay.onAir() === "rtmp", 10)
    await sleep(RTMP_FLUSH_MS)
    stopping.abort()
    await relay.ended
    const sent = await framesOf(new BufferSource(program.bytes))
    const { audio, video } = await received
    assert.deepStrictEqual(errors, [])
    assert.deepStrictEqual(video.map(({ type }) => type), sent.video.map(({ type }) => type), "every video frame, in order, opening on a key frame")
    assert.strictEqual(audio.length, sent.audio.length, "every audio frame")
    for (const [track, theirs, ours] of [["video", video, sent.video], ["audio", audio, sent.audio]] as const) {
      for (const [at, frame] of theirs.entries()) {
        assert.closeTo(frame.timestamp - theirs[0]!.timestamp, ours[at]!.timestamp - ours[0]!.timestamp, 0.001, `${track} frame ${at} at the source's time`)
      }
    }
  })

  it("merges an RTP input's two lossy paths (SMPTE 2022-7) and sends RTP whose FEC recovers a lossy link (SMPTE 2022-1), byte for byte", async () => {
    const program = await programOf(4)
    const [pathA, pathB, media, columns, rows] = await Promise.all([freeUdpPort(), freeUdpPort(), freeUdpPort(), freeUdpPort(), freeUdpPort()])
    const pathOf = (port: number): RtpPath => ({ media: udpIn(port), fec: [] })
    let linkLost = 0
    const receiver = drained(rtpSourceOf({
      ...RTP_DEFAULTS,
      paths: [{ media: udpIn(media, (index) => index % 13 !== 6 || (linkLost++, false)), fec: [udpIn(columns), udpIn(rows)] }]
    }))
    const stopping = new AbortController()
    const errors: Array<string> = []
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      inputs: [{ name: "merged", sourceOf: () => rtpSourceOf({ ...RTP_DEFAULTS, paths: [pathOf(pathA), pathOf(pathB)] }) }],
      outputs: [{ name: "out", targetOf: () => new RtpTarget({ media: udpOut([media]), fec: { l: 5, d: 5, columns: udpOut([columns]), rows: udpOut([rows]) }, ...RTP_TARGET_DEFAULTS }) }],
      onInputError: (name, error) => void errors.push(`${name}: ${error.message}`),
      onInputStatus: noInputStatus,
      onInputPackets: noInputPackets,
      onOutputError: (name, error) => void errors.push(`${name}: ${error.message}`),
      signal: stopping.signal
    })
    await sleep(LISTENING_MS)
    const sender = new RtpTarget({ media: udpOut([pathA, pathB], (port, index) => (port === pathA ? index % 10 !== 0 : index % 10 !== 5)), fec: null, ...RTP_TARGET_DEFAULTS })
    await rtpSend(sender, { bytes: program.bytes, seconds: 1 })
    await until(() => receiver.received() >= program.bytes.length, 10)
    const out = relay.targetOf("out")!
    stopping.abort()
    await relay.ended
    const received = await receiver.stop()
    assert.deepStrictEqual(errors, [])
    assert.isAtLeast(sender.sentDatagrams, 50)
    assert.isAtLeast(linkLost, 5, "the output link lost datagrams")
    assert.strictEqual(out.fecDatagrams, Math.floor(out.sentDatagrams / 25) * 5 + Math.floor(out.sentDatagrams / 5), "a column FEC packet per column and a row FEC packet per row")
    assert.isTrue(Buffer.from(received.subarray(0, program.bytes.length)).equals(Buffer.from(program.bytes)), "byte for byte, with each path's losses taken from the other and the link's recovered")
  })

  it("relays SRT encrypted with a passphrase end to end, and carries nothing from a sender with the wrong one", async () => {
    const program = await programOf(3)
    const passphrase = "relay-input-secret"
    const [input, output] = [await freeUdpPort(), await freeUdpPort()]
    const receiver = receiverOf(output, "file", "relay-output-secret")
    const stopping = new AbortController()
    const inputErrors: Array<string> = []
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      inputs: [srtInput("primary", input, "file", passphrase)],
      outputs: [srtOutput("out", output, "file", "relay-output-secret")],
      onInputError: (name, error) => void inputErrors.push(`${name}: ${error.message}`),
      onInputStatus: noInputStatus,
      onInputPackets: noInputPackets,
      onOutputError: (name, error) => assert.fail(`${name}: ${error.message}`),
      signal: stopping.signal
    })
    try {
      const intruder = senderOf(input, program, "file", performance.now(), "not-the-passphrase")
      await until(() => intruder.refused() >= 3, 10)
      const intruded = receiver.received()
      await intruder.close()
      const sender = senderOf(input, { bytes: program.bytes, seconds: 1 }, "file", performance.now(), passphrase)
      await until(() => receiver.received() === program.bytes.length, 30)
      await sender.close()
      assert.strictEqual(intruded, 0, "a wrong passphrase delivers nothing")
      assert.isTrue(inputErrors.every((error) => !error.includes(passphrase)), inputErrors.join("; "))
      assert.isTrue(Buffer.from(receiver.bytes()).equals(Buffer.from(program.bytes)), "byte for byte through both encrypted links")
    } finally {
      stopping.abort()
      await relay.ended
      await receiver.stop()
    }
  })

  it("keeps the passphrase out of the message an encrypted SRT source fails with, stated as an option or in its URL", async () => {
    const passphrase = "never-in-a-message"
    const port = await freeUdpPort()
    const failed = async (source: NetworkSource) => {
      const ref = source.ref()
      try {
        return await ref.source.readRange(0, TS_PACKET_BYTES).then(() => "read", String)
      } finally {
        ref.free()
      }
    }
    const messages = [
      await failed(new NetworkSource(`srt://127.0.0.1:${port}`, { connectTimeout: 1, readTimeout: 1, passphrase, keyLength: 256 })),
      await failed(new NetworkSource(`srt://127.0.0.1:${port}?passphrase=${passphrase}&pbkeylen=32`, { connectTimeout: 1, readTimeout: 1 }))
    ]
    assert.isTrue(messages.every((message) => message !== "read" && message.includes(`127.0.0.1:${port}`)), messages.join("; "))
    assert.isTrue(messages.every((message) => !message.includes(passphrase)), messages.join("; "))
  })
})

/** A live input in memory: each `sourceOf()` a fresh stream, as a reconnected listener is, fed by `push` while it is open. */
const memoryInput = (name: string) => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  let opened = 0
  return {
    input: {
      name,
      sourceOf: () => {
        opened++
        return new ReadableStreamSource(new ReadableStream<Uint8Array>({
          start: (each) => {
            controller = each
          },
          cancel: () => {
            controller = undefined
          }
        }))
      }
    },
    push: (bytes: Uint8Array) => controller?.enqueue(bytes.slice()),
    opened: () => opened
  }
}

/** An output in memory keeping every byte it is handed. */
const memoryOutput = (name: string) => {
  const chunks: Array<Uint8Array> = []
  return {
    output: { name, targetOf: () => new StreamTarget(new WritableStream({ write: ({ data }) => void chunks.push(data.slice()) })) },
    bytes: () => new Uint8Array(Buffer.concat(chunks))
  }
}

/** `program` delivered at its own rate on `clock`: the bytes due by `ms` since `from`, in whole packets. */
const dueBy = ({ bytes, seconds }: { readonly bytes: Uint8Array; readonly seconds: number }, ms: number) =>
  Math.min(bytes.length, Math.floor((bytes.length * ms) / (seconds * 1000) / TS_PACKET_BYTES) * TS_PACKET_BYTES)

describe("relayOf on a test clock", { timeout: 60_000 }, () => {
  it("fails over from a silent primary within its loss bound, keeps every counter running on, and returns to it once it has held", async () => {
    const program = await programOf(8)
    const clock = testClock(0)
    const [primary, backup] = [memoryInput("primary"), memoryInput("backup")]
    const out = memoryOutput("out")
    const stopping = new AbortController()
    const inputErrors: Array<Error> = []
    const lossSeconds = 0.5
    const revertSeconds = 2
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      clock,
      lossSeconds,
      revertSeconds,
      inputs: [primary.input, backup.input],
      outputs: [out.output],
      onInputError: (_, error) => void inputErrors.push(error),
      onInputStatus: noInputStatus,
      onInputPackets: noInputPackets,
      onOutputError: (name, error) => assert.fail(`${name}: ${error.message}`),
      signal: stopping.signal
    })
    const onAir: Array<{ readonly at: number; readonly input: string | undefined }> = []
    const sent = { primary: 0, backup: 0 }
    const silent = { from: 2000, to: 3000 }
    for (let at = 0; at <= 7000; at += 100) {
      for (const [name, feed] of [["primary", primary], ["backup", backup]] as const) {
        const upto = dueBy(program, at)
        if (name === "primary" && at > silent.from && at <= silent.to) sent.primary = upto
        if (upto > sent[name]) feed.push(program.bytes.subarray(sent[name], upto))
        sent[name] = upto
      }
      await settled()
      if (onAir.at(-1)?.input !== relay.onAir()) onAir.push({ at, input: relay.onAir() })
      await ran(clock.adjust(100))
    }
    stopping.abort()
    await relay.ended
    const received = out.bytes()
    const [lost] = inputErrors
    assert.deepStrictEqual(onAir.map(({ input }) => input).filter((input) => input !== undefined), ["primary", "backup", "primary"])
    const [, failedOver, returned] = onAir.filter(({ input }) => input !== undefined)
    assert.isAtMost(failedOver!.at - silent.from, lossSeconds * 1000 + 400, "on air from the backup within the loss bound")
    assert.instanceOf(lost, InputLost)
    assert.lengthOf(inputErrors, 1, "the primary was lost once")
    assert.strictEqual(primary.opened(), 2, "and opened again")
    assert.isAtLeast(returned!.at - silent.to, revertSeconds * 1000, "the primary returned only once it had delivered for revertSeconds")
    const opening = markedOf(program.bytes)
    assert.isTrue(opening.every((at) => at < 16 * TS_PACKET_BYTES), "the program marks a discontinuity only as it opens")
    assert.deepStrictEqual(jumpsOf(received), [], "every counter runs on across both switches")
    const switches = markedOf(received).slice(opening.length)
    assert.deepStrictEqual(markedOf(received).slice(0, opening.length), opening, "the output opens with the program")
    assert.lengthOf(switches, 2, "a discontinuity at each switch")
    for (const at of switches) assert.isTrue(pidOf(received, at) === pcrPidOf(program.bytes) && (received[at + 5]! & 0x10) !== 0, "on the PCR PID, in a packet carrying a PCR")
  })

  it("adds and removes inputs and outputs while it runs, the rest untouched, and taps every input's bytes, on air or not", async () => {
    const program = await programOf(5)
    const clock = testClock(0)
    const [primary, backup, late] = [memoryInput("primary"), memoryInput("backup"), memoryInput("late")]
    const [first, second] = [memoryOutput("first"), memoryOutput("second")]
    let firstTargets = 0
    const stopping = new AbortController()
    const tapped = new Map<string, Array<Uint8Array>>()
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      clock,
      inputs: [primary.input, backup.input],
      outputs: [{ name: "first", targetOf: () => (firstTargets++, first.output.targetOf()) }],
      onInputError: noInputErrors,
      onInputStatus: noInputStatus,
      onInputPackets: (input, packets) => void tapped.set(input, [...tapped.get(input) ?? [], packets]),
      onOutputError: (name, error) => assert.fail(`${name}: ${error.message}`),
      signal: stopping.signal
    })
    const feeds = new Map([["primary", primary], ["backup", backup]])
    const sent = new Map<string, number>()
    const onAir: Array<string | undefined> = []
    let firstLength = 0
    for (let at = 0; at <= 5000; at += 100) {
      for (const [name, feed] of feeds) {
        const upto = dueBy(program, at)
        if (upto > (sent.get(name) ?? 0)) feed.push(program.bytes.subarray(sent.get(name) ?? 0, upto))
        sent.set(name, upto)
      }
      await settled()
      if (at === 1000) relay.addOutput(second.output)
      if (at === 2000) {
        await relay.removeOutput("first")
        firstLength = first.bytes().length
      }
      if (at === 2500) relay.removeInput("primary")
      if (at === 3000) {
        relay.addInput(late.input)
        feeds.set("late", late)
        sent.set("late", dueBy(program, at))
      }
      if (onAir.at(-1) !== relay.onAir()) onAir.push(relay.onAir())
      await ran(clock.adjust(100))
    }
    stopping.abort()
    await relay.ended
    assert.deepStrictEqual(onAir.filter((input) => input !== undefined), ["primary", "backup"], "the backup on air once the primary was removed, the late input least preferred")
    assert.isTrue(Buffer.from(first.bytes()).equals(Buffer.from(program.bytes.subarray(0, firstLength))), "the first output carried the program unbroken until it was removed")
    assert.isAbove(firstLength, 0)
    assert.strictEqual(first.bytes().length, firstLength, "and nothing after")
    assert.strictEqual(firstTargets, 1, "and was never reconnected")
    const added = second.bytes()
    assert.strictEqual(pidOf(added, 0), 0, "the added output opens at a PAT")
    assert.deepStrictEqual(jumpsOf(added), [], "its counters run on across the removal of the input on air")
    assert.isTrue(contains(program.bytes, added.subarray(0, 100 * TS_PACKET_BYTES)), "carrying the program")
    assert.isTrue(Buffer.from(Buffer.concat(tapped.get("backup")!)).equals(Buffer.from(program.bytes)), "the standby input tapped byte for byte while off air")
    assert.isTrue(Buffer.from(Buffer.concat(tapped.get("late")!)).equals(Buffer.from(program.bytes.subarray(dueBy(program, 3000)))), "an added input tapped from when it was added")
    assert.isAbove(Buffer.concat(tapped.get("primary")!).length, 0)
  })

  it("fails an output whose target stops taking bytes once it holds its backlog, the other output unaffected, and cancels it undrained at the stop", async () => {
    const program = await programOf(4)
    const clock = testClock(0)
    const feed = memoryInput("primary")
    const out = memoryOutput("out")
    const stopping = new AbortController()
    const errors: Array<{ readonly name: string; readonly error: Error }> = []
    const stuck: Array<StreamTarget> = []
    const backlogBytes = 64 * 1024
    const drainSeconds = 1
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      clock,
      backlogBytes,
      reconnectSeconds: 0.5,
      drainSeconds,
      inputs: [feed.input],
      outputs: [
        { name: "stuck", targetOf: () => {
          const target = new StreamTarget(new WritableStream({ write: () => new Promise<void>(() => undefined) }))
          stuck.push(target)
          return target
        } },
        out.output
      ],
      onInputError: noInputErrors,
      onInputStatus: noInputStatus,
      onInputPackets: noInputPackets,
      onOutputError: (name, error) => void errors.push({ name, error }),
      signal: stopping.signal
    })
    let sent = 0
    for (let at = 0; at <= 4000; at += 100) {
      const upto = dueBy(program, at)
      if (upto > sent) feed.push(program.bytes.subarray(sent, upto))
      sent = upto
      await settled()
      await ran(clock.adjust(100))
    }
    assert.include([undefined, stuck.at(-1)], relay.targetOf("stuck"), "the target it last asked for, or none while it reconnects")
    let ended = false
    void relay.ended.then(() => {
      ended = true
    })
    stopping.abort()
    await settled()
    await ran(clock.adjust(drainSeconds * 1000 - 1))
    await settled()
    assert.isFalse(ended, "the stop waits on the reconnected target, which holds bytes it never takes")
    await ran(clock.adjust(1))
    await relay.ended
    const [behind] = errors
    assert.strictEqual(behind?.name, "stuck")
    assert.instanceOf(behind?.error, OutputBehind)
    assert.deepStrictEqual(behind?.error instanceof OutputBehind ? [behind.error.output, behind.error.backlogBytes] : [], ["stuck", backlogBytes])
    assert.isTrue(errors.every(({ name }) => name === "stuck"))
    const undrained = errors.at(-1)?.error
    assert.instanceOf(undrained, OutputUndrained, errors.map(({ error }) => error.message).join("\n"))
    assert.deepStrictEqual([undrained.output, undrained.drainSeconds], ["stuck", drainSeconds])
    assert.isAtLeast(stuck.length, 2, "asked for a target again")
    assert.isTrue(Buffer.from(out.bytes()).equals(Buffer.from(program.bytes)), "the other output carried every byte")
  })

  it("reports each input's TR 101 290 errors, bitrate and programs: none from a clean variable-rate program, a continuity error for each packet a damaged one lost", async () => {
    const none = {
      tsSyncLoss: 0, syncByteError: 0, patError: 0, continuityCountError: 0, pmtError: 0, pidError: 0,
      transportError: 0, crcError: 0, pcrRepetitionError: 0, pcrDiscontinuityIndicatorError: 0, pcrAccuracyError: 0, ptsError: 0, catError: 0
    }
    const FIRST_PRIORITY = ["tsSyncLoss", "syncByteError", "patError", "continuityCountError", "pmtError", "pidError"]
    const program = await programOf(2)
    const dropped = packetsOf(program.bytes).filter((at, index) => index % 40 === 39 && pidOf(program.bytes, at) !== 0x1fff && (program.bytes[at + 3]! & 0x10) !== 0)
    const damaged = new Uint8Array(Buffer.concat(packetsOf(program.bytes).filter((at) => !dropped.includes(at)).map((at) => program.bytes.subarray(at, at + TS_PACKET_BYTES))))
    const clock = testClock(0)
    const [clean, broken] = [memoryInput("clean"), memoryInput("broken")]
    const statuses: Array<{ readonly input: string; readonly status: InputStatus }> = []
    const stopping = new AbortController()
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      clock,
      statusSeconds: 0.25,
      inputs: [clean.input, broken.input],
      outputs: [],
      onInputError: noInputErrors,
      onInputStatus: (input, status) => void statuses.push({ input, status }),
      onInputPackets: noInputPackets,
      onOutputError: noOutputErrors,
      signal: stopping.signal
    })
    const sent = { clean: 0, broken: 0 }
    for (let at = 0; at <= 2000; at += 100) {
      for (const [name, feed, bytes] of [["clean", clean, program.bytes], ["broken", broken, damaged]] as const) {
        const upto = dueBy({ bytes, seconds: program.seconds }, at)
        if (upto > sent[name]) feed.push(bytes.subarray(sent[name], upto))
        sent[name] = upto
      }
      await settled()
      await ran(clock.adjust(100))
    }
    stopping.abort()
    await relay.ended
    const total = (input: string) => {
      const of = statuses.filter((each) => each.input === input && each.status.bitsPerSecond > 0).map(({ status }) => status)
      return {
        bytes: of.reduce((sum, { bitsPerSecond, seconds }) => sum + (bitsPerSecond * seconds) / 8, 0),
        errors: Object.fromEntries(Object.keys(none).map((name, at) => [name, of.reduce((sum, { errors }) => sum + Object.values(errors)[at]!, 0)]))
      }
    }
    const followed = dropped.filter((at) => packetsOf(program.bytes).some((later) => later > at && !dropped.includes(later) && pidOf(program.bytes, later) === pidOf(program.bytes, at)))
    assert.isAtLeast(statuses.filter((each) => each.input === "clean").length, 8, "a status every statusSeconds")
    assert.closeTo(total("clean").bytes, program.bytes.length, 1)
    const cleanErrors = total("clean").errors
    assert.deepStrictEqual({ ...none, ...cleanErrors }, none, "the fork's muxer writes a variable rate, whose PCR accuracy TR 101 290 does not judge")
    const [stated] = statuses.findLast((each) => each.input === "clean")!.status.programs
    assert.deepStrictEqual(stated?.streams.map(({ codec }) => codec).sort(), ["aac", "avc", "scte35"])
    assert.deepStrictEqual(Object.fromEntries(stated!.streams.map(({ codec, facts }) => [codec, facts])), {
      avc: { kind: "video", width: 64, height: 64, frameRate: FPS, scan: "progressive" },
      aac: { kind: "audio", channels: 1, sampleRate: SAMPLE_RATE },
      scte35: undefined
    }, "each stream's picture and sound as its own bytes state them")
    assert.strictEqual(stated?.pcrPid, stated?.streams.find(({ codec }) => codec === "avc")?.pid)
    assert.isAtLeast(followed.length, 5)
    const brokenErrors = total("broken").errors
    assert.deepStrictEqual(Object.fromEntries(FIRST_PRIORITY.map((name) => [name, brokenErrors[name]])), { ...Object.fromEntries(FIRST_PRIORITY.map((name) => [name, 0])), continuityCountError: followed.length }, "a lost PCR packet may also be a PCR error")
  })
})

describe("PacedTarget", { timeout: 60_000 }, () => {
  it("sends a burst at the rate its PCRs state, its smoothing latency behind, byte for byte", async () => {
    const program = await programOf(4)
    const clock = testClock(0)
    const arrivals: Array<{ readonly at: number; readonly bytes: Uint8Array }> = []
    const paced = new PacedTarget({ ...PACED_DEFAULTS, clock, target: new StreamTarget(new WritableStream({ write: ({ data }) => void arrivals.push({ at: clock.now(), bytes: data.slice() }) })) })
    const writer = new TargetWriter(paced)
    writer.write(program.bytes)
    const flushed = writer.flush()
    for (let at = 0; at <= 6000; at += 10) {
      await settled()
      await ran(clock.adjust(10))
    }
    await flushed
    await writer.close()
    const sent = new Uint8Array(Buffer.concat(arrivals.map(({ bytes }) => bytes)))
    assert.isTrue(Buffer.from(sent).equals(Buffer.from(program.bytes)), "every byte, in order")
    const pcrs = packetsOf(program.bytes).filter((at) => pidOf(program.bytes, at) === pcrPidOf(program.bytes) && pcrOf(program.bytes, at) !== undefined)
    const first = pcrOf(program.bytes, pcrs[0]!)!
    const arrivalOf = (offset: number) => {
      let total = 0
      return arrivals.find(({ bytes }) => (total += bytes.length) > offset)!.at
    }
    assert.isAtLeast(arrivals[0]!.at, PACED_DEFAULTS.smoothingLatencyMs, "nothing before the latency")
    for (const at of pcrs) {
      const due = PACED_DEFAULTS.smoothingLatencyMs + ((pcrOf(program.bytes, at)! - first) / 27_000)
      assert.closeTo(arrivalOf(at), due, 20, `the packet carrying a PCR sent at its time`)
    }
    assert.isAbove(arrivals.at(-1)!.at - arrivals[0]!.at, 3000, "spread over the program's own seconds, not one burst")
  })
})

describe("UdpTarget", () => {
  it("sends whole datagrams of seven packets and no RTP header, the tail shorter at the close", async () => {
    const program = await programOf(1)
    const datagrams: Array<Uint8Array> = []
    const target = new UdpTarget({ datagrams: new WritableStream({ write: (datagram) => void datagrams.push(datagram) }), datagramPackets: DATAGRAM_PACKETS })
    const writer = new TargetWriter(target)
    const step = 5 * TS_PACKET_BYTES + 17
    for (let at = 0; at < program.bytes.length; at += step) writer.write(program.bytes.subarray(at, at + step))
    await writer.close()
    assert.isTrue(datagrams.slice(0, -1).every(({ length }) => length === DATAGRAM_PACKETS * TS_PACKET_BYTES))
    assert.isTrue(datagrams.every((datagram) => datagram[0] === 0x47), "each datagram opens on a sync byte, not an RTP header")
    assert.strictEqual(target.sentDatagrams, datagrams.length)
    assert.isTrue(Buffer.concat(datagrams).equals(Buffer.from(program.bytes)))
  })
})

describe("rtpSourceOf on a test clock", () => {
  it("skips a gap once recoveryMs have passed though nothing arrives after it", async () => {
    const clock = testClock(0)
    const payloads = Array.from({ length: 10 }, (_, index) => Uint8Array.from({ length: DATAGRAM_PACKETS * TS_PACKET_BYTES }, (_, at) => (at % TS_PACKET_BYTES === 0 ? 0x47 : index)))
    const datagrams: Array<Uint8Array> = []
    const writer = new TargetWriter(new RtpTarget({ ...RTP_TARGET_DEFAULTS, clock, media: new WritableStream({ write: (datagram) => void datagrams.push(datagram) }), fec: null }))
    writer.write(new Uint8Array(Buffer.concat(payloads)))
    await writer.close()
    let feed!: ReadableStreamDefaultController<Uint8Array>
    const source = rtpSourceOf({ ...RTP_DEFAULTS, clock, paths: [{ media: new ReadableStream({ start: (controller) => void (feed = controller) }), fec: [] }] })
    const ref = source.ref()
    const read: Array<number> = []
    const reading = (async () => {
      for (let at = 0; ;) {
        const bytes = await ref.source.readRange(at, at + TS_PACKET_BYTES)
        if (bytes === null) return
        for (let packet = 0; packet < bytes.length; packet += TS_PACKET_BYTES) read.push(bytes[packet + 1]!)
        at += bytes.length
      }
    })().catch(() => undefined)
    datagrams.forEach((datagram, index) => (index === 5 ? undefined : feed.enqueue(datagram)))
    await held(() => read.length === 5 * DATAGRAM_PACKETS, { timeoutMs: 5000, everyMs: 5 })
    await settled()
    const before = new Set(read)
    await ran(clock.adjust(RTP_DEFAULTS.recoveryMs))
    await held(() => read.length === 9 * DATAGRAM_PACKETS, { timeoutMs: 5000, everyMs: 5 })
    ref.free()
    await reading
    assert.deepStrictEqual([...before], [0, 1, 2, 3, 4], "held behind the gap")
    assert.deepStrictEqual([...new Set(read)], [0, 1, 2, 3, 4, 6, 7, 8, 9], "released once recoveryMs passed with nothing after it")
  })
})
