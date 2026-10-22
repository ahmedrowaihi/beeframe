import { base64Of, bytesOfHex } from "beeframe/base/Bytes"
import { encodeCue, ticks } from "beeframe/scte35"
import { type BreakRequest, NO_BREAKS } from "./Breaks.ts"
import { createDecipheriv } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { testClock } from "beeframe/gen/Testing"
import { segmentsOf } from "mediabunny"
import { sequenceIvOf, staticProtection } from "beeframe/packager/drm/Domain"
import { SERVE_DEFAULTS, type ServeOptions, serve as serveOver } from "./Serve.ts"
import { FILE_DEFAULTS, fixture as fixtureUrl, type Origin, responseOf } from "./fixtures/Served.ts"
import { ran } from "beeframe/gen/Testing"
import { PLAYOUT_DEFAULTS, playoutOf } from "./Playout.ts"
import { LIVE_MANIFESTS, type Stream, type StreamRule, streamsOf } from "./Stream.ts"
import { ttmlInitOf, ttmlOf } from "./Subtitles.ts"

const fixture = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", name)))

/** Real CMAF, cut as an upstream packager would publish it: an init and one file per segment. */
const VIDEO = fixture("cmaf-video-nosidx.mp4")
const cut = segmentsOf(VIDEO)
const VIDEO_INIT = VIDEO.slice(0, cut.init!.size)
const VIDEO_SEGMENTS = cut.segments.map(({ offset, size }) => VIDEO.slice(offset, offset + size))

/** The audio stays one file, addressed by byte range. */
const AUDIO = fixture("cmaf-audio-sidx.mp4")
const audioCut = segmentsOf(AUDIO)
const AUDIO_INIT_END = audioCut.init!.size - 1
const AUDIO_RANGES = audioCut.segments.map(({ offset, size }) => [offset, offset + size - 1] as const)

const LIBRARY = "https://library.example/out/movie/"
const MASTER = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Arabic",LANGUAGE="ar",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=300000,CODECS="avc1.64000b,mp4a.40.2",RESOLUTION=160x90,AUDIO="aud"
video/index.m3u8
`

const videoPlaylist = (count: number, ended: boolean) =>
  [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:1",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z",
    ...VIDEO_SEGMENTS.slice(0, count).flatMap((_, at) => ["#EXTINF:2.000,", `seg${at + 1}.m4s`]),
    ...(ended ? ["#EXT-X-ENDLIST"] : []),
    ""
  ].join("\n")

const AUDIO_PLAYLIST = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  "#EXT-X-TARGETDURATION:3",
  "#EXT-X-MEDIA-SEQUENCE:1",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  `#EXT-X-MAP:URI="all.mp4",BYTERANGE="${AUDIO_INIT_END + 1}@0"`,
  ...AUDIO_RANGES.flatMap(([begin, end]) => ["#EXTINF:2.043,", `#EXT-X-BYTERANGE:${end - begin + 1}@${begin}`, "all.mp4"]),
  "#EXT-X-ENDLIST",
  ""
].join("\n")

const MPD = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT6S" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period>
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true">
      <SegmentTemplate timescale="12800" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s" startNumber="1">
        <SegmentTimeline><S t="0" d="25600" r="2"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="avc" codecs="avc1.64000b" bandwidth="250000" width="160" height="90"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="ar">
      <Representation id="aac" codecs="mp4a.40.2" bandwidth="64000">
        <SegmentList timescale="22050" duration="45056">
          <Initialization sourceURL="aac/all.mp4" range="0-${AUDIO_INIT_END}"/>
${AUDIO_RANGES.map(([begin, end]) => `          <SegmentURL media="aac/all.mp4" mediaRange="${begin}-${end}"/>`).join("\n")}
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
`

type Library = Map<string, Uint8Array>

const encoded = (text: string) => new TextEncoder().encode(text)

/** The library every upstream here is read from; `A/` beside it is watermarking variant A's copy. */
const libraryOf = (): Library => {
  const files: Library = new Map()
  for (const at of ["", "A/"]) {
    files.set(`${LIBRARY}${at}master.m3u8`, encoded(MASTER))
    files.set(`${LIBRARY}${at}video/index.m3u8`, encoded(videoPlaylist(3, true)))
    files.set(`${LIBRARY}${at}video/init.mp4`, VIDEO_INIT)
    VIDEO_SEGMENTS.forEach((bytes, index) => files.set(`${LIBRARY}${at}video/seg${index + 1}.m4s`, bytes))
    files.set(`${LIBRARY}${at}audio/index.m3u8`, encoded(AUDIO_PLAYLIST))
    files.set(`${LIBRARY}${at}audio/all.mp4`, AUDIO)
  }
  files.set(`${LIBRARY}dash/manifest.mpd`, encoded(MPD))
  files.set(`${LIBRARY}dash/avc/init.mp4`, VIDEO_INIT)
  VIDEO_SEGMENTS.forEach((bytes, index) => files.set(`${LIBRARY}dash/avc/${index + 1}.m4s`, bytes))
  files.set(`${LIBRARY}dash/aac/all.mp4`, AUDIO)
  return files
}

/** A fetch over the library that honours `Range` and records every URL it is requested. */
const fetchOver = (files: Library, reads: Array<string>) => (request: Request) => {
  reads.push(request.url)
  const held = files.get(request.url)
  if (held === undefined) return Promise.resolve(new Response(null, { status: 404 }))
  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "")
  if (range === null) return Promise.resolve(new Response(held.slice()))
  const [begin, end] = [Number(range[1]), Math.min(Number(range[2]), held.length - 1)]
  return Promise.resolve(new Response(held.slice(begin, end + 1), { status: 206, headers: { "content-range": `bytes ${begin}-${end}/${held.length}` } }))
}

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const cenc = staticProtection({ scheme: "cenc", kid, key, systems: ["clearkey"] })

type Stated = Omit<Stream, "source">

/** `movie` is the HLS upstream, `dash` the DASH one, each with what the deployment states for it; variant `A` reads its own copy. */
const originWith = (stated: Stated, files: Library = libraryOf(), reads: Array<string> = [], overrides: Partial<ServeOptions> = {}, readsFrom: ReadonlyArray<string> = []) => {
  const rule: StreamRule = ({ name, variant }) => {
    const under = variant === "" ? LIBRARY : `${LIBRARY}${variant}/`
    if (name === "movie") return { source: { upstream: `${under}master.m3u8`, readsFrom }, ...stated }
    if (name === "dash" && variant === "") return { source: { upstream: `${LIBRARY}dash/manifest.mpd`, readsFrom }, ...stated }
    return undefined
  }
  return serveOver({ ...SERVE_DEFAULTS, fetch: fetchOver(files, reads), ...overrides, streamOf: rule })
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const serve = (origin: Origin, path: string, name = "movie") => responseOf(origin, name, path)

const served = async (origin: Origin, path: string, name = "movie") => {
  const response = await serve(origin, path, name)
  assert.strictEqual(response.status, 200, `${path}: ${text(response.body)}`)
  return response.body
}

const carries = (bytes: Uint8Array, fourcc: string) => Buffer.from(bytes).includes(fourcc)

describe("an upstream's HLS, read as a source", () => {
  it("is served as this origin's own HLS and DASH, its tracks described from their inits and its bytes fetched where the upstream lists them", async () => {
    const origin = originWith({})
    const master = text(await served(origin, "master.m3u8"))
    assert.include(master, "v0/index.m3u8")
    assert.include(master, "a0/index.m3u8")
    assert.include(master, 'CODECS="avc1.64000b,mp4a.40.2"')
    assert.include(master, "RESOLUTION=160x90")
    assert.include(master, 'LANGUAGE="ar"')
    assert.notInclude(master, "library.example")
    const media = text(await served(origin, "v0/index.m3u8"))
    assert.include(media, '#EXT-X-MAP:URI="init.mp4"')
    assert.include(media, "3.m4s")
    assert.include(media, "#EXT-X-ENDLIST")
    assert.include(text(await served(origin, "manifest.mpd")), "<MPD")
    assert.deepStrictEqual(await served(origin, "v0/init.mp4"), VIDEO_INIT)
    assert.deepStrictEqual(await served(origin, "v0/2.m4s"), VIDEO_SEGMENTS[1])
    const [begin, end] = AUDIO_RANGES[1]!
    assert.deepStrictEqual(await served(origin, "a0/2.m4s"), AUDIO.slice(begin, end + 1), "a byte range of the upstream's file")
  })

  it("filters the ladder and trims a window to the stream's own segments", async () => {
    const origin = originWith({})
    const filtered = text(await served(origin, "master.m3u8?aws.manifestfilter=video_height:100-200"))
    assert.notInclude(filtered, "v0/index.m3u8")
    const window = text(await served(origin, "v0/index.m3u8?start=2&end=6"))
    assert.deepStrictEqual(window.match(/^\d+\.m4s$/gm), ["2.m4s", "3.m4s"])
    assert.deepStrictEqual(await served(origin, "v0/2.m4s"), VIDEO_SEGMENTS[1], "the window's first segment is the stream's second")
  })

  it("encrypts its CMAF on the way out", async () => {
    const origin = originWith({ protection: () => cenc })
    assert.isTrue(carries(await served(origin, "v0/init.mp4"), "encv"), "the init does not signal encrypted video")
    const segment = await served(origin, "v0/1.m4s")
    assert.notDeepEqual(segment, VIDEO_SEGMENTS[0])
    assert.isTrue(carries(segment, "senc"))
    assert.include(text(await served(origin, "manifest.mpd")), "ContentProtection")
  })

  it("remuxes it into MPEG-TS sealed under AES-128, which the key and the sequence-number IV open", async () => {
    const origin = originWith({ segments: "ts", protection: () => cenc, keyUri: () => "https://keys.example/1011" })
    const media = text(await served(origin, "v0/index.m3u8"))
    assert.notInclude(media, "#EXT-X-MAP")
    assert.include(media, '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/1011"')
    assert.include(media, "1.ts")
    const sealed = await served(origin, "v0/1.ts")
    const decipher = createDecipheriv("aes-128-cbc", key, sequenceIvOf(1))
    const opened = Buffer.concat([decipher.update(sealed), decipher.final()])
    assert.strictEqual(opened[0], 0x47, "the opened segment is not MPEG-TS")
    assert.strictEqual(opened.length % 188, 0)
  })

  it("serves a watermarking variant's segment from that variant's own upstream", async () => {
    const reads: Array<string> = []
    const origin = originWith({}, libraryOf(), reads, { variants: [{ variant: 0, subPath: "A" }, { variant: 1, subPath: "B" }] })
    assert.deepStrictEqual(await served(origin, "A/v0/2.m4s"), VIDEO_SEGMENTS[1])
    assert.include(reads, `${LIBRARY}A/video/seg2.m4s`)
    assert.notInclude(reads, `${LIBRARY}A/master.m3u8`, "the variant renumbered the manifest the neutral content decides")
  })

  it("announces trick play, steering and an ad break, which only a manifest this origin writes can carry", async () => {
    const origin = originWith({
      thumbnails: [{
        id: "thumbs",
        tile: { width: 160, height: 90 },
        layout: { columns: 5, rows: 2 },
        secondsPerTile: 2,
        contentType: "image/jpeg",
        bandwidth: 12_000,
        sheet: (n) => `https://sheets.example/${n}.jpg`
      }],
      steering: { serverUri: "https://steer.example/s", pathways: [{ id: "cdn-a", baseUrl: "https://a.example/" }, { id: "cdn-b", baseUrl: "https://b.example/" }] },
      breaks: () =>
        [{
          asset: "https://ads.example/one/index.m3u8",
          plan: {
            at: 2,
            every: null,
            duration: 6,
            clip: null,
            delivery: "interstitial",
            assetList: { duration: "number" },
            timestamps: "continuous",
            signal: "none",
            scte35: { command: "time_signal", hls: [] }
          }
        }]
    })
    const master = text(await served(origin, "master.m3u8"))
    assert.include(master, "#EXT-X-IMAGE-STREAM-INF")
    assert.include(master, '#EXT-X-CONTENT-STEERING:SERVER-URI="https://steer.example/s"')
    const media = text(await served(origin, "v0/index.m3u8"))
    assert.include(media, 'CLASS="com.apple.hls.interstitial"')
    assert.include(media, 'X-ASSET-URI="https://ads.example/one/index.m3u8"')
  })
})

describe("an upstream's own ad markers", () => {
  const cuedPlaylist = (ended: boolean) => videoPlaylist(3, ended).replace("#EXTINF:2.000,\nseg2.m4s", "#EXT-X-CUE-OUT:4\n#EXTINF:2.000,\nseg2.m4s")
  const asking = () => {
    const asked: Array<BreakRequest> = []
    const breaks = (request: BreakRequest) => {
      asked.push(request)
      return NO_BREAKS
    }
    return { asked, breaks }
  }

  it("are a finished stream's avails, each on the index's timeline, and its MPD's SCTE-35 events", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(cuedPlaylist(true)))
    const { asked, breaks } = asking()
    const origin = originWith({ breaks }, files)
    const media = text(await served(origin, "v0/index.m3u8"))
    assert.include(media, "#EXT-X-ENDLIST")
    assert.deepStrictEqual(asked.at(-1)!.avails.map(({ at, duration }) => ({ at, duration })), [{ at: 2, duration: 4 }], "the fixture's first segment starts at 0")
    const mpd = text(await served(origin, "manifest.mpd"))
    assert.include(mpd, 'schemeIdUri="urn:scte:scte35:2013:bin"')
    assert.match(mpd, /<Event presentationTime="180000" duration="360000"/)
  })

  it("carry an EXT-X-ASSET's asset.* variables into the avail they open", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(cuedPlaylist(true).replace("#EXT-X-CUE-OUT:4", "#EXT-X-ASSET:GENRE=CV,CAID=12345678\n#EXT-X-CUE-OUT:4")))
    const { asked, breaks } = asking()
    await served(originWith({ breaks }, files), "v0/index.m3u8")
    assert.deepInclude(asked.at(-1)!.avails[0]!.variables, { "asset.GENRE": "CV", "asset.CAID": "12345678" })
  })

  it("are re-marked in a live stream's HLS as the stream's adMarkers state", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(cuedPlaylist(false)))
    const { asked, breaks } = asking()
    const origin = originWith({ breaks }, files, [], { clock: testClock(0) })
    const media = text(await served(origin, "v0/index.m3u8"))
    assert.match(media, /#EXT-X-DATERANGE:[^\n]*SCTE35-OUT=0x/)
    assert.deepStrictEqual(asked.at(-1)!.avails.map(({ duration }) => duration), [4])
  })

  it("are a DASH upstream's EventStream events", async () => {
    const files = libraryOf()
    const section = encodeCue({ command: "splice_insert", id: 9, out: true, pts: null, duration: ticks(2) }, {})
    files.set(`${LIBRARY}dash/manifest.mpd`, encoded(MPD.replace("<Period>", `<Period>
    <EventStream schemeIdUri="urn:scte:scte35:2013:bin" timescale="10"><Event presentationTime="20" duration="20" id="9"><Signal xmlns="http://www.scte.org/schemas/35/2016"><Binary>${base64Of(section)}</Binary></Signal></Event></EventStream>`)))
    const { asked, breaks } = asking()
    const origin = originWith({ breaks }, files)
    await served(origin, "v0/index.m3u8", "dash")
    assert.deepStrictEqual(asked.at(-1)!.avails.map(({ at, duration, id }) => ({ at, duration, id })), [{ at: 2, duration: 2, id: 9 }])
  })
})

describe("an upstream's DASH, read as a source", () => {
  it("expands a SegmentTimeline and a SegmentList into the index, served as HLS and DASH and encrypted", async () => {
    const origin = originWith({ protection: () => cenc })
    const master = text(await served(origin, "master.m3u8", "dash"))
    assert.include(master, "v0/index.m3u8")
    assert.include(master, "a0/index.m3u8")
    const media = text(await served(origin, "v0/index.m3u8", "dash"))
    assert.include(media, "#EXTINF:2")
    assert.include(media, "3.m4s")
    assert.include(text(await served(origin, "manifest.mpd", "dash")), 'lang="ar"')
    const segment = await served(origin, "v0/3.m4s", "dash")
    assert.notDeepEqual(segment, VIDEO_SEGMENTS[2])
    assert.isTrue(carries(segment, "senc"))
    assert.isTrue(carries(await served(origin, "a0/3.m4s", "dash"), "senc"), "the SegmentList's range was not read and sealed")
  })

  const dynamic = (period: string) => {
    const files = libraryOf()
    files.set(`${LIBRARY}dash/manifest.mpd`, encoded(MPD.replace('type="static" mediaPresentationDuration="PT6S"', 'type="dynamic" availabilityStartTime="2026-01-01T00:00:00Z"').replace("<Period>", period).replace(/\s*<AdaptationSet mimeType="audio\/mp4"[\s\S]*?<\/AdaptationSet>/, "")))
    return files
  }

  it("dates a dynamic MPD from availabilityStartTime plus its first Period's @start", async () => {
    const origin = originWith({}, dynamic('<Period start="PT10S">'))
    assert.include(text(await served(origin, "manifest.mpd", "dash")), 'availabilityStartTime="2026-01-01T00:00:10')
  })

  it("takes no date from a dynamic MPD whose first Period has no @start, which is Early Available", async () => {
    const origin = originWith({}, dynamic("<Period>"))
    assert.notInclude(text(await served(origin, "manifest.mpd", "dash")), 'availabilityStartTime="2026-01-01')
  })

  const OTHER_INIT = Uint8Array.from(VIDEO_INIT, (byte, at) => (at === VIDEO_INIT.length - 1 ? byte ^ 1 : byte))

  /** Segments 1 and 2 in a Period at 0; segment 3, whose samples start at 4 s, in one at 10 s that presents them from there. */
  const periods = (secondInit: string) => {
    const files = libraryOf()
    const template = (init: string, startNumber: number, offset: number, timeline: string) =>
      `<SegmentTemplate timescale="12800" initialization="${init}" media="$RepresentationID$/$Number$.m4s" startNumber="${startNumber}" presentationTimeOffset="${offset}"><SegmentTimeline>${timeline}</SegmentTimeline></SegmentTemplate>`
    const period = (start: string, body: string) =>
      `<Period start="${start}"><AdaptationSet mimeType="video/mp4">${body}<Representation id="avc" codecs="avc1.64000b" bandwidth="250000" width="160" height="90"/></AdaptationSet></Period>`
    files.set(`${LIBRARY}dash/manifest.mpd`, encoded(`<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-live:2011">
  ${period("PT0S", template("$RepresentationID$/init.mp4", 1, 0, '<S t="0" d="25600" r="1"/>'))}
  ${period("PT10S", template(secondInit, 3, 51200, '<S t="51200" d="25600"/>'))}
</MPD>`))
    files.set(`${LIBRARY}dash/avc/other-init.mp4`, OTHER_INIT)
    return files
  }

  it("joins a static MPD's Periods into one rendition, a discontinuity where each opens and its samples placed by its own offset", async () => {
    const origin = originWith({}, periods("$RepresentationID$/init.mp4"))
    const media = text(await served(origin, "v0/index.m3u8", "dash"))
    assert.deepStrictEqual(media.match(/^(#EXT-X-DISCONTINUITY|\d+\.m4s)$/gm), ["1.m4s", "2.m4s", "#EXT-X-DISCONTINUITY", "3.m4s"])
    const mpd = text(await served(origin, "manifest.mpd", "dash"))
    assert.deepStrictEqual([...mpd.matchAll(/<Period\b[^>]*\bstart="([^"]+)"/g)].map((match) => match[1]), ["PT0S", "PT10S"])
    assert.include(mpd, 'presentationTimeOffset="51200"')
    assert.deepStrictEqual(await served(origin, "v0/3.m4s", "dash"), VIDEO_SEGMENTS[2])
  })

  it("serves each Period of a Representation whose init changes under the init that Period states", async () => {
    const origin = originWith({}, periods("$RepresentationID$/other-init.mp4"))
    const media = text(await served(origin, "v0/index.m3u8", "dash"))
    assert.include(media, '#EXT-X-MAP:URI="init.3.mp4"')
    assert.include(text(await served(origin, "manifest.mpd", "dash")), 'sourceURL="v0/init.3.mp4"')
    assert.deepStrictEqual(await served(origin, "v0/init.mp4", "dash"), VIDEO_INIT)
    assert.deepStrictEqual(await served(origin, "v0/init.3.mp4", "dash"), OTHER_INIT)
    assert.strictEqual((await serve(origin, "v0/init.2.mp4", "dash")).status, 404)
  })

  it("breaks HLS where an S@t starts past the end of the S before it", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}dash/manifest.mpd`, encoded(MPD.replace('<S t="0" d="25600" r="2"/>', '<S t="0" d="25600" r="1"/><S t="76800" d="25600"/>')))
    const origin = originWith({}, files)
    const media = text(await served(origin, "v0/index.m3u8", "dash"))
    assert.deepStrictEqual(media.match(/^(#EXT-X-DISCONTINUITY|\d+\.m4s)$/gm), ["1.m4s", "2.m4s", "#EXT-X-DISCONTINUITY", "3.m4s"])
  })
})

const vttOf = (map: string, ...cues: ReadonlyArray<string>) => encoded(["WEBVTT", ...(map === "" ? [] : [`X-TIMESTAMP-MAP=${map}`]), "", ...cues.map((cue) => `${cue}\n`)].join("\n"))

/** The library with what an upstream states beside its media: a WebVTT and a captions track, an audio description and CEA-608. */
const accessibleOf = (): Library => {
  const files = libraryOf()
  files.set(`${LIBRARY}master.m3u8`, encoded(MASTER.replace("#EXT-X-STREAM-INF", [
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Arabic AD",LANGUAGE="ar",DEFAULT=NO,AUTOSELECT=YES,CHARACTERISTICS="public.accessibility.describes-video",URI="audio/index.m3u8"`,
    `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="subs/en.m3u8"`,
    `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Arabic SDH",LANGUAGE="ar",DEFAULT=NO,AUTOSELECT=YES,CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound",URI="subs/sdh.m3u8"`,
    `#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="English CC",LANGUAGE="en",INSTREAM-ID="CC1"`,
    "#EXT-X-STREAM-INF"
  ].join("\n")).replace('AUDIO="aud"', 'AUDIO="aud",SUBTITLES="subs",CLOSED-CAPTIONS="cc"')))
  const playlist = (name: string) => encoded(["#EXTM3U", "#EXT-X-TARGETDURATION:2", ...[1, 2, 3].flatMap((n) => ["#EXTINF:2.000,", `${name}${n}.vtt`]), "#EXT-X-ENDLIST", ""].join("\n"))
  files.set(`${LIBRARY}subs/en.m3u8`, playlist("en"))
  files.set(`${LIBRARY}subs/sdh.m3u8`, playlist("sdh"))
  files.set(`${LIBRARY}subs/en1.vtt`, vttOf("LOCAL:00:00:00.000,MPEGTS:0", "1\n00:00:00.500 --> 00:00:01.500\nfirst line"))
  files.set(`${LIBRARY}subs/en2.vtt`, vttOf("LOCAL:00:00:00.000,MPEGTS:180000", "00:00:00.500 --> 00:00:01.000 align:start\nshifted by its map", "00:00:01.800 --> 00:00:02.400\nacross the boundary"))
  files.set(`${LIBRARY}subs/en3.vtt`, vttOf("LOCAL:00:00:00.000,MPEGTS:0", "00:00:03.800 --> 00:00:04.400\nacross the boundary"))
  files.set(`${LIBRARY}subs/sdh1.vtt`, vttOf("", "00:00:01.000 --> 00:00:02.000\n[door slams]"))
  files.set(`${LIBRARY}subs/sdh2.vtt`, vttOf(""))
  files.set(`${LIBRARY}subs/sdh3.vtt`, vttOf(""))
  files.set(`${LIBRARY}dash/manifest.mpd`, encoded(MPD
    .replace('<AdaptationSet mimeType="video/mp4" segmentAlignment="true">', '<AdaptationSet mimeType="video/mp4" segmentAlignment="true"><Accessibility schemeIdUri="urn:scte:dash:cc:cea-608:2015" value="CC1=eng;CC3=spa"/>')
    .replace('<AdaptationSet mimeType="audio/mp4" lang="ar">', '<AdaptationSet mimeType="audio/mp4" lang="ar"><Role schemeIdUri="urn:mpeg:dash:role:2011" value="description"/>')
    .replace("</Period>", `<AdaptationSet contentType="text" mimeType="text/vtt" lang="en"><Role schemeIdUri="urn:mpeg:dash:role:2011" value="caption"/><Representation id="cc" bandwidth="256"><BaseURL>cc/en.vtt</BaseURL></Representation></AdaptationSet>
  </Period>`)))
  files.set(`${LIBRARY}dash/cc/en.vtt`, vttOf("", "00:00:03.000 --> 00:00:03.500\n[applause]"))
  return files
}

describe("an upstream's subtitles, captions and audio description", () => {
  it("carries each HLS subtitle rendition through as a track of its own, its cues on the media's timeline by their X-TIMESTAMP-MAP", async () => {
    const origin = originWith({}, accessibleOf())
    const master = text(await served(origin, "master.m3u8"))
    assert.match(master, /TYPE=SUBTITLES,GROUP-ID="subtitles",NAME="English",LANGUAGE="en",URI="t0\/index.m3u8"/)
    const sdh = master.split("\n").find((line) => line.includes("t1/index.m3u8"))!
    assert.include(sdh, `NAME="Arabic SDH"`)
    assert.include(sdh, `CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound"`)
    assert.include(text(await served(origin, "t0/1.vtt")), "00:00:00.500 --> 00:00:01.500\nfirst line")
    const second = text(await served(origin, "t0/2.vtt"))
    assert.include(second, "00:00:02.500 --> 00:00:03.000 align:start\nshifted by its map")
    assert.strictEqual(second.split("across the boundary").length - 1, 1, "a cue two upstream segments repeat is one cue")
    assert.include(text(await served(origin, "t1/1.vtt")), "[door slams]")
    const mpd = text(await served(origin, "manifest.mpd"))
    assert.lengthOf(mpd.match(/contentType="text"/g)!, 2)
    assert.include(mpd, `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="caption"/>`)
  })

  it("carries a TTML rendition in fragmented MP4 through as TTML, its cues read from each fragment", async () => {
    const files = accessibleOf()
    const stated = { format: "ttml", cues: [{ timestamp: 2.5, duration: 1, text: "from a fragment" }], language: "fra", name: "Français", kind: "subtitles" } as const
    files.set(`${LIBRARY}master.m3u8`, encoded(text(files.get(`${LIBRARY}master.m3u8`)!).replace("#EXT-X-STREAM-INF", `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Français",LANGUAGE="fr",URI="subs/fr.m3u8"\n#EXT-X-STREAM-INF`)))
    files.set(`${LIBRARY}subs/fr.m3u8`, encoded(["#EXTM3U", "#EXT-X-TARGETDURATION:2", `#EXT-X-MAP:URI="fr.mp4"`, ...[1, 2, 3].flatMap((n) => ["#EXTINF:2.000,", `fr${n}.m4s`]), "#EXT-X-ENDLIST", ""].join("\n")))
    files.set(`${LIBRARY}subs/fr.mp4`, await ttmlInitOf(stated))
    for (const n of [1, 2, 3]) files.set(`${LIBRARY}subs/fr${n}.m4s`, await ttmlOf(stated, (n - 1) * 2, n * 2))
    const origin = originWith({}, files)
    const master = text(await served(origin, "master.m3u8"))
    assert.include(master, 'CODECS="avc1.64000b,stpp,mp4a.40.2"')
    assert.include(master.split("\n").find((line) => line.includes("t2/index.m3u8"))!, `NAME="Français"`)
    assert.include(text(await served(origin, "t2/2.m4s")), "from a fragment")
    assert.notInclude(text(await served(origin, "t2/1.m4s")), "from a fragment")
  })

  it("states an HLS audio description and CEA-608 channel as the upstream does, and DASH as DASH-IF and DVB do", async () => {
    const origin = originWith({}, accessibleOf())
    const master = text(await served(origin, "master.m3u8"))
    const described = master.split("\n").find((line) => line.includes("a1/index.m3u8"))!
    assert.include(described, `CHARACTERISTICS="public.accessibility.describes-video"`)
    assert.include(described, "DEFAULT=NO")
    assert.include(master.split("\n").find((line) => line.includes("a0/index.m3u8"))!, "DEFAULT=YES")
    assert.notInclude(master.split("\n").find((line) => line.includes("a0/index.m3u8"))!, "CHARACTERISTICS")
    assert.include(master, `#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="English CC",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,INSTREAM-ID="CC1"`)
    assert.include(master, `CLOSED-CAPTIONS="cc"`)
    const mpd = text(await served(origin, "manifest.mpd"))
    const audio = [...mpd.matchAll(/<AdaptationSet[^>]*contentType="audio"[\s\S]*?<\/AdaptationSet>/g)].map(([set]) => set)
    assert.lengthOf(audio, 2, "the audio description is an AdaptationSet of its own")
    assert.notInclude(audio[0]!, "Accessibility")
    assert.include(audio[1]!, `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="description"/>`)
    assert.include(audio[1]!, `<Accessibility schemeIdUri="urn:tva:metadata:cs:AudioPurposeCS:2007" value="1"/>`)
    assert.include(mpd, `<Accessibility schemeIdUri="urn:scte:dash:cc:cea-608:2015" value="CC1=en"/>`)
  })

  it("reads a DASH upstream's text set, its role, its audio description and its CEA-608 channels", async () => {
    const origin = originWith({}, accessibleOf())
    const master = text(await served(origin, "master.m3u8", "dash"))
    const captions = master.split("\n").find((line) => line.includes("t0/index.m3u8"))!
    assert.include(captions, `LANGUAGE="en"`)
    assert.include(captions, "CHARACTERISTICS=")
    assert.include(text(await served(origin, "t0/2.vtt", "dash")), "00:00:03.000 --> 00:00:03.500\n[applause]")
    assert.include(master.split("\n").find((line) => line.includes("a0/index.m3u8"))!, `CHARACTERISTICS="public.accessibility.describes-video"`)
    assert.include(master, `INSTREAM-ID="CC3"`)
    assert.include(text(await served(origin, "manifest.mpd", "dash")), `value="CC1=eng;CC3=spa"`)
  })
})

describe("an upstream still growing, read by two instances", () => {
  const firstReadApart = async (playlist: string) => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(playlist))
    const clock = testClock(0)
    const early = originWith({}, files, [], { clock })
    await serve(early, "manifest.mpd")
    await ran(clock.adjust(7000))
    const late = await serve(originWith({}, files, [], { clock }), "manifest.mpd")
    const startOf = (body: Uint8Array) => /availabilityStartTime="([^"]+)"/.exec(text(body))?.[1]
    return { early: await serve(early, "manifest.mpd"), late, startOf }
  }

  it("publishes one availabilityStartTime on both for an upstream that dates its segments", async () => {
    const { early, late, startOf } = await firstReadApart(videoPlaylist(2, false))
    assert.strictEqual(startOf(early.body), startOf(late.body))
    assert.strictEqual(early.headers.etag, late.headers.etag)
  })

  it("addresses apart the MPDs whose availabilityStartTime each dated by its own first read of an undated upstream", async () => {
    const { early, late, startOf } = await firstReadApart(videoPlaylist(2, false).replace(/#EXT-X-PROGRAM-DATE-TIME:.*\n/, ""))
    assert.notStrictEqual(startOf(early.body), startOf(late.body), "two first reads 7 s apart date the timeline 7 s apart")
    assert.notStrictEqual(early.headers.etag, late.headers.etag, "one validator for two documents lets a CDN revalidate one instance's MPD against the other's")
  })
})

describe("an upstream still growing", () => {
  it("is served live, its playlist growing as the upstream's does, and finished with an ENDLIST once the upstream ends", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(2, false)))
    const clock = testClock(0)
    const origin = originWith({}, files, [], { clock })
    const early = text(await served(origin, "v0/index.m3u8"))
    assert.include(early, "2.m4s")
    assert.notInclude(early, "3.m4s")
    assert.notInclude(early, "#EXT-X-ENDLIST")
    assert.include(early, "#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00")
    assert.include(text(await served(origin, "manifest.mpd")), 'type="dynamic"')

    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, false)))
    assert.notInclude(text(await served(origin, "v0/index.m3u8")), "3.m4s", "re-read before half the longest target duration passed")
    await ran(clock.adjust(2000))
    const grown = text(await served(origin, "v0/index.m3u8"))
    assert.include(grown, "3.m4s")
    assert.notInclude(grown, "#EXT-X-ENDLIST")
    assert.deepStrictEqual(await served(origin, "v0/3.m4s"), VIDEO_SEGMENTS[2])

    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, true)))
    await ran(clock.adjust(2000))
    assert.include(text(await served(origin, "v0/index.m3u8")), "#EXT-X-ENDLIST")
    assert.include(text(await served(origin, "manifest.mpd")), 'type="static"')
  })
})

describe("an upstream still growing that trims its head", () => {
  it("is listed under a new validator once it lists fewer segments, though its last is the same", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, false)))
    const clock = testClock(0)
    const origin = originWith({}, files, [], { clock })
    const full = await serve(origin, "v0/index.m3u8")
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, false).replace("#EXT-X-MEDIA-SEQUENCE:1", "#EXT-X-MEDIA-SEQUENCE:2").replace("#EXTINF:2.000,\nseg1.m4s\n", "").replace("00:00:00.000Z", "00:00:02.000Z")))
    await ran(clock.adjust(2000))
    const trimmed = await serve(origin, "v0/index.m3u8")
    assert.notInclude(text(trimmed.body), "1.m4s\n", text(trimmed.body))
    assert.notStrictEqual(trimmed.headers.etag, full.headers.etag)
  })
})

describe("an upstream still growing, scheduled as a program", () => {
  it("airs the whole program once the upstream has ended, never the cut it refused while it grew", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(2, false)))
    const source = { upstream: `${LIBRARY}master.m3u8`, readsFrom: [] }
    const clock = testClock(0)
    const playout = playoutOf({
      ...PLAYOUT_DEFAULTS,
      fetch: fetchOver(files, []),
      epoch: new Date(0),
      progressiveSegmentSeconds: 2,
      clock,
      scheduleOf: () => [{ source, start: new Date(0), avails: [] }, { source, start: null, avails: [] }]
    })
    const channel: Stream = { source: { live: playout.liveSourceOf("ch"), manifests: { ...LIVE_MANIFESTS, lowLatency: false } } }
    const origin = serveOver({ ...SERVE_DEFAULTS, fetch: fetchOver(files, []), clock, streamOf: streamsOf({ ch: channel }) })
    await ran(clock.setTime(1000))
    assert.notStrictEqual((await serve(origin, "v0/index.m3u8", "ch")).status, 200, "a growing upstream is no program")
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, true)))
    await ran(clock.setTime(9000))
    const playlist = text(await served(origin, "v0/index.m3u8", "ch"))
    assert.deepStrictEqual(playlist.split("\n").filter((line) => line.endsWith(".m4s")).slice(0, 3), ["0.m4s", "1.m4s", "2.m4s"])
    assert.notMatch(playlist, /#EXT-X-DISCONTINUITY\n(#[^\n]*\n)*2\.m4s/, "the second airing opens after all three of the first's segments")
  })
})

describe("an upstream's colour", () => {
  it("is stated as its inits state it: an HDR10 base with its Dolby Vision layer, as SUPPLEMENTAL-CODECS", async () => {
    const packaged = serveOver({ ...FILE_DEFAULTS, streamOf: streamsOf({ dv: { source: { files: [fixtureUrl("dolby-vision-8.1.mp4")] } } }) })
    const files: Library = new Map()
    try {
      const get = async (path: string) => new Uint8Array(await (await packaged.fetch(new Request(`http://origin.test/dv/${path}`))).arrayBuffer())
      const master = await get("master.m3u8")
      files.set(`${LIBRARY}master.m3u8`, master)
      for (const playlist of text(master).split("\n").filter((line) => line !== "" && !line.startsWith("#"))) {
        const media = await get(playlist)
        files.set(`${LIBRARY}${playlist}`, media)
        const under = playlist.slice(0, playlist.lastIndexOf("/") + 1)
        for (const uri of [...text(media).matchAll(/URI="([^"]+)"|^([^#\n][^\n]*)$/gm)].map(([, map, segment]) => (map ?? segment)!)) {
          files.set(`${LIBRARY}${under}${uri}`, await get(`${under}${uri}`))
        }
      }
    } finally {
      await packaged.close()
    }
    const variant = text((await serve(originWith({}, files), "master.m3u8")).body)
    assert.include(variant, 'CODECS="hvc1.2.4.L30.90"', variant)
    assert.include(variant, 'SUPPLEMENTAL-CODECS="dvh1.08.01/db1p"')
    assert.include(variant, "VIDEO-RANGE=PQ")
  })
})

describe("an upstream's frame rate and average bandwidth", () => {
  it("carries an HLS variant's FRAME-RATE and AVERAGE-BANDWIDTH through to HLS and DASH", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}master.m3u8`, encoded(MASTER.replace("BANDWIDTH=300000,", "BANDWIDTH=300000,AVERAGE-BANDWIDTH=210000,FRAME-RATE=29.970,")))
    const origin = originWith({}, files)
    const variant = text(await served(origin, "master.m3u8")).split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:"))!
    assert.include(variant, "AVERAGE-BANDWIDTH=210000")
    assert.include(variant, "FRAME-RATE=29.970")
    assert.include(/<Representation [^>]*>/.exec(text(await served(origin, "manifest.mpd")))![0], 'frameRate="30000/1001"')
  })

  it("carries a DASH Representation's frameRate, or its AdaptationSet's, through to HLS and DASH", async () => {
    for (const [from, to] of [['<Representation id="avc"', '<Representation id="avc" frameRate="25"'], ['<AdaptationSet mimeType="video/mp4"', '<AdaptationSet mimeType="video/mp4" frameRate="25"']] as const) {
      const files = libraryOf()
      files.set(`${LIBRARY}dash/manifest.mpd`, encoded(MPD.replace(from, to)))
      const origin = originWith({}, files)
      assert.include(text(await served(origin, "master.m3u8", "dash")), "FRAME-RATE=25.000")
      assert.include(/<Representation [^>]*>/.exec(text(await served(origin, "manifest.mpd", "dash")))![0], 'frameRate="25"')
    }
  })
})

describe("an upstream this origin cannot re-package", () => {
  const refused = async (origin: Origin, path: string, name: string, said: string) => {
    const response = await serve(origin, path, name)
    const body = text(response.body)
    assert.strictEqual(response.status, 501, body)
    assert.include(body, "SourceUnsupported")
    assert.include(body, said)
  }

  it("an encrypted HLS upstream, whose media it cannot decrypt", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, true).replace("#EXT-X-MAP", '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXT-X-MAP')))
    await refused(originWith({}, files), "master.m3u8", "movie", "is encrypted (EXT-X-KEY METHOD=SAMPLE-AES)")
  })

  it("an encrypted DASH upstream", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}dash/manifest.mpd`, encoded(MPD.replace('<AdaptationSet mimeType="video/mp4" segmentAlignment="true">', '<AdaptationSet mimeType="video/mp4" segmentAlignment="true"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>')))
    await refused(originWith({}, files), "manifest.mpd", "dash", "is encrypted (ContentProtection")
  })

  it("a DASH upstream that states no ContentProtection over media its init says is encrypted", async () => {
    const origin = originWith({ protection: () => cenc })
    const init = await served(origin, "v0/init.mp4")
    const segments: Array<Uint8Array> = []
    for (const at of VIDEO_SEGMENTS.keys()) segments.push(await served(origin, `v0/${at + 1}.m4s`))
    const files = libraryOf()
    files.set(`${LIBRARY}dash/avc/init.mp4`, init)
    segments.forEach((bytes, at) => files.set(`${LIBRARY}dash/avc/${at + 1}.m4s`, bytes))
    await refused(originWith({}, files), "manifest.mpd", "dash", "/avc/init.mp4 is encrypted (cenc in its init)")
  })

  it("MPEG-TS segments, which carry no init to describe or cut CMAF from", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, true).replace('#EXT-X-MAP:URI="init.mp4"\n', "").replaceAll(".m4s", ".ts")))
    await refused(originWith({}, files), "master.m3u8", "movie", "lists MPEG-TS segments")
  })

  it("responds 404 for a segment the upstream does not hold", async () => {
    const files = libraryOf()
    files.delete(`${LIBRARY}video/seg2.m4s`)
    const origin = originWith({}, files)
    const missing = await serve(origin, "v0/2.m4s")
    assert.strictEqual(missing.status, 404, text(missing.body))
    assert.include(text(missing.body), "SourceMissing")
  })
})

describe("an upstream names where its bytes are", () => {
  const EVIL = "https://evil.example/"
  const pointedAway = () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, true).replace("seg2.m4s", `${EVIL}seg2.m4s`)))
    files.set(`${EVIL}seg2.m4s`, VIDEO_SEGMENTS[1]!)
    return files
  }

  it("refuses a link to an origin the stream does not read from, and never fetches it", async () => {
    const reads: Array<string> = []
    const origin = originWith({}, pointedAway(), reads)
    const response = await serve(origin, "v0/2.m4s")
    assert.strictEqual(response.status, 501, text(response.body))
    assert.include(text(response.body), "is not one the stream reads from")
    assert.notInclude(reads.join(" "), "evil.example")
  })

  it("serves it once the stream states that origin", async () => {
    const origin = originWith({}, pointedAway(), [], {}, ["https://evil.example"])
    assert.deepStrictEqual(await served(origin, "v0/2.m4s"), VIDEO_SEGMENTS[1])
  })

  it("refuses a scheme other than http and https", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}video/index.m3u8`, encoded(videoPlaylist(3, true).replace("seg2.m4s", "file:///etc/passwd")))
    const origin = originWith({}, files)
    const response = await serve(origin, "v0/2.m4s")
    assert.strictEqual(response.status, 501, text(response.body))
    assert.include(text(response.body), "is not one the stream reads from")
  })

  it("refuses a playlist larger than playlistBytes", async () => {
    const files = libraryOf()
    files.set(`${LIBRARY}master.m3u8`, encoded(`${MASTER}#${"x".repeat(5 * 1024 * 1024)}\n`))
    const origin = originWith({}, files)
    const response = await serve(origin, "master.m3u8")
    assert.strictEqual(response.status, 501, text(response.body))
    assert.include(text(response.body), "is larger than")
  })

  it("reads no further than a segment ends from a server that ignores Range, and cancels the rest of its body", async () => {
    const cancelled: Array<string> = []
    const files = libraryOf()
    const ignoring = (request: Request) => {
      const held = files.get(request.url)
      if (held === undefined) return Promise.resolve(new Response(null, { status: 404 }))
      if (request.url !== `${LIBRARY}audio/all.mp4`) return Promise.resolve(new Response(held.slice()))
      const chunk = 64 * 1024
      let sent = 0
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          controller.enqueue(sent < held.length ? held.slice(sent, sent + chunk) : new Uint8Array(chunk))
          sent += chunk
          if (sent >= 50 * 1024 * 1024) controller.close()
        },
        cancel: () => {
          cancelled.push(`after ${sent}`)
        }
      })
      return Promise.resolve(new Response(body, { headers: { "content-length": String(50 * 1024 * 1024) } }))
    }
    const [begin, end] = AUDIO_RANGES[1]!
    const origin = serveOver({ ...SERVE_DEFAULTS, fetch: ignoring, streamOf: streamsOf({ movie: { source: { upstream: `${LIBRARY}master.m3u8`, readsFrom: [] } } }) })
    assert.deepStrictEqual(await served(origin, "a0/2.m4s"), AUDIO.slice(begin, end + 1))
    assert.isAbove(cancelled.length, 0, "the body was read to its end")
    assert.isBelow(Number(cancelled[0]!.slice(6)), 1024 * 1024)
  })
})
