import { describe, expect, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { createServer } from "node:http"
import type { AddressInfo, LookupFunction } from "node:net"
import { NEVER, run, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { ran, testClock, until } from "beeframe/gen/Testing"
import { ProxySource } from "beeframe/spec/media/Spec"
import { UpstreamUnreachable } from "beeframe/spec/proxy/Errors"
import { LISTED_MAX } from "beeframe/studio/manifest/MpdWalk"
import { nodeSend, pinnedLookup, PROXY_DEFAULTS, type ProxyOptions, remoteOf } from "./Remote.ts"

const sourceOf = (url: string) => decodeOrThrow(ProxySource, { kind: "proxy", url })

const portOf = (address: AddressInfo | string | null) => (address instanceof Object ? address.port : 0)

/** A plain node:http upstream that sends ten bytes of a thousand and then nothing, counting its open sockets. */
const stallingUpstream = () =>
  new Promise<{ readonly close: () => Promise<void>; readonly open: () => number; readonly port: number }>((resolve) => {
    let open = 0
    const server = createServer((_, response) => {
      response.writeHead(200, { "content-length": "1000" })
      response.write(Buffer.alloc(10))
    })
    server.on("connection", (socket) => {
      open++
      socket.on("close", () => open--)
    })
    server.listen(0, "127.0.0.1", () =>
      resolve({
        open: () => open,
        port: portOf(server.address()),
        close: () => new Promise((done) => {
          server.closeAllConnections()
          server.close(() => done())
        })
      }))
  })

const PLAYLIST = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n"

const servingPlaylist = (options: Partial<ProxyOptions>) =>
  remoteOf({ ...PROXY_DEFAULTS, allowHosts: ["cdn.example"], ...options }, LISTED_MAX, SYSTEM_CLOCK, async () => new Response(PLAYLIST))

/** A live MPD whose segments last 4 s but whose last lasts 1 s: its TTL depends on how many segments are read. */
const SHORT_LAST = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT10S">
  <Period id="0" start="PT0S"><AdaptationSet contentType="video" mimeType="video/mp4">
    <SegmentTemplate media="$Time$.m4s" initialization="init.mp4" timescale="1"><SegmentTimeline><S t="0" d="4" r="3"/><S d="1"/></SegmentTimeline></SegmentTemplate>
    <Representation id="v" bandwidth="1"/>
  </AdaptationSet></Period>
</MPD>`

describe("Remote", () => {
  it("reads at most listedMax segments of a timeline to time a live MPD's reuse", async () => {
    const fetchesAfter = async (listedMax: number) => {
      const clock = testClock(0)
      let fetches = 0
      const remote = remoteOf({ ...PROXY_DEFAULTS, allowHosts: ["cdn.example"] }, listedMax, clock, async () => {
        fetches++
        return new Response(SHORT_LAST)
      })
      const source = sourceOf("https://cdn.example/live.mpd")
      await ran(remote.playlist(source, new URL(source.url)))
      await ran(clock.adjust(1000))
      await ran(remote.playlist(source, new URL(source.url)))
      return fetches
    }
    expect(await fetchesAfter(LISTED_MAX), "the longest, 4 s, keeps it 2 s").toBe(1)
    expect(await fetchesAfter(1), "the 1 s last segment alone keeps it 500 ms").toBe(2)
  })

  it("a playlist larger than playlistBytes fails UpstreamTooLarge", async () => {
    const source = sourceOf("https://cdn.example/vod.m3u8")
    const loaded = await run(servingPlaylist({}).playlist(source, new URL(source.url)), NEVER)
    expect(loaded.ok && loaded.value.text).toBe(PLAYLIST)
    const large = await run(servingPlaylist({ playlistBytes: 16 }).playlist(source, new URL(source.url)), NEVER)
    expect(!large.ok && large.error._tag).toBe("UpstreamTooLarge")
  })

  it("refuses IPv4 reached through NAT64, 6to4 or an IPv4-compatible address, and the other reserved ranges, but not public ones", async () => {
    const outcomeOf = async (address: string) => {
      const url = `http://${address.includes(":") ? `[${address}]` : address}/vod.m3u8`
      const loaded = await run(servingPlaylist({ allowHosts: [] }).playlist(sourceOf(url), new URL(url)), NEVER)
      return loaded.ok ? "fetched" : loaded.error._tag
    }
    for (const address of ["64:ff9b::a9fe:a9fe", "64:ff9b:1::808:808", "2002:a9fe:a9fe::1", "2002:a00:1::1", "::a9fe:a9fe", "::127.0.0.1", "::ffff:10.0.0.1", "fec0::1", "ff02::1", "168.63.129.16", "198.18.0.1", "192.0.0.170", "255.255.255.255", "224.0.0.1", "240.0.0.1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "2001::1", "2001:db8::1", "100::1"]) {
      expect(await outcomeOf(address), address).toBe("ProxyNotAllowed")
    }
    for (const address of ["64:ff9b::808:808", "2002:808:808::1", "2606:4700::1111", "8.8.8.8"]) expect(await outcomeOf(address), address).toBe("fetched")
  })

  it("refuses a name whose connect-time resolution is a private address, though the name itself was public", () => {
    const rebinding: LookupFunction = (_host, _options, callback) => callback(null, "10.0.0.5", 4)
    let outcome: NodeJS.ErrnoException | null | undefined
    pinnedLookup([], rebinding)("rebind.example", {}, (error) => {
      outcome = error
    })
    expect(outcome?.code).toBe("ECONNREFUSED")
  })

  it("a media body whose socket sends nothing for the idle limit fails and frees the socket", async () => {
    const stalling = await stallingUpstream()
    try {
      const url = `http://127.0.0.1:${stalling.port}/stall.ts`
      const options = { ...PROXY_DEFAULTS, allowHosts: ["127.0.0.1"], idleTimeoutMs: 200 }
      const remote = remoteOf(options, LISTED_MAX, SYSTEM_CLOCK, nodeSend(options))
      const media = await ran(remote.media(sourceOf(url), new URL(url), "GET", {}))
      const read = await new Response(media.body).arrayBuffer().then(() => null, (cause: unknown) => cause)
      expect(read).toBeInstanceOf(UpstreamUnreachable)
      await until(() => stalling.open() === 0, { timeoutMs: 1000, everyMs: 10 })
      expect(stalling.open()).toBe(0)
    } finally {
      await stalling.close()
    }
  })
})
