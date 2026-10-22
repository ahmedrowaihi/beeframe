import type { BreakPlan } from "beeframe/breaks/Plan"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import type { PlannedBreak } from "beeframe/packager/Breaks"
import { ingestFixture, RECORDED } from "../publisher.ts"
import { liveOriginOf, served } from "./Served.ts"
import { LIVE_MANIFESTS, type Stream } from "beeframe/packager/Stream"
import { assert, describe, it } from "vitest"

/** The push sequence `beeframe/ingest` recorded, replayed rather than recorded twice. */

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const planned = (at: number, asset: string, over: Partial<BreakPlan> = {}): PlannedBreak => ({
  asset,
  plan: {
    at,
    every: null,
    duration: 15,
    clip: null,
    delivery: "interstitial",
    assetList: { duration: "number" },
    timestamps: "continuous",
    signal: "none",
    scte35: { command: "time_signal", hls: [] },
    ...over
  }
})

const liveOrigin = (breaks: NonNullable<Stream["breaks"]>) =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, windowSeconds: 60 },
    streamOf: (name, { ingest }) => ({ source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } }, breaks })
  })

describe("a live stream's ad breaks", () => {
  it("announces a break stated in epoch seconds, against the program date time the stream publishes", async () => {
    let plans: ReadonlyArray<PlannedBreak> = []
    await using live = liveOrigin(() => plans)
    for (const each of RECORDED) await live.receiver.put(each.path, ingestFixture(each.file), null)
    const media = (request = {}) => served(live.origin, "ch1", "v0/index.m3u8", request)
    const bare = text((await media()).body)
    assert.notInclude(bare, "DATERANGE")
    const at = new Date(/#EXT-X-PROGRAM-DATE-TIME:(\S+)/.exec(bare)![1]!).getTime() / 1000
    plans = [planned(at + 2, "https://ads.example/live/index.m3u8")]
    const withAd = await media()
    const playlist = text(withAd.body)
    assert.include(playlist, 'CLASS="com.apple.hls.interstitial"')
    assert.include(playlist, 'X-ASSET-URI="https://ads.example/live/index.m3u8"')
    assert.include(playlist, `START-DATE="${new Date((at + 2) * 1000).toISOString()}"`)
    assert.isBelow(playlist.indexOf("#EXTM3U"), playlist.indexOf("#EXT-X-DATERANGE"))
    /** The plan is part of the validator, so a CDN holding the ad-free etag is not told the manifest is unchanged. */
    assert.strictEqual((await media({ ifNoneMatch: withAd.headers.etag })).status, 304)
    plans = []
    assert.strictEqual((await media({ ifNoneMatch: withAd.headers.etag })).status, 200)
  })
})
