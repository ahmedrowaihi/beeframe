import { assert, describe, it } from "vitest"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { LIVE_MANIFESTS } from "beeframe/packager/Stream"
import { type LiveOrigin, liveOriginOf, periodsIn, pushedInits, pushedSegment, served, textOf } from "./Served.ts"

const origin = (windowSeconds: number) =>
  liveOriginOf({
    ingest: { ...INGEST_DEFAULTS, windowSeconds: windowSeconds },
    streamOf: (name, { ingest }) => ({ source: { live: ingest.liveSourceOf(name), manifests: { ...LIVE_MANIFESTS, programDateTimeInterval: null } } })
  })

const offsetsIn = (mpd: string) => [...mpd.matchAll(/presentationTimeOffset="(\d+)"/g)].map((match) => Number(match[1]))
const datesIn = (playlist: string) => [...playlist.matchAll(/#EXT-X-PROGRAM-DATE-TIME:(\S+)/g)].map((match) => Date.parse(match[1]!))

/**
 * A publisher that reconnected with its timeline back at zero, video's jump arriving a segment before
 * audio's: ISO/IEC 23009-1 5.3.2 and DASH-IF Timing Model 9.1 for the Period it
 * opens, RFC 8216bis 4.4.3.3, 4.4.4.3 and 6.2.2 for the playlists either side of it.
 */
describe("a publisher reconnecting on a new timeline, one track a segment behind the other", () => {
  const firstSession = async (live: LiveOrigin) => {
    await pushedInits(live.receiver, "ch1")
    for (let at = 0; at < 4; at++) {
      await pushedSegment(live.receiver, "ch1", "v0", `1-${at}`, 1000 + 2 * at)
      await pushedSegment(live.receiver, "ch1", "a0", `1-${at}`, 1000 + 2 * at)
    }
    await pushedInits(live.receiver, "ch1")
    await pushedSegment(live.receiver, "ch1", "v0", "2-0", 0)
  }

  it("serves neither track's new timeline until both have reached it", async () => {
    await using live = origin(60)
    await firstSession(live)
    assert.notInclude(await textOf(live, "ch1", "v0/index.m3u8"), "#EXT-X-DISCONTINUITY\n", "video's new session is withheld while audio still plays the old one")
    assert.lengthOf(periodsIn(await textOf(live, "ch1", "manifest.mpd")), 1)
  })

  it("opens one Period for both tracks after the old one, marked in HLS and dated past the old session's end", async () => {
    await using live = origin(60)
    await firstSession(live)
    await pushedSegment(live.receiver, "ch1", "v0", "2-1", 2)
    assert.lengthOf(periodsIn(await textOf(live, "ch1", "manifest.mpd")), 1, "audio has not jumped yet")
    await pushedSegment(live.receiver, "ch1", "a0", "2-0", 0)
    await pushedSegment(live.receiver, "ch1", "a0", "2-1", 2)
    const mpd = await textOf(live, "ch1", "manifest.mpd")
    const periods = periodsIn(mpd)
    assert.lengthOf(periods, 2, mpd)
    assert.strictEqual(periods[0]!.start, 0)
    assert.strictEqual((mpd.match(/<AdaptationSet\b/g) ?? []).length, 4, "both tracks are offered in both Periods")
    assert.isTrue(offsetsIn(mpd).some((offset) => offset > 0), "the old Period's samples keep their own times")
    for (const track of ["v0", "a0"]) {
      const playlist = await textOf(live, "ch1", `${track}/index.m3u8`)
      assert.strictEqual((playlist.match(/^#EXT-X-DISCONTINUITY$/gm) ?? []).length, 1, playlist)
      const dates = datesIn(playlist)
      assert.lengthOf(dates, 2, "the first segment, and the one the discontinuity opens")
      const before = playlist.slice(0, playlist.indexOf("#EXT-X-DISCONTINUITY\n"))
      const old = [...before.matchAll(/#EXTINF:([\d.]+)/g)].reduce((total, match) => total + Number(match[1]), 0)
      assert.isAtLeast(dates[1]! - dates[0]!, old * 1000 - 1, "the new timeline never dates over the old one")
    }
    assert.strictEqual((await served(live.origin, "ch1", "v0/0.m4s")).status, 200, "the old Period's segments stay addressable")
  })

  it("advances the discontinuity sequence once the boundary has left the window, and the Period with it", async () => {
    await using live = origin(10)
    await firstSession(live)
    for (let at = 1; at < 8; at++) {
      await pushedSegment(live.receiver, "ch1", "v0", `2-${at}`, 2 * at)
      await pushedSegment(live.receiver, "ch1", "a0", `2-${at - 1}`, 2 * (at - 1))
    }
    for (const track of ["v0", "a0"]) {
      const playlist = await textOf(live, "ch1", `${track}/index.m3u8`)
      assert.include(playlist, "#EXT-X-DISCONTINUITY-SEQUENCE:1", playlist)
      assert.notInclude(playlist, "#EXT-X-DISCONTINUITY\n")
    }
    assert.lengthOf(periodsIn(await textOf(live, "ch1", "manifest.mpd")), 1)
  })
})
