import { type Json } from "beeframe/base/Json"
import { array, decode, json, string, struct } from "beeframe/schema/Schema"
import type { Marker, StitchClock } from "beeframe/studio/manifest/StitchClock"
import type { StitchTrack } from "beeframe/breaks/Domain"
import type { TrackName } from "beeframe/breaks/Hls"
import type { Placed } from "beeframe/breaks/HlsStitch"
import type { DashStitch } from "beeframe/studio/manifest/MpdStitch"
import type { Listing, Mapping } from "beeframe/studio/manifest/Links"
import type { Held } from "beeframe/studio/manifest/Held"
import type { RunSegments } from "beeframe/studio/manifest/Segments"

/** What a restart would otherwise lose from a run's working set; the break plan and splice times are rebuilt. */
export interface RunSnapshot {
  readonly segments: RunSegments
  readonly tracks: ReadonlyMap<string, ReadonlyArray<TrackName>>
  readonly variants: ReadonlyMap<string, { readonly height: number | null; readonly codecs: string | null }>
  readonly mappings: ReadonlyMap<string, Mapping>
  readonly listed: ReadonlyMap<string, ReadonlyArray<Listing>>
  readonly shifts: ReadonlyMap<string, number>
  readonly stitched: Partial<Record<TrackName, StitchTrack>>
  readonly clock: StitchClock
  readonly dash: DashStitch | null
  readonly ads: ReadonlyMap<string, { readonly placed: Placed; readonly marker: Marker }>
  readonly held: Held
}

const MAP = "~map"
const REGEXP = "~regexp"

type Written = Json | ReadonlyMap<Json, Written> | RegExp

const MAPPED = struct({ [MAP]: array(array(json)) })
const PATTERN = struct({ [REGEXP]: string })

export const snapshotText = (snapshot: RunSnapshot): string =>
  JSON.stringify(snapshot, (_, value: Written) => {
    if (value instanceof Map) return { [MAP]: [...value] }
    if (value instanceof RegExp) return { [REGEXP]: value.source }
    return value
  })

const FIELDS = ["segments", "tracks", "variants", "mappings", "listed", "shifts", "stitched", "clock", "dash", "ads", "held"] as const

/** The snapshot `snapshotText` wrote; text missing a field is a store broken under this instance, and throws. */
export const snapshotFrom = (text: string): RunSnapshot => {
  const parsed: Written | RunSnapshot = JSON.parse(text, (_, value: Json) => {
    const mapped = decode(MAPPED, value)
    if (mapped.ok) return new Map(mapped.value[MAP].map(([key, entry]) => [key, entry]))
    const pattern = decode(PATTERN, value)
    return pattern.ok ? new RegExp(pattern.value[REGEXP]) : value
  })
  const missing = FIELDS.filter((field) => !(parsed instanceof Object) || !Object.hasOwn(parsed, field))
  if (missing.length > 0) throw new Error(`A saved run state lacks ${missing.join(", ")}`)
  // SAFETY: only snapshotText writes a run's state, from a RunSnapshot, and every field it writes is present
  return parsed as RunSnapshot
}
