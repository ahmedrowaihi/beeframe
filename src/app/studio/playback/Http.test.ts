import { assert, describe, expect, it } from "vitest"
import { getInitSegmentTimescales, getSegmentDecodeTime, iterateIsobmffBoxes, parseISODuration } from "mediabunny"
import { NEVER, run } from "beeframe/gen/Gen"
import { advance, pending, ran, settle, type TestClock, testClock } from "beeframe/gen/Testing"
import { type Encoded, decodeOrThrow } from "beeframe/schema/Schema"
import { type Builds, buildsOf, testBuildsOf } from "beeframe/studio/core/media/Builds"
import { PackageError } from "beeframe/spec/media/Errors"
import { INLINE_MEDIA_WORKER } from "beeframe/studio/core/media/MediaWorker"
import { type CoreOptions } from "beeframe/studio/core/platform/Options"
import { segmentsOf } from "beeframe/studio/livesim/Bundle"
import { AVAILABILITY_START } from "beeframe/studio/livesim/Clock"
import { liveAt } from "beeframe/studio/livesim/Live"
import { GeneratedSource, ScenarioSpec } from "beeframe/spec/media/Spec"
import { coreWith } from "beeframe/studio/core/playback/Playback"
import { PLAIN, served } from "../platform/Loopback.testing.ts"
import { runOf, testOptions, uriLines } from "beeframe/studio/core/playback/Testing.testing"

const OPTIONS = testOptions()

const tested = ({ media }: CoreOptions) => testBuildsOf(media)


/** The describe's own core and studio, over `make`'s builds on `clock`, or the system clock when `null`, closed after it. */
const studioOver = (make: (options: CoreOptions) => Builds, clock: TestClock | null) => {
  const server = served(() => {
    const config = clock === null ? OPTIONS : { ...OPTIONS, clock }
    return coreWith(config, make(config), async () => {})
  }, PLAIN)
  const core = () => server.core
  const get = (url: string, headers: Record<string, string> = {}) => server.loopback.fetch(url, { headers })
  const text = async (url: string) => (await get(url)).text()
  return {
    core,
    get,
    head: (url: string) => server.loopback.fetch(url, { method: "HEAD" }),
    text,
    runOf: (spec: Encoded<typeof ScenarioSpec>) => runOf(core().scenarios, spec),
    recorded: async (runId: string) => (await ran(core().sessions.detail(runId))).requests,
    rulesOf: async (runId: string) => (await ran(core().sessions.detail(runId))).findings,
    secondVideoSegment: async () => segmentsOf(await ran(core().builds.build(generatedOf({ stream: { kind: "generated" } }))), "video")[1]![0]!,
    videoPlaylist: async (runId: string) => `/play/${runId}/${(await text(`/play/${runId}/master.m3u8`)).split("\n").find((line) => line.endsWith(".m3u8"))}`,
    setTime: (ms: number) => ran(clock!.setTime(ms)),
    adjust: (ms: number) => ran(clock!.adjust(ms)),
    advance: (ms: number) => advance(clock!, ms, 50)
  }
}

const Unpackageable = ({ media }: CoreOptions) =>
  buildsOf(media, {
    *mezzanine() {
      return "package.json"
    },
    *source() {
      throw new Error("not generating")
    }
  }, INLINE_MEDIA_WORKER)

const generatedOf = (spec: Encoded<typeof ScenarioSpec>) => decodeOrThrow(GeneratedSource, spec.stream)

const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer())

/** Reads `response`'s body as it arrives, counting the bytes so far. */
const reader = (response: Response) => {
  let received = 0
  const done = (async () => {
    const body = response.body!.getReader()
    for (let read = await body.read(); read.done !== true; read = await body.read()) received += read.value.length
  })()
  return { done, received: () => received }
}

describe("a stream the packager rejects", () => {
  const { core, get, runOf } = studioOver(Unpackageable, null)

  it("fails the build with PackageError and responds 500 JSON with the reason", async () => {
    const result = await run(core().builds.build(generatedOf({ stream: { kind: "generated" } })), NEVER)
    if (result.ok) throw new Error("the build succeeded")
    assert.instanceOf(result.error, PackageError)
    const { reason } = result.error
    expect(reason).not.toBe("")
    const runId = await runOf({ stream: { kind: "generated" } })
    const response = await get(`/play/${runId}/master.m3u8`)
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Packaging failed.", reason })
  })
})

describe("playback routes", { timeout: 120_000 }, () => {
  const { core, get, head, text, runOf, recorded, secondVideoSegment } = studioOver(tested, null)

  describe("serving", () => {
    it("serves the manifest and a Range of a segment, and records both with CMCD", async () => {
      const run = await runOf({ stream: { kind: "generated" }, name: "clean" })
      const manifest = await get(`/play/${run}/master.m3u8`)
      expect(manifest.status).toBe(200)
      expect(manifest.headers.get("content-type")).toBe("application/vnd.apple.mpegurl")
      expect(await manifest.text()).toContain("#EXTM3U")

      const segment = await secondVideoSegment()
      const ranged = await get(`/play/${run}/${segment}?CMCD=bl%3D2000`, { range: "bytes=0-99" })
      expect(ranged.status).toBe(206)
      expect(ranged.headers.get("content-length")).toBe("100")
      expect(ranged.headers.get("content-range")).toMatch(/^bytes 0-99\/\d+$/)
      expect(ranged.headers.get("etag")).toMatch(/^".+"$/)
      expect((await ranged.arrayBuffer()).byteLength).toBe(100)

      const stale = await get(`/play/${run}/${segment}`, { range: "bytes=0-99", "if-range": `"stale"` })
      expect(stale.status).toBe(200)
      await stale.arrayBuffer()
      expect((await get(`/play/${run}/${segment}`, { range: "bytes=999999999-" })).status).toBe(416)

      const headed = await head(`/play/${run}/${segment}`)
      expect(headed.status).toBe(200)
      expect(Number(headed.headers.get("content-length"))).toBeGreaterThan(100)

      expect((await get(`/play/${run}/nope.m4s`)).status).toBe(404)

      const requests = await recorded(run)
      expect(requests.map((r) => [r.method, r.file, r.status])).toEqual([
        ["GET", "master.m3u8", 200],
        ["GET", segment, 206],
        ["GET", segment, 200],
        ["GET", segment, 416],
        ["HEAD", segment, 200],
        ["GET", "nope.m4s", 404]
      ])
      expect(requests[1]).toMatchObject({ bytes: 100, range: "bytes=0-99", faults: [], cmcd: { bl: 2000 } })
    })
  })

  describe("a segment served in decode order", () => {
    it("serves the same media with every composition offset zeroed", async () => {
      const segment = await secondVideoSegment()
      const clean = await runOf({ stream: { kind: "generated" }, name: "clean" })
      const faulted = await runOf({
        stream: { kind: "generated" },
        name: "decode-order",
        faults: [{ kind: "decode-order", segment: 2, track: "video" }]
      })

      const before = await bytesOf(await get(`/play/${clean}/${segment}`))
      const after = await bytesOf(await get(`/play/${faulted}/${segment}`))
      assert.strictEqual(after.length, before.length, "an offset is a fixed-width field, so the segment keeps its length")

      const mdat = before.findIndex((_, at) => String.fromCharCode(...before.subarray(at, at + 4)) === "mdat")
      assert.isAbove(mdat, 0)
      assert.deepStrictEqual([...after.subarray(mdat)], [...before.subarray(mdat)], "the samples are the same pictures")
      assert.isFalse(after.subarray(0, mdat).every((byte, at) => byte === before[at]), "and the timing that frames them is not")

      const response = await get(`/play/${faulted}/${segment}`)
      expect(response.headers.get("cache-control")).toBe("no-store")
      await response.arrayBuffer()
    })
  })

  describe("a stream packaged as MPEG-TS", () => {
    it("plays in HLS, lists .ts segments, and responds 404 for the MPD DASH cannot carry", async () => {
      const run = await runOf({ stream: { kind: "generated", container: "ts", renditions: ["360p"], audio: "video-only" }, name: "ts" })
      const master = await get(`/play/${run}/master.m3u8`)
      expect(master.status).toBe(200)

      const variant = uriLines(await master.text())[0]!
      const media = await text(`/play/${run}/${variant}`)
      const segment = uriLines(media)[0]!
      expect(segment).toMatch(/\.ts$/)
      expect(media).not.toContain("EXT-X-MAP")

      const bytes = await bytesOf(await get(`/play/${run}/${segment}`))
      expect(bytes[0]).toBe(0x47)
      expect(bytes.length % 188).toBe(0)

      expect((await get(`/play/${run}/master.mpd`)).status).toBe(404)
    })
  })

  describe("faults", () => {
    it("truncate serves half, ignore-range responds 200, omit-length sends no content-length", async () => {
      const segment = await secondVideoSegment()
      const plain = await get(`/play/${await runOf({ stream: { kind: "generated" } })}/${segment}`)
      const whole = Number(plain.headers.get("content-length"))
      await plain.arrayBuffer()

      const truncated = await get(`/play/${await runOf({ stream: { kind: "generated" }, faults: [{ kind: "truncate", segment: 2 }] })}/${segment}`)
      expect((await truncated.arrayBuffer()).byteLength).toBe(Math.floor(whole / 2))

      const ignored = await get(`/play/${await runOf({ stream: { kind: "generated" }, faults: [{ kind: "ignore-range" }] })}/${segment}`, { range: "bytes=0-9" })
      expect(ignored.status).toBe(200)
      expect((await ignored.arrayBuffer()).byteLength).toBe(whole)

      const unmeasured = await get(`/play/${await runOf({ stream: { kind: "generated" }, faults: [{ kind: "omit-length" }] })}/${segment}`)
      expect(unmeasured.headers.get("content-length")).toBeNull()
      expect((await unmeasured.arrayBuffer()).byteLength).toBe(whole)
    })

    it("a fault naming a segment the stream lacks is 422 on every request", async () => {
      const run = await runOf({ stream: { kind: "generated" }, faults: [{ kind: "status", status: 404, segment: 9999 }] })
      const response = await get(`/play/${run}/master.mpd`)
      expect(response.status).toBe(422)
      expect(await response.text()).toContain("video segment 9999")
    })
  })

  describe("live", () => {
    it("serves a sliding window and refuses segments outside it", async () => {
      const run = await runOf({ stream: { kind: "generated", live: {} } })
      const playlist = await text(`/play/${run}/master.m3u8`)
      const media = playlist.split("\n").find((line) => line.endsWith(".m3u8"))!
      const listed = await text(`/play/${run}/${media}`)
      const newest = listed.trim().split("\n").at(-1)!
      const segment = await get(`/play/${run}/${newest}`)
      expect(segment.status).toBe(200)
      expect(segment.headers.get("etag")).toMatch(/-\d+"$/)
      await segment.arrayBuffer()
      expect((await get(`/play/${run}/${newest.replace(/-(\d+)\./, "-1.")}`)).status).toBe(404)
    })

    it("a served live segment's tfdt is its window start, in each track's own timescale", async () => {
      const spec = { stream: { kind: "generated", live: {} } } as const
      const run = await runOf(spec)
      const bundle = await ran(core().builds.build(generatedOf(spec)))
      const master = await text(`/play/${run}/master.m3u8`)
      const uris = [...master.matchAll(/URI="([^"]+\.m3u8)"/g), ...master.matchAll(/^(\S+\.m3u8)$/gm)].map(([, uri]) => uri!)
      expect(uris).toHaveLength(2)
      for (const uri of uris) {
        const newest = (await text(`/play/${run}/${uri}`)).trim().split("\n").at(-1)!
        const segment = await bytesOf(await get(`/play/${run}/${newest}`))
        const init = await bytesOf(await get(`/play/${run}/${newest.replace(/^segment-(\d+)-\d+/, "init-$1")}`))
        const startsAt = liveAt(bundle, Date.now() / 1000, { lowLatency: false, window: 6, endsAt: null }).segments.get(newest)!.startsAt
        expect(startsAt).toBeGreaterThan(60)
        expect(getSegmentDecodeTime(segment)! / [...getInitSegmentTimescales(init).values()][0]!).toBeCloseTo(startsAt, 3)
      }
    })
  })
})

const EDGE_AT = AVAILABILITY_START * 1000 + 13_200
const EDGE = 6
const EDGE_STARTS_AT = 12
const lowLatency = { kind: "generated", live: { lowLatency: true } } as const


/** `uri` scopes them to one segment: a playlist lists the parts of completed segments too (RFC 8216bis 6.2.2). */
const partLines = (playlist: string, uri?: string) =>
  playlist.split("\n").filter((line) => line.startsWith("#EXT-X-PART:") && (uri === undefined || line.includes(`URI="${uri}"`)))

const byteranges = (playlist: string, uri?: string) =>
  partLines(playlist, uri).flatMap((line) => {
    const found = /BYTERANGE="(\d+)@(\d+)"/.exec(line)
    return found === null ? [] : [{ size: Number(found[1]), offset: Number(found[2]) }]
  })

describe("low-latency live", { timeout: 120_000, concurrent: false }, () => {
  const { core, get, text, runOf, recorded, rulesOf, videoPlaylist, setTime, advance } = studioOver(tested, testClock(0))

  it("the edge playlist offers blocking reload, lists the edge segment's parts and hints the next", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: lowLatency })
    const playlist = await text(await videoPlaylist(run))
    const target = Number(/#EXT-X-PART-INF:PART-TARGET=([\d.]+)/.exec(playlist)![1])
    const holdBack = Number(/#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=([\d.]+)/.exec(playlist)![1])
    expect(holdBack).toBeGreaterThanOrEqual(3 * target)
    const edge = `segment-2-${EDGE}.m4s`
    expect(partLines(playlist, edge)).toHaveLength(2)
    expect(partLines(playlist).length, "RFC 8216bis 6.2.2: the completed segments behind the edge keep their parts").toBeGreaterThan(2)
    expect(playlist.split("\n")).not.toContain(edge)
    const ready = byteranges(playlist, edge).reduce((_, part) => part.offset + part.size, 0)
    expect(playlist.trimEnd().split("\n").at(-1)).toBe(`#EXT-X-PRELOAD-HINT:TYPE=PART,URI="${edge}",BYTERANGE-START=${ready}`)
    expect(playlist).not.toContain("#EXT-X-ENDLIST")
  })

  it("a blocking reload holds until its part exists, responds at once when it does, and refuses what is too far ahead", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: lowLatency })
    const url = await videoPlaylist(run)

    const edge = `segment-2-${EDGE}.m4s`
    expect(byteranges(await text(`${url}?_HLS_msn=${EDGE}&_HLS_part=1`), edge)).toHaveLength(2)

    const blocked = await pending(text(`${url}?_HLS_msn=${EDGE}&_HLS_part=2`))
    expect(blocked.done()).toBe(false)
    await advance(400)
    expect(byteranges(await blocked.promise, edge)).toHaveLength(3)

    for (const query of [`_HLS_msn=${EDGE + 2}`, `_HLS_msn=${EDGE}&_HLS_part=9`, "_HLS_part=0"]) {
      expect([query, (await get(`${url}?${query}`)).status]).toEqual([query, 400])
    }
  })

  it("a held reload the player leaves is a no-store 503, recorded as nothing the run judges", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: lowLatency })
    const url = await videoPlaylist(run)
    const [requests, findings] = [await recorded(run), await rulesOf(run)]
    const leaving = new AbortController()
    const held = await pending(core().playback.fetch(new Request(`http://studio${url}?_HLS_msn=${EDGE}&_HLS_part=2`, { signal: leaving.signal })))
    expect(held.done()).toBe(false)
    leaving.abort()
    const response = await held.promise
    expect([response.status, response.headers.get("cache-control")]).toEqual([503, "no-store"])
    expect(await recorded(run)).toEqual(requests)
    expect(await rulesOf(run)).toEqual(findings)
  })

  it("a listed part is exactly its bytes: part 0 opens with the styp and sidx, a later part on its own moof; a hinted part is held until it exists", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: lowLatency })
    const playlist = await text(await videoPlaylist(run))
    const edgeParts = byteranges(playlist, `segment-2-${EDGE}.m4s`)
    const [opening, second] = [edgeParts[0]!, edgeParts[1]!]
    const segment = `/play/${run}/segment-2-${EDGE}.m4s`

    const response = await get(segment, { range: `bytes=${second.offset}-${second.offset + second.size - 1}` })
    expect(response.status).toBe(206)
    const part = await bytesOf(response)
    expect(part.length).toBe(second.size)
    const boxes = [...iterateIsobmffBoxes(part)]
    expect(boxes.map((box) => box.type)).toEqual(["moof", "mdat"])
    expect(boxes[1]!.start + boxes[1]!.size).toBe(part.length)
    const timescale = [...getInitSegmentTimescales(await bytesOf(await get(`/play/${run}/init-2.m4s`))).values()][0]!
    const first = Number(/DURATION=([\d.]+)/.exec(partLines(playlist, `segment-2-${EDGE}.m4s`)[0]!)![1])
    expect(getSegmentDecodeTime(part)! / timescale).toBeCloseTo(EDGE_STARTS_AT + first, 3)

    const hinted = Number(/BYTERANGE-START=(\d+)/.exec(playlist)![1])
    const held = await pending(get(segment, { range: `bytes=${hinted}-${hinted}` }).then(async (r) => {
      await r.arrayBuffer()
      return r.status
    }))
    expect(held.done()).toBe(false)
    await advance(400)
    expect(await held.promise).toBe(206)

    await advance(600)
    const whole = await bytesOf(await get(segment))
    expect(whole.subarray(second.offset, second.offset + second.size)).toEqual(part)
    expect([...iterateIsobmffBoxes(whole.subarray(0, opening.size))].map((box) => box.type)).toEqual(["styp", "sidx", "moof", "mdat"])
  })

  it("low-latency DASH is dynamic, fetchable early, and streams the segment in progress as its chunks exist", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: lowLatency })
    const mpd = await text(`/play/${run}/master.mpd`)
    expect(mpd).toMatch(/<MPD[^>]*type="dynamic"/)
    const template = /<SegmentTemplate[^>]*media="segment-2-\$Number\$\.m4s"[^>]*>[\s\S]*?<\/SegmentTemplate>/.exec(mpd)![0]
    const offset = Number(/availabilityTimeOffset="([\d.]+)"/.exec(template)![1])
    const timescale = Number(/timescale="(\d+)"/.exec(template)![1])
    const timeline = [...template.matchAll(/<S t="\d+" d="(\d+)"\/>/g)]
    const number = Number(/startNumber="(\d+)"/.exec(template)?.[1] ?? 1) + timeline.length - 1
    expect(number).toBe(EDGE)

    const playlist = await text(await videoPlaylist(run))
    const firstChunk = Number(/DURATION=([\d.]+)/.exec(partLines(playlist, `segment-2-${number}.m4s`)[0]!)![1])
    expect(offset).toBeGreaterThan(0)
    expect(offset).toBeLessThanOrEqual(Number(timeline.at(-1)![1]) / timescale - firstChunk + 1e-9)

    const ready = byteranges(playlist, `segment-2-${number}.m4s`).reduce((_, part) => part.offset + part.size, 0)
    const response = await get(`/play/${run}/segment-2-${number}.m4s`)
    expect(response.status).toBe(200)
    const reading = reader(response)
    await settle()
    expect(reading.received()).toBe(ready)
    await advance(1000)
    await reading.done
    const whole = await (await get(`/play/${run}/segment-2-${number}.m4s`)).arrayBuffer()
    expect(reading.received()).toBeGreaterThan(ready)
    expect(reading.received()).toBe(whole.byteLength)
  })

  it("a status fault applies to the live segment its source file backs, in the window and in progress", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({
      stream: lowLatency,
      faults: [{ kind: "status", status: 503, segment: 2 }, { kind: "status", status: 504, segment: EDGE + 1 }]
    })
    expect((await get(`/play/${run}/segment-2-1.m4s`)).status).toBe(503)
    const served = await get(`/play/${run}/segment-2-2.m4s`)
    expect(served.status).toBe(200)
    await served.arrayBuffer()
    expect((await get(`/play/${run}/segment-2-${EDGE}.m4s`)).status).toBe(504)
    expect(await recorded(run)).toMatchObject([
      { file: "segment-2-1.m4s", status: 503, faults: [{ segment: 2 }] },
      { file: "segment-2-2.m4s", status: 200, faults: [] },
      { file: `segment-2-${EDGE}.m4s`, status: 504, faults: [{ segment: EDGE + 1 }] }
    ])
  })

  it("RFC 8216bis 6.2.5.2: at segment 6 a reload two segments ahead is held its 12 s, within three target durations (18 s), and a playlist the stream lacks is 404", async () => {
    await setTime(AVAILABILITY_START * 1000 + 12_100)
    const run = await runOf({ stream: { kind: "generated", segmentSeconds: 6, live: { lowLatency: true } } })
    const url = await videoPlaylist(run)
    expect((await get(`/play/${run}/playlist-9.m3u8?_HLS_msn=0`)).status).toBe(404)
    const held = await pending(get(`${url}?_HLS_msn=3`).then(async (response) => [response.status, await response.text()] as const))
    await advance(11_500)
    expect(held.done()).toBe(false)
    await advance(1_000)
    const [status, body] = await held.promise
    expect(status).toBe(200)
    expect(body).toMatch(/^segment-\d+-3\.m4s$/m)
  })

  it("RFC 8216bis 6.2.5.2: a reload for the part after a segment's last waits for part 0 of the next segment", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: lowLatency })
    const url = await videoPlaylist(run)
    await advance(900)
    const whole = await bytesOf(await get(`/play/${run}/segment-2-${EDGE}.m4s`))
    const count = [...iterateIsobmffBoxes(whole)].filter((box) => box.type === "moof").length

    const blocked = await pending(text(`${url}?_HLS_msn=${EDGE}&_HLS_part=${count}`))
    expect(blocked.done()).toBe(false)
    await advance(500)
    expect(await blocked.promise).toContain(`#EXT-X-PART:DURATION=`)
  })

  it("RFC 8216bis 4.4.3.8: every media playlist has the stream's part target and holds back three of it", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: lowLatency })
    const master = await text(`/play/${run}/master.m3u8`)
    const uris = [
      ...[...master.matchAll(/URI="([^"]+\.m3u8)"/g)].map(([, uri]) => uri!),
      ...master.split("\n").filter((line) => line.endsWith(".m3u8"))
    ]
    const playlists = await Promise.all(uris.map((uri) => text(`/play/${run}/${uri}`)))
    const holdBacks = playlists.map((playlist) => Number(/PART-HOLD-BACK=([\d.]+)/.exec(playlist)![1]))
    const targets = playlists.map((playlist) => Number(/PART-TARGET=([\d.]+)/.exec(playlist)![1]))
    expect(playlists.length).toBeGreaterThan(1)
    expect(new Set(targets)).toEqual(new Set([0.5]))
    expect(new Set(holdBacks)).toEqual(new Set([1.5]))
  })

  it("RFC 8216bis 6.2.6: a preload-hint request streams each part once it is whole, not the segment once it is done", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: lowLatency })
    const url = await videoPlaylist(run)
    const hinted = Number(/BYTERANGE-START=(\d+)/.exec(await text(url))![1])
    const segment = `/play/${run}/segment-2-${EDGE}.m4s`

    const held = await pending(get(segment, { range: `bytes=${hinted}-` }))
    expect(held.done()).toBe(false)
    await advance(400)
    const response = await held.promise
    expect(response.status).toBe(206)
    const reading = reader(response)
    await settle()
    const part = byteranges(await text(url), `segment-2-${EDGE}.m4s`).find((listed) => listed.offset === hinted)!
    expect(reading.received()).toBe(part.size)

    await advance(600)
    await reading.done
    const whole = await (await get(segment)).arrayBuffer()
    expect(response.headers.get("content-range")).toBe(`bytes ${hinted}-${whole.byteLength - 1}/${whole.byteLength}`)
    expect(reading.received()).toBe(whole.byteLength - hinted)
  })
})

const lastMsnOf = (playlist: string) => Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)![1]) + (playlist.match(/^#EXTINF/gm) ?? []).length - 1

describe("time-bounded live", { timeout: 120_000, concurrent: false }, () => {
  const { get, text, runOf, recorded, rulesOf, videoPlaylist, setTime, adjust, advance } = studioOver(tested, testClock(0))

  it("RFC 8216bis 6.2.1: live.duration after the run's creation each media playlist gains EXT-X-ENDLIST over its final window, which never changes again; its segments stay available and reloads are a finding", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: { kind: "generated", live: { duration: 10 } } })
    const url = await videoPlaylist(run)
    await adjust(9_999)
    expect(await text(url)).not.toContain("#EXT-X-ENDLIST")
    await adjust(1)
    const ended = await text(url)
    expect(ended.trimEnd().split("\n").at(-1)).toBe("#EXT-X-ENDLIST")
    await adjust(60_000)
    expect(await text(url)).toBe(ended)
    const last = await get(`/play/${run}/${uriLines(ended).at(-1)}`)
    expect(last.status).toBe(200)
    await last.arrayBuffer()
    const reloads = (await recorded(run)).filter(({ file }) => file.startsWith("playlist-"))
    expect(reloads.map((request) => request.ended)).toEqual([false, true, true])
    expect((await rulesOf(run)).map(({ observed, rule }) => [rule, observed])).toEqual([["reload-after-endlist", expect.stringContaining("live.duration ran out; RFC 8216bis 4.4.3.4")]])
  })

  it("DASH-IF Timing Model 13.6.1: the ended MPD stays dynamic without @minimumUpdatePeriod, @mediaPresentationDuration at its last segment's end, and never changes again", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: { kind: "generated", live: { duration: 10 } } })
    const live = await text(`/play/${run}/master.mpd`)
    expect(live).toContain("minimumUpdatePeriod")
    expect(live).not.toContain("mediaPresentationDuration")
    await adjust(10_000)
    const ended = await text(`/play/${run}/master.mpd`)
    expect(ended).toMatch(/<MPD[^>]*type="dynamic"/)
    expect(ended).not.toContain("minimumUpdatePeriod")
    const ends = [...ended.matchAll(/<AdaptationSet[\s\S]*?<\/AdaptationSet>/g)].map(([set]) => {
      const [, t, d] = [...set.matchAll(/<S t="(\d+)" d="(\d+)"\/>/g)].at(-1)!
      return (Number(t) + Number(d)) / Number(/timescale="(\d+)"/.exec(set)![1])
    })
    expect(parseISODuration(/mediaPresentationDuration="([^"]+)"/.exec(ended)![1]!), "the earliest track end").toBeCloseTo(Math.min(...ends), 3)
    await adjust(60_000)
    expect(await text(`/play/${run}/master.mpd`)).toBe(ended)
    expect((await recorded(run)).map((request) => request.ended)).toEqual([false, true, true])
    expect((await rulesOf(run)).map(({ observed }) => observed)).toEqual([expect.stringContaining("DASH-IF Timing Model 13.6.1")])
  })

  it("RFC 8216bis 6.2.5.2: at the end parts and preload hints stop, and blocking reloads return the final playlist at once, one held from before the end included", async () => {
    await setTime(EDGE_AT)
    const run = await runOf({ stream: { kind: "generated", live: { lowLatency: true, duration: 10 } } })
    const url = await videoPlaylist(run)
    await advance(9_000)
    const before = await text(url)
    expect(before).toContain("#EXT-X-PRELOAD-HINT")
    const held = await pending(text(`${url}?_HLS_msn=${lastMsnOf(before) + 2}`))
    expect(held.done()).toBe(false)
    await advance(1_100)
    const final = await held.promise
    expect(final.trimEnd().split("\n").at(-1)).toBe("#EXT-X-ENDLIST")
    for (const tag of ["#EXT-X-PART:", "#EXT-X-PART-INF", "#EXT-X-PRELOAD-HINT", "CAN-BLOCK-RELOAD"]) expect(final).not.toContain(tag)
    const late = await pending(get(`${url}?_HLS_msn=${lastMsnOf(final) + 50}&_HLS_part=3`))
    expect(late.done()).toBe(true)
    const response = await late.promise
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(final)
  })
})
