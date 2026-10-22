import { eventsPathOf, MASTERS, playPathOf, watchPathOf } from "beeframe/spec/scenarios/Domain"
import { DROPPED_KEY, FRAMES_KEY } from "beeframe/studio/findings/Timeline"
import { document, text } from "../platform/Html.ts"

export interface Play {
  readonly runId: string
  readonly format: "dash" | "hls"
  readonly clearKeys: Readonly<Record<string, string>>
  readonly lowLatency: boolean
}

/** A page script's one Event Mode post: `report(eventsPath, body)`, a failure dropped as CMCD's own reports are. */
export const REPORT_SCRIPT =
  `const report = (events, body) => fetch(new URL(events, location.href), { method: "POST", headers: { "content-type": "application/cmcd" }, body }).catch(() => undefined)`

/**
 * shaka's own CMCD reports an error with no code, so the page posts the code itself. shaka serves `drm.clearKeys` as a
 * `data:` licence URI and appends query CMCD to it like any request, which no longer decodes (6007), so a request
 * filter, which runs after CMCD is applied, takes the query off a `data:` URI.
 */
const script = (play: Play) => {
  const config = JSON.stringify({
    manifest: playPathOf(encodeURIComponent(play.runId), MASTERS[play.format]),
    events: eventsPathOf(encodeURIComponent(play.runId)),
    runId: play.runId,
    clearKeys: play.clearKeys,
    lowLatency: play.lowLatency,
    eventNames: ["ps", "e", "bc", "t"],
    reportSeconds: 5,
    framesKey: FRAMES_KEY,
    droppedKey: DROPPED_KEY
  }).replace(/</g, "\\u003c")
  return `<script>
(async () => {
  const config = ${config}
  ${REPORT_SCRIPT}
  const status = document.getElementById("status")
  const video = document.querySelector("video")
  const show = (message) => { status.textContent = message }
  window.playback = { error: null }
  try {
    shaka.polyfill.installAll()
    const player = new shaka.Player()
    await player.attach(video)
    player.configure({
      drm: { clearKeys: config.clearKeys },
      streaming: { lowLatencyMode: config.lowLatency },
      cmcd: {
        enabled: true,
        version: 2,
        sessionId: config.runId,
        useHeaders: false,
        eventTargets: [{
          mode: "event",
          enabled: true,
          url: new URL(config.events, location.href).href,
          events: config.eventNames,
          interval: config.reportSeconds,
          batchSize: 1
        }]
      }
    })
    player.addEventListener("error", (event) => {
      window.playback.error = String(event.detail.code)
      show("player error " + event.detail.code)
      const body = "e=e,ec=" + JSON.stringify(String(event.detail.code)) + ",ts=" + Date.now()
        + ",com.beeframe-severity=" + JSON.stringify(String(event.detail.severity))
        + ",com.beeframe-category=" + JSON.stringify(String(event.detail.category))
      report(config.events, body)
    })
    window.player = player
    player.getNetworkingEngine().registerRequestFilter((type, request) => {
      request.uris = request.uris.map((uri) => (uri.startsWith("data:") ? uri.split("?")[0] : uri))
    })
    const cue = (name) => (event) => {
      const { id, schemeIdUri } = event.detail
      if (!/^urn:scte:scte35:/.test(schemeIdUri ?? "")) return
      const body = "e=ce,cen=" + JSON.stringify(name) + ",ts=" + Date.now() + ",com.beeframe-scheme=" + JSON.stringify(schemeIdUri) + ",com.beeframe-id=" + JSON.stringify(String(id ?? ""))
      report(config.events, body)
    }
    player.addEventListener("timelineregionadded", cue("timelineregionadded"))
    player.addEventListener("emsg", cue("emsg"))
    video.addEventListener("timeupdate", () => show("playing " + video.currentTime.toFixed(1) + "s"))
    setInterval(() => {
      const quality = video.getVideoPlaybackQuality()
      const body = "e=t," + config.framesKey + "=" + quality.totalVideoFrames + "," + config.droppedKey + "=" + quality.droppedVideoFrames + ",ts=" + Date.now()
      report(config.events, body)
    }, config.reportSeconds * 1000)
    await player.load(new URL(config.manifest, location.href).href)
    await video.play().catch((error) => {
      if (error.name !== "NotAllowedError") throw error
      show("autoplay blocked: press play")
    })
  } catch (error) {
    window.playback.error = String(error && error.code ? error.code : error)
    show("failed: " + window.playback.error)
  }
})()
</script>`
}

export const renderPlay = (play: Play): string =>
  document(
    `play ${play.runId}`,
    `<h1>play run ${text(play.runId)}</h1>` +
      `<p><a href="${text(watchPathOf(encodeURIComponent(play.runId)))}">watch this run</a> · ${text(play.format)} · ` +
      `<a href="?format=${play.format === "hls" ? "dash" : "hls"}">play ${play.format === "hls" ? "dash" : "hls"} instead</a></p>` +
      `<video controls muted autoplay playsinline style="width:100%;max-width:960px;background:#000"></video>` +
      `<p id="status">loading</p>` +
      `<script src="/harness/shaka.js"></script>` +
      script(play)
  )
