import { setTimeout as sleep } from "node:timers/promises"
import { AsyncLocalStorage } from "node:async_hooks"
import { describe, expect, it as vitestIt } from "vitest"
import type { AddressInfo } from "node:net"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { createServer, type IncomingMessage, request as rawRequest, type ServerResponse } from "node:http"
import { DOMParser } from "@xmldom/xmldom"
import { getInitSegmentTimescales, getSegmentDecodeTime, iterateIsobmffBoxes, parseMpd } from "mediabunny"
import { appendFileSync, readFileSync } from "node:fs"
import { type Clock, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { failureOf, ran, testClock, type TestClock } from "beeframe/gen/Testing"
import { AVAILABILITY_START } from "beeframe/studio/livesim/Clock"
import { decodeCue, ticks } from "beeframe/scte35"
import { PTS_WRAP } from "beeframe/base/Numbers"
import { ScenarioSpec, Stitch, StreamSpec } from "beeframe/spec/media/Spec"
import { type Core, testCoreOf } from "beeframe/studio/core/playback/Playback"
import type { Attribute, Tracer } from "beeframe/studio/core/sessions/Trace"
import { type Loopback, served } from "../platform/Loopback.testing.ts"
import { NO_TRACER } from "../platform/Otlp.ts"
import type { Handled } from "../platform/Router.ts"
import { testOptions, uriLines } from "beeframe/studio/core/playback/Testing.testing"

const DEFAULTS = testOptions()
const OPTIONS = { ...DEFAULTS, proxy: { ...DEFAULTS.proxy, allowHosts: ["127.0.0.1", "localhost"] } }

const SIGNED = "Policy=eyJ%2Fa+b%3D%20c&Key-Pair-Id=K2&Signature=z~Y_-%2B"
const EQUALS = "skid=default&signature=NmFi%2Fx+Yg=="

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")

const VOD = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n#EXTINF:2,\ncut.ts\n#EXT-X-ENDLIST\n"
const FLAKY = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT10S" maxSegmentDuration="PT2S"><Period id="P0" start="PT0S"><AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate media="$Number$.m4s" duration="2" startNumber="0"/><Representation id="V" bandwidth="1"/></AdaptationSet></Period></MPD>`
const ENTITY = `<?xml version="1.0"?><!DOCTYPE MPD [<!ENTITY d "PT2S">]>${FLAKY.replace(`minimumUpdatePeriod="PT1S"`, `minimumUpdatePeriod="&d;"`)}`
const SLIDE_SECONDS = 2
/** An hour into the generated live timeline, so its window is full. */
const EPOCH = AVAILABILITY_START * 1000 + 3_600_000

/**
 * A live window ending at the clock's last whole 2 s segment, dated; audio EXTINFs alternate around 2 s like AAC frames, video is exact.
 */
const extinfOf = (track: string, msn: number): number => {
  if (track === "video") return 2
  return track === "audio" && msn % 2 === 1 ? 2.016 : 1.984
}

const slidingPlaylist = (track: "video" | "audio", now: number) => {
  const last = Math.floor(now / 1000 / SLIDE_SECONDS) - 1
  const odd = (msn: number) => track === "audio" && msn % 2 === 1
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6", `#EXT-X-TARGETDURATION:${SLIDE_SECONDS}`, `#EXT-X-MEDIA-SEQUENCE:${last - 5}`, `#EXT-X-MAP:URI="${track}-init.mp4"`]
  for (let msn = last - 5; msn <= last; msn++) {
    const start = msn * SLIDE_SECONDS - (odd(msn) ? 0.016 : 0)
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(start * 1000).toISOString()}`, `#EXTINF:${extinfOf(track, msn)},`, `${track}-${msn}.m4s`)
  }
  return `${lines.join("\n")}\n`
}

const SLIDE_MASTER = [
  "#EXTM3U",
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,URI="audio.m3u8"`,
  `#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.42c01f,mp4a.40.2",RESOLUTION=1280x720,AUDIO="a"`,
  "avc.m3u8",
  `#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS="av01.0.05M.08,mp4a.40.2",RESOLUTION=1280x720,AUDIO="a"`,
  "av1.m3u8",
  ""
].join("\n")

const INIT_TYPE = { headers: { "content-type": "application/octet-stream" } }

const initOf = (track: string) => new Response(new Uint8Array(readFileSync(new URL(`./fixtures/usp-${track}-init.mp4`, import.meta.url))), INIT_TYPE)

const route = (path: string, handle: Handled["handle"]): Handled => ({ method: "GET", path, handle })

/** Upstreams served beside the studio on its own port, so a proxy scenario can point at them; they run on the test's clock. */
const fixturesOf = (hits: Hits, clock: Clock): ReadonlyArray<Handled> => {
  const now = () => clock.now()
  const fileOf = (request: Request, prefix: string) => new URL(request.url).pathname.slice(prefix.length)
  return [
    route("/redirect", async (request) => new Response(null, { status: 302, headers: { location: String(new URL(request.url).searchParams.get("to")) } })),
    route("/signed/master.m3u8", async () => new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmedia.m3u8?${SIGNED}\n`)),
    route("/signed/equals.m3u8", async () => new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmedia.m3u8?${EQUALS}\n`)),
    route("/signed/media.m3u8", async (request) => {
      const { pathname, search } = new URL(request.url)
      return new Response(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#X-URL:${pathname}${search}\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n`)
    }),
    route("/vod/index.m3u8", async () => new Response(VOD)),
    route("/vod/seg.ts", async (request) => new Response(request.headers.get("authorization") ?? "none")),
    route("/vod/cut.ts", async () =>
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(10))
          setTimeout(() => controller.error(new Error("cut")), 50)
        }
      }), { headers: { "content-length": "1000" } })),
    route("/vod/admin.ts", async () => {
      hits.admin++
      return new Response("sibling")
    }),
    route("/admin/secret", async () => {
      hits.admin++
      return new Response("secret")
    }),
    route("/usp/*", async (request) => {
      const { pathname } = new URL(request.url)
      const track = pathname.includes("audio") ? "audio" : "video"
      if (pathname.endsWith("master.m3u8")) return new Response(fixture("usp-master.m3u8"))
      if (pathname.endsWith(".m3u8")) return new Response(fixture(`usp-${track}.m3u8`))
      return initOf(track)
    }),
    route("/slide/*", async (request) => {
      const file = fileOf(request, "/slide/")
      const track = file.startsWith("audio") ? "audio" : "video"
      if (file === "master.m3u8") return new Response(SLIDE_MASTER)
      if (file.endsWith(".m3u8")) return new Response(slidingPlaylist(track, now()))
      if (file.endsWith("-init.mp4")) return initOf(track)
      return new Response(new ReadableStream(), { headers: { "content-length": "1000" } })
    }),
    route("/undated/*", async (request) => {
      const file = fileOf(request, "/undated/")
      const track = file.startsWith("audio") ? "audio" : "video"
      if (file === "master.m3u8") return new Response(SLIDE_MASTER)
      if (file.endsWith("-init.mp4")) return initOf(track)
      return new Response(slidingPlaylist(track, now()).replace(/^#EXT-X-PROGRAM-DATE-TIME:.*\n/gm, ""))
    }),
    route("/keyed/*", async (request) => {
      const file = fileOf(request, "/keyed/")
      const track = file.startsWith("audio") ? "audio" : "video"
      if (file === "master.m3u8") return new Response(SLIDE_MASTER.replace("#EXTM3U\n", "#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI=\"skd://k\",KEYFORMAT=\"com.apple.streamingkeydelivery\"\n"))
      if (file.endsWith("-init.mp4")) return initOf(track)
      return new Response(slidingPlaylist(track, now()))
    }),
    route("/bom.m3u8", async () => new Response("\uFEFF#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n")),
    route("/flaky.mpd", async () => {
      const count = hits.flaky++
      return new Response(count === 0 ? FLAKY : `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic"><Period>`)
    }),
    route("/entity.mpd", async () => new Response(ENTITY)),
    route("/echo.m3u8", async (request) =>
      new Response(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#X-AUTHORIZATION:${request.headers.get("authorization") ?? "none"}\n#X-COOKIE:${request.headers.get("cookie") ?? "none"}\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n`))
  ]
}

interface Hits {
  admin: number
  flaky: number
}

interface Served {
  readonly core: Core
  readonly loopback: Loopback
  readonly clock: TestClock
  readonly hits: Hits
  readonly spans: Array<RecordedSpan>
}

interface RecordedSpan {
  readonly name: string
  readonly attributes: Map<string, Attribute>
  readonly events: Array<{ readonly name: string; readonly attributes: Record<string, Attribute> }>
}

/** Records every span the run's trace is exported as. */
const recordingTracer = (spans: Array<RecordedSpan>): Tracer => ({
  span: ({ name }) => {
    const span: RecordedSpan = { name, attributes: new Map(), events: [] }
    spans.push(span)
    return {
      attribute: (key, value) => void span.attributes.set(key, value),
      event: (eventName, _, attributes) => void span.events.push({ name: eventName, attributes }),
      end: () => {}
    }
  }
})

const suites = new AsyncLocalStorage<Served>()
const current = () => suites.getStore()!
/**
 * The studio over core for one describe, its fixtures on the same port, on a test clock unless \`real\`. Suites run
 * concurrently, so each test reaches its own suite's studio through the \`it\` this returns.
 */
const selfProxy = (options: { readonly real: boolean; readonly traced: boolean }) => {
  const clock = testClock(0)
  const hits = { admin: 0, flaky: 0 }
  const spans: Array<RecordedSpan> = []
  const coreClock: Clock = options.real ? SYSTEM_CLOCK : clock
  const server = served(() => testCoreOf({ ...OPTIONS, clock: coreClock }), { extra: fixturesOf(hits, coreClock), tracer: options.traced ? recordingTracer(spans) : NO_TRACER })
  return (name: string, body: () => Promise<void>, timeout?: number) =>
    vitestIt(name, () => suites.run({ core: server.core, loopback: server.loopback, clock, hits, spans }, body), timeout)
}

const adjust = (ms: number) => ran(current().clock.adjust(ms))

/** Starts a test on a clock-driven server an hour into the live timeline; tests share the clock, so it never moves back. */
const atEpoch = async () => {
  if (current().clock.now() < EPOCH) await ran(current().clock.setTime(EPOCH))
}

const origin = () => current().loopback.url

const created = (spec: Encoded<typeof ScenarioSpec>) => current().core.scenarios.create(decodeOrThrow(ScenarioSpec, spec))

const runIdOf = async (spec: Encoded<typeof ScenarioSpec>) => (await ran(created(spec))).run.id

const proxyOf = (url: string, faults: Encoded<typeof ScenarioSpec>["faults"] = [], headers: Record<string, string> = {}) =>
  runIdOf({ stream: { kind: "proxy", url, headers }, faults })

const get = (url: string, headers: Record<string, string> = {}) => fetch(url.startsWith("http") ? url : `${origin()}${url}`, { headers })
const text = async (url: string) => (await get(url)).text()
const recorded = async (runId: string) => (await ran(current().core.sessions.detail(runId))).requests


/** A request with its path exactly as written: fetch would resolve dot segments before sending. */
const rawStatus = (path: string) =>
  new Promise<number>((resolve, reject) => {
    rawRequest({ host: "127.0.0.1", port: current().loopback.port, path }, (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    }).on("error", reject).end()
  })

/** A plain node:http upstream, for what a fetch handler cannot misbehave at: socket counts and stalls. */
const rawUpstream = (handle: (request: IncomingMessage, response: ServerResponse) => void) =>
  new Promise<{ readonly close: () => Promise<void>; readonly open: () => number; readonly port: number }>((resolve) => {
    let open = 0
    const server = createServer(handle)
    server.on("connection", (socket) => {
      open++
      socket.on("close", () => open--)
    })
    server.listen(0, "127.0.0.1", () =>
      resolve({
        open: () => open,
        // SAFETY: a server listening on a TCP port reports an AddressInfo
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((done) => {
          server.closeAllConnections()
          server.close(() => done())
        })
      }))
  })

const lastMsnOf = (playlist: string) =>
  Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)![1]) + playlist.split("\n").filter((line) => line.startsWith("#EXTINF")).length - 1
const nameOf = (path: string) => path.split("/").at(-1)!
const bytesOf = async (path: string) => new Uint8Array(await (await get(path)).arrayBuffer())
const msnOf = (uri: string) => Number(/-(\d+)\.\w+$/.exec(uri)![1])
const sequenceOf = (playlist: string) => Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)![1])
const rulesOf = async (runId: string) => (await ran(current().core.sessions.detail(runId))).findings.map((finding) => finding.rule)

const liveUpstream = async () => {
  const run = await runIdOf({ stream: { kind: "generated", live: {} } })
  return { run, master: `${origin()}/play/${run}/master.m3u8`, mpd: `${origin()}/play/${run}/master.mpd` }
}

/** With SCTE35_CAPTURE set, each section a test decodes is appended there as JSON lines, for external decoders. */
const sectionOf = (name: string, hex: string) => {
  const bytes = Uint8Array.from(Buffer.from(hex, "hex"))
  if (process.env.SCTE35_CAPTURE !== undefined) appendFileSync(process.env.SCTE35_CAPTURE, `${JSON.stringify({ name, hex: hex.toUpperCase() })}\n`)
  return decodeCue(bytes)!
}
const attributesOf = (line: string) =>
  Object.fromEntries([...line.slice(line.indexOf(":") + 1).matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].map(([, name, value]) => [name!, value!.replace(/^"|"$/g, "")]))
const secondsOf = (segment: Uint8Array, init: Uint8Array) => getSegmentDecodeTime(segment)! / [...getInitSegmentTimescales(init).values()][0]!

/** A stitched HLS playlist's SCTE-35 tags once the return is listed, decoded. */
const scte35Tags = (playlist: string, name: string) => {
  const lines = playlist.split("\n")
  const [out, back] = lines.filter((line) => line.startsWith("#EXT-X-DATERANGE:")).map(attributesOf)
  return {
    lines,
    out: out!,
    back: back!,
    outSection: sectionOf(`${name}-SCTE35-OUT`, out!["SCTE35-OUT"]!.slice(2)),
    inSection: sectionOf(`${name}-SCTE35-IN`, back!["SCTE35-IN"]!.slice(2))
  }
}

const periodXmlOf = (mpd: string, id: string) => new RegExp(`<Period id="${id.replaceAll(".", "\\.")}"[\\s\\S]*?</Period>`).exec(mpd)?.[0] ?? ""
const periodsIn = (mpd: string) => [...mpd.matchAll(/<Period\b[^>]*\bid="([^"]+)"[\s\S]*?<\/Period>/g)].map(([xml, id]) => ({ id: id!, xml }))
const protectionsIn = (xml: string) => xml.match(/<ContentProtection\b[\s\S]*?(?:\/>|<\/ContentProtection>)/g) ?? []

const videoSetOf = (mpd: string) => /<AdaptationSet[^>]*contentType="video"[\s\S]*?<\/AdaptationSet>/.exec(mpd)![0]
const startNumberOf = (mpd: string) => Number(/startNumber="(\d+)"/.exec(videoSetOf(mpd))![1])
const mediaOf = (mpd: string) => /media="([^"]+)"/.exec(videoSetOf(mpd))![1]!
const baseOf = (mpd: string) => /<BaseURL>([^<]+)<\/BaseURL>/.exec(mpd)![1]!
const entriesOf = (mpd: string) => [...videoSetOf(mpd).matchAll(/<S\b[^>]*\/>/g)].map(([entry]) => entry)

describe("real sockets and deadlines", { timeout: 120_000 }, () => {
  const it = selfProxy({ real: true, traced: false })
  it("status and delay faults hit segment n counted from the run's first playlist load, and status never reaches upstream", async () => {
      const upstream = await liveUpstream()
      const window = uriLines(await text(`/play/${upstream.run}/${uriLines(await text(`/play/${upstream.run}/master.m3u8`))[0]}`)).length
      const run = await proxyOf(upstream.master, [
        { kind: "status", status: 503, segment: window - 1 },
        { kind: "delay", ms: 400, segment: window }
      ])
      const master = await text(`/play/${run}/master.m3u8`)
      const [first, second, third] = uriLines(await text(uriLines(master)[0]!)).slice(window - 3, window)
      expect(third).toBeDefined()

      const faulted = await get(second!)
      expect(faulted.status).toBe(503)
      expect(await faulted.json()).toEqual({ error: `Injected fault: 503 on ${second!.slice(`/play/${run}/`.length)}.` })
      expect((await get(first!)).status).toBe(200)
      expect((await get(third!)).status).toBe(200)
      const audio = /URI="([^"]+)"/.exec(master)![1]!
      expect((await get(uriLines(await text(audio))[window - 2]!)).status).toBe(200)

      const requests = await recorded(run)
      const byName = (path: string) => requests.find((request) => request.file === path.slice(`/play/${run}/`.length))!
      expect(byName(second!)).toMatchObject({ status: 503, upstreamMs: null, upstreamStatus: null, faults: [{ kind: "status", segment: window - 1 }] })
      expect(byName(third!).faults).toMatchObject([{ kind: "delay", segment: window }])
      expect(byName(third!).handledMs).toBeGreaterThanOrEqual(390)
      expect(byName(third!).upstreamMs).toBeLessThan(byName(third!).handledMs - 300)
      expect((await recorded(upstream.run)).map((request) => request.file)).not.toContain(nameOf(second!))
  })

  it("a body upstream cuts midway ends the player's connection and marks the recorded request", async () => {
      const run = await proxyOf(`${origin()}/vod/index.m3u8`)
      const cut = uriLines(await text(`/play/${run}/master.m3u8`))[1]!
      const response = await get(cut)
      expect(response.status).toBe(200)
      await expect(response.arrayBuffer()).rejects.toThrow()
      await sleep(200)
      expect((await recorded(run)).find((request) => request.file.endsWith("cut.ts"))?.cut).toContain("failed")
  })

  it("a 304, or a 416 from truncate, frees its upstream connection instead of leaving the body unread", async () => {
      const leaky = await rawUpstream((request, response) => {
        if (request.url === "/index.m3u8") return void response.end("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n")
        if (request.headers["if-none-match"] !== undefined) return void response.writeHead(304, { etag: `"x"` }).end()
        response.writeHead(206, { "content-range": "bytes 600000-999999/1000000", "content-length": 400_000 }).end(Buffer.alloc(400_000))
      })
      const segmentOf = (run: string) => text(`/play/${run}/master.m3u8`).then((playlist) => uriLines(playlist)[0]!)
      const clean = await segmentOf(await proxyOf(`http://127.0.0.1:${leaky.port}/index.m3u8`, []))
      const truncated = await segmentOf(await proxyOf(`http://127.0.0.1:${leaky.port}/index.m3u8`, [{ kind: "truncate", segment: 1 }]))
      for (let attempt = 0; attempt < 5; attempt++) {
        expect((await get(clean, { "if-none-match": `"x"` })).status).toBe(304)
        expect((await get(truncated, { range: "bytes=600000-999999" })).status).toBe(416)
      }
      await sleep(300)
      expect(leaky.open()).toBeLessThanOrEqual(2)
      await leaky.close()
  })

  it("sequence-shift maps a blocking reload's _HLS_msn back to upstream's numbering", async () => {
      const upstream = await runIdOf({ stream: { kind: "generated", live: { lowLatency: true } } })
      const run = await proxyOf(`${origin()}/play/${upstream}/master.m3u8`, [{ kind: "sequence-shift", segment: 1, by: 1000 }])
      const variant = uriLines(await text(`/play/${run}/master.m3u8`))[0]!
      const next = lastMsnOf(await text(variant)) + 1
      const response = await get(`${variant}${variant.includes("?") ? "&" : "?"}_HLS_msn=${next}`)
      expect(response.status).toBe(200)
      expect(lastMsnOf(await response.text())).toBeGreaterThanOrEqual(next)
  }, 30_000)

  it("an ad slot whose replaced upstream segment never responds fails within the splice deadline, recorded with its break", async () => {
      const { run } = await ran(created({
        stream: { kind: "proxy", url: `${origin()}/slide/master.m3u8` },
        stitches: [{ at: 0, duration: 4, timestamps: "continuous" }]
      }))
      const video = uriLines(await text(`/play/${run.id}/master.m3u8`))[0]!
      let slot: string | undefined
      for (let poll = 0; poll < 20 && slot === undefined; poll++) {
        slot = uriLines(await text(video)).find((uri) => uri.includes("/~ad/"))
        if (slot === undefined) await sleep(500)
      }
      const started = current().clock.now()
      expect((await get(slot!)).status).toBe(504)
      expect(current().clock.now() - started).toBeLessThan(12_000)
      const failed = (await recorded(run.id)).find((request) => request.file.includes("~ad/") && request.status === 504)
      expect(failed?.stitch).toMatchObject({ break: "0.0", track: "video" })
  }, 30_000)
})

describe("proxying a generated live stream on 127.0.0.1", { timeout: 120_000, concurrent: false }, () => {
  const it = selfProxy({ real: false, traced: false })
  it("rewrites every URI under the run, passes Range through to upstream bytes, and records upstreamMs", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const run = await proxyOf(upstream.master)
      const master = await text(`/play/${run}/master.m3u8`)
      expect(uriLines(master).length).toBeGreaterThan(0)
      expect(uriLines(master).every((line) => line.startsWith(`/play/${run}/~`))).toBe(true)
      expect(master).toMatch(new RegExp(`URI="/play/${run}/~[0-9a-f]{10}/`))

      const media = await text(uriLines(master)[0]!)
      expect(media).toMatch(new RegExp(`#EXT-X-MAP:URI="/play/${run}/~[0-9a-f]{10}/init-`))
      const segment = uriLines(media).at(-1)!
      const proxied = await get(segment, { range: "bytes=10-109" })
      const direct = await get(`/play/${upstream.run}/${nameOf(segment)}`, { range: "bytes=10-109" })
      expect(proxied.status).toBe(206)
      expect(proxied.headers.get("content-range")).toBe(direct.headers.get("content-range"))
      expect(new Uint8Array(await proxied.arrayBuffer())).toEqual(new Uint8Array(await direct.arrayBuffer()))

      const refused = await get(`/play/${run}/master.mpd`)
      expect(refused.status).toBe(422)
      expect(await refused.json()).toEqual({ error: "This run proxies HLS; play run.playback.hls.", reasons: ["the upstream is HLS"] })
      expect((await get(`/play/${run}/~0123456789/nope.m4s`)).status).toBe(404)
      const requests = await recorded(run)
      expect(requests[0]).toMatchObject({ file: "master.m3u8", status: 200, upstreamStatus: 200 })
      expect(requests[2]).toMatchObject({ range: "bytes=10-109", status: 206, upstreamStatus: 206, faults: [] })
      expect(requests[2]!.upstreamMs).toBeGreaterThanOrEqual(0)
      expect(requests[2]!.upstreamMs).toBeLessThanOrEqual(requests[2]!.handledMs)
      expect((await recorded(upstream.run)).map((request) => request.file)).toContain(nameOf(segment))
  })

  it("follows a redirect, resolves relative URIs against where it landed, and re-checks every hop", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const base = origin()
      const run = await proxyOf(`${base}/redirect?to=${encodeURIComponent(`/play/${upstream.run}/master.m3u8`)}`)
      const media = await get(uriLines(await text(`/play/${run}/master.m3u8`))[0]!)
      expect(media.status).toBe(200)
      expect(await media.text()).toContain("#EXTINF")

      const metadata = `${base}/redirect?to=${encodeURIComponent("http://169.254.169.254/latest/meta-data/")}`
      const error = await failureOf(created({ stream: { kind: "proxy", url: metadata } }))
      expect(error._tag).toBe("ProxyNotAllowed")
  })

  it("a live playlist is never staler than one target duration", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const run = await proxyOf(upstream.master)
      const variant = uriLines(await text(`/play/${run}/master.m3u8`))[0]!
      const direct = `/play/${upstream.run}/${nameOf(variant)}`
      for (let reload = 0; reload < 5; reload++) {
        const proxied = lastMsnOf(await text(variant))
        expect(proxied).toBeGreaterThanOrEqual(lastMsnOf(await text(direct)) - 1)
        await adjust(1500)
      }
  }, 30_000)

  it("sends the spec's headers only to the scenario's origin, and never the player's cookies or authorization", async () => {
      await atEpoch()
      const base = origin()
      const player = { cookie: "player=1", authorization: "Bearer player" }
      const same = await proxyOf(`${base}/echo.m3u8`, [], { authorization: "Bearer spec" })
      const echoed = await get(`/play/${same}/master.m3u8`, player).then((response) => response.text())
      expect(echoed).toContain("#X-AUTHORIZATION:Bearer spec\n#X-COOKIE:none")

      const elsewhere = `${base}/redirect?to=${encodeURIComponent(`${base.replace("127.0.0.1", "localhost")}/echo.m3u8`)}`
      const other = await proxyOf(elsewhere, [], { authorization: "Bearer spec" })
      expect(await text(`/play/${other}/master.m3u8`)).toContain("#X-AUTHORIZATION:none\n#X-COOKIE:none")
  })

  it("serves only what the run's playlists listed: no dot segments, absolute tails, siblings or another run's key", async () => {
      await atEpoch()
      const base = origin()
      const run = await proxyOf(`${base}/vod/index.m3u8`, [], { authorization: "Bearer spec" })
      const segment = uriLines(await text(`/play/${run}/master.m3u8`))[0]!
      expect(await text(segment)).toBe("Bearer spec")
      const key = /~[0-9a-f]{10}/.exec(segment)![0]
      const hits = current().hits.admin
      for (const tail of ["%2e%2e/admin/secret", "%2E%2E%2Fadmin%2Fsecret", "../admin/secret", `${base}/admin/secret`, "admin.ts", "index.m3u8"]) {
        expect(await rawStatus(`/play/${run}/${key}/${tail}`), tail).toBe(404)
      }
      const other = await proxyOf(`${base}/vod/index.m3u8`, [], { authorization: "Bearer other" })
      await text(`/play/${other}/master.m3u8`)
      expect(await rawStatus(`/play/${other}/${segment.slice(`/play/${run}/`.length)}`)).toBe(404)
      expect(current().hits.admin).toBe(hits)
  })

  it("a playlist with a byte order mark is still rewritten line by line", async () => {
      await atEpoch()
      const run = await proxyOf(`${origin()}/bom.m3u8`)
      expect((await text(`/play/${run}/master.m3u8`)).split("\n").slice(0, 2)).toEqual(["#EXTM3U", "#EXT-X-TARGETDURATION:2"])
  })

  it("strips the player's CMCD from a signed query without re-encoding the rest", async () => {
      await atEpoch()
      const run = await proxyOf(`${origin()}/signed/master.m3u8`)
      const media = uriLines(await text(`/play/${run}/master.m3u8`))[0]!
      expect(media.endsWith(`/media.m3u8?${SIGNED}`)).toBe(true)
      const echoed = await text(media.replace("?Policy", `?CMCD=${encodeURIComponent(`bl=2000,sid="s"`)}&Policy`))
      expect(echoed).toContain(`#X-URL:/signed/media.m3u8?${SIGNED}\n`)
  })

  it("a player that re-encodes a signed query is served, and upstream receives the query's original bytes", async () => {
      await atEpoch()
      const run = await proxyOf(`${origin()}/signed/equals.m3u8`)
      const media = uriLines(await text(`/play/${run}/master.m3u8`))[0]!
      expect(media.endsWith(`/media.m3u8?${EQUALS}`)).toBe(true)
      const response = await get(media.replace(`?${EQUALS}`, `?skid=default&signature=NmFi%2Fx%20Yg%3D%3D&CMCD=${encodeURIComponent(`sid="s"`)}`))
      expect(response.status).toBe(200)
      expect(await response.text()).toContain(`#X-URL:/signed/media.m3u8?${EQUALS}\n`)
  })

  it("a status fault on segment n hits its low-latency parts, and upstream never sees them", async () => {
      await atEpoch()
      const upstream = await runIdOf({ stream: { kind: "generated", live: { lowLatency: true } } })
      const count = uriLines(await text(`/play/${upstream}/${uriLines(await text(`/play/${upstream}/master.m3u8`))[0]}`)).length
      const faulted = [1, 2, 3, 4].map((ahead) => count + ahead)
      const run = await proxyOf(
        `${origin()}/play/${upstream}/master.m3u8`,
        faulted.map((segment) => ({ kind: "status" as const, status: 503, segment }))
      )
      const variant = uriLines(await text(`/play/${run}/master.m3u8`))[0]!
      let msn0: number | null = null
      let part: { readonly uri: string; readonly range: string; readonly segment: number } | null = null
      for (let poll = 0; poll < 60 && part === null; poll++) {
        const media = await text(variant)
        msn0 ??= sequenceOf(media)
        const lines = media.split("\n")
        const trailing = lines.slice(lines.indexOf(uriLines(media).at(-1)!) + 1).find((line) => line.startsWith("#EXT-X-PART:"))
        const [, uri] = /URI="([^"]+)"/.exec(trailing ?? "") ?? []
        const [, length, offset] = /BYTERANGE="(\d+)@(\d+)"/.exec(trailing ?? "") ?? []
        const segment = sequenceOf(media) + uriLines(media).length - msn0 + 1
        if (uri !== undefined && faulted.includes(segment)) {
          part = { uri, range: `bytes=${offset}-${Number(offset) + Number(length) - 1}`, segment }
        } else await adjust(200)
      }
      expect(part).not.toBeNull()
      const response = await get(part!.uri, { range: part!.range })
      expect(response.status).toBe(503)
      const requests = await recorded(run)
      expect(requests.find((request) => request.range === part!.range)).toMatchObject({ status: 503, upstreamStatus: null, faults: [{ kind: "status", segment: part!.segment }] })
      expect((await recorded(upstream)).map((request) => request.range)).not.toContain(part!.range)
  }, 30_000)

  it("stale-playlist: a polling client gets the same playlist for `seconds`, then upstream's again; reloading it too fast is a finding", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const run = await proxyOf(upstream.master, [{ kind: "stale-playlist", segment: 1, seconds: 6 }])
      const variant = uriLines(await text(`/play/${run}/master.m3u8`))[0]!
      const frozen = await text(variant)
      for (let poll = 0; poll < 6; poll++) {
        await adjust(500)
        expect(await text(variant)).toBe(frozen)
      }
      await adjust(4000)
      expect(await text(variant)).not.toBe(frozen)
      const reloads = (await recorded(run)).filter((request) => request.file !== "master.m3u8")
      expect(reloads.map((request) => request.faults[0]?.kind ?? null)).toEqual([null, ...Array(6).fill("stale-playlist"), null])
      expect(reloads[0]!.targetDuration).toBe(Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(frozen)![1]))
      expect(await rulesOf(run)).toContain("stale-playlist-reload")
  }, 30_000)

  it("refuses stale-playlist on a VOD playlist, given the media playlist or its master", async () => {
      await atEpoch()
      for (const path of ["/vod/index.m3u8", "/signed/master.m3u8"]) {
        const error = await failureOf(created({ stream: { kind: "proxy", url: `${origin()}${path}` }, faults: [{ kind: "stale-playlist", segment: 1, seconds: 6 }] }))
        expect(error).toMatchObject({ _tag: "UnsupportedUpstream", reasons: [expect.stringContaining("VOD playlist")] })
      }
  })

  it("drop-segment and gap: segment n leaves every video playlist or gains EXT-X-GAP, and requesting it anyway is a finding", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const run = await proxyOf(upstream.master, [{ kind: "drop-segment", segment: 2 }, { kind: "gap", segment: 3 }])
      const master = await text(`/play/${run}/master.m3u8`)
      const media = await text(uriLines(master)[0]!)
      const [first, third] = uriLines(media)
      const msn0 = msnOf(first!)
      expect(uriLines(media).map(msnOf).slice(0, 3)).toEqual([msn0, msn0 + 2, msn0 + 3])
      expect(media.split("\n")[media.split("\n").indexOf(third!) - 1]).toBe("#EXT-X-GAP")
      const audio = uriLines(await text(/URI="([^"]+)"/.exec(master)![1]!)).map(msnOf)
      expect(audio[1]).toBe(audio[0]! + 1)

      const dropped = first!.replace(/-\d+(\.\w+)$/, `-${msn0 + 1}$1`)
      expect((await get(dropped)).status).toBe(200)
      expect((await get(third!)).status).toBe(404)
      const requests = await recorded(run)
      const byPath = (path: string) => requests.find((request) => `/play/${run}/${request.file}` === path)
      expect(byPath(dropped)).toMatchObject({ status: 200, faults: [{ kind: "drop-segment", segment: 2 }] })
      expect(byPath(third!)).toMatchObject({ status: 404, upstreamStatus: null, faults: [{ kind: "gap", segment: 3 }] })
      expect((await rulesOf(run)).sort()).toEqual(["dropped-segment-requested", "gap-segment-requested"])
  })

  it("sequence-shift: a polling client sees EXT-X-MEDIA-SEQUENCE jump by `by` once segment n is listed, over the same URIs", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const direct = await text(`/play/${upstream.run}/${uriLines(await text(`/play/${upstream.run}/master.m3u8`))[0]}`)
      const offset = sequenceOf(direct) - msnOf(uriLines(direct)[0]!)
      const offsetOf = (playlist: string) => sequenceOf(playlist) - msnOf(uriLines(playlist)[0]!)
      const count = uriLines(direct).length
      const run = await proxyOf(upstream.master, [{ kind: "sequence-shift", segment: count + 1, by: 1000 }])
      const variant = uriLines(await text(`/play/${run}/master.m3u8`))[0]!
      const first = await text(variant)
      expect(offsetOf(first)).toBe(offset)
      const target = msnOf(uriLines(first)[0]!) + count
      let polled = first
      for (let poll = 0; poll < 20 && msnOf(uriLines(polled).at(-1)!) < target; poll++) {
        await adjust(500)
        polled = await text(variant)
      }
      expect(msnOf(uriLines(polled).at(-1)!)).toBeGreaterThanOrEqual(target)
      expect(offsetOf(polled)).toBe(offset + 1000)
      expect((await recorded(run)).at(-1)!.faults).toMatchObject([{ kind: "sequence-shift", by: 1000 }])
  }, 30_000)
})

describe("stitching an ad into a proxied live HLS stream", { timeout: 120_000, concurrent: false }, () => {
  const it = selfProxy({ real: false, traced: false })
  it("a polling client sees the break, fetches the clip init and slots continuing upstream's timestamps, and returns; requests carry the marker", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const { run, scenario } = await ran(created({
        stream: { kind: "proxy", url: upstream.master },
        stitches: [{ at: 0, duration: 4, timestamps: "continuous" }]
      }))
      expect(scenario.clips.map(({ streams }) => streams)).toMatchObject([[{ codec: "avc1", audio: "demuxed", live: null }]])
      const variant = uriLines(await text(`/play/${run.id}/master.m3u8`))[0]!
      let polled = await text(variant)
      for (let poll = 0; poll < 40 && (polled.match(/^#EXT-X-DISCONTINUITY$/gm) ?? []).length < 2; poll++) {
        await adjust(500)
        polled = await text(variant)
      }
      const lines = polled.split("\n")
      const out = lines.indexOf("#EXT-X-DISCONTINUITY")
      const back = lines.lastIndexOf("#EXT-X-DISCONTINUITY")
      expect(back).toBeGreaterThan(out)
      expect(lines[out + 1]).toMatch(new RegExp(`^#EXT-X-MAP:URI="/play/${run.id}/~ad/0\\.0/[0-9a-f]{10}/init-\\d+-\\d+\\.m4s"$`))
      expect(lines[back + 1]).toMatch(new RegExp(`^#EXT-X-MAP:URI="/play/${run.id}/~[0-9a-f]{10}/init-`))
      const slots = uriLines(polled).filter((uri) => uri.includes("/~ad/"))
      expect(slots).toHaveLength(2)
      const returned = lines.slice(back).find((line) => line !== "" && !line.startsWith("#"))!
      expect(msnOf(returned)).toBe(msnOf(slots[1]!) + 1)

      const initPath = /URI="([^"]+)"/.exec(lines[out + 1]!)![1]!
      expect((await get(initPath)).status).toBe(200)
      const slot = await get(slots[0]!)
      expect(slot.status).toBe(200)
      const bytes = new Uint8Array(await slot.arrayBuffer())
      expect([...iterateIsobmffBoxes(bytes)].map(({ type }) => type)).toEqual(["moof", "mdat"])
      const replaced = await get(`/play/${upstream.run}/${nameOf(returned).replace(/-\d+(\.\w+)$/, `-${msnOf(slots[0]!)}$1`)}`)
      expect(getSegmentDecodeTime(bytes)).toBe(getSegmentDecodeTime(new Uint8Array(await replaced.arrayBuffer())))
      expect((await get(returned)).status).toBe(200)
      expect((await get(`/play/${run.id}/~ad/0.9/0123456789/segment-2-1.m4s`)).status).toBe(404)

      const requests = await recorded(run.id)
      const byPath = (path: string) => requests.find((request) => `/play/${run.id}/${request.file}` === path)
      expect(byPath(slots[0]!)).toMatchObject({ status: 200, stitch: { break: "0.0", track: "video" } })
      expect(byPath(slots[0]!)!.segment.video).toBe(byPath(slots[0]!)!.stitch!.from)
      expect(byPath(initPath)).toMatchObject({ status: 200, stitch: { break: "0.0" } })
      expect(byPath(returned)).toMatchObject({ status: 200, stitch: null })
      expect(requests.some((request) => request.file.endsWith(".m3u8") && request.stitch?.to === byPath(slots[0]!)!.stitch!.from! + 2)).toBe(true)
      expect(await rulesOf(run.id)).toEqual([])
  }, 60_000)

  it("refuses what an upstream cannot carry, and reports where the clip differs from each rendition", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const noDates = await failureOf(created({ stream: { kind: "proxy", url: `${origin()}/undated/master.m3u8` }, stitches: [{ at: 0, duration: 4, signal: "scte35" }] }))
      expect(noDates).toMatchObject({ _tag: "UnsupportedUpstream", reasons: expect.arrayContaining([expect.stringContaining("EXT-X-PROGRAM-DATE-TIME")]) })
      const keyed = await failureOf(created({ stream: { kind: "proxy", url: `${origin()}/keyed/master.m3u8` }, stitches: [{ at: 0, duration: 4 }] }))
      expect(keyed).toMatchObject({ _tag: "UnsupportedUpstream", reasons: expect.arrayContaining([expect.stringContaining("EXT-X-SESSION-KEY")]) })
      const dash = await failureOf(created({ stream: { kind: "proxy", url: upstream.mpd }, stitches: [{ at: 0, duration: 4, timestamps: "continuous" }] }))
      expect(dash).toMatchObject({ _tag: "UnsupportedUpstream", reasons: expect.arrayContaining([expect.stringContaining("@presentationTimeOffset")]) })
      const ts = await failureOf(created({ stream: { kind: "proxy", url: `${origin()}/vod/index.m3u8` }, stitches: [{ at: 0, duration: 4, every: 30 }] }))
      expect(ts).toMatchObject({ _tag: "UnsupportedUpstream", reasons: expect.arrayContaining([expect.stringContaining("not fMP4"), expect.stringContaining("VOD with every")]) })

      const { scenario } = await ran(created({
        stream: { kind: "proxy", url: `${origin()}/usp/scte35.isml/master.m3u8` },
        stitches: [{ at: 0, duration: 10, signal: "daterange" }]
      }))
      expect(scenario.clips[0]!.streams).toMatchObject([{ codec: "avc1", renditions: ["720p"], frameRate: "25", audio: "demuxed" }])
      const video = scenario.clips[0]!.mismatches.filter(({ rendition }) => rendition === "scte35-video=500000.m3u8")
      expect(video).toContainEqual({ rendition: "scte35-video=500000.m3u8", field: "profile", upstream: "avc Constrained Baseline", clip: "avc High" })
      expect(video).toContainEqual({ rendition: "scte35-video=500000.m3u8", field: "timescale", upstream: "600", clip: "57600" })
      expect(scenario.clips[0]!.mismatches.map(({ rendition }) => rendition)).toContain("scte35-video=1000000.m3u8")

      const usp = { kind: "proxy" as const, url: `${origin()}/usp/scte35.isml/master.m3u8` }
      const overlapping = await failureOf(created({ stream: usp, stitches: [{ at: 0, duration: 30 }] }))
      expect(overlapping).toMatchObject({ _tag: "UnsupportedUpstream", reasons: expect.arrayContaining([expect.stringContaining("overlap at the return")]) })
      const repeating = await failureOf(created({ stream: usp, stitches: [{ at: 0, duration: 60 }] }))
      expect(repeating).toMatchObject({ _tag: "UnsupportedUpstream", reasons: expect.arrayContaining([expect.stringContaining("without repeating")]) })
  })

  it("pins each break once for the run: video and audio first loaded a segment apart replace the same segments under one DATERANGE", async () => {
      await atEpoch()
      const { run } = await ran(created({
        stream: { kind: "proxy", url: `${origin()}/slide/master.m3u8` },
        stitches: [{ at: 0, duration: 4, signal: "daterange" }]
      }))
      const master = await text(`/play/${run.id}/master.m3u8`)
      const video = uriLines(master)[0]!
      const audio = /URI="([^"]+)"/.exec(master)![1]!
      await text(video)
      await adjust(SLIDE_SECONDS * 1000 - (current().clock.now() % (SLIDE_SECONDS * 1000)) + 200)
      let polled = [await text(audio), await text(video)]
      for (let poll = 0; poll < 40 && !polled.every((playlist) => playlist.includes(",DURATION=")); poll++) {
        await adjust(500)
        polled = [await text(audio), await text(video)]
      }
      const [audioPlaylist, videoPlaylist] = polled
      const slots = (playlist: string) => uriLines(playlist).filter((uri) => uri.includes("/~ad/")).map(msnOf)
      const ranges = (playlist: string) => playlist.split("\n").filter((line) => line.startsWith("#EXT-X-DATERANGE:"))
      expect(slots(videoPlaylist!)).toHaveLength(2)
      expect(slots(audioPlaylist!)).toEqual(slots(videoPlaylist!))
      expect(ranges(videoPlaylist!)).toHaveLength(2)
      expect(ranges(audioPlaylist!)).toEqual(ranges(videoPlaylist!))
      const lines = videoPlaylist!.split("\n")
      const [out, back] = ranges(videoPlaylist!).map((line) => ({
        at: lines.indexOf(line),
        attributes: Object.fromEntries([...line.slice("#EXT-X-DATERANGE:".length).matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].map(([, name, value]) => [name!, value!.replace(/^"|"$/g, "")]))
      }))
      const shared = Object.keys(out!.attributes).filter((name) => name in back!.attributes)
      expect(shared, "RFC 8216bis 4.4.5.1: tags with one ID repeat each shared attribute's value").toEqual(["ID", "CLASS", "START-DATE"])
      for (const name of shared) expect(back!.attributes[name], name).toBe(out!.attributes[name])
      expect(lines[out!.at - 1]).toBe(`#EXT-X-PROGRAM-DATE-TIME:${out!.attributes["START-DATE"]}`)
      expect(out!.attributes["PLANNED-DURATION"]).toBe("4")
      const slotSeconds = lines.flatMap((line, at) => line.startsWith("#EXTINF:") && lines[at + 1]!.includes("/~ad/") ? [Number(/^#EXTINF:([\d.]+)/.exec(line)![1])] : [])
      expect(Number(back!.attributes.DURATION)).toBeCloseTo(slotSeconds.reduce((total, seconds) => total + seconds, 0), 3)
  }, 60_000)

  it("signal scte35 with every HLS carriage: SCTE35-OUT and SCTE35-IN decode to the break's id, the replaced segment's tfdt, its planned and actual duration, with CUE tags around the slots, and OATCLS and CUE-OUT-CONT carry the OUT section", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const { run } = await ran(created({ stream: { kind: "proxy", url: upstream.master }, stitches: [{ at: 0, duration: 4, signal: "scte35", scte35: { hls: ["daterange", "cue", "oatcls"] } }] }))
      const variant = uriLines(await text(`/play/${run.id}/master.m3u8`))[0]!
      let polled = await text(variant)
      for (let poll = 0; poll < 40 && !polled.includes("SCTE35-IN="); poll++) {
        await adjust(500)
        polled = await text(variant)
      }
      const { back, inSection, lines, out, outSection } = scte35Tags(polled, "proxy-hls")
      const slots = uriLines(polled).filter((uri) => uri.includes("/~ad/"))
      const returned = lines.slice(lines.indexOf("#EXT-X-CUE-IN")).find((line) => line !== "" && !line.startsWith("#"))!
      expect(lines[lines.indexOf("#EXT-X-CUE-OUT:4") + 2]).toBe(slots[0])
      expect(msnOf(returned)).toBe(msnOf(slots.at(-1)!) + 1)
      const rendition = /segment-(\d+)-/.exec(nameOf(returned))![1]
      const replaced = await bytesOf(`/play/${upstream.run}/segment-${rendition}-${msnOf(slots[0]!)}.m4s`)
      const start = secondsOf(replaced, await bytesOf(`/play/${upstream.run}/init-${rendition}.m4s`))
      expect(outSection).toEqual({ tableId: 0xfc, command: 5, id: 0, out: true, ptsTime: ticks(start), ptsAdjustment: 0, duration: ticks(4), autoReturn: true, segmentationTypeId: null, insert: { uniqueProgramId: 0, availNum: 0, availsExpected: 0 }, segmentations: [], crcValid: true })
      expect(inSection).toEqual({ tableId: 0xfc, command: 5, id: 0, out: false, ptsTime: ticks(start + Number(back.DURATION)), ptsAdjustment: 0, duration: null, autoReturn: null, segmentationTypeId: null, insert: { uniqueProgramId: 0, availNum: 0, availsExpected: 0 }, segmentations: [], crcValid: true })
      expect([out.ID, out["PLANNED-DURATION"], back.ID, back["START-DATE"]]).toEqual(["cb-0.0", "4", "cb-0.0", out["START-DATE"]])
      const oatcls = lines[lines.indexOf("#EXT-X-CUE-OUT:4") - 1]!
      expect(oatcls).toMatch(/^#EXT-OATCLS-SCTE35:/)
      const cont = lines[lines.indexOf(slots[1]!) - 2]!
      const slotSeconds = Number(/^#EXTINF:([\d.]+)/.exec(lines[lines.indexOf(slots[0]!) - 1]!)![1])
      expect(cont).toMatch(new RegExp(`^#EXT-X-CUE-OUT-CONT:ElapsedTime=${slotSeconds.toFixed(3).replace(".", "\\.")},Duration=4,SCTE35=`))
      for (const [name, base64] of [["OATCLS", oatcls.slice(oatcls.indexOf(":") + 1)], ["CUE-OUT-CONT", cont.slice(cont.indexOf("SCTE35=") + 7)]] as const) {
        expect(sectionOf(`proxy-hls-${name}`, Buffer.from(base64, "base64").toString("hex")), name).toEqual(outSection)
        expect(Buffer.from(base64, "base64").toString("hex").toUpperCase(), name).toBe(out["SCTE35-OUT"]!.slice(2))
      }
      expect(await rulesOf(run.id)).toEqual([])
  }, 60_000)

  it("a 6 s upstream gets a 6 s clip: each slot is one 6 s clip segment, and the return is the segment after the replaced ones", async () => {
      await atEpoch()
      const upstream = await runIdOf({ stream: { kind: "generated", segmentSeconds: 6, live: {} } })
      const { run, scenario } = await ran(created({ stream: { kind: "proxy", url: `${origin()}/play/${upstream}/master.m3u8` }, stitches: [{ at: 0, duration: 12 }] }))
      expect(scenario.clips[0]!.streams.map(({ segmentSeconds }) => segmentSeconds)).toEqual([6])
      const variant = uriLines(await text(`/play/${run.id}/master.m3u8`))[0]!
      let polled = await text(variant)
      for (let poll = 0; poll < 60 && (polled.match(/^#EXT-X-DISCONTINUITY$/gm) ?? []).length < 2; poll++) {
        await adjust(1000)
        polled = await text(variant)
      }
      const lines = polled.split("\n")
      const slots = uriLines(polled).filter((uri) => uri.includes("/~ad/"))
      expect(slots).toHaveLength(2)
      expect(slots.map((slot) => lines[lines.indexOf(slot) - 1])).toEqual(["#EXTINF:6,", "#EXTINF:6,"])
      const returned = lines.slice(lines.lastIndexOf("#EXT-X-DISCONTINUITY")).find((line) => line !== "" && !line.startsWith("#"))!
      expect(msnOf(returned)).toBe(msnOf(slots[1]!) + 1)
      expect(Number(/^#EXTINF:([\d.]+)/.exec(lines[lines.indexOf(returned) - 1]!)?.[1] ?? lines.slice(lines.lastIndexOf("#EXT-X-DISCONTINUITY"), lines.indexOf(returned)).find((line) => line.startsWith("#EXTINF:"))!.slice(8, -1))).toBe(6)
      const bundle = await ran(current().core.builds.build(scenario.clips[0]!.streams[0]!))
      const clipExtinfs = [...bundle.files].filter(([name]) => /^playlist-\d+\.m3u8$/.test(name)).flatMap(([, file]) => [...new TextDecoder().decode(file.bytes).matchAll(/^#EXTINF:([\d.]+)/gm)].map(([, seconds]) => Number(seconds)))
      expect(Math.max(...clipExtinfs)).toBeCloseTo(6, 1)
      for (const path of [/URI="([^"]*\/~ad\/[^"]+)"/.exec(polled)![1]!, ...slots, returned]) expect([path, (await get(path)).status]).toEqual([path, 200])
      expect(await rulesOf(run.id)).toEqual([])
  }, 90_000)

  it("each variant plays the clip of its own codec family, and the master lists the clip's formats", async () => {
      await atEpoch()
      const { run, scenario } = await ran(created({ stream: { kind: "proxy", url: `${origin()}/slide/master.m3u8` }, stitches: [{ at: 0, duration: 4 }] }))
      const streams = scenario.clips[0]!.streams
      expect(streams.map(({ codec }) => codec)).toEqual(["avc1", "av01"])
      const master = await text(`/play/${run.id}/master.m3u8`)
      expect(master.split("\n").filter((line) => line.startsWith("#EXT-X-STREAM-INF:")).map((line) => /CODECS="([^",]*)/.exec(line)![1])).toEqual(["avc1.42c01f", "av01.0.05M.08"])
      const variants = uriLines(master)
      const initOf = async (variant: string) => {
        for (let poll = 0; poll < 20; poll++) {
          const found = /URI="([^"]*\/~ad\/[^"]*\/init-(\d+)-\d+\.m4s)"/.exec(await text(variant))
          if (found !== null) return { path: found[1]!, stream: Number(found[2]) }
          await adjust(500)
        }
        throw new Error(`no ad init listed in ${variant}`)
      }
      const avc = await initOf(variants[0]!)
      const av1 = await initOf(variants[1]!)
      expect([streams[avc.stream]!.codec, streams[av1.stream]!.codec]).toEqual(["avc1", "av01"])
      expect((await get(av1.path)).status).toBe(200)
  }, 60_000)

})

describe("stitching an ad into a proxied live DASH stream", { timeout: 120_000, concurrent: false }, () => {
  const it = selfProxy({ real: false, traced: false })
  it("signal scte35: the ad Period's EventStream Binary decodes to the break's id and the sample time upstream's segment at the break starts at", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const { run } = await ran(created({ stream: { kind: "proxy", url: upstream.mpd }, stitches: [{ at: 0, duration: 4, signal: "scte35" }] }))
      let mpd = await text(`/play/${run.id}/master.mpd`)
      for (let poll = 0; poll < 40 && !/<Period id="0-cb-0\.0"/.test(mpd); poll++) {
        await adjust(500)
        mpd = await text(`/play/${run.id}/master.mpd`)
      }
      const stream = /<EventStream schemeIdUri="urn:scte:scte35:2014:xml\+bin" timescale="90000" presentationTimeOffset="(\d+)"><Event presentationTime="(\d+)" duration="(\d+)" id="(\d+)"><Signal xmlns="http:\/\/www\.scte\.org\/schemas\/35\/2016"><Binary>([^<]+)<\/Binary>/.exec(periodXmlOf(mpd, "cb-0.0"))!
      const section = sectionOf("proxy-dash-Binary", Buffer.from(stream[5]!, "base64").toString("hex"))
      const out = parseMpd(mpd, { domParser: DOMParser }).periods.find(({ id }) => id === "cb-0.0")!.start!
      const template = parseMpd(await text(`/play/${upstream.run}/master.mpd`), { domParser: DOMParser }).periods[0]!.adaptationSets.find(({ contentType }) => contentType === "video")!.representations[0]!.segmentTemplate!
      const starts: Array<number> = []
      let t = template.timeline![0]!.t!
      for (const { d, r } of template.timeline!) for (let repeat = 0; repeat <= r; repeat++, t += d) starts.push(t)
      const number = template.startNumber + starts.findIndex((each) => Math.abs(each - out * template.timescale) <= 0.05 * template.timescale)
      expect(number, "the break starts on one of upstream's listed segments").toBeGreaterThanOrEqual(template.startNumber)
      const init = await bytesOf(`/play/${upstream.run}/${template.initialization}`)
      const start = secondsOf(await bytesOf(`/play/${upstream.run}/${template.media!.replace("$Number$", String(number))}`), init)
      const [pto, time, duration, id] = stream.slice(1, 5).map(Number)
      expect([time, duration, id]).toEqual([pto, Math.round(4 * 90_000), 0])
      expect(Math.abs(pto! - ticks(start)), "within one media tick of the replaced segment's tfdt").toBeLessThanOrEqual(Math.ceil(90_000 / [...getInitSegmentTimescales(init).values()][0]!))
      expect(section).toEqual({ tableId: 0xfc, command: 5, id: 0, out: true, ptsTime: pto, ptsAdjustment: 0, duration: ticks(4), autoReturn: true, segmentationTypeId: null, insert: { uniqueProgramId: 0, availNum: 0, availsExpected: 0 }, segmentations: [], crcValid: true })
      expect(videoSetOf(periodXmlOf(mpd, "0"))).toContain(`<InbandEventStream schemeIdUri="urn:scte:scte35:2013:bin" value=""/>`)
      expect(await rulesOf(run.id)).toEqual([])
  }, 60_000)

  it("signal scte35: upstream video segments starting in the lead before the break are served with an emsg v1 before the moof at the break's tfdt, sidx still reaching the moof, and Range over the rewritten bytes", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const { run } = await ran(created({ stream: { kind: "proxy", url: upstream.mpd }, stitches: [{ at: 6, duration: 4, signal: "scte35" }] }))
      let mpd = await text(`/play/${run.id}/master.mpd`)
      for (let poll = 0; poll < 40 && !/contentType="video"[\s\S]*<S /.test(periodXmlOf(mpd, "cb-0.0")); poll++) {
        await adjust(500)
        mpd = await text(`/play/${run.id}/master.mpd`)
      }
      const binary = /<Binary>([^<]+)<\/Binary>/.exec(periodXmlOf(mpd, "cb-0.0"))![1]!
      const periods = parseMpd(mpd, { domParser: DOMParser }).periods
      const out = periods.find(({ id }) => id === "cb-0.0")!.start!
      const main = periods.find(({ id }) => id === "0")!
      const templateOf = (contentType: string) => main.adaptationSets.find((set) => set.contentType === contentType)!.representations[0]!.segmentTemplate!
      const template = templateOf("video")
      const numbered: Array<{ readonly n: number; readonly start: number }> = []
      let t = template.timeline![0]!.t!
      for (const { d, r } of template.timeline!) for (let repeat = 0; repeat <= r; repeat++, t += d) numbered.push({ n: template.startNumber + numbered.length, start: t / template.timescale })
      const fileOf = (n: number) => template.media!.replace("$Number$", String(n))
      const init = await bytesOf(`/play/${upstream.run}/${template.initialization}`)
      const timescale = [...getInitSegmentTimescales(init).values()][0]!
      const splice = getSegmentDecodeTime(await bytesOf(`/play/${upstream.run}/${fileOf(numbered.at(-1)!.n + Math.round((out - numbered.at(-1)!.start) / SLIDE_SECONDS))}`))!
      const carrying = numbered.filter(({ start }) => start >= out - SLIDE_SECONDS * 3 - 0.05 && start < out)
      expect(carrying.map(({ start }) => out - start)).toEqual([6, 4, 2])
      for (const { n } of carrying) {
        const path = `${baseOf(mpd)}${fileOf(n)}`
        const response = await get(path)
        const bytes = new Uint8Array(await response.arrayBuffer())
        expect(Number(response.headers.get("content-length")), `segment ${n}: Content-Length is the rewritten size`).toBe(bytes.length)
        const boxes = [...iterateIsobmffBoxes(bytes)]
        const types = boxes.map(({ type }) => type)
        expect(types.indexOf("emsg"), `segment ${n}: emsg right before the first moof`).toBe(types.indexOf("moof") - 1)
        const [emsg, moof, sidx] = ["emsg", "moof", "sidx"].map((type) => boxes.find((each) => each.type === type))
        const view = new DataView(bytes.buffer, bytes.byteOffset)
        if (sidx !== undefined) expect(sidx.start + sidx.size + (bytes[sidx.start + sidx.headerSize] === 0 ? view.getUint32(sidx.start + sidx.headerSize + 16) : Number(view.getBigUint64(sidx.start + sidx.headerSize + 20))), "sidx first_offset reaches the moof").toBe(moof!.start)
        const at = emsg!.start
        const strings = new TextDecoder().decode(bytes.subarray(at + 32, at + emsg!.size))
        const scheme = strings.slice(0, strings.indexOf("\0"))
        const message = bytes.subarray(at + 32 + scheme.length + 2, at + emsg!.size)
        expect([bytes[at + 8], view.getUint32(at + 12), Number(view.getBigUint64(at + 16)), view.getUint32(at + 24), view.getUint32(at + 28), scheme]).toEqual([1, timescale, splice, 4 * timescale, 0, "urn:scte:scte35:2013:bin"])
        expect(Buffer.from(message).toString("base64")).toBe(binary)
        expect(sectionOf(`proxy-dash-emsg-${n}`, Buffer.from(message).toString("hex"))).toMatchObject({ tableId: 0xfc, command: 5, id: 0, out: true, ptsAdjustment: 0, duration: ticks(4), crcValid: true })
        const unmarked = await bytesOf(`/play/${upstream.run}/${fileOf(n)}`)
        expect(bytes.subarray(moof!.start)).toEqual(unmarked.subarray([...iterateIsobmffBoxes(unmarked)].find(({ type }) => type === "moof")!.start))
        expect(bytes.length).toBe(unmarked.length + emsg!.size)
        const range = `bytes=${at}-${moof!.start + 99}`
        const ranged = await get(path, { range })
        expect([ranged.status, ranged.headers.get("content-range")]).toEqual([206, `bytes ${at}-${moof!.start + 99}/${bytes.length}`])
        expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(bytes.subarray(at, moof!.start + 100))
      }
      const audio = templateOf("audio")
      const audioFile = audio.media!.replace("$Number$", String(audio.startNumber + 1))
      expect(await bytesOf(`${baseOf(mpd)}${audioFile}`)).toEqual(await bytesOf(`/play/${upstream.run}/${audioFile}`))
      const before = numbered.find(({ start }) => start < out - SLIDE_SECONDS * 3 - 0.05)
      if (before !== undefined) expect(await bytesOf(`${baseOf(mpd)}${fileOf(before.n)}`)).toEqual(await bytesOf(`/play/${upstream.run}/${fileOf(before.n)}`))
      expect(await rulesOf(run.id)).toEqual([])
  }, 60_000)

  it("a polling client sees the ad Period, fetches the clip init and segments, and returns to upstream's segments at their sample times; requests carry the marker", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const { run, scenario } = await ran(created({ stream: { kind: "proxy", url: upstream.mpd }, stitches: [{ at: 0, duration: 4, signal: "daterange" }] }))
      expect(scenario.format).toBe("dash")
      expect(scenario.clips.map(({ streams }) => streams)).toMatchObject([[{ codec: "avc1", audio: "demuxed", live: null }]])
      const periodText = (mpd: string, id: string) => new RegExp(`<Period id="${id.replaceAll(".", "\\.")}"[\\s\\S]*?</Period>`).exec(mpd)?.[0] ?? ""
      let mpd = await text(`/play/${run.id}/master.mpd`)
      for (let poll = 0; poll < 40 && !/contentType="video"[\s\S]*<S /.test(periodText(mpd, "0-cb-0.0")); poll++) {
        await adjust(500)
        mpd = await text(`/play/${run.id}/master.mpd`)
      }
      const periods = parseMpd(mpd, { domParser: DOMParser }).periods
      const ad = periods.find(({ id }) => id === "cb-0.0")!
      const back = periods.find(({ id }) => id === "0-cb-0.0")!
      expect(back.start! - ad.start!).toBe(4)
      const event = /<EventStream schemeIdUri="urn:com:beeframe:ad" timescale="(\d+)"><Event presentationTime="(\d+)" duration="(\d+)" id="\d+">cb-0\.0<\/Event><\/EventStream>/.exec(periodText(mpd, "cb-0.0"))
      expect(event, "the ad Period carries the break's Event").not.toBeNull()
      expect(mpd.match(/urn:com:beeframe:ad/g)).toHaveLength(1)
      const [timescale, presentationTime, duration] = event!.slice(1).map(Number)
      expect(presentationTime! / timescale!, "the Event starts at the ad Period's start").toBe(0)
      expect(duration! / timescale!, "the Event lasts the ad Period").toBe(back.start! - ad.start!)
      const videoOf = (period: typeof ad) => period.adaptationSets.find(({ contentType }) => contentType === "video")!.representations[0]!.segmentTemplate!

      const adBase = /<AdaptationSet[^>]*contentType="video"[\s\S]*?<BaseURL>([^<]+)<\/BaseURL>/.exec(periodText(mpd, "cb-0.0"))![1]!
      expect(adBase).toMatch(new RegExp(`^/play/${run.id}/~ad/0\\.0/0/$`))
      const clip = videoOf(ad)
      const initPath = `${adBase}${clip.initialization}`
      const init = await get(initPath)
      expect(init.status).toBe(200)
      expect([...iterateIsobmffBoxes(new Uint8Array(await init.arrayBuffer()))].map(({ type }) => type)).toContain("moov")
      const slotPath = `${adBase}${clip.media!.replace("$Number$", String(clip.startNumber))}`
      const slot = await get(slotPath)
      expect(slot.status).toBe(200)
      const bundle = await ran(current().core.builds.build(scenario.clips[0]!.streams[0]!))
      expect(new Uint8Array(await slot.arrayBuffer())).toEqual(bundle.files.get(clip.media!.replace("$Number$", String(clip.startNumber)))!.bytes)

      const live = videoOf(back)
      const returnedPath = `${baseOf(mpd)}${live.media!.replace("$Number$", String(live.startNumber))}`
      const returned = await get(returnedPath)
      expect(returned.status).toBe(200)
      const liveInit = new Uint8Array(await (await get(`${baseOf(mpd)}${live.initialization}`)).arrayBuffer())
      const mediaSeconds = getSegmentDecodeTime(new Uint8Array(await returned.arrayBuffer()))! / getInitSegmentTimescales(liveInit).get(1)!
      expect(mediaSeconds, "the return's first sample sits at the Period's start (Timing Model 9.1)").toBeCloseTo(live.presentationTimeOffset / live.timescale, 4)
      expect(live.timeline![0]!.t).toBe(live.presentationTimeOffset)

      const requests = await recorded(run.id)
      const byPath = (path: string) => requests.find((request) => `/play/${run.id}/${request.file}` === path)
      expect(byPath(initPath)).toMatchObject({ status: 200, stitch: { break: "0.0", track: "video" } })
      expect(byPath(slotPath)).toMatchObject({ status: 200, stitch: { break: "0.0", track: "video" } })
      expect(byPath(slotPath)!.segment.video).toBe(byPath(slotPath)!.stitch!.from)
      expect(byPath(returnedPath)).toMatchObject({ status: 200, stitch: null })
      expect(requests.filter(({ file }) => file === "master.mpd").at(-1)!.stitch).toMatchObject({ break: "0.0", track: "video", to: byPath(returnedPath)!.segment.video })
      expect((await get(`${adBase}segment-2-999.m4s`)).status).toBe(404)
      expect(await rulesOf(run.id)).toEqual([])
  }, 60_000)

  it("an encrypted VOD upstream: the ad Period is clear, the content Periods keep upstream's ContentProtection as it wrote it, and every one serves", async () => {
      await atEpoch()
      const upstream = await runIdOf({ stream: { kind: "generated", drm: { system: "clearkey" } } })
      const url = `${origin()}/play/${upstream}/master.mpd`
      const { run, scenario } = await ran(created({ stream: { kind: "proxy", url }, stitches: [{ at: 4, duration: 4 }] }))
      expect(scenario.format).toBe("dash")
      const upstreamProtections = protectionsIn(await text(`/play/${upstream}/master.mpd`))
      expect(upstreamProtections.length, "the upstream is protected").toBeGreaterThan(0)
      const mpd = await text(`/play/${run.id}/master.mpd`)
      const periods = periodsIn(mpd)
      expect(periods.map(({ id }) => id)).toEqual(["0", "cb-0.0", "0-cb-0.0"])
      expect(protectionsIn(periods[1]!.xml)).toEqual([])
      for (const { id, xml } of [periods[0]!, periods[2]!]) expect(protectionsIn(xml), id).toEqual(upstreamProtections)
      const parsed = parseMpd(mpd, { domParser: DOMParser }).periods
      const adBase = /<AdaptationSet[^>]*contentType="video"[\s\S]*?<BaseURL>([^<]+)<\/BaseURL>/.exec(periods[1]!.xml)![1]!
      const ad = parsed[1]!.adaptationSets.find(({ contentType }) => contentType === "video")!.representations[0]!.segmentTemplate!
      const back = parsed[2]!.adaptationSets.find(({ contentType }) => contentType === "video")!.representations[0]!.segmentTemplate!
      const served = [
        `${adBase}${ad.initialization}`,
        `${adBase}${ad.media!.replace("$Number$", String(ad.startNumber))}`,
        `${baseOf(mpd)}${back.initialization}`,
        `${baseOf(mpd)}${back.media!.replace("$Number$", String(back.startNumber))}`
      ]
      for (const path of served) expect([path, (await get(path)).status]).toEqual([path, 200])
      expect(await rulesOf(run.id)).toEqual([])
  }, 90_000)
})

describe("proxying a generated live DASH stream on 127.0.0.1", { timeout: 120_000, concurrent: false }, () => {
  const it = selfProxy({ real: false, traced: false })
  it("rewrites the MPD under the run with templates intact, serves upstream's bytes, and refuses the HLS entry point", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const run = await proxyOf(upstream.mpd)
      const response = await get(`/play/${run}/master.mpd`)
      expect(response.headers.get("content-type")).toContain("application/dash+xml")
      const mpd = await response.text()
      expect(baseOf(mpd)).toMatch(new RegExp(`^/play/${run}/~[0-9a-f]{10}/$`))
      expect(mediaOf(mpd)).toBe("segment-2-$Number$.m4s")

      const direct = await text(`/play/${upstream.run}/master.mpd`)
      const number = startNumberOf(mpd) + entriesOf(mpd).length - 1
      expect(number - startNumberOf(direct)).toBeLessThanOrEqual(entriesOf(direct).length)
      for (const file of ["init-2.m4s", `segment-2-${number}.m4s`]) {
        const proxied = await get(`${baseOf(mpd)}${file}`)
        const own = await get(`/play/${upstream.run}/${file}`)
        expect(proxied.status).toBe(200)
        expect(new Uint8Array(await proxied.arrayBuffer())).toEqual(new Uint8Array(await own.arrayBuffer()))
      }
      expect((await get(`/play/${run}/master.m3u8`)).status).toBe(422)
      const requests = await recorded(run)
      expect(requests[0]).toMatchObject({ file: "master.mpd", status: 200, upstreamStatus: 200, faults: [] })
      expect(requests[2]).toMatchObject({ status: 200, upstreamStatus: 200 })
  })

  it("a status fault hits DASH segment n counted from the run's first MPD load, never reaching upstream", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const run = await proxyOf(upstream.mpd, [{ kind: "status", status: 503, segment: 2 }])
      const mpd = await text(`/play/${run}/master.mpd`)
      const first = startNumberOf(mpd)
      const faulted = await get(`${baseOf(mpd)}segment-2-${first + 1}.m4s`)
      expect(faulted.status).toBe(503)
      expect((await get(`${baseOf(mpd)}segment-2-${first}.m4s`)).status).toBe(200)
      expect((await get(`${baseOf(mpd)}segment-2-${first + 2}.m4s`)).status).toBe(200)
      const requests = await recorded(run)
      expect(requests.find((request) => request.file.endsWith(`segment-2-${first + 1}.m4s`))).toMatchObject({
        status: 503,
        upstreamStatus: null,
        faults: [{ kind: "status", segment: 2 }]
      })
      expect((await recorded(upstream.run)).map((request) => request.file)).not.toContain(`segment-2-${first + 1}.m4s`)
  })

  it("stale-playlist: a polling client gets the same MPD for `seconds`, then upstream's again", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const run = await proxyOf(upstream.mpd, [{ kind: "stale-playlist", segment: 1, seconds: 6 }])
      const frozen = await text(`/play/${run}/master.mpd`)
      for (let poll = 0; poll < 6; poll++) {
        await adjust(500)
        expect(await text(`/play/${run}/master.mpd`)).toBe(frozen)
      }
      await adjust(4000)
      expect(startNumberOf(await text(`/play/${run}/master.mpd`))).toBeGreaterThan(startNumberOf(frozen))
      const faults = (await recorded(run)).map((request) => request.faults[0]?.kind ?? null)
      expect(faults).toEqual([null, ...Array(6).fill("stale-playlist"), null])
  }, 30_000)

  it("sequence-shift and extinf: a polling client sees @startNumber jump once segment n is listed, and a wrong S@d", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const direct = await text(`/play/${upstream.run}/master.mpd`)
      const count = entriesOf(direct).length
      const run = await proxyOf(upstream.mpd, [
        { kind: "sequence-shift", segment: count + 1, by: 1000 },
        { kind: "extinf", segment: 1, factor: 2 }
      ])
      const first = await text(`/play/${run}/master.mpd`)
      const target = startNumberOf(first) + count
      const segment = /d="(\d+)"/.exec(entriesOf(direct)[0]!)![1]!
      expect(entriesOf(first)[0]).toMatch(new RegExp(`d="${2 * Number(segment)}"`))
      expect(entriesOf(first)[1]).toMatch(new RegExp(`^<S t="\\d+" d="${segment}"`))
      let polled = first
      for (let poll = 0; poll < 20 && startNumberOf(polled) + entriesOf(polled).length - 1 < target + 1000; poll++) {
        await adjust(500)
        polled = await text(`/play/${run}/master.mpd`)
      }
      expect(startNumberOf(polled) + entriesOf(polled).length - 1).toBeGreaterThanOrEqual(target + 1000)
      expect(startNumberOf(polled) - 1000).toBe(startNumberOf(await text(`/play/${upstream.run}/master.mpd`)))
      expect((await recorded(run)).at(-1)!.faults).toMatchObject([{ kind: "sequence-shift", by: 1000 }])
  }, 30_000)

  it("stores the upstream's kind at create, so a DASH upstream whose URL does not end in .mpd plays as DASH", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const { run, scenario } = await ran(created({ stream: { kind: "proxy", url: `${origin()}/redirect?to=${encodeURIComponent(`/play/${upstream.run}/master.mpd`)}` } }))
      expect(scenario.format).toBe("dash")
      expect(await text(`/runs/${run.id}/play`)).toContain(`"manifest":"/play/${run.id}/master.mpd"`)
  })

  it("an MPD upstream that stops parsing responds 502 with upstream's status recorded; one that never parses is refused at create", async () => {
      await atEpoch()
      const run = await proxyOf(`${origin()}/flaky.mpd`)
      await adjust(700)
      expect((await get(`/play/${run}/master.mpd`)).status).toBe(502)
      expect((await recorded(run)).at(-1)).toMatchObject({ status: 502, upstreamStatus: 200 })
      const error = await failureOf(created({ stream: { kind: "proxy", url: `${origin()}/entity.mpd` } }))
      expect(error).toMatchObject({ _tag: "UpstreamInvalid", upstreamStatus: 200, error: expect.stringContaining("does not parse") })
  })

  it("refuses a fault this MPD cannot express, with the reason", async () => {
      await atEpoch()
      const upstream = await liveUpstream()
      const error = await failureOf(created({ stream: { kind: "proxy", url: upstream.mpd }, faults: [{ kind: "drop-segment", segment: 2 }] }))
      expect(error).toMatchObject({ _tag: "UnsupportedUpstream", reasons: [expect.stringContaining("renumbers every later segment")] })
  })
})

describe("tracing a proxied run", { timeout: 60_000, concurrent: false }, () => {
  const it = selfProxy({ real: false, traced: true })
  it("request spans carry no header values", async () => {
      await atEpoch()
      const run = await proxyOf(`${origin()}/vod/index.m3u8`, [], { "x-cdn-token": "s3cret-token" })
      await text(uriLines(await text(`/play/${run}/master.m3u8`))[0]!)
      expect((await current().loopback.fetch(`/v1/runs/${run}/trace`, { method: "POST" })).status).toBe(200)
      const spans = current().spans
      expect(spans.some(({ name }) => name.endsWith("seg.ts"))).toBe(true)
      expect(spans.filter((span) => JSON.stringify([span.name, [...span.attributes], span.events]).includes("s3cret-token")).map(({ name }) => name)).toEqual([])
  })
})

describe("stitching an ad into a generated stream", { timeout: 120_000, concurrent: false }, () => {
  const it = selfProxy({ real: false, traced: false })
  const pollUntil = async (url: string, done: (served: string) => boolean) => {
    let polled = await text(url)
    for (let poll = 0; poll < 60 && !done(polled); poll++) {
      await adjust(500)
      polled = await text(url)
    }
    return polled
  }
  const discontinuities = (playlist: string) => (playlist.match(/^#EXT-X-DISCONTINUITY$/gm) ?? []).length
  const generatedOf = (stream: Encoded<typeof StreamSpec>, stitches: ReadonlyArray<Encoded<typeof Stitch>>) => ran(created({ stream: { kind: "generated", ...stream }, stitches }))
  const periodText = (mpd: string, id: string) => new RegExp(`<Period id="${id.replaceAll(".", "\\.")}"[\\s\\S]*?</Period>`).exec(mpd)?.[0] ?? ""

  it("live HLS: the clip is the stream's own, a polling client fetches its init and slots, and returns to the segments a plain run of the stream serves", async () => {
      await atEpoch()
      const { run, scenario } = await generatedOf({ live: {} }, [{ at: 0, duration: 4 }])
      const plain = await runIdOf({ stream: { kind: "generated", live: {} } })
      expect(scenario.format).toBeNull()
      expect(scenario.clips).toEqual([{
        streams: [{ codec: "avc1", renditions: ["720p"], frameRate: "25", audio: "demuxed", dynamicRange: "sdr", container: "cmaf", addressing: "segmented", drm: null, subtitles: null, segmentSeconds: 2, live: null }],
        mismatches: [],
        skipped: []
      }])
      const variant = uriLines(await text(`/play/${run.id}/master.m3u8`))[0]!
      const polled = await pollUntil(variant, (playlist) => discontinuities(playlist) >= 2)
      const lines = polled.split("\n")
      const out = lines.indexOf("#EXT-X-DISCONTINUITY")
      const back = lines.lastIndexOf("#EXT-X-DISCONTINUITY")
      expect(back).toBeGreaterThan(out)
      expect(lines[out + 1]).toMatch(new RegExp(`^#EXT-X-MAP:URI="/play/${run.id}/~ad/0\\.0/generated/init-\\d+-\\d+\\.m4s"$`))
      const slots = uriLines(polled).filter((uri) => uri.includes("/~ad/"))
      expect(slots).toHaveLength(2)
      const returned = lines.slice(back).find((line) => line !== "" && !line.startsWith("#"))!
      expect(returned).toMatch(new RegExp(`^/play/${run.id}/segment-\\d+-\\d+\\.m4s$`))
      expect(msnOf(returned)).toBe(msnOf(slots[1]!) + 1)

      const initPath = /URI="([^"]+)"/.exec(lines[out + 1]!)![1]!
      expect((await get(initPath)).status).toBe(200)
      expect([...iterateIsobmffBoxes(await bytesOf(slots[0]!))].map(({ type }) => type)).toEqual(["moof", "mdat"])
      expect(await bytesOf(returned)).toEqual(await bytesOf(`/play/${plain}/${nameOf(returned)}`))

      const requests = await recorded(run.id)
      const byPath = (path: string) => requests.find((request) => `/play/${run.id}/${request.file}` === path)
      expect(byPath(slots[0]!)).toMatchObject({ status: 200, upstreamStatus: null, stitch: { break: "0.0", track: "video" } })
      expect(byPath(slots[0]!)!.segment.video).toBe(byPath(slots[0]!)!.stitch!.from)
      expect(byPath(initPath)).toMatchObject({ status: 200, stitch: { break: "0.0" } })
      expect(byPath(returned)).toMatchObject({ status: 200, stitch: null, segment: { video: byPath(slots[0]!)!.stitch!.from! + 2 } })
      expect(requests.some((request) => request.file.endsWith(".m3u8") && request.stitch?.to === byPath(slots[0]!)!.stitch!.from! + 2)).toBe(true)
      expect(await rulesOf(run.id)).toEqual([])
  }, 60_000)

  it("live HLS with signal scte35 and scte35-pts-wrap: dated playlists carry sections whose pts_time is the replaced segment's tfdt and wraps to 0 once adjusted; the fault is recorded", async () => {
      await atEpoch()
      const { run } = await ran(created({ stream: { kind: "generated", live: {} }, stitches: [{ at: 0, duration: 4, signal: "scte35", scte35: { hls: ["daterange", "cue", "oatcls"] } }], faults: [{ kind: "scte35-pts-wrap" }] }))
      const plain = await runIdOf({ stream: { kind: "generated", live: {} } })
      const variant = uriLines(await text(`/play/${run.id}/master.m3u8`))[0]!
      const polled = await pollUntil(variant, (playlist) => playlist.includes("SCTE35-IN="))
      const { back, inSection, lines, out, outSection } = scte35Tags(polled, "generated-hls-pts-wrap")
      const [slot] = uriLines(polled).filter((uri) => uri.includes("/~ad/"))
      const rendition = /segment-(\d+)-/.exec(uriLines(polled).find((uri) => !uri.includes("/~ad/"))!)![1]
      const start = secondsOf(await bytesOf(`/play/${plain}/segment-${rendition}-${msnOf(slot!)}.m4s`), await bytesOf(`/play/${plain}/init-${rendition}.m4s`))
      expect(lines[lines.findIndex((line) => line.startsWith("#EXT-X-DATERANGE:")) - 1]).toBe(`#EXT-X-PROGRAM-DATE-TIME:${out["START-DATE"]}`)
      expect(Date.parse(out["START-DATE"]!)).toBe(Math.round((AVAILABILITY_START + start) * 1000))
      expect(outSection).toMatchObject({ id: 0, out: true, ptsTime: ticks(start), ptsAdjustment: PTS_WRAP - ticks(start), crcValid: true })
      expect(inSection).toMatchObject({ id: 0, out: false, ptsTime: ticks(start + Number(back.DURATION)), crcValid: true })
      expect((inSection.ptsTime! + inSection.ptsAdjustment) % PTS_WRAP).toBe(0)
      const oatcls = lines.find((line) => line.startsWith("#EXT-OATCLS-SCTE35:"))!
      expect(sectionOf("generated-hls-pts-wrap-OATCLS", Buffer.from(oatcls.slice(oatcls.indexOf(":") + 1), "base64").toString("hex"))).toEqual(outSection)
      const requests = await recorded(run.id)
      expect(requests.filter(({ file }) => file === nameOf(variant)).at(-1)!.faults).toEqual([{ kind: "scte35-pts-wrap" }])
      expect(await rulesOf(run.id)).not.toContain("fault-never-fired")
  }, 60_000)

  for (const segmentSeconds of [2, 6] as const) {
  it(`segment ${segmentSeconds}: live DASH with signal scte35: segments starting in the lead before the break carry an emsg v1 whose section matches the MPD Event and whose presentation_time is the replaced segment's tfdt, and one is whole 4 s before the break`, async () => {
      await atEpoch()
      const { run } = await generatedOf({ segmentSeconds, live: {} }, [{ at: 6, duration: 4, signal: "scte35" }])
      const plain = await runIdOf({ stream: { kind: "generated", segmentSeconds, live: {} } })
      const mpd = await pollUntil(`/play/${run.id}/master.mpd`, (served) => /contentType="video"[\s\S]*<S /.test(periodText(served, "cb-0.0")))
      const binary = /<Binary>([^<]+)<\/Binary>/.exec(periodText(mpd, "cb-0.0"))![1]!
      const periods = parseMpd(mpd, { domParser: DOMParser }).periods
      const out = periods.find(({ id }) => id === "cb-0.0")!.start!
      const main = periods.find(({ id }) => id === "0")!
      expect(videoSetOf(periodText(mpd, "0"))).toContain(`<InbandEventStream schemeIdUri="urn:scte:scte35:2013:bin" value=""/>`)
      expect(periodText(mpd, "cb-0.0")).not.toContain("InbandEventStream")
      const template = main.adaptationSets.find(({ contentType }) => contentType === "video")!.representations[0]!.segmentTemplate!
      const numbered: Array<{ readonly n: number; readonly start: number }> = []
      let t = template.timeline![0]!.t!
      for (const { d, r } of template.timeline!) for (let repeat = 0; repeat <= r; repeat++, t += d) numbered.push({ n: template.startNumber + numbered.length, start: t / template.timescale })
      const fileOf = (n: number) => template.media!.replace("$Number$", String(n))
      const init = await bytesOf(`/play/${plain}/${template.initialization}`)
      const atBreak = numbered.at(-1)!.n + Math.round((out - numbered.at(-1)!.start) / segmentSeconds)
      const splice = getSegmentDecodeTime(await bytesOf(`/play/${plain}/${fileOf(atBreak)}`))!
      const timescale = [...getInitSegmentTimescales(init).values()][0]!
      const carrying = numbered.filter(({ start }) => start >= out - segmentSeconds * (1 + Math.ceil(4 / segmentSeconds)) - 0.05 && start < out)
      expect(carrying.length).toBeGreaterThanOrEqual(segmentSeconds === 2 ? 2 : 1)
      expect(carrying.some(({ start }) => start + segmentSeconds <= out - 4 + 0.05), "IOP Part 10 6.2.3.1: an emsg is available 4 s before its break").toBe(true)
      for (const { n } of carrying) {
        const bytes = await bytesOf(`${baseOf(mpd)}${fileOf(n)}`)
        const boxes = [...iterateIsobmffBoxes(bytes)]
        const types = boxes.map(({ type }) => type)
        expect(types.indexOf("emsg"), `segment ${n}: emsg right before the first moof`).toBe(types.indexOf("moof") - 1)
        const [emsg, moof, sidx] = ["emsg", "moof", "sidx"].map((type) => boxes.find((each) => each.type === type))
        const view = new DataView(bytes.buffer, bytes.byteOffset)
        if (sidx !== undefined) expect(sidx.start + sidx.size + (bytes[sidx.start + sidx.headerSize] === 0 ? view.getUint32(sidx.start + sidx.headerSize + 16) : Number(view.getBigUint64(sidx.start + sidx.headerSize + 20))), "sidx first_offset reaches the moof").toBe(moof!.start)
        const at = emsg!.start
        const strings = new TextDecoder().decode(bytes.subarray(at + 32, at + emsg!.size))
        const scheme = strings.slice(0, strings.indexOf("\0"))
        const message = bytes.subarray(at + 32 + scheme.length + 2, at + emsg!.size)
        expect([bytes[at + 8], view.getUint32(at + 12), Number(view.getBigUint64(at + 16)), view.getUint32(at + 24), view.getUint32(at + 28), scheme]).toEqual([1, timescale, splice, 4 * timescale, 0, "urn:scte:scte35:2013:bin"])
        expect(Buffer.from(message).toString("base64")).toBe(binary)
        const section = sectionOf(`generated-dash-emsg-${n}`, Buffer.from(message).toString("hex"))
        expect(section).toMatchObject({ tableId: 0xfc, command: 5, id: 0, out: true, ptsAdjustment: 0, duration: ticks(4), crcValid: true })
        expect(Math.abs(section.ptsTime! - ticks(splice / timescale)), "pts_time within one media tick of the replaced segment's tfdt").toBeLessThanOrEqual(Math.ceil(90_000 / timescale))
        const unmarked = await bytesOf(`/play/${plain}/${fileOf(n)}`)
        expect(bytes.subarray(moof!.start)).toEqual(unmarked.subarray([...iterateIsobmffBoxes(unmarked)].find(({ type }) => type === "moof")!.start))
      }
      const audio = main.adaptationSets.find(({ contentType }) => contentType === "audio")!.representations[0]!.segmentTemplate!
      expect([...iterateIsobmffBoxes(await bytesOf(`${baseOf(mpd)}${audio.media!.replace("$Number$", String(audio.startNumber + 1))}`))].map(({ type }) => type)).not.toContain("emsg")
      expect(await rulesOf(run.id)).toEqual([])
  }, 60_000)
  }

  it("live DASH: the ad Period plays the stream's own clip, and the return Period serves a plain run's segments at their sample times", async () => {
      await atEpoch()
      const { run, scenario } = await generatedOf({ live: {} }, [{ at: 0, duration: 4 }])
      const plain = await runIdOf({ stream: { kind: "generated", live: {} } })
      const mpd = await pollUntil(`/play/${run.id}/master.mpd`, (served) => /contentType="video"[\s\S]*<S /.test(periodText(served, "0-cb-0.0")))
      const periods = parseMpd(mpd, { domParser: DOMParser }).periods
      const ad = periods.find(({ id }) => id === "cb-0.0")!
      const back = periods.find(({ id }) => id === "0-cb-0.0")!
      expect(back.start! - ad.start!).toBe(4)
      const videoOf = (period: typeof ad) => period.adaptationSets.find(({ contentType }) => contentType === "video")!.representations[0]!.segmentTemplate!

      const adBase = /<AdaptationSet[^>]*contentType="video"[\s\S]*?<BaseURL>([^<]+)<\/BaseURL>/.exec(periodText(mpd, "cb-0.0"))![1]!
      expect(adBase).toBe(`/play/${run.id}/~ad/0.0/0/`)
      const clip = videoOf(ad)
      const initPath = `${adBase}${clip.initialization}`
      expect((await get(initPath)).status).toBe(200)
      const slotFile = clip.media!.replace("$Number$", String(clip.startNumber))
      const bundle = await ran(current().core.builds.build(scenario.clips[0]!.streams[0]!))
      expect(await bytesOf(`${adBase}${slotFile}`)).toEqual(bundle.files.get(slotFile)!.bytes)

      const live = videoOf(back)
      const returnedFile = live.media!.replace("$Number$", String(live.startNumber))
      expect(baseOf(mpd)).toBe(`/play/${run.id}/`)
      const returned = await bytesOf(`${baseOf(mpd)}${returnedFile}`)
      expect(returned).toEqual(await bytesOf(`/play/${plain}/${returnedFile}`))
      const timescale = getInitSegmentTimescales(await bytesOf(`${baseOf(mpd)}${live.initialization}`)).get(1)!
      expect(getSegmentDecodeTime(returned)! / timescale, "Timing Model 9.1").toBeCloseTo(live.presentationTimeOffset / live.timescale, 4)

      const requests = await recorded(run.id)
      const byPath = (path: string) => requests.find((request) => `/play/${run.id}/${request.file}` === path)
      expect(byPath(`${adBase}${slotFile}`)).toMatchObject({ status: 200, stitch: { break: "0.0", track: "video" } })
      expect(byPath(`${baseOf(mpd)}${returnedFile}`)).toMatchObject({ status: 200, stitch: null })
      expect(requests.filter(({ file }) => file === "master.mpd").at(-1)!.stitch).toMatchObject({ break: "0.0", to: byPath(`${baseOf(mpd)}${returnedFile}`)!.segment.video })
      expect(await rulesOf(run.id)).toEqual([])
  }, 60_000)

  it("VOD HLS: one break replaces the segments its time covers, and the playlist returns to the stream before EXT-X-ENDLIST", async () => {
      await atEpoch()
      const { run } = await generatedOf({}, [{ at: 4, duration: 4 }])
      const playlist = await text(uriLines(await text(`/play/${run.id}/master.m3u8`))[0]!)
      expect(discontinuities(playlist)).toBe(2)
      expect(playlist.trimEnd().split("\n").at(-1)).toBe("#EXT-X-ENDLIST")
      const uris = uriLines(playlist)
      const slots = uris.filter((uri) => uri.includes("/~ad/"))
      expect(slots.map(msnOf), "the media sequence numbers the segments from 1, as their files are").toEqual([3, 4])
      const returned = uris[uris.indexOf(slots[1]!) + 1]!
      expect(returned).not.toContain("/~ad/")
      const initPath = /#EXT-X-MAP:URI="([^"]*\/~ad\/[^"]+)"/.exec(playlist)![1]!
      for (const path of [initPath, ...slots, returned]) expect([path, (await get(path)).status]).toEqual([path, 200])
  }, 60_000)

  it("refuses what a generated stream cannot carry in either format; one format's refusal leaves the other playing, and that one responds 422 with why", async () => {
      await atEpoch()
      const refused = (stream: Encoded<typeof StreamSpec>, stitch: Encoded<typeof Stitch> = { at: 0, duration: 4 }) =>
        failureOf(created({ stream: { kind: "generated", ...stream }, stitches: [stitch] }))
      expect(await refused({ live: { lowLatency: true } })).toMatchObject({
        _tag: "UnsupportedUpstream",
        reasons: expect.arrayContaining([expect.stringContaining("LL-HLS"), expect.stringContaining("LL-DASH")])
      })
      expect(await refused({ addressing: "byterange-listed" })).toMatchObject({
        reasons: expect.arrayContaining([expect.stringContaining("EXT-X-BYTERANGE"), expect.stringContaining("SegmentBase or SegmentList")])
      })
      expect(await refused({}, { at: 0, duration: 4, every: 30 })).toMatchObject({
        reasons: expect.arrayContaining([expect.stringContaining("VOD with every"), expect.stringContaining("static MPD with every")])
      })

      const { run, scenario } = await generatedOf({ live: {} }, [{ at: 0, duration: 4, timestamps: "continuous" }])
      expect(scenario).toMatchObject({ format: "hls", refused: [expect.stringContaining("@presentationTimeOffset")] })
      const dash = await get(`/play/${run.id}/master.mpd`)
      expect(dash.status).toBe(422)
      expect(await dash.json()).toMatchObject({ error: expect.stringContaining("only in HLS"), reasons: [expect.stringContaining("@presentationTimeOffset")] })
      expect(await text(`/runs/${run.id}/play`)).toContain(`"manifest":"/play/${run.id}/master.m3u8"`)
      const plain = await runIdOf({ stream: { kind: "generated", live: {} } })
      const polled = await pollUntil(uriLines(await text(`/play/${run.id}/master.m3u8`))[0]!, (playlist) => discontinuities(playlist) >= 1)
      const [slot] = uriLines(polled).filter((uri) => uri.includes("/~ad/"))
      const replaced = `/play/${plain}/${nameOf(uriLines(polled).find((uri) => !uri.includes("/~ad/"))!).replace(/-\d+(\.\w+)$/, `-${msnOf(slot!)}$1`)}`
      expect(getSegmentDecodeTime(await bytesOf(slot!)), "continuous: the slot starts at the replaced segment's tfdt").toBe(getSegmentDecodeTime(await bytesOf(replaced)))

      const { run: keyed } = await generatedOf({ drm: { system: "clearkey" } }, [{ at: 4, duration: 4 }])
      const keyedPlaylist = await text(uriLines(await text(`/play/${keyed.id}/master.m3u8`))[0]!)
      expect(keyedPlaylist).toMatch(/#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI="[^"]*~ad\//)
      expect(keyedPlaylist.match(/#EXT-X-KEY:METHOD=(?!NONE)/g)?.length, "the content's key, and again where it resumes").toBeGreaterThanOrEqual(2)
      const { run: keyedDash } = await generatedOf({ drm: { system: "clearkey" } }, [{ at: 4, duration: 4 }])
      const keyedPeriods = periodsIn(await text(`/play/${keyedDash.id}/master.mpd`))
      expect(keyedPeriods.map(({ id, xml }) => [id, xml.includes("<ContentProtection")]), "the ad Period plays the clip in the clear between protected content").toEqual([["0", true], ["cb-0.0", false], ["0-cb-0.0", true]])

      const { scenario: muxed } = await generatedOf({ audio: "muxed" }, [{ at: 4, duration: 4 }])
      expect(muxed.clips[0]).toMatchObject({ streams: [{ audio: "muxed" }], mismatches: [] })
      const { scenario: other } = await generatedOf({}, [{ at: 4, duration: 4, clip: { codec: "avc1", renditions: ["360p"], frameRate: "50" } }])
      expect(other.clips[0]!.streams, "a named clip is built as named, not replaced by the stream's own").toMatchObject([{ codec: "avc1", renditions: ["360p"], frameRate: "50", audio: "demuxed" }])
  }, 90_000)

  it("a break whose return would come after a generated live stream's end is not started, in HLS or DASH; with room for the return it is", async () => {
      await atEpoch()
      const entries = async (duration: number) => {
        const hls = (await generatedOf({ live: { duration } }, [{ at: 0, duration: 10 }])).run.id
        const dash = (await generatedOf({ live: { duration } }, [{ at: 0, duration: 10 }])).run.id
        return [uriLines(await text(`/play/${hls}/master.m3u8`))[0]!, `/play/${dash}/master.mpd`]
      }
      const urls = [...(await entries(10)), ...(await entries(20))]
      const ads = urls.map(() => false)
      const ended = urls.map(() => false)
      for (let poll = 0; poll < 60 && !ended.every(Boolean); poll++) {
        const served = await Promise.all(urls.map(text))
        served.forEach((each, index) => {
          ads[index] ||= each.includes("/~ad/")
          ended[index] = index % 2 === 0 ? each.includes("#EXT-X-ENDLIST") : each.includes("mediaPresentationDuration")
        })
        await adjust(500)
      }
      expect(ended).toEqual([true, true, true, true])
      expect(ads).toEqual([false, false, true, true])
  }, 90_000)
})
