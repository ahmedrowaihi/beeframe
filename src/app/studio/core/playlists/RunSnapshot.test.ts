import { expect, it } from "vitest"
import type { StitchClock } from "beeframe/studio/manifest/StitchClock"
import type { StitchTrack } from "beeframe/breaks/Domain"
import type { RunSegments } from "beeframe/studio/manifest/Segments"
import type { DashStitch } from "beeframe/studio/manifest/MpdStitch"
import type { Held } from "beeframe/studio/manifest/Held"
import type { RunSnapshot } from "./RunSnapshot.ts"
import type { AdEntry, Run } from "./Runs.ts"

/** Each way: a field the owned type gains that the snapshot lacks would be lost on a restart, and the other way round. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

it("states every persisted field of a run as the types that own it do", () => {
  const pinned: [
    Same<RunSnapshot["segments"], RunSegments>,
    Same<RunSnapshot["stitched"], Run["stitched"]>,
    Same<NonNullable<RunSnapshot["stitched"]["video"]>, StitchTrack>,
    Same<RunSnapshot["clock"], StitchClock>,
    Same<NonNullable<RunSnapshot["dash"]>, DashStitch>,
    Same<RunSnapshot["ads"] extends ReadonlyMap<string, infer V> ? V : never, AdEntry>,
    Same<RunSnapshot["held"], Held>,
    Same<RunSnapshot["tracks"], Run["tracks"]>,
    Same<RunSnapshot["variants"], Run["variants"]>,
    Same<RunSnapshot["mappings"], Run["mappings"]>,
    Same<RunSnapshot["listed"], Run["listed"]>,
    Same<RunSnapshot["shifts"], Run["shifts"]>
  ] = [true, true, true, true, true, true, true, true, true, true, true, true]
  expect(pinned.every(Boolean)).toBe(true)
})
