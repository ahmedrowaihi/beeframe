import { type Json } from "beeframe/base/Json"
import { describe, expect, it } from "vitest"
import { decodeOrThrow, array } from "beeframe/schema/Schema"
import { type Gen, NEVER, run, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { failureOf } from "beeframe/gen/Testing"
import { Fault, ProxySource } from "beeframe/spec/media/Spec"
import { LISTED_MAX } from "beeframe/studio/manifest/MpdWalk"
import { nodeSend, PROXY_DEFAULTS, type Remote, remoteOf } from "./Remote.ts"
import { upstreamOf } from "./Upstream.ts"

describe("Upstream.classify", () => {
  const refused = ["http://127.0.0.1:9/a.m3u8", "http://localhost:9/a.m3u8", "http://169.254.169.254/latest/meta-data/", "http://10.1.2.3/a.m3u8", "http://[::1]:9/a.m3u8", "http://[::ffff:127.0.0.1]:9/a.m3u8", "http://[64:ff9b::a9fe:a9fe]/latest/meta-data/", "http://168.63.129.16/a.m3u8"]
  const upstream = upstreamOf(remoteOf(PROXY_DEFAULTS, LISTED_MAX, SYSTEM_CLOCK, nodeSend(PROXY_DEFAULTS)), PROXY_DEFAULTS.classifyTimeoutMs, SYSTEM_CLOCK)
  it.each(refused)("refuses %s unless allowHosts names it", async (url) => {
    const error = await failureOf(upstream.classify(decodeOrThrow(ProxySource, { kind: "proxy", url }), []))
    expect(error._tag).toBe("ProxyNotAllowed")
  })
})

function* never(what: string): Gen<never> {
  throw new Error(`no ${what} is read at create`)
}

const upstreamOver = (playlists: Record<string, string>) => {
  const remote: Remote = {
    *playlist(_, url) {
      const text = playlists[url.pathname]
      return text !== undefined ? { status: 200, text, upstreamMs: 0, url, fetchedAt: 0 } : { status: 404, text: "<html>Not Found</html>", upstreamMs: 0, url, fetchedAt: 0 }
    },
    media: () => never("media"),
    init: () => never("init"),
    timescales: () => never("timescales"),
    segmentStart: () => never("segment")
  }
  return upstreamOf(remote, PROXY_DEFAULTS.classifyTimeoutMs, SYSTEM_CLOCK)
}

const classified = (playlists: Record<string, string>, url: string, faults: ReadonlyArray<Json>) =>
  upstreamOver(playlists).classify(decodeOrThrow(ProxySource, { kind: "proxy", url }), decodeOrThrow(array(Fault), faults))

describe("Upstream.classify on a malformed upstream", () => {
  it("reads an MPD cut short as UpstreamInvalid, not as faults it cannot carry", async () => {
    const error = await failureOf(classified({ "/live/Manifest.mpd": `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S"><Period><AdaptationSet mimeType="video/mp4">` }, "https://cdn.example/live/Manifest.mpd", []))
    expect(error._tag).toBe("UpstreamInvalid")
    expect(error.error).toContain("does not parse")
  })

  it("reads a media playlist the parser finds malformed as UpstreamInvalid when a fault has to read it", async () => {
    const error = await failureOf(classified({
      "/live/master.m3u8": "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv0.m3u8\n",
      "/live/v0.m3u8": "#EXTM3U\n#EXT-X-TARGETDURATION:2\nsegment-1.m4s\n"
    }, "https://cdn.example/live/master.m3u8", [{ kind: "stale-playlist", segment: 1, seconds: 4 }]))
    expect(error._tag).toBe("UpstreamInvalid")
    expect(error.error).toContain("/live/v0.m3u8")
  })

  it("reads a variant that refuses as the status it responded with, not as a playlist that does not parse", async () => {
    const error = await failureOf(classified({ "/live/master.m3u8": "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv0.m3u8\n" }, "https://cdn.example/live/master.m3u8", [{ kind: "stale-playlist", segment: 1, seconds: 4 }]))
    expect(error._tag).toBe("UpstreamUnreachable")
    expect(error.error).toContain("/live/v0.m3u8 responded 404")
  })

  const audioVod = {
    "/live/master.m3u8": "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"en\",URI=\"a.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS=\"avc1.64001f,mp4a.40.2\",AUDIO=\"a\"\nv0.m3u8\n",
    "/live/v0.m3u8": "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment-1.m4s\n",
    "/live/a.m3u8": "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\naudio-1.m4s\n#EXT-X-ENDLIST\n"
  }

  it("refuses a stale-playlist on audio when the audio playlist it would freeze is VOD, though the video variant is live", async () => {
    const error = await failureOf(classified(audioVod, "https://cdn.example/live/master.m3u8", [{ kind: "stale-playlist", segment: 1, seconds: 4, track: "audio" }]))
    expect(error._tag).toBe("UnsupportedUpstream")
    expect(error.error).toBe("This playlist cannot carry the faults.")
    expect(await run(classified(audioVod, "https://cdn.example/live/master.m3u8", [{ kind: "stale-playlist", segment: 1, seconds: 4 }]), NEVER)).toEqual({ ok: true, value: "hls" })
  })

  it("reads a master playlist listing no variant as UpstreamInvalid when a fault has to reload one", async () => {
    const error = await failureOf(classified({ "/live/master.m3u8": "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"en\",URI=\"a.m3u8\"\n" }, "https://cdn.example/live/master.m3u8", [{ kind: "stale-playlist", segment: 1, seconds: 4 }]))
    expect(error._tag).toBe("UpstreamInvalid")
    expect(error.error).toContain("lists no variant")
  })
})
