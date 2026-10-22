import { bytesOfHex, concat, hexOf } from "beeframe/base/Bytes"
import { readFileSync } from "node:fs"
import { assert, describe, it } from "vitest"
import { testClock } from "beeframe/gen/Testing"
import { liveChannelOf } from "./fixtures/Live.ts"
import { key, keyRuleOf, kid, protection, text } from "./fixtures/Ts.ts"
import { sencOf } from "beeframe/packager/drm/fixtures/Keys"
import { mdatOf, mp4decrypted } from "./fixtures/Mp4.ts"
import { DOMParser, type Element } from "@xmldom/xmldom"
import { ALL_FORMATS, BufferSource, EncodedPacketSink, FilePathSource, Input, iterateIsobmffBoxes } from "mediabunny"
import { AWS_FILTER_PARAM } from "beeframe/ladder/Aws"
import { FilterError } from "beeframe/ladder/Ladder"
import { type Protection, staticProtection } from "beeframe/packager/drm/Domain"
import type { Hashing } from "beeframe/packager/drm/Hash"
import { nodeHashing } from "beeframe/packager/drm/NodeHashing"
import type { PlannedBreak } from "./Breaks.ts"
import { SERVE_DEFAULTS, serve, type ServeOptions } from "./Serve.ts"
import { SourceMissing, UnknownStream } from "./Errors.ts"
import { FILE_DEFAULTS, fileFetch, fixture, heldFetch, type Origin, responseOf, uriLines } from "./fixtures/Served.ts"
import type { LiveSource, LiveWindow } from "./LiveSource.ts"
import { LIVE_MANIFESTS, type Stream, type StreamRule, streamsOf } from "./Stream.ts"
import { LOOKAHEAD_FRAGMENTS } from "./Smooth.ts"

const VIDEO = fixture("cmaf-video-sidx.mp4")
const AUDIO = fixture("cmaf-audio-sidx.mp4")
const SMALL = fixture("cmaf-video-180-sidx.mp4")

const cenc = staticProtection({ scheme: "cenc", kid, key, systems: ["clearkey"] })

const kidTwo = bytesOfHex("aa1112131415161718191a1b1c1d1e1f")!
const keyTwo = bytesOfHex("bb2122232425262728292a2b2c2d2e2f")!

/** Rotates to a second key at the segment `opensAt` names, as a deployment states it. */
const rotatingAt = (opensAt: number) => (tracks: ReadonlyArray<number>): Protection => ({
  ...protection,
  keys: tracks.map((trackId) => ({
    trackId,
    kid,
    key,
    keyPeriods: { by: "segment", periods: [{ kid, key, segment: 1 }, { kid: kidTwo, key: keyTwo, segment: opensAt }] }
  }))
})

/** `t1` is protected as `over` says; the cenc stream is the one whose IV moves per segment. */
const catalogueWith = (over: Partial<Stream> = {}): StreamRule => streamsOf({
  t1: { source: { files: [VIDEO, AUDIO] }, protection: keyRuleOf(protection), ...over },
  clear: { source: { files: [VIDEO] } },
  cenc: { source: { files: [VIDEO] }, protection: keyRuleOf(cenc) }
})

const catalogue = catalogueWith()

const over = (rule: StreamRule): ServeOptions => ({ ...FILE_DEFAULTS, streamOf: rule })

/** An origin built for one test and closed after it, as a host builds one at startup. */
const serving = async <A>(options: ServeOptions, run: (origin: Origin) => Promise<A>): Promise<A> => {
  const origin = serve(options)
  try {
    return await run(origin)
  } finally {
    await origin.close()
  }
}

const Served = over(catalogue)

const WHOLE = new Uint8Array(readFileSync(new URL(VIDEO)))

/** Returns the index whole and truncates every later read, so a stream indexes but its segments do not. */
const truncatingFetch = async (request: Request) => {
  const response = await heldFetch(() => ({ bytes: WHOLE, etag: `"v0"` }))(request)
  const begin = Number(/^bytes=(\d+)-/.exec(request.headers.get("range") ?? "")?.[1] ?? 0)
  if (begin < 936) return response
  const bytes = new Uint8Array(await response.arrayBuffer())
  return new Response(bytes.subarray(0, Math.max(0, bytes.length - 64)), { status: response.status, headers: response.headers })
}

describe("Serve.fetch", () => {
  it("serves the master playlist, the MPD and a rendition's playlist, each cacheable for its age", () =>
    serving(Served, async (origin) => {
      const master = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(master.status, 200)
      assert.strictEqual(master.headers["content-type"], "application/vnd.apple.mpegurl")
      assert.match(master.headers["cache-control"]!, /^public, max-age=\d+$/)
      assert.include(text(master.body), "v0/index.m3u8")

      const mpd = await responseOf(origin, "t1", "manifest.mpd")
      assert.strictEqual(mpd.headers["content-type"], "application/dash+xml")
      assert.include(text(mpd.body), "v0/1.m4s")

      const media = await responseOf(origin, "t1", "v0/index.m3u8")
      assert.include(text(media.body), "#EXT-X-KEY:METHOD=SAMPLE-AES,")
      assert.notInclude(text(media.body).toLowerCase(), hexOf(key))
    }))

  it("serves a segment requested before any init, and holds both forever", () =>
    serving(Served, async (origin) => {
      const segment = await responseOf(origin, "t1", "v0/1.m4s")
      assert.strictEqual(segment.status, 200)
      assert.strictEqual(segment.headers["content-type"], "video/iso.segment")
      assert.include(segment.headers["cache-control"]!, "immutable")
      assert.isAbove(segment.body.length, 0)

      const init = await responseOf(origin, "t1", "v0/init.mp4")
      assert.strictEqual(init.status, 200)
      assert.strictEqual(init.headers["content-type"], "video/mp4")
      assert.include(init.headers["cache-control"]!, "immutable")
    }))

  it("encrypts a segment to the same bytes under the same etag on every request", () =>
    serving(Served, async (origin) => {
      const first = await responseOf(origin, "t1", "v0/2.m4s")
      const second = await responseOf(origin, "t1", "v0/2.m4s")
      assert.deepStrictEqual(second.body, first.body)
      assert.strictEqual(second.headers.etag, first.headers.etag)
    }))

  it("serves a clear stream without requesting a key", () =>
    serving(Served, async (origin) => {
      const media = await responseOf(origin, "clear", "v0/index.m3u8")
      assert.notInclude(text(media.body), "#EXT-X-KEY")
      const segment = await responseOf(origin, "clear", "v0/1.m4s")
      assert.strictEqual(segment.status, 200)
      assert.isTrue(WHOLE.includes(segment.body[0]!))
    }))

  it("responds 404 and no-store for a stream, a rendition or a path it does not serve", () =>
    serving(Served, async (origin) => {
      for (const [name, path] of [["nope", "master.m3u8"], ["t1", "zz/1.m4s"], ["t1", "secrets.txt"], ["t1", "v0/99.m4s"]] as const) {
        const response = await responseOf(origin, name, path)
        assert.strictEqual(response.status, 404, `${name}/${path}`)
        assert.strictEqual(response.headers["cache-control"], "no-store", `${name}/${path}`)
      }
    }))

  it("responds 502 for a truncated source, and never caches the failure", () =>
    serving(({
      ...SERVE_DEFAULTS,
      fetch: truncatingFetch,
      streamOf: streamsOf({ short: { source: { files: ["https://store.example/v0.mp4"] }, protection: keyRuleOf(protection) } })
    }), async (origin) => {
      const response = await responseOf(origin, "short", "v0/1.m4s")
      assert.strictEqual(response.status, 502)
      assert.strictEqual(response.headers["cache-control"], "no-store")
      assert.include(text(response.body), "SourceUnreadable")
      const again = await responseOf(origin, "short", "v0/1.m4s")
      assert.strictEqual(again.status, 502)
    }))
})

describe("filters", () => {
  it("serves a different manifest per filter query, each under its own etag", () =>
    serving(Served, async (origin) => {
      const wide = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=video_height:0-1080`)
      const narrow = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=video_height:91-2160`)
      assert.strictEqual(wide.status, 200)
      assert.strictEqual(narrow.status, 200)
      assert.include(text(wide.body), `id="v0"`)
      assert.notInclude(text(narrow.body), `id="v0"`)
      assert.include(text(narrow.body), `id="a0"`)
      assert.notDeepEqual(wide.body, narrow.body)
      assert.notStrictEqual(wide.headers.etag, narrow.headers.etag, "a second filter query is a second document")

      const again = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=video_height:0-1080`)
      assert.deepStrictEqual(again.body, wide.body)
      assert.strictEqual(again.headers.etag, wide.headers.etag)
      assert.match(again.headers["cache-control"]!, /^public, max-age=\d+$/)
    }))

  it("drops the variant of a master playlist the filter excludes, and keeps its audio group", () =>
    serving(Served, async (origin) => {
      const filtered = await responseOf(origin, "t1", `master.m3u8?${AWS_FILTER_PARAM}=video_height:91-2160`)
      assert.strictEqual(filtered.status, 200)
      assert.notInclude(text(filtered.body), "v0/index.m3u8")
      assert.include(text(filtered.body), "a0/index.m3u8")
      const whole = await responseOf(origin, "t1", "master.m3u8")
      assert.include(text(whole.body), "v0/index.m3u8")
    }))

  it("refuses a filter that leaves nothing to play, and never caches the refusal", () =>
    serving(Served, async (origin) => {
      const response = await responseOf(origin, "clear", `master.m3u8?${AWS_FILTER_PARAM}=video_height:91-2160`)
      assert.strictEqual(response.status, 400)
      assert.strictEqual(response.headers["cache-control"], "no-store")
      assert.include(text(response.body), "FilterError")
      assert.strictEqual((await responseOf(origin, "clear", `master.m3u8?${AWS_FILTER_PARAM}=video_height:91-2160`)).status, 400)
    }))

  it("filters by the host's own rule, here a header, and gives each filter its own ETag", () =>
    serving({ ...Served, filterOf: (request) => request.headers.get("x-min-height") === null ? undefined : { height: [[Number(request.headers.get("x-min-height")), 2160]] } }, async (origin) => {
      const whole = await responseOf(origin, "t1", "manifest.mpd")
      const narrow = await responseOf(origin, "t1", "manifest.mpd", { "x-min-height": "91" })
      const queried = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=video_height:91-2160`)
      assert.include(text(whole.body), `id="v0"`)
      assert.notInclude(text(narrow.body), `id="v0"`)
      assert.notStrictEqual(narrow.headers.etag, whole.headers.etag)
      assert.include(text(queried.body), `id="v0"`, "the AWS query is the default rule's, not the origin's")
      assert.strictEqual(queried.headers.etag, whole.headers.etag)
    }))

  it("answers a FilterError from the host's rule with a 400", () =>
    serving({ ...Served, filterOf: () => new FilterError({ error: "not entitled" }) }, async (origin) => {
      const response = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(response.status, 400)
      assert.strictEqual(response.headers["cache-control"], "no-store")
      assert.include(text(response.body), "not entitled")
    }))

  it("asks the host's rule only for the manifests a filter narrows, so a header every request carries filters nothing else", () => {
    const asked: Array<string> = []
    return serving({ ...Served, filterOf: (request) => {
      asked.push(new URL(request.url).pathname)
      return { height: [[91, 2160]] }
    } }, async (origin) => {
      for (const path of ["v0/index.m3u8", "v0/init.mp4", "v0/1.m4s"]) assert.strictEqual((await responseOf(origin, "t1", path)).status, 200, path)
      assert.deepStrictEqual(asked, [])
      assert.strictEqual((await responseOf(origin, "t1", "master.m3u8")).status, 200)
      assert.lengthOf(asked, 1)
    })
  })

  it("refuses a malformed filter and a repeated one", () =>
    serving(Served, async (origin) => {
      for (const [path, tag] of [
        [`manifest.mpd?${AWS_FILTER_PARAM}=donut_type:rhododendron`, "FilterError"],
        [`manifest.mpd?${AWS_FILTER_PARAM}=audio_sample_rate:0-2147483648`, "FilterError"],
        [`manifest.mpd?${AWS_FILTER_PARAM}=video_height:0-360&${AWS_FILTER_PARAM}=video_height:0-720`, "FilterError"]
      ] as const) {
        const response = await responseOf(origin, "t1", path)
        assert.strictEqual(response.status, 400, path)
        assert.strictEqual(response.headers["cache-control"], "no-store", path)
        assert.include(text(response.body), tag, path)
      }
    }))
})

describe("a key rotation stated by segment", () => {
  const seigOf = (response: { readonly body: Uint8Array }) => {
    const bytes = Buffer.from(response.body)
    return bytes.includes("seig") && bytes.includes(Buffer.from(kidTwo))
  }

  it("switches keys at the stream's own segment 3, which a window's playlist links as itself", () =>
    serving(over(catalogueWith({ protection: rotatingAt(3) })), async (origin) => {
      const switched = []
      for (const path of ["v0/2.m4s", "v0/3.m4s"]) switched.push(seigOf(await responseOf(origin, "t1", path)))
      assert.deepStrictEqual(switched, [false, true])
      assert.deepStrictEqual(text((await responseOf(origin, "t1", "v0/index.m3u8?start=2.08&end=6.08")).body).match(/^\d+\.m4s$/gm), ["2.m4s", "3.m4s"])
    }))

  it("moves a segment's address with the segment a period opens at", async () => {
    const served = (opensAt: number) =>
      serving(over(catalogueWith({ protection: rotatingAt(opensAt) })), (origin) => responseOf(origin, "t1", "v0/2.m4s"))
    const [late, early] = await Promise.all([served(3), served(2)])
    assert.isFalse(seigOf(late))
    assert.isTrue(seigOf(early))
    assert.notStrictEqual(late.headers.etag, early.headers.etag)
  })
})

// The fixture's video segments start at 0.08, 2.08 and 4.08, each two seconds long.
describe("the trim window", () => {
  const WINDOW = "start=2.08&end=6.08"

  it("lists the window's segments under the stream's own numbers and times, and links each playlist under the window", () =>
    serving(Served, async (origin) => {
      const mpd = text((await responseOf(origin, "t1", `manifest.mpd?${WINDOW}`)).body)
      assert.notInclude(mpd, "v0/1.m4s")
      assert.include(mpd, "v0/2.m4s")
      assert.include(mpd, "v0/3.m4s")
      assert.include(mpd, `<S t="26624"`)
      const offset = Number(/<SegmentList timescale="12800" startNumber="2" presentationTimeOffset="(\d+)"/.exec(mpd)?.[1])
      assert.isTrue(offset > 0 && offset <= 26624, `the presentation opens at the window's first segment, not at the stream's: ${offset}`)
      assert.match(mpd, /mediaPresentationDuration="PT4(\.\d+)?S"/, "the window's four seconds, to the audio track's own last segment")
      const media = text((await responseOf(origin, "t1", `v0/index.m3u8?${WINDOW}`)).body)
      assert.include(media, "#EXT-X-MEDIA-SEQUENCE:2")
      assert.include(media, `#EXT-X-MAP:URI="init.mp4"`)
      assert.deepStrictEqual(media.match(/^\d+\.m4s$/gm), ["2.m4s", "3.m4s"])
      const master = text((await responseOf(origin, "t1", `master.m3u8?${WINDOW}`)).body)
      assert.deepStrictEqual(master.match(/^v0\/.*$/gm), [`v0/index.m3u8?${WINDOW}`])
      assert.include(master, `URI="a0/index.m3u8?${WINDOW}"`)
    }))

  it("links, as a window's first segment, the bytes of the stream's segment it starts at, in HLS and DASH", () =>
    serving(Served, async (origin) => {
      const second = (await responseOf(origin, "t1", "v0/2.m4s")).body
      const media = text((await responseOf(origin, "t1", `v0/index.m3u8?${WINDOW}`)).body)
      const mpd = text((await responseOf(origin, "t1", `manifest.mpd?${WINDOW}`)).body)
      const linked = [`v0/${media.match(/^\d+\.m4s$/m)![0]}`, /<SegmentURL media="(v0\/[^"]+)"/.exec(mpd)![1]!]
      for (const path of linked) assert.deepStrictEqual((await responseOf(origin, "t1", path)).body, second, path)
      assert.notDeepEqual((await responseOf(origin, "t1", "v0/1.m4s")).body, second)
    }))

  it("links a master's media playlists under the time shift it was requested with, as a live master does", () =>
    serving(Served, async (origin) => {
      const master = text((await responseOf(origin, "t1", `master.m3u8?${WINDOW}&aws.manifestsettings=time_delay:10`)).body)
      assert.include(master, `v0/index.m3u8?${WINDOW}&aws.manifestsettings=time_delay%3A10`)
    }))

  /** Three half-second tiles a sheet: sheets cover 0.08-1.58, 1.58-3.08, 3.08-4.58 and 4.58-6.08 of the video. */
  it("presents trick play from the window's first frame, the sheets it falls in numbered as the whole stream's", () =>
    serving(over(catalogueWith({
      thumbnails: [{
        id: "thumbs",
        tile: { width: 160, height: 90 },
        layout: { columns: 3, rows: 1 },
        secondsPerTile: 0.5,
        contentType: "image/jpeg",
        bandwidth: 12_000,
        sheet: (n) => `https://sheets.example/${n}.jpg`
      }]
    })), async (origin) => {
      const images = text((await responseOf(origin, "t1", `thumbs/index.m3u8?${WINDOW}`)).body)
      assert.deepStrictEqual(images.match(/^\d+\.jpg$/gm), ["2.jpg", "3.jpg", "4.jpg"])
      assert.deepStrictEqual(images.match(/^#EXTINF:.*$/gm), ["#EXTINF:1.000,", "#EXTINF:1.500,", "#EXTINF:1.500,"], "the first sheet from the window's first frame, as its media playlists begin")
      assert.include(images, "#EXT-X-MEDIA-SEQUENCE:2")
      const set = /<AdaptationSet[^>]*contentType="image"[\s\S]*?<\/AdaptationSet>/.exec(text((await responseOf(origin, "t1", `manifest.mpd?${WINDOW}`)).body))![0]
      assert.include(set, 'startNumber="2"')
      assert.include(set, '<S t="1580" d="1500" r="2"/>')
    }))

  it("refuses a sheet it does not publish, a conditional request too, and bounds a sheet's read", () =>
    serving({
      ...over(catalogueWith({
        thumbnails: [{ id: "thumbs", tile: { width: 160, height: 90 }, layout: { columns: 3, rows: 1 }, secondsPerTile: 0.5, contentType: "image/jpeg", bandwidth: 12_000, sheet: (n) => `https://sheets.example/${n}.jpg` }]
      })),
      fetch: (request) => (request.url.startsWith("https://sheets.example/") ? heldFetch(() => ({ bytes: new Uint8Array(64), etag: null }))(request) : fileFetch(request)),
      playlistBytes: 32
    }, async (origin) => {
      assert.strictEqual((await responseOf(origin, "t1", "thumbs/99.jpg", { "if-none-match": "*" })).status, 404)
      assert.strictEqual((await responseOf(origin, "t1", "thumbs/1.jpg")).status, 501)
    }))

  it("publishes several trick-play image streams, each its own HLS image stream, MPD Representation and playlist", () =>
    serving(over(catalogueWith({
      thumbnails: [
        { id: "small", tile: { width: 160, height: 90 }, layout: { columns: 3, rows: 1 }, secondsPerTile: 0.5, contentType: "image/jpeg", bandwidth: 12_000, sheet: (n) => `https://sheets.example/s${n}.jpg` },
        { id: "large", tile: { width: 320, height: 180 }, layout: { columns: 2, rows: 2 }, secondsPerTile: 1, contentType: "image/jpeg", bandwidth: 40_000, sheet: (n) => `https://sheets.example/l${n}.jpg` }
      ]
    })), async (origin) => {
      const master = text((await responseOf(origin, "t1", "master.m3u8")).body)
      assert.deepStrictEqual(master.match(/^#EXT-X-IMAGE-STREAM-INF:.*$/gm)!.map((line) => [/RESOLUTION=(\w+)/.exec(line)![1], /URI="([^"]+)"/.exec(line)![1]]), [["160x90", "small/index.m3u8"], ["320x180", "large/index.m3u8"]])
      const sets = text((await responseOf(origin, "t1", "manifest.mpd")).body).match(/<AdaptationSet[^>]*contentType="image"[\s\S]*?<\/AdaptationSet>/g)!
      assert.lengthOf(sets, 1, "one image AdaptationSet per content type")
      assert.deepStrictEqual([...sets[0]!.matchAll(/<Representation id="(\w+)"[^>]*width="(\d+)"/g)].map(([, id, width]) => [id, width]), [["small", "480"], ["large", "640"]])
      assert.match(text((await responseOf(origin, "t1", "small/index.m3u8")).body), /^1\.jpg$/m)
      assert.match(text((await responseOf(origin, "t1", "large/index.m3u8")).body), /#EXT-X-TILES:RESOLUTION=320x180,LAYOUT=2x2/)
    }))

  it("filters its I-frame and image streams by aws.manifestfilter's trickplay_type and trickplay_height", () =>
    serving(over(catalogueWith({
      iFrames: true,
      thumbnails: [
        { id: "small", tile: { width: 160, height: 90 }, layout: { columns: 3, rows: 1 }, secondsPerTile: 0.5, contentType: "image/jpeg", bandwidth: 12_000, sheet: (n) => `https://sheets.example/s${n}.jpg` },
        { id: "large", tile: { width: 320, height: 180 }, layout: { columns: 2, rows: 2 }, secondsPerTile: 1, contentType: "image/jpeg", bandwidth: 40_000, sheet: (n) => `https://sheets.example/l${n}.jpg` }
      ]
    })), async (origin) => {
      const trickPlayIn = async (query: string) =>
        [...text((await responseOf(origin, "t1", `master.m3u8?aws.manifestfilter=${encodeURIComponent(query)}`)).body).matchAll(/^#EXT-X-(?:I-FRAME|IMAGE)-STREAM-INF:.*URI="([^"]+)"/gm)].map(([, uri]) => uri)
      const thumbnailsIn = async (query: string) =>
        [...text((await responseOf(origin, "t1", `manifest.mpd?aws.manifestfilter=${encodeURIComponent(query)}`)).body).matchAll(/<Representation id="(small|large)"/g)].map(([, id]) => id)
      assert.deepStrictEqual(await trickPlayIn(""), ["small/index.m3u8", "large/index.m3u8", "v0/iframes.m3u8"])
      assert.deepStrictEqual(await trickPlayIn("trickplay_type:image"), ["small/index.m3u8", "large/index.m3u8"])
      assert.deepStrictEqual(await trickPlayIn("trickplay_type:iframe"), ["v0/iframes.m3u8"])
      assert.deepStrictEqual(await trickPlayIn("trickplay_type:none"), [])
      assert.deepStrictEqual(await trickPlayIn("trickplay_height:100-200;trickplay_type:image"), ["large/index.m3u8"])
      assert.deepStrictEqual(await thumbnailsIn("trickplay_height:0-100"), ["small"])
      assert.deepStrictEqual(await thumbnailsIn("trickplay_type:iframe"), [])
    }))

  it("refuses a window on a segment or an init, each of which is one URL whichever window lists it", () =>
    serving(Served, async (origin) => {
      for (const path of [`v0/2.m4s?${WINDOW}`, `v0/init.mp4?${WINDOW}`]) {
        const response = await responseOf(origin, "t1", path)
        assert.strictEqual(response.status, 400, path)
        assert.include(text(response.body), "BadQuery", path)
      }
    }))

  it("refuses a window outside the stream and one that is not a window, and caches neither", () =>
    serving(Served, async (origin) => {
      for (const [query, tag] of [["start=900&end=1000", "WindowOutsideStream"], ["start=40&end=10", "BadQuery"], ["start=abc", "BadQuery"]] as const) {
        const response = await responseOf(origin, "t1", `manifest.mpd?${query}`)
        assert.strictEqual(response.status, 400, query)
        assert.strictEqual(response.headers["cache-control"], "no-store", query)
        assert.include(text(response.body), tag, query)
      }
    }))

  it("collapses near-identical windows onto one address, so a client cannot mint a document per fraction", () =>
    serving(Served, async (origin) => {
      const etags = new Set<string | undefined>()
      for (let step = 0; step <= 200; step++) {
        const response = await responseOf(origin, "t1", `manifest.mpd?start=0&end=${2.08 + step * 1e-7}`)
        assert.strictEqual(response.status, 200, `end=${2.08 + step * 1e-7}`)
        etags.add(response.headers.etag)
      }
      assert.isAtMost(etags.size, 2, "200 windows within a millisecond address one manifest, not 200")
    }))

  it("refuses a window whose end is not a number of seconds", () =>
    serving(Served, async (origin) => {
      for (const query of ["start=0&end=Infinity", "start=0&end=1e400", "start=0&end=NaN"]) {
        const response = await responseOf(origin, "t1", `manifest.mpd?${query}`)
        assert.strictEqual(response.status, 400, query)
        assert.include(text(response.body), "BadQuery", query)
      }
    }))

  it("applies a filter and a window together, each in the cache key", () =>
    serving(Served, async (origin) => {
      const both = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=video_height:0-1080&${WINDOW}`)
      assert.strictEqual(both.status, 200)
      assert.include(text(both.body), `id="v0"`)
      assert.notInclude(text(both.body), "v0/1.m4s")
      const filterOnly = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=video_height:0-1080`)
      assert.notDeepEqual(both.body, filterOnly.body)
    }))
})

/**
 * Every per-sample IV a segment carries: sample_count, then each IV and, when flagged, its subsample
 * runs. A constant-IV track (cbcs) writes no IV, so reading one would not land on the box's end and
 * the response is that it holds none.
 */
const sencIvs = (segment: Uint8Array, ivBytes: number) => {
  const senc = sencOf(segment)
  if (senc === undefined) return []
  const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength)
  const end = senc.start + senc.size
  const flags = view.getUint32(senc.start + 8) & 0xffffff
  let cursor = senc.start + senc.headerSize + 4
  const count = view.getUint32(cursor)
  cursor += 4
  const ivs: Array<Uint8Array> = []
  for (let sample = 0; sample < count && cursor + ivBytes <= end; sample++) {
    ivs.push(segment.subarray(cursor, cursor + ivBytes))
    cursor += ivBytes
    if ((flags & 0x2) !== 0 && cursor + 2 <= end) {
      cursor += 2 + view.getUint16(cursor) * 6
    }
  }
  return cursor === end ? ivs : []
}

describe("cenc through the origin", () => {
  it("gives segment 1 and segment 2 disjoint IV ranges in the bytes it serves", () =>
    serving(Served, async (origin) => {
      const counters = (bytes: Uint8Array) => sencIvs(bytes, cenc.iv.length).map((iv) => BigInt(`0x${hexOf(iv)}`))
      const one = counters((await responseOf(origin, "cenc", "v0/1.m4s")).body)
      const two = counters((await responseOf(origin, "cenc", "v0/2.m4s")).body)
      const span = cenc.iv.length === 16 ? 2n ** 64n : 2n ** 32n
      assert.isAbove(one.length, 1, "segment 1 carries a per-sample IV for every sample")
      assert.strictEqual(two.length, one.length)
      assert.isTrue(one.every((counter, index) => index === 0 || counter > one[index - 1]!), "IVs count up within a segment")
      assert.isTrue(one.every((counter) => counter >= span && counter < 2n * span), `segment 1 sits in [${span}, ${2n * span})`)
      assert.isTrue(two.every((counter) => counter >= 2n * span && counter < 3n * span), `segment 2 sits in [${2n * span}, ${3n * span})`)
      assert.isTrue(one[one.length - 1]! < two[0]!, "no IV of segment 1 reaches segment 2")
    }))

  it("decrypts both cenc segments back to the source's own bytes, and a wrong key does not", async () => {
    const served = await serving(Served, async (origin) => ({
      init: (await responseOf(origin, "cenc", "v0/init.mp4")).body,
      encrypted: [(await responseOf(origin, "cenc", "v0/1.m4s")).body, (await responseOf(origin, "cenc", "v0/2.m4s")).body],
      clear: [(await responseOf(origin, "clear", "v0/1.m4s")).body, (await responseOf(origin, "clear", "v0/2.m4s")).body]
    }))
    for (const [position, encrypted] of served.encrypted.entries()) {
      const sealed = concat(served.init, encrypted)
      const clear = mdatOf(served.clear[position]!)
      assert.deepStrictEqual(mdatOf(mp4decrypted(sealed, key)), clear, `segment ${position + 1}`)
      assert.notDeepEqual(mdatOf(mp4decrypted(sealed, new Uint8Array(16).fill(0xff))), clear, `segment ${position + 1}`)
    }
  })
})

describe("conditional requests", () => {
  it("responds 304 with no body to a manifest and to a segment whose ETag the client already holds", () =>
    serving(Served, async (origin) => {
      for (const path of ["master.m3u8", "manifest.mpd", "v0/index.m3u8", "v0/init.mp4", "v0/1.m4s"]) {
        const first = await responseOf(origin, "t1", path)
        assert.match(first.headers.etag!, /^"[0-9a-f]{64}"$/, path)
        assert.isAbove(first.body.length, 0, path)
        const again = await responseOf(origin, "t1", path, { "if-none-match": first.headers.etag! })
        assert.strictEqual(again.status, 304, path)
        assert.strictEqual(again.body.length, 0, path)
        assert.strictEqual(again.headers.etag, first.headers.etag, path)
        assert.strictEqual(again.headers["cache-control"], first.headers["cache-control"], path)
        const stale = await responseOf(origin, "t1", path, { "if-none-match": `"stale"` })
        assert.strictEqual(stale.status, 200, path)
        assert.deepStrictEqual(stale.body, first.body, path)
      }
    }))

  it("matches If-None-Match by weak comparison over a list, as a CDN sends it, and honours If-Range only on the current ETag", () =>
    serving(Served, async (origin) => {
      for (const path of ["master.m3u8", "v0/index.m3u8", "v0/1.m4s"]) {
        const { headers: { etag } } = await responseOf(origin, "t1", path)
        assert.strictEqual((await responseOf(origin, "t1", path, { "if-none-match": `W/${etag}` })).status, 304, path)
        assert.strictEqual((await responseOf(origin, "t1", path, { "if-none-match": `"other", ${etag}` })).status, 304, path)
        assert.strictEqual((await responseOf(origin, "t1", path, { "if-none-match": "*" })).status, 304, path)
      }
      const { headers: { etag } } = await responseOf(origin, "t1", "v0/1.m4s")
      assert.strictEqual((await responseOf(origin, "t1", "v0/1.m4s", { range: "bytes=0-9", "if-range": etag! })).status, 206)
      const stale = await responseOf(origin, "t1", "v0/1.m4s", { range: "bytes=0-9", "if-range": `"stale"` })
      assert.strictEqual(stale.status, 200, "a range cut from bytes the client's validator no longer names would corrupt what it holds")
      assert.strictEqual((await responseOf(origin, "t1", "v0/1.m4s", { range: "bytes=0-9", "if-range": `W/${etag}` })).status, 200, "If-Range compares strongly")
    }))

  it("gives each query its own ETag, and never one to a failure a client could hold on to", () =>
    serving(Served, async (origin) => {
      const whole = await responseOf(origin, "t1", "manifest.mpd")
      const filtered = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=video_height:0-1080`)
      const trimmed = await responseOf(origin, "t1", "manifest.mpd?start=2.08&end=6.08")
      const tags = [whole, filtered, trimmed].map(({ headers }) => headers.etag)
      assert.strictEqual(new Set(tags).size, 3, "three responses, three ETags")
      assert.isUndefined(whole.headers.vary, "a query is part of the URL, so nothing varies by header")

      const refused = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=donut_type:rhododendron`)
      assert.strictEqual(refused.status, 400)
      assert.isUndefined(refused.headers.etag)
      assert.strictEqual(refused.headers["cache-control"], "no-store")
      const conditional = await responseOf(origin, "t1", `manifest.mpd?${AWS_FILTER_PARAM}=donut_type:rhododendron`, { "if-none-match": whole.headers.etag! })
      assert.strictEqual(conditional.status, 400, "a conditional never turns a failure into a 304")
    }))

  it("gives a document a rule decides by the request's headers one ETag per body", async () => {
    const files = { files: [VIDEO, AUDIO] }
    const locked: Stream = { source: files, segments: "ts", protection: keyRuleOf(protection) }
    const byHeader = new Map<string, Stream>([
      ["plain", { source: files }],
      ["dvb", { source: files, dashProfile: "dvb-dash" }],
      ["steered", { source: files, steering: { serverUri: "https://steer.example/s", pathways: [{ id: "a", baseUrl: "https://a.example/" }, { id: "b", baseUrl: "https://b.example/" }] } }],
      ["thumbed", {
        source: files,
        thumbnails: [{ id: "thumbs", tile: { width: 160, height: 90 }, layout: { columns: 3, rows: 1 }, secondsPerTile: 0.5, contentType: "image/jpeg", bandwidth: 12_000, sheet: (n) => `https://sheets.example/${n}.jpg` }]
      }],
      ["subtitled", { source: files, subtitles: [{ format: "webvtt", cues: [], language: "eng", name: "English", kind: "subtitles" }] }],
      ["key-a", { ...locked, keyUri: (named) => `https://a.example/${hexOf(named)}` }],
      ["key-b", { ...locked, keyUri: (named) => `https://b.example/${hexOf(named)}` }]
    ])
    await serving(over(({ request }) => byHeader.get(request.headers.get("x-stream")!)), async (origin) => {
      for (const path of ["master.m3u8", "manifest.mpd", "v0/index.m3u8"]) {
        const served = []
        for (const chosen of byHeader.keys()) served.push({ chosen, ...(await responseOf(origin, "s", path, { "x-stream": chosen })) })
        for (const one of served) {
          for (const other of served) {
            if (one.status === 200 && other.status === 200 && text(one.body) !== text(other.body)) {
              assert.notStrictEqual(one.headers.etag, other.headers.etag, `${path}: ${one.chosen} and ${other.chosen}`)
            }
          }
        }
      }
    })
  })

  it("serves the same segment under the same ETag after a filter is requested in between", () =>
    serving(Served, async (origin) => {
      const before = await responseOf(origin, "t1", "v0/1.m4s")
      await responseOf(origin, "t1", `master.m3u8?${AWS_FILTER_PARAM}=video_height:0-1080`)
      const after = await responseOf(origin, "t1", "v0/1.m4s")
      assert.strictEqual(after.headers.etag, before.headers.etag)
    }))
})

describe("ranges", () => {
  it("responds 206 to a range of a segment and of an init, and 416 for one past the end", () =>
    serving(Served, async (origin) => {
      const whole = await responseOf(origin, "t1", "v0/1.m4s")
      assert.strictEqual(whole.headers["accept-ranges"], "bytes")

      const part = await responseOf(origin, "t1", "v0/1.m4s", { range: "bytes=0-99" })
      assert.strictEqual(part.status, 206)
      assert.strictEqual(part.headers["content-range"], `bytes 0-99/${whole.body.length}`)
      assert.deepStrictEqual(part.body, whole.body.subarray(0, 100))

      const init = await responseOf(origin, "t1", "v0/init.mp4")
      const tail = await responseOf(origin, "t1", "v0/init.mp4", { range: "bytes=-16" })
      assert.strictEqual(tail.status, 206)
      assert.deepStrictEqual(tail.body, init.body.subarray(init.body.length - 16))

      const past = await responseOf(origin, "t1", "v0/1.m4s", { range: `bytes=${whole.body.length}-` })
      assert.strictEqual(past.status, 416)
      assert.strictEqual(past.headers["content-range"], `bytes */${whole.body.length}`)
      assert.strictEqual(past.headers["cache-control"], "no-store")
      assert.strictEqual(past.body.length, 0)
    }))
})

/** The same two renditions under two version-scoped names and URLs, as a deployment that republishes names them. */
const Versioned = over(streamsOf({
  "t1.v1": { source: { files: [`${VIDEO}?v1`, `${AUDIO}?v1`] } },
  "t1.v2": { source: { files: [`${VIDEO}?v2`, `${AUDIO}?v2`] } }
}))

describe("a versioned stream name", () => {
  /** A version names its own URLs, so two versions must never share an address. */
  it("addresses a versioned stream name apart from the same stream at another version", () =>
    serving(Versioned, async (origin) => {
      const [v1, v2] = [await responseOf(origin, "t1.v1", "master.m3u8"), await responseOf(origin, "t1.v2", "master.m3u8")]
      assert.strictEqual(v1.status, 200)
      assert.strictEqual(v2.status, 200)
      assert.notStrictEqual(v1.headers.etag, v2.headers.etag, "two versions, two cache addresses")
    }))
})

/**
 * A host's own fetch — an S3 SDK, its own http client — is how every byte is read, and HTTP is the whole
 * contract: a 404 is not there, a 404 a CDN may keep; a thrown fetch or a 5xx is a store that is unwell.
 */
describe("a host's fetch", () => {
  const STORED = "https://store.example/movie/v0.mp4"
  const fetching = (fetch: (request: Request) => Promise<Response>) =>
    ({ ...SERVE_DEFAULTS, fetch, streamOf: streamsOf({ t1: { source: { files: [STORED] } } }) })
  const holding = (bytes: Uint8Array) => fetching(heldFetch(() => ({ bytes, etag: `"held"` })))

  it("serves a real manifest and a segment from bytes its fetch returned", () =>
    serving(holding(WHOLE), async (origin) => {
      const master = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(master.status, 200, text(master.body))
      assert.include(text(master.body), "v0/index.m3u8")

      const segment = await responseOf(origin, "t1", "v0/1.m4s")
      assert.strictEqual(segment.status, 200)
      assert.isAbove(segment.body.length, 0)
    }))

  it("responds 404 for a file its fetch returns 404 for", () =>
    serving(fetching(async () => new Response(null, { status: 404 })), async (origin) => {
      const response = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(response.status, 404)
      assert.include(text(response.body), "SourceMissing")
    }))

  it("responds 404 when the file goes absent after its first read, where the index is read", () => {
    let reads = 0
    const held = heldFetch(() => ({ bytes: WHOLE, etag: `"held"` }))
    return serving(fetching(async (request) => (reads++ === 0 ? held(request) : new Response(null, { status: 404 }))), async (origin) => {
      const response = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(response.status, 404)
      assert.include(text(response.body), "SourceMissing")
    })
  })

  it("responds 502 for a fetch that throws, which is a store that is unwell and never cacheable", () =>
    serving(fetching(async () => {
      throw new TypeError("fetch failed")
    }), async (origin) => {
      const response = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(response.status, 502)
      assert.strictEqual(response.headers["cache-control"], "no-store")
      assert.include(text(response.body), "SourceUnreadable")
    }))

  it("keeps the source's URL and its signature out of a refusal body", () =>
    serving(({
      ...SERVE_DEFAULTS,
      fetch: async () => new Response(null, { status: 404 }),
      streamOf: streamsOf({ t1: { source: { files: ["https://secret-bucket.s3.example/v0.mp4?X-Amz-Signature=abc"] } } })
    }), async (origin) => {
      const missing = await responseOf(origin, "t1", "master.m3u8")
      const body = text(missing.body)
      assert.strictEqual(missing.status, 404)
      assert.include(body, "SourceMissing")
      assert.notInclude(body, "secret-bucket")
      assert.notInclude(body, "X-Amz-Signature")
    }))

  it("keeps a thrown fetch's text out of a 502 body", () =>
    serving(({
      ...SERVE_DEFAULTS,
      fetch: async () => {
        throw new TypeError("fetch failed https://secret-bucket.s3.example/v0.mp4?X-Amz-Signature=abc")
      },
      streamOf: streamsOf({ t1: { source: { files: ["https://secret-bucket.s3.example/v0.mp4?X-Amz-Signature=abc"] } } })
    }), async (origin) => {
      const response = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(response.status, 502)
      assert.notInclude(text(response.body), "secret-bucket")
      assert.notInclude(text(response.body), "X-Amz-Signature")
    }))

  it("responds 502 for a fetch that returns 503", () =>
    serving(fetching(async () => new Response(null, { status: 503 })), async (origin) => {
      const response = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(response.status, 502)
      assert.include(text(response.body), "SourceUnreadable")
    }))

  /** The publisher's upload, not the store: no retry and no other instance reads it differently. */
  it("responds 422 for bytes cut short of the track they declare", () =>
    serving(holding(WHOLE.slice(0, 200)), async (origin) => {
      const response = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(response.status, 422)
      assert.include(text(response.body), "SourceMalformed")
    }))

  it("responds 501 for media of a format the library reads none of", () =>
    serving(holding(new Uint8Array(4096).fill(7)), async (origin) => {
      const response = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(response.status, 501)
      assert.include(text(response.body), "SourceUnsupported")
    }))

  it("serves a file whose store states no validator under its size", () =>
    serving(fetching(heldFetch(() => ({ bytes: WHOLE, etag: null }))), async (origin) => {
      const master = await responseOf(origin, "t1", "master.m3u8")
      assert.strictEqual(master.status, 200, text(master.body))
    }))

  /**
   * A file replaced under its URL is read at offsets its old index states: the read that sees another
   * validator fails rather than cut the new bytes there, and the next request indexes them afresh.
   */
  it("indexes a file replaced under its URL again, at a new address, rather than cutting it at old offsets", () => {
    let held = { bytes: WHOLE, etag: `"one"` }
    return serving(({ ...SERVE_DEFAULTS, fetch: heldFetch(() => held), sourceCacheBytes: 0, streamOf: streamsOf({ t1: { source: { files: [STORED] } } }) }), async (origin) => {
      const before = await responseOf(origin, "t1", "v0/index.m3u8")
      assert.strictEqual(before.status, 200, text(before.body))
      held = { bytes: new Uint8Array(readFileSync(new URL(SMALL))), etag: `"two"` }
      const stale = await responseOf(origin, "t1", "v0/1.m4s")
      assert.strictEqual(stale.status, 502, "a segment cut at the replaced file's offsets")
      assert.strictEqual(stale.headers["cache-control"], "no-store")
      const after = await responseOf(origin, "t1", "v0/index.m3u8")
      assert.strictEqual(after.status, 200, text(after.body))
      assert.notStrictEqual(after.headers.etag, before.headers.etag, "new bytes, new address")
      assert.strictEqual((await responseOf(origin, "t1", "v0/1.m4s")).status, 200)
    })
  })
})

/**
 * The stream name routes and the sources identify. Everything derived from the bytes — the segment
 * index, the licence, every etag — is addressed by the sources' URLs and validators, so a republish
 * under the same name cannot be served from what was there before, and identical media under two names
 * is described and decrypted once.
 */
describe("a stream's identity apart from its name", () => {
  const published = (withAudio: boolean): Stream => ({ source: { files: withAudio ? [VIDEO, AUDIO] : [VIDEO] } })

  it("serves a republish as a new stream, at a new address", () => {
    let now = published(false)
    return serving(over(({ name }) => name === "movie" ? now : published(false)), async (origin) => {
      const before = await responseOf(origin, "movie", "master.m3u8")
      assert.strictEqual(before.status, 200, text(before.body))
      assert.notInclude(text(before.body), "a0/index.m3u8")

      now = published(true)
      await responseOf(origin, "other", "master.m3u8")

      const after = await responseOf(origin, "movie", "master.m3u8")
      assert.strictEqual(after.status, 200, text(after.body))
      assert.include(text(after.body), "a0/index.m3u8", "the republished bytes, not the ones described before")
      assert.notStrictEqual(after.headers.etag, before.headers.etag, "new stream, new address")
    })
  })

  it("serves one body of bytes under each stream's own protection, looked up on every request", () => {
    const requested: Array<string> = []
    const keyedAs = (name: string, scheme: typeof protection) => (tracks: ReadonlyArray<number>) => {
      requested.push(name)
      return { ...scheme, keys: tracks.map((trackId) => ({ trackId, kid, key })) }
    }
    const layer = over(
      streamsOf({
        tv: { source: { files: [VIDEO] }, protection: keyedAs("tv", protection) },
        phone: { source: { files: [VIDEO] }, protection: keyedAs("phone", cenc) }
      })
    )
    const schemeIn = (init: Uint8Array) => (Buffer.from(init).includes(Buffer.from("cbcs")) ? "cbcs" : "cenc")
    return serving(layer, async (origin) => {
      const [tv, phone] = [await responseOf(origin, "tv", "v0/init.mp4"), await responseOf(origin, "phone", "v0/init.mp4")]
      assert.strictEqual(tv.status, 200, text(tv.body))
      assert.strictEqual(phone.status, 200, text(phone.body))
      assert.strictEqual(schemeIn(tv.body), "cbcs")
      assert.strictEqual(schemeIn(phone.body), "cenc", "the same files, under the scheme this stream states")
      await responseOf(origin, "tv", "v0/init.mp4")
      assert.deepStrictEqual(requested, ["tv", "phone", "tv"], "origin keeps no stream's protection")
    })
  })
})

/**
 * A spliced break is refused by what the playlist carries, and the deployment requested something
 * specific — so it has to hear that it did not get it, rather than be served a playlist quietly
 * missing the ad. The refusal can only be made where the text exists, which is after the manifest is
 * built, so this covers the wiring rather than the stitching.
 */
describe("a spliced ad the playlist cannot carry", () => {
  const ad = {
    map: "https://ads.example/one/init.mp4",
    segments: Array.from({ length: 3 }, (_, index) => ({ uri: `https://ads.example/one/${index}.m4s`, seconds: 4 })),
    codecs: null,
    timeline: null
  }
  const plan = {
    at: 4,
    every: null,
    duration: 8,
    delivery: "spliced",
    signal: "none",
    scte35: { command: "time_signal", hls: [] }
  } as const
  const breaks: ReadonlyArray<PlannedBreak> = [{ asset: "https://ads.example/one/index.m3u8", plan, spliced: ad }]

  it("serves the content in the ad's place, never half spliced, and never a 5xx", () =>
    serving(over(catalogueWith({ breaks: () => breaks })), async (origin) => {
      const playlist = await responseOf(origin, "t1", "v0/index.m3u8")
      assert.strictEqual(playlist.status, 200)
      assert.include(text(playlist.body), "#EXT-X-KEY")
      assert.notInclude(text(playlist.body), "ads.example")
    }))

  it("serves the protected playlist untouched when nothing is spliced", () =>
    serving(Served, async (origin) => {
      const playlist = await responseOf(origin, "t1", "v0/index.m3u8")
      assert.strictEqual(playlist.status, 200)
      assert.include(text(playlist.body), "#EXT-X-KEY")
    }))
})

describe("CMSD", () => {
  it("states the same CMSD-Static to two viewers of one object, whoever they are and whatever they request", () =>
    serving(Served, async (origin) => {
      for (const path of ["master.m3u8", "v0/index.m3u8", "v0/init.mp4", "v0/2.m4s"]) {
        const first = await responseOf(origin, "t1", path, { "user-agent": "a" })
        const second = await responseOf(origin, "t1", path, { "user-agent": "b", range: "bytes=0-9" })
        assert.isDefined(first.headers["cmsd-static"], path)
        assert.strictEqual(second.headers["cmsd-static"], first.headers["cmsd-static"], path)
      }
    }))

  it("names what an object is only where the origin knows it", () =>
    serving(Served, async (origin) => {
      assert.strictEqual((await responseOf(origin, "t1", "master.m3u8")).headers["cmsd-static"], "ot=m,st=v")
      assert.strictEqual((await responseOf(origin, "t1", "v0/init.mp4")).headers["cmsd-static"], "ot=i,st=v")
      assert.strictEqual((await responseOf(origin, "t1", "v0/1.m4s")).headers["cmsd-static"], "st=v")
    }))

  it("writes nothing per request beside the object's own CMSD, cacheable as the body is", () =>
    serving(Served, async (origin) => {
      for (const path of ["master.m3u8", "v0/2.m4s", "v0/init.mp4"]) {
        const first = await responseOf(origin, "t1", path)
        const second = await responseOf(origin, "t1", path)
        assert.notProperty(first.headers, "cmsd-dynamic", path)
        assert.strictEqual(second.headers["cmsd-static"], first.headers["cmsd-static"], `${path} says the same of the object either way`)
      }
    }))
})

describe("what reaches the host's rule", () => {
  it("never calls the rule for a path no stream could hold", () => {
    const requested: Array<string> = []
    const counting: StreamRule = (streamRequest) => {
      requested.push(streamRequest.name)
      return catalogue(streamRequest)
    }
    return serving(over(counting), async (origin) => {
      for (const path of ["wp-login.php", ".env", "v0/", "admin/config.json"]) {
        const response = await responseOf(origin, "probe", path)
        assert.strictEqual(response.status, 404, path)
        assert.strictEqual(response.headers["cache-control"], "no-store", path)
      }
      assert.deepStrictEqual(requested, [], "a guessed path cost the host a lookup")
      assert.strictEqual((await responseOf(origin, "clear", "master.m3u8")).status, 200)
      assert.deepStrictEqual(requested, ["clear"])
    })
  })

  it("serves each stream the rule returns for one name its own bytes, request by request", () => {
    const byDevice: StreamRule = ({ name, request }) =>
      name === "movie" && request.headers.get("x-device") === "tv"
        ? { source: { files: [SMALL] } }
        : { source: { files: [VIDEO] } }
    const own = streamsOf({
      small: { source: { files: [SMALL] } },
      clear: { source: { files: [VIDEO] } }
    })
    return serving(over(byDevice), async (origin) => {
      const tv = await responseOf(origin, "movie", "v0/1.m4s", { "x-device": "tv" })
      const plain = await responseOf(origin, "movie", "v0/1.m4s")
      const againTv = await responseOf(origin, "movie", "v0/1.m4s", { "x-device": "tv" })
      const alone = (name: string) => serving(over(own), (each) => responseOf(each, name, "v0/1.m4s"))
      const [small, clear] = [await alone("small"), await alone("clear")]
      assert.notDeepEqual(small.body, clear.body)
      assert.deepStrictEqual(tv.body, small.body)
      assert.deepStrictEqual(plain.body, clear.body, "a name resolved once for a tv was served the tv's bytes")
      assert.deepStrictEqual(againTv.body, small.body)
    })
  })
})

describe("content steering a stream states", () => {
  const pathways = [{ id: "cdn-a", baseUrl: "https://a.example/" }, { id: "cdn-b", baseUrl: "https://b.example/" }]

  it("names every pathway at the directory of the URL it serves the manifest from", () =>
    serving(over(streamsOf({
      clear: { source: { files: [VIDEO] }, steering: { serverUri: "https://steer.example/s", pathways } }
    })), async (origin) => {
      const master = text((await responseOf(origin, "clear", "master.m3u8")).body)
      assert.include(master, `#EXT-X-CONTENT-STEERING:SERVER-URI="https://steer.example/s",PATHWAY-ID="cdn-a"`)
      assert.include(master, "https://a.example/clear/v0/index.m3u8")
      assert.include(master, "https://b.example/clear/v0/index.m3u8")
      const mpd = text((await responseOf(origin, "clear", "manifest.mpd")).body)
      assert.include(mpd, "https://a.example/clear/")
    }))

  it("refuses a manifest whose steering no player could follow, rather than publishing it", () =>
    serving(over(streamsOf({
      clear: { source: { files: [VIDEO] }, steering: { serverUri: "https://steer.example/s", pathways: [pathways[0]!] } }
    })), async (origin) => {
      const response = await responseOf(origin, "clear", "master.m3u8")
      assert.strictEqual(response.status, 501)
      assert.include(text(response.body), "one pathway is a base URL")
    }))
})

/** Built the way a host builds it: once, not per request. */
describe("serve", () => {
  const using = async (run: (fetch: (url: string, init?: RequestInit) => Promise<globalThis.Response>) => Promise<void>) => {
    const origin = serve({ ...FILE_DEFAULTS, streamOf: catalogue })
    try {
      await run((url, init) => origin.fetch(new Request(`https://cdn.example${url}`, init)))
    } finally {
      await origin.close()
    }
  }

  it("ends the tracking beacons still being sent when it is closed, and waits for them", async () => {
    const aborted: Array<string> = []
    const fetch = (request: Request) => {
      if (!request.url.startsWith("https://track.example/")) return fileFetch(request)
      return new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => {
        aborted.push(request.url)
        reject(request.signal.reason)
      }))
    }
    const origin = serve({ ...FILE_DEFAULTS, fetch, streamOf: catalogueWith({ beacons: [{ at: 0.5, urls: ["https://track.example/start"] }] }) })
    assert.strictEqual((await origin.fetch(new Request("https://cdn.example/t1/v0/1.m4s?sessionId=s1"))).status, 200)
    await origin.close()
    assert.deepStrictEqual(aborted, ["https://track.example/start"])
  })

  it("hashes with the hashing it is given", async () => {
    let digests = 0
    const hashing: Hashing = {
      bytes: (text) => (digests++, nodeHashing.bytes(text)),
      hex: (text) => (digests++, nodeHashing.hex(text)),
      hmac: (secret, text) => (digests++, nodeHashing.hmac(secret, text))
    }
    const origin = serve({ ...FILE_DEFAULTS, streamOf: catalogue, hashing })
    try {
      const response = await origin.fetch(new Request("https://cdn.example/t1/master.m3u8"))
      assert.strictEqual(response.status, 200)
      assert.isAbove(digests, 0)
    } finally {
      await origin.close()
    }
  })

  it("responds to a real Request with a real Response carrying a playlist", () =>
    using(async (fetch) => {
      const response = await fetch("/t1/master.m3u8")
      assert.strictEqual(response.status, 200)
      assert.include(response.headers.get("content-type") ?? "", "mpegurl")
      const text = await response.text()
      assert.isTrue(text.startsWith("#EXTM3U"))
      assert.include(text, "#EXT-X-STREAM-INF")
    }))

  /** A manifest without a length is one whose truncation no client can see. */
  it("states a manifest's length, equal to the body it sends", () =>
    using(async (fetch) => {
      for (const path of ["/t1/master.m3u8", "/t1/v0/index.m3u8", "/t1/manifest.mpd"]) {
        const response = await fetch(path)
        assert.strictEqual(response.status, 200, path)
        const stated = response.headers.get("content-length")
        assert.isNotNull(stated, `${path} states no length, so a transport sends it chunked`)
        assert.strictEqual(Number(stated), (await response.arrayBuffer()).byteLength, path)
      }
    }))

  it("responds to a HEAD with a GET's status and headers and no body, and any other method with a 405", () =>
    using(async (fetch) => {
      const get = await fetch("/t1/master.m3u8")
      const head = await fetch("/t1/master.m3u8", { method: "HEAD" })
      assert.strictEqual(head.status, get.status)
      assert.deepStrictEqual(Object.fromEntries(head.headers), Object.fromEntries(get.headers))
      assert.isNull(head.body)
      const posted = await fetch("/t1/master.m3u8", { method: "POST" })
      assert.strictEqual(posted.status, 405)
      assert.strictEqual(posted.headers.get("allow"), "GET, HEAD")
    }))

  it("carries a conditional request's etag through, and responds 304 on a match", () =>
    using(async (fetch) => {
      const etag = (await fetch("/t1/master.m3u8")).headers.get("etag")
      assert.isNotNull(etag)
      const again = await fetch("/t1/master.m3u8", { headers: { "if-none-match": etag! } })
      assert.strictEqual(again.status, 304)
      assert.strictEqual(await again.text(), "")
    }))

  it("serves segment bytes, and honours a byte range the Request carries", () =>
    using(async (fetch) => {
      const whole = await fetch("/t1/v0/1.m4s")
      assert.strictEqual(whole.status, 200)
      const length = (await whole.arrayBuffer()).byteLength
      assert.isAbove(length, 0)
      const part = await fetch("/t1/v0/1.m4s", { headers: { range: "bytes=0-9" } })
      assert.strictEqual(part.status, 206)
      assert.strictEqual((await part.arrayBuffer()).byteLength, 10)
      assert.strictEqual(part.headers.get("content-range"), `bytes 0-9/${length}`)
    }))

  /** The filter is part of a manifest's cache address, so a lost query string serves the wrong document. */
  it("carries the query through, so a filter addresses its own document", () =>
    using(async (fetch) => {
      const plain = await fetch("/t1/master.m3u8")
      const filtered = await fetch(`/t1/master.m3u8?${AWS_FILTER_PARAM}=video_height:0-720`)
      assert.strictEqual(filtered.status, 200)
      assert.notStrictEqual(filtered.headers.get("etag"), plain.headers.get("etag"))
    }))

  it("responds to a path that names no stream file, and to a file no stream holds, with a 404 and an empty body", () =>
    using(async (fetch) => {
      for (const url of ["/nothing/here", "/t1", "/t1/wp-login.php"]) {
        const response = await fetch(url)
        assert.strictEqual(response.status, 404, url)
        assert.strictEqual(await response.text(), "", url)
      }
    }))
})

describe("a held reload of a rendition that lists no segment yet", () => {
  const channel = liveChannelOf({
    index: {
      stream: "live",
      renditions: [{
        id: "v0",
        kind: "video",
        trackId: 1,
        timescale: 90_000,
        init: { _tag: "AtUrl", url: "https://store.example/init.mp4", range: null },
        codecs: "avc1.64001f",
        bandwidth: 1_000_000,
        width: 1280,
        height: 720,
        language: null,
        segments: []
      }]
    },
    edge: { availabilityStartTime: 0, minimumUpdatePeriod: 2, timeShiftBufferDepth: 30 },
    target: 2,
    partTarget: 0.5,
    keyOf: () => undefined,
    pushedAtOf: () => undefined,
    partialOf: () => ({ n: 5, parts: [{ offset: 0, size: 100, duration: 0.5, independent: true }], hint: null, partTarget: 0.5, duration: 2, retained: new Map() })
  })
  const window: LiveWindow = { revision: 1, passedThrough: false, listed: () => channel }
  const source: LiveSource = {
    window: async () => window,
    latestWindow: async () => window,
    bytesOf: async () => undefined,
    objectOf: async () => undefined
  }

  it("refuses a live stream stating subtitles in every format, MSS among them", async () => {
    const subtitles = { format: "webvtt", cues: [], language: "eng", name: "English", kind: "subtitles" } as const
    const origin = serve({ ...SERVE_DEFAULTS, fetch: () => Promise.reject(new Error("no source bytes are read")), streamOf: streamsOf({ live: { source: { live: source, manifests: LIVE_MANIFESTS }, subtitles: [subtitles] } }) })
    try {
      for (const path of ["master.m3u8", "manifest.mpd", "index.ism/Manifest"]) {
        const response = await origin.fetch(new Request(`https://cdn.example/live/${path}`))
        assert.strictEqual(response.status, 501, path)
        assert.include(await response.text(), "only a finished stream lists", path)
      }
    } finally {
      await origin.close()
    }
  })

  it("weighs the directive against the segment being written, not against a sequence of 1", async () => {
    const origin = serve({ ...SERVE_DEFAULTS, fetch: () => Promise.reject(new Error("no source bytes are read")), streamOf: streamsOf({ live: { source: { live: source, manifests: LIVE_MANIFESTS } } }) })
    try {
      const response = await origin.fetch(new Request("https://cdn.example/live/v0/index.m3u8?_HLS_msn=5&_HLS_part=0"))
      assert.strictEqual(response.status, 200, await response.clone().text())
    } finally {
      await origin.close()
    }
  })

  it("lets go of a held reload when its viewer leaves", async () => {
    let polled: () => void = () => undefined
    const holding = new Promise<void>((resolve) => (polled = resolve))
    const polling: LiveSource = { ...source, latestWindow: async () => (polled(), window) }
    const origin = serve({ ...SERVE_DEFAULTS, clock: testClock(0), fetch: () => Promise.reject(new Error("no source bytes are read")), streamOf: streamsOf({ live: { source: { live: polling, manifests: LIVE_MANIFESTS } } }) })
    try {
      const leaving = new AbortController()
      const held = origin.fetch(new Request("https://cdn.example/live/v0/index.m3u8?_HLS_msn=5&_HLS_part=1", { signal: leaving.signal }))
      await holding
      leaving.abort()
      assert.strictEqual((await held).status, 503, "the clock never moves, so only the viewer leaving ends the hold")
    } finally {
      await origin.close()
    }
  })

  it("refuses a pushed playlist its variant signalling cannot be read out of, rather than pass it through as pushed", async () => {
    const pushed: LiveWindow = { ...window, passedThrough: true }
    const playlist = { bytes: new TextEncoder().encode("#EXTM3U\n#EXT-X-STREAM-INF:\n"), contentType: "application/vnd.apple.mpegurl", revision: "1" }
    const origin = serve({
      ...SERVE_DEFAULTS,
      fetch: () => Promise.reject(new Error("no source bytes are read")),
      streamOf: streamsOf({ live: { source: { live: { ...source, window: async () => pushed, objectOf: async () => playlist }, manifests: LIVE_MANIFESTS } } })
    })
    try {
      const response = await origin.fetch(new Request("https://cdn.example/live/master.m3u8"))
      assert.strictEqual(response.status, 422, await response.clone().text())
      assert.notInclude(await response.text(), "#EXTM3U")
    } finally {
      await origin.close()
    }
  })

  it("refuses a segment its source names but states no revision for, rather than validating it by name alone", async () => {
    const unrevised: LiveWindow = { ...window, listed: () => ({ ...channel, keyOf: () => "seg-4", partialOf: () => undefined, pushedAtOf: () => undefined }) }
    const origin = serve({
      ...SERVE_DEFAULTS,
      fetch: () => Promise.reject(new Error("no source bytes are read")),
      streamOf: streamsOf({ live: { source: { live: { ...source, window: async () => unrevised, latestWindow: async () => unrevised }, manifests: LIVE_MANIFESTS } } })
    })
    try {
      const response = await origin.fetch(new Request("https://cdn.example/live/v0/4.m4s"))
      assert.strictEqual(response.status, 502)
      assert.include(await response.text(), "no revision")
    } finally {
      await origin.close()
    }
  })

  it("serves a source's rejection as SourceUnreadable naming the stream, and one of the origin's own failures as itself", async () => {
    const origin = serve({
      ...SERVE_DEFAULTS,
      fetch: () => Promise.reject(new Error("no source bytes are read")),
      streamOf: streamsOf({
        down: { source: { live: { ...source, window: () => Promise.reject(new Error("the bucket is unreachable")) }, manifests: LIVE_MANIFESTS } },
        gone: { source: { live: { ...source, window: () => Promise.reject(new SourceMissing({ error: "the channel was deleted" })) }, manifests: LIVE_MANIFESTS } }
      })
    })
    try {
      const down = await origin.fetch(new Request("https://cdn.example/down/v0/index.m3u8"))
      assert.strictEqual(down.status, 502)
      assert.include(await down.text(), "live stream down: the bucket is unreachable")
      const gone = await origin.fetch(new Request("https://cdn.example/gone/v0/index.m3u8"))
      assert.strictEqual(gone.status, 404)
      assert.include(await gone.text(), "SourceMissing")
    } finally {
      await origin.close()
    }
  })
})

/** dovi_tool's RPUs over a second of 160x90 HEVC PQ, muxed by GPAC MP4Box: profile 8.1 (`hvc1` + `dvvC`) and profile 5 (`dvh1` + `dvcC`). */
describe("a Dolby Vision stream", () => {
  const RPU = 62
  const servedOf = async (file: string) => {
    const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ dv: { source: { files: [fixture(file)] } } }) })
    try {
      const get = async (path: string) => new Uint8Array(await (await origin.fetch(new Request(`http://origin.test/dv/${path}`))).arrayBuffer())
      const master = text(await get("master.m3u8"))
      const mpd = text(await get("manifest.mpd"))
      const media = uriLines(text(await get("v0/index.m3u8")))
      const init = await get("v0/init.mp4")
      const segments = await Promise.all(media.map((uri) => get(`v0/${uri}`)))
      return { master, mpd, init, served: new Uint8Array(Buffer.concat([init, ...segments])) }
    } finally {
      await origin.close()
    }
  }
  const dolbyVisionOf = async (input: Input) => (await (await input.getPrimaryVideoTrack())!.getDecoderConfig())!.dolbyVision
  const rpusPerFrame = async (input: Input) => {
    const counts: Array<number> = []
    for await (const packet of new EncodedPacketSink((await input.getPrimaryVideoTrack())!).packets()) {
      let rpus = 0
      for (let at = 0; at + 4 < packet.data.length; at += 4 + new DataView(packet.data.buffer, packet.data.byteOffset + at).getUint32(0)) {
        if (((packet.data[at + 4]! >> 1) & 0x3f) === RPU) rpus++
      }
      counts.push(rpus)
    }
    return counts
  }
  const entriesOf = (init: Uint8Array) => ["hvc1", "dvh1", "dvcC", "dvvC"].filter((name) => Buffer.from(init).includes(name))

  for (const { file, entries, profile } of [
    { file: "dolby-vision-8.1.mp4", entries: ["hvc1", "dvvC"], profile: 8 },
    { file: "dolby-vision-5.mp4", entries: ["dvh1", "dvcC"], profile: 5 }
  ]) {
    it(`serves profile ${profile} with the source's configuration record in its init and its RPU in every frame`, async () => {
      using source = new Input({ source: new FilePathSource(new URL(fixture(file)).pathname), formats: ALL_FORMATS })
      const { init, served } = await servedOf(file)
      using output = new Input({ source: new BufferSource(served), formats: ALL_FORMATS })
      assert.deepStrictEqual(entriesOf(init), entries)
      assert.strictEqual((await dolbyVisionOf(source))?.profile, profile)
      assert.deepStrictEqual(await dolbyVisionOf(output), await dolbyVisionOf(source))
      const rpus = await rpusPerFrame(output)
      assert.lengthOf(rpus, 25)
      assert.deepStrictEqual(rpus, rpus.map(() => 1))
    })
  }

  it("states profile 8.1 as its HEVC base, with the Dolby Vision layer as a supplemental codec of brand db1p over PQ, in HLS and DASH", async () => {
    const { master, mpd } = await servedOf("dolby-vision-8.1.mp4")
    const variant = master.split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:"))!
    assert.include(variant, 'CODECS="hvc1.2.4.L30.90"')
    assert.include(variant, 'SUPPLEMENTAL-CODECS="dvh1.08.01/db1p"')
    assert.include(variant, "VIDEO-RANGE=PQ")
    const representation = /<Representation [^>]*>/.exec(mpd)![0]
    assert.include(representation, 'codecs="hvc1.2.4.L30.90"')
    assert.include(representation, 'scte214:supplementalCodecs="dvh1.08.01"')
    assert.include(representation, 'scte214:supplementalProfiles="db1p"')
  })

  it("states profile 5, which has no base a player without Dolby Vision decodes, as the Dolby Vision codec alone", async () => {
    const { master, mpd } = await servedOf("dolby-vision-5.mp4")
    const variant = master.split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:"))!
    assert.include(variant, 'CODECS="dvh1.05.01"')
    assert.notInclude(variant, "SUPPLEMENTAL-CODECS")
    assert.include(variant, "VIDEO-RANGE=PQ")
    const representation = /<Representation [^>]*>/.exec(mpd)![0]
    assert.include(representation, 'codecs="dvh1.05.01"')
    assert.notInclude(mpd, "scte214")
  })
})

describe("a variant's frame rate and average bandwidth", () => {
  const servedOf = async (files: ReadonlyArray<string>) => {
    const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ rates: { source: { files: files.map(fixture) } } }) })
    try {
      const get = async (path: string) => new Uint8Array(await (await origin.fetch(new Request(`http://origin.test/rates/${path}`))).arrayBuffer())
      const bitsPerSecondOf = async (rendition: string) => {
        const playlist = text(await get(`${rendition}/index.m3u8`)).split("\n")
        const seconds = playlist.filter((line) => line.startsWith("#EXTINF:")).reduce((total, line) => total + Number(line.slice(8).split(",")[0]), 0)
        const segments = await Promise.all(playlist.filter((line) => line !== "" && !line.startsWith("#")).map((uri) => get(`${rendition}/${uri}`)))
        return (segments.reduce((total, { length }) => total + length, 0) * 8) / seconds
      }
      const master = text(await get("master.m3u8"))
      return {
        master,
        media: text(await get("v0/index.m3u8")),
        variant: master.split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:"))!,
        mpd: text(await get("manifest.mpd")),
        measured: await Promise.all(files.map((_, at) => bitsPerSecondOf(at === 0 ? "v0" : "a0")))
      }
    } finally {
      await origin.close()
    }
  }
  const attributeOf = (variant: string, name: string) => Number(new RegExp(`[:,]${name}=([0-9.]+)`).exec(variant)?.[1])

  it("states AVERAGE-BANDWIDTH as video and audio bytes over their duration, below the peak, FRAME-RATE as the samples time it, and EXT-X-INDEPENDENT-SEGMENTS in the master and media playlists", async () => {
    const { master, measured: [video, audio], media, mpd, variant } = await servedOf(["cmaf-video-sidx.mp4", "cmaf-audio-sidx.mp4"])
    assert.include(master, "#EXT-X-INDEPENDENT-SEGMENTS")
    assert.include(media, "#EXT-X-INDEPENDENT-SEGMENTS")
    const average = attributeOf(variant, "AVERAGE-BANDWIDTH")
    assert.approximately(average, video! + audio!, average / 1000)
    assert.isBelow(average, attributeOf(variant, "BANDWIDTH"))
    assert.include(variant, "FRAME-RATE=25.000")
    const [videoTag, audioTag] = [...mpd.matchAll(/<Representation [^>]*>/g)].map(([tag]) => tag)
    assert.include(videoTag, 'frameRate="25"')
    assert.notInclude(audioTag, "frameRate")
  })

  it("rounds an NTSC rate to three decimals in HLS and writes it as the exact ratio in DASH, from a progressive source", async () => {
    const { mpd, variant } = await servedOf(["progressive-29.97.mp4"])
    assert.include(variant, "FRAME-RATE=29.970")
    using input = new Input({ source: new FilePathSource(new URL(fixture("progressive-29.97.mp4")).pathname), formats: ALL_FORMATS })
    const track = (await input.getPrimaryVideoTrack())!
    let bytes = 0
    for await (const { data } of new EncodedPacketSink(track).packets()) bytes += data.byteLength
    assert.approximately(attributeOf(variant, "AVERAGE-BANDWIDTH"), (bytes * 8) / (await track.computeDuration()), 1)
    assert.include(/<Representation [^>]*>/.exec(mpd)![0], 'frameRate="30000/1001"')
  })
})

describe("a host callback that throws or rejects", () => {
  const rules: ReadonlyArray<readonly [string, StreamRule, number, string]> = [
    ["a rule that throws", () => {
      throw new Error("rule exploded")
    }, 502, "SourceUnreadable"],
    ["a rule that rejects", () => Promise.reject(new Error("catalogue away")), 502, "SourceUnreadable"],
    ["a rule that rejects with the origin's own failure", () => Promise.reject(new UnknownStream({ error: "withdrawn" })), 404, "UnknownStream"],
    ["a protection that throws", () => ({
      source: { files: [VIDEO] },
      protection: () => {
        throw new Error("protection exploded")
      }
    }), 502, "KeyError"]
  ]

  for (const [label, streamOf, status, tag] of rules) {
    it(`is served as the origin's ${tag} for ${label}`, async () => {
      const origin = serve({ ...FILE_DEFAULTS, streamOf })
      const response = await origin.fetch(new Request("http://origin.test/t1/master.m3u8"))
      assert.strictEqual(response.status, status)
      /** SAFETY: a refusal's body is the failure it names, as JSON. */
      const body = (await response.json()) as { readonly _tag: string; readonly error: string }
      assert.strictEqual(body._tag, tag)
      assert.match(body.error, /exploded|away|withdrawn/)
      await origin.close()
    })
  }
})

const TFXD = "6d1d9b0542d544e680e2141daff757b2"
const TFRF = "d4807ef2ca3946958e5426cb9e46a79f"

/** Each 64-bit field after a version-1 uuid box's version and flags, in the box `uuid` names. */
const uuidFieldsOf = (bytes: Uint8Array, uuid: string) => {
  const at = hexOf(bytes).indexOf(uuid)
  if (at === -1) return undefined
  const box = (at / 2) - 8
  const view = new DataView(bytes.buffer, bytes.byteOffset + box)
  return Array.from({ length: (view.getUint32(0) - 28) / 8 }, (_, n) => Number(view.getBigUint64(28 + n * 8)))
}

describe("MSS", () => {
  const playready = staticProtection({ scheme: "cenc", kid, key, systems: ["playready"] })
  const smoothOrigin = () => serve({
    ...FILE_DEFAULTS,
    streamOf: streamsOf({
      mss: { source: { files: [VIDEO, AUDIO] } },
      pr: { source: { files: [VIDEO, AUDIO] }, protection: keyRuleOf(playready) },
      cbcs: { source: { files: [VIDEO, AUDIO] }, protection: keyRuleOf(protection) }
    })
  })
  const using = async (run: (get: (path: string, headers?: Record<string, string>) => Promise<{ status: number; headers: Headers; body: Uint8Array }>) => Promise<void>) => {
    const origin = smoothOrigin()
    try {
      await run(async (path, headers = {}) => {
        const response = await origin.fetch(new Request(`http://origin.test/${path}`, { headers }))
        return { status: response.status, headers: response.headers, body: new Uint8Array(await response.arrayBuffer()) }
      })
    } finally {
      await origin.close()
    }
  }
  const parsed = (body: Uint8Array) => new DOMParser().parseFromString(text(body), "text/xml").documentElement!
  const chunkTimesOf = (stream: Element) => {
    const times: Array<number> = []
    let next = 0
    for (const c of Array.from(stream.getElementsByTagName("c"))) {
      if (c.getAttribute("t") !== null) next = Number(c.getAttribute("t"))
      for (let repeat = 0; repeat < Number(c.getAttribute("r") ?? 1); repeat++) {
        times.push(next)
        next += Number(c.getAttribute("d"))
      }
    }
    return times
  }

  it("serves the client manifest at index.ism/Manifest, cacheable for its age under an etag", () =>
    using(async (get) => {
      const manifest = await get("mss/index.ism/Manifest")
      assert.strictEqual(manifest.status, 200, text(manifest.body))
      assert.strictEqual(manifest.headers.get("content-type"), "application/vnd.ms-sstr+xml")
      assert.match(manifest.headers.get("cache-control")!, /^public, max-age=\d+$/)
      assert.deepStrictEqual(Array.from(parsed(manifest.body).getElementsByTagName("StreamIndex")).map((each) => each.getAttribute("Type")), ["video", "audio"])
      assert.strictEqual((await get("mss/index.ism/Manifest", { "if-none-match": manifest.headers.get("etag")! })).status, 304)
      assert.strictEqual(manifest.headers.get("cmsd-static"), "ot=m,st=v", "MSS states CMSD-Static as every other response does")
    }))

  it("states the CodecPrivateData of each video rendition as the SPS and PPS its init carries", () =>
    using(async (get) => {
      const init = (await get("mss/v0/init.mp4")).body
      const level = parsed((await get("mss/index.ism/Manifest")).body).getElementsByTagName("QualityLevel")[0]!
      const units = level.getAttribute("CodecPrivateData")!.split("00000001").filter((unit) => unit !== "")
      assert.deepStrictEqual(units.map((unit) => Number.parseInt(unit.slice(0, 2), 16) & 0x1f), [7, 8])
      for (const unit of units) assert.include(hexOf(init), unit.toLowerCase())
    }))

  it("serves every chunk the manifest lists as a moof and mdat that decode from the chunk's time", () =>
    using(async (get) => {
      const root = parsed((await get("mss/index.ism/Manifest")).body)
      for (const [stream, rendition] of [[root.getElementsByTagName("StreamIndex")[0]!, "v0"], [root.getElementsByTagName("StreamIndex")[1]!, "a0"]] as const) {
        const init = (await get(`mss/${rendition}/init.mp4`)).body
        const bitrate = stream.getElementsByTagName("QualityLevel")[0]!.getAttribute("Bitrate")!
        const times = chunkTimesOf(stream)
        assert.isNotEmpty(times)
        for (const time of times) {
          const url = stream.getAttribute("Url")!.replace("{bitrate}", bitrate).replace("{start time}", String(time))
          const fragment = await get(`mss/index.ism/${url}`)
          assert.strictEqual(fragment.status, 200, `${url}: ${text(fragment.body)}`)
          assert.include(fragment.headers.get("cache-control")!, "immutable")
          assert.deepStrictEqual([...iterateIsobmffBoxes(fragment.body)].map(({ type }) => type), ["moof", "mdat"], url)
          const input = new Input({ source: new BufferSource(Buffer.concat([init, fragment.body])), formats: ALL_FORMATS })
          const track = rendition === "v0" ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack()
          const first = await new EncodedPacketSink(track!).getFirstPacket()
          input.dispose()
          assert.closeTo(first!.timestamp, time / 10_000_000, 1e-6, url)
          assert.strictEqual(uuidFieldsOf(fragment.body, TFXD)![0], time, url)
          assert.isUndefined(uuidFieldsOf(fragment.body, TFRF), url)
        }
      }
    }))

  it("addresses a fragment apart from the segment it is cut from, and revalidates it", () =>
    using(async (get) => {
      const stream = parsed((await get("mss/index.ism/Manifest")).body).getElementsByTagName("StreamIndex")[0]!
      const bitrate = stream.getElementsByTagName("QualityLevel")[0]!.getAttribute("Bitrate")!
      const fragment = await get(`mss/index.ism/QualityLevels(${bitrate})/Fragments(video=${chunkTimesOf(stream)[0]})`)
      const segment = await get("mss/v0/1.m4s")
      assert.notStrictEqual(fragment.headers.get("etag"), segment.headers.get("etag"))
      assert.strictEqual((await get(`mss/index.ism/QualityLevels(${bitrate})/Fragments(video=${chunkTimesOf(stream)[0]})`, { "if-none-match": fragment.headers.get("etag")! })).status, 304)
    }))

  it("answers 404 for a fragment no chunk starts at, or at a bitrate no QualityLevel states", () =>
    using(async (get) => {
      const stream = parsed((await get("mss/index.ism/Manifest")).body).getElementsByTagName("StreamIndex")[0]!
      const bitrate = stream.getElementsByTagName("QualityLevel")[0]!.getAttribute("Bitrate")!
      for (const path of [`QualityLevels(${bitrate})/Fragments(video=${chunkTimesOf(stream)[0]! + 1})`, `QualityLevels(1)/Fragments(video=${chunkTimesOf(stream)[0]})`, `QualityLevels(${bitrate})/Fragments(text=0)`]) {
        assert.strictEqual((await get(`mss/index.ism/${path}`)).status, 404, path)
      }
    }))

  it("carries a PlayReady stream's ProtectionHeader, and serves its fragments encrypted under cenc", () =>
    using(async (get) => {
      const manifest = await get("pr/index.ism/Manifest")
      assert.strictEqual(manifest.status, 200, text(manifest.body))
      const header = parsed(manifest.body).getElementsByTagName("ProtectionHeader")[0]!
      assert.strictEqual(header.getAttribute("SystemID"), "9A04F079-9840-4286-AB92-E65BE0885F95")
      assert.include(new TextDecoder("utf-16le").decode(Buffer.from(header.textContent!, "base64")), "<WRMHEADER")
      const stream = parsed(manifest.body).getElementsByTagName("StreamIndex")[0]!
      const bitrate = stream.getElementsByTagName("QualityLevel")[0]!.getAttribute("Bitrate")!
      const fragment = await get(`pr/index.ism/QualityLevels(${bitrate})/Fragments(video=${chunkTimesOf(stream)[0]})`)
      assert.isAbove(mdatOf(fragment.body).length, 0)
      assert.deepStrictEqual(mdatOf(fragment.body), mdatOf((await get("pr/v0/1.m4s")).body))
      assert.notDeepEqual(mdatOf(fragment.body), mdatOf((await get("mss/v0/1.m4s")).body))
      const boxesIn = (bytes: Uint8Array, from: number, to: number): ReadonlyArray<string> =>
        [...iterateIsobmffBoxes(bytes, from, to)].flatMap(({ headerSize, size, start, type }) => [type, ...(type === "moof" || type === "traf" ? boxesIn(bytes, start + headerSize, start + size) : [])])
      assert.include(boxesIn(fragment.body, 0, fragment.body.length), "senc")
    }))

  it("refuses a cbcs stream as MSS, which is encrypted under cenc only", () =>
    using(async (get) => {
      const manifest = await get("cbcs/index.ism/Manifest")
      assert.strictEqual(manifest.status, 501)
      assert.strictEqual(manifest.headers.get("cache-control"), "no-store")
      assert.include(text(manifest.body), "cenc only")
    }))

  describe("live", () => {
    const LIVE_START = 1000
    const channelOver = (init: Uint8Array, segment: Uint8Array, writing: number | undefined): LiveSource => {
      const channel = liveChannelOf({
        index: {
          stream: "live",
          renditions: [{
            id: "v0",
            kind: "video",
            trackId: 1,
            timescale: 90_000,
            init: { _tag: "AtUrl", url: "https://store.example/init.mp4", range: null },
            codecs: "avc1.64000b",
            bandwidth: 14_056,
            width: 160,
            height: 90,
            language: null,
            segments: [500, 501, 502].map((n, at) => ({ n, start: LIVE_START + 2 * at, duration: 2, decodeTime: 0, location: { _tag: "AtUrl" as const, url: `${n}.m4s`, range: null } }))
          }]
        },
        edge: { availabilityStartTime: 0, minimumUpdatePeriod: 2, timeShiftBufferDepth: 30 },
        target: 2,
        partialOf: () => (writing === undefined ? undefined : { n: writing, parts: [], hint: null, partTarget: 0, duration: 2, retained: new Map() })
      })
      const window: LiveWindow = { revision: 7, passedThrough: false, listed: () => channel }
      return {
        window: async () => window,
        latestWindow: async () => window,
        bytesOf: async (key) => (key === "init" ? init : segment),
        objectOf: async () => undefined
      }
    }
    const liveOrigin = async (writing: number | undefined) => {
      const bytes = await new Promise<{ init: Uint8Array; segment: Uint8Array }>((resolve) =>
        using(async (get) => resolve({ init: (await get("mss/v0/init.mp4")).body, segment: (await get("mss/v0/1.m4s")).body })))
      return serve({ ...SERVE_DEFAULTS, fetch: () => Promise.reject(new Error("no source bytes are read")), streamOf: streamsOf({ live: { source: { live: channelOver(bytes.init, bytes.segment, writing), manifests: LIVE_MANIFESTS } } }) })
    }

    it("states the live window: IsLive, the DVR window, and chunks from its first segment to the last with LOOKAHEAD_FRAGMENTS written after it", async () => {
      const origin = await liveOrigin(undefined)
      try {
        const response = await origin.fetch(new Request("http://origin.test/live/index.ism/Manifest"))
        assert.strictEqual(response.status, 200, await response.clone().text())
        assert.match(response.headers.get("cache-control")!, /max-age=/)
        const root = parsed(new Uint8Array(await response.arrayBuffer()))
        assert.strictEqual(root.getAttribute("IsLive"), "TRUE")
        assert.strictEqual(root.getAttribute("DVRWindowLength"), String(30 * 10_000_000))
        const stream = root.getElementsByTagName("StreamIndex")[0]!
        assert.strictEqual(root.getAttribute("LookAheadFragmentCount"), String(LOOKAHEAD_FRAGMENTS))
        assert.deepStrictEqual(chunkTimesOf(stream), [LIVE_START * 10_000_000])
        assert.notStrictEqual(stream.getElementsByTagName("QualityLevel")[0]!.getAttribute("CodecPrivateData"), "")
        const fragment = await origin.fetch(new Request(`http://origin.test/live/index.ism/QualityLevels(14056)/Fragments(video=${LIVE_START * 10_000_000})`))
        assert.strictEqual(fragment.status, 200)
        const body = new Uint8Array(await fragment.arrayBuffer())
        assert.deepStrictEqual([...iterateIsobmffBoxes(body)].map(({ type }) => type), ["moof", "mdat"])
        assert.deepStrictEqual(uuidFieldsOf(body, TFXD), [LIVE_START * 10_000_000, 2 * 10_000_000])
        assert.strictEqual(body[hexOf(body).indexOf(TFRF) / 2 + 20], LOOKAHEAD_FRAGMENTS)
        const after = (at: number) => (LIVE_START + 2 * at) * 10_000_000
        assert.strictEqual((await origin.fetch(new Request(`http://origin.test/live/index.ism/QualityLevels(14056)/Fragments(video=${after(1)})`))).status, 404)
        assert.include(hexOf(body), [after(1), 2e7, after(2), 2e7].map((value) => value.toString(16).padStart(16, "0")).join(""))
      } finally {
        await origin.close()
      }
    })

    it("refuses a fragment still being written, which MSS never lists", async () => {
      const origin = await liveOrigin(502)
      try {
        const fragment = await origin.fetch(new Request(`http://origin.test/live/index.ism/QualityLevels(14056)/Fragments(video=${(LIVE_START + 4) * 10_000_000})`))
        assert.strictEqual(fragment.status, 404)
      } finally {
        await origin.close()
      }
    })
  })
})
