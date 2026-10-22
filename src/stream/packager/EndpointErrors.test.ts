import { assert, describe, it } from "vitest"
import { SYSTEM_CLOCK } from "beeframe/gen/Gen"
import { SERVE_DEFAULTS, serve } from "./Serve.ts"
import type { LiveChannel, LiveSource } from "./LiveSource.ts"
import { ENDPOINT_ERRORS, type LiveManifests, LIVE_MANIFESTS, STALE_SECONDS, streamsOf } from "./Stream.ts"

const NOW = 1_800_000_000_000

const sourceOf = (heardAt: number | null, gapAt: number | null, ended = false, breakAt: number | null = gapAt, slateAt: number | null = null): LiveSource => {
  const channel: LiveChannel = {
    index: {
      stream: "ch",
      renditions: [{
        id: "v0",
        kind: "video",
        trackId: 1,
        timescale: 90_000,
        init: { _tag: "AtUrl", url: "https://store.example/init.mp4", range: null },
        codecs: "avc1.64000b",
        bandwidth: 14_056,
        width: 160,
        height: 90,
        language: null,
        segments: [10, 11, 12].map((n, at) => ({
          n,
          start: 2 * at,
          duration: 2,
          decodeTime: 0,
          discontinuity: n === breakAt,
          gap: n === gapAt,
          location: { _tag: "AtUrl" as const, url: `${n}.m4s`, range: null }
        }))
      }]
    },
    edge: { availabilityStartTime: NOW - 6000, minimumUpdatePeriod: ended ? null : 2, timeShiftBufferDepth: 6 },
    target: 2,
    partTarget: 0,
    heardAt,
    keyOf: (_, n) => `seg-${n}`,
    initKeyOf: () => "init",
    pushedAtOf: () => 1,
    qualityOf: (_, n) => (n === slateAt ? 0 : 100),
    initPushedAtOf: () => 1,
    partialOf: () => undefined,
    partsOf: () => []
  }
  const window = { revision: 1, passedThrough: false, listed: () => channel }
  return { window: async () => window, latestWindow: async () => window, bytesOf: async () => undefined, objectOf: async () => undefined }
}

const statusesOf = async (live: LiveSource, manifests: LiveManifests, status = SERVE_DEFAULTS.status) => {
  const origin = serve({
    ...SERVE_DEFAULTS,
    status,
    clock: { ...SYSTEM_CLOCK, now: () => NOW },
    fetch: () => Promise.reject(new Error("no source bytes are read")),
    streamOf: streamsOf({ ch: { source: { live, manifests: { ...manifests, lowLatency: false } } } })
  })
  try {
    const answers: Record<string, string> = {}
    for (const path of PATHS) {
      const response = await origin.fetch(new Request(`http://origin.test/ch/${path}`))
      answers[path] = response.status === 200 ? "200" : `${response.status} ${/"_tag":"(\w+)"/.exec(await response.text())?.[1]}`
    }
    return answers
  } finally {
    await origin.close()
  }
}

/** The MSS manifest reads each init, which this source holds none of, so it is asked only where it is refused first. */
const PATHS = ["master.m3u8", "v0/index.m3u8", "manifest.mpd", "index.ism/Manifest"]

const served = { "master.m3u8": "200", "v0/index.m3u8": "200", "manifest.mpd": "200" }

const every = (answer: string) => Object.fromEntries(PATHS.map((path) => [path, answer]))

const forced = { ...LIVE_MANIFESTS, endpointErrors: ENDPOINT_ERRORS }

const documentsOf = (answers: Record<string, string>) => {
  const { "index.ism/Manifest": _, ...documents } = answers
  return documents
}

describe("endpointErrors", () => {
  it("serves a stale input's frozen manifests by default", async () => {
    assert.deepStrictEqual(documentsOf(await statusesOf(sourceOf(NOW - 3_600_000, 11), LIVE_MANIFESTS)), served)
  })

  it("refuses every manifest with a 404 once the publisher has been silent past staleSeconds", async () => {
    assert.deepStrictEqual(await statusesOf(sourceOf(NOW - STALE_SECONDS * 1000 - 1, null), forced), every("404 EndpointError"))
  })

  it("serves an input heard from within staleSeconds", async () => {
    assert.deepStrictEqual(documentsOf(await statusesOf(sourceOf(NOW - STALE_SECONDS * 1000, null), forced)), served)
  })

  it("refuses a window listing a gap, and serves it when incomplete is off", async () => {
    assert.deepStrictEqual(await statusesOf(sourceOf(NOW, 11), forced), every("404 EndpointError"))
    assert.deepStrictEqual(documentsOf(await statusesOf(sourceOf(NOW, 11), { ...forced, endpointErrors: { ...ENDPOINT_ERRORS, incomplete: false } })), served)
  })

  it("refuses a window listing a segment its publisher scored 0, as MediaLive scores slate, and serves it when slate is off", async () => {
    assert.deepStrictEqual(await statusesOf(sourceOf(NOW, null, false, null, 11), forced), every("404 EndpointError"))
    assert.deepStrictEqual(documentsOf(await statusesOf(sourceOf(NOW, null, false, null, 11), { ...forced, endpointErrors: { ...ENDPOINT_ERRORS, slate: false } })), served)
  })

  it("serves a window whose timeline breaks without a gap, as a new init or a restart does", async () => {
    assert.deepStrictEqual(documentsOf(await statusesOf(sourceOf(NOW, null, false, 11), forced)), served)
  })

  it("never refuses an ended stream, whose manifests are final", async () => {
    assert.deepStrictEqual(documentsOf(await statusesOf(sourceOf(NOW - 3_600_000, 11, true), forced)), served)
  })

  it("answers with the status the host maps EndpointError to", async () => {
    const answers = await statusesOf(sourceOf(NOW - 3_600_000, null), forced, (failure) => (failure._tag === "EndpointError" ? 503 : SERVE_DEFAULTS.status(failure)))
    assert.deepStrictEqual(answers, every("503 EndpointError"))
  })

  it("serves a source that cannot say when its publisher was heard", async () => {
    assert.deepStrictEqual(documentsOf(await statusesOf(sourceOf(null, null), forced)), served)
  })
})
