import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { assert, describe, it } from "vitest"
import { getSegmentDecodeTime } from "mediabunny"
import { cuesFor } from "./Cues.ts"
import { TS_TIMESTAMP_OFFSET_TICKS } from "./Engine.ts"
import { type Origin, serve, SERVE_DEFAULTS } from "./Serve.ts"
import { fileFetch } from "./fixtures/Served.ts"
import { streamsOf } from "./Stream.ts"
import { subtitleTrackOf, webvttOf } from "./Subtitles.ts"

const LONG = join(process.env.REPOSITORY_ROOT!, "assets", "long.mp4")
const CUES = cuesFor(0, 60, 2)

describe("webvttOf", () => {
  it("writes every cue showing in the segment, one spanning a boundary in both, with the media clock it maps to", () => {
    const before = webvttOf(CUES, 6, 8, 0)
    const after = webvttOf(CUES, 8, 10, 900_000)
    assert.isTrue(before.startsWith("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n"))
    assert.include(before, "00:00:06.050 --> 00:00:07.950 align:center\ncue 4 at 6s")
    assert.include(before, "4b\n00:00:07.500 --> 00:00:08.500 line:50%")
    assert.include(after, "4b\n00:00:07.500 --> 00:00:08.500 line:50%")
    assert.include(after, "MPEGTS:900000")
    assert.notInclude(after, "cue 4 at 6s")
  })

  it("cuts the track where the media's segments are, numbered as they are", () => {
    const track = subtitleTrackOf({ format: "webvtt", cues: CUES, language: "eng", name: "English", kind: "subtitles" }, [{ n: 4, start: 6, duration: 2.0004 }, { n: 5, start: 8.0004, duration: 1.5 }], 0)
    assert.deepStrictEqual(track.segments, [{ n: 4, start: 6, duration: 2 }, { n: 5, start: 8, duration: 1.5 }])
  })
})

const originOf = (stream: Parameters<typeof streamsOf>[0][string]) =>
  serve({ ...SERVE_DEFAULTS, fetch: fileFetch, streamOf: streamsOf({ movie: stream }) })

const text = async (origin: Origin, path: string) => {
  const response = await origin.fetch(new Request(`https://cdn.example/movie/${path}`))
  assert.strictEqual(response.status, 200, `${path}: ${response.status}`)
  return response.text()
}

const bytes = async (origin: Origin, path: string) => {
  const response = await origin.fetch(new Request(`https://cdn.example/movie/${path}`))
  assert.strictEqual(response.status, 200, `${path}: ${response.status}`)
  return { body: new Uint8Array(await response.arrayBuffer()), etag: response.headers.get("etag") }
}

const latin = (body: Uint8Array) => Buffer.from(body).toString("latin1")

describe("a finished stream's captions and subtitles", { timeout: 120_000 }, () => {
  const source = { files: [pathToFileURL(LONG).href] }

  it("lists each track as its own rendition and AdaptationSet, captions stated as captions, each serving its own cues", async () => {
    const spanish = cuesFor(0, 60, 2).map((cue) => ({ ...cue, text: `[música] ${cue.text}` }))
    const origin = originOf({
      source,
      subtitles: [
        { format: "webvtt", cues: CUES, language: "eng", name: "English", kind: "subtitles" },
        { format: "ttml", cues: spanish, language: "spa", name: "Español (CC)", kind: "captions" }
      ]
    })
    try {
      const master = await text(origin, "master.m3u8")
      assert.match(master, /TYPE=SUBTITLES,GROUP-ID="subtitles",NAME="English",LANGUAGE="eng",[^\n]*URI="t0\/index.m3u8"/)
      assert.match(master, /TYPE=SUBTITLES,GROUP-ID="subtitles",NAME="Español \(CC\)",LANGUAGE="spa",URI="t1\/index.m3u8",[^\n]*CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound"/)
      assert.notMatch(master.split("\n").find((line) => line.includes("t0/index.m3u8"))!, /CHARACTERISTICS/)
      const mpd = await text(origin, "manifest.mpd")
      const sets = [...mpd.matchAll(/<AdaptationSet[^>]*contentType="text"[\s\S]*?<\/AdaptationSet>/g)].map(([set]) => set)
      assert.lengthOf(sets, 2)
      assert.match(sets[0]!, /lang="eng"[\s\S]*<Role schemeIdUri="urn:mpeg:dash:role:2011" value="subtitle"\/>/)
      assert.notInclude(sets[0]!, "Accessibility")
      assert.match(sets[1]!, /lang="spa"/)
      assert.include(sets[1]!, `<Accessibility schemeIdUri="urn:tva:metadata:cs:AudioPurposeCS:2007" value="2"/>`)
      assert.include(sets[1]!, `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="caption"/>`)
      assert.include(sets[1]!, `codecs="stpp"`)
      assert.include(await text(origin, "t0/2.vtt"), "cue 4 at 6s")
      assert.include(await text(origin, "t1/index.m3u8"), `#EXT-X-MAP:URI="init.mp4"`)
      assert.include(latin((await bytes(origin, "t1/2.m4s")).body), "[música] cue 4 at 6s".replace("ú", "Ãº"))
      assert.strictEqual((await origin.fetch(new Request("https://cdn.example/movie/t2/index.m3u8"))).status, 404)
    } finally {
      await origin.close()
    }
  })

  it("lists a WebVTT track in both manifests and serves its playlist and segments", async () => {
    const origin = originOf({ source, subtitles: [{ format: "webvtt", cues: CUES, language: "eng", name: "English", kind: "subtitles" }] })
    try {
      const master = await text(origin, "master.m3u8")
      assert.match(master, /TYPE=SUBTITLES,GROUP-ID="subtitles",NAME="English",LANGUAGE="eng",URI="t0\/index.m3u8"/)
      assert.include(master, `SUBTITLES="subtitles"`)
      assert.include(await text(origin, "manifest.mpd"), `mimeType="text/vtt"`)
      assert.include(await text(origin, "t0/index.m3u8"), "1.vtt")
      assert.include(await text(origin, "t0/2.vtt"), "cue 4 at 6s", "cut on the 6 s a progressive source is served in")
      assert.strictEqual((await origin.fetch(new Request("https://cdn.example/movie/v0/1.vtt"))).status, 404)
    } finally {
      await origin.close()
    }
  })

  it("maps a WebVTT segment to the TS remux's clock beside MPEG-TS media, and to presentation time beside CMAF", async () => {
    const subtitles = { format: "webvtt", cues: CUES, language: "eng", name: "English", kind: "subtitles" } as const
    const [cmaf, ts] = [originOf({ source, subtitles: [subtitles] }), originOf({ source, segments: "ts", subtitles: [subtitles] })]
    try {
      assert.include(await text(cmaf, "t0/2.vtt"), "MPEGTS:0\n")
      assert.include(await text(ts, "t0/2.vtt"), `MPEGTS:${TS_TIMESTAMP_OFFSET_TICKS}\n`)
    } finally {
      await Promise.all([cmaf.close(), ts.close()])
    }
  })

  it("signals a TTML track's profile as its codecs: IMSC1 as stpp.ttml.im1t, EBU-TT-D as stpp.ttml.etd1", async () => {
    const origin = originOf({
      source,
      subtitles: [
        { format: "ttml", cues: CUES, language: "eng", name: "English", kind: "subtitles", profile: "imsc1" },
        { format: "ttml", cues: CUES, language: "deu", name: "Deutsch", kind: "subtitles", profile: "ebu-tt-d" }
      ]
    })
    try {
      assert.match(await text(origin, "master.m3u8"), /CODECS="[^"]*stpp\.ttml\.im1t,stpp\.ttml\.etd1/)
      const mpd = await text(origin, "manifest.mpd")
      assert.include(mpd, `codecs="stpp.ttml.im1t"`)
      assert.include(mpd, `codecs="stpp.ttml.etd1"`)
    } finally {
      await origin.close()
    }
  })

  it("serves a TTML track as stpp: an init and segments at their own time", async () => {
    const origin = originOf({ source, subtitles: [{ format: "ttml", cues: CUES, language: "eng", name: "English", kind: "subtitles" }] })
    try {
      assert.include(await text(origin, "master.m3u8"), "stpp")
      assert.include(latin((await bytes(origin, "t0/init.mp4")).body), "stpp")
      const segment = (await bytes(origin, "t0/2.m4s")).body
      assert.strictEqual(getSegmentDecodeTime(segment), 6_000)
      assert.include(latin(segment), "cue 4 at 6s")
    } finally {
      await origin.close()
    }
  })

  it("writes CEA-608 captions into a progressive file's video, at another address than the stream without them", async () => {
    const plain = originOf({ source })
    const captioned = originOf({ source, captions: CUES })
    try {
      const without = await bytes(plain, "v0/1.m4s")
      const withCaptions = await bytes(captioned, "v0/1.m4s")
      assert.notInclude(latin(without.body), "GA94")
      assert.include(latin(withCaptions.body), "GA94")
      assert.notStrictEqual(withCaptions.etag, without.etag)
      assert.notMatch(await text(captioned, "master.m3u8"), /CLOSED-CAPTIONS|TYPE=SUBTITLES/)
    } finally {
      await Promise.all([plain.close(), captioned.close()])
    }
  })
})
