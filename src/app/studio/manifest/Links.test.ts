import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { escapes, listedAs, type Listing, type ListingDraft, listingsWith, listPath, LISTINGS_KEPT, linksOf, localOf, localPartsOf, withDirectives } from "./Links.ts"

const hashed = (named: string) => createHash("sha256").update(`run_1 ${named}`).digest("hex").slice(0, 10)

const links = (known: (key: string) => boolean) => linksOf({ prefix: "/play/run_1/", localOf: (url, playlist) => localOf(url, playlist, hashed), known })

const FROM = new URL("https://cdn.example/live/hls/rendition.m3u8?token=t")

const MEDIA = ["#EXTM3U", "#EXT-X-MAP:URI=\"init.mp4?token=t\"", "#EXTINF:2,", "seg-1.m4s?token=t", "#EXTINF:2,", "../other/seg-2.m4s", ""].join("\n")

describe("linksOf", () => {
  it("rewrites a playlist's links under the prefix, and lists each one as a later request resolves it", () => {
    const rewriting = links(() => false)
    const text = rewriting.hls(MEDIA, FROM)
    const paths = text.split("\n").flatMap((line) => [...line.matchAll(/\/play\/run_1\/([^"\n]+)/g)].map(([, path]) => path!))
    expect(paths).toEqual([
      `~${hashed("media https://cdn.example/live/hls/")}/init.mp4?token=t`,
      `~${hashed("media https://cdn.example/live/hls/")}/seg-1.m4s?token=t`,
      `~${hashed("media https://cdn.example/live/other/")}/seg-2.m4s`
    ])
    const listed = new Map([["rendition", [rewriting.listing]]])
    expect(listedAs(listed, `${paths[1]!}&CMCD=bl%3D1`)).toBe(paths[1])
    expect(listedAs(listed, `~${hashed("media https://cdn.example/live/hls/")}/seg-9.m4s`)).toBeNull()
  })

  it("maps each key's upstream directory once, and not one the caller already holds", () => {
    const rewriting = links(() => false)
    rewriting.hls(MEDIA, FROM)
    expect([...rewriting.mappings]).toEqual([
      [hashed("media https://cdn.example/live/hls/"), { base: "https://cdn.example/live/hls/", playlist: false }],
      [hashed("media https://cdn.example/live/other/"), { base: "https://cdn.example/live/other/", playlist: false }]
    ])
    const after = links((key) => key === hashed("media https://cdn.example/live/hls/"))
    after.hls(MEDIA, FROM)
    expect([...after.mappings.keys()]).toEqual([hashed("media https://cdn.example/live/other/")])
  })

  it("lists a path no upstream link named without mapping it", () => {
    const rewriting = links(() => false)
    rewriting.list("~ad/break-1/k/slot-0.m4s")
    expect([...rewriting.listing.paths.values()]).toEqual(["~ad/break-1/k/slot-0.m4s"])
    expect(rewriting.mappings.size).toBe(0)
  })
})

const MASTER_FROM = new URL("https://cdn.example/live/hls/master.m3u8?token=t")
const tagged = linksOf({ prefix: "", localOf: (url, playlist) => ({ key: "k", base: "", playlist, path: `[${playlist ? "P" : "M"} ${url.href}]` }), known: () => true })

describe("a playlist's links", () => {
  it("rewrites URI lines and URI attributes and passes every other line through byte for byte", () => {
    const master = [
      "#EXTM3U",
      "## Created with Unified Streaming Platform",
      "#USP-X-TIMESTAMP-MAP:MPEGTS=900000,LOCAL=1970-01-01T00:00:00Z",
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="audio/en.m3u8"`,
      `#EXT-X-SESSION-DATA:DATA-ID="com.x",URI="../meta.json"`,
      `#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key-1",KEYFORMAT="com.apple.streamingkeydelivery"`,
      `#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64001f,mp4a.40.2",AUDIO="a"`,
      "video/720.m3u8?sig=abc",
      `#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="//other.example/iframes.m3u8"`,
      ""
    ].join("\r\n")
    expect(tagged.hls(master, MASTER_FROM).split("\r\n")).toEqual([
      "#EXTM3U",
      "## Created with Unified Streaming Platform",
      "#USP-X-TIMESTAMP-MAP:MPEGTS=900000,LOCAL=1970-01-01T00:00:00Z",
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="[P https://cdn.example/live/hls/audio/en.m3u8]"`,
      `#EXT-X-SESSION-DATA:DATA-ID="com.x",URI="[M https://cdn.example/live/meta.json]"`,
      `#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key-1",KEYFORMAT="com.apple.streamingkeydelivery"`,
      `#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64001f,mp4a.40.2",AUDIO="a"`,
      "[P https://cdn.example/live/hls/video/720.m3u8?sig=abc]",
      `#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="[P https://other.example/iframes.m3u8]"`,
      ""
    ])
  })

  it("in a media playlist, segments, maps and parts are media, rendition reports are playlists, key and interstitial URIs go absolute upstream", () => {
    const media = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:2",
      `#EXT-X-KEY:METHOD=AES-128,URI="keys/k1.bin"`,
      `#EXT-X-MAP:URI="init.mp4"`,
      `#EXT-X-DATERANGE:ID="ad",CLASS="com.apple.hls.interstitial",START-DATE="2026-01-01T00:00:00Z",X-ASSET-URI="ads/a.m3u8"`,
      `#EXT-X-DATERANGE:ID="ads",CLASS="com.apple.hls.interstitial",START-DATE="2026-01-01T00:01:00Z",X-ASSET-LIST="ads/list.json"`,
      "#EXTINF:2,",
      "/abs/seg-1.m4s",
      "#EXTINF:2,",
      "chunk-1:2.ts",
      `#EXT-X-PART:DURATION=0.5,URI="seg-2.m4s",BYTERANGE="10@0"`,
      `#EXT-X-PRELOAD-HINT:TYPE=PART,URI="seg-2.m4s"`,
      `#EXT-X-RENDITION-REPORT:URI="../low/index.m3u8",LAST-MSN=1`
    ].join("\n")
    expect(tagged.hls(media, new URL("https://cdn.example/live/hi/index.m3u8")).split("\n")).toEqual([
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:2",
      `#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/live/hi/keys/k1.bin"`,
      `#EXT-X-MAP:URI="[M https://cdn.example/live/hi/init.mp4]"`,
      `#EXT-X-DATERANGE:ID="ad",CLASS="com.apple.hls.interstitial",START-DATE="2026-01-01T00:00:00Z",X-ASSET-URI="https://cdn.example/live/hi/ads/a.m3u8"`,
      `#EXT-X-DATERANGE:ID="ads",CLASS="com.apple.hls.interstitial",START-DATE="2026-01-01T00:01:00Z",X-ASSET-LIST="https://cdn.example/live/hi/ads/list.json"`,
      "#EXTINF:2,",
      "[M https://cdn.example/abs/seg-1.m4s]",
      "#EXTINF:2,",
      "[M https://cdn.example/live/hi/chunk-1:2.ts]",
      `#EXT-X-PART:DURATION=0.5,URI="[M https://cdn.example/live/hi/seg-2.m4s]",BYTERANGE="10@0"`,
      `#EXT-X-PRELOAD-HINT:TYPE=PART,URI="[M https://cdn.example/live/hi/seg-2.m4s]"`,
      `#EXT-X-RENDITION-REPORT:URI="[P https://cdn.example/live/low/index.m3u8]",LAST-MSN=1`
    ])
  })

  it("makes a content steering server URI absolute to upstream", () => {
    const master = `#EXTM3U\n#EXT-X-CONTENT-STEERING:SERVER-URI="steer.json",PATHWAY-ID="a"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8`
    expect(tagged.hls(master, MASTER_FROM).split("\n").slice(1)).toEqual([
      `#EXT-X-CONTENT-STEERING:SERVER-URI="https://cdn.example/live/hls/steer.json",PATHWAY-ID="a"`,
      "#EXT-X-STREAM-INF:BANDWIDTH=1",
      "[P https://cdn.example/live/hls/v.m3u8]"
    ])
  })

  it("resolves relative URIs against the URL the playlist came from after redirects, not the one requested", () => {
    const redirected = new URL("https://edge-7.example/a/b/master.m3u8")
    expect(tagged.hls("#EXTM3U\n#EXTINF:2,\nseg.ts", redirected)).toBe("#EXTM3U\n#EXTINF:2,\n[M https://edge-7.example/a/b/seg.ts]")
  })
})

const listingOf = (...paths: ReadonlyArray<string>): Listing => {
  const listing: ListingDraft = { paths: new Map(), patterns: [] }
  for (const path of paths) listPath(listing, path)
  return listing
}

describe("listings", () => {
  it("a tail that could leave its key's directory is refused however it is encoded", () => {
    for (const tail of ["%2e%2e/%2e%2e/admin", "a/%2E/b.ts", "..%2F..%2Fadmin", "https://other.example/x", "/admin/secret", "..\\admin", "%E0%A4%A.ts"]) {
      expect(escapes(tail), tail).toBe(true)
    }
    expect(escapes("chunk-1:2.ts?next=../x")).toBe(false)
  })

  it("a path is listed while one of its playlist's last three listings names it or a template matches it", () => {
    const listed = new Map<string, ReadonlyArray<Listing>>()
    const noteListing = (key: string, listing: Listing) => listed.set(key, listingsWith(listed.get(key) ?? [], listing, LISTINGS_KEPT))
    noteListing("hi", listingOf("~k/s-1.ts"))
    noteListing("mpd", { paths: new Map(), patterns: [/^~k\/v\/(\d+)\.m4s$/] })
    expect(listedAs(listed, "~k/s-1.ts?CMCD=bl%3D1")).toBe("~k/s-1.ts")
    expect(listedAs(listed, "~k/v/12.m4s")).toBe("~k/v/12.m4s")
    expect(listedAs(listed, "~k/s-2.ts")).toBeNull()
    for (let n = 2; n <= 4; n++) noteListing("hi", listingOf(`~k/s-${n}.ts`))
    expect(listedAs(listed, "~k/s-1.ts")).toBeNull()
    expect(listedAs(listed, "~k/s-2.ts?_HLS_msn=3&_HLS_part=1")).toBe("~k/s-2.ts")
  })

  it("matches a query the player re-encoded, in order, and responds with the listing's own bytes", () => {
    const raw = "~k/rendition.m3u8?skid=default&signature=NmFi%2Fx+Yg=="
    const listed = new Map([["hi", [listingOf(raw)]]])
    for (const player of [raw, "~k/rendition.m3u8?skid=default&signature=NmFi%2Fx%20Yg%3D%3D&CMCD=sid%3D%22s%22", "~k/rendition.m3u8?skid=default&signature=NmFi/x+Yg%3D%3D"]) {
      expect(listedAs(listed, player), player).toBe(raw)
    }
    for (const player of ["~k/rendition.m3u8?skid=default&signature=NmFi%2Fx%2BYg==", "~k/rendition.m3u8?signature=NmFi%2Fx+Yg==&skid=default"]) {
      expect(listedAs(listed, player), player).toBeNull()
    }
    expect(withDirectives(raw, "~k/rendition.m3u8?signature=x%3D&_HLS_msn=3&CMCD=a&_HLS_part=1")).toBe(`${raw}&_HLS_msn=3&_HLS_part=1`)
    expect(withDirectives("~k/a.m3u8", "~k/a.m3u8?_HLS_skip=YES")).toBe("~k/a.m3u8?_HLS_skip=YES")
  })
})

describe("how far a paused player may lag", () => {
  it("how many listings stay resolvable is the deployment's", () => {
    const kept = listingsWith(listingsWith([], listingOf("~k/s-1.ts"), LISTINGS_KEPT), listingOf("~k/s-2.ts"), LISTINGS_KEPT)

    expect(listedAs(new Map([["hi", kept]]), "~k/s-1.ts")).toBe("~k/s-1.ts")
    expect(listedAs(new Map([["hi", listingsWith(kept, listingOf("~k/s-3.ts"), 1)]]), "~k/s-1.ts")).toBeNull()
  })
})

describe("localPartsOf", () => {
  it("reads back the key and tail localOf wrote, and nothing else", () => {
    const { key, path } = localOf(new URL("https://cdn.example/a/seg.m4s?x=1"), false, () => "k1")
    expect(localPartsOf(path)).toEqual({ key, tail: "seg.m4s?x=1" })
    expect(localPartsOf("seg.m4s")).toBeNull()
    expect(localPartsOf("~k1")).toBeNull()
  })
})
