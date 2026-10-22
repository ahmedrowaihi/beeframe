import { INGEST_DEFAULTS, servedAsPushed } from "beeframe/ingest/Ingest"
import { SERVE_DEFAULTS, type ServeOptions } from "beeframe/packager/Serve"
import { type LiveOrigin, liveOriginOf, served } from "./Served.ts"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { assert, describe, it } from "vitest"

/** A live stream over the receiver, under an origin publishing watermarking variants. */
const liveOrigin = (overrides: Partial<ServeOptions>) =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, publisherOf: servedAsPushed },
    serve: { ...SERVE_DEFAULTS, fetch, ...overrides },
    streamOf: (name, { ingest }) => ({ source: { live: ingest.liveSourceOf(name), manifests: LIVE_MANIFESTS } })
  })

const varying = () => liveOrigin({ variants: [{ variant: 0, subPath: "A" }, { variant: 1, subPath: "B" }] })

describe("a pushed playlist on egress", () => {
  const pushing = ({ receiver }: LiveOrigin, playlist: string) => receiver.put("ch1/v0/index.m3u8", new TextEncoder().encode(playlist), null)

  const liveOn = ({ origin }: LiveOrigin, path: string) => served(origin, "ch1", path)

  it("serves a pushed playlist as it was pushed", async () => {
    await using live = varying()
    await pushing(live, "#EXTM3U\n")
    assert.strictEqual((await liveOn(live, "v0/index.m3u8")).status, 200)
  })

  /** A pushed object leaves before the funnel that writes CMSD, so it states its own, from the type its name claimed. */
  it("states CMSD for a pushed object, by the role its media type names", async () => {
    await using live = varying()
    await pushing(live, "#EXTM3U\n")
    assert.strictEqual((await liveOn(live, "v0/index.m3u8")).headers["cmsd-static"], "ot=m,st=l")
    await live.receiver.put("ch1/a0/seg.aac", new TextEncoder().encode("audio"), null)
    assert.strictEqual((await liveOn(live, "a0/seg.aac")).headers["cmsd-static"], "ot=a,st=l")
    /** A `.m4s` may be muxed or video alone and the receiver never parsed it, so it states no role. */
    await live.receiver.put("ch1/v0/1.m4s", new TextEncoder().encode("segment"), null)
    assert.strictEqual((await liveOn(live, "v0/1.m4s")).headers["cmsd-static"], "st=l")
  })

  const SIGNALLED = `#EXTM3U
#EXT-X-VERSION:9
#EXT-X-TARGETDURATION:2
#EXT-X-WMPACEINFO:URI="pace.json"
#EXT-X-STREAM-INF:BANDWIDTH=800000,WATERMARKING-VARIANT="A"
A/v0/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,WATERMARKING-VARIANT="B"
B/v0/index.m3u8
`

  it("has its variant signalling stripped before a device sees it", async () => {
    await using live = varying()
    await pushing(live, SIGNALLED)
    const response = await liveOn(live, "v0/index.m3u8")
    const text = new TextDecoder().decode(response.body)
    assert.strictEqual(response.status, 200)
    assert.notInclude(text, "WATERMARKING-VARIANT", "a device was told which variants exist")
    assert.notInclude(text, "EXT-X-WMPACEINFO", "a device was handed the pace info's location")
  })

  it("gives a re-pushed playlist of the same length a new validator", async () => {
    await using live = varying()
    const first = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:2.0,\n10.m4s\n"
    const second = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:11\n#EXTINF:2.0,\n11.m4s\n"
    assert.strictEqual(first.length, second.length, "the fixture must collide on length or it proves nothing")
    await pushing(live, first)
    const before = (await liveOn(live, "v0/index.m3u8")).headers.etag
    await pushing(live, second)
    const after = (await liveOn(live, "v0/index.m3u8")).headers.etag
    assert.notStrictEqual(before, after, "a client holding the first would be told 304 and keep a stale playlist")
  })

  it("leaves a playlist carrying no signalling byte for byte as the publisher wrote it", async () => {
    await using live = varying()
    const plainList = "#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n0.m4s\n"
    await pushing(live, plainList)
    const response = await liveOn(live, "v0/index.m3u8")
    assert.strictEqual(new TextDecoder().decode(response.body), plainList, "a publisher's own bytes were reserialised for nothing")
  })
})

