/**
 * A real Widevine CDM decrypts what the origin encrypted. Opt-in, and not part of `pnpm verify`:
 * it needs the public internet (Axinom's test vector and their licence server), so it can neither
 * be offline nor deterministic. Missing network exits `SKIPPED`, neither a pass nor a failure.
 */
import { bytesOfHex } from "beeframe/base/Bytes"
import { setTimeout as sleep } from "node:timers/promises"
import type { Browser, Page } from "playwright"
import { array, decode, type Infer, json, record, type Schema, string } from "beeframe/schema/Schema"
import { uuidOf } from "beeframe/packager/drm/Domain"
import type { LicenceOptions } from "beeframe/packager/drm/Keys"
import { check, summary, watched } from "./harness.ts"
import { launched } from "./launched.ts"
import { exit, HEADED, playerBrowser, watchdog } from "./teardown.ts"
import { page, served, serversOf } from "./licence-origin.ts"

const VECTOR = "https://raw.githubusercontent.com/Axinom/public-test-vectors/master/ContentKeys/Axinom-Encoding-Dash-Hls-H264-protected-SingleKey.txt"
const LICENCE_URL = "https://drm-widevine-licensing.axprod.net/AcquireLicense"
const WIDEVINE = "com.widevine.alpha"

interface Recorded {
  readonly access: string | null
  readonly statuses: ReadonlyArray<string>
  readonly initDataTypes: ReadonlyArray<string>
  readonly keySystem: string | null
  readonly frames: number
  readonly dropped: number
  readonly time: number
  readonly error: string | null
}

interface Played {
  readonly first: Recorded
  readonly second: Recorded
  readonly licence: ReadonlyArray<number>
  /** Chrome's own media-internals properties, read over CDP's `Media` domain: the data that panel shows. */
  readonly media: MediaProperties
}

/** The exit code a harness reads as skipped (automake's), so a run without the network never reads as a pass. */
const SKIPPED = 77
/** The gap between two reads of the page's record, long enough that a video still playing shows more frames and a later time. */
const ADVANCED_MS = 1_500

const skip: (why: string) => never = (why) => {
  console.log(`verify-drm SKIPPED: ${why}`)
  console.log("It needs the public internet: Axinom's test vector and their Widevine licence server.")
  process.exit(SKIPPED)
}

let vector: string
try {
  const response = await fetch(VECTOR, { signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  vector = await response.text()
} catch (error) {
  skip(`the test vector could not be fetched (${String(error)})`)
}
const token = /X-AxDRM-Message header:\s*(\S+)/.exec(vector)?.[1]
const kid = /Key ID:\s*([0-9a-f-]{36})/i.exec(vector)?.[1]?.replaceAll("-", "")
const encoded = /Content Key:\s*(\S+)/.exec(vector)?.[1]
if (token === undefined || kid === undefined || encoded === undefined) {
  console.log(`verify-drm FAILED: the test vector no longer carries a token, a key id and a key: ${VECTOR}`)
  process.exit(1)
}

const licenceOf = (headers: Record<string, string>, kidHex: string): LicenceOptions => ({
  scheme: "cenc",
  kid: bytesOfHex(kidHex)!,
  key: bytesOfHex(Buffer.from(encoded, "base64").toString("hex"))!,
  systems: ["widevine"],
  licence: { url: LICENCE_URL, headers }
})

const good = licenceOf({ "X-AxDRM-Message": token }, kid)
const CORRUPT = `${token.slice(0, -6)}deadbe`

const pages = [
  ["/play", page(serversOf(good), { "X-AxDRM-Message": token })],
  ["/play-corrupt", page(serversOf(good), { "X-AxDRM-Message": CORRUPT })]
] as const

const { stop, base: listening } = launched(served(good, pages))
const base = await listening

const recordOf = (tab: Page) =>
  // SAFETY: the page is this script's own; it builds exactly this record.
  tab.evaluate("window.drm") as Promise<Recorded>

const played = async (browser: Browser, at: string, from = base): Promise<Played> => {
  const media: Record<string, string> = {}
  const licence: Array<number> = []
  const opened = async (tab: Page) => {
    const cdp = await tab.context().newCDPSession(tab)
    cdp.on("Media.playerPropertiesChanged", (event) => {
      for (const each of event.properties) media[each.name] = each.value
    })
    await cdp.send("Media.enable")
    tab.on("response", (response) => {
      if (response.url() === LICENCE_URL && response.request().method() === "POST") licence.push(response.status())
    })
  }
  return watched(browser, `${from}${at}?manifest=${encodeURIComponent(`${from}/v/stream/manifest.mpd`)}`, async (tab) => {
    const first = await recordOf(tab)
    await sleep(ADVANCED_MS)
    return { first, second: await recordOf(tab), licence, media }
  }, { until: "window.drm.error !== null || (window.drm.statuses.includes('usable') && window.drm.time > 0.5)", ms: 45_000, opened })
}

const granted = (run: Played) => run.first.access === WIDEVINE && run.first.statuses.includes("usable")

type MediaProperties = Readonly<Record<string, string>>

const Tracks = array(record(string, json))
const SetCdm = record(string, json)

const parsedIn = <A>(schema: Schema<A, unknown>, text: string | undefined): A | undefined => {
  if (text === undefined) return undefined
  try {
    const decoded = decode(schema, JSON.parse(text))
    return decoded.ok ? decoded.value : undefined
  } catch {
    return undefined
  }
}

const cdmOf = (media: MediaProperties): Infer<typeof SetCdm> | undefined => parsedIn(SetCdm, media["kSetCdm"])

const trackSchemeOf = (media: MediaProperties, key: string) => parsedIn(Tracks, media[key])?.[0]?.["encryption scheme"]

/**
 * What the page sees through EME is that a key became usable and frames appeared. What only the
 * renderer can say is that the bytes it was handed were encrypted and went through a decrypting path,
 * so these read Chrome's own pipeline instead of the page's view of it.
 *
 * Video and audio take different routes and asserting one shape for both is wrong: audio decrypts at
 * the demuxer and feeds a plain FFmpeg decoder, while video is decrypted inside
 * `DecryptingVideoDecoder` and reports `kIsVideoDecryptingDemuxerStream` false.
 *
 * These say the pipeline is SET UP to decrypt, not that decryption succeeded — the corrupted-token
 * control reports every one of them identically and still decodes nothing. Success is the frame and
 * key-status checks, necessity is that control, and the claim is only whole with all three.
 */
const checksOf = (run: Played, control: Played): ReadonlyArray<readonly [string, boolean]> => [
  ["requestMediaKeySystemAccess(com.widevine.alpha) granted", run.first.access === WIDEVINE],
  ["the licence POST returned 200", run.licence.includes(200)],
  ["a MediaKeySession reached key status usable", run.first.statuses.includes("usable")],
  ["the encrypted event fired with initDataType cenc", run.first.initDataTypes.includes("cenc")],
  ["frames decoded, and still increasing", run.first.frames > 0 && run.second.frames > run.first.frames],
  ["currentTime advanced", run.second.time > run.first.time],
  ["shaka negotiated com.widevine.alpha", run.first.keySystem === WIDEVINE],
  ["no player error", run.first.error === null],
  ["control: a corrupted token reaches no usable key", !control.first.statuses.includes("usable")],
  ["control: a corrupted token decodes 0 frames", control.second.frames === 0],
  ["media-internals: a CDM is attached to the pipeline", run.media["kIsCdmAttached"] === "true"],
  [
    "media-internals: the CDM Chrome attached is com.widevine.alpha",
    cdmOf(run.media)?.["key_system"] === WIDEVINE
  ],
  ["media-internals: the video track Chrome demuxed declares CENC", trackSchemeOf(run.media, "kVideoTracks") === "CENC"],
  ["media-internals: the audio track Chrome demuxed declares CENC", trackSchemeOf(run.media, "kAudioTracks") === "CENC"],
  [
    "media-internals: video goes through a decrypting path, by decoder or by demuxer stream",
    run.media["kVideoDecoderName"] === "DecryptingVideoDecoder" || run.media["kIsVideoDecryptingDemuxerStream"] === "true"
  ],
  ["media-internals: audio goes through a decrypting demuxer stream", run.media["kIsAudioDecryptingDemuxerStream"] === "true"]
]

const report = (run: Played, name: string) =>
  `      ${name}: access=${run.first.access ?? "none"} licence=${run.licence.join(",") || "none"} statuses=${
    run.first.statuses.join(",") || "none"
  } initData=${run.first.initDataTypes.join(",") || "none"} keySystem=${run.first.keySystem ?? "none"} frames=${run.first.frames}->${run.second.frames} currentTime=${
    run.first.time.toFixed(2)
  }s->${run.second.time.toFixed(2)}s error=${run.first.error ?? "none"}
      ${name}: cdmAttached=${run.media["kIsCdmAttached"] ?? "?"} keySystem=${
    JSON.stringify(cdmOf(run.media)?.["key_system"] ?? "?")
  } videoDecoder=${run.media["kVideoDecoderName"] ?? "?"} scheme=${JSON.stringify(trackSchemeOf(run.media, "kVideoTracks") ?? "?")}/${
    JSON.stringify(trackSchemeOf(run.media, "kAudioTracks") ?? "?")
  } hwSecureCodecs=${JSON.stringify(cdmOf(run.media)?.["use_hw_secure_codecs"] ?? false)}`

/** Playwright's default `--disable-component-update` hides Chrome's bundled Widevine CDM: without it there is no key system to grant. */
const run = async (headless: boolean) => {
  const browser = await playerBrowser({ headless, ignoreDefaultArgs: ["--disable-component-update"] })
  try {
    return { good: await played(browser, "/play"), corrupt: await played(browser, "/play-corrupt") }
  } finally {
    await browser.close()
  }
}

console.log(`kid ${uuidOf(good.kid)}, cenc, widevine, licence server ${LICENCE_URL}`)
console.log("Not part of pnpm verify: this run needs the public internet.\n")

watchdog("verify-drm", 10, () => "")

let mode = HEADED ? "headed Chrome" : "headless Chrome"
let result = await run(!HEADED)
if (!HEADED && !granted(result.good)) {
  console.log(`      the CDM gave no usable key in headless Chrome (access=${result.good.first.access ?? "none"}), retrying headed`)
  mode = "headed Chrome"
  result = await run(false)
}

for (const [name, ok] of checksOf(result.good, result.corrupt)) await check(name, async () => [ok, ""])
console.log(`\n${mode}, real Chrome with its own Widevine CDM`)
console.log(report(result.good, "licence"))
console.log(report(result.corrupt, "control"))
if (result.corrupt.licence.includes(200)) {
  console.log("      the licence server returned 200 to the corrupted token: the control does not fail on the token alone")
}

await stop()
await exit(summary("verify-drm") ? 0 : 1)
