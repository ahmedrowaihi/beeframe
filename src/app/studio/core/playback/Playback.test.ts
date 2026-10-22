import { array, decodeOrThrow, number, string, struct } from "beeframe/schema/Schema"
import { describe, expect, it } from "vitest"
import { ran } from "beeframe/gen/Testing"
import { readFileSync } from "node:fs"
import { testBuildsOf } from "../media/Builds.ts"
import { segmentsOf } from "beeframe/studio/livesim/Bundle"
import { GeneratedSource } from "beeframe/spec/media/Spec"
import { inDecodeOrder } from "beeframe/studio/manifest/Media"
import { remoteOf } from "beeframe/studio/proxy/Remote"
import { upstreamOf } from "beeframe/studio/proxy/Upstream"
import { playlistsOf } from "../playlists/Playlists.ts"
import { scenariosOf } from "../scenarios/Scenarios.ts"
import { sessionsOf } from "../sessions/Sessions.ts"
import { playbackOf } from "./Playback.ts"
import { testOptions, uriLines } from "../platform/Testing.testing.ts"
import { runOf } from "./Testing.testing.ts"

const DEFAULTS = testOptions()
const OPTIONS = { ...DEFAULTS, proxy: { ...DEFAULTS.proxy, allowHosts: ["cdn.example"] } }

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`../playlists/fixtures/${name}`, import.meta.url)))

const CDN_ETAG = `"usp"`

const remote = remoteOf(OPTIONS.proxy, OPTIONS.listedMax, OPTIONS.clock, async (url, { headers }) => {
  if (url.pathname.endsWith(".m3u8")) return new Response(`${new TextDecoder().decode(fixture("usp-video.m3u8"))}#EXT-X-ENDLIST\n`)
  if (headers["if-none-match"] === CDN_ETAG) return new Response(null, { status: 304 })
  const segment = url.pathname.startsWith("/b-frames/") ? "b-frames-video.m4s" : "usp-video.m4s"
  const media = /-\d+\.m4s$/.test(url.pathname) ? segment : "usp-video-init.mp4"
  return new Response(fixture(media), { headers: { etag: CDN_ETAG } })
})
const builds = testBuildsOf(OPTIONS.media)
const upstream = upstreamOf(remote, OPTIONS.proxy.classifyTimeoutMs, OPTIONS.clock)
const playlists = playlistsOf(OPTIONS, remote, builds)
const scenarios = scenariosOf(OPTIONS, upstream, playlists)
const sessions = sessionsOf(OPTIONS)
const playback = playbackOf({ config: OPTIONS, scenarios, sessions, builds, upstream, playlists })

const serve = (runId: string, path: string, headers: Record<string, string> = {}) => playback.fetch(new Request(`http://studio/play/${runId}/${path}`, { headers }))

const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer())

const textOf = (response: Response) => response.text()

const recorded = async (runId: string) => (await ran(sessions.detail(runId))).requests

/** What an interstitial's X-ASSET-LIST returns, as both players read it. */
const AssetList = struct({ ASSETS: array(struct({ URI: string, DURATION: number })) })

const videoSegment = async (index: number) => {
  const bundle = await ran(builds.build(decodeOrThrow(GeneratedSource, { kind: "generated" })))
  return segmentsOf(bundle, "video")[index]![0]!
}

describe("Playback without a transport", { timeout: 120_000 }, () => {
  // A retry served from a client's own cache never reaches the origin, so `fault-without-reaction` would see no reaction.
  it("a faulted response is never cacheable, so a player's retry of it reaches the origin", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" }, faults: [{ kind: "truncate", segment: 2 }, { kind: "delay", ms: 1, segment: 3 }] })
    const [clean, truncated, delayed] = [await videoSegment(0), await videoSegment(1), await videoSegment(2)]

    expect((await serve(run, clean)).headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect((await serve(run, truncated)).headers.get("cache-control")).toBe("no-store")
    expect((await serve(run, delayed)).headers.get("cache-control")).toBe("no-store")
  })

  it("init-mismatch opens its segment with a discontinuity and the next rendition's init, recorded on the playlist, and a clean scenario is unchanged", async () => {
    const stream = { kind: "generated", renditions: ["720p", "360p"], audio: "video-only" } as const
    const faulted = await runOf(scenarios, { stream, faults: [{ kind: "init-mismatch", segment: 3 }] })
    const clean = await runOf(scenarios, { stream })
    const master = await textOf(await serve(clean, "master.m3u8"))
    const [first, second] = master.split("\n").filter((line) => /^playlist-\d+\.m3u8$/.test(line))
    const cleanText = await textOf(await serve(clean, first!))
    expect(cleanText).not.toContain("#EXT-X-DISCONTINUITY")

    const lines = (await textOf(await serve(faulted, first!))).split("\n")
    const at = lines.indexOf("#EXT-X-DISCONTINUITY")
    const init = (name: string) => name.replace(/^playlist-(\d+)\.m3u8$/, "init-$1.m4s")
    expect(lines[at + 1]).toBe(`#EXT-X-MAP:URI="${init(second!)}"`)
    expect(lines.slice(0, at).filter((line) => line.startsWith("#EXT-X-MAP"))).toEqual([`#EXT-X-MAP:URI="${init(first!)}"`])
    expect(lines.slice(0, at).filter((line) => line.startsWith("segment-"))).toHaveLength(2)

    const [playlist] = await recorded(faulted)
    expect(playlist).toMatchObject({ file: first, faults: [{ kind: "init-mismatch", segment: 3 }] })
    expect((await serve(faulted, init(second!))).status).toBe(200)
  })

  // A timer can fire a few ms before the clock measuring handledMs reaches it, so a 300 ms delay is held to 290.
  it("a status fault responds JSON on its segment and a delay fault holds the next, both recorded", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" }, faults: [{ kind: "status", status: 503, segment: 2 }, { kind: "delay", ms: 300, segment: 3 }] })
    const [second, third] = [await videoSegment(1), await videoSegment(2)]
    const faulted = await serve(run, second)
    expect(faulted.status).toBe(503)
    expect(Object.fromEntries(faulted.headers)).toMatchObject({ "content-type": "application/json", "cache-control": "no-store" })
    expect(JSON.parse(await textOf(faulted))).toEqual({ error: `Injected fault: 503 on ${second}.` })
    expect((await serve(run, third)).status).toBe(200)
    const [status, delay] = await recorded(run)
    expect(status).toMatchObject({ file: second, status: 503, faults: [{ kind: "status", segment: 2 }] })
    expect(delay).toMatchObject({ file: third, status: 200, faults: [{ kind: "delay", segment: 3 }] })
    expect(delay!.handledMs).toBeGreaterThanOrEqual(290)
  })

  it("a generated stream's missing-segment responds 404 on its segment alone", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" }, faults: [{ kind: "missing-segment", segment: 2 }] })
    const second = await videoSegment(1)
    expect((await serve(run, second)).status).toBe(404)
    expect((await serve(run, await videoSegment(2))).status).toBe(200)
  })

  it("Range responds 206 with its bytes, 416 past the end and 304 for a matching If-None-Match; CMCD comes from the query", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" } })
    const segment = await videoSegment(1)
    const ranged = await serve(run, `${segment}?CMCD=bl%3D2000`, { range: "bytes=0-99" })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get("content-range")).toMatch(/^bytes 0-99\/\d+$/)
    expect((await bytesOf(ranged)).length).toBe(100)
    expect((await serve(run, segment, { range: "bytes=999999999-" })).status).toBe(416)
    const unchanged = await serve(run, segment, { "if-none-match": ranged.headers.get("etag")! })
    expect(unchanged.status).toBe(304)
    expect(unchanged.body).toBeNull()
    expect((await recorded(run))[0]).toMatchObject({ file: segment, status: 206, bytes: 100, range: "bytes=0-99", cmcd: { bl: 2000 } })
  })

  it("If-None-Match matches weakly over a list", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" } })
    const segment = await videoSegment(1)
    const etag = (await serve(run, segment)).headers.get("etag")!
    expect((await serve(run, segment, { "if-none-match": `W/${etag}` })).status).toBe(304)
    expect((await serve(run, segment, { "if-none-match": `"other", ${etag}` })).status).toBe(304)
    expect((await serve(run, segment, { range: "bytes=0-9", "if-range": `W/${etag}` })).status).toBe(200)
  })

  it("a proxied segment streams upstream's bytes and records upstream's status", async () => {
    const run = await runOf(scenarios, { stream: { kind: "proxy", url: "https://cdn.example/usp/video.m3u8" } })
    const playlist = await serve(run, "master.m3u8")
    expect(playlist.status).toBe(200)
    const segment = uriLines(await textOf(playlist)).find((uri) => uri.endsWith(".m4s"))!.slice(`/play/${run}/`.length)
    const response = await serve(run, segment)
    expect(response.status).toBe(200)
    expect(response.headers.has("content-length"), "upstream stated no length, so its bytes are streamed rather than buffered").toBe(false)
    expect(Buffer.from(await bytesOf(response)).equals(fixture("usp-video.m4s"))).toBe(true)
    expect((await recorded(run)).at(-1)).toMatchObject({ status: 200, upstreamStatus: 200 })
  })

  it("a fault that rewrites a segment's bytes serves them under an ETag of their own, so the clean copy's ETag is never a 304", async () => {
    const clean = await runOf(scenarios, { stream: { kind: "generated" } })
    const faulted = await runOf(scenarios, { stream: { kind: "generated" }, faults: [{ kind: "truncate", segment: 2 }, { kind: "decode-order", segment: 3 }] })
    for (const segment of [await videoSegment(1), await videoSegment(2)]) {
      const whole = await serve(clean, segment)
      const etag = whole.headers.get("etag")!
      const rewritten = await serve(faulted, segment)
      expect(rewritten.headers.get("etag")).not.toBe(etag)
      const conditional = await serve(faulted, segment, { "if-none-match": etag })
      expect(conditional.status).toBe(200)
      expect(Buffer.from(await bytesOf(conditional)).equals(Buffer.from(await bytesOf(whole)))).toBe(false)
      expect((await serve(faulted, segment, { "if-none-match": rewritten.headers.get("etag")! })).status).toBe(304)
    }
  })

  it("a proxied truncated segment is served under an ETag of its own, and upstream's ETag is not answered 304", async () => {
    const run = await runOf(scenarios, { stream: { kind: "proxy", url: "https://cdn.example/usp/video.m3u8" }, faults: [{ kind: "truncate", segment: 1 }] })
    const segment = uriLines(await textOf(await serve(run, "master.m3u8"))).find((uri) => uri.endsWith(".m4s"))!.slice(`/play/${run}/`.length)
    const halved = await serve(run, segment)
    expect(halved.headers.get("etag")).not.toBe(CDN_ETAG)
    expect((await bytesOf(halved)).length).toBe(Math.floor(fixture("usp-video.m4s").length / 2))
    const conditional = await serve(run, segment, { "if-none-match": CDN_ETAG })
    expect(conditional.status).toBe(200)
    expect((await bytesOf(conditional)).length).toBe(Math.floor(fixture("usp-video.m4s").length / 2))
  })

  it("a proxied decode-order segment is served with its composition offsets zeroed, under an ETag of its own", async () => {
    const run = await runOf(scenarios, { stream: { kind: "proxy", url: "https://cdn.example/b-frames/video.m3u8" }, faults: [{ kind: "decode-order", segment: 1 }] })
    const segment = uriLines(await textOf(await serve(run, "master.m3u8"))).find((uri) => uri.endsWith(".m4s"))!.slice(`/play/${run}/`.length)
    const reordered = inDecodeOrder(fixture("b-frames-video.m4s"))
    expect(Buffer.from(reordered).equals(fixture("b-frames-video.m4s")), "the fixture states composition offsets").toBe(false)
    const served = await serve(run, segment)
    expect(served.headers.get("etag")).not.toBe(CDN_ETAG)
    expect(Buffer.from(await bytesOf(served)).equals(reordered)).toBe(true)
    const ranged = await serve(run, segment, { range: "bytes=0-99" })
    expect(ranged.status).toBe(206)
    expect(Buffer.from(await bytesOf(ranged)).equals(reordered.subarray(0, 100))).toBe(true)
  })

  it("a stitched slot of a generated stream serves the clip's segment, recorded with its break", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" }, stitches: [{ at: 4, duration: 4 }] })
    const local = (uri: string) => uri.slice(`/play/${run}/`.length)
    const variant = uriLines(await textOf(await serve(run, "master.m3u8")))[0]!
    const slot = uriLines(await textOf(await serve(run, local(variant)))).find((uri) => uri.includes("/~ad/"))!
    const response = await serve(run, local(slot))
    expect(response.status).toBe(200)
    expect((await bytesOf(response)).length).toBeGreaterThan(0)
    expect((await recorded(run)).at(-1)).toMatchObject({ status: 200, stitch: { break: "0.0", track: "video" } })
  })

  it("an interstitial's X-ASSET-URI serves a playable asset, and the primary playlist keeps its own segments", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" }, stitches: [{ at: 4, duration: 4, delivery: "interstitial" }] })
    const local = (uri: string) => uri.slice(`/play/${run}/`.length)
    const variant = uriLines(await textOf(await serve(run, "master.m3u8")))[0]!
    const primary = await textOf(await serve(run, local(variant)))

    expect(uriLines(primary).some((uri) => uri.includes("/~ad/")), "an interstitial replaced segments with ad slots").toBe(false)
    const tag = primary.split("\n").find((line) => line.includes("com.apple.hls.interstitial"))
    expect(tag, `no interstitial was announced: ${primary}`).toBeDefined()
    const asset = /X-ASSET-URI="([^"]+)"/.exec(tag!)?.[1]
    expect(asset, `no X-ASSET-URI in ${tag}`).toBeDefined()

    const master = await serve(run, local(asset!))
    expect(master.status, `the asset the player was told to fetch did not serve`).toBe(200)
    const rendition = uriLines(await textOf(master))[0]!
    const media = await serve(run, local(`/play/${run}/~interstitial/0/${rendition}`))
    expect(media.status).toBe(200)
    const segment = uriLines(await textOf(media)).find((uri) => uri.endsWith(".m4s"))!
    const bytes = await serve(run, `~interstitial/0/${segment}`)
    expect(bytes.status).toBe(200)
    expect((await bytesOf(bytes)).length, "the asset's own segment served no bytes").toBeGreaterThan(0)
  })

  // Read back through the served playlist, since the cut is what the player is given; a different document under
  // the same name cannot be served with the whole clip's etag.
  it("serves the interstitial asset cut to the break's own duration, not the whole clip", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" }, stitches: [{ at: 4, duration: 6, delivery: "interstitial" }] })
    const master = await textOf(await serve(run, "~interstitial/0/master.m3u8"))
    const rendition = uriLines(master)[0]!
    const cut = await textOf(await serve(run, `~interstitial/0/${rendition}`))
    const extinfs = [...cut.matchAll(/#EXTINF:([\d.]+)/g)].map(([, seconds]) => Number(seconds))
    const covered = extinfs.reduce((total, each) => total + each, 0)

    expect(extinfs.length, "the cut playlist lists no segments").toBeGreaterThan(0)
    expect(covered, "the cut falls short of the break, leaving the player nothing for the rest").toBeGreaterThanOrEqual(6)
    expect(covered, `the whole clip was served for a 6 s break: ${covered} s`).toBeLessThan(6 + extinfs[0]! + 0.001)
    expect(cut.trimEnd().endsWith("#EXT-X-ENDLIST"), "the cut does not end").toBe(true)

    const whole = await serve(run, "~interstitial/0/master.m3u8")
    expect((await serve(run, `~interstitial/0/${rendition}`)).headers.get("etag")).not.toBe(whole.headers.get("etag"))
  })

  // The list is decoded rather than asserted: a DURATION that came over as a string fails here, as it does in shaka.
  it("an interstitial-list break serves a list whose URI serves the asset", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" }, stitches: [{ at: 4, duration: 6, delivery: "interstitial-list" }] })
    const local = (uri: string) => uri.slice(`/play/${run}/`.length)
    const variant = uriLines(await textOf(await serve(run, "master.m3u8")))[0]!
    const primary = await textOf(await serve(run, local(variant)))

    const tag = primary.split("\n").find((line) => line.includes("com.apple.hls.interstitial"))
    expect(tag, `no interstitial was announced: ${primary}`).toBeDefined()
    expect(tag, "a list break named an asset instead").not.toContain("X-ASSET-URI")
    const listed = /X-ASSET-LIST="([^"]+)"/.exec(tag!)?.[1]
    expect(listed, `no X-ASSET-LIST in ${tag}`).toBeDefined()

    const listResponse = await serve(run, local(listed!))
    expect(listResponse.status, "the list the player was told to fetch did not serve").toBe(200)
    expect(listResponse.headers.get("content-type"), "the list is not served as JSON").toContain("json")
    const document = decodeOrThrow(AssetList, JSON.parse(await textOf(listResponse)))
    expect(document.ASSETS).toHaveLength(1)
    expect(document.ASSETS[0]!.DURATION).toBe(6)

    const asset = await serve(run, local(document.ASSETS[0]!.URI))
    expect(asset.status, "the asset the list names did not serve").toBe(200)
    expect(uriLines(await textOf(asset)).length, "the asset it names lists no renditions").toBeGreaterThan(0)
  })

  it("a break that names its asset directly serves no list, and the other way round", async () => {
    const uri = await runOf(scenarios, { stream: { kind: "generated" }, stitches: [{ at: 4, duration: 6, delivery: "interstitial" }] })
    expect((await serve(uri, "~interstitial/0/assets.json")).status, "a list was served for a break that names its asset").toBe(404)
    const list = await runOf(scenarios, { stream: { kind: "generated" }, stitches: [{ at: 4, duration: 6, delivery: "interstitial-list" }] })
    expect((await serve(list, "~interstitial/0/assets.json")).status).toBe(200)
  })

  // A player should play through a break it cannot fill, so the asset behind the list and the primary stay reachable.
  it("a faulted asset list responds 200 with a document the player cannot use, and nothing else changes", async () => {
    for (const [kind, expected] of [["interstitial-list-malformed", "<ASSETS/>"], ["interstitial-list-empty", `{"ASSETS":[]}`]] as const) {
      const run = await runOf(scenarios, {
        stream: { kind: "generated" },
        stitches: [{ at: 4, duration: 6, delivery: "interstitial-list" }],
        faults: [{ kind }]
      })
      const listResponse = await serve(run, "~interstitial/0/assets.json")
      expect(listResponse.status, `${kind} refused the list instead of serving one`).toBe(200)
      expect(await textOf(listResponse), kind).toBe(expected)
      expect((await recorded(run)).at(-1), `${kind} was not recorded as a fault`).toMatchObject({ status: 200, faults: [{ kind }] })

      const behind = await serve(run, "~interstitial/0/master.m3u8")
      expect(behind.status, `${kind} refused the asset behind the list`).toBe(200)
      expect(await textOf(behind), `${kind} reached the asset behind the list and replaced it too`).toMatch(/^#EXTM3U/)
      const variant = uriLines(await textOf(await serve(run, "master.m3u8")))[0]!
      const primary = await textOf(await serve(run, variant.slice(`/play/${run}/`.length)))
      expect(primary, `${kind} removed the announcement`).toContain("X-ASSET-LIST")
    }
  })

  it("an interstitial-asset fault refuses every file of the ad and nothing of the stream", async () => {
    const run = await runOf(scenarios, {
      stream: { kind: "generated" },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial" }],
      faults: [{ kind: "interstitial-asset", status: 503 }]
    })
    const local = (uri: string) => uri.slice(`/play/${run}/`.length)

    for (const file of ["master.m3u8", "playlist-1.m3u8", "init-1.m4s", "segment-1-1.m4s"]) {
      expect((await serve(run, `~interstitial/0/${file}`)).status, `${file} was served anyway`).toBe(503)
    }
    expect((await recorded(run)).at(-1), "the refusal was not recorded as a fault").toMatchObject({
      status: 503,
      faults: [{ kind: "interstitial-asset" }]
    })

    const variant = uriLines(await textOf(await serve(run, "master.m3u8")))[0]!
    const primary = await textOf(await serve(run, local(variant)))
    expect(primary).toContain("com.apple.hls.interstitial")
    const segment = uriLines(primary).find((uri) => uri.endsWith(".m4s"))!
    expect((await serve(run, local(segment))).status, "the fault reached the primary stream").toBe(200)
  })

  it("a file an interstitial asset does not hold is 404, and so is a stitch that is not there", async () => {
    const run = await runOf(scenarios, { stream: { kind: "generated" }, stitches: [{ at: 4, duration: 4, delivery: "interstitial" }] })
    expect((await serve(run, "~interstitial/0/nothing.m4s")).status).toBe(404)
    expect((await serve(run, "~interstitial/9/master.m3u8")).status).toBe(404)
  })

  it("an unknown run is 404 JSON", async () => {
    const response = await serve("run_000000000000", "master.m3u8")
    expect(response.status).toBe(404)
    expect(JSON.parse(await textOf(response))).toEqual({ error: "No run 'run_000000000000'." })
  })
})
