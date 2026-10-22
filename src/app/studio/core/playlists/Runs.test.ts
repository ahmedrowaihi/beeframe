import { describe, expect, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { NEVER, run } from "beeframe/gen/Gen"
import { ran, testClock } from "beeframe/gen/Testing"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testBuildsOf } from "../media/Builds.ts"
import { type CoreOptions, coreOptionsAt } from "../platform/Options.ts"
import { fileRunState, type RunState } from "../platform/RunState.ts"
import { ProxySource, Stitch, StreamSpec } from "beeframe/spec/media/Spec"
import { remoteOf } from "beeframe/studio/proxy/Remote"
import { playlistsOf } from "./Playlists.ts"
import { type Runs, runsOf } from "./Runs.ts"
import { type ListingDraft, listPath } from "beeframe/studio/manifest/Links"
import { faultsOf } from "../playback/Testing.testing.ts"

const OPTIONS = coreOptionsAt({ dataDir: "./data", assetsDir: "./assets", cacheDir: "./cache" })

const SEGMENT_SECONDS = 2
const EPOCH = Date.parse("2026-09-15T00:00:00.000Z")
const FIRST_MSN = Math.floor(EPOCH / 1000 / SEGMENT_SECONDS) - 6

/** A store the test can look into. */
const storeOf = () => {
  const held = new Map<string, string>()
  const store: RunState = {
    get: async (key) => held.get(key),
    set: async (key, value) => void held.set(key, value),
    remove: async (key) => void held.delete(key)
  }
  return { held, store }
}

/** Runs over `store` on a test clock, saving a second after a change. */
const runsOver = (store: RunState, over: Partial<CoreOptions> = {}) => {
  const clock = testClock(0)
  return { clock, runs: runsOf({ ...OPTIONS, clock, runState: store, ...over }) }
}

const seed = async (runs: Runs, runId: string) => {
  const { base, key, path } = runs.localOf(runId)(new URL("https://cdn.example/a/seg.ts"), false)
  const listing: ListingDraft = { paths: new Map(), patterns: [] }
  listPath(listing, path)
  const loaded = await ran(runs.loaded(runId))
  loaded.apply({ mappings: new Map([[key, { base, playlist: false }]]), listing: { key: "https://cdn.example/a/index.m3u8", listing } })
  return path
}

const locate = async (runs: Runs, runId: string, path: string) => (await ran(runs.loaded(runId))).locate(path)

/**
 * A splice anchor is deliberately not in the snapshot, so it is what tells eviction apart from a
 * reload: both runs still resolve their mappings afterwards, because a read loads the snapshot back,
 * but only the run that was never evicted still holds the part that was never persisted.
 */
const anchored = async (runs: Runs, runId: string) => {
  const loaded = await ran(runs.loaded(runId))
  const url = new URL("https://cdn.example/a/seg.ts")
  loaded.apply({ splice: ["k 0", { segment: url, init: url, range: null, offset: 0 }] })
}

describe("Runs", () => {
  it("keys a local path by run, directory and kind, keeping the file and query as the tail", () => {
    const { runs } = runsOver(storeOf().store)
    const [one, two] = [runs.localOf("run_1"), runs.localOf("run_2")]
    const segment = one(new URL("https://cdn.example/live/hi/seg-9.m4s?t=1#x"), false)
    expect(segment).toMatchObject({ base: "https://cdn.example/live/hi/", playlist: false })
    expect(segment.path).toMatch(/^~[0-9a-f]{10}\/seg-9\.m4s\?t=1$/)
    expect(one(new URL("https://cdn.example/live/hi/seg-10.m4s"), false).key).toBe(segment.key)
    expect(one(new URL("https://cdn.example/live/hi/index.m3u8"), true).key).not.toBe(segment.key)
    expect(one(new URL("https://cdn.example/live/lo/seg-9.m4s"), false).key).not.toBe(segment.key)
    expect(two(new URL("https://cdn.example/live/hi/seg-9.m4s"), false).key).not.toBe(segment.key)
  })

  it("a run that is read stays however many runs start after it; one left unread is evicted", async () => {
    const { runs } = runsOver(storeOf().store)
    const [active, idle] = [await seed(runs, "run_active"), await seed(runs, "run_idle")]
    await anchored(runs, "run_active")
    await anchored(runs, "run_idle")
    for (let run = 0; run < 1000; run++) {
      await seed(runs, `run_${run}`)
      if (run % 100 === 0) expect(await locate(runs, "run_active", active)).not.toBeNull()
    }
    expect((await locate(runs, "run_active", active))?.url.href).toBe("https://cdn.example/a/seg.ts")
    expect((await ran(runs.loaded("run_active"))).state().splices.size, "the run being read was evicted anyway").toBe(1)
    expect((await locate(runs, "run_idle", idle))?.url.href, "an evicted run did not come back from its snapshot").toBe("https://cdn.example/a/seg.ts")
    expect((await ran(runs.loaded("run_idle"))).state().splices.size, "an unread run was kept, so eviction is not least-recently-used").toBe(0)
  })

  it("a run evicted from memory is loaded back from its saved snapshot", async () => {
    const { held, store } = storeOf()
    const { clock, runs } = runsOver(store)
    const old = await seed(runs, "run_old")
    await ran(clock.adjust(1000))
    expect(held.has("run_old")).toBe(true)
    for (let run = 0; run < 1000; run++) await seed(runs, `run_${run}`)
    expect((await locate(runs, "run_old", old))?.url.href).toBe("https://cdn.example/a/seg.ts")
  })

  it("the store keeps the newest snapshots only, never dropping a run still in memory", async () => {
    const { held, store } = storeOf()
    const first = runsOver(store)
    const path = await seed(first.runs, "run_active")
    for (let run = 0; run < 12_000; run++) {
      await seed(first.runs, `run_${run}`)
      if (run % 100 === 0) await locate(first.runs, "run_active", path)
      if (run % 1000 === 0) await ran(first.clock.adjust(1000))
    }
    await first.runs.close()
    expect(held.size).toBeLessThanOrEqual(10_001)
    const { runs } = runsOver(store)
    expect((await locate(runs, "run_active", path))?.url.href).toBe("https://cdn.example/a/seg.ts")
  })

  // With one run kept, the second seed evicts the first; a blank run read here would be saved over the real snapshot.
  it("a read of an evicted run returns its saved state and never replaces it with a blank", async () => {
    const { held, store } = storeOf()
    const { clock, runs } = runsOver(store, { runStatesKept: 1 })
    const path = await seed(runs, "run_a")
    await ran(clock.adjust(1000))
    await seed(runs, "run_b")
    expect((await locate(runs, "run_a", path))?.url.href, "the evicted run came back blank").toBe("https://cdn.example/a/seg.ts")
    await ran(clock.adjust(1000))
    expect(held.get("run_a"), "the read persisted an empty run over the snapshot").toContain("https://cdn.example/a/")
  })

  it("a saved state that does not decode throws rather than load as a run that listed nothing", async () => {
    const { held, store } = storeOf()
    held.set("run_broken", "{}")
    const { runs } = runsOver(store)
    await expect(run(runs.loaded("run_broken"), NEVER)).rejects.toThrow()
  })

  it("an index that could not be read is never saved over, at close or after", async () => {
    const { held, store } = storeOf()
    held.set("~saved", "{}")
    const { runs } = runsOver(store)
    await runs.close()
    expect(held.get("~saved")).toBe("{}")
  })
})

/** A dated live window of six segments ending at the clock's last whole one. */
const liveWindow = (now: number) => {
  const last = Math.floor(now / 1000 / SEGMENT_SECONDS) - 1
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6", `#EXT-X-TARGETDURATION:${SEGMENT_SECONDS}`, `#EXT-X-MEDIA-SEQUENCE:${last - 5}`, `#EXT-X-MAP:URI="init.mp4"`]
  for (let msn = last - 5; msn <= last; msn++) {
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(msn * SEGMENT_SECONDS * 1000).toISOString()}`, `#EXTINF:${SEGMENT_SECONDS},`, `v-${msn}.m4s`)
  }
  return `${lines.join("\n")}\n`
}

const source = decodeOrThrow(ProxySource, { kind: "proxy", url: "https://cdn.example/live/index.m3u8" })
const cases = [
  { runId: "run_numbered", faults: faultsOf([{ kind: "drop-segment", segment: 8 }]), stitches: [], clips: [] },
  { runId: "run_stale", faults: faultsOf([{ kind: "stale-playlist", segment: 1, seconds: 600 }]), stitches: [], clips: [] },
  { runId: "run_ended", faults: faultsOf([{ kind: "endlist-early", segment: 2 }]), stitches: [], clips: [] },
  {
    runId: "run_stitched",
    faults: [],
    stitches: [decodeOrThrow(Stitch, { at: 4, duration: 4, signal: "daterange" })],
    clips: [[decodeOrThrow(StreamSpec, { renditions: ["720p"], audio: "video-only" })]]
  }
]

describe("run state across a restart", () => {
  it("with runState on disk a restarted run serves the playlist a run never restarted serves: numbering, break pins, held copy and end", async () => {
    const [steady, restarted] = [mkdtempSync(join(tmpdir(), "beeframe-state-")), mkdtempSync(join(tmpdir(), "beeframe-state-"))]
    try {
      const clock = testClock(EPOCH)
      const instance = (dataDir: string) => {
        const options = { ...OPTIONS, clock, dataDir, runState: fileRunState(join(dataDir, "state")), proxy: { ...OPTIONS.proxy, allowHosts: ["cdn.example"] } }
        return playlistsOf(options, remoteOf(options.proxy, clock, async () => new Response(liveWindow(clock.now()))), testBuildsOf(options.media))
      }
      const servedAt = async (playlists: ReturnType<typeof instance>, seconds: number) => {
        await ran(clock.setTime(EPOCH + seconds * 1000))
        const texts: Array<string> = []
        for (const { clips, faults, runId, stitches } of cases) {
          texts.push((await ran(playlists.playlist({ endsAt: null, runId, source, faults, stitches, clips, url: new URL(source.url), format: "hls" }))).text)
        }
        return texts
      }
      const control = instance(steady)
      await servedAt(control, 0)
      await servedAt(control, 10)
      const [numbered, stale, ended, stitched] = await servedAt(control, 14)
      await control.close()
      const before = instance(restarted)
      await servedAt(before, 0)
      await servedAt(before, 10)
      await before.close()
      const after = await servedAt(instance(restarted), 14)
      expect(liveWindow(EPOCH + 14_000)).toContain(`v-${FIRST_MSN + 7}.m4s`)
      expect(numbered).not.toContain(`v-${FIRST_MSN + 7}.m4s`)
      expect(stale).toContain(`v-${FIRST_MSN}.m4s`)
      expect(ended).toContain("#EXT-X-ENDLIST")
      expect(stitched).toContain("/~ad/0.0/")
      expect(after).toEqual([numbered, stale, ended, stitched])
    } finally {
      rmSync(steady, { recursive: true, force: true })
      rmSync(restarted, { recursive: true, force: true })
    }
  }, 60_000)
})
