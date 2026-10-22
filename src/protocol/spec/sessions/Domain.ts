import { type Infer, array, boolean, describe, int, json, literal, nullOr, number, optional, record, string, struct, union } from "beeframe/schema/Schema"
import { Fault, Track } from "../media/Spec.ts"

const originMs = (description: string) => describe(number, description)

/** Plain JSON: a parameterised inner-list item is `{ value, params }`. */
export const CmcdData = describe(record(string, json), "Decoded CMCD keys, e.g. { bl: 3200, br: 1500, sta: \"p\" }.")
export type CmcdData = Infer<typeof CmcdData>

/** One response the origin sent for a run, recorded at the origin. */
export const ServedRequest = struct({
  at: originMs("Origin clock, epoch ms, when the request arrived."),
  handledMs: describe(number, "Milliseconds until the response started; body transfer is excluded."),
  method: string,
  file: describe(string, "Path under /play/<runId>/."),
  status: number,
  bytes: describe(nullOr(number), "Body bytes, or null when sent without a known length."),
  range: describe(nullOr(string), "The Range header as sent, or null."),
  faults: describe(array(Fault), "Every fault that shaped this response; empty for none."),
  segment: describe(record(Track, int), "The media segment number the response belongs to, by track, e.g. { video: 4 }; empty for playlists and init segments."),
  cmcd: describe(nullOr(CmcdData), "Request-mode CMCD from the query string or headers, or null."),
  upstreamMs: describe(nullOr(number), "Proxied: milliseconds from the upstream request to its response headers; null when served from the playlist cache or not fetched."),
  upstreamStatus: describe(nullOr(number), "Proxied: the status upstream responded with, which differs from `status` when a fault replaced it; null when nothing was fetched."),
  targetDuration: describe(nullOr(number), "Proxied or stitched media playlists: EXT-X-TARGETDURATION of the copy served, in seconds; null otherwise."),
  blocking: describe(boolean, "A blocking playlist reload: the request carried _HLS_msn (RFC 8216bis 6.2.5.2)."),
  ended: describe(boolean, "A generated live stream's playlist served after live.duration ended it: EXT-X-ENDLIST, or an MPD without @minimumUpdatePeriod."),
  cut: describe(nullOr(string), "Why the body ended before it was whole, such as upstream sending nothing for 30 s; null otherwise."),
  stitch: describe(nullOr(struct({
    break: describe(string, "`<stitch index>.<k>`: break k of the scenario's stitch, as in its DATERANGE ID cb-<break>."),
    track: Track,
    from: describe(nullOr(int), "The first segment number the break replaces; null while a DASH ad Period's first segment is not yet due."),
    to: describe(nullOr(int), "The segment number upstream returns at; null while the break is still being listed.")
  })), "The ad break a clip init or slot belongs to, or the latest one a media playlist listed; null otherwise.")
})
export type ServedRequest = Infer<typeof ServedRequest>

/** One CMCD v2 Event Mode record the player posted. */
export const PlayerReport = struct({
  receivedAt: originMs("Origin clock, epoch ms, when the report arrived."),
  data: describe(CmcdData, "The decoded record. Its `ts` is the device clock, not the origin's.")
})
export type PlayerReport = Infer<typeof PlayerReport>

/** The CMCD v2 `sta` token as the player sent it, not renamed: one vocabulary, no glossary. */
export const PlayerState = describe(literal("s", "p", "k", "r", "a", "w", "e", "f", "q", "d")
  , "CMCD v2 `sta`: s starting, p playing, k seeking, r rebuffering, a paused, w waiting, e ended, f fatal, q quit, d preloading.")
export type PlayerState = Infer<typeof PlayerState>

/** The `sta` tokens by what they mean, so code reads as the spec does without renaming the data. */
export const STATE = {
  starting: "s",
  playing: "p",
  seeking: "k",
  rebuffering: "r",
  paused: "a",
  waiting: "w",
  ended: "e",
  fatal: "f",
  quit: "q",
  preloading: "d"
} as const satisfies Record<string, PlayerState>

const at = originMs("Origin clock, epoch ms. Player entries are shifted from device `ts` by the smallest receivedAt − ts.")

/**
 * One thing the run recorded, on the origin's clock: a request served, or a record the player stated.
 * A player entry holds the CMCD as it arrived, from an Event Mode body or from a request.
 */
export const TimelineEntry = union([
  struct({
    kind: literal("player"),
    at,
    cmcd: describe(CmcdData, "The player's record: CMCD keys as sent, never a reading of them."),
    inferred: optional(describe(PlayerState, "A state the origin concluded from a request's `su` rather than one the player stated. Absent where `cmcd.sta` says it."))
  }),
  struct({
    kind: literal("request"),
    at,
    requestIndex: describe(int, "Position of the request in `requests`.")
  })
])
export type TimelineEntry = Infer<typeof TimelineEntry>

/** Where one of a run's ad breaks sits in a track, as the origin planned it. */
export const BreakPlan = struct({
  break: describe(string, "`<stitch index>.<k>`, as in ServedRequest.stitch."),
  track: Track,
  from: describe(nullOr(int), "The first segment number the break replaces; null until numbered."),
  to: describe(nullOr(int), "The segment number upstream returns at; null until the return is listed.")
})
export type BreakPlan = Infer<typeof BreakPlan>

/** One key per break and track, which is what a plan is kept and looked up by. */
export const breakKeyOf = ({ break: id, track }: Pick<BreakPlan, "break" | "track">) => `${id} ${track}`

export const Recording = struct({
  requests: array(ServedRequest),
  reports: array(PlayerReport),
  breaks: describe(array(BreakPlan), "The run's ad breaks per track; findings read returns from here.")
})
export type Recording = Infer<typeof Recording>

const notMeasured = (description: string) =>
  describe(nullOr(number), `${description} null when not measured, never zero.`)

/**
 * A run's session, measured as CTA-2066 defines it, from the CMCD v2 `sta` states its events arrive as:
 * `s`/`d` request, `p` start, `r` stall, `a` pause, `e` finish, `f` fail. `null` is not measured, never
 * zero; `watchedTime` and `bitsPlayed` are left out, since a fault run does not measure what a viewer watched.
 */
export const Metrics = struct({
  initialStartupTime: notMeasured("Milliseconds between the first playbackRequest and the first playbackStart, from the point named by startupFrom."),
  startupFrom: describe(nullOr(literal("playbackRequest", "first-request")), "playbackRequest: as CTA-2066 defines it, from the player's own first starting/preloading state. first-request: our fallback for a player that reported none, from the first request the origin recorded."),
  playbackStallCount: notMeasured("playbackStall events: the media unintentionally stopped. Startup and a seek's buffering are not stalls (CTA-2066), nor is buffering after a failure."),
  playbackStallDuration: notMeasured("Milliseconds summed from each playbackStall to the next playbackStart, playbackPause or the session's end."),
  playingDuration: notMeasured("Milliseconds in playbackStart, which is not CTA-2066's watchedTime: that runs from playbackRequest and so counts the stalls too."),
  rebufferRatio: notMeasured("playbackStallDuration / (playbackStallDuration + playingDuration): CTA-2066's Continuity group, which defines no session-level metric of its own."),
  failure: describe(nullOr(literal("startup", "playback")), "CTA-2066 playbackFailed, and which side of the first playbackStart it fell: startup before it, playback after."),
  renditionSwitches: notMeasured("renditionUpdate events whose video bitrate differs from the one before."),
  faultsStalledOn: notMeasured(
    "Faulted responses the player was rebuffering through, counted once each. A run reports that it stalled and that a fault fired; this is the one number that says they were the same moment."
  ),
  errors: array(struct({ at, code: string }))
})
export type Metrics = Infer<typeof Metrics>

/** Where the player's account and the origin's record disagree. */
export const Finding = struct({
  rule: describe(literal(
    "playing-without-segments",
    "fault-without-reaction",
    "fault-never-fired",
    "error-without-delivery-cause",
    "gap-segment-requested",
    "dropped-segment-requested",
    "stale-playlist-reload",
    "reload-after-endlist",
    "stitch-init-not-requested",
    "stitch-slots-skipped",
    "stitch-return-not-requested",
    "frozen-picture"
  ), "The rule the run broke."),
  at,
  claimed: describe(string, "What the player reported or requested."),
  observed: describe(string, "What the origin recorded.")
})
export type Finding = Infer<typeof Finding>

export const Detail = struct({
  ...Recording.fields,
  timeline: describe(array(TimelineEntry), "Requests and reports on one clock, in order. A request entry points into `requests` by `requestIndex`."),
  metrics: Metrics,
  findings: array(Finding)
})
export type Detail = Infer<typeof Detail>
