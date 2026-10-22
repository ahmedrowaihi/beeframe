import { bytesOfHex } from "beeframe/base/Bytes"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { memoryStore } from "beeframe/store/Store"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { staticKeys } from "beeframe/packager/drm/Keys"
import { INGEST_DEFAULTS, ownChannel, type PublisherRule } from "beeframe/ingest/Ingest"
import { receiverOf } from "beeframe/ingest/Receiver"
import { FAILOVER_SEGMENTS } from "beeframe/ingest/Window"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { shakaJs } from "./harness.ts"
import { launched } from "./launched.ts"
import { originAt, receiverAt, routed } from "./mounted.ts"
import { exit, playerBrowser, watchdog } from "./teardown.ts"

/** Every ingest fixture here is two seconds, so a window of N segments is 2N seconds. */
const SEGMENT_SECONDS = 2

/**
 * Replays a recorded encoder session into this origin, so what a real publisher pushed is what the
 * origin is tested against. Reads a capture directory written by `capture-ingest`: the parsed log
 * names each push in order, and the bodies beside it are the bytes that were sent.
 *
 *   pnpm replay-ingest capture/runs/2026-09-21-medialive-cmaf-ingest
 *
 * Passing means the pushes were accepted, the tracks the encoder named are offered, and a segment
 * comes back out byte for byte. It does not prove playback; `verify-origin` drives real players.
 */

const RUN = process.argv[2] ?? "capture/runs/2026-09-21-medialive-cmaf-ingest"
/** `PROTECT=1` encrypts the channel on the way out, to replay a real session through the DRM path. */
const PROTECT = process.env.PROTECT === "1"
const KID = "101112131415161718191a1b1c1d1e1f"
const KEY = "202122232425262728292a2b2c2d2e2f"
/** What a player needs to open the channel this replay encrypts, in shaka's own clear-key shape. */
const CLEAR_KEYS = { [KID]: KEY }

interface Recorded {
  readonly method: string
  readonly path: string
  readonly bytes: number
  readonly file: string | null
}


/** The same page `verify-origin` plays with: a bare shaka attached to a video element, and what it reports. */
const PLAY_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>replayed encoder session</title>
<video controls muted autoplay playsinline style="width:640px;background:#000"></video>
<script src="/shaka.js"></script>
<script>
(async () => {
  const params = new URLSearchParams(location.search)
  const manifest = params.get("manifest")
  const keys = params.get("keys")
  window.playback = { error: null, ready: false }
  const video = document.querySelector("video")
  try {
    shaka.polyfill.installAll()
    const player = new shaka.Player()
    await player.attach(video)
    if (keys) player.configure({ drm: { clearKeys: JSON.parse(keys) } })
    player.addEventListener("error", (event) => { window.playback.error = String(event.detail.code) })
    await player.load(manifest)
    window.playback.ready = true
    await video.play().catch(() => undefined)
  } catch (error) {
    window.playback.error = String(error && error.code ? error.code : error)
  }
})()
</script>`

const PLAYED =
  "(() => { const v = document.querySelector('video'); return v && v.currentTime > 0.5 && v.getVideoPlaybackQuality().totalVideoFrames > 0 })()"

/** `redundant~<n>` is pipeline `n` of the channel `redundant`; any other name is a channel of its own. */
const REDUNDANT = "redundant"
const publisherOf: PublisherRule = (pushed) => {
  const pipeline = new RegExp(`^${REDUNDANT}~(\\d)$`).exec(pushed)?.[1]
  return pipeline === undefined ? ownChannel(pushed) : { channel: REDUNDANT, pipeline, servesPlaylists: false }
}

/** Every channel the encoder pushes is served as a live stream under this prefix, which the router strips before the origin. */
const MOUNT = "/live/"

const keys = staticKeys(staticProtection({ scheme: "cbcs", kid: bytesOfHex(KID)!, key: bytesOfHex(KEY)!, systems: ["clearkey", "widevine"] }))

const ingest = receiverOf({ ...INGEST_DEFAULTS, windowSeconds: 20 * SEGMENT_SECONDS, publisherOf, store: memoryStore() })

const live = serve({ ...SERVE_DEFAULTS, fetch, streamOf: ({ name }) => {
  const stream: Stream = { source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } } }
  return PROTECT ? { ...stream, protection: (tracks, period) => keys(name, tracks, period) } : stream
} })

const { base: listening, stop } = launched(routed([
  receiverAt("/ingest/", ingest),
  originAt(MOUNT, live),
  { path: "/shaka.js", methods: ["GET"], fetch: shakaJs },
  { path: "/play", methods: ["GET"], fetch: async () => new Response(PLAY_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }) }
]))

watchdog("replay-ingest", 30, () => "")
const browser = await playerBrowser()

const reasons: Array<string> = []
const note = (ok: boolean, said: string) => {
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${said}\n`)
  if (!ok) reasons.push(said)
}

/** Segments of pipeline 1 served after pipeline 0 dies: few enough that the window still lists pipeline 0's last ones. */
const SERVED_AFTER = 15
/** The capture's `SegmentLength`. */
const CAPTURED_SECONDS = 1

const segmentIn = (path: string) => Number(/\/Segment\((\d+)\)$/.exec(path)?.[1])

/**
 * The session pushed again as one channel, both pipelines to `redundant` as a `STANDARD` channel's two destinations
 * would, with pipeline 0 dying `SERVED_AFTER` segments before pipeline 1's last. The replay is faster than the wall
 * clock, so it waits out the failover bound where pipeline 0 dies: the time pipeline 1, 17 s behind, takes to catch up.
 * The channel must then serve pipeline 1 from the segment after pipeline 0's last, with numbers that run on, no
 * discontinuity and one Period, and still play.
 */
const failedOver = async (base: string, pushes: ReadonlyArray<Recorded & { readonly file: string }>) => {
  const fromPipeline = (n: number) => pushes.filter((each) => each.path.startsWith(`/cmaf/pipeline${n}/`))
  const diesAfter = Math.max(...fromPipeline(1).map((each) => segmentIn(each.path)).filter(Number.isFinite)) - SERVED_AFTER
  let died = false
  let refused = 0
  for (const push of pushes) {
    if (push.path.startsWith("/cmaf/pipeline0/") && segmentIn(push.path) > diesAfter) {
      if (!died) await sleep((FAILOVER_SEGMENTS + 1) * CAPTURED_SECONDS * 1000)
      died = true
      continue
    }
    const response = await fetch(`${base}/ingest${push.path.replace(/^\/cmaf\/pipeline(\d)\//, `/cmaf/${REDUNDANT}~$1/`)}`, { method: push.method, body: readFileSync(join(RUN, push.file)) })
    if (response.status !== 204) refused += 1
  }
  note(refused === 0, `${REDUNDANT}: both pipelines' pushes accepted into one channel, pipeline 0 dead after Segment(${diesAfter})${refused === 0 ? "" : `, ${refused} refused`}`)

  const master = await fetch(`${base}${MOUNT}${REDUNDANT}/master.m3u8`).then((response) => response.text())
  const renditions = [...[...master.matchAll(/^(?!#)(\S+)$/gm)].map(([, uri]) => uri!), ...[...master.matchAll(/#EXT-X-MEDIA:[^\n]*URI="([^"]+)"/g)].map(([, uri]) => uri!)]
  note(renditions.length === 2, `${REDUNDANT}: offers ${renditions.join(" ")}`)
  for (const rendition of renditions) {
    const track = rendition.slice(0, rendition.indexOf("/"))
    const playlist = await fetch(`${base}${MOUNT}${REDUNDANT}/${rendition}`).then((response) => response.text())
    const sequence = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)?.[1] ?? 0)
    const listed = [...playlist.matchAll(/^(\d+)\.m4s$/gm)].map((match) => Number(match[1]))
    note(!playlist.includes("#EXT-X-DISCONTINUITY\n"), `${REDUNDANT}/${rendition}: no EXT-X-DISCONTINUITY across the switch`)
    note(listed.every((n, at) => n === sequence + at), `${REDUNDANT}/${rendition}: ${listed.length} segments numbered ${sequence} to ${listed.at(-1)} without a skip`)

    const pushedAs = new Map<string, string>()
    for (const pipeline of [0, 1]) {
      for (const each of fromPipeline(pipeline).filter((push) => push.path.includes(`/Streams(${track}.`) && segmentIn(push.path) > diesAfter - 2 * SERVED_AFTER)) {
        pushedAs.set(createHash("sha1").update(readFileSync(join(RUN, each.file))).digest("hex"), `${pipeline}:${segmentIn(each.path)}`)
      }
    }
    const origins: Array<string> = []
    for (const n of listed) {
      const body = new Uint8Array(await (await fetch(`${base}${MOUNT}${REDUNDANT}/${track}/${n}.m4s`)).arrayBuffer())
      origins.push(pushedAs.get(createHash("sha1").update(body).digest("hex")) ?? "?")
    }
    const epochs = origins.map((each) => Number(each.slice(2)))
    const switched = origins.findIndex((each) => each.startsWith("1:"))
    note(
      switched > 0 && origins.slice(0, switched).every((each) => each.startsWith("0:")) && origins.slice(switched).every((each) => each.startsWith("1:")) &&
        epochs[switched] === diesAfter + 1 && epochs.every((each, at) => at === 0 || each === epochs[at - 1]! + 1),
      `${REDUNDANT}/${rendition}: serves pipeline 0 to Segment(${epochs[switched - 1]}) and pipeline 1 from Segment(${epochs[switched]}), each segment the next: ${origins[0]} … ${origins.at(-1)}`
    )
  }
  const mpd = await fetch(`${base}${MOUNT}${REDUNDANT}/manifest.mpd`).then((response) => response.text())
  note((mpd.match(/<Period\b/g) ?? []).length === 1, `${REDUNDANT}: the MPD states one Period across the switch`)
  await playedOver(base, REDUNDANT)
}

/** Serving the right bytes is not playing them: a real decoder is the only thing that settles that. */
const playedOver = async (base: string, channel: string) => {
  for (const [format, manifest] of [["HLS", "master.m3u8"], ["DASH", "manifest.mpd"]] as const) {
    const tab = await browser.newPage()
    const state = await (async () => {
      try {
        const keys = PROTECT ? `&keys=${encodeURIComponent(JSON.stringify(CLEAR_KEYS))}` : ""
        await tab.goto(`${base}/play?manifest=${encodeURIComponent(`${base}${MOUNT}${channel}/${manifest}`)}${keys}`)
        await tab.waitForFunction(`window.playback?.error || ${PLAYED}`, undefined, { timeout: 30_000, polling: 200 }).catch(() => undefined)
        await new Promise((resolve) => setTimeout(resolve, 3_000))
        // SAFETY: the expression below is this file's own, and returns exactly these four fields off the
        // video element; anything else would be a page we did not serve.
        return await tab.evaluate(`(() => {
          const v = document.querySelector('video')
          const q = v.getVideoPlaybackQuality()
          return { error: window.playback?.error ?? null, time: v.currentTime, frames: q.totalVideoFrames, dropped: q.droppedVideoFrames }
        })()`) as { error: string | null; time: number; frames: number; dropped: number }
      } finally {
        await tab.close()
      }
    })()
    const decoded = state.frames - state.dropped
    note(
      state.error === null && decoded > 0 && state.time > 0.5,
      `${channel}: shaka plays the replayed encoder session over ${format} — ${decoded} frames decoded, currentTime ${state.time.toFixed(2)}s${
        state.error === null ? "" : `, error ${state.error}`
      }`
    )
  }
}

const replay = async () => {
  const base = await listening
  const at = join(RUN, "requests.jsonl")
  /** A capture as recorded, or the distilled one kept in the repository, which is the same log compressed. */
  const log = existsSync(at) ? readFileSync(at, "utf8") : gunzipSync(readFileSync(`${at}.gz`)).toString("utf8")
  // SAFETY: every line was written by `capture-ingest` in this shape; a directory it did not write shows
  // up below as pushes that name no body, which the run reports rather than trusting.
  const pushes = log
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Recorded)
    .filter((each): each is Recorded & { readonly file: string } => each.file !== null && each.path.includes("Streams("))

  process.stdout.write(`replaying ${pushes.length} pushes from ${RUN}${PROTECT ? ", encrypted on the way out" : ""}\n\n`)

  let accepted = 0
  const refused = new Map<number, number>()
  for (const push of pushes) {
    const bytes = readFileSync(join(RUN, push.file))
    const response = await fetch(`${base}/ingest${push.path}`, { method: push.method, body: bytes })
    if (response.status === 204) accepted += 1
    else refused.set(response.status, (refused.get(response.status) ?? 0) + 1)
  }
  note(refused.size === 0, `every push accepted: ${accepted} of ${pushes.length}${refused.size === 0 ? "" : `, refused ${JSON.stringify([...refused])}`}`)

  const channels = [...new Set(pushes.map((each) => each.path.split("/").filter((part) => part !== "")[1]!))]
  for (const channel of channels) {
    const master = await fetch(`${base}${MOUNT}${channel}/master.m3u8`)
    const text = await master.text()
    note(master.status === 200, `${channel}: a master playlist is served`)

    const variants = [...text.matchAll(/^(?!#)(\S+)$/gm)].map(([, uri]) => uri!)
    const media = [...text.matchAll(/#EXT-X-MEDIA:[^\n]*URI="([^"]+)"/g)].map(([, uri]) => uri!)
    note(variants.length > 0, `${channel}: offers ${variants.length} variant(s): ${variants.join(" ")}`)

    /** Every track the encoder pushed as media must be reachable; one silently dropped is the failure worth catching. */
    const pushedTracks = new Set(
      pushes
        .filter((each) => each.path.startsWith(`/cmaf/${channel}/`))
        .map((each) => /Streams\(([^)]+)\)/.exec(each.path)![1]!)
    )
    const playable = [...pushedTracks].filter((name) => name.endsWith(".cmfv") || name.endsWith(".cmfa"))
    const offered = [...variants, ...media].join(" ")
    for (const track of playable) {
      const named = track.slice(0, track.lastIndexOf("."))
      note(offered.includes(named), `${channel}: the pushed track ${track} is offered (${named})`)
    }
    note(!offered.includes("id3") && !offered.includes("scte"), `${channel}: the timed-metadata tracks are held and never offered`)

    for (const rendition of [...variants, ...media]) {
      const response = await fetch(`${base}${MOUNT}${channel}/${rendition}`)
      const playlist = await response.text()
      const segments = [...playlist.matchAll(/^(?!#)(\S+\.m4s)$/gm)].map(([, uri]) => uri!)
      note(segments.length > 0, `${channel}/${rendition}: lists ${segments.length} segments`)

      const under = rendition.replace(/[^/]+$/, "")
      const first = segments[0]
      if (first !== undefined) {
        const served = await fetch(`${base}${MOUNT}${channel}/${under}${first}`)
        const body = new Uint8Array(await served.arrayBuffer())
        /** The channel is clear, so what is served must be the bytes the encoder pushed, not merely a body. */
        const pushedFor = pushes.filter((each) =>
          each.path.startsWith(`/cmaf/${channel}/`) &&
          each.path.includes(`Streams(${under.replace(/\/$/, "")}.`) &&
          each.path.includes("/Segment(")
        )
        /**
         * A media sequence number counts the segments a channel has taken, so `408.m4s` must be the
         * 409th object pushed for that track and no other. Matching any pushed object would pass on
         * a window that served the wrong one.
         */
        const nth = Number(first.replace(".m4s", ""))
        const expected = pushedFor[nth]
        const sent = expected === undefined ? undefined : new Uint8Array(readFileSync(join(RUN, expected.file)))
        note(served.status === 200, `${channel}/${rendition}: ${first} is served, ${body.length} bytes`)
        const identical = sent !== undefined && sent.length === body.length && Buffer.compare(sent, body) === 0
        note(
          PROTECT ? !identical : identical,
          PROTECT
            ? `${channel}/${rendition}: ${first} is not the bytes pushed, so the channel was encrypted on the way out`
            : `${channel}/${rendition}: ${first} is byte for byte push #${nth}, ${expected?.path.slice(expected.path.indexOf("/Segment(")) ?? "(none)"}`
        )
      }
    }

    const mpd = await fetch(`${base}${MOUNT}${channel}/manifest.mpd`)
    const xml = await mpd.text()
    note(mpd.status === 200 && xml.includes("<Representation"), `${channel}: a dynamic MPD is served`)

    await playedOver(base, channel)
  }

  await failedOver(base, pushes)
}

await replay()
await stop()
await live.close()

process.stdout.write(reasons.length === 0 ? "\nreplay-ingest passed\n" : `\nreplay-ingest failed:\n  ${reasons.join("\n  ")}\n`)
await exit(reasons.length === 0 ? 0 : 1)
