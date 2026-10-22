import { assert, describe, it } from "vitest"
import { rebaseSegmentDecodeTime } from "mediabunny"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { FAILOVER_SEGMENTS, trackIn } from "beeframe/ingest/Window"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { ingestFixture } from "../publisher.ts"
import { adjust, type LiveOrigin, liveOriginOf, textOf } from "./Served.ts"


const MEDIA = { v0: { init: ingestFixture("v0-init.cmfv"), segment: ingestFixture("v0-1.cmfv"), extension: "cmfv" }, a0: { init: ingestFixture("a0-init.cmfa"), segment: ingestFixture("a0-1.cmfa"), extension: "cmfa" } }
const TRACKS = ["v0", "a0"] as const
const SECONDS = 2

/** Every pushed channel name is a pipeline of `ch1`, as a MediaLive `STANDARD` channel's two destinations would be. */
const origin = () => liveOriginOf({
  ingest: { ...INGEST_DEFAULTS, windowSeconds: 60, publisherOf: (pushed) => ({ channel: "ch1", pipeline: pushed, servesPlaylists: false }) },
  streamOf: (name, { ingest }) => ({ source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } } })
})

const initsOf = async ({ receiver }: LiveOrigin, pipeline: string) => {
  for (const track of TRACKS) await receiver.put(`${pipeline}/${track}/init.${MEDIA[track].extension}`, MEDIA[track].init, null)
}

/** Segment `n` of the epoch-locked timeline, the same media time whichever pipeline pushes it. */
const segmentOf = async ({ receiver }: LiveOrigin, pipeline: string, n: number) => {
  for (const track of TRACKS) {
    const timescale = trackIn(await receiver.ingest.windowOf("ch1"), track)!.timescale
    await receiver.put(`${pipeline}/${track}/Segment(${n}).${MEDIA[track].extension}`, rebaseSegmentDecodeTime(MEDIA[track].segment, n * SECONDS * timescale), null)
  }
}


/** Which pipeline each listed segment of a track came from, read off the store key it is served from. */
const pipelinesOf = async ({ receiver }: LiveOrigin, track: string) =>
  trackIn(await receiver.ingest.windowOf("ch1"), track)!.segments.map(({ key }) => key.slice(0, key.indexOf("/")))

/** Continuity across a switch: numbers that run on, no discontinuity, one Period, a timeline with no gap or overlap. */
const continuous = async (live: LiveOrigin) => {
  for (const track of TRACKS) {
    const playlist = await textOf(live, "ch1", `${track}/index.m3u8`)
    assert.notInclude(playlist, "#EXT-X-DISCONTINUITY\n", playlist)
    const sequence = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist)?.[1] ?? 0)
    const uris = [...playlist.matchAll(/^(\d+)\.m4s$/gm)].map((match) => Number(match[1]))
    assert.deepStrictEqual(uris, uris.map((_, at) => sequence + at), "segment numbers run on across the switch")
  }
  const mpd = await textOf(live, "ch1", "manifest.mpd")
  assert.lengthOf([...mpd.matchAll(/<Period\b/g)], 1, mpd)
  for (const timeline of mpd.matchAll(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/g)) {
    const entries = [...timeline[1]!.matchAll(/<S t="(\d+)" d="(\d+)"/g)].map((match) => ({ t: Number(match[1]), d: Number(match[2]) }))
    assert.isAbove(entries.length, 1, timeline[1])
    entries.slice(1).forEach(({ t }, at) => assert.strictEqual(t, entries[at]!.t + entries[at]!.d, "each S starts where the one before it ends"))
  }
}

/**
 * Two pipelines push one channel, the backup a segment behind, as MediaLive's two do 17 s apart: the channel serves
 * one, and fails over to the other once the served one has delivered nothing for `FAILOVER_SEGMENTS` segments.
 */
describe("a channel two pipelines publish", () => {
  const bothPushing = async (live: LiveOrigin, segments: number) => {
    await initsOf(live, "p0")
    await initsOf(live, "p1")
    for (let n = 0; n < segments; n++) {
      await segmentOf(live, "p0", n)
      if (n > 0) await segmentOf(live, "p1", n - 1)
      await adjust(live.receiver, SECONDS * 1000)
    }
  }

  it("serves one pipeline while both deliver, and holds the other's pushes back", async () => {
    await using live = origin()
    await bothPushing(live, 6)
    assert.deepStrictEqual(await pipelinesOf(live, "v0"), Array(6).fill("p0"))
    await continuous(live)
  })

  it("fails over to the other pipeline from the next segment on, with no gap and no discontinuity", async () => {
    await using live = origin()
    await bothPushing(live, 6)
    for (let n = 5; n < 10; n++) {
      await segmentOf(live, "p1", n)
      await adjust(live.receiver, SECONDS * 1000)
    }
    for (const track of TRACKS) assert.deepStrictEqual(await pipelinesOf(live, track), [...Array(6).fill("p0"), ...Array(4).fill("p1")], track)
    await continuous(live)
  })

  it("waits out the bound before it serves a pipeline that is ahead, then serves what it held", async () => {
    await using live = origin()
    await initsOf(live, "p0")
    await initsOf(live, "p1")
    for (let n = 0; n < 4; n++) {
      await segmentOf(live, "p0", n)
      await segmentOf(live, "p1", n + 1)
      await adjust(live.receiver, SECONDS * 1000)
    }
    await segmentOf(live, "p1", 5)
    assert.deepStrictEqual(await pipelinesOf(live, "v0"), Array(4).fill("p0"), "two seconds of silence is not a pipeline that stopped")
    await adjust(live.receiver, FAILOVER_SEGMENTS * SECONDS * 1000)
    await segmentOf(live, "p1", 6)
    assert.deepStrictEqual(await pipelinesOf(live, "v0"), [...Array(4).fill("p0"), "p1", "p1", "p1"], "the held segments 4 and 5 are served, then 6")
    await continuous(live)
  })

  it("stays on the pipeline it failed over to when the other comes back", async () => {
    await using live = origin()
    await bothPushing(live, 6)
    for (let n = 5; n < 9; n++) {
      await segmentOf(live, "p1", n)
      await adjust(live.receiver, SECONDS * 1000)
    }
    await initsOf(live, "p0")
    for (let n = 9; n < 13; n++) {
      await segmentOf(live, "p0", n + 1)
      await segmentOf(live, "p1", n)
      await adjust(live.receiver, SECONDS * 1000)
    }
    assert.deepStrictEqual((await pipelinesOf(live, "v0")).slice(6), Array(7).fill("p1"), "p0 is ahead and delivering, and is still not served")
    await continuous(live)
  })
})
