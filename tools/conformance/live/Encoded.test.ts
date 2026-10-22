import { NEVER } from "beeframe/encoder/Detect"
import { PRIMARY_AUDIO } from "beeframe/encoder/Audio"
import { hexOf } from "beeframe/base/Bytes"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { registerMediabunnyServer } from "@mediabunny/server"
import { textOf } from "beeframe/encoder/Captions"
import { extractCea608 } from "beeframe/encoder/Cea608"
import { type Rendition } from "beeframe/encoder/Encode"
import { REPRODUCIBLE } from "beeframe/encoder/Coding"
import { MONOTONIC_CLOCK } from "beeframe/gen/Gen"
import { pacedFeed } from "beeframe/encoder/fixtures/Paced"
import { joinedAt } from "beeframe/encoder/fixtures/Media"
import { WHOLE_WINDOW } from "beeframe/ingest/Live"
import { headerOf, rowOf, SUBTITLE, subtitled } from "beeframe/encoder/fixtures/Teletext"
import { LIVE_DEFAULTS, NO_AUDIO_NORMALISATION, PIPELINE_LOCKING, type ActionsOf, encodeLive, noActions, scheduled } from "beeframe/encoder/Live"
import { EBU_TT_D_TEXT, type LiveTextFormat, TTML_TEXT } from "beeframe/encoder/LiveText"
import { type LiveInput, NO_DVB_SUBTITLES, NO_TELETEXT, NO_TEXT_TRACK } from "beeframe/encoder/LiveInputs"
import { noInputErrors, noOutputErrors } from "beeframe/relay/Relay"
import { INGEST_DEFAULTS, receiverOf } from "beeframe/ingest/Ingest"
import { rollUpLine } from "beeframe/packager/Captions"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { decodeCue, ticks } from "beeframe/scte35"
import { sum, TICKS_PER_SECOND } from "beeframe/base/Numbers"
import { eventsIn } from "beeframe/scte35/Emsg"
import { memoryStore } from "beeframe/store/Store"
import {
  ALL_FORMATS,
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  BufferSource,
  BufferTarget,
  chunksOf,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MpegTsOutputFormat,
  Output,
  Quality,
  ReadableStreamSource,
  SubtitleCueSink,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource
} from "mediabunny"
import { until } from "beeframe/gen/Testing"

/**
 * The mediabunny fork's own fixture of an input that loses only its sound: 320x180 at 25 fps from 1.42 s to 16.42 s,
 * AAC that stops at 6.23 s, a key frame every 2 s.
 */
const FIXTURE = new Uint8Array(readFileSync(fileURLToPath(new URL("fixtures/audio-ends-early.m2t", import.meta.resolve("beeframe/encoder/Live")))))
const FIRST_FRAME = 1.423222
const LAST_FRAME = 16.383222
const FRAME = 0.04
const AUDIO_ENDS = 6.23

const SEGMENT_SECONDS = 2
const LADDER: ReadonlyArray<Rendition> = [
  { type: "video", codec: "avc", height: 144, quality: new Quality({ bitrate: 150_000 }) },
  { type: "audio", codec: "aac", quality: new Quality({ bitrate: 64_000 }) }
]

/** The first segment opening at or after `seconds`: a channel's segments open every `SEGMENT_SECONDS` from its first frame. */
const opening = (seconds: number) => FIRST_FRAME + Math.ceil((seconds - FIRST_FRAME) / SEGMENT_SECONDS) * SEGMENT_SECONDS

/** `bytes` released at `speed` times the rate they play at, as an SRT or UDP feed delivers them. */
const feedOf = async (bytes: Uint8Array, seconds: number, speed: number) =>
  new Input({ source: new ReadableStreamSource(pacedFeed(bytes, seconds, speed, () => true, true, 0, MONOTONIC_CLOCK)), formats: ALL_FORMATS })

/** `seconds` of MPEG-TS whose picture is `luma` grey and whose sound is a 1 kHz tone at half scale, at the fixture's 44.1 kHz: the fork's audio encoder takes one sample rate for the life of a rung. */
const toneOf = async (luma: number, seconds: number) => {
  registerMediabunnyServer()
  const ts = new BufferTarget()
  const output = new Output({ format: new MpegTsOutputFormat(), target: ts })
  const video = new VideoSampleSource({ codec: "avc", quality: new Quality({ bitrate: 100_000 }), keyFrameInterval: 1, hardwareAcceleration: REPRODUCIBLE })
  const audio = new AudioSampleSource({ codec: "aac", quality: new Quality({ bitrate: 64_000 }) })
  output.addVideoTrack(video, { frameRate: 25 })
  output.addAudioTrack(audio)
  await output.start()
  const tone = Float32Array.from({ length: 1764 }, (_, at) => 0.5 * Math.sin((2 * Math.PI * 1000 * at) / 44_100))
  for (let frame = 0; frame < seconds * 25; frame++) {
    const planes = new Uint8Array((64 * 36 * 3) / 2).fill(128)
    planes.fill(luma, 0, 64 * 36)
    using picture = new VideoSample(planes, { format: "I420", codedWidth: 64, codedHeight: 36, timestamp: frame * FRAME, duration: FRAME })
    await video.add(picture)
    using sound = new AudioSample({ data: tone, format: "f32", numberOfChannels: 1, sampleRate: 44_100, timestamp: frame * FRAME })
    await audio.add(sound)
  }
  await output.finalize()
  return new Uint8Array(ts.buffer!)
}

/** The fixture remuxed with each cue's roll-up line in the SEI of the frame at its time, through the fork's caption writer. */
const captionedOf = async (cues: ReadonlyArray<{ readonly at: number; readonly text: string }>) => {
  using input = new Input({ source: new BufferSource(FIXTURE), formats: ALL_FORMATS })
  const [video, audio] = [(await input.getPrimaryVideoTrack())!, (await input.getPrimaryAudioTrack())!]
  const ts = new BufferTarget()
  const output = new Output({ format: new MpegTsOutputFormat(), target: ts })
  const pictures = new EncodedVideoPacketSource("avc")
  const sound = new EncodedAudioPacketSource("aac")
  output.addVideoTrack(pictures, { closedCaptions: { channels: ["CC1"], announceInManifest: false } })
  output.addAudioTrack(sound)
  await output.start()
  const [videoConfig, audioConfig] = [(await video.getDecoderConfig())!, (await audio.getDecoderConfig())!]
  const sounds: Array<EncodedPacket> = []
  for await (const packet of new EncodedPacketSink(audio).packets()) sounds.push(packet)
  let sent = 0
  let configured = false
  for await (const packet of new EncodedPacketSink(video).packets()) {
    for (; sent < sounds.length && sounds[sent]!.timestamp <= packet.timestamp; sent++) await sound.add(sounds[sent]!, sent === 0 ? { decoderConfig: audioConfig } : {})
    const meta: NonNullable<Parameters<typeof pictures.add>[1]> = configured ? {} : { decoderConfig: videoConfig }
    configured = true
    const cue = cues.find(({ at }) => Math.abs(at - packet.timestamp) < FRAME / 2)
    if (cue !== undefined) meta.closedCaptions = rollUpLine(cue.text)
    await pictures.add(packet, meta)
  }
  for (; sent < sounds.length; sent++) await sound.add(sounds[sent]!)
  await output.finalize()
  return new Uint8Array(ts.buffer!)
}

/** A uniform grey slate, unlike the fixture's picture and the tone's darker grey. */
const greySlate = () => new VideoSample(new Uint8Array(32 * 18 * 4).fill(200), { format: "RGBX", codedWidth: 32, codedHeight: 18, timestamp: 0, duration: 0 })

/**
 * `channel` encoded from `inputs` with `actionsOf` and pushed to `beeframe/ingest`'s receiver, run until `segments`
 * video segments are in, then stopped: what the origin serves of it, over the receiver's live source, and the hex of
 * every text object pushed.
 */
const encoded = async (channel: string, inputs: ReadonlyArray<LiveInput>, actionsOf: ActionsOf, segments: number, renditions = LADDER, textFormat: LiveTextFormat = LIVE_DEFAULTS.textFormat, listing: Pick<Stream, "segments"> = {}) => {
  const receiver = receiverOf({ ...INGEST_DEFAULTS, windowSeconds: 120, store: memoryStore() })
  const origin = serve({
    ...SERVE_DEFAULTS,
    fetch,
    streamOf: ({ name }) => ({ source: { live: receiver.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, lowLatency: false } }, ...listing })
  })
  let pushed = 0
  const pushedText = new Set<string>()
  const stopping = new AbortController()
  const ended = encodeLive({
    inputs,
    ...LIVE_DEFAULTS,
    textFormat,
    blackSeconds: NEVER,
    silenceSeconds: NEVER,
    audioNormalisation: NO_AUDIO_NORMALISATION,
    frameCaptures: [],
    onInputError: noInputErrors,
    outputs: [],
    onOutputError: noOutputErrors,
    slate: greySlate(),
    renditions,
    segmentSeconds: SEGMENT_SECONDS,
    hardwareAcceleration: REPRODUCIBLE,
    actionsOf,
    push: async (request) => {
      if (request.url.includes("/t0/")) pushedText.add(hexOf(new Uint8Array(await request.clone().arrayBuffer())))
      const response = await receiver.fetch(request)
      if (/\/v0\/\d+-\d+\.cmfv$/.test(request.url) && response.ok) pushed++
      return response
    },
    receiver: "http://receiver.test/",
    channel,
    signal: stopping.signal
  })
  assert.isTrue(await until(() => pushed >= segments, { timeoutMs: 120_000, everyMs: 50 }), `${segments} segments not pushed within 120 s`)
  stopping.abort()
  await ended
  const body = async (path: string) => {
    const response = await origin.fetch(new Request(`http://origin.test/${channel}/${path}`))
    assert.strictEqual(response.status, 200, path)
    return new Uint8Array(await response.arrayBuffer())
  }
  const text = async (path: string) => new TextDecoder().decode(await body(path))
  const segmentsOf = async (track: string) => {
    const listed = (await text(`${track}/index.m3u8`)).split("\n").filter((line) => /^\d+\.m4s$/.test(line))
    return { init: await body(`${track}/init.mp4`), segments: await Promise.all(listed.map(async (file) => ({ file, bytes: await body(`${track}/${file}`) }))) }
  }
  return { body, text, segmentsOf, pushedText, close: () => origin.close() }
}

const teletextedOf = (shown: number, erased: number) =>
  subtitled(FIXTURE, [
    { time: shown, units: [headerOf(0, 0x88, SUBTITLE), rowOf(0, 22, "\x0b\x0bLive from page 888\x0a\x0a")] },
    { time: erased, units: [headerOf(0, 0x88, SUBTITLE)] }
  ])

const inputOf = (...parts: ReadonlyArray<Uint8Array>) => new Input({ source: new BufferSource(Buffer.concat(parts)), formats: ALL_FORMATS })

type Shown = "primary" | "backup" | "slate"

/** The fixture's picture spans black to white; the tone's and the slate's are each one grey. */
const shownBy = async (sample: VideoSample): Promise<Shown> => {
  const planes = new Uint8Array(sample.allocationSize())
  await sample.copyTo(planes)
  const luma = planes.subarray(0, sample.codedWidth * sample.codedHeight)
  const [low, high] = luma.reduce(([min, max], value) => [Math.min(min, value), Math.max(max, value)], [255, 0])
  if (high - low > 40) return "primary"
  return Math.abs(luma[luma.length >> 1]! - 200) < 30 ? "slate" : "backup"
}

/** What each served video frame shows, run by run, with the time each run opens and whether a served segment opens there. */
const runsOf = async (served: { readonly init: Uint8Array; readonly segments: ReadonlyArray<{ readonly bytes: Uint8Array }> }) => {
  const opens = new Set<number>()
  const runs: Array<{ shown: Shown; from: number; to: number }> = []
  for (const { bytes } of served.segments) {
    using input = inputOf(served.init, bytes)
    let first = true
    for await (const sample of new VideoSampleSink((await input.getPrimaryVideoTrack())!).samples()) {
      if (first) opens.add(Math.round(sample.timestamp * 1000))
      first = false
      const shown = await shownBy(sample)
      const last = runs.at(-1)
      if (last?.shown === shown) last.to = sample.timestamp
      else runs.push({ shown, from: sample.timestamp, to: sample.timestamp })
      sample.close()
    }
  }
  return { runs, opens }
}

const rounded = (seconds: number) => Math.round(seconds * 1000) / 1000

describe("a live channel encoded and pushed to the receiver the origin serves", { timeout: 180_000 }, () => {
  it("takes two pipelines locked to one input, started seconds apart, as copies of one channel's segments, serving the copy each segment scored higher", async () => {
    const receiver = receiverOf({ ...INGEST_DEFAULTS, publisherOf: (pushed) => ({ channel: pushed.split("~")[0]!, pipeline: pushed.split("~")[1]!, servesPlaylists: false }), windowSeconds: 120, store: memoryStore() })
    const pushed = { a: new Array<string>(), b: new Array<string>() }
    const stopping = new AbortController()
    const pipeline = (name: "a" | "b", score: number, bytes: Uint8Array, seconds: number) => encodeLive({
      inputs: [{ name: "feed", open: () => feedOf(bytes, seconds, 2), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }],
      ...LIVE_DEFAULTS,
      outputLocking: PIPELINE_LOCKING,
      blackSeconds: NEVER,
      silenceSeconds: NEVER,
      audioNormalisation: NO_AUDIO_NORMALISATION,
      frameCaptures: [],
      onInputError: noInputErrors,
      outputs: [],
      onOutputError: noOutputErrors,
      slate: greySlate(),
      renditions: LADDER,
      segmentSeconds: SEGMENT_SECONDS,
      hardwareAcceleration: REPRODUCIBLE,
      actionsOf: noActions,
      push: async (request) => {
        const response = await receiver.fetch(new Request(request, { headers: { "cmsd-static": `com.amazonaws-mqcs=${score}` } }))
        const file = /\/v0\/(\d+)\.cmfv$/.exec(request.url)?.[1]
        if (file !== undefined && response.ok) pushed[name].push(file)
        return response
      },
      receiver: "http://receiver.test/",
      channel: `ch~${name}`,
      signal: stopping.signal
    })
    const a = pipeline("a", 40, FIXTURE, LAST_FRAME)
    assert.isTrue(await until(() => pushed.a.length >= 3, { timeoutMs: 120_000, everyMs: 50 }), "pipeline a pushes")
    const b = pipeline("b", 90, await joinedAt(FIXTURE, 7.3), LAST_FRAME - 7.3)
    assert.isTrue(await until(() => pushed.b.length >= 4, { timeoutMs: 120_000, everyMs: 50 }), "pipeline b pushes")
    stopping.abort()
    await Promise.all([a, b])
    const source = receiver.liveSourceOf("ch")
    const live = (await source.latestWindow()).listed(WHOLE_WINDOW)!
    const served = live.index.renditions.find(({ id }) => id === "v0")!
    const init = (await source.bytesOf(live.initKeyOf("v0", undefined)!))!
    const segments = await Promise.all(served.segments.map(async ({ decodeTime, n }) => {
      const key = live.keyOf("v0", n)!
      return { key, decodeTime, measured: sum(chunksOf((await source.bytesOf(key))!, init).map(({ duration }) => duration!)) }
    }))
    const fromB = segments.map(({ key }) => /^ch~b\/v0\/(\d+)\.cmfv$/.exec(key)?.[1]).filter((file) => file !== undefined)
    assert.isAtLeast(fromB.length, 3, `b's copies served (${segments.map(({ key }) => key).join(", ")})`)
    assert.isTrue(fromB.every((file) => pushed.a.includes(file)), "each in the slot of a's copy under its name")
    const fed = segments.filter(({ decodeTime }) => decodeTime / served.timescale < LAST_FRAME - SEGMENT_SECONDS)
    const starts = fed.map(({ decodeTime }) => decodeTime / served.timescale)
    const ends = fed.map(({ decodeTime, measured }) => (decodeTime + measured) / served.timescale)
    assert.deepStrictEqual(starts.slice(1).map((start, at) => Math.abs(start - ends[at]!) < 0.001), starts.slice(1).map(() => true), `one unbroken timeline across the copies while both are fed: ${fed.map(({ key }, at) => `${key}@${starts[at]!.toFixed(3)}`).join(" ")}`)
  })

  it("lands scheduled switches, a slate and the splices around it each where a segment opens, the splices as DATERANGE, EventStream and emsg at that time", async () => {
    const backup = await toneOf(60, 30)
    const channel = await encoded("cscheduled", [
      { name: "primary", open: () => feedOf(FIXTURE, 16.42, 1), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO },
      { name: "backup", open: () => feedOf(backup, 30, 1), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }
    ], scheduled([
      { at: 3, action: { type: "switch", input: "backup" } },
      { at: 7, action: { type: "switch", input: "primary" } },
      { at: 9, action: { type: "splice", command: "splice_insert", id: 7, out: true, duration: 4 } },
      { at: 9, action: { type: "slate", until: 13 } },
      { at: 13, action: { type: "splice", command: "splice_insert", id: 7, out: false, duration: null } }
    ]), 8)
    try {
      const video = await channel.segmentsOf("v0")
      const { opens, runs: all } = await runsOf(video)
      const runs = all.filter(({ from }) => from < LAST_FRAME)
      assert.deepStrictEqual(runs.map(({ shown }) => shown), ["primary", "backup", "primary", "slate", "primary"])
      const moves = runs.slice(1).map(({ from }) => rounded(from))
      assert.deepStrictEqual(moves, [3, 7, 9, 13].map((at) => rounded(opening(at))), "each move is at the first segment opening at or after its time")
      for (const at of moves) assert.isTrue(opens.has(Math.round(at * 1000)), `a served segment opens at ${at}`)

      const [out, back] = [opening(9), opening(13)]
      const carried = video.segments.map(({ bytes, file }) => ({ file, events: eventsIn(bytes) })).filter(({ events }) => events.length > 0)
      assert.deepStrictEqual(carried.map(({ events }) => events.map(({ presentation }) => rounded(presentation))), [[rounded(out)], [rounded(back)]], "each splice rides in the segment it opens")
      const [opened, closed] = carried.map(({ events }) => decodeCue(events[0]!.message)!)
      assert.deepStrictEqual([opened!.out, opened!.ptsTime, opened!.duration, opened!.crcValid], [true, ticks(out), ticks(4), true])
      assert.deepStrictEqual([closed!.out, closed!.ptsTime, closed!.duration], [false, ticks(back), null])

      const mpd = await channel.text("manifest.mpd")
      const presented = [...mpd.matchAll(/<Event [^>]*presentationTime="(\d+)"/g)].map(([, at]) => Number(at) / TICKS_PER_SECOND)
      assert.include(mpd, `<EventStream schemeIdUri="urn:scte:scte35:2013:bin" timescale="${TICKS_PER_SECOND}">`, mpd)
      assert.deepStrictEqual(presented.map(rounded), [rounded(out), rounded(back)], mpd)

      const media = await channel.text("v0/index.m3u8")
      const dated = new Map<string, string>()
      let date: string | undefined
      for (const line of media.split("\n")) {
        if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) date = line.slice("#EXT-X-PROGRAM-DATE-TIME:".length)
        if (/^\d+\.m4s$/.test(line) && date !== undefined) dated.set(line, date)
        if (/^\d+\.m4s$/.test(line)) date = undefined
      }
      const ranges = media.split("\n").filter((line) => line.startsWith("#EXT-X-DATERANGE:"))
      assert.lengthOf(ranges, 2, media)
      assert.include(ranges[0]!, "CUE=OUT")
      assert.include(ranges[0]!, "PLANNED-DURATION=4")
      assert.include(ranges[0]!, `SCTE35-OUT=0x${hexOf(carried[0]!.events[0]!.message).toUpperCase()}`)
      for (const [at, range] of ranges.entries()) {
        const startDate = /START-DATE="([^"]+)"/.exec(range)![1]
        assert.strictEqual(new Date(startDate!).getTime(), new Date(dated.get(carried[at]!.file)!).getTime(), `${range} is dated where ${carried[at]!.file} is`)
      }
    } finally {
      await channel.close()
    }
  })

  it("carries the CEA-608 an MPEG-TS input's SEI carries onto the frames encoded from it in an AVC and an HEVC rung, to the millisecond", async () => {
    const cues = [
      { at: FIRST_FRAME + 20 * FRAME, text: "the first caption" },
      { at: FIRST_FRAME + 60 * FRAME, text: "the second" },
      { at: FIRST_FRAME + 130 * FRAME, text: "Third, 3 ON A NEW SEGMENT" },
      { at: FIRST_FRAME + 200 * FRAME, text: "fourth" },
      { at: FIRST_FRAME + 290 * FRAME, text: "the last one" }
    ]
    const captioned = await captionedOf(cues)
    const sent = await extractCea608(new BufferSource(captioned), 1)
    assert.deepStrictEqual(sent.map((caption) => textOf(caption).split("\n").at(-1)), cues.map(({ text }) => text.toUpperCase()), "the input carries every cue, as Cea608 reads Annex B")
    const channel = await encoded("ccaptions", [{ name: "primary", open: () => feedOf(captioned, 16.42, 2), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }], noActions, 7, [
      ...LADDER,
      { type: "video", codec: "hevc", height: 144, quality: new Quality({ bitrate: 150_000 }) }
    ])
    try {
      for (const track of ["v0", "v1"]) {
        const video = await channel.segmentsOf(track)
        const served = await extractCea608(new BufferSource(Buffer.concat([video.init, ...video.segments.map(({ bytes }) => bytes)])), 1)
        assert.deepStrictEqual(
          served.map((caption) => ({ start: caption.start, text: textOf(caption) })),
          sent.slice(0, served.length).map((caption) => ({ start: caption.start, text: textOf(caption) })),
          track
        )
        assert.deepStrictEqual(served.map(({ start }) => start), cues.map(({ at }) => Math.round(at * 1000)), `${track}: each starts on the frame that carried it`)
      }
    } finally {
      await channel.close()
    }
  })

  it("pushes an MPEG-TS input's teletext page as text track t0, served as an HLS SUBTITLES rendition of WebVTT and a DASH wvtt text set, at its time", async () => {
    const [shown, erased] = [FIRST_FRAME + 3.1, FIRST_FRAME + 6.5]
    const teletexted = teletextedOf(shown, erased)
    const channel = await encoded("csubtitled", [{ name: "primary", open: () => feedOf(teletexted, 16.42, 1), teletextPage: NO_TELETEXT, textTrackPage: 888, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }], noActions, 6)
    try {
      const master = await channel.text("master.m3u8")
      const media = master.split("\n").find((line) => line.startsWith("#EXT-X-MEDIA:TYPE=SUBTITLES"))
      assert.isDefined(media, master)
      for (const attribute of ['LANGUAGE="eng"', 'URI="t0/index.m3u8"', 'GROUP-ID="subtitles"']) assert.include(media, attribute)
      assert.include(master.split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:")), 'SUBTITLES="subtitles"')

      const numbers = (await channel.text("t0/index.m3u8")).split("\n").flatMap((line) => /^(\d+)\.vtt$/.exec(line)?.slice(1) ?? [])
      assert.isAbove(numbers.length, 3)
      const clock = (at: string) => at.split(":").reduce((total, part) => total * 60 + Number(part), 0)
      const vtt: Array<{ readonly start: number; readonly end: number; readonly text: string }> = []
      for (const n of numbers) {
        const lines = (await channel.text(`t0/${n}.vtt`)).split("\n")
        assert.strictEqual(lines[1], "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0")
        lines.forEach((line, at) => {
          const timed = /^([\d:.]+) --> ([\d:.]+)/.exec(line)
          if (timed !== null) vtt.push({ start: clock(timed[1]!), end: clock(timed[2]!), text: lines[at + 1]! })
        })
      }
      assert.deepStrictEqual([...new Set(vtt.map(({ text }) => text))], ["Live from page 888"], JSON.stringify(vtt))
      assert.closeTo(vtt[0]!.start, shown, 2 * FRAME, "HLS: shown from its header's PTS")
      assert.closeTo(vtt.at(-1)!.end, erased, 2 * FRAME, "HLS: erased at the next header's")

      const mpd = await channel.text("manifest.mpd")
      const set = /<AdaptationSet[^>]*contentType="text"[^>]*>[\s\S]*?<\/AdaptationSet>/.exec(mpd)?.[0]
      assert.isDefined(set, mpd)
      for (const attribute of ['mimeType="application/mp4"', 'lang="eng"', 'codecs="wvtt"', 'media="t0/$Number$.m4s"']) assert.include(set, attribute)
      const init = await channel.body("t0/init.mp4")
      const cues: Array<{ readonly timestamp: number; readonly duration: number; readonly text: string }> = []
      for (const n of numbers) {
        using input = inputOf(init, await channel.body(`t0/${n}.m4s`))
        for await (const cue of new SubtitleCueSink((await input.getSubtitleTracks())[0]!).cues()) if (cue.text !== "") cues.push(cue)
      }
      assert.deepStrictEqual([...new Set(cues.map(({ text }) => text))], ["Live from page 888"])
      assert.closeTo(cues[0]!.timestamp, shown, 2 * FRAME, "DASH: shown from its header's PTS")
      assert.closeTo(cues.at(-1)!.timestamp + cues.at(-1)!.duration, erased, 2 * FRAME, "DASH: erased at the next header's")
    } finally {
      await channel.close()
    }
  })

  it("lists a TTML_TEXT track t0 beside MPEG-TS media as WebVTT segments on the TS remux's clock, its cues where the media's frames are", async () => {
    const [shown, erased] = [FIRST_FRAME + 3.1, FIRST_FRAME + 6.5]
    const channel = await encoded("cttmlts", [{ name: "primary", open: () => feedOf(teletextedOf(shown, erased), 16.42, 1), teletextPage: NO_TELETEXT, textTrackPage: 888, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }], noActions, 6, LADDER, TTML_TEXT, { segments: "ts" })
    try {
      const master = await channel.text("master.m3u8")
      assert.include(master, "#EXT-X-MEDIA:TYPE=SUBTITLES", master)
      assert.notInclude(master, "stpp", "no IMSC rendition is listed beside MPEG-TS")
      const playlist = await channel.text("t0/index.m3u8")
      assert.notInclude(playlist, "#EXT-X-MAP", playlist)
      const numbers = playlist.split("\n").flatMap((line) => /^(\d+)\.vtt$/.exec(line)?.slice(1) ?? [])
      assert.isAbove(numbers.length, 3, playlist)
      const clock = (at: string) => at.split(":").reduce((total, part) => total * 60 + Number(part), 0)
      const vtt: Array<{ readonly start: number; readonly end: number; readonly text: string }> = []
      for (const n of numbers) {
        const lines = (await channel.text(`t0/${n}.vtt`)).split("\n")
        const mapped = /^X-TIMESTAMP-MAP=LOCAL:([\d:.]+),MPEGTS:(\d+)$/.exec(lines[1]!)
        assert.isNotNull(mapped, lines[1])
        const shift = Number(mapped![2]) / 90_000 - clock(mapped![1]!)
        lines.forEach((line, at) => {
          const timed = /^([\d:.]+) --> ([\d:.]+)/.exec(line)
          if (timed !== null) vtt.push({ start: clock(timed[1]!) + shift, end: clock(timed[2]!) + shift, text: lines[at + 1]! })
        })
      }
      assert.deepStrictEqual([...new Set(vtt.map(({ text }) => text))], ["Live from page 888"], JSON.stringify(vtt))
      const [first] = (await channel.text("v0/index.m3u8")).split("\n").filter((line) => /^\d+\.ts$/.test(line))
      using media = inputOf(await channel.body(`v0/${first}`))
      const framed = await (await media.getPrimaryVideoTrack())!.getFirstTimestamp()
      assert.closeTo(vtt[0]!.start - framed, shown - FIRST_FRAME, 2 * FRAME, "shown as far after the media's first frame as it was pushed")
      assert.closeTo(vtt.at(-1)!.end - framed, erased - FIRST_FRAME, 2 * FRAME, "erased as far after it")
    } finally {
      await channel.close()
    }
  })

  for (const [textFormat, codecs] of [[TTML_TEXT, "stpp.ttml.im1t"], [EBU_TT_D_TEXT, "stpp.ttml.etd1"]] as const) it(`pushes text track t0 as ${textFormat} stpp, served as it was pushed: a DASH ${codecs} text set and an HLS SUBTITLES rendition of IMSC segments after an EXT-X-MAP`, async () => {
    const [shown, erased] = [FIRST_FRAME + 3.1, FIRST_FRAME + 6.5]
    const teletexted = teletextedOf(shown, erased)
    const channel = await encoded(`c${textFormat}`, [{ name: "primary", open: () => feedOf(teletexted, 16.42, 1), teletextPage: NO_TELETEXT, textTrackPage: 888, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }], noActions, 6, LADDER, textFormat)
    try {
      const mpd = await channel.text("manifest.mpd")
      const set = /<AdaptationSet[^>]*contentType="text"[^>]*>[\s\S]*?<\/AdaptationSet>/.exec(mpd)?.[0]
      assert.isDefined(set, mpd)
      for (const attribute of ['mimeType="application/mp4"', 'lang="eng"', `codecs="${codecs}"`, 'media="t0/$Number$.m4s"']) assert.include(set, attribute)

      const master = await channel.text("master.m3u8")
      const media = master.split("\n").find((line) => line.startsWith("#EXT-X-MEDIA:TYPE=SUBTITLES"))
      assert.isDefined(media, master)
      for (const attribute of ['LANGUAGE="eng"', 'URI="t0/index.m3u8"', 'GROUP-ID="subtitles"']) assert.include(media, attribute)
      const variant = master.split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:"))
      assert.include(variant, 'SUBTITLES="subtitles"')
      assert.match(variant!, new RegExp(`CODECS="[^"]*\\b${codecs}\\b`))

      const playlist = await channel.text("t0/index.m3u8")
      assert.include(playlist, '#EXT-X-MAP:URI="init.mp4"', playlist)
      assert.notInclude(playlist, ".vtt")
      const numbers = playlist.split("\n").flatMap((line) => /^(\d+)\.m4s$/.exec(line)?.slice(1) ?? [])
      assert.isAbove(numbers.length, 3, playlist)
      const init = await channel.body("t0/init.mp4")
      assert.isTrue(channel.pushedText.has(hexOf(init)), "the init as pushed")
      const cues: Array<{ readonly timestamp: number; readonly duration: number; readonly text: string }> = []
      for (const n of numbers) {
        const fragment = await channel.body(`t0/${n}.m4s`)
        assert.isTrue(channel.pushedText.has(hexOf(fragment)), `t0/${n}.m4s as pushed`)
        using input = inputOf(init, fragment)
        const [track] = await input.getSubtitleTracks()
        assert.strictEqual(await track!.getCodec(), "ttml")
        for await (const cue of new SubtitleCueSink(track!).cues()) if (cue.text !== "") cues.push(cue)
      }
      assert.deepStrictEqual([...new Set(cues.map(({ text }) => text))], ["Live from page 888"])
      assert.closeTo(cues[0]!.timestamp, shown, 2 * FRAME, "shown from its header's PTS")
      assert.closeTo(cues.at(-1)!.timestamp + cues.at(-1)!.duration, erased, 2 * FRAME, "erased at the next header's")
    } finally {
      await channel.close()
    }
  })

  it("keeps the primary's picture with silence once only its audio stops, and never takes the backup's sound", async () => {
    const backup = await toneOf(60, 30)
    const channel = await encoded("csilence", [
      { name: "primary", open: () => feedOf(FIXTURE, 16.42, 1), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO },
      { name: "backup", open: () => feedOf(backup, 30, 1), teletextPage: NO_TELETEXT, textTrackPage: NO_TEXT_TRACK, dvbSubtitles: NO_DVB_SUBTITLES, audioTrack: PRIMARY_AUDIO }
    ], noActions, 7)
    try {
      const { runs: all } = await runsOf(await channel.segmentsOf("v0"))
      const runs = all.filter(({ from }) => from < LAST_FRAME)
      assert.deepStrictEqual(runs.map(({ shown }) => shown), ["primary"], JSON.stringify(runs))
      const audio = await channel.segmentsOf("a0")
      using input = inputOf(audio.init, ...audio.segments.map(({ bytes }) => bytes))
      const loudness: Array<{ readonly t: number; readonly peak: number }> = []
      for await (const sample of new AudioSampleSink((await input.getPrimaryAudioTrack())!).samples()) {
        const data = new Float32Array(sample.numberOfFrames)
        sample.copyTo(data, { planeIndex: 0, format: "f32-planar" })
        loudness.push({ t: sample.timestamp, peak: data.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0) })
        sample.close()
      }
      const after = loudness.filter(({ t }) => t > AUDIO_ENDS + 0.1 && t < LAST_FRAME)
      assert.isAbove(Math.max(...loudness.filter(({ t }) => t < AUDIO_ENDS - 0.5).map(({ peak }) => peak)), 0.1, "the primary's own sound before it stops")
      assert.isAbove(after.at(-1)!.t, 15, "the audio track runs on with the video")
      assert.isBelow(Math.max(...after.map(({ peak }) => peak)), 0.01, "silence, and never the backup's tone")
    } finally {
      await channel.close()
    }
  })
})
