import { breakKeyOf } from "beeframe/spec/sessions/Domain"
import { Bounded } from "beeframe/base/Bounded"
import { type Gen, run, wait } from "beeframe/gen/Gen"
import { array, decode, string } from "beeframe/schema/Schema"
import type { RunState } from "../platform/RunState.ts"
import { createHash } from "node:crypto"
import type { CoreOptions } from "../platform/Options.ts"
import { emptyStitchClock, type Marker, type StitchClock } from "beeframe/studio/manifest/StitchClock"
import { type StitchTrack } from "beeframe/breaks/Domain"
import { type Held, NOTHING_HELD } from "beeframe/studio/manifest/Held"
import type { TrackName } from "beeframe/breaks/Hls"
import type { Placed } from "beeframe/breaks/HlsStitch"
import { emptyRunSegments, noteFile, type RunSegments, withSegments } from "beeframe/studio/manifest/Segments"
import { dashAdOf, type DashStitch, markerOf } from "beeframe/studio/manifest/MpdStitch"
import { bundleFileOf } from "beeframe/studio/livesim/Bundle"
import { type RunSnapshot, snapshotFrom, snapshotText } from "./RunSnapshot.ts"
import { escapes, listedAs, type Listing, listingsWith, type Local, localOf, localPartsOf, type Mapping, withDirectives } from "beeframe/studio/manifest/Links"

const SAVED = "~saved"

interface Variant {
  readonly height: number | null
  readonly codecs: string | null
}

export interface AdEntry {
  readonly placed: Placed
  readonly marker: Marker
}

export interface Run {
  readonly segments: RunSegments
  /** The tracks each media playlist of a master carries, by URL without query. */
  readonly tracks: ReadonlyMap<string, ReadonlyArray<TrackName>>
  readonly variants: ReadonlyMap<string, Variant>
  readonly mappings: ReadonlyMap<string, Mapping>
  /** Each playlist's latest listings, newest first, by URL without query. */
  readonly listed: ReadonlyMap<string, ReadonlyArray<Listing>>
  /** EXT-X-MEDIA-SEQUENCE minus upstream's, by playlist URL without query. */
  readonly shifts: ReadonlyMap<string, number>
  readonly stitched: Partial<Record<TrackName, StitchTrack>>
  readonly clock: StitchClock
  readonly dash: DashStitch | null
  readonly ads: ReadonlyMap<string, AdEntry>
  /** By playlist key and break. */
  readonly splices: ReadonlyMap<string, SpliceAnchor>
  /** The break plan entries already handed out, by `<break> <track>`. */
  readonly planned: ReadonlyMap<string, string>
  readonly held: Held
}

export interface RunDelta {
  readonly segments?: RunSegments | undefined
  readonly tracks?: Run["tracks"] | undefined
  readonly variants?: Run["variants"] | undefined
  readonly mappings?: Run["mappings"] | undefined
  readonly listing?: { readonly key: string; readonly listing: Listing } | undefined
  readonly shift?: { readonly key: string; readonly by: number } | undefined
  readonly held?: Held | undefined
  readonly stitched?: Run["stitched"] | undefined
  readonly clock?: StitchClock | undefined
  readonly dash?: DashStitch | undefined
  readonly ads?: Run["ads"] | undefined
  readonly planned?: ReadonlyArray<Marker> | undefined
  /** `null` forgets the anchor, so the next slot requested sets it again. */
  readonly splice?: readonly [key: string, anchor: SpliceAnchor | null] | undefined
}

/** Where a break's ad slots continue upstream's timestamps from: the segment its first requested slot replaces. */
export interface SpliceAnchor {
  readonly segment: URL
  readonly init: URL
  readonly range: string | null
  /** Upstream seconds before that slot since the break began. */
  readonly offset: number
}

interface Upstreamed {
  readonly url: URL
  readonly playlist: boolean
}

export interface Located extends Upstreamed {
  /** The listed path, in upstream's bytes: a segment's identity whatever encoding the player requested it in. */
  readonly path: string
}

type ListedAd =
  | ({ readonly kind: "hls"; readonly path: string } & AdEntry)
  | { readonly kind: "dash"; readonly path: string; readonly stitch: number; readonly stream: number; readonly clip: string; readonly file: string; readonly marker: Marker }

interface Working extends Run {
  segments: RunSegments
  readonly tracks: Map<string, ReadonlyArray<TrackName>>
  readonly variants: Map<string, Variant>
  readonly mappings: Map<string, Mapping>
  readonly listed: Map<string, ReadonlyArray<Listing>>
  readonly shifts: Map<string, number>
  stitched: Run["stitched"]
  clock: StitchClock
  dash: DashStitch | null
  readonly ads: Map<string, AdEntry>
  readonly splices: Map<string, SpliceAnchor>
  readonly planned: Map<string, string>
  held: Held
}

const NO_SEGMENTS = emptyRunSegments().segments

const snapshotOf = (run: Working): RunSnapshot => ({
  segments: run.segments,
  tracks: new Map(run.tracks),
  variants: new Map(run.variants),
  mappings: new Map(run.mappings),
  listed: new Map(run.listed),
  shifts: new Map(run.shifts),
  stitched: run.stitched,
  clock: run.clock,
  dash: run.dash,
  ads: new Map(run.ads),
  held: run.held
})

const boundedOf = <V>(capacity: number, entries: Iterable<readonly [string, V]>) => {
  const bounded = new Bounded<string, V>({ capacity })
  for (const [key, value] of entries) bounded.set(key, value)
  return bounded
}

const workingOf = (snapshot: RunSnapshot, { runAdsKept, runMappingsKept }: CoreOptions): Working => ({
  ...snapshot,
  tracks: new Map(snapshot.tracks),
  variants: new Map(snapshot.variants),
  mappings: boundedOf(runMappingsKept, snapshot.mappings),
  listed: new Map(snapshot.listed),
  shifts: new Map(snapshot.shifts),
  ads: boundedOf(runAdsKept, snapshot.ads),
  splices: boundedOf(runAdsKept, []),
  planned: boundedOf(runAdsKept, [])
})

const emptyRun = (config: CoreOptions): Working => workingOf({
  segments: emptyRunSegments(),
  tracks: new Map(),
  variants: new Map(),
  mappings: new Map(),
  listed: new Map(),
  shifts: new Map(),
  stitched: {},
  clock: emptyStitchClock(),
  dash: null,
  ads: new Map(),
  held: NOTHING_HELD
}, config)

const upstreamOf = (run: Run, local: string): Upstreamed | null => {
  const parts = localPartsOf(local)
  if (parts === null) return null
  const mapping = run.mappings.get(parts.key)
  if (mapping === undefined || escapes(parts.tail)) return null
  const url = URL.parse(`./${parts.tail}`, mapping.base)
  return url === null || !url.href.startsWith(mapping.base) ? null : { url, playlist: mapping.playlist }
}

const applied = (run: Working, delta: RunDelta, { listingsKept }: CoreOptions) => {
  if (delta.segments !== undefined) run.segments = delta.segments
  for (const [url, tracks] of delta.tracks ?? []) run.tracks.set(url, tracks)
  for (const [url, variant] of delta.variants ?? []) run.variants.set(url, variant)
  for (const [key, mapping] of delta.mappings ?? []) if (!run.mappings.has(key)) run.mappings.set(key, mapping)
  if (delta.listing !== undefined) run.listed.set(delta.listing.key, listingsWith(run.listed.get(delta.listing.key) ?? [], delta.listing.listing, listingsKept))
  if (delta.shift !== undefined) run.shifts.set(delta.shift.key, delta.shift.by)
  if (delta.held !== undefined) run.held = delta.held
  if (delta.stitched !== undefined) run.stitched = { ...run.stitched, ...delta.stitched }
  if (delta.clock !== undefined) run.clock = delta.clock
  if (delta.dash !== undefined) run.dash = delta.dash
  for (const [path, ad] of delta.ads ?? []) run.ads.set(path, ad)
  for (const marker of delta.planned ?? []) run.planned.set(breakKeyOf(marker), `${marker.from} ${marker.to}`)
  const [spliced, anchor] = delta.splice ?? []
  if (spliced !== undefined && anchor === null) run.splices.delete(spliced)
  else if (spliced !== undefined && anchor !== undefined && anchor !== null && !run.splices.has(spliced)) run.splices.set(spliced, anchor)
}

interface Memory {
  readonly runs: Bounded<string, Working>
  readonly keys: Map<string, string>
  readonly dirty: Set<string>
  /** Snapshots of changed runs evicted before they were saved. */
  readonly unsaved: Map<string, RunSnapshot>
  /** Runs with a stored snapshot, least recently saved or evicted first. */
  readonly saved: Set<string>
  readonly config: CoreOptions
}

const renewed = (saved: Set<string>, runId: string) => {
  saved.delete(runId)
  saved.add(runId)
}

const installed = ({ runs }: Memory, runId: string, run: Working) => {
  runs.set(runId, run)
  return run
}

const stateOf = (memory: Memory, runId: string): Working => memory.runs.get(runId) ?? installed(memory, runId, emptyRun(memory.config))

const keyOf = ({ config, keys }: Memory, named: string) => {
  let key = keys.get(named)
  if (key === undefined) {
    if (keys.size >= config.localKeysKept) keys.clear()
    key = createHash("sha256").update(named).digest("hex").slice(0, 10)
    keys.set(named, key)
  }
  return key
}

const locateIn = (memory: Memory, runId: string, path: string): Located | null => {
  const run = memory.runs.get(runId)
  const listed = run === undefined ? null : listedAs(run.listed, path)
  const found = run === undefined || listed === null ? null : upstreamOf(run, withDirectives(listed, path))
  return found === null ? null : { ...found, path: listed! }
}

const recordIn = (memory: Memory, runId: string, file: string) => {
  const run = memory.runs.get(runId)
  const noted = run === undefined ? null : noteFile(run.segments, file)
  if (run === undefined || noted === null || run.segments.segments[noted.track].get(noted.n)?.includes(file)) return
  run.segments = withSegments(run.segments, { noted: [noted] }, memory.config.horizon)
}

const adIn = (memory: Memory, runId: string, path: string): ListedAd | null => {
  const run = memory.runs.get(runId)
  const listed = run === undefined ? null : listedAs(run.listed, path)
  if (run === undefined || listed === null) return null
  const ad = dashAdOf(listed)
  const named = ad === null ? undefined : bundleFileOf(ad.file)
  const clip = named === undefined || named.kind === "playlist" ? undefined : named.rendition
  const found = run.dash?.breaks.find((each) => each.id === ad?.breakId)
  const track = found?.tracks.get(`${ad?.stream}/${clip}`)
  if (found !== undefined && track !== undefined) {
    return { kind: "dash", path: listed, stitch: found.stitch, stream: ad!.stream, clip: clip!, file: ad!.file, marker: markerOf(found, track) }
  }
  const hls = run.ads.get(listed)
  return hls === undefined ? null : { kind: "hls", path: listed, ...hls }
}

const droppedFrom = ({ config, runs, saved }: Memory) => {
  const dropped: Array<string> = []
  const kept: Array<string> = []
  for (const runId of saved) {
    if (saved.size - dropped.length <= config.runStatesKept * 10) break
    if (runs.has(runId)) kept.push(runId)
    else dropped.push(runId)
  }
  for (const runId of dropped) saved.delete(runId)
  for (const runId of kept) renewed(saved, runId)
  return dropped
}

const SAVED_IDS = array(string)

/** The index of saved runs, which this instance wrote: anything else in its place is a store broken under it. */
const savedIdsOf = (text: string | undefined): ReadonlyArray<string> => {
  if (text === undefined) return []
  const ids = decode(SAVED_IDS, JSON.parse(text))
  if (!ids.ok) throw new Error(`The run state index ${SAVED} is not a list of run ids: ${ids.error.message}`)
  return ids.value
}

const warned = (message: string) => (cause: unknown) => console.warn(message, cause)

const savedTo = async (memory: Memory, store: RunState) => {
  const snapshots = [...memory.unsaved, ...[...memory.dirty].flatMap((runId) => [[runId, snapshotOf(memory.runs.get(runId)!)] as const])]
  memory.dirty.clear()
  memory.unsaved.clear()
  for (const [runId] of snapshots) renewed(memory.saved, runId)
  const dropped = droppedFrom(memory)
  for (const [runId, snapshot] of snapshots) await store.set(runId, snapshotText(snapshot)).catch(warned("Saving a run's state failed; memory keeps it"))
  for (const runId of dropped) await store.remove(runId).catch(warned("Removing a run's state failed"))
  await store.set(SAVED, JSON.stringify([...memory.saved])).catch(warned("Saving the run state index failed"))
}

/**
 * One run in memory, with every read and write of it, reachable only by awaiting `Runs.loaded`: read unloaded, an
 * evicted run would read as one that never listed anything, and the next save would write that blank over it.
 */
export interface LoadedRun {
  /** The run's state. A method, not a snapshot: `apply` mutates, and a caller reads after writing. */
  state(): Run
  apply(delta: RunDelta): void
  /** `path` follows `/play/<runId>/`; `null` unless one of the run's served playlists listed it. The URL keeps the listing's query bytes. */
  locate(path: string): Located | null
  /** The upstream URL a local path maps to, listed or not. */
  mapped(local: string): Upstreamed | null
  /** Numbers a file a DASH template names ahead of the last MPD. */
  record(file: string): void
  segments(): RunSegments["segments"]
  /** An ad init or slot one of the run's stitched playlists listed. */
  ad(path: string): ListedAd | null
}

/**
 * Each run's working set, least recently used evicted first. A changed run is saved within `runStateSaveEveryMs` and at
 * close, one save at a time so a run is never restored from the older of two overlapping snapshots; one missing from
 * memory is loaded back. A `LoadedRun` is bound to the id, so a read after an eviction reinstalls the run.
 */
export interface Runs {
  /** Brings the run into memory and hands back every read and write of it. */
  loaded(runId: string): Gen<LoadedRun>
  /** Keyed naming, which reads no run state and so needs no load. */
  localOf(runId: string): (url: URL, playlist: boolean) => Local
  /** Saves what changed and stops saving. */
  close(): Promise<void>
}

export const runsOf = (config: CoreOptions): Runs => {
  const store = config.runState
  const dirty = new Set<string>()
  const unsaved = new Map<string, RunSnapshot>()
  const saved = new Set<string>()
  const runs = new Bounded<string, Working>({
    capacity: config.runStatesKept,
    evicted: (oldest, evicted) => {
      if (dirty.delete(oldest)) unsaved.set(oldest, snapshotOf(evicted))
      else if (saved.has(oldest)) renewed(saved, oldest)
    }
  })
  const memory: Memory = { runs, keys: new Map(), dirty, unsaved, saved, config }
  const index = store.get(SAVED).then((text) => {
    for (const id of savedIdsOf(text)) memory.saved.add(id)
  })
  index.catch(() => {})
  let saving = Promise.resolve()
  const save = () => {
    saving = saving.then(() => index.then(() => savedTo(memory, store), warned("The run state index could not be read; nothing is saved over it")))
    return saving
  }
  let timer: AbortController | undefined
  const changed = (runId: string) => {
    memory.dirty.add(runId)
    if (timer !== undefined) return
    const waiting = new AbortController()
    timer = waiting
    run(config.clock.sleep(config.runStateSaveEveryMs), waiting.signal).then(() => {
      timer = undefined
      return save()
    }, () => {})
  }

  function* loadedFrom(runId: string): Gen<void> {
    yield* wait(index)
    const pending = memory.unsaved.get(runId)
    const stored = pending ?? (yield* wait(store.get(runId).then((text) => (text === undefined ? undefined : snapshotFrom(text)))))
    if (stored === undefined || memory.runs.has(runId)) return
    memory.unsaved.delete(runId)
    renewed(memory.saved, runId)
    installed(memory, runId, workingOf(stored, config))
    if (pending !== undefined) changed(runId)
  }

  const boundTo = (runId: string): LoadedRun => ({
    state: () => stateOf(memory, runId),
    apply: (delta) => {
      applied(stateOf(memory, runId), delta, config)
      const { planned: _planned, splice: _splice, ...persisted } = delta
      if (Object.values(persisted).some((value) => value !== undefined)) changed(runId)
    },
    locate: (path) => locateIn(memory, runId, path),
    mapped: (local) => {
      const run = memory.runs.get(runId)
      return run === undefined ? null : upstreamOf(run, local)
    },
    record: (file) => recordIn(memory, runId, file),
    segments: () => memory.runs.get(runId)?.segments.segments ?? NO_SEGMENTS,
    ad: (path) => adIn(memory, runId, path)
  })

  return {
    *loaded(runId) {
      if (!memory.runs.has(runId)) yield* loadedFrom(runId)
      return boundTo(runId)
    },
    localOf: (runId) => (url, playlist) => localOf(url, playlist, (named) => keyOf(memory, `${runId} ${named}`)),
    close: async () => {
      timer?.abort()
      timer = undefined
      await save()
    }
  }
}

