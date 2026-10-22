import { AsyncLocalStorage } from "node:async_hooks"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { BrowserContext, Page, Request as Requested } from "playwright"
import { type Encoded, type Infer, type Schema as Decoded, decode, decodeOrThrow, number } from "beeframe/schema/Schema"
import type { ScenarioSpec } from "beeframe/spec/media/Spec"
import { STUDIO_DEFAULTS } from "beeframe/studio/platform/Http"
import { Created, eventsPathOf, RunDetail } from "beeframe/spec/scenarios/Domain"
import { REPORT_SCRIPT } from "beeframe/studio/harness/Page"
import { STATE } from "beeframe/spec/sessions/Domain"
import { rebufferedDuring } from "beeframe/studio/findings/Metrics"
import { completedSegmentParts, endedWithFlatFrames } from "./Readings.ts"
import { DROPPED_KEY, errorCodeOf, FRAMES_KEY, isError, stateOf } from "beeframe/studio/findings/Timeline"
import { awake, stalledLine } from "./awake.ts"
import { check, HLS_BUNDLE, pooled, summary, watched } from "./harness.ts"
import { launchedStudio } from "./launched.ts"
import { exit, playerBrowser, tempDir } from "./teardown.ts"
import { until } from "beeframe/gen/Testing"

type Detail = Infer<typeof RunDetail>

/** A delay's timer can fire a few ms before the clock that measures `handledMs` reaches it. */
const TIMER_JITTER_MS = 10

/** Graceful HTTP shutdown waits for idle keep-alive sockets (up to the 120 s idle timeout); the process is exiting anyway. */

interface Case {
  readonly name: string
  /**
   * A generated stream is built first by a scenario of its own: a cold encode or bundle outlasts shaka 5.3.2's
   * default `connectionTimeout` of 10 s over its two attempts, and the run then records no request at all.
   */
  readonly spec: Encoded<typeof ScenarioSpec> | (() => Promise<Encoded<typeof ScenarioSpec>>)
  /** Evaluated in the page until true; a live stream's currentTime starts at the live edge, so it counts played time. */
  readonly until?: string
  /** The harness plays a generated stream as DASH unless told otherwise. */
  readonly format?: "hls" | "dash"
  /** `reached`: `until` became true before the timeout, or the player failed. */
  readonly checks: (detail: Detail, reached: boolean, seen: Seen) => ReadonlyArray<readonly [string, boolean]>
  /** Reads the run's stream after playing; its requests are recorded after `detail` was read. */
  readonly after?: (run: Detail["run"], detail: Detail) => Promise<ReadonlyArray<readonly [string, boolean]>>
  /** The harness page plays in shaka; `hls.js` plays the run's HLS in hls.js instead, served into the app's own origin. */
  readonly player?: "hls.js"
  /** With hls.js: its own CMCD on, so a run shows what the player itself reports. */
  readonly observe?: true
  /** The studio that serves it: the one every other case uses unless stated. */
  readonly studio?: string
  /** The play page whose ClearKey keys shaka is given: a proxied run's own page has none. */
  readonly keysFrom?: () => string
  /** Timed by the wall clock (blocking reloads, parts at their cadence), so it runs alone, after the concurrent cases. */
  readonly serial?: true
}

/** What the page's media element did, sampled once a second: `[ms, totalVideoFrames, currentTime, paused, video.error code]`. */
interface Seen {
  readonly samples: ReadonlyArray<readonly [number, number, number, boolean, number | null]>
  /** Every media element `error` event as it fired, `[ms, totalVideoFrames, video.error code]`: a player that recovers clears `video.error` before a sample can see it. */
  readonly mediaErrors: ReadonlyArray<readonly [number, number, number]>
  /** Every hls.js ERROR event, fatal or not: what the application was told. */
  readonly errors: ReadonlyArray<string>
  readonly error: string | null
}

/**
 * The generated source's 25 fps over 2 s segments: segment 2 is frames 51 to 100, the last before `init-mismatch` at 3.
 * Chrome's `totalVideoFrames` when the decode fails is not one number for the same bytes — 89 to 98 over the same
 * run — since frames still in the decoder's reorder queue (two B-frames deep here) are lost with the pipeline.
 */
const SEGMENT_2_FRAMES = { after: 50, through: 100 }

/** What hls.js 1.7.3's gap controller raises, never fatal, when the element stalls before the decode error pauses it. */
const STALL_RECOVERIES = new Set(["mediaError/bufferNudgeOnStall", "mediaError/bufferSeekOverHole", "mediaError/bufferStalledError"])

const failedAt = ({ mediaErrors, samples }: Seen) => {
  const failed = mediaErrors.find(([, , code]) => code === 3)
  return failed === undefined ? "it never failed" : `it failed at ${failed[1]}, most counted ${Math.max(...samples.map(([, frames]) => frames))}`
}

const SAMPLER = `setInterval(() => {
  const video = document.querySelector("video")
  if (!video) return
  ;(window.__samples ??= []).push([Math.round(performance.now()), video.getVideoPlaybackQuality().totalVideoFrames, video.currentTime, video.paused, video.error?.code ?? null])
}, 1000)
document.addEventListener("error", (event) => {
  if (!(event.target instanceof HTMLMediaElement) || event.target.error === null) return
  ;(window.__mediaErrors ??= []).push([Math.round(performance.now()), event.target.getVideoPlaybackQuality().totalVideoFrames, event.target.error.code])
}, true)`

const PLAYED_10S = "document.querySelector('video')?.currentTime >= 10"
const PLAYED_LIVE_10S =
  "(() => { const v = document.querySelector('video'); let s = 0; for (let i = 0; v && i < v.played.length; i++) s += v.played.end(i) - v.played.start(i); return s >= 10 })()"

/** hls.js in lowLatencyMode on the app's origin, so `/play` records its part fetches as any player's. */
const hlsPage = (manifest: string, observed: { readonly runId: string } | null) => `<!doctype html>
<meta charset="utf-8">
<video controls muted autoplay playsinline style="width:640px;background:#000"></video>
<script src="/__hlsjs/hls.js"></script>
<script>
(() => {
  const video = document.querySelector("video")
  window.playback = { error: null, errors: [] }
  if (!window.Hls || !Hls.isSupported()) { window.playback.error = "hls.js is not supported here"; return }
  const hls = new Hls({ lowLatencyMode: true${observed === null ? "" : `, cmcd: { sessionId: ${JSON.stringify(observed.runId)}, useHeaders: false }`} })
  hls.on(Hls.Events.ERROR, (_, data) => {
    window.playback.errors.push((data.fatal ? "fatal " : "") + data.type + "/" + data.details)
    if (data.fatal) window.playback.error = data.type + "/" + data.details
  })
  ${observed === null ? "" : `
  ${REPORT_SCRIPT}
  /** hls.js states neither a frame count nor a play state, so this page posts what the element shows: the decoded count and CMCD sta, every 5 s, on a timer because a frozen picture fires no timeupdate. */
  setInterval(() => {
    const quality = video.getVideoPlaybackQuality()
    const sta = video.ended ? "e" : video.paused ? "a" : video.readyState > 2 ? "p" : "w"
    report(${JSON.stringify(eventsPathOf(observed.runId))}, "e=t,sta=" + sta + ",${FRAMES_KEY}=" + quality.totalVideoFrames + ",${DROPPED_KEY}=" + quality.droppedVideoFrames + ",ts=" + Date.now())
  }, 5000)`}
  hls.on(Hls.Events.MANIFEST_PARSED, () => { video.play().catch(() => undefined) })
  hls.loadSource(${JSON.stringify(manifest)})
  hls.attachMedia(video)
})()
</script>`

/**
 * The running case's deadline, aborted when it passes, so every request the case made to the app is dropped and the
 * app interrupts the work behind it, and nothing of the case outlives it.
 */
const deadlines = new AsyncLocalStorage<AbortSignal>()

const caseFetch = (input: string | URL, init?: RequestInit) => fetch(input, { ...init, signal: deadlines.getStore() ?? null })

const stated = (entry: Detail["timeline"][number] | undefined) => (entry?.kind === "player" ? stateOf(entry.cmcd) : null)

/** The studio's answer as `schema`, or a throw that carries its status and body. */
const answered = async <S extends Decoded<any, any>>(schema: S, response: Response): Promise<Infer<S>> => {
  const body = await response.text()
  if (!response.ok) throw new Error(`${response.status} from ${response.url}: ${body}`)
  try {
    return decodeOrThrow(schema, JSON.parse(body))
  } catch (error) {
    throw new Error(`${response.url} answered ${body}`, { cause: error })
  }
}

const createScenario = async (at: string, spec: Encoded<typeof ScenarioSpec>) =>
  answered(Created, await caseFetch(`${at}/v1/scenarios`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(spec)
  }))

const stitchChecks = (d: Detail): ReadonlyArray<readonly [string, boolean]> => {
  const slots = d.requests.filter((r) => r.stitch !== null && r.file.includes("/segment-") && r.status === 200)
  const last = slots.at(-1)
  const to = d.requests.find((r) => r.stitch?.to != null)?.stitch?.to ?? null
  const returned = d.requests.filter((r) =>
    last !== undefined && to !== null && r.at > last.at && r.stitch === null && (r.segment.video ?? -1) >= to && r.status === 200)
  const states = d.timeline.filter((e) => stated(e) !== null)
  /**
   * That playback resumed after the ad, not that the last state sampled happens to be `playing`: a live
   * DASH stream with a stitched ad rebuffers several times in a healthy run, so where teardown lands is
   * luck.
   */
  const playingAfter = (at: number) => states.some((entry) => entry.at > at && stated(entry) === STATE.playing)
  return [
    ["clip init served", d.requests.some((r) => r.stitch !== null && r.file.includes("/init-") && r.status === 200)],
    ["ad slots served", slots.length >= 3],
    ["upstream segments after the return", returned.length >= 3],
    ["playing after the return", last !== undefined && playingAfter(last.at) && returned.length >= 3],
    ["no failure", d.metrics.failure === null],
    ["no stitch findings", !d.findings.some((f) => f.rule.startsWith("stitch-"))]
  ]
}

const endedChecks = (d: Detail, reached: boolean): ReadonlyArray<readonly [string, boolean]> => [
  ["the video element ended", reached && d.metrics.failure === null],
  ["an ended playlist was served", d.requests.some((r) => r.ended)],
  ["no failure", d.metrics.failure === null && d.metrics.errors.length === 0]
]

const videoPlaylistOf = async (run: Detail["run"]) => {
  const master = await (await caseFetch(run.playback.hls)).text()
  return (await caseFetch(new URL(master.split("\n").find((line) => /^[^#].*\.m3u8$/.test(line))!, run.playback.hls))).text()
}

const extinfsOf = (playlist: string) => [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map(([, seconds]) => Number(seconds))

/** shaka sends `d=0` on the segments it requests before it knows their durations. */
const cmcdDurations = (d: Detail) =>
  d.requests.flatMap((r) => {
    const duration = r.segment.video === undefined ? undefined : decode(number, r.cmcd?.["d"] ?? null)
    return duration?.ok === true && duration.value > 0 ? [duration.value] : []
  })

const near = (value: number, to: number, within: number) => Math.abs(value - to) <= within

/** A second studio as an install from npm first runs: no source videos and no encodes, so its first scenario generates both. */
const freshDirs = {
  data: tempDir("app-verify-fresh-data-"),
  assets: tempDir("app-verify-fresh-assets-"),
  cache: tempDir("app-verify-fresh-cache-")
}
const { stop: stopFresh, base: freshListening } = launchedStudio({
  ...STUDIO_DEFAULTS,
  env: { PROXY_ALLOW_HOSTS: "127.0.0.1", DATA_DIR: freshDirs.data, ASSETS_DIR: freshDirs.assets, CACHE_DIR: freshDirs.cache }
})
const freshBase = await freshListening

const CASES: ReadonlyArray<Case> = [
  {
    name: "generated live HLS, 6 s segments, window 6",
    spec: { name: "verify shape 6", stream: { kind: "generated", segmentSeconds: 6, live: { window: 6 } } },
    format: "hls",
    until: PLAYED_LIVE_10S,
    checks: (d) => [
      ["no failure", d.metrics.failure === null],
      ["3+ video segments recorded with CMCD d of 6000 ms", cmcdDurations(d).filter((ms) => near(ms, 6000, 100)).length >= 3],
      ["no video segment recorded with another nonzero CMCD d", cmcdDurations(d).every((ms) => near(ms, 6000, 100))]
    ],
    after: async (run) => {
      const playlist = await videoPlaylistOf(run)
      const extinfs = extinfsOf(playlist)
      return [
        ["EXT-X-TARGETDURATION:6", playlist.includes("#EXT-X-TARGETDURATION:6\n")],
        ["6 EXTINFs listed, each 6 s", extinfs.length === 6 && extinfs.every((seconds) => near(seconds, 6, 0.001))]
      ]
    }
  },
  {
    name: "generated LL-HLS, 4 s segments, 1 s parts",
    spec: { name: "verify shape 4 parts 1", stream: { kind: "generated", segmentSeconds: 4, live: { lowLatency: true, partSeconds: 1 } } },
    serial: true,
    format: "hls",
    /** shaka asks for a new video segment as each 4 s one completes, so three after the first blocking reload take 12 s and more. */
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 16"),
    checks: (d) => {
      const blocked = d.requests.filter((r) => r.blocking && r.status === 200)
      const since = blocked[0]?.at ?? Infinity
      const advanced = new Set(d.requests.filter((r) =>
        r.segment.video !== undefined && r.status === 200 && r.at > since).map((r) => r.segment.video))
      return [
        ["no failure", d.metrics.failure === null],
        ["blocking reloads recorded", blocked.length > 0],
        ["no blocking reload refused, which RFC 8216bis 6.2.5.2 allows only past three target durations", blocked.length > 0 &&
          !d.requests.some((r) => r.blocking && r.status === 503)],
        ["3+ video segments fetched after blocking reloads", advanced.size >= 3]
      ]
    },
    after: async (run) => {
      let playlist = ""
      await until(async () => {
        playlist = await videoPlaylistOf(run)
        return playlist.includes("#EXT-X-PART:")
      }, { timeoutMs: 6_000, everyMs: 1_200, signal: deadlines.getStore() })
      const partTarget = Number(/PART-TARGET=([\d.]+)/.exec(playlist)?.[1])
      const partDurations = [...playlist.matchAll(/#EXT-X-PART:DURATION=([\d.]+)/g)].map(([, seconds]) => Number(seconds))
      return [
        ["EXT-X-TARGETDURATION:4", playlist.includes("#EXT-X-TARGETDURATION:4\n")],
        ["every EXTINF 4 s", extinfsOf(playlist).length === 6 && extinfsOf(playlist).every((seconds) => near(seconds, 4, 0.001))],
        ["PART-TARGET 1 s, PART-HOLD-BACK three of it", playlist.includes("#EXT-X-PART-INF:PART-TARGET=1.000\n") && Number(/PART-HOLD-BACK=([\d.]+)/.exec(playlist)?.[1]) >= 3 * partTarget],
        ["parts listed, none over PART-TARGET", partDurations.length > 0 && partDurations.every((seconds) => seconds <= partTarget)],
        ["parts listed for a completed segment, not only the one being written (RFC 8216bis 6.2.2)", completedSegmentParts(playlist).length > 0]
      ]
    }
  },
  {
    name: "generated LL-HLS in hls.js: parts fetched by byte range from /play",
    spec: { name: "verify parts hls.js", stream: { kind: "generated", segmentSeconds: 4, live: { lowLatency: true, partSeconds: 1 } } },
    serial: true,
    player: "hls.js",
    until: PLAYED_LIVE_10S,
    /** hls.js sends no CMCD, so a run of it has no metrics: every check reads the requests the origin recorded. */
    checks: (d, reached) => {
      const ranged = d.requests.filter((r) => r.range !== null && /segment-\d+-\d+\./.test(r.file))
      return [
        ["hls.js played 10 s", reached && !d.requests.some((r) => r.status >= 500)],
        ["hls.js fetched parts by byte range", ranged.length > 0],
        ["every ranged part returned 206", ranged.length > 0 && ranged.every((r) => r.status === 206)],
        ["blocking reloads returned", d.requests.some((r) => r.blocking && r.status === 200)]
      ]
    },
    after: async (run) => [["parts listed for a completed segment", completedSegmentParts(await videoPlaylistOf(run)).length > 0]]
  },
  ...(["shaka", "hls.js"] as const).map((who): Case => {
    const initMismatch: Case = {
    name: `generated HLS with init-mismatch in ${who}`,
    spec: { name: `verify init-mismatch ${who}`, stream: { kind: "generated", renditions: ["720p", "360p"] }, faults: [{ kind: "init-mismatch", segment: 3 }] },
    format: "hls",
    until: "performance.now() > 25000",
    /**
     * The same input, two outcomes, pinned to hls.js 1.7.3 and shaka-player 5.3.2 in Chrome. Both fetch every
     * segment and both media elements fail with MEDIA_ERR_DECODE at the discontinuity; only shaka says so.
     * Neither leaves the run in a state `frozen-picture` reads as playing, so that rule does not fire on either.
     */
    checks: (d, _reached, seen) => {
      const states = d.timeline.flatMap((entry) => stated(entry) ?? [])
      const common: ReadonlyArray<readonly [string, boolean]> = [
        ["the fault shaped a video playlist the player requested", d.requests.some((r) => r.faults.some(({ kind }) => kind === "init-mismatch"))],
        [
          `the media element failed with MEDIA_ERR_DECODE (video.error 3) in segment 2's frames, and no frame of segment 3 on was ever counted (${failedAt(seen)})`,
          seen.mediaErrors.some(([, frames, code]) => code === 3 && frames > SEGMENT_2_FRAMES.after && frames <= SEGMENT_2_FRAMES.through) &&
            seen.samples.every(([, frames]) => frames <= SEGMENT_2_FRAMES.through)
        ],
        ["frozen-picture does not fire", !d.findings.some((f) => f.rule === "frozen-picture")]
      ]
      if (who === "shaka") {
        return [
          ...common,
          ["shaka told the application: error 3016 reached the run", d.metrics.errors.some(({ code }) => code === "3016")],
          ["its CMCD state left playing for fatal", states.includes(STATE.fatal)],
          ["the run reads failure playback", d.metrics.failure === "playback"]
        ]
      }
      return [
        ...common,
        ["hls.js kept fetching past the discontinuity", d.requests.some((r) => (r.segment.video ?? 0) >= 3 && r.status === 200)],
        ["the picture stopped: the frame count is flat and nonzero", endedWithFlatFrames(d.timeline, 3)],
        [`hls.js never reported the decode error: no fatal ERROR, only its gap controller's stall recoveries (${seen.errors.join(", ") || "none"})`,
          seen.error === null && seen.errors.every((error) => STALL_RECOVERIES.has(error))],
        ["the only play state is the page's report of the element, never hls.js's own", states.length > 0 && !states.includes(STATE.playing)],
        ["so the run reads no failure", d.metrics.failure === null && d.metrics.errors.length === 0]
      ]
    }
    }
    return who === "hls.js" ? { ...initMismatch, player: "hls.js", observe: true } : initMismatch
  }),
  {
    /**
     * The shape an ad server returns: the tag names a JSON document and the player fetches that, reads the
     * asset out of it, and fetches the asset. One more hop than naming the asset, and each hop is a thing a
     * player can get wrong, so all three are read off the origin's own requests.
     */
    name: "generated live HLS with an interstitial named by an asset list",
    spec: {
      name: "verify interstitial list",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial-list" }]
    },
    format: "hls",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d) => {
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/"))
      const states = d.timeline.filter((entry) => stated(entry) !== null)
      return [
        ["the player fetched the list it was named", asset.some((r) => r.file.endsWith("assets.json") && r.status === 200)],
        ["it then fetched the asset the list names", asset.some((r) => r.file.endsWith("master.m3u8") && r.status === 200)],
        ["and the asset's own media", asset.filter((r) => r.status === 200 && !r.file.endsWith(".m3u8") && !r.file.endsWith(".json")).length >= 1],
        ["the primary stream kept its own segments", !d.requests.some((r) => r.file.includes("~ad/"))],
        ["the ad was played through, which is what its ended state reports", states.some((entry) => stated(entry) === STATE.ended)],
        ["nothing was refused", !d.requests.some((r) => r.status >= 400)]
      ]
    }
  },
  {
    /**
     * An ad server returning nonsense, and one with nothing to fill. Both return 200, so the player is not
     * refused — it is handed a document it cannot use — and in both cases the break simply has no ad. What
     * is measured is that the primary stream plays through it, which is the whole reason to announce a break
     * the player schedules itself rather than splice one.
     */
    name: "generated live HLS whose asset list cannot be used",
    spec: {
      name: "verify interstitial list broken",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial-list" }],
      faults: [{ kind: "interstitial-list-malformed" }]
    },
    format: "hls",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d) => {
      const list = d.requests.filter((r) => r.file.endsWith("assets.json"))
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/") && !r.file.endsWith(".json"))
      const after = d.requests.filter((r) => r.at > (list.at(-1)?.at ?? Infinity) && !r.file.startsWith("~interstitial/") && !r.file.endsWith(".m3u8") && r.status === 200)
      return [
        ["the player fetched the list and got 200", list.length > 0 && list.every((r) => r.status === 200)],
        ["the responses are recorded as the fault, not as a healthy list", list.every((r) => r.faults.some(({ kind }) => kind === "interstitial-list-malformed"))],
        ["it fetched no ad, since the list named none it could read", asset.length === 0],
        ["the primary stream was never refused", !d.requests.some((r) => r.status >= 400)],
        ["the primary kept being served through the break", after.length >= 2],
        ["playback did not stall on it", d.metrics.playingDuration !== null && d.metrics.playingDuration > 10_000]
      ]
    }
  },
  {
    /**
     * The same list, with each DURATION written as a string instead of a number. The two players disagree
     * about which it is — shaka reads a number, hls.js types a string — and neither is wrong by the format,
     * so this is the run that says which one tolerates the other's reading. Checked in both players.
     */
    name: "generated live HLS whose asset list states DURATION as a string",
    spec: {
      name: "verify interstitial list string duration",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial-list", assetList: { duration: "string" } }]
    },
    format: "hls",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d) => {
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/") && !r.file.endsWith(".json"))
      return [
        ["the player fetched the list", d.requests.some((r) => r.file.endsWith("assets.json") && r.status === 200)],
        ["shaka read a string DURATION and fetched the ad anyway", asset.some((r) => r.file.endsWith("master.m3u8") && r.status === 200)],
        ["and the ad's own media", asset.filter((r) => r.status === 200 && !r.file.endsWith(".m3u8")).length >= 1],
        ["nothing was refused", !d.requests.some((r) => r.status >= 400)]
      ]
    }
  },
  {
    name: "generated live HLS whose asset list states DURATION as a string, in hls.js",
    spec: {
      name: "verify interstitial list string duration hls.js",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial-list", assetList: { duration: "string" } }]
    },
    player: "hls.js",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d, reached) => {
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/") && !r.file.endsWith(".json"))
      return [
        ["hls.js played 24 s of the primary stream", reached && !d.requests.some((r) => r.status >= 400)],
        ["hls.js fetched the list", d.requests.some((r) => r.file.endsWith("assets.json") && r.status === 200)],
        ["hls.js read the string DURATION its own types state and fetched the ad", asset.some((r) => r.file.endsWith("master.m3u8") && r.status === 200)],
        ["and the ad's own media", asset.filter((r) => r.status === 200 && !r.file.endsWith(".m3u8")).length >= 1]
      ]
    }
  },
  {
    name: "generated live HLS whose asset list has nothing to fill",
    spec: {
      name: "verify interstitial list empty",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial-list" }],
      faults: [{ kind: "interstitial-list-empty" }]
    },
    format: "hls",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d) => {
      const list = d.requests.filter((r) => r.file.endsWith("assets.json"))
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/") && !r.file.endsWith(".json"))
      return [
        ["the player fetched the list and got an empty one", list.length > 0 && list.every((r) => r.status === 200)],
        ["it fetched no ad, since the list named none", asset.length === 0],
        ["nothing was refused", !d.requests.some((r) => r.status >= 400)],
        ["playback did not stall on a break with no ad", d.metrics.playingDuration !== null && d.metrics.playingDuration > 10_000]
      ]
    }
  },
  {
    name: "generated live HLS with an interstitial asset list in hls.js",
    spec: {
      name: "verify interstitial list hls.js",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial-list" }]
    },
    player: "hls.js",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d, reached) => {
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/"))
      return [
        ["hls.js played 24 s of the primary stream", reached && !d.requests.some((r) => r.status >= 400)],
        ["hls.js fetched the list it was named", asset.some((r) => r.file.endsWith("assets.json") && r.status === 200)],
        ["it then fetched the asset the list names", asset.some((r) => r.file.endsWith("master.m3u8") && r.status === 200)],
        ["and the asset's own media", asset.filter((r) => r.status === 200 && !r.file.endsWith(".m3u8") && !r.file.endsWith(".json")).length >= 1]
      ]
    }
  },
  {
    /**
     * The same interstitial, in the other player. Nothing of the origin changes, so what this compares is
     * the two players' own handling of a break they are told to schedule themselves — and hls.js sends no
     * CMCD, so every check here reads the requests the origin recorded.
     */
    name: "generated live HLS with an interstitial in hls.js",
    spec: {
      name: "verify interstitial hls.js",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial" }]
    },
    player: "hls.js",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d, reached) => {
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/"))
      const primary = d.requests.filter((r) => !r.file.startsWith("~interstitial/") && !r.file.endsWith(".m3u8") && r.status === 200)
      return [
        ["hls.js played 24 s of the primary stream", reached && primary.length >= 5],
        ["nothing was refused", !d.requests.some((r) => r.status >= 400)],
        ["hls.js fetched the interstitial asset it was told to", asset.some((r) => r.file.endsWith("master.m3u8") && r.status === 200)],
        ["it fetched the asset's own media too", asset.filter((r) => r.status === 200 && !r.file.endsWith(".m3u8")).length >= 1]
      ]
    }
  },
  {
    name: "clean",
    spec: { stream: { kind: "generated" }, name: "verify clean" },
    checks: (d) => [
      ["initialStartupTime measured", d.metrics.initialStartupTime !== null],
      ["no failure", d.metrics.failure === null],
      ["requests recorded", d.requests.length > 0]
    ]
  },
  {
    name: "404 at segment 3",
    spec: { stream: { kind: "generated" }, name: "verify 404", faults: [{ kind: "status", status: 404, segment: 3 }] },
    checks: (d) => {
      const faulted = d.requests.filter((r) => r.status === 404 && r.faults.some((f) => f.kind === "status" && f.segment === 3))
      const retried = new Set(faulted.map((r) => r.file)).size < faulted.length
      const errored = d.timeline.some((e) => e.kind === "player" && isError(e.cmcd))
      return [["404 recorded on segment 3", faulted.length > 0], ["retried or player error", retried || errored]]
    }
  },
  {
    name: "8s delay at segment 2",
    spec: { stream: { kind: "generated" }, name: "verify delay", faults: [{ kind: "delay", ms: 8000, segment: 2 }] },
    checks: (d) => {
      const held = d.requests.filter((r) => r.handledMs >= 8000 - TIMER_JITTER_MS)
      return [
        ["a request held >= 8000ms", held.length > 0],
        ["rebuffering overlaps it", held.some((r) => rebufferedDuring(d.timeline, r.at, r.at + r.handledMs))]
      ]
    }
  },
  {
    name: "self-proxied live",
    spec: async () => ({
      name: "verify proxy",
      stream: { kind: "proxy", url: (await createScenario(base, { stream: { kind: "generated", live: {} } })).run.playback.hls }
    }),
    until: PLAYED_LIVE_10S,
    checks: (d) => [
      ["playing reached", d.timeline.some((e) => stated(e) === STATE.playing)],
      ["no failure", d.metrics.failure === null],
      ["media playlists refreshed through the proxy", d.requests.filter((r) => r.file.startsWith("~") && r.file.endsWith(".m3u8")).length > 2],
      ["segments streamed from upstream with upstreamMs", d.requests.some((r) =>
        r.file.startsWith("~") && !r.file.endsWith(".m3u8") && r.upstreamStatus === 200 && r.upstreamMs !== null)]
    ]
  },
  {
    name: "self-proxied live with a stitched ad",
    spec: async () => ({
      name: "verify stitch",
      stream: { kind: "proxy", url: (await createScenario(base, { stream: { kind: "generated", live: {} } })).run.playback.hls },
      stitches: [{ at: 4, duration: 6 }]
    }),
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: stitchChecks
  },
  {
    name: "self-proxied live DASH with a stitched ad",
    spec: async () => ({
      name: "verify stitch dash",
      stream: { kind: "proxy", url: (await createScenario(base, { stream: { kind: "generated", live: {} } })).run.playback.dash },
      stitches: [{ at: 4, duration: 6 }]
    }),
    /** A DASH live currentTime starts near availabilityStartTime's offset, and Chrome's video.played then spans it at once. */
    until: "performance.now() > 40000 && document.querySelector('video')?.readyState >= 3",
    checks: stitchChecks
  },
  /** The upstream's MPD is fetched before the proxy reads it: encoding it encrypted on first use outlasts the proxy's upstream timeout. */
  ((): Case => {
    let upstream = ""
    return {
      name: "self-proxied ClearKey DASH with a stitched ad: a clear ad Period between protected ones",
      spec: async () => {
        const { run } = await createScenario(base, { stream: { kind: "generated", drm: { system: "clearkey" } } })
        upstream = run.playback.play
        await caseFetch(run.playback.dash)
        return { name: "verify stitch dash clearkey", stream: { kind: "proxy", url: run.playback.dash }, stitches: [{ at: 4, duration: 6 }] }
      },
      keysFrom: () => upstream,
      until: "document.querySelector('video')?.currentTime >= 20",
      checks: (d, reached, seen) => [
        ...stitchChecks(d),
        ["played 10 s past the return", reached && seen.error === null],
        ["no media element error", seen.mediaErrors.length === 0]
      ],
      after: async (run) => {
        const periods = [...(await (await caseFetch(run.playback.dash)).text()).matchAll(/<Period\b[^>]*\bid="([^"]+)"[\s\S]*?<\/Period>/g)]
        return [["the ad Period alone is clear", periods.map(([xml, id]) => `${id}:${xml.includes("<ContentProtection")}`).join(" ") === "0:true cb-0.0:false 0-cb-0.0:true"]]
      }
    }
  })(),
  {
    name: "generated live HLS with a stitched ad",
    spec: { name: "verify generated stitch", stream: { kind: "generated", live: {} }, stitches: [{ at: 4, duration: 6 }] },
    format: "hls",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: stitchChecks
  },
  {
    /**
     * A break the player schedules itself: the origin only announces it, so what proves anything is the
     * player's own fetch of the asset. The primary timeline must also stay whole — an interstitial that
     * replaced segments would be a spliced break wearing the wrong tag.
     */
    name: "generated live HLS with an interstitial the player fetches itself",
    spec: {
      name: "verify interstitial",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial" }]
    },
    format: "hls",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d) => {
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/"))
      const states = d.timeline.filter((entry) => stated(entry) !== null)
      /**
       * Measured with a probe, not assumed: through the interstitial the media element stays healthy —
       * `video.error` null, readyState 4, playing — while shaka emits CMCD *error* reports carrying
       * `sta=f` and no error code, and reports `ended` when the ad ends rather than the stream. So the
       * player's own states say failure on a run that plays, and what is checked instead is the origin's
       * side of it: the asset was fetched, and the primary's own segments kept being served afterwards.
       */
      const lastAsset = asset.at(-1)?.at ?? Infinity
      const primaryAfter = d.requests.filter((r) => r.at > lastAsset && !r.file.startsWith("~interstitial/") && !r.file.endsWith(".m3u8") && r.status === 200)
      const ended = states.findLast((entry) => stated(entry) === STATE.ended)?.at
      return [
        ["the interstitial asset was fetched by the player", asset.some((r) => r.file.endsWith("master.m3u8") && r.status === 200)],
        ["its renditions and segments were fetched", asset.filter((r) => r.status === 200 && !r.file.endsWith("master.m3u8")).length >= 2],
        ["the primary stream kept its own segments", !d.requests.some((r) => r.file.includes("~ad/"))],
        ["the ad was played through, which is what its ended state reports", ended !== undefined],
        ["the primary's own segments were served after the ad", primaryAfter.length >= 2],
        ["no segment of either was refused", !d.requests.some((r) => r.status >= 400)]
      ]
    }
  },
  {
    /**
     * The ad server is down. Everything of the break still happens — the tag is served, the player goes for
     * the asset — and every file of it is refused, so what this measures is whether the primary stream keeps
     * playing. A player that stalls on an unavailable ad is the defect this scenario exists to name.
     */
    name: "generated live HLS whose interstitial asset is refused",
    spec: {
      name: "verify interstitial refused",
      stream: { kind: "generated", live: {} },
      stitches: [{ at: 4, duration: 6, delivery: "interstitial" }],
      faults: [{ kind: "interstitial-asset", status: 503 }]
    },
    format: "hls",
    until: PLAYED_LIVE_10S.replace("s >= 10", "s >= 24"),
    checks: (d) => {
      const asset = d.requests.filter((r) => r.file.startsWith("~interstitial/"))
      const refused = asset.filter((r) => r.status === 503 && r.faults.some(({ kind }) => kind === "interstitial-asset"))
      const after = d.requests.filter((r) => r.at > (asset.at(-1)?.at ?? Infinity) && !r.file.startsWith("~interstitial/") && !r.file.endsWith(".m3u8") && r.status === 200)
      return [
        ["the player went for the asset and every file of it was refused", asset.length > 0 && refused.length === asset.length],
        ["the refusals are recorded as the fault, not as an unexplained 503", refused.length > 0],
        ["the primary stream was never refused", !d.requests.some((r) => !r.file.startsWith("~interstitial/") && r.status >= 400)],
        ["the primary kept being served after the ad was refused", after.length >= 2],
        ["playback did not stall on it", d.metrics.playingDuration !== null && d.metrics.playingDuration > 10_000]
      ]
    }
  },
  {
    name: "generated live DASH with a stitched ad",
    spec: { name: "verify generated stitch dash", stream: { kind: "generated", live: {} }, stitches: [{ at: 4, duration: 6 }] },
    format: "dash",
    until: "performance.now() > 40000 && document.querySelector('video')?.readyState >= 3",
    checks: stitchChecks
  },
  {
    name: "generated live DASH with a SCTE-35 signalled ad: shaka surfaces the MPD Event and the emsg",
    spec: { name: "verify scte35 dash", stream: { kind: "generated", live: {} }, stitches: [{ at: 10, duration: 6, signal: "scte35" }] },
    format: "dash",
    until: "performance.now() > 40000 && document.querySelector('video')?.readyState >= 3",
    checks: (d) => {
      const cues = d.timeline.flatMap((e) => (e.kind === "player" && e.cmcd.cen !== undefined ? [e.cmcd] : []))
      return [
        ...stitchChecks(d),
        [
          "timelineregionadded for urn:scte:scte35:2014:xml+bin",
          cues.some((c) => c.cen === "timelineregionadded" && c["com.beeframe-scheme"] === "urn:scte:scte35:2014:xml+bin" && c["com.beeframe-id"] === "0")
        ],
        [
          "emsg for urn:scte:scte35:2013:bin",
          cues.some((c) => c.cen === "emsg" && c["com.beeframe-scheme"] === "urn:scte:scte35:2013:bin" && c["com.beeframe-id"] === "0")
        ]
      ]
    }
  },
  {
    name: "generated 20 s live HLS ends",
    spec: { name: "verify live end", stream: { kind: "generated", live: { duration: 20 } } },
    format: "hls",
    until: "document.querySelector('video')?.ended === true",
    checks: endedChecks
  },
  {
    name: "generated 20 s live DASH ends: shaka stops reloading, and never ends a dynamic MPD",
    spec: { name: "verify live end dash", stream: { kind: "generated", live: { duration: 20 } } },
    format: "dash",
    until: "performance.now() > 40000",
    checks: (d) => {
      const mpds = d.requests.filter((r) => r.file === "master.mpd")
      return [
        ["an ended MPD was served", mpds.some((r) => r.ended)],
        ["the MPD was not reloaded after it ended", mpds.filter((r) => r.ended).length === 1 && !d.findings.some((f) => f.rule === "reload-after-endlist")],
        ["no failure", d.metrics.failure === null && d.metrics.errors.length === 0]
      ]
    }
  },
  {
    name: "self-proxied live DASH",
    spec: async () => ({
      name: "verify proxy dash",
      stream: { kind: "proxy", url: (await createScenario(base, { stream: { kind: "generated", live: {} } })).run.playback.dash }
    }),
    until: "performance.now() > 12000 && document.querySelector('video')?.readyState >= 3",
    checks: (d) => [
      ["playing reached", d.timeline.some((e) => stated(e) === STATE.playing)],
      ["no failure", d.metrics.failure === null],
      ["the MPD refreshed through the proxy", d.requests.filter((r) => r.file === "master.mpd" && r.upstreamStatus === 200).length >= 2],
      ["segments streamed from upstream with upstreamMs", d.requests.some((r) =>
        r.file.startsWith("~") && r.file.endsWith(".m4s") && r.upstreamStatus === 200 && r.upstreamMs !== null)]
    ]
  },
  {
    name: "generated VOD on a studio with an empty ASSETS_DIR and CACHE_DIR, its source generated on first use",
    studio: freshBase,
    spec: { name: "verify empty assets", stream: { kind: "generated", renditions: ["360p"] } },
    checks: (d, reached, seen) => [
      ["played 10 s", reached && seen.error === null && seen.samples.some(([, , time]) => time >= 10)],
      ["nothing was refused", d.requests.length > 0 && d.requests.every((r) => r.status < 400)]
    ],
    after: async () => [
      ["ASSETS_DIR holds the generated long.mp4", existsSync(join(freshDirs.assets, "long.mp4"))],
      ["CACHE_DIR holds the encode made from it", readdirSync(join(freshDirs.cache, "encodes")).some((file) => file.endsWith(".mp4"))]
    ]
  }
]

const print = async (name: string, detail: Detail, checks: ReadonlyArray<readonly [string, boolean]>) => {
  const origin = detail.timeline[0]?.at ?? 0
  const t = (at: number) => `+${((at - origin) / 1000).toFixed(2)}s`.padStart(8)
  console.log(`\n${name}  ${detail.run.id}  startup=${detail.metrics.initialStartupTime ?? "-"}ms rebuffers=${detail.metrics.playbackStallCount ?? "-"} failure=${detail.metrics.failure ?? "none"}`)
  for (const entry of detail.timeline) {
    if (entry.kind === "request") {
      const r = detail.requests[entry.requestIndex]!
      if (r.status < 300 && r.handledMs < 1000 && r.faults.length === 0) continue
      console.log(`  ${t(entry.at)}  ${r.method} ${r.file.padEnd(22)} ${r.status} ${Math.round(r.handledMs)}ms${r.faults.length > 0 ? ` faults=${r.faults.map((f) => f.kind).join(",")}` : ""}`)
    } else {
      const state = stateOf(entry.cmcd)
      /** An error report carries a state too, so the state is printed beside it rather than instead of it. */
      if (isError(entry.cmcd)) console.log(`  ${t(entry.at)}  error ${errorCodeOf(entry.cmcd) ?? "unspecified"}${state === null ? "" : ` sta=${state}`}`)
      else if (state !== null) console.log(`  ${t(entry.at)}  sta=${state}`)
      else if (entry.cmcd.cen !== undefined) console.log(`  ${t(entry.at)}  cue ${JSON.stringify(entry.cmcd.cen)}`)
    }
  }
  console.log(`  ${detail.requests.length} requests, ${detail.reports.length} reports`)
  for (const [what, ok] of checks) await check(what, async () => [ok, ""])
}

process.env.PROXY_ALLOW_HOSTS = "127.0.0.1"
process.env.DATA_DIR = tempDir("app-verify-")
const { stop: stopApp, base: listening } = launchedStudio(STUDIO_DEFAULTS)
const base = await listening

const CASE_DEADLINE_MS = 240_000

/** Cases running at once, each its own run and browser context. */
const CONCURRENCY = 4

/** Every report the page sent has been answered, so the run holds it, and the sampler has sampled past the goal. */
const settled = async (page: Page, inFlight: () => number) => {
  const sampled = await page.evaluate<number>("(window.__samples ?? []).length")
  return until(async () => inFlight() === 0 && (await page.evaluate<number>("(window.__samples ?? []).length")) > sampled, {
    timeoutMs: 5_000,
    everyMs: 100,
    signal: deadlines.getStore()
  })
}

const pageOf = (at: string, run: Detail["run"], { format, keysFrom, player }: Case) => {
  if (player === "hls.js") return `${at}/__hlsjs/page`
  if (keysFrom !== undefined) return `${at}/__keyed/page`
  return format === undefined ? run.playback.play : `${run.playback.play}?format=${format}`
}

const played = async (context: BrowserContext, each: Case) => {
  const { after, checks, keysFrom, name, observe, player, spec, studio, until: goal = PLAYED_10S } = each
  const at = studio ?? base
  const scenario = spec instanceof Function ? await spec() : spec
  if (scenario.stream.kind === "generated") await (await caseFetch((await createScenario(at, { stream: scenario.stream })).run.playback.hls)).text()
  const { run } = await createScenario(at, scenario)
  const observed = observe === undefined ? null : { runId: run.id }
  let reports = 0
  const isReport = (request: Requested) => request.method() === "POST" && request.url().includes(eventsPathOf(run.id))
  const opened = async (page: Page) => {
    await page.addInitScript(SAMPLER)
    page.on("request", (request) => {
      if (isReport(request)) reports++
    })
    page.on("requestfinished", (request) => {
      if (isReport(request)) reports--
    })
    page.on("requestfailed", (request) => {
      if (isReport(request)) reports--
    })
    if (player === "hls.js") {
      await page.route(`${at}/__hlsjs/*`, (route) =>
        route.fulfill(
          route.request().url().endsWith("/page")
            ? { contentType: "text/html; charset=utf-8", body: hlsPage(run.playback.hls, observed) }
            : { contentType: "text/javascript; charset=utf-8", body: readFileSync(HLS_BUNDLE, "utf8") }
        ))
    } else if (keysFrom !== undefined) {
      const keys = /"clearKeys":(\{[^}]*\})/.exec(await (await caseFetch(keysFrom())).text())![1]!
      const body = (await (await caseFetch(run.playback.play)).text()).replace(`"clearKeys":{}`, `"clearKeys":${keys}`)
      await page.route(`${at}/__keyed/page`, (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body }))
    }
  }
  const [reached, seen] = await watched(context, pageOf(at, run, each), async (page, reached) => {
    if (!reached && deadlines.getStore()?.aborted !== true) console.log(`  (${name}: playback did not reach its goal or fail within 90s)`)
    await settled(page, () => reports)
    const seen: Seen = await page.evaluate(
      "({ samples: window.__samples ?? [], mediaErrors: window.__mediaErrors ?? [], errors: window.playback?.errors ?? [], error: window.playback?.error ?? null })"
    )
    return [reached, seen] as const
  }, { until: goal, ms: 90_000, opened })
  const detail = await answered(RunDetail, await caseFetch(`${at}/v1/runs/${run.id}`))
  await print(name, detail, [...checks(detail, reached, seen), ...(after === undefined ? [] : await after(run, detail))])
}

/** A case whose server, page or hook never responds is stopped at its deadline: its page closed, its requests aborted. */
const deadlined = (each: Case) => async () => {
  const stop = new AbortController()
  const context = await browser.newContext()
  const deadline = setTimeout(() => {
    stop.abort()
    void context.close()
  }, CASE_DEADLINE_MS)
  try {
    return await deadlines.run(stop.signal, () => played(context, each))
  } catch (error) {
    if (!stop.signal.aborted) throw error
    return check(each.name, async () => [false, `did not finish within ${CASE_DEADLINE_MS / 1000}s`])
  } finally {
    clearTimeout(deadline)
    await context.close()
  }
}

const stalled = awake()

const browser = await playerBrowser()
try {
  const cases = CASES.filter(({ name }) => name.includes(process.env.VERIFY_ONLY ?? "")).map((each) => ({ ...each, run: deadlined(each) }))
  await pooled(cases.filter((each) => each.serial !== true), CONCURRENCY)
  await pooled(cases.filter((each) => each.serial === true), 1)
} finally {
  await browser.close()
  await stopApp()
  await stopFresh()
}
if (stalled() > 0) await check("the run was never held", async () => [false, stalledLine(stalled())])
await exit(summary("verify") ? 0 : 1)
