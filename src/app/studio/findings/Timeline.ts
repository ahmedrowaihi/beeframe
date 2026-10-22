import { isNumber, isRecord, isText } from "beeframe/base/Json"
import { recordsOf } from "beeframe/cmcd"
import type { CmcdData, PlayerReport, PlayerState, Recording, ServedRequest, TimelineEntry } from "beeframe/spec/sessions/Domain"
import { STATE } from "beeframe/spec/sessions/Domain"

/** An Event Mode body's reports, one per record that parses; the route has already refused any other content type. */
export function reportsFromEventBody(body: string, receivedAt: number): Array<PlayerReport> {
  return recordsOf(body).map((data) => ({ receivedAt, data }))
}

type Json = CmcdData[string]

/** A `Map`, not an object: `toString` is a key of every object and would read as if it were a state. */
const STATES = new Map<string, PlayerState>(Object.values(STATE).map((token) => [token, token]))

/** The `sta` a record states, or `null` where it states none, or one no version of CMCD defines. */
export function stateOf(data: CmcdData | null | undefined): PlayerState | null {
  const token = data?.sta
  return isText(token) ? STATES.get(token) ?? null : null
}

function numberOf(value: Json | undefined): number | null {
  if (isNumber(value)) return value
  if (isRecord(value) && isNumber(value.value)) return value.value
  return null
}

function numbersOf(value: Json | undefined): Array<number> {
  return (Array.isArray(value) ? value : [value]).map(numberOf).filter((each) => each !== null)
}

/** Not CMCD: v2 carries a dropped-frames key but no decoded-frame total, and a frozen picture drops nothing. Cumulative `totalVideoFrames`. */
export const FRAMES_KEY = "com.beeframe-frames"

/** Cumulative `droppedVideoFrames`, beside `FRAMES_KEY`. */
export const DROPPED_KEY = "com.beeframe-dropped"

/** The player's cumulative decoded-frame count, or `null` where the report carries none: a player that never sent one is unknown, not frozen. */
export function framesOf(data: CmcdData | null | undefined): number | null {
  return numberOf(data?.[FRAMES_KEY])
}

/** @internal `bl` across inner-list items takes the minimum: playback stalls when the shortest buffer runs out. */
export function bufferLengthMs(data: CmcdData | null): number | null {
  const values = numbersOf(data?.bl)
  return values.length > 0 ? Math.min(...values) : null
}

/** @internal */
export function objectDurationMs(data: CmcdData | null): number | null {
  const values = numbersOf(data?.d)
  return values.length > 0 ? Math.max(...values) : null
}

function isVideoItem(item: Json | undefined): boolean {
  return isRecord(item) && isRecord(item.params) && item.params.v === true
}

/** The video rendition's rate where the player states one per track, else whatever it stated. */
export function bitrateOf(data: CmcdData | null | undefined): number | null {
  const br = data?.br
  if (br === undefined) return null
  if (!Array.isArray(br)) return numberOf(br)
  return numberOf(br.find(isVideoItem) ?? br[0])
}

export function errorCodeOf(data: CmcdData | null | undefined): string | null {
  const ec = data?.ec
  const code = Array.isArray(ec) ? ec[0] : ec
  if (isText(code)) return code
  if (isNumber(code)) return String(code)
  return null
}

/** The state an entry holds: what the player stated, or what the origin concluded from `su`. */
export const entryStateOf = (entry: { readonly cmcd?: CmcdData; readonly inferred?: PlayerState }): PlayerState | null =>
  stateOf(entry.cmcd) ?? entry.inferred ?? null

/** A record the player sent because something failed, whether by event type or by a fatal state. */
export function isError(data: CmcdData | null | undefined): boolean {
  return data?.e === "e" || stateOf(data) === STATE.fatal
}

/**
 * CMCD v2 carries `sta` in request mode too, so a player that posts no events still states its play state. Only changes are
 * kept, and none of a run that never reached `playing`: a startup marker says a run began, not that anything was measured.
 */
function statesFromRequests(requests: ReadonlyArray<ServedRequest>): Array<TimelineEntry> {
  const starvation = requests.some((request) => request.cmcd?.su !== undefined)
  const entries: Array<TimelineEntry> = []
  let previous: PlayerState | null = null
  let played = false
  for (const request of requests) {
    const whenStarved = played ? STATE.rebuffering : STATE.starting
    const starved = request.cmcd?.su === true ? whenStarved : STATE.playing
    const stated = stateOf(request.cmcd)
    const state = stated ?? (starvation ? starved : null)
    if (state === null) continue
    if (state === STATE.playing) played = true
    if (state === previous) continue
    entries.push(
      stated === null
        ? { kind: "player", at: request.at, cmcd: request.cmcd ?? {}, inferred: state }
        : { kind: "player", at: request.at, cmcd: request.cmcd ?? {} }
    )
    previous = state
  }
  return played ? entries : []
}

function deviceTsOf(report: PlayerReport): number | null {
  return isNumber(report.data.ts) ? report.data.ts : null
}

/**
 * Device clock offset is the minimum `receivedAt - ts`: delivery delay is never negative. Event Mode is preferred
 * where sent; requests are read only when no play state was reported, so no stall counts twice.
 */
export function timelineOf(recording: Recording): Array<TimelineEntry> {
  let offset = Infinity
  for (const report of recording.reports) {
    const ts = deviceTsOf(report)
    if (ts !== null) offset = Math.min(offset, report.receivedAt - ts)
  }
  if (offset === Infinity) offset = 0
  const entries: Array<TimelineEntry> = recording.requests.map((request, requestIndex) => ({
    kind: "request",
    at: request.at,
    requestIndex
  }))
  for (const report of recording.reports) {
    const ts = deviceTsOf(report)
    entries.push({ kind: "player", at: ts === null ? report.receivedAt : ts + offset, cmcd: report.data })
  }
  if (!entries.some((entry) => entry.kind === "player" && stateOf(entry.cmcd) !== null)) {
    entries.push(...statesFromRequests(recording.requests))
  }
  return entries.sort((a, b) => a.at - b.at)
}
