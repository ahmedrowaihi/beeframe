import { type Infer, array, describe, literal, nonEmptyArray, nullOr, number, string, struct } from "beeframe/schema/Schema"
import { shareOf } from "./Share.ts"
import { MismatchField, ScenarioSpec, StreamSpec } from "../media/Spec.ts"
import { Detail, Finding, Metrics } from "../sessions/Domain.ts"

const createdAt = describe(number, "Origin clock, epoch ms.")

export const Scenario = struct({
  id: describe(string, "sc_ plus a hash of the spec: the same spec always has the same id."),
  name: string,
  spec: describe(ScenarioSpec, "The posted spec with every default filled in."),
  format: describe(nullOr(literal("hls", "dash")), "The format runs play: a proxied upstream's kind, classified at create, or the only one a generated stream's stitches fit (the other responds 422); null when a generated stream plays both."),
  refused: describe(nullOr(nonEmptyArray(string)), "Why the other format cannot carry the stitches, the reasons its 422 gives; null unless a generated stream plays only one format."),
  clips: describe(array(struct({
    streams: describe(array(StreamSpec), "The generated clips, as built: one per video codec family the upstream carries (avc1, hvc1, av01; others get avc1), or the stitch's own clip. A proxied upstream's clip has the segmentSeconds nearest its median segment that no upstream EXT-X-TARGETDURATION is shorter than."),
    mismatches: describe(array(struct({
      rendition: describe(string, "The upstream media playlist's file name, or the DASH Representation@id."),
      field: MismatchField,
      upstream: string,
      clip: nullOr(string)
    })), "Where the clip differs from what the upstream rendition's decoder was set up for; allowed, and the DISCONTINUITY makes it legal."),
    skipped: describe(array(struct({
      rendition: describe(string, "The upstream media playlist's file name, or the DASH Representation@id."),
      reason: string
    })), "Renditions the breaks leave as upstream sent them: no generated clip is in their codec family (VP9 video; Opus, AC-3 or FLAC audio). Empty when the stitch names its own clip.")
  })), "Per stitch in spec.stitches, resolved at create; empty without stitches."),
  createdAt
})
export type Scenario = Infer<typeof Scenario>

/** One attempt at playing a scenario. Every request under its playback URLs is recorded to it. */
export const Run = struct({
  id: describe(string, "run_ plus 12 random hex digits."),
  scenarioId: string,
  createdAt
})
export type Run = Infer<typeof Run>

export const Playback = describe(struct({
  hls: describe(string, "HLS master playlist for this run."),
  dash: describe(string, "DASH manifest for this run."),
  events: describe(string, "CMCD v2 Event Mode target: POST application/cmcd."),
  watch: describe(string, "Page with this run's timeline, metrics and findings."),
  play: describe(string, "Page that plays this run in shaka with CMCD on.")
}), "Absolute URLs built from the Host the request came in on.")
export type Playback = Infer<typeof Playback>

export const LinkedRun = struct({ ...Run.fields, playback: Playback })
export type LinkedRun = Infer<typeof LinkedRun>

/**
 * A scenario as it is shown, with the one line that carries it. The share string is built from the
 * spec *after* redaction, so pasting a proxy scenario into a message never carries its credentials;
 * the receiver supplies their own.
 */
export const Shown = struct({
  ...Scenario.fields,
  share: describe(string, "The scenario in one line (`cb1.` and Base64url). POST it as `{ \"share\": \"cb1.…\" }` to get the same scenario.")
})
export type Shown = Infer<typeof Shown>

/** A scenario posted as the line another response handed out, instead of its spec. */
export const Shared = struct({
  share: describe(string, "A scenario in one line: `cb1.` and Base64url, as `scenario.share` gives it.")
})
export type Shared = Infer<typeof Shared>

export const Created = struct({ scenario: Shown, run: LinkedRun })

export const RunSummary = struct({ ...LinkedRun.fields, metrics: Metrics, findings: array(Finding) })

export const RunDetail = struct({ run: LinkedRun, scenario: Shown, ...Detail.fields })

const redacted = (scenario: Scenario): Scenario => {
  const { stream } = scenario.spec
  if (stream.kind !== "proxy") return scenario
  const headers = Object.fromEntries(Object.keys(stream.headers).map((name) => [name, "…"]))
  const url = new URL(stream.url)
  url.username = ""
  url.password = ""
  const { hash } = url
  const names = [...url.searchParams.keys()]
  url.search = ""
  url.hash = ""
  const query = names.length === 0 ? "" : `?${names.map((name) => `${encodeURIComponent(name)}=…`).join("&")}`
  return { ...scenario, spec: { ...scenario.spec, stream: { ...stream, url: `${url.href}${query}${hash}`, headers } } }
}

/** What a response shows: redacted, and carrying the line that shares exactly what it shows. */
export const shown = (scenario: Scenario): Shown => {
  const safe = redacted(scenario)
  return { ...safe, share: shareOf(safe.spec) }
}

/** The file a run's stream opens on, by format. */
export const MASTERS = { hls: "master.m3u8", dash: "master.mpd" } as const

/** The playlist format a file's extension names, as a run serves it and its findings read it; `null` for media. */
export const formatOfFile = (file: string): "hls" | "dash" | null => {
  if (file.endsWith(".mpd")) return "dash"
  return file.endsWith(".m3u8") ? "hls" : null
}

/** The path a run's stream serves `file` at; every request under it is recorded to the run. */
export const playPathOf = (runId: string, file: string) => `/play/${runId}/${file}`

/** The path a run's CMCD Event Mode reports are posted to. */
export const eventsPathOf = (runId: string) => `/v1/runs/${runId}/events`

/** The page that shows a scenario and its runs. */
export const scenarioPagePathOf = (scenarioId: string) => `/scenarios/${scenarioId}`

/** The page that watches a run. */
export const watchPathOf = (runId: string) => `/runs/${runId}`

/** The page that plays a run in the harness. */
export const playPagePathOf = (runId: string) => `${watchPathOf(runId)}/play`

const PLAYED = /^\/play\/([^/]+)\/(.*)$/

/** The run and file a path under `playPathOf` names, or `null`. */
export const playedOf = (pathname: string): { readonly runId: string; readonly file: string } | null => {
  const [, runId, file] = PLAYED.exec(pathname) ?? []
  return file === undefined ? null : { runId: runId!, file }
}

const playbackOf = (baseUrl: string, runId: string): Playback => ({
  hls: `${baseUrl}${playPathOf(runId, MASTERS.hls)}`,
  dash: `${baseUrl}${playPathOf(runId, MASTERS.dash)}`,
  events: `${baseUrl}${eventsPathOf(runId)}`,
  watch: `${baseUrl}${watchPathOf(runId)}`,
  play: `${baseUrl}${playPagePathOf(runId)}`
})

export const linked = (baseUrl: string, run: Run): LinkedRun => ({ ...run, playback: playbackOf(baseUrl, run.id) })
