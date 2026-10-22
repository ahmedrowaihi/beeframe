import { concat } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import type { ServedAd } from "beeframe/breaks/HlsSplice"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { SEGMENT_SECONDS as CHUNK_SECONDS, segmentBytes, VIDEO_INIT } from "../publisher.ts"
import { adjust, liveOriginOf, served } from "./Served.ts"

const CHUNKS = 2
const SEGMENT_SECONDS = CHUNKS * CHUNK_SECONDS

/** Segment `n`'s first `chunks` chunks, which is how verify-origin's publisher grows it under one name. */
const segmentOf = (n: number, chunks: number) => concat(...Array.from({ length: chunks }, (_, k) => segmentBytes(n * CHUNKS + k)))

/** Segments pushed before the channel has the whole one and the growing one its low-latency MPD is made of. */
const SETTLED = 2
const AVAIL_AT = 20
const AVAIL_SECONDS = 6

/** The conformed creative verify-origin's VAST decision splices: three whole two-second segments at numbered URLs. */
const AD: ServedAd = {
  map: "https://ads.test/spot/v0/init.mp4",
  segments: [1, 2, 3].map((n) => ({ uri: `https://ads.test/spot/v0/${n}.m4s?sessionId=viewer`, seconds: 2 })),
  codecs: "avc1.64000b",
  timeline: { timescale: 90_000, start: 0 }
}

/** When the channel's MPD says it started, once one has said so. */
interface Epoch {
  at: number | null
}

const originAt = (epoch: Epoch) => liveOriginOf({
  ingest: { ...INGEST_DEFAULTS, windowSeconds: 17 },
  streamOf: (name, { ingest }) => ({
    source: { live: ingest.liveSourceOf(name), manifests: LIVE_MANIFESTS },
      breaks: () => {
        const { at } = epoch
        return at === null ? [] : [{
          asset: "https://ads.test/spot/master.m3u8",
          plan: { at: at + AVAIL_AT, every: null, duration: AVAIL_SECONDS, clip: null, delivery: "spliced", assetList: { duration: "number" }, timestamps: "continuous", signal: "none", scte35: { command: "time_signal", hls: [] } },
          spliced: AD
        }]
      }
  })
})

interface Listed {
  readonly id: string
  readonly start: number
  readonly offset: number
  readonly segments: ReadonlyArray<{ readonly start: number; readonly end: number }>
}

const secondsOf = (duration: string) => Number(/^PT([\d.]+)S$/.exec(duration)![1])

/** Each Period's `@id`, `@start`, `@availabilityTimeOffset`, and its segments' times on the MPD's timeline. */
const periodsIn = (mpd: string): ReadonlyArray<Listed> =>
  [...mpd.matchAll(/<Period ([^>]*)>([\s\S]*?)<\/Period>/g)].map(([, attributes, body]) => {
    const start = secondsOf(/start="([^"]*)"/.exec(attributes!)![1]!)
    const template = /<Segment(?:Template|List) ([^>]*)>/.exec(body!)![1]!
    const timescale = Number(/timescale="(\d+)"/.exec(template)![1])
    const presented = Number(/presentationTimeOffset="(\d+)"/.exec(template)?.[1] ?? 0) / timescale
    return {
      id: /id="([^"]*)"/.exec(attributes!)![1]!,
      start,
      offset: Number(/availabilityTimeOffset="([\d.]+)"/.exec(template)?.[1] ?? 0),
      segments: [...body!.matchAll(/<S t="(\d+)" d="(\d+)"(?: r="(\d+)")?/g)].flatMap(([, t, d, r = "0"]) =>
        Array.from({ length: Number(r) + 1 }, (_, k) => {
          const from = start + (Number(t) + k * Number(d)) / timescale - presented
          return { start: from, end: from + Number(d) / timescale }
        })
      )
    }
  })

interface Refresh {
  readonly wall: number
  readonly periods: ReadonlyArray<Listed>
  readonly etag: string
  readonly pushed: boolean
  readonly revalidated: number | null
}

/**
 * The MPD of a low-latency channel a publisher grows chunk by chunk, refreshed every half second across a VAST-decided
 * avail, as verify-origin's low-latency ad case pushes it: each segment's chunks as their media elapses, so its edge keeps
 * to the wall clock. Each refresh is revalidated with the ETag of the one before it.
 */
const refreshes = async () => {
  const epoch: Epoch = { at: null }
  await using live = originAt(epoch)
  const { origin, receiver } = live
  await adjust(receiver, 1_000_000)
  await receiver.put("cadll/v0/init.cmfv", VIDEO_INIT, null)
  const seen: Array<Refresh> = []
  for (let n = 0; n < 10; n++) {
    for (let chunks = 1; chunks <= CHUNKS; chunks++) {
      await receiver.put(`cadll/v0/${n}.cmfv`, segmentOf(n, chunks), null)
      for (let step = 0; step < 4; step++) {
        const fresh = await served(origin, "cadll", "manifest.mpd?sessionId=viewer")
        const text = new TextDecoder().decode(fresh.body)
        const stated = /availabilityStartTime="([^"]+)"/.exec(text)
        if (stated !== null) epoch.at = Date.parse(stated[1]!) / 1000
        const { at } = epoch
        const before = seen.at(-1)
        if (at !== null && n >= SETTLED) seen.push({
          wall: receiver.clock.now() / 1000 - at,
          periods: periodsIn(text),
          etag: fresh.headers.etag!,
          pushed: step === 0,
          revalidated: before === undefined ? null : (await served(origin, "cadll", "manifest.mpd?sessionId=viewer", { ifNoneMatch: before.etag })).status
        })
        await adjust(receiver, 500)
      }
    }
  }
  return seen
}

/**
 * DASH-IF Low-latency Modes 9.X.5 6: a player reads a growing segment to its end before it requests the next, so a
 * low-latency MPD across an ad lists each segment before it may be fetched, the content's on either side of each Period
 * boundary as well as the ad's, and never moves a Period it listed (DASH-IF Timing Model 13.6).
 */
describe("a low-latency channel's MPD across an avail", () => {
  it("lists every segment across both Period boundaries before it is available, and never moves a Period", async () => {
    const seen = await refreshes()
    const ids = (refresh: Refresh) => refresh.periods.map(({ id }) => id)
    const firstWith = (id: string) => seen.find((refresh) => ids(refresh).includes(id))!
    const adOpens = firstWith(`${AVAIL_AT * 1000}-ad0`)
    const resumes = firstWith(`0-${(AVAIL_AT + AVAIL_SECONDS) * 1000}`)
    assert.isDefined(adOpens, "the ad Period is listed")
    assert.isDefined(resumes, "the content resumes in a Period of its own")
    const content = adOpens.periods.find(({ id }) => id === "0")!
    assert.isAtLeast(content.segments.at(-1)!.end, AVAIL_AT, "the content before the ad lists the segment the splice cuts")
    const ad = resumes.periods.find(({ id }) => id === `${AVAIL_AT * 1000}-ad0`)!
    assert.lengthOf(ad.segments, AD.segments.length, "the ad is whole before the content resumes")
    const resumed = resumes.periods.find(({ id }) => id === `0-${(AVAIL_AT + AVAIL_SECONDS) * 1000}`)!
    assert.deepStrictEqual([resumed.start, resumed.offset], [AVAIL_AT + AVAIL_SECONDS, SEGMENT_SECONDS - CHUNK_SECONDS])
    assert.isAtMost(resumed.segments[0]!.start, AVAIL_AT + AVAIL_SECONDS, "the content resumes listed by the segment that overlaps the ad's end")
    const listedAt = new Map<string, number>()
    for (const refresh of seen) {
      for (const period of refresh.periods) {
        for (const { end } of period.segments) {
          const key = `${period.id} ${end.toFixed(3)}`
          if (!listedAt.has(key)) listedAt.set(key, refresh.wall)
          assert.isAtMost(listedAt.get(key)!, Math.max(seen[0]!.wall, end - period.offset), `${key} is listed before it is available`)
        }
      }
    }
    for (const [at, refresh] of seen.entries()) {
      for (const period of seen[at - 1]?.periods ?? []) {
        const kept = refresh.periods.find(({ id }) => id === period.id)
        if (kept !== undefined) assert.strictEqual(kept.start, period.start, `${period.id} keeps its @start`)
      }
    }
  })

  it("revalidates as 304 between pushes, and as a new MPD after one", async () => {
    const seen = await refreshes()
    for (const { pushed, revalidated, wall } of seen.slice(1)) assert.strictEqual(revalidated, pushed ? 200 : 304, `${wall.toFixed(1)} s`)
  })
})
