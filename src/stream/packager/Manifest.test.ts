import { assert, describe, it } from "vitest"
import { type Manifest, serializeManifest, type VexuProjection } from "mediabunny"
import type { LivePart, LivePartial } from "./LiveSource.ts"
import type { SegmentIndex } from "./Engine.ts"
import { hlsMediaOf, type LiveEdge, type LowLatency, manifestOf, PLAIN_MANIFEST, type MediaPlaylistOptions, subtitlePlaylistOf, thumbnailPlaylistOf, versioned, videoSpanOf, SERVE_NAMING } from "./Manifest.ts"
import { AD_MARKERS } from "./Markers.ts"
import { IRDETO_SYSTEM_ID, staticProtection } from "beeframe/packager/drm/Domain"
import { base64Of } from "beeframe/base/Bytes"
import { encodeCue, ticks } from "beeframe/scte35"
import type { SubtitleTrack } from "./Subtitles.ts"
import type { ThumbnailSpec } from "./Thumbnails.ts"

const mediaOf = (index: SegmentIndex, id: string, more: Partial<MediaPlaylistOptions> = {}) =>
  hlsMediaOf(index, index.renditions.find((each) => each.id === id)!, { segments: "cmaf", protection: undefined, live: undefined, partial: undefined, naming: SERVE_NAMING, file: undefined, epoch: undefined, targetDuration: undefined, markers: AD_MARKERS, reports: [], start: null, ...more })


const TICKS = 90_000

const indexOf = (
  segments: ReadonlyArray<Omit<SegmentIndex["renditions"][number]["segments"][number], "decodeTime">>,
  events?: SegmentIndex["events"]
): SegmentIndex => ({
  stream: "channel",
  renditions: [{
    id: "v0",
    kind: "video",
    trackId: 1,
    timescale: TICKS,
    init: { _tag: "InFile", begin: 0, end: 99 },
    codecs: "avc1.64001f",
    bandwidth: 1_000_000,
    width: 1280,
    height: 720,
    language: null,
    segments: segments.map((segment) => ({ ...segment, decodeTime: Math.round(segment.start * TICKS) }))
  }],
  events
})

const evenly = (count: number) =>
  Array.from({ length: count }, (_, at) => ({ n: at + 1, start: at * 2, duration: 2, location: { _tag: "InFile" as const, begin: 0, end: 0 } }))

const AST = Date.UTC(2026, 0, 1, 12, 0, 0)

const edge: LiveEdge = { availabilityStartTime: AST, minimumUpdatePeriod: 2, timeShiftBufferDepth: 30 }

const partsOf = (count: number): ReadonlyArray<LivePart> =>
  Array.from({ length: count }, (_, at) => ({ offset: at * 1000, size: 1000, duration: 0.5, independent: at === 0 }))

const partial = (over: Partial<LivePartial> = {}): LivePartial => ({
  n: 4,
  parts: partsOf(2),
  hint: 2000,
  partTarget: 0.5,
  duration: 2,
  retained: new Map(),
  ...over
})

/** `/DAg` is three bytes, so the hex a `EXT-X-DATERANGE` carries is readable by eye. */
const SPLICE = "/DAg"

describe("MPD", () => {
  it("states the S@t/d/r timeline in the rendition's own timescale", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
    assert.include(text, `timescale="${TICKS}"`)
    assert.include(text, `<S t="0" d="180000"`)
    assert.include(text, `<S t="180000" d="180000"`)
    assert.include(text, `<S t="360000" d="180000"`)
    assert.strictEqual(text.match(/<S /g)?.length, 3)
  })

  it("states the stream's MPD settings: its minBufferTime, minimumUpdatePeriod and ProgramInformation", () => {
    const mpd = {
      minBufferTime: 5,
      minimumUpdatePeriod: 6,
      programInformation: { title: "Sintel", source: "Blender", copyright: "CC-BY", moreInformationUrl: "https://durian.blender.org/", lang: "en" },
      baseUrls: [],
      dvb: null
    }
    const finished = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, mpd }))
    assert.include(finished, 'minBufferTime="PT5S"')
    const program = /<ProgramInformation[^>]*>/.exec(finished)![0]
    assert.include(program, 'lang="en"')
    assert.include(program, 'moreInformationURL="https://durian.blender.org/"')
    assert.match(finished, /<Title>Sintel<\/Title>[\s\S]*<Source>Blender<\/Source>[\s\S]*<Copyright>CC-BY<\/Copyright>/)
    const live = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, mpd }))
    assert.include(live, 'minimumUpdatePeriod="PT6S"')
    const ended = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: { ...edge, minimumUpdatePeriod: null }, mpd }))
    assert.notInclude(ended, "minimumUpdatePeriod", "an ended stream never updates")
    const derived = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
    assert.include(derived, 'minBufferTime="PT2S"')
    assert.notInclude(derived, "ProgramInformation")
  })

  it("offers a chunked SegmentTemplate that lists the segment still being written, fetchable a part early", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, lowLatency: { partTarget: 0.5 } }))
    assert.include(text, `type="dynamic"`)
    assert.include(text, `availabilityTimeOffset="1.5"`)
    assert.include(text, `availabilityTimeComplete="false"`)
    assert.include(text, `media="v0/$Number$.m4s"`)
    assert.notInclude(text, "<SegmentList")
    assert.include(text, `<S t="540000" d="180000"`)
    assert.strictEqual(text.match(/<S /g)?.length, 4)
  })

  it("names each Period's own init in a low-latency SegmentTemplate, as a normal-latency one does", () => {
    const segments = evenly(4).map((segment) => ({ ...segment, period: segment.n <= 2 ? { start: 0, offset: 0 } : { start: 4, offset: 4, init: 3 } }))
    const text = serializeManifest(manifestOf(indexOf(segments), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, lowLatency: { partTarget: 0.5 }, templated: true }))
    assert.deepStrictEqual([...text.matchAll(/initialization="([^"]+)"/g)].map(([, init]) => init), ["v0/init.mp4", "v0/init.3.mp4"])
  })

  it("lists the segment being written as long as the source says it will last, else as long as the last", () => {
    const listed = (lowLatency: LowLatency) => serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, lowLatency }))
    const stated = listed({ partTarget: 0.5, coming: new Map([["v0", 1]]) })
    assert.include(stated, `<S t="540000" d="90000"`)
    assert.include(stated, `availabilityTimeOffset="0.5"`)
    assert.include(listed({ partTarget: 0.5 }), `<S t="540000" d="180000"`)
  })

  it("ends a live stream where the edge says it ends, when it says", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: { ...edge, minimumUpdatePeriod: null, mediaPresentationDuration: 5 } }))
    assert.include(text, `mediaPresentationDuration="PT5S"`)
  })

  it("states the low-latency ServiceDescription only on a low-latency MPD", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, lowLatency: { partTarget: 0.5 } }))
    assert.match(text, /<ServiceDescription id="0">\s*<Latency target="5500" min="500"\/>\s*<PlaybackRate min="0.96" max="1.04"\/>\s*<\/ServiceDescription>/)
    assert.notInclude(serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge })), "ServiceDescription")
  })

  it("ends a live stream by stating its duration and never asking to be reloaded, still dynamic", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: { ...edge, minimumUpdatePeriod: null } }))
    assert.include(text, `type="dynamic"`)
    assert.include(text, `mediaPresentationDuration="PT6S"`)
    assert.notInclude(text, "minimumUpdatePeriod")
    assert.include(serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge })), `minimumUpdatePeriod="PT2S"`)
  })

  it("advises a presentation delay only when the edge states one", () => {
    const without = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge }))
    assert.notInclude(without, "suggestedPresentationDelay")
    const with_ = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: { ...edge, presentationDelay: 6 } }))
    assert.include(with_, "suggestedPresentationDelay")
  })

  it("carries each signalled scheme as one EventStream of 90 kHz events, the payload base64 as it arrived", () => {
    const events = [
      { scheme: "urn:scte:scte35:2013:bin", id: 7, start: 4, duration: 30, message: SPLICE },
      { scheme: "urn:scte:scte35:2013:bin", id: 8, start: 40, duration: 0, message: SPLICE },
      { scheme: "urn:mpeg:dash:event:2012", id: 9, start: 4, duration: 0, message: SPLICE }
    ]
    const text = serializeManifest(manifestOf(indexOf(evenly(3), events), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge }))
    assert.strictEqual(text.match(/<EventStream /g)?.length, 2)
    assert.include(text, `timescale="90000"`)
    assert.include(text, `presentationTime="360000"`)
    assert.include(text, `duration="2700000"`)
    assert.include(text, `contentEncoding="base64"`)
    assert.include(text, SPLICE)
    assert.strictEqual(text.match(/<Event /g)?.length, 3)
  })

  it("writes no EventStream for a stream that signalled nothing", () => {
    assert.notInclude(serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge })), "EventStream")
  })
})

describe("HLS media playlist", () => {
  it("dates the first segment, every discontinuity, and once the interval has passed", () => {
    const segments = evenly(5).map((segment) => segment.n === 2 ? { ...segment, discontinuity: true } : segment)
    const text = serializeManifest(mediaOf(indexOf(segments), "v0", { segments: "cmaf", live: { ...edge, programDateTimeInterval: 4 } }))
    const lines = text.split("\n")
    const dated = lines.filter((line) => line.startsWith("#EXT-X-PROGRAM-DATE-TIME"))
    assert.deepStrictEqual(dated.map((line) => line.split(":").slice(1).join(":")), [
      new Date(AST).toISOString(),
      new Date(AST + 2000).toISOString(),
      new Date(AST + 6000).toISOString()
    ])
    const at = (date: number) => lines.indexOf(`#EXT-X-PROGRAM-DATE-TIME:${new Date(date).toISOString()}`)
    assert.strictEqual(lines[at(AST) + 2], "1.m4s")
    assert.strictEqual(lines[at(AST + 2000) - 1], "#EXT-X-DISCONTINUITY")
    assert.strictEqual(lines[at(AST + 2000) + 2], "2.m4s")
    assert.notInclude(text, "#EXT-X-ENDLIST")
  })

  it("dates a VOD playlist written with an epoch once, at its first segment, and a window written with a target keeps it", () => {
    const vod = serializeManifest(mediaOf(indexOf(evenly(3)), "v0", { segments: "cmaf", epoch: AST }))
    assert.deepStrictEqual(vod.match(/#EXT-X-PROGRAM-DATE-TIME:.*/g), [`#EXT-X-PROGRAM-DATE-TIME:${new Date(AST).toISOString()}`])
    assert.include(vod, "#EXT-X-PLAYLIST-TYPE:VOD")
    const windowed = serializeManifest(mediaOf(indexOf(evenly(3)), "v0", { segments: "cmaf", live: edge, targetDuration: 6 }))
    assert.include(windowed, "#EXT-X-TARGETDURATION:6")
  })

  it("writes a live subtitle window from its first number, every segment dated, ended by the edge", () => {
    const track: SubtitleTrack = { format: "webvtt", cues: [], language: "eng", name: "English", kind: "subtitles", id: "t0", bandwidth: 1, segments: [{ n: 7, start: 12, duration: 2 }, { n: 8, start: 14, duration: 2 }] }
    const live = serializeManifest(subtitlePlaylistOf(track, SERVE_NAMING, { edge: { ...edge, programDateTimeInterval: 0 }, targetDuration: 4 }))
    assert.include(live, "#EXT-X-MEDIA-SEQUENCE:7")
    assert.include(live, "#EXT-X-TARGETDURATION:4")
    assert.deepStrictEqual(live.match(/#EXT-X-PROGRAM-DATE-TIME:.*/g), [AST + 12_000, AST + 14_000].map((at) => `#EXT-X-PROGRAM-DATE-TIME:${new Date(at).toISOString()}`))
    for (const finished of ["#EXT-X-ENDLIST", "#EXT-X-PLAYLIST-TYPE"]) assert.notInclude(live, finished)
    assert.include(serializeManifest(subtitlePlaylistOf(track, SERVE_NAMING, { edge: { ...edge, minimumUpdatePeriod: null }, targetDuration: 4 })), "#EXT-X-ENDLIST")
  })

  it("ends an ended live window with EXT-X-ENDLIST and keeps it a sliding window, not VOD", () => {
    const text = serializeManifest(mediaOf(indexOf(evenly(4)), "v0", { segments: "cmaf", live: { ...edge, minimumUpdatePeriod: null } }))
    assert.include(text, "#EXT-X-ENDLIST")
    assert.notInclude(text, "#EXT-X-PLAYLIST-TYPE")
    assert.notInclude(serializeManifest(mediaOf(indexOf(evenly(4)), "v0", { segments: "cmaf", live: edge })), "#EXT-X-ENDLIST")
  })

  it("states EXT-X-PLAYLIST-TYPE:EVENT on a live window that only grows, open or ended", () => {
    const event = { ...edge, playlistType: "event" as const }
    const open = serializeManifest(mediaOf(indexOf(evenly(4)), "v0", { segments: "cmaf", live: event }))
    assert.include(open, "#EXT-X-PLAYLIST-TYPE:EVENT")
    assert.notInclude(open, "#EXT-X-ENDLIST")
    assert.include(serializeManifest(mediaOf(indexOf(evenly(4)), "v0", { segments: "cmaf", live: { ...event, minimumUpdatePeriod: null } })), "#EXT-X-PLAYLIST-TYPE:EVENT")
    assert.include(serializeManifest(mediaOf(indexOf(evenly(4)), "v0", { segments: "cmaf", live: undefined })), "#EXT-X-PLAYLIST-TYPE:VOD")
  })

  it("dates only the first segment when no interval is stated", () => {
    const text = serializeManifest(mediaOf(indexOf(evenly(4)), "v0", { segments: "cmaf", live: edge }))
    assert.strictEqual(text.match(/#EXT-X-PROGRAM-DATE-TIME/g)?.length, 1)
  })

  it("declares the part target, holds back three of it, and hints the part being written", () => {
    const text = serializeManifest(mediaOf(indexOf(evenly(3)), "v0", { segments: "cmaf", live: edge, partial: partial() }))
    assert.include(text, "#EXT-X-VERSION:9")
    assert.include(text, "#EXT-X-PART-INF:PART-TARGET=0.500")
    assert.match(text, /#EXT-X-SERVER-CONTROL:[^\n]*CAN-BLOCK-RELOAD=YES/)
    assert.match(text, /#EXT-X-SERVER-CONTROL:[^\n]*PART-HOLD-BACK=1\.500/)
    assert.include(text, `#EXT-X-PART:DURATION=0.500,URI="4.m4s",BYTERANGE="1000@0",INDEPENDENT=YES`)
    assert.include(text, `#EXT-X-PART:DURATION=0.500,URI="4.m4s",BYTERANGE="1000@1000"`)
    assert.include(text, `#EXT-X-PRELOAD-HINT:TYPE=PART,URI="4.m4s",BYTERANGE-START=2000`)
  })

  it("keeps a complete segment's retained parts before the segment itself, and hints nothing when nothing is pending", () => {
    const text = serializeManifest(
      mediaOf(indexOf(evenly(3)), "v0", { segments: "cmaf", live: edge, partial: partial({ hint: null, retained: new Map([[3, partsOf(4)]]) }) })
    )
    assert.notInclude(text, "#EXT-X-PRELOAD-HINT")
    const lines = text.split("\n")
    const third = lines.indexOf("3.m4s")
    assert.isAbove(third, 0)
    assert.strictEqual(lines.slice(0, third).filter((line) => line.includes(`URI="3.m4s"`)).length, 4)
  })

  it("states the least EXT-X-VERSION its tags need (RFC 8216bis 8): 6 for EXT-X-MAP, with parts or without, and 3 for clear TS", () => {
    const versionOf = (manifest: Manifest) => /#EXT-X-VERSION:(\d+)/.exec(serializeManifest(versioned(manifest)))?.[1]
    assert.strictEqual(versionOf(mediaOf(indexOf(evenly(3)), "v0", { segments: "cmaf", live: edge, partial: partial({ parts: [], hint: null }) })), "6")
    assert.strictEqual(versionOf(mediaOf(indexOf(evenly(3)), "v0", { segments: "cmaf", live: edge })), "6")
    assert.strictEqual(versionOf(mediaOf(indexOf(evenly(3)), "v0", { segments: "ts", live: edge })), "3")
  })

  it("writes one EXT-X-DATERANGE per signal, as hex, and CUE=OUT only for one that lasts", () => {
    const events = [
      { scheme: "urn:scte:scte35:2013:bin", id: 7, start: 4, duration: 30, message: SPLICE },
      { scheme: "urn:scte:scte35:2013:bin", id: 8, start: 40, duration: 0, message: SPLICE }
    ]
    const text = serializeManifest(mediaOf(indexOf(evenly(3), events), "v0", { segments: "cmaf", live: edge }))
    assert.strictEqual(text.match(/#EXT-X-DATERANGE/g)?.length, 2)
    assert.include(text, `ID="7"`)
    assert.include(text, `START-DATE="${new Date(AST + 4000).toISOString()}"`)
    assert.include(text, "SCTE35-OUT=0xFC3020")
    assert.strictEqual(text.match(/CUE="?OUT/g)?.length, 1)
    assert.include(text, "PLANNED-DURATION=30")
  })

  it("announces a date range only for a SCTE-35 signal, and the other scheme stays in the MPD under its own schemeIdUri", () => {
    const ID3 = "https://aomedia.org/emsg/ID3"
    const events = [
      { scheme: "urn:scte:scte35:2013:bin", id: 7, start: 4, duration: 30, message: SPLICE },
      { scheme: ID3, id: 9, start: 6, duration: 30, message: SPLICE }
    ]
    const hls = serializeManifest(mediaOf(indexOf(evenly(3), events), "v0", { segments: "cmaf", live: edge }))
    assert.strictEqual(hls.match(/#EXT-X-DATERANGE/g)?.length, 1)
    assert.include(hls, `ID="7"`)
    assert.notInclude(hls, `ID="9"`)
    assert.strictEqual(hls.match(/CUE="?OUT/g)?.length, 1)
    const mpd = serializeManifest(manifestOf(indexOf(evenly(3), events), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge }))
    assert.include(mpd, `<EventStream schemeIdUri="${ID3}"`)
    assert.include(mpd, `<EventStream schemeIdUri="urn:scte:scte35:2013:bin"`)
  })

  it("skips a signal whose payload does not decode and still writes the rest", () => {
    const events = [
      { scheme: "urn:scte:scte35:2013:bin", id: 7, start: 4, duration: 30, message: "not base64 !!" },
      { scheme: "urn:scte:scte35:2013:bin", id: 8, start: 40, duration: 30, message: SPLICE }
    ]
    const text = serializeManifest(mediaOf(indexOf(evenly(3), events), "v0", { segments: "cmaf", live: edge }))
    assert.strictEqual(text.match(/#EXT-X-DATERANGE/g)?.length, 1)
    assert.include(text, `ID="8"`)
    assert.notInclude(text, `ID="7"`)
  })

  it("dates a finished stream's date range from 1970, which has no wall clock to date one by", () => {
    const events = [{ scheme: "urn:scte:scte35:2013:bin", id: 7, start: 4, duration: 30, message: SPLICE }]
    const text = serializeManifest(mediaOf(indexOf(evenly(3), events), "v0", { segments: "cmaf" }))
    assert.include(text, `#EXT-X-DATERANGE:ID="7",START-DATE="1970-01-01T00:00:04.000Z"`)
    assert.include(text, "#EXT-X-ENDLIST")
    assert.include(text, "#EXT-X-PLAYLIST-TYPE:VOD")
  })
})

it("never lists a segment longer than the target duration it declares", () => {
  const uneven: SegmentIndex = {
    stream: "t",
    renditions: [{
      id: "v0",
      kind: "video",
      trackId: 1,
      timescale: 1000,
      init: { _tag: "InFile", begin: 0, end: 99 },
      codecs: "avc1.64001f",
      bandwidth: 1000,
      width: 1280,
      height: 720,
      language: null,
      segments: [
        { n: 1, start: 0, duration: 6.4, decodeTime: 0, location: { _tag: "InFile", begin: 100, end: 199 } },
        { n: 2, start: 6.4, duration: 5.9, decodeTime: 6400, location: { _tag: "InFile", begin: 200, end: 299 } }
      ]
    }]
  }
  const text = serializeManifest(mediaOf(uneven, "v0", { segments: "cmaf" }))
  const target = Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)![1])
  const listed = [...text.matchAll(/#EXTINF:([\d.]+)/g)].map(([, each]) => Number(each))
  assert.isNotEmpty(listed)
  for (const duration of listed) assert.isAtMost(Math.round(duration), target, `RFC 8216bis 4.4.3.1: ${duration} rounds above TARGETDURATION ${target}`)
  assert.strictEqual(target, 6, "the longest segment, 6.4 s, rounded to the nearest integer")
})

/**
 * Content steering publishes one manifest naming every CDN the same media is reachable from. The
 * claims are the ones a player depends on: that it can find the steering server, that it knows which
 * pathway to use before the server responds, and that a variant it switches to is the one it was on.
 */
describe("content steering", () => {
  const STEERING = {
    serverUri: "https://steer.example/s",
    pathways: [{ id: "cdn-a", baseUrl: "https://a.example/" }, { id: "cdn-b", baseUrl: "https://b.example/" }]
  }

  it("names the server and the pathway to start on, in HLS", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, steering: STEERING }))
    assert.include(text, `#EXT-X-CONTENT-STEERING:SERVER-URI="https://steer.example/s"`)
    assert.include(text, `PATHWAY-ID="cdn-a"`, "the first pathway is what a client uses before the server responds")
  })

  // Each URI keeps the manifest's directory, since a pathway's base is another CDN's root; leaving it out 404d in a browser.
  it("publishes each rendition once per pathway in HLS, under that pathway's URLs", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, steering: STEERING, under: "movie-7/" }))
    const uris = text.split("\n").filter((line) => line !== "" && !line.startsWith("#"))
    assert.deepStrictEqual(uris, ["https://a.example/movie-7/v0/index.m3u8", "https://b.example/movie-7/v0/index.m3u8"])
    assert.strictEqual(text.match(/STABLE-VARIANT-ID="v0"/g)?.length, 2, "both copies are the same variant")
    assert.strictEqual(text.match(/PATHWAY-ID="cdn-[ab]"/g)?.length, 3, "one per variant, plus the steering tag")
  })

  it("writes ContentSteering and a BaseURL per pathway in DASH", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, steering: STEERING, under: "movie-7/" }))
    assert.include(text, "<ContentSteering")
    assert.include(text, 'defaultServiceLocation="cdn-a"')
    assert.include(text, '<BaseURL serviceLocation="cdn-a">https://a.example/movie-7/</BaseURL>')
    assert.include(text, '<BaseURL serviceLocation="cdn-b">https://b.example/movie-7/</BaseURL>')
    assert.include(text, "<SegmentList", "segment references stay relative, so they resolve under whichever base won")
    assert.notInclude(text, "https://a.example/v0/0.m4s", "a reference rewritten per pathway could not be steered")
  })

  it("writes no BaseURL for a pathway serving this origin's own URLs", () => {
    const own = { serverUri: "https://steer.example/s", pathways: [{ id: "origin", baseUrl: "" }, ...STEERING.pathways.slice(1)] }
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, steering: own }))
    assert.strictEqual(text.match(/<BaseURL/g)?.length, 1)
    assert.include(text, 'defaultServiceLocation="origin"')
  })

  it("leaves a manifest with no steering byte for byte what it was", () => {
    for (const format of ["hls", "dash"] as const) {
      const without = serializeManifest(manifestOf(indexOf(evenly(3)), format, { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
      assert.notInclude(without, "STEERING")
      assert.notInclude(without, "ContentSteering")
      assert.notInclude(without, "BaseURL")
    }
  })
})

/**
 * Trick play: the thumbnails a player draws while scrubbing, packed as a grid into one sheet.
 *
 * Nothing here is probed. A sheet is a JPEG, so there is no layout in it for the origin to read; the
 * host states the grid and the origin announces exactly what it was told.
 */
describe("thumbnail tiles", () => {
  const SPEC: ThumbnailSpec = {
    id: "thumbs",
    tile: { width: 160, height: 90 },
    layout: { columns: 5, rows: 2 },
    secondsPerTile: 2,
    contentType: "image/jpeg",
    bandwidth: 12_000,
    sheet: (n) => `https://sheets.example/${n}.jpg`
  }
  const published = { spec: SPEC, window: { first: 1, last: 3, start: 0, end: 60, from: 0 } }
  const thirteenTiles = { spec: SPEC, window: { first: 1, last: 2, start: 0, end: 26, from: 0 } }
  const extinfsOf = (text: string) => text.split("\n").filter((line) => line.startsWith("#EXTINF:"))
  const imageSetOf = (text: string) => /<AdaptationSet[^>]*contentType="image"[\s\S]*?<\/AdaptationSet>/.exec(text)![0]

  it("announces the track in the HLS master, stating one tile as the resolution", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, thumbnails: [published] }))
    assert.include(text, "#EXT-X-IMAGE-STREAM-INF:")
    assert.include(text, 'RESOLUTION=160x90', "RESOLUTION on an image stream is one tile, not the sheet")
    assert.include(text, 'URI="thumbs/index.m3u8"')
    assert.include(text, 'CODECS="jpeg"')
  })

  // 5 across x 2 down x 2 s per tile: one sheet covers twenty seconds.
  it("writes an image media playlist whose segments are sheets carrying the grid", () => {
    const text = serializeManifest(thumbnailPlaylistOf(SPEC, published.window, false, SERVE_NAMING))
    assert.include(text, "#EXT-X-IMAGES-ONLY", "what tells a player these are not media to decode")
    assert.include(text, "#EXT-X-TILES:RESOLUTION=160x90,LAYOUT=5x2,DURATION=2")
    assert.deepStrictEqual(text.split("\n").filter((line) => line.endsWith(".jpg")), ["1.jpg", "2.jpg", "3.jpg"])
    assert.include(text, "#EXTINF:20")
    assert.include(text, "#EXT-X-TARGETDURATION:20")
  })

  /** Image Media Playlist for HLS 0.4: the last EXTINF runs to the end of the presentation, and the grid stays the sheet's. */
  it("lists a partial last sheet for the seconds it covers, its grid and tile duration unchanged", () => {
    const text = serializeManifest(thumbnailPlaylistOf(SPEC, thirteenTiles.window, false, SERVE_NAMING))
    assert.deepStrictEqual(extinfsOf(text), ["#EXTINF:20.000,", "#EXTINF:6.000,"], "thirteen 2 s tiles: one whole sheet, then three tiles")
    assert.strictEqual(text.split("#EXT-X-TILES:RESOLUTION=160x90,LAYOUT=5x2,DURATION=2").length, 3)
  })

  it("lists every sheet whole when the duration is an exact multiple", () => {
    assert.deepStrictEqual(extinfsOf(serializeManifest(thumbnailPlaylistOf(SPEC, published.window, false, SERVE_NAMING))), ["#EXTINF:20.000,", "#EXTINF:20.000,", "#EXTINF:20.000,"])
  })

  /**
   * DASH-IF IOP 4.3 6.2.6: a tile's thumbnails last its duration over the grid, and the last tile in a Period may hold
   * thumbnails past its end, so a partial sheet keeps the whole sheet's duration and the Period end cuts it.
   */
  it("addresses sheets by a $Number$ template whose every tile, the partial last one too, lasts the whole grid", () => {
    const set = imageSetOf(serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, thumbnails: [thirteenTiles] })))
    assert.include(set, 'media="thumbs/$Number$.jpg"')
    assert.include(set, 'timescale="1000"')
    assert.include(set, '<S t="0" d="20000" r="1"/>')
    assert.notInclude(set, "SegmentList")
  })

  it("starts the template's timeline at the first sheet a window still holds", () => {
    const set = imageSetOf(serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, thumbnails: [{ spec: SPEC, window: { first: 2, last: 4, start: 0, end: 80, from: 20 } }] })))
    assert.include(set, 'startNumber="2"')
    assert.include(set, '<S t="20000" d="20000" r="2"/>')
  })

  it("writes a DASH image AdaptationSet whose Representation states the grid as essential", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, thumbnails: [published] }))
    assert.include(text, 'contentType="image"')
    assert.include(text, 'mimeType="image/jpeg"')
    assert.include(text, 'schemeIdUri="http://dashif.org/guidelines/thumbnail_tile"')
    assert.include(text, 'value="5x2"')
    assert.include(text, 'width="800" height="180"')
    assert.include(imageSetOf(text), '<S t="0" d="20000" r="2"/>')
  })

  it("spans the video, first frame to last, not an audio track around it", () => {
    const video = indexOf(evenly(3).map((segment) => ({ ...segment, start: segment.start + 0.08 })))
    const withAudio = { ...video, renditions: [...video.renditions, { ...video.renditions[0]!, id: "a0", kind: "audio" as const, segments: [{ ...video.renditions[0]!.segments[0]!, start: 0, duration: 6.2 }] }] }
    assert.deepStrictEqual(videoSpanOf(withAudio), { start: 0.08, end: 6.08 })
    assert.isNull(videoSpanOf({ ...video, renditions: withAudio.renditions.slice(1) }), "no video, no sheets")
  })

  /** A video whose first frame is at 0.08 s, as a CMAF track with a composition offset has it: 12 half-second tiles. */
  it("times sheets from the video's first frame, in the HLS playlist and on the DASH timeline", () => {
    const late = { ...SPEC, secondsPerTile: 0.5 }
    const window = { first: 1, last: 2, start: 0.08, end: 6.08, from: 0.08 }
    const hls = serializeManifest(thumbnailPlaylistOf(late, window, false, SERVE_NAMING))
    assert.deepStrictEqual(extinfsOf(hls), ["#EXTINF:5.000,", "#EXTINF:1.000,"], "the playlist starts where the video's does")
    const set = imageSetOf(serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, thumbnails: [{ spec: late, window }] })))
    assert.include(set, '<S t="80" d="5000" r="1"/>')
  })

  it("announces nothing for a stream with no trick-play track", () => {
    for (const format of ["hls", "dash"] as const) {
      const text = serializeManifest(manifestOf(indexOf(evenly(3)), format, { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
      assert.notInclude(text, "IMAGE-STREAM-INF")
      assert.notInclude(text, "thumbnail_tile")
      assert.notInclude(text, 'contentType="image"')
    }
  })
})

describe("a rendition listing no segment", () => {
  it("states no media sequence and no start number, numbering nothing it does not list", () => {
    const hls = serializeManifest(mediaOf(indexOf([]), "v0", { segments: "cmaf", live: edge }))
    assert.notInclude(hls, "#EXT-X-MEDIA-SEQUENCE")
    const dash = serializeManifest(manifestOf(indexOf([]), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, lowLatency: { partTarget: 0.5 } }))
    assert.notInclude(dash, "startNumber")
    assert.include(dash, `<Latency target="1500" min="500"/>`)
    assert.notInclude(serializeManifest(manifestOf(indexOf([]), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING })), "startNumber")
  })
})

const withAudio = (index: SegmentIndex): SegmentIndex => ({
  ...index,
  renditions: [...index.renditions, {
    ...index.renditions[0]!,
    id: "a0",
    kind: "audio",
    timescale: 48_000,
    codecs: "mp4a.40.2",
    bandwidth: 128_000,
    width: null,
    height: null,
    channels: 2,
    sampleRate: 48_000,
    segments: index.renditions[0]!.segments.map((segment) => ({ ...segment, decodeTime: segment.start * 48_000 }))
  }]
})

describe("DVB-DASH", () => {
  it("states the DVB-DASH profiles and addresses segments by template (ETSI TS 103 285 4.1, 4.2)", () => {
    const text = serializeManifest(manifestOf(withAudio(indexOf(evenly(3))), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, dashProfile: "dvb-dash" }))
    assert.include(text, `profiles="urn:dvb:dash:profile:dvb-dash:2014,urn:dvb:dash:profile:dvb-dash:isoff-ext-live:2014"`)
    assert.include(text, `media="v0/$Number$.m4s"`)
    assert.notInclude(text, "<SegmentList")
    assert.notInclude(serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING })), "dvb-dash")
  })

  it("states HbbTV 1.5's live profile over templated, aligned AdaptationSets (ETSI TS 102 796 E.2.1)", () => {
    const text = serializeManifest(manifestOf(withAudio(indexOf(evenly(3))), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, dashProfile: "hbbtv-1.5" }))
    assert.include(text, `profiles="urn:hbbtv:dash:profile:isoff-live:2012"`)
    assert.include(text, `media="v0/$Number$.m4s"`)
    assert.notInclude(text, "<SegmentList")
    assert.notInclude(text, "dvb-dash")
    assert.strictEqual(text.match(/segmentAlignment="true"/g)?.length, 2)
  })

  it("aligns every video and audio AdaptationSet, sizes the video one, and gives each a Role (4.5, 6.1.2)", () => {
    const text = serializeManifest(manifestOf(withAudio(indexOf(evenly(3))), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, dashProfile: "dvb-dash" }))
    const sets = text.match(/<AdaptationSet [^>]*>/g) ?? []
    assert.strictEqual(sets.length, 2)
    for (const set of sets) {
      assert.include(set, `segmentAlignment="true"`)
      assert.include(set, `startWithSAP="1"`)
    }
    assert.include(sets[0], `maxWidth="1280"`)
    assert.include(sets[0], `maxHeight="720"`)
    assert.strictEqual(text.match(/<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"\/>/g)?.length, 2)
  })
})

describe("UTCTiming", () => {
  it("states the clock a live MPD's player reads, by the method and URI the stream names", () => {
    const at = (utcTiming: NonNullable<LiveEdge["utcTiming"]>) => serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: { ...edge, utcTiming } }))
    assert.include(at({ method: "http-xsdate", uri: "https://time.example/now" }), `<UTCTiming schemeIdUri="urn:mpeg:dash:utc:http-xsdate:2014" value="https://time.example/now"/>`)
    assert.include(at({ method: "http-head", uri: "https://time.example/" }), `schemeIdUri="urn:mpeg:dash:utc:http-head:2014"`)
    assert.include(at({ method: "http-iso", uri: "https://time.example/" }), `schemeIdUri="urn:mpeg:dash:utc:http-iso:2014"`)
    assert.notInclude(serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge })), "UTCTiming")
  })
})

describe("EXT-X-START", () => {
  it("states the stream's start tag in its master and every media playlist, and none without one", () => {
    const start = { timeOffset: -12, precise: true }
    assert.include(serializeManifest(mediaOf(indexOf(evenly(3)), "v0", { start })), "#EXT-X-START:TIME-OFFSET=-12.000,PRECISE=YES")
    assert.include(serializeManifest(manifestOf(indexOf(evenly(3)), "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, start })), "#EXT-X-START:TIME-OFFSET=-12.000,PRECISE=YES")
    assert.notInclude(serializeManifest(mediaOf(indexOf(evenly(3)), "v0")), "EXT-X-START")
    assert.notInclude(serializeManifest(manifestOf(indexOf(evenly(3)), "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING })), "EXT-X-START")
  })
})

describe("Compactness", () => {
  const ladder = (index: SegmentIndex): SegmentIndex => ({ ...index, renditions: [...index.renditions, { ...index.renditions[0]!, id: "v1", bandwidth: 500_000, width: 640, height: 360 }] })

  it("states one SegmentTemplate per AdaptationSet whose Representations agree, naming each by $RepresentationID$", () => {
    const text = serializeManifest(manifestOf(ladder(indexOf(evenly(3))), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, templated: true, compactness: "standard" }))
    assert.strictEqual(text.match(/<SegmentTemplate/g)?.length, 1)
    assert.match(text, /<AdaptationSet [^>]*>\s*<SegmentTemplate media="\$RepresentationID\$\/\$Number\$\.m4s" initialization="\$RepresentationID\$\/init\.mp4"/)
    assert.match(text, /<Representation id="v1"[^>]*\/>/)
  })

  it("keeps each Representation's own template where they differ, and one per Representation without it", () => {
    const index = ladder(indexOf(evenly(3)))
    const apart = { ...index, renditions: [index.renditions[0]!, { ...index.renditions[1]!, timescale: 48_000 }] }
    assert.strictEqual(serializeManifest(manifestOf(apart, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, templated: true, compactness: "standard" })).match(/<SegmentTemplate/g)?.length, 2)
    assert.strictEqual(serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, templated: true })).match(/<SegmentTemplate/g)?.length, 2)
  })
})

describe("Irdeto", () => {
  it("signals Irdeto by its system id in the MPD, carrying the PSSH its key server answered", () => {
    const kid = new Uint8Array(16).fill(1)
    const pssh = new Uint8Array([0, 0, 0, 32, 112, 115, 115, 104, 0, 0, 0, 0, ...new Uint8Array(16), 0, 0, 0, 0])
    const local = staticProtection({ scheme: "cenc", kid, key: new Uint8Array(16), systems: ["widevine", "irdeto"] })
    const protection = { ...local, systems: local.systems.map((system) => (system.uuid === IRDETO_SYSTEM_ID ? { ...system, pssh } : system)) }
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, protection }))
    assert.match(text, new RegExp(`<ContentProtection schemeIdUri="urn:uuid:${IRDETO_SYSTEM_ID}">\\s*<cenc:pssh>${Buffer.from(pssh).toString("base64")}</cenc:pssh>`))
  })
})

describe("the AVAILS period trigger", () => {
  const avail = (id: number, start: number, seconds: number) => ({
    scheme: "urn:scte:scte35:2013:bin",
    id,
    start,
    duration: seconds,
    message: base64Of(encodeCue({ command: "splice_insert", id, out: true, pts: null, duration: ticks(seconds) }, {}))
  })
  const periodsOf = (text: string) => [...text.matchAll(/<Period id="([^"]*)" start="([^"]*)"/g)].map(([, id, start]) => [id, start])

  it("opens a Period where each avail starts and where it ends, at the segments there, with no ad inserted", () => {
    const index = indexOf(evenly(6), [avail(7, 3.9, 4)])
    const text = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, periodTriggers: ["avails"] }))
    assert.deepStrictEqual(periodsOf(text), [["0", "PT0S"], ["4000", "PT4S"], ["8000", "PT8S"]])
    assert.notInclude(text, "-ad")
    assert.strictEqual(text.match(/<S /g)?.length, 6, "every segment listed once")
    assert.lengthOf(periodsOf(serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge }))), 1)
  })

  it("opens none for a signal the markers do not take", () => {
    const index = indexOf(evenly(6), [avail(7, 4, 4)])
    const text = serializeManifest(manifestOf(index, "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, live: edge, periodTriggers: ["avails"], markers: { ...AD_MARKERS, signals: () => false } }))
    assert.lengthOf(periodsOf(text), 1)
  })
})

describe("DrmSignaling", () => {
  const protection = staticProtection({ scheme: "cenc", kid: new Uint8Array(16).fill(1), key: new Uint8Array(16), systems: ["widevine", "playready"] })
  const signalled = (drmSignaling: "individual" | "referenced") =>
    serializeManifest(manifestOf(withAudio(indexOf(evenly(3))), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, protection, drmSignaling }))

  it("declares each system's pssh once on the Period under an @refId, every AdaptationSet naming it by @ref (ISO/IEC 23009-1 5.8.4.1)", () => {
    const text = signalled("referenced")
    const [period, ...sets] = text.split("<AdaptationSet ")
    assert.strictEqual(text.match(/<cenc:pssh>/g)?.length, 2)
    assert.match(period!, /<Period[^>]*>[\s\S]*<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" refId="cp0">\s*<cenc:pssh>/)
    assert.match(period!, /<ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95" refId="cp1">/)
    assert.lengthOf(sets, 2)
    for (const set of sets) {
      assert.include(set, `<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" ref="cp0"/>`)
      assert.include(set, `<ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95" ref="cp1"/>`)
      assert.notInclude(set, "refId=")
      assert.match(set, /<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="[^"]+"\/>/, "the mp4protection descriptor stays whole")
    }
  })

  it("states every ContentProtection whole by default", () => {
    const text = signalled("individual")
    assert.strictEqual(text.match(/<cenc:pssh>/g)?.length, 4)
    assert.notInclude(text, "refId=")
    assert.notInclude(text, " ref=")
  })
})

describe("DVB settings", () => {
  const settings = { minBufferTime: null, minimumUpdatePeriod: null, programInformation: null }
  const track: SubtitleTrack = { format: "webvtt", cues: [], language: "eng", name: "English", kind: "subtitles", id: "t0", bandwidth: 1, segments: [{ n: 1, start: 0, duration: 2 }] }

  it("states each BaseURL with its dvb:priority and dvb:weight, and DVBErrors reporting (ETSI TS 103 285 10.8.2.1, 10.12.3)", () => {
    const mpd = {
      ...settings,
      baseUrls: [
        { url: "https://a.example/", serviceLocation: "a", dvbPriority: 1, dvbWeight: 10 },
        { url: "https://b.example/", serviceLocation: null, dvbPriority: 2, dvbWeight: null }
      ],
      dvb: { fontDownload: null, errorMetrics: [{ reportingUrl: "https://report.example/dvb", probability: 50 }, { reportingUrl: "https://all.example/", probability: null }] }
    }
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, dashProfile: "dvb-dash", mpd }))
    assert.include(text, `xmlns:dvb="urn:dvb:dash-extensions:2014-1"`)
    assert.include(text, `<BaseURL serviceLocation="a" dvb:priority="1" dvb:weight="10">https://a.example/</BaseURL>`)
    assert.include(text, `<BaseURL dvb:priority="2">https://b.example/</BaseURL>`)
    assert.match(text, /<Metrics metrics="DVBErrors">\s*<Reporting schemeIdUri="urn:dvb:dash:reporting:2014" value="1" dvb:reportingUrl="https:\/\/report.example\/dvb" dvb:probability="50"\/>\s*<Reporting schemeIdUri="urn:dvb:dash:reporting:2014" value="1" dvb:reportingUrl="https:\/\/all.example\/"\/>/)
  })

  it("states the font download on every subtitle AdaptationSet and nowhere else (7.2.1)", () => {
    const fontDownload = { url: "https://fonts.example/tiresias.woff", fontFamily: "Tiresias", mimeType: "application/font-woff" as const }
    const written = manifestOf(withAudio(indexOf(evenly(3))), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, subtitles: [track], dashProfile: "dvb-dash", mpd: { ...settings, baseUrls: [], dvb: { fontDownload, errorMetrics: [] } } })
    assert(written.format === "dash")
    const sets = written.mpd.periods[0]!.adaptationSets
    assert.deepStrictEqual(sets.find(({ contentType }) => contentType === "text")!.supplementalProperties, [{
      schemeIdUri: "urn:dvb:dash:fontdownload:2014",
      value: "1",
      id: null,
      foreignAttributes: { "dvb:url": fontDownload.url, "dvb:fontFamily": "Tiresias", "dvb:mimeType": "application/font-woff" }
    }])
    for (const set of sets.filter(({ contentType }) => contentType !== "text")) assert.notInclude(JSON.stringify(set.supplementalProperties), "fontdownload")
    const text = serializeManifest(written)
    assert.include(text, `xmlns:dvb="urn:dvb:dash-extensions:2014-1"`)
    assert.include(text, `<SupplementalProperty schemeIdUri="urn:dvb:dash:fontdownload:2014" value="1" dvb:url="https://fonts.example/tiresias.woff" dvb:fontFamily="Tiresias" dvb:mimeType="application/font-woff"/>`)
    assert.strictEqual(text.match(/fontdownload/g)?.length, 1)
  })

  it("states no BaseURL, Metrics or font download without them", () => {
    const text = serializeManifest(manifestOf(indexOf(evenly(3)), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, subtitles: [track], dashProfile: "dvb-dash" }))
    assert.notInclude(text, "<BaseURL")
    assert.notInclude(text, "<Metrics")
    assert.notInclude(text, "fontdownload")
  })
})

describe("audio description", () => {
  const described = (index: SegmentIndex): SegmentIndex => {
    const main = withAudio(index)
    return { ...main, renditions: [...main.renditions, { ...main.renditions[1]!, id: "a1", describesVideo: true }] }
  }

  it("states describes-video on its EXT-X-MEDIA, never the group's default", () => {
    const master = serializeManifest(manifestOf(described(indexOf(evenly(3))), "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING }))
    assert.match(master, /#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a1",[^\n]*DEFAULT=NO,[^\n]*CHARACTERISTICS="public.accessibility.describes-video"/)
    assert.match(master, /NAME="a0",[^\n]*DEFAULT=YES/)
    assert.strictEqual(master.match(/CHARACTERISTICS/g)?.length, 1)
  })

  it("is an AdaptationSet of its own in the description Role with AudioPurposeCS 1, and alternate under DVB-DASH (ETSI TS 103 285 6.1.2)", () => {
    const sets = (dashProfile: "dvb-dash" | undefined) =>
      serializeManifest(manifestOf(described(indexOf(evenly(3))), "dash", { ...PLAIN_MANIFEST, naming: SERVE_NAMING, dashProfile })).split("<AdaptationSet ").slice(1)
    const [, main, description] = sets(undefined)
    assert.include(description, `id="audio-description"`)
    assert.include(description, `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="description"/>`)
    assert.include(description, `<Accessibility schemeIdUri="urn:tva:metadata:cs:AudioPurposeCS:2007" value="1"/>`)
    assert.notInclude(main, "Accessibility")
    const [, dvbMain, dvbDescription] = sets("dvb-dash")
    assert.include(dvbMain, `value="main"`)
    assert.include(dvbDescription, `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="alternate"/>`)
    assert.include(dvbDescription, `<Accessibility schemeIdUri="urn:tva:metadata:cs:AudioPurposeCS:2007" value="1"/>`)
  })
})

describe("a stereo rendition's REQ-VIDEO-LAYOUT", () => {
  const layoutOf = (projection: VexuProjection | undefined) => {
    const index = indexOf(evenly(3))
    const stereo = { ...index, renditions: index.renditions.map((rendition) => ({ ...rendition, views: 2, projection })) }
    return /REQ-VIDEO-LAYOUT="([^"]*)"/.exec(serializeManifest(manifestOf(stereo, "hls", { ...PLAIN_MANIFEST, naming: SERVE_NAMING })))?.[1]
  }

  it("joins the projection's specifier to CH-STEREO in one entry, and leaves rectilinear, the default, unstated", () => {
    assert.strictEqual(layoutOf(undefined), "CH-STEREO")
    assert.strictEqual(layoutOf("rect"), "CH-STEREO")
    assert.strictEqual(layoutOf("equi"), "CH-STEREO/PROJ-EQUI")
    assert.strictEqual(layoutOf("hequ"), "CH-STEREO/PROJ-HEQU")
    assert.strictEqual(layoutOf("prim"), "CH-STEREO/PROJ-PRIM")
    assert.strictEqual(layoutOf("fish"), "CH-STEREO")
  })
})
