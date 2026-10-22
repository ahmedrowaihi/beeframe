import { describe, expect, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { failureOf, ran, testClock } from "beeframe/gen/Testing"
import { getInitSegmentTimescales, getSegmentDecodeTime } from "mediabunny"
import { decodeCue, ticks } from "beeframe/scte35"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { testBuildsOf } from "../media/Builds.ts"
import { type CoreOptions, coreOptionsAt } from "../platform/Options.ts"
import { ProxySource, Stitch, StreamSpec } from "beeframe/spec/media/Spec"
import { remoteOf, type Send } from "beeframe/studio/proxy/Remote"
import { playlistsOf } from "./Playlists.ts"
import { faultsOf, uriLines } from "../playback/Testing.testing.ts"

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
const DEFAULTS = coreOptionsAt({ dataDir: "./data", assetsDir: "./assets", cacheDir: "./cache" })
const optionsWith = (over: Partial<CoreOptions>): CoreOptions => ({ ...DEFAULTS, proxy: { ...DEFAULTS.proxy, allowHosts: ["cdn.example"] }, ...over })
const playlistsOver = (options: CoreOptions, send: Send) => playlistsOf(options, remoteOf(options.proxy, options.clock, send), testBuildsOf(options.media))
const VOD = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n#EXTINF:2,\ncut.ts\n#EXT-X-ENDLIST\n"
const sourceOf = (url: string) => decodeOrThrow(ProxySource, { kind: "proxy", url })

/** An upstream whose playlists after `/vod.m3u8` send a first chunk and then stall, every request recorded. */
const fake = (over: Partial<CoreOptions> = {}) => {
  const fetches: Array<string> = []
  const playlists = playlistsOver(optionsWith(over), async (url) => {
    fetches.push(url.pathname)
    return new Response(
      url.pathname === "/vod.m3u8" ? VOD : new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode("#EXTM3U\n")) })
    )
  })
  return { fetches, playlists }
}

describe("Playlists against a stalling or busy upstream", () => {
  it("a playlist whose body stalls fails every waiter after 15 seconds, and the failure is not cached", async () => {
    const clock = testClock(0)
    const { fetches, playlists } = fake({ clock })
    /** Moves the test clock a second at a time; a web stream's reads settle on the real clock between steps. */
    const elapse = async (seconds: number) => {
      for (let step = 0; step <= seconds; step++) {
        await sleep(5)
        await ran(clock.adjust(1000))
      }
    }
    const source = sourceOf("https://cdn.example/stall.m3u8")
    const stalls = () => fetches.filter((path) => path === "/stall.m3u8").length
    const load = () => failureOf(playlists.playlist({ endsAt: null, runId: "run_stall", source, faults: [], url: new URL(source.url), format: "hls", stitches: [], clips: [] }))
    const waiters = Promise.all([load(), load()])
    await elapse(15)
    expect((await waiters).map((error) => error._tag)).toEqual(["UpstreamUnreachable", "UpstreamUnreachable"])
    expect(stalls()).toBe(1)
    const again = load()
    await elapse(15)
    await again
    expect(stalls()).toBe(2)
  })

  it("an active run keeps its state however many runs start after it", async () => {
    const { playlists } = fake()
    const source = sourceOf("https://cdn.example/vod.m3u8")
    const load = (runId: string) => ran(playlists.playlist({ endsAt: null, runId, source, faults: faultsOf([{ kind: "status", status: 503, segment: 1 }]), url: new URL(source.url), format: "hls", stitches: [], clips: [] }))
    const id = uriLines((await load("run_active")).text)[0]!.slice("/play/run_active/".length)
    for (let run = 0; run < 1000; run++) {
      await load(`run_${run}`)
      if (run % 100 === 0) expect((await ran(playlists.noteSegment("run_active", id))).video.get(1)).toEqual([id])
    }
    expect((await ran(playlists.noteSegment("run_active", id))).video.get(1)).toEqual([id])
    expect(await ran(playlists.locate("run_active", source, id))).not.toBeNull()
  })
})

/** USP's fMP4 video playlist as VOD: the playlist, each segment's bytes (or, `stalled`, headers and then nothing) and the init segment, every request recorded. */
const uspVod = (segments: "served" | "stalled" = "served", over: Partial<CoreOptions> = {}) => {
  const bodyFor = (url: URL, segment: boolean) => {
    if (url.pathname.endsWith(".m3u8")) return `${fixture("usp-video.m3u8")}#EXT-X-ENDLIST\n`
    if (segment && segments === "stalled") return new ReadableStream<Uint8Array>()
    return new Uint8Array(readFileSync(new URL(`./fixtures/${segment ? "usp-video.m4s" : "usp-video-init.mp4"}`, import.meta.url)))
  }
  const fetches: Array<string> = []
  const playlists = playlistsOver(optionsWith(over), async (url, { headers }) => {
    const segment = /-\d+\.m4s$/.test(url.pathname)
    fetches.push(`${url.pathname} ${headers.range ?? ""}`)
    return new Response(bodyFor(url, segment))
  })
  return { fetches, playlists }
}

const liveUsp = (over: Partial<CoreOptions>) =>
  playlistsOver(optionsWith(over), async (url) => (url.pathname.endsWith(".m3u8") ? new Response(fixture("usp-video.m3u8")) : new Response(null, { status: 404 })))

describe("Playlists.plan", () => {
  it("breaksInBuffer 1 refuses an every that 32 accepts", async () => {
    const source = sourceOf("https://cdn.example/usp/video.m3u8")
    const stitches = [decodeOrThrow(Stitch, { at: 0, duration: 10, every: 60, signal: "daterange" })]
    expect(await failureOf(liveUsp({}).plan(source, stitches, "hls"))).toMatchObject({ _tag: "UpstreamUnreachable" })
    const refused = await failureOf(liveUsp({ breaksInBuffer: 1 }).plan(source, stitches, "hls"))
    expect(refused).toMatchObject({ _tag: "UnsupportedUpstream" })
    expect(refused._tag === "UnsupportedUpstream" ? refused.reasons.join("; ") : "").toMatch(/breaks in the .* live window; at most 1$/)
  })
})

describe("an upstream failure passed through", () => {
  it("names no format for a body that is neither HLS nor an MPD", async () => {
    const source = sourceOf("https://cdn.example/gone.m3u8")
    const playlists = playlistsOver(optionsWith({}), async () => new Response("<html>Not Found</html>", { status: 404 }))
    const served = await ran(playlists.playlist({ endsAt: null, runId: "run_gone", source, faults: [], url: new URL(source.url), format: null, stitches: [], clips: [] }))
    expect([served.status, served.format]).toEqual([404, null])
  })
})

describe("Playlists.plan on a malformed upstream", () => {
  it("refuses an EXT-X-MAP byte range with no offset, rather than reading the init from byte 0", async () => {
    const unanchored = fixture("usp-video.m3u8").replace(/#EXT-X-MAP:URI="([^"]+)"/, `#EXT-X-MAP:URI="$1",BYTERANGE="100"`)
    expect(unanchored).not.toBe(fixture("usp-video.m3u8"))
    const playlists = playlistsOver(optionsWith({}), async (url) => (url.pathname.endsWith(".m3u8") ? new Response(unanchored) : new Response(null, { status: 404 })))
    const stitches = [decodeOrThrow(Stitch, { at: 0, duration: 10, every: 60, signal: "daterange" })]
    const refused = await failureOf(playlists.plan(sourceOf("https://cdn.example/usp/video.m3u8"), stitches, "hls"))
    expect(refused).toMatchObject({ _tag: "UnsupportedUpstream" })
    expect(refused._tag === "UnsupportedUpstream" ? refused.reasons.join("; ") : "").toMatch(/no offset/)
  })

  it("an EXT-X-MAP with no URI fails as UpstreamInvalid, in a plan and in a load signalling SCTE-35, and reads no init", async () => {
    const uriless = `${fixture("usp-video.m3u8").replace(/#EXT-X-MAP:URI="[^"]+"/, `#EXT-X-MAP:BYTERANGE="100@0"`)}#EXT-X-ENDLIST\n`
    expect(uriless).not.toContain("#EXT-X-MAP:URI=")
    const fetched: Array<string> = []
    const playlists = playlistsOver(optionsWith({}), async (url) => {
      fetched.push(url.pathname)
      return url.pathname.endsWith(".m3u8") ? new Response(uriless) : new Response(null, { status: 404 })
    })
    const source = sourceOf("https://cdn.example/usp/video.m3u8")
    const stitches = [decodeOrThrow(Stitch, { at: 2, duration: 5, signal: "scte35" })]
    const clips = [[decodeOrThrow(StreamSpec, { renditions: ["720p"], audio: "video-only" })]]
    const failures = [
      await failureOf(playlists.plan(source, stitches, "hls")),
      await failureOf(playlists.playlist({ endsAt: null, runId: "run_uriless", source, faults: [], stitches, clips, url: new URL(source.url), format: "hls" }))
    ]
    expect(failures).toMatchObject([{ _tag: "UpstreamInvalid" }, { _tag: "UpstreamInvalid", error: expect.stringMatching(/EXT-X-MAP requires URI/) }])
    expect(fetched.every((path) => path.endsWith(".m3u8"))).toBe(true)
  })
})

describe("Playlists over a master that lists many playlists", () => {
  it("refuses more variants than listedMax before fetching any of them, quickly", async () => {
    const fetched: Array<string> = []
    const master = `#EXTM3U\n${Array.from({ length: 10_000 }, (_, i) => `#EXT-X-STREAM-INF:BANDWIDTH=${1000 + i},RESOLUTION=640x360\nv${i}.m3u8\n`).join("")}`
    const playlists = playlistsOver(optionsWith({}), async (url) => {
      fetched.push(url.pathname)
      return new Response(master)
    })
    const source = sourceOf("https://cdn.example/many.m3u8")
    const stitches = [decodeOrThrow(Stitch, { at: 2, duration: 5 })]
    const started = Date.now()
    const refused = await failureOf(playlists.plan(source, stitches, "hls"))
    expect(refused).toMatchObject({ _tag: "UnsupportedUpstream", reasons: [expect.stringContaining(`more than ${DEFAULTS.proxy.listedMax} media playlists`)] })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(fetched).toEqual(["/many.m3u8"])
  })
})

describe("Playlists ad slots", () => {
  it("concurrent requests for a break's slots fetch the replaced segment's head once, and every slot continues from it", async () => {
    const { fetches, playlists } = uspVod()
    const source = sourceOf("https://cdn.example/usp/video.m3u8")
    const stitches = [decodeOrThrow(Stitch, { at: 2, duration: 5, timestamps: "continuous" })]
    const clips = [[decodeOrThrow(StreamSpec, { renditions: ["720p"], audio: "video-only" })]]
    const { text } = await ran(playlists.playlist({ endsAt: null, runId: "run_splice", source, faults: [], stitches, clips, url: new URL(source.url), format: "hls" }))
    const slots = uriLines(text).filter((uri) => uri.includes("/~ad/") && uri.includes("/segment-")).map((uri) => uri.slice("/play/run_splice/".length))
    expect(slots.length).toBeGreaterThan(1)
    const ads = await Promise.all([slots[0]!, slots[0]!, slots[1]!].map((slot) => ran(playlists.ad("run_splice", source, slot, stitches, clips))))
    expect(ads.map((ad) => (getSegmentDecodeTime(ad?.body?.bytes ?? new Uint8Array()) ?? 0) > 0)).toEqual([true, true, true])
    expect(fetches.filter((each) => each.endsWith(" bytes=0-8191"))).toHaveLength(1)
    expect(fetches.filter((each) => each.endsWith("500000.m4s "))).toHaveLength(1)
  }, 60_000)
})

describe("Playlists SCTE-35 splice time", () => {
  const source = sourceOf("https://cdn.example/usp/video.m3u8")
  const stitches = [decodeOrThrow(Stitch, { at: 2, duration: 5, signal: "scte35" })]
  const clips = [[decodeOrThrow(StreamSpec, { renditions: ["720p"], audio: "video-only" })]]
  const load = (playlists: ReturnType<typeof uspVod>["playlists"], runId: string) =>
    ran(playlists.playlist({ endsAt: null, runId, source, faults: [], stitches, clips, url: new URL(source.url), format: "hls" }))
  const dateRanges = (text: string) => text.split("\n").filter((line) => line.startsWith("#EXT-X-DATERANGE:"))
  const outOf = (text: string) => decodeCue(Uint8Array.from(Buffer.from(/SCTE35-OUT=0x([0-9A-F]+)/.exec(text)![1]!, "hex")))
  const headsOf = (fetches: ReadonlyArray<string>) => fetches.filter((each) => each.endsWith(" bytes=0-8191")).length

  it("a fast upstream: the first playlist listing the break already carries SCTE35-OUT at the replaced segment's tfdt", async () => {
    const { fetches, playlists } = uspVod()
    const { text } = await load(playlists, "run_fast")
    const segment = new Uint8Array(readFileSync(new URL("./fixtures/usp-video.m4s", import.meta.url)))
    const init = new Uint8Array(readFileSync(new URL("./fixtures/usp-video-init.mp4", import.meta.url)))
    expect(dateRanges(text)).toHaveLength(2)
    expect(outOf(text)).toMatchObject({ out: true, ptsTime: ticks(getSegmentDecodeTime(segment)! / [...getInitSegmentTimescales(init).values()][0]!), duration: ticks(5), crcValid: true })
    expect(headsOf(fetches)).toBe(1)
  }, 60_000)

  it("a stalled upstream: the first playlist listing the break waits stitchSpliceTimeout, then carries a splice_immediate SCTE35-OUT that later loads never change", async () => {
    const clock = testClock(0)
    const { fetches, playlists } = uspVod("stalled", { stitchSpliceTimeoutMs: 2000, clock })
    let settled = false
    const first = load(playlists, "run_stalled").finally(() => {
      settled = true
    })
    for (let step = 0; step < 600 && !settled; step++) {
      await sleep(20)
      await ran(clock.adjust(100))
    }
    const { text } = await first
    expect(dateRanges(text)).toHaveLength(2)
    expect(outOf(text)).toMatchObject({ out: true, ptsTime: null, duration: ticks(5), crcValid: true })
    const again = await load(playlists, "run_stalled")
    expect(dateRanges(again.text)).toEqual(dateRanges(text))
    expect(headsOf(fetches)).toBe(1)
  }, 60_000)
})
