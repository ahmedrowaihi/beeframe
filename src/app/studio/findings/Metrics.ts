import type { Metrics, PlayerState, ServedRequest, TimelineEntry } from "beeframe/spec/sessions/Domain"
import { STATE } from "beeframe/spec/sessions/Domain"
import { bitrateOf, entryStateOf, errorCodeOf, isError } from "./Timeline.ts"

const TERMINAL: ReadonlySet<PlayerState> = new Set([STATE.fatal, STATE.ended, STATE.quit])

interface StateSpan {
  readonly state: PlayerState
  readonly start: number
  readonly end: number
  readonly index: number
}

/** @internal */
export function stateSpans(timeline: ReadonlyArray<TimelineEntry>): Array<StateSpan> {
  const spans: Array<StateSpan> = []
  let end = timeline.at(-1)?.at ?? 0
  for (let index = timeline.length - 1; index >= 0; index--) {
    const entry = timeline[index]!
    const state = entry.kind === "player" ? entryStateOf(entry) : null
    if (state === null) continue
    spans.push({ state, start: entry.at, end, index })
    end = entry.at
  }
  return spans.reverse()
}

function faultsStalledOn(
  requests: ReadonlyArray<Pick<ServedRequest, "faults" | "handledMs">>,
  timeline: ReadonlyArray<TimelineEntry>
): number {
  return timeline.filter((entry) => {
    if (entry.kind !== "request") return false
    const served = requests[entry.requestIndex]
    return served !== undefined && served.faults.length > 0 && rebufferedDuring(timeline, entry.at, entry.at + served.handledMs)
  }).length
}

/** An error is a record sent because something failed, or one carrying a code: a fatal state alone names none. */
export function metricsOf(
  requests: ReadonlyArray<Pick<ServedRequest, "faults" | "handledMs">>,
  timeline: ReadonlyArray<TimelineEntry>
): Metrics {
  const spans = stateSpans(timeline)
  const firstPlaying = spans.find((s) => s.state === STATE.playing)
  const before = (state: (typeof spans)[number]["state"]) =>
    firstPlaying === undefined ? undefined : spans.find((s) => s.state === state && s.index < firstPlaying.index)
  const startedAt = before(STATE.starting) ?? before(STATE.preloading)
  const firstRequest = firstPlaying
    ? timeline.find((e, index) => e.kind === "request" && index < firstPlaying.index)
    : undefined
  const startupOf = () => {
    if (!firstPlaying) return null
    if (startedAt) return { ms: firstPlaying.start - startedAt.start, from: "playbackRequest" as const }
    if (firstRequest) return { ms: firstPlaying.start - firstRequest.at, from: "first-request" as const }
    return null
  }
  const startup = startupOf()
  const measured = spans.length > 0

  let playingDuration = 0
  let playbackStallDuration = 0
  let playbackStallCount = 0
  let inSeek = false
  let closed = false
  let previous: PlayerState | null = null
  for (const span of spans) {
    const duration = span.end - span.start
    if (span.state === STATE.playing) {
      playingDuration += duration
      inSeek = false
      closed = false
    } else if (TERMINAL.has(span.state)) {
      closed = true
    } else if (span.state === STATE.seeking) {
      inSeek = true
    } else if (
      span.state === STATE.rebuffering && firstPlaying && span.index > firstPlaying.index && !closed && !inSeek
    ) {
      playbackStallDuration += duration
      if (previous !== STATE.rebuffering) playbackStallCount++
    }
    previous = span.state
  }

  const failureIndex = timeline.findIndex((e) => e.kind === "player" && isError(e.cmcd))
  let failure: "playback" | "startup" | null = null
  if (failureIndex !== -1) failure = firstPlaying && failureIndex > firstPlaying.index ? "playback" : "startup"

  const bitrates = timeline.flatMap((e) => {
    const kbps = e.kind === "player" ? bitrateOf(e.cmcd) : null
    return kbps === null ? [] : [kbps]
  })

  return {
    initialStartupTime: startup?.ms ?? null,
    startupFrom: startup?.from ?? null,
    playbackStallCount: measured ? playbackStallCount : null,
    playbackStallDuration: measured ? playbackStallDuration : null,
    playingDuration: measured ? playingDuration : null,
    rebufferRatio: !measured || playingDuration === 0 ? null : playbackStallDuration / (playbackStallDuration + playingDuration),
    failure,
    renditionSwitches: bitrates.length === 0 ? null : bitrates.filter((kbps, i) => i > 0 && kbps !== bitrates[i - 1]).length,
    faultsStalledOn: measured ? faultsStalledOn(requests, timeline) : null,
    errors: timeline.flatMap((e) =>
      e.kind === "player" && (e.cmcd.e === "e" || errorCodeOf(e.cmcd) !== null)
        ? [{ at: e.at, code: errorCodeOf(e.cmcd) ?? "unspecified" }]
        : []
    )
  }
}

/**
 * Whether the player reported `rebuffering` at any point in `[from, to]`. A state lasts until the next
 * stated one; the last stays open.
 */
export function rebufferedDuring(timeline: ReadonlyArray<TimelineEntry>, from: number, to: number): boolean {
  const spans = stateSpans(timeline)
  return spans.some((s, i) => s.state === STATE.rebuffering && s.start < to && (i === spans.length - 1 ? Infinity : s.end) > from)
}
