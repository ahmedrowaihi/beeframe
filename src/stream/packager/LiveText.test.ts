import { assert, describe, it } from "vitest"
import { BufferTarget, Mp4OutputFormat, Output, segmentsOf, setSegmentDecodeTime, SubtitleCueSource } from "mediabunny"
import type { IndexedRendition } from "./Engine.ts"
import type { LiveChannel, LiveSource, LiveWindow } from "./LiveSource.ts"
import { serve, SERVE_DEFAULTS } from "./Serve.ts"
import { LIVE_MANIFESTS, streamsOf } from "./Stream.ts"

const SEGMENT_SECONDS = 2
const SEGMENTS = [5, 6, 7]

/** One segment's WebVTT fragment as a live publisher pushes it: a cue from half a second in to a second and a half, the rest of the span filled by an empty cue. */
const written = async (n: number) => {
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: Infinity }), target })
  const source = new SubtitleCueSource("webvtt")
  output.addSubtitleTrack(source, { languageCode: "deu" })
  await output.start()
  await source.add({ timestamp: 0.5, duration: 1, text: `Satz ${n}` }, { config: { description: "WEBVTT" } })
  await source.add({ timestamp: 1.5, duration: 0.5, text: "" })
  source.close()
  await output.finalize()
  const bytes = new Uint8Array(target.buffer!)
  const { init, segments: [fragment] } = segmentsOf(bytes)
  return {
    init: bytes.slice(init!.offset, init!.offset + init!.size),
    fragment: setSegmentDecodeTime(bytes.slice(fragment!.offset, fragment!.offset + fragment!.size), n * SEGMENT_SECONDS, () => 1000)
  }
}

const pushed = await Promise.all(SEGMENTS.map(written))

const segmentsAt = (timescale: number, numbers: ReadonlyArray<number>) =>
  numbers.map((n) => ({ n, start: n * SEGMENT_SECONDS, duration: SEGMENT_SECONDS, decodeTime: n * SEGMENT_SECONDS * timescale, location: { _tag: "InFile" as const, begin: 0, end: 0 } }))

const videoOf = (id: string, height: number): IndexedRendition => ({
  id,
  kind: "video",
  trackId: 1,
  timescale: 90_000,
  init: { _tag: "InFile", begin: 0, end: 0 },
  codecs: "avc1.64001f",
  bandwidth: height * 1000,
  width: (height * 16) / 9,
  height,
  language: null,
  segments: segmentsAt(90_000, SEGMENTS)
})

const channel: LiveChannel = {
  index: {
    stream: "live",
    renditions: [videoOf("v0", 720), videoOf("v1", 360)],
    text: [{ id: "t0", codecs: "wvtt", timescale: 1000, language: "deu", bandwidth: 800, segments: segmentsAt(1000, SEGMENTS) }]
  },
  edge: { availabilityStartTime: 1_700_000_000_000, minimumUpdatePeriod: SEGMENT_SECONDS, timeShiftBufferDepth: 6 },
  target: SEGMENT_SECONDS,
  partTarget: 0,
  heardAt: null,
  keyOf: (rendition, n) => `${rendition}/${n}`,
  initKeyOf: (rendition) => `${rendition}/init`,
  pushedAtOf: (_, n) => n,
  qualityOf: () => null,
  initPushedAtOf: () => 0,
  partialOf: () => undefined,
  partsOf: () => []
}

const stored = new Map<string, Uint8Array>([["t0/init", pushed[0]!.init], ...pushed.map(({ fragment }, at) => [`t0/${SEGMENTS[at]}`, fragment] as const)])
/** A source whose window reads `listed` until it has been polled `landsAfter` times, and `landed` from then on. */
const sourceOf = (listed: LiveChannel, landed: LiveChannel, landsAfter: number): LiveSource => {
  let polls = 0
  const windowOf = (shown: LiveChannel): LiveWindow => ({ revision: shown === listed ? 1 : 2, passedThrough: false, listed: () => shown })
  return {
    window: async () => windowOf(listed),
    latestWindow: async () => windowOf(++polls > landsAfter ? landed : listed),
    bytesOf: async (key) => stored.get(key),
    objectOf: async () => undefined
  }
}

const servedOf = async (path: string, live = sourceOf(channel, channel, 0)) => {
  const origin = serve({ ...SERVE_DEFAULTS, fetch: () => Promise.reject(new Error("no source bytes are read")), streamOf: streamsOf({ live: { source: { live, manifests: LIVE_MANIFESTS } } }) })
  try {
    const response = await origin.fetch(new Request(`https://cdn.example/live/${path}`))
    return { status: response.status, type: response.headers.get("content-type"), bytes: new Uint8Array(await response.arrayBuffer()) }
  } finally {
    await origin.close()
  }
}

const textOf = async (path: string, live = sourceOf(channel, channel, 0)) => {
  const { bytes, status } = await servedOf(path, live)
  const body = new TextDecoder().decode(bytes)
  assert.strictEqual(status, 200, body)
  return body
}

describe("a live source's pushed WebVTT track", () => {
  it("is a text AdaptationSet of wvtt in the subtitle role, its fragments and init served as they were pushed", async () => {
    const mpd = await textOf("manifest.mpd")
    const set = /<AdaptationSet[^>]*contentType="text"[^>]*>[\s\S]*?<\/AdaptationSet>/.exec(mpd)?.[0]
    assert.isDefined(set, mpd)
    assert.include(set, 'mimeType="application/mp4"')
    assert.include(set, 'lang="deu"')
    assert.include(set, '<Role schemeIdUri="urn:mpeg:dash:role:2011" value="subtitle"')
    assert.match(set, /<Representation [^>]*id="t0"[^>]*codecs="wvtt"|<Representation [^>]*codecs="wvtt"[^>]*id="t0"/)
    assert.include(set, 'media="t0/$Number$.m4s"')
    assert.include(set, 'initialization="t0/init.mp4"')
    assert.include(set, 'timescale="1000"')
    assert.include(set, '<S t="10000" d="2000"')
    assert.strictEqual(mpd.match(/<Representation /g)?.length, 3, "two video rungs and the text track")
    assert.deepStrictEqual((await servedOf("t0/6.m4s")).bytes, pushed[1]!.fragment)
    assert.deepStrictEqual((await servedOf("t0/init.mp4")).bytes, pushed[0]!.init)
  })

  it("is a SUBTITLES group every variant names, its playlist the pushed segments by number as WebVTT", async () => {
    const master = await textOf("master.m3u8")
    const media = master.split("\n").find((line) => line.startsWith("#EXT-X-MEDIA:TYPE=SUBTITLES"))
    assert.isDefined(media, master)
    for (const attribute of ['GROUP-ID="subtitles"', 'NAME="t0"', 'LANGUAGE="deu"', 'URI="t0/index.m3u8"']) assert.include(media, attribute)
    const variants = master.split("\n").filter((line) => line.startsWith("#EXT-X-STREAM-INF:"))
    assert.lengthOf(variants, 2, "the text track is no variant")
    for (const variant of variants) assert.include(variant, 'SUBTITLES="subtitles"')
    const playlist = await textOf("t0/index.m3u8")
    assert.include(playlist, "#EXT-X-MEDIA-SEQUENCE:5")
    assert.deepStrictEqual(playlist.split("\n").filter((line) => line !== "" && !line.startsWith("#")), ["5.vtt", "6.vtt", "7.vtt"])
    assert.notInclude(playlist, "#EXT-X-MAP", "a WebVTT segment carries no init")
    assert.notInclude(playlist, "#EXT-X-ENDLIST")
    assert.notInclude(playlist, "CAN-BLOCK-RELOAD", "a channel publishing no parts blocks no reload")
  })

  it("blocks its reload where the channel's media playlists do, with no part of its own, until the segment asked for lands", async () => {
    const chunked = { ...channel, partTarget: 0.5 }
    const [text] = channel.index.text!
    const grown = { ...chunked, index: { ...channel.index, text: [{ ...text!, segments: segmentsAt(1000, [...SEGMENTS, 8]) }] } }
    const playlist = await textOf("t0/index.m3u8?_HLS_msn=8", sourceOf(chunked, grown, 2))
    assert.include(playlist, "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES")
    assert.notInclude(playlist, "#EXT-X-PART")
    assert.include(playlist, "8.vtt", "held until segment 8 was pushed, not answered with the playlist before it")
  })

  it("serves each WebVTT segment with the pushed cue's text and times, on the media timeline", async () => {
    const { bytes, type } = await servedOf("t0/6.vtt")
    assert.strictEqual(type, "text/vtt")
    const vtt = new TextDecoder().decode(bytes)
    assert.isTrue(vtt.startsWith("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n"), vtt)
    assert.include(vtt, "00:00:12.500 --> 00:00:13.500\nSatz 6")
    assert.strictEqual(vtt.match(/-->/g)?.length, 1, "the empty cue a writer filled the span with shows nothing")
    assert.strictEqual((await servedOf("t0/9.vtt")).status, 404)
  })

  it("is left alone by a manifest filter on the video and audio ladder", async () => {
    const master = await textOf("master.m3u8?aws.manifestfilter=video_height:1-400;audio_language:eng")
    assert.notInclude(master, "v0/index.m3u8")
    assert.include(master, "v1/index.m3u8")
    assert.include(master, 'URI="t0/index.m3u8"')
    assert.include(master.split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:")), 'SUBTITLES="subtitles"')
    const mpd = await textOf("manifest.mpd?aws.manifestfilter=video_height:1-400")
    assert.notInclude(mpd, 'id="v0"')
    assert.include(mpd, 'codecs="wvtt"')
  })
})
