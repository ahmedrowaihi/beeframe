import { assert, describe, it } from "vitest"
import { requestedFileOf, isStreamingFile, NAME_MAX, routeOf, smoothFileOf } from "./Route.ts"

describe("requestedFileOf", () => {
  it("reads the stream's own documents", () => {
    assert.deepStrictEqual(requestedFileOf("master.m3u8", false), { kind: "master" })
    assert.deepStrictEqual(requestedFileOf("manifest.mpd", false), { kind: "mpd" })
  })

  it("reads a rendition's playlist, init and segments", () => {
    assert.deepStrictEqual(requestedFileOf("v0/index.m3u8", false), { kind: "media", rendition: "v0" })
    assert.deepStrictEqual(requestedFileOf("v0/init.mp4", false), { kind: "init", rendition: "v0", period: undefined })
    assert.deepStrictEqual(requestedFileOf("v0/init.41.mp4", false), { kind: "init", rendition: "v0", period: 41 })
    assert.deepStrictEqual(requestedFileOf("v0/7.m4s", false), { kind: "segment", rendition: "v0", n: 7 })
  })

  it("reads a .ts segment and part only where the stream lists MPEG-TS", () => {
    assert.deepStrictEqual(requestedFileOf("v0/7.ts", true), { kind: "ts", rendition: "v0", n: 7 })
    assert.deepStrictEqual(requestedFileOf("v0/7.2.ts", true), { kind: "tsPart", rendition: "v0", n: 7, part: 2 })
    assert.isUndefined(requestedFileOf("v0/7.ts", false))
    assert.isUndefined(requestedFileOf("v0/7.2.ts", false))
  })

  it("ignores a query, which a CDN or a player may add", () => {
    assert.deepStrictEqual(requestedFileOf("v0/7.m4s?token=abc", false), { kind: "segment", rendition: "v0", n: 7 })
  })

  it("serves nothing else", () => {
    for (const path of ["", "master.mpd", "index.m3u8", "v0", "v0/", "v0/index.mpd", "v0/x.m4s", "v0/7.m4s/extra", "../secret", "v0/../../etc/passwd"]) {
      assert.isUndefined(requestedFileOf(path, false), path)
    }
  })
})

describe("routeOf", () => {
  it("reads the name without the query, so one stream is not reachable under many spellings", () => {
    assert.isUndefined(routeOf("/stream?x=/y/master.m3u8"))
  })

  it("leaves the query on the path, where the selection reads it", () => {
    const route = routeOf("/stream/master.m3u8?filter=x")
    assert.strictEqual(route?.name, "stream")
    assert.strictEqual(route?.path, "master.m3u8?filter=x")
  })

  it("splits a request path into the stream name and everything under it, query and all", () => {
    assert.deepStrictEqual(routeOf("/t1/master.m3u8"), { name: "t1", path: "master.m3u8" })
    assert.deepStrictEqual(routeOf("/t1/v0/7.m4s?start=10"), { name: "t1", path: "v0/7.m4s?start=10" })
    assert.deepStrictEqual(routeOf("/a%20stream/manifest.mpd"), { name: "a stream", path: "manifest.mpd" })
  })

  it("routes nothing else", () => {
    for (const url of ["/health", "/t1", "//master.m3u8", "/", "", "t1/master.m3u8"]) assert.isUndefined(routeOf(url), url)
  })

  it("routes nothing for a malformed percent-escape, rather than throwing where a 404 belongs", () => {
    for (const url of ["/%ZZ/master.m3u8", "/%E0%A4%A/master.m3u8", "/%/master.m3u8"]) {
      assert.isUndefined(routeOf(url), url)
    }
  })

  it("routes nothing for a name that would reach outside its own keys once decoded", () => {
    for (const url of ["/..%2F..%2Fother/master.m3u8", "/%2e%2e/master.m3u8", "/a%00b/master.m3u8", "/a%5Cb/master.m3u8"]) {
      assert.isUndefined(routeOf(url), url)
    }
  })
})

describe("isStreamingFile", () => {
  it("admits manifests, inits, segments, keys, captions and sheets, a query and all", () => {
    for (const path of ["master.m3u8", "manifest.mpd", "v0/init.mp4", "v0/1.m4s", "v0/1.ts", "a0/seg.aac", "k/1.key", "c/1.vtt", "thumbs/1.jpg", "v0/1.m4s?token=a"]) {
      assert.isTrue(isStreamingFile(path), path)
    }
  })

  it("refuses what no stream holds, so a guess never costs a lookup", () => {
    for (const path of ["wp-login.php", ".env", "v0/", "v0/index", "favicon.ico", "master.m3u8.bak", "v0/.m4s"]) {
      assert.isFalse(isStreamingFile(path), path)
    }
  })
})

describe("a trick-play sheet", () => {
  it("is addressed beside the renditions, by its track and number", () => {
    assert.deepStrictEqual(requestedFileOf("thumbs/1.jpg", false), { kind: "sheet", track: "thumbs", n: 1 })
    assert.deepStrictEqual(requestedFileOf("thumbs/12.jpg", false), { kind: "sheet", track: "thumbs", n: 12 })
  })

  /** A sheet and a segment differ by extension alone, so the one must never be read as the other. */
  it("is never confused with a media segment", () => {
    assert.deepStrictEqual(requestedFileOf("v0/1.m4s", false), { kind: "segment", rendition: "v0", n: 1 })
    assert.isUndefined(requestedFileOf("thumbs/1.jpeg", false), "only .jpg addresses a sheet")
    assert.isUndefined(requestedFileOf("thumbs/a.jpg", false))
  })
})

describe("routeOf names", () => {
  it("refuses control characters and names past NAME_MAX", () => {
    assert.isUndefined(routeOf("/a%0Ab/master.m3u8"))
    assert.isUndefined(routeOf("/a%7Fb/master.m3u8"))
    assert.isUndefined(routeOf("/a%C2%85b/master.m3u8"))
    assert.isUndefined(routeOf(`/${"a".repeat(NAME_MAX + 1)}/master.m3u8`))
    assert.strictEqual(routeOf(`/${"a".repeat(NAME_MAX)}/master.m3u8`)?.name.length, NAME_MAX)
  })
})

describe("smoothFileOf", () => {
  it("reads the MSS manifest and a fragment under index.ism, a query and all", () => {
    assert.deepStrictEqual(smoothFileOf("index.ism/Manifest"), { kind: "manifest" })
    assert.deepStrictEqual(smoothFileOf("index.ism/QualityLevels(800000)/Fragments(video=20000000)?token=a"), { kind: "fragment", name: "video", bitrate: 800_000, time: 20_000_000 })
    assert.deepStrictEqual(smoothFileOf("index.ism/QualityLevels(128000)/Fragments(audio_fr=0)"), { kind: "fragment", name: "audio_fr", bitrate: 128_000, time: 0 })
  })

  it("is admitted as a streaming file, though it carries no extension", () => {
    assert.isTrue(isStreamingFile("index.ism/Manifest"))
    assert.isTrue(isStreamingFile("index.ism/QualityLevels(1)/Fragments(video=0)"))
  })

  it("reads nothing else", () => {
    for (const path of ["Manifest", "index.ism", "index.ism/manifest", "other.ism/Manifest", "index.ism/QualityLevels(x)/Fragments(video=0)", "index.ism/QualityLevels(1)/Fragments(video=-1)", "index.ism/QualityLevels(1)/Fragments(video)", "index.ism/QualityLevels(1)/Fragments(video=0)/x"]) {
      assert.isUndefined(smoothFileOf(path), path)
      assert.isFalse(isStreamingFile(path), path)
    }
  })
})
