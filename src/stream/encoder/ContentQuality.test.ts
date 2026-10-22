import { assert, describe, it } from "vitest"
import { ALL_FORMATS, AudioSample, AudioSampleSource, BufferSource, BufferTarget, Input, MpegTsOutputFormat, Output, Quality, ReadableStreamSource, VideoSample, VideoSampleSource } from "mediabunny"
import { type ContentAlert, CONTENT_QUALITY_DEFAULTS, contentQualityOf } from "./ContentQuality.ts"
import { REPRODUCIBLE } from "./Coding.ts"
import { NEVER } from "./Detect.ts"
import { noInputErrors, noInputStatus, noOutputErrors, RELAY_DEFAULTS, relayOf } from "beeframe/relay/Relay"
import { ran, settled, testClock } from "beeframe/gen/Testing"

const FPS = 25
const SAMPLE_RATE = 48_000
const [WIDTH, HEIGHT] = [64, 36]

const within = (spans: ReadonlyArray<readonly [number, number]>, seconds: number) => spans.some(([from, to]) => seconds >= from - 1e-9 && seconds < to - 1e-9)

/**
 * `seconds` of lossless MPEG-TS: a white bar crossing grey, held still through `frozen`, and black flickering between
 * two codes below the black level through `black`, so black is never frozen; a 1 kHz tone, silent through `silent`.
 * The muxer lifts the programme by the video's reorder delay, so no DTS is negative: what is painted at 0 presents later.
 */
const sourceOf = async (seconds: number, { black, frozen, silent }: Record<"black" | "frozen" | "silent", ReadonlyArray<readonly [number, number]>>) => {
  const target = new BufferTarget()
  const output = new Output({ format: new MpegTsOutputFormat(), target })
  const video = new VideoSampleSource({ codec: "avc", quality: new Quality({ quantizer: 0 }), keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE, encoderControls: { options: { "x264-params": "qp=0" } } })
  const audio = new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 64_000 }) })
  output.addVideoTrack(video, { frameRate: FPS })
  output.addAudioTrack(audio)
  await output.start()
  const perFrame = SAMPLE_RATE / FPS
  let bar = 0
  for (let frame = 0; frame < seconds * FPS; frame++) {
    const t = frame / FPS
    if (!within(frozen, t)) bar = (bar + 1) % WIDTH
    const planes = new Uint8Array((WIDTH * HEIGHT * 3) / 2).fill(128)
    if (within(black, t)) planes.fill(frame % 2 === 0 ? 16 : 20, 0, WIDTH * HEIGHT)
    else for (let y = 0; y < HEIGHT; y++) planes[y * WIDTH + bar] = 235
    using picture = new VideoSample(planes, { format: "I420", codedWidth: WIDTH, codedHeight: HEIGHT, timestamp: t, duration: 1 / FPS })
    await video.add(picture)
    const amplitude = within(silent, t) ? 0 : 0.5
    const tone = new Float32Array(perFrame).map((_, at) => amplitude * Math.sin((2 * Math.PI * 1000 * (frame * perFrame + at)) / SAMPLE_RATE))
    using sound = new AudioSample({ data: tone, format: "f32", numberOfChannels: 1, sampleRate: SAMPLE_RATE, timestamp: t })
    await audio.add(sound)
  }
  await output.finalize()
  return new Uint8Array(target.buffer!)
}

const streamOf = (bytes: Uint8Array, ends: boolean) => new ReadableStream<Uint8Array>({
  start: (controller) => {
    for (let at = 0; at < bytes.length; at += 188 * 64) controller.enqueue(bytes.slice(at, at + 188 * 64))
    if (ends) controller.close()
  }
})

describe("contentQualityOf", { timeout: 60_000 }, () => {
  it("raises black, frozen and silent once each lasts its seconds and clears each where it ends, and raises none for a shorter span, on a feed a relay host tees", async () => {
    const bytes = await sourceOf(15, { black: [[1, 2.5], [4, 4.5]], frozen: [[6, 8], [9, 9.8]], silent: [[11, 12.5], [13.5, 14]] })
    const [analysed, relayed] = streamOf(bytes, true).tee()
    const alerts: Array<ContentAlert> = []
    const [, received] = await Promise.all([
      contentQualityOf({ ...CONTENT_QUALITY_DEFAULTS, source: new ReadableStreamSource(analysed), blackSeconds: 1, frozenSeconds: 1.5, silenceSeconds: 1, onAlert: (alert) => void alerts.push(alert), signal: AbortSignal.timeout(50_000) }),
      new Response(relayed).arrayBuffer()
    ])
    assert.strictEqual(received.byteLength, bytes.length, "the relay's branch carries every byte")
    assert.deepStrictEqual(alerts.map(({ condition, raised }) => [condition, raised]), [["black", true], ["black", false], ["frozen", true], ["frozen", false], ["silent", true], ["silent", false]])
    using input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
    const opens = await (await input.getPrimaryVideoTrack())!.getFirstTimestamp()
    const expected = [2, 2.5, 7.5, 8, 12, 12.5].map((seconds) => seconds + opens)
    alerts.forEach(({ at }, n) => assert.closeTo(at, expected[n]!, 0.05, `${alerts[n]!.condition} ${alerts[n]!.raised ? "raised" : "cleared"}`))
  })

  it("analyses a relay's standby input through its tap, black there while the primary stays on air", async () => {
    const [lit, black] = await Promise.all([sourceOf(4, { black: [], frozen: [], silent: [] }), sourceOf(4, { black: [[0, 4]], frozen: [], silent: [] })])
    const clock = testClock(0)
    const stopping = new AbortController()
    const feeds = new Map<string, ReadableStreamDefaultController<Uint8Array>>()
    const inputOf = (name: string) => ({ name, sourceOf: () => new ReadableStreamSource(new ReadableStream<Uint8Array>({ start: (controller) => void feeds.set(name, controller) })) })
    let tap!: ReadableStreamDefaultController<Uint8Array>
    const tapped = new ReadableStream<Uint8Array>({ start: (controller) => void (tap = controller) })
    const relay = relayOf({
      ...RELAY_DEFAULTS,
      clock,
      inputs: [inputOf("primary"), inputOf("standby")],
      outputs: [],
      onInputError: noInputErrors,
      onInputStatus: noInputStatus,
      onInputPackets: (input, packets) => (input === "standby" ? tap.enqueue(packets) : undefined),
      onOutputError: noOutputErrors,
      signal: stopping.signal
    })
    const alerts: Array<ContentAlert> = []
    const analysing = contentQualityOf({ ...CONTENT_QUALITY_DEFAULTS, source: new ReadableStreamSource(tapped), blackSeconds: 1, onAlert: (alert) => void alerts.push(alert), signal: AbortSignal.timeout(50_000) })
    await settled()
    for (let at = 0; at < lit.length; at += 188 * 64) {
      feeds.get("primary")!.enqueue(lit.slice(at, at + 188 * 64))
      feeds.get("standby")!.enqueue(black.slice(at, at + 188 * 64))
      await settled()
      await ran(clock.adjust(20))
    }
    const onAir = relay.onAir()
    tap.close()
    await analysing
    stopping.abort()
    await relay.ended
    assert.strictEqual(onAir, "primary")
    assert.deepStrictEqual(alerts.map(({ condition, raised }) => [condition, raised]), [["black", true]])
  })

  it("raises nothing on a moving, lit and sounding feed, nor for a condition whose seconds are NEVER", async () => {
    const plain = await sourceOf(4, { black: [], frozen: [], silent: [] })
    const quiet = await sourceOf(4, { black: [[0, 4]], frozen: [], silent: [[0, 4]] })
    const alerts: Array<ContentAlert> = []
    const onAlert = (alert: ContentAlert) => void alerts.push(alert)
    await contentQualityOf({ ...CONTENT_QUALITY_DEFAULTS, source: new ReadableStreamSource(streamOf(plain, true)), blackSeconds: 1, frozenSeconds: 1, silenceSeconds: 1, onAlert, signal: AbortSignal.timeout(50_000) })
    await contentQualityOf({ ...CONTENT_QUALITY_DEFAULTS, source: new ReadableStreamSource(streamOf(quiet, true)), blackSeconds: NEVER, silenceSeconds: NEVER, onAlert, signal: AbortSignal.timeout(50_000) })
    assert.deepStrictEqual(alerts, [])
  })

  it("resolves once aborted on a feed that never ends", async () => {
    const bytes = await sourceOf(2, { black: [], frozen: [], silent: [] })
    const stopping = new AbortController()
    const analysing = contentQualityOf({ ...CONTENT_QUALITY_DEFAULTS, source: new ReadableStreamSource(streamOf(bytes, false)), onAlert: () => undefined, signal: stopping.signal })
    const early = await Promise.race([analysing.then(() => "ended"), new Promise((resolve) => setTimeout(resolve, 1000, "waiting"))])
    stopping.abort()
    await analysing
    assert.strictEqual(early, "waiting")
  })
})
