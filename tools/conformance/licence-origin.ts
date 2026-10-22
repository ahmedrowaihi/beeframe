import { bytesOfHex, hexOf } from "beeframe/base/Bytes"
import { join } from "node:path"
import { type System, uuidOf } from "beeframe/packager/drm/Domain"
import { licenceKeys, type LicenceOptions } from "beeframe/packager/drm/Keys"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { streamsOf } from "beeframe/packager/Stream"
import { fileFetch, fileUrl } from "./files.ts"
import { shakaJs } from "./harness.ts"
import { launched } from "./launched.ts"
import { type Fetch, originAt, routed } from "./mounted.ts"

/** Every stream is served under this one prefix. */
const MOUNT = "/v/"

/**
 * Serves one stream from a real licence server's own key and prints the URLs to open in a browser
 * that has a CDM. Run directly it is an operator's page; `verify-drm.ts` drives the same origin.
 *
 * DRM_KID, DRM_KEY (hex), DRM_LICENCE_URL, optionally DRM_LICENCE_HEADER ("Name: value"),
 * DRM_SYSTEMS (default "widevine,playready"), DRM_SCHEME (default cenc), and ORIGIN_VIDEO/ORIGIN_AUDIO
 * to serve your own fragmented CMAF instead of the test fixtures.
 */

const fixture = (name: string) => join(import.meta.dirname, "../../src/stream/packager/fixtures", name)

const renditions = [fileUrl(process.env.ORIGIN_VIDEO ?? fixture("cmaf-video-sidx.mp4")), fileUrl(process.env.ORIGIN_AUDIO ?? fixture("cmaf-audio-sidx.mp4"))]

export const SERVER_OF = {
  widevine: "com.widevine.alpha",
  playready: "com.microsoft.playready",
  fairplay: "com.apple.fps",
  clearkey: "org.w3.clearkey"
} satisfies Record<Exclude<System, "irdeto">, string>

export const serversOf = (licence: LicenceOptions): Record<string, string> =>
  Object.fromEntries(licence.systems.flatMap((system) => (system === "irdeto" ? [] : [[SERVER_OF[system], licence.licence.url]])))

/**
 * The page reports what it sees twice: as text for an operator, and on `window.drm` for a driver —
 * the key system access that was granted, every key status a session reached, the `initDataType` of
 * the `encrypted` event, and the frames and time the element decoded.
 */
export const page = (servers: Record<string, string>, headers: Record<string, string>): string => `<!doctype html>
<meta charset="utf-8">
<title>licence origin</title>
<video controls muted autoplay playsinline style="width:80vw;background:#000"></video>
<pre id="state">loading…</pre>
<script>
window.drm = { access: null, statuses: [], initDataTypes: [], keySystem: null, frames: 0, dropped: 0, time: 0, error: null }
window.drmConfigs = [{
  initDataTypes: ["cenc"],
  videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }],
  audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }]
}]
// shaka takes its CDM from mediaCapabilities.decodingInfo(), not requestMediaKeySystemAccess, so the hook goes on the prototype every path reaches.
const open = MediaKeys.prototype.createSession
MediaKeys.prototype.createSession = function(...args) {
  const session = open.apply(this, args)
  session.addEventListener("keystatuseschange", () => session.keyStatuses.forEach((status) => window.drm.statuses.push(status)))
  return session
}
</script>
<script src="/shaka.js"></script>
<script>
(async () => {
  const manifest = new URLSearchParams(location.search).get("manifest")
  const out = document.querySelector("#state")
  const video = document.querySelector("video")
  const say = (text) => { out.textContent = text }
  const fail = (text) => { window.drm.error = text; say("error " + text) }
  video.addEventListener("encrypted", (event) => window.drm.initDataTypes.push(event.initDataType))
  const system = Object.keys(${JSON.stringify(servers)})[0]
  window.drm.access = await navigator.requestMediaKeySystemAccess(system, window.drmConfigs).then((access) => access.keySystem, () => null)
  try {
    shaka.polyfill.installAll()
    const player = new shaka.Player()
    await player.attach(video)
    player.configure({ drm: { servers: ${JSON.stringify(servers)} } })
    player.getNetworkingEngine().registerRequestFilter((type, request) => {
      if (type === shaka.net.NetworkingEngine.RequestType.LICENSE) Object.assign(request.headers, ${JSON.stringify(headers)})
    })
    player.addEventListener("error", (event) => fail(event.detail.code + ": " + event.detail.message))
    setInterval(() => {
      const quality = video.getVideoPlaybackQuality()
      window.drm.frames = quality.totalVideoFrames
      window.drm.dropped = quality.droppedVideoFrames
      window.drm.time = video.currentTime
      window.drm.keySystem = player.keySystem() || null
      if (window.drm.error === null) {
        say("playing " + window.drm.time.toFixed(2) + "s, decoded " + (window.drm.frames - window.drm.dropped) + " frames, key system " + (window.drm.keySystem || "none"))
      }
    }, 250)
    await player.load(manifest)
    await video.play().catch(() => undefined)
  } catch (error) {
    fail(error && error.code ? error.code + ": " + error.message : String(error))
  }
})()
</script>`

/** The licence-keyed origin serving one protected stream, plus shaka and the pages given. */
export const served = (
  licence: LicenceOptions,
  pages: ReadonlyArray<readonly [`/${string}`, string]>
): Fetch => {
  const keys = licenceKeys(licence)
  const streams = streamsOf({ stream: { source: { files: renditions }, protection: (tracks, period) => keys("stream", tracks, period) } })
  return routed([
    originAt(MOUNT, serve({ ...SERVE_DEFAULTS, fetch: fileFetch, streamOf: streams })),
    { path: "/shaka.js", methods: ["GET"], fetch: shakaJs },
    ...pages.map(([path, html]) => ({
      path,
      methods: ["GET"],
      fetch: async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
    }))
  ])
}

const announced = (licence: LicenceOptions, base: string) => {
  const dash = `${base}/play?manifest=${encodeURIComponent(`${base}${MOUNT}stream/manifest.mpd`)}`
  const hls = `${base}/play?manifest=${encodeURIComponent(`${base}${MOUNT}stream/master.m3u8`)}`
  console.log(`scheme ${licence.scheme}, systems ${licence.systems.join(", ")}, kid ${uuidOf(licence.kid)}`)
  console.log(`licence server ${licence.licence.url}${licence.licence.headers === undefined ? "" : ` with ${Object.keys(licence.licence.headers).join(", ")}`}`)
  console.log(`key ${hexOf(licence.key).slice(0, 4)}… (${licence.key.length} bytes, not printed)`)
  console.log(`\nDASH   ${dash}\n         Chrome for Widevine, Windows Edge for PlayReady`)
  console.log(`HLS    ${hls}\n         Safari for FairPlay, if your licence server issues a CKC`)
  console.log(`\nThe page prints the key system it negotiated and the frames it decoded. Ctrl-C to stop.`)
}

const SYSTEMS: ReadonlyArray<System> = ["clearkey", "widevine", "playready", "fairplay"]
const namesOf = (text: string) => text.split(",").map((name) => name.trim()).filter((name) => name !== "")

/** `name` from the environment, `fallback` when unset. */
const textOf = (name: string, fallback: string | undefined) => {
  const text = process.env[name] ?? fallback
  if (text === undefined) throw new Error(`${name} is not set`)
  return text
}

const envOf = <T extends string>(name: string, fallback: T | undefined, valid: (text: string) => text is T): T => {
  const text = textOf(name, fallback)
  if (!valid(text)) throw new Error(`${name} is not valid: ${text}`)
  return text
}

const isHex16 = (text: string): text is string => /^[0-9a-f]{32}$/i.test(text)
const isNamed = (text: string): text is string => namesOf(text).every((name) => SYSTEMS.some((system) => system === name))
const isScheme = (text: string): text is LicenceOptions["scheme"] => text === "cenc" || text === "cbcs"

const licenceOf = (): LicenceOptions => {
  const url = textOf("DRM_LICENCE_URL", undefined)
  const header = textOf("DRM_LICENCE_HEADER", "")
  const at = header.indexOf(":")
  const named = namesOf(envOf("DRM_SYSTEMS", "widevine,playready", isNamed))
  return {
    scheme: envOf("DRM_SCHEME", "cenc", isScheme),
    kid: bytesOfHex(envOf("DRM_KID", undefined, isHex16))!,
    key: bytesOfHex(envOf("DRM_KEY", undefined, isHex16))!,
    systems: SYSTEMS.filter((system) => named.includes(system)),
    licence: at === -1 ? { url } : { url, headers: { [header.slice(0, at).trim()]: header.slice(at + 1).trim() } }
  }
}

if (import.meta.main) {
  const licence = licenceOf()
  const pages = [["/play", page(serversOf(licence), licence.licence.headers ?? {})]] as const
  announced(licence, await launched(served(licence, pages)).base)
}
