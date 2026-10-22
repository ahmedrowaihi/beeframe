import { FINDINGS_FROZEN_MS, FINDINGS_TOLERANCE_MS, FINDINGS_WINDOW_MS } from "beeframe/studio/findings/Findings"
import { BREAKS_IN_BUFFER, DATES_KEPT, HORIZON } from "beeframe/breaks/Domain"
import { LISTED_MAX, TEMPLATES_KEPT } from "beeframe/studio/manifest/MpdWalk"
import { LISTINGS_KEPT } from "beeframe/studio/manifest/Links"
import { PROXY_DEFAULTS, type ProxyOptions } from "beeframe/studio/proxy/Remote"
import { type Clock, SYSTEM_CLOCK } from "beeframe/gen/Gen"
import type { Rule } from "beeframe/spec/sessions/Domain"
import { memoryRunState, type RunState } from "./RunState.ts"

export interface MediaOptions {
  /** The synthetic source videos (`long.mp4`, `hdr10-720p.mp4`, ...), each generated here the first time it is needed. */
  readonly assetsDir: string
  /** Durable encode cache; mezzanines live under `<cacheDir>/encodes`. Wiping it changes served bytes. */
  readonly cacheDir: string
  /** Worker threads that encode and package; each loads its own mediabunny. */
  readonly mediaWorkers: number
  /** Built bundles kept in memory, in total file bytes; least recently used go first. */
  readonly cacheBytes: number
  /** Each build holds its whole bundle in memory until it is cached, and every build shares the media workers. */
  readonly concurrentBuilds: number
  /** Builds waiting beyond `concurrentBuilds`; one more is refused `Overloaded`. */
  readonly queuedBuilds: number
  /** Builds already bound admission; the pool must not serialise a ladder's encodes. */
  readonly requestsPerWorker: number
  /** Mezzanine encodes whose outcome is kept in memory; each is a path to a file under `cacheDir`. */
  readonly encodesCached: number
}

export interface CoreOptions {
  /** Where a run's recording is kept: one folder per run under `<dataDir>/runs`. */
  readonly dataDir: string
  /** Run analyses kept in memory, in recorded rows (requests + reports); oldest go first. */
  readonly analysedRows: number
  /** Every time core reads or sleeps on, its proxy's too. */
  readonly clock: Clock
  /** What a run's id is drawn from: a number in `[0, 1)` on each call, `Math.random` by default. */
  readonly random: () => number
  /**
   * Where each proxied run's working state is saved: `memoryRunState()`, or `fileRunState(dir)` or a store a host
   * already has, so a restart finds each run as it left it.
   */
  readonly runState: RunState
  /** Proxied runs whose working state stays in memory, least recently used evicted first. */
  readonly runStatesKept: number
  /** Proxied runs whose working state `runState` keeps, least recently saved removed first. */
  readonly runStatesStored: number
  readonly runStateSaveEveryMs: number
  /** Per run. */
  readonly runMappingsKept: number
  /** How many of a playlist's listings stay resolvable: how far a paused player may lag is a deployment's. */
  readonly listingsKept: number
  /** Seconds of lead an in-band `emsg` carries: IOP Part 10 6.2.3.1 fixes a floor of 4; a slow ad fetch wants more. */
  readonly inbandLeadSeconds: number
  /** Per run: listed ad slots, break plan entries and splice anchors, each. */
  readonly runAdsKept: number
  /** Across runs: local path keys remembered, least recently used forgotten first; a forgotten one is hashed again. */
  readonly localKeysKept: number
  /** Runs looked up by id kept in memory. */
  readonly runsCached: number
  /** For a stitched scenario's create: every media playlist and init segment must arrive within it. */
  readonly stitchInspectTimeoutMs: number
  /** For the upstream segment an ad slot or a SCTE-35 break continues from. */
  readonly stitchSpliceTimeoutMs: number
  /** A live upstream whose window holds more repeating breaks is refused; splitting 32 adds under 10 ms to a refresh of a 376-Period upstream. */
  readonly breaksInBuffer: number
  /** Per run and track: segments kept behind the oldest a window lists, so a player seeking back still resolves them. */
  readonly horizon: number
  /**
   * Segment indices one `$Number$` range or `r="-1"` MPD timeline expands to, and media playlists a master may list,
   * for a proxied stream and a generated one alike; a longer time-shift buffer needs a larger one.
   */
  readonly listedMax: number
  /** Per run: `$Number$`/`$Time$` templates kept across an MPD's periods. */
  readonly templatesKept: number
  /** Per run: breaks whose DATERANGE values are remembered. */
  readonly datesKept: number
  /** How far back a finding's rule looks for a cause of what the player reported. */
  readonly findingsWindowMs: number
  /** How late a response may be before a rule calls it that cause. */
  readonly findingsToleranceMs: number
  readonly findingsFrozenMs: number
  /** Rule names this deployment does not want reported; each rule still runs, so its findings are dropped rather than skipped. */
  readonly silencedFindings: ReadonlyArray<Rule>
  readonly media: MediaOptions
  readonly proxy: ProxyOptions
}

/** Where core keeps what it writes: the caller names every folder. */
interface CorePaths {
  readonly dataDir: string
  readonly assetsDir: string
  readonly cacheDir: string
}

/** Every limit at its default, over the folders the caller names. */
export const coreOptionsAt = ({ assetsDir, cacheDir, dataDir }: CorePaths): CoreOptions => ({
  dataDir,
  analysedRows: 200_000,
  clock: SYSTEM_CLOCK,
  random: Math.random,
  runState: memoryRunState(),
  runStatesKept: 1000,
  runStatesStored: 10_000,
  runStateSaveEveryMs: 1000,
  runMappingsKept: 1000,
  listingsKept: LISTINGS_KEPT,
  inbandLeadSeconds: 4,
  runAdsKept: 1000,
  localKeysKept: 4096,
  runsCached: 10_000,
  stitchInspectTimeoutMs: 20_000,
  stitchSpliceTimeoutMs: 10_000,
  breaksInBuffer: BREAKS_IN_BUFFER,
  horizon: HORIZON,
  listedMax: LISTED_MAX,
  templatesKept: TEMPLATES_KEPT,
  datesKept: DATES_KEPT,
  findingsWindowMs: FINDINGS_WINDOW_MS,
  findingsToleranceMs: FINDINGS_TOLERANCE_MS,
  findingsFrozenMs: FINDINGS_FROZEN_MS,
  silencedFindings: [],
  media: {
    assetsDir,
    cacheDir,
    mediaWorkers: 1,
    cacheBytes: 536_870_912,
    concurrentBuilds: 3,
    queuedBuilds: 32,
    requestsPerWorker: 32,
    encodesCached: 1024
  },
  proxy: PROXY_DEFAULTS
})
