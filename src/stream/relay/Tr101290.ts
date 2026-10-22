import { concat, crc32 } from "beeframe/base/Bytes"
import { CAT_PID, CAT_TABLE, ccOf, hasPayload, hasTransportError, isScrambled, marksDiscontinuity, NULL_PID, PCR_HZ, PCR_WRAP, PAT_PID, payloadAt, pcrOf, pcrPidsOf, pesTimesOf, pidOf, PMT_TABLE, type ElementaryStream, pesReaderOf, type Program, readSection, SDT_PID, type Service, sectionAt, sectionReaderOf, startsUnit, SYNC, type Tables, tablesOf, TS_PACKET_BYTES } from "beeframe/ts"
import { FACT_CODECS, frameRateOf, type StreamFacts, streamFactsOf } from "beeframe/ts/Elementary"

/** TR 101 290 1.1 to 1.6: how many of each first priority error an input showed. */
export interface FirstPriorityErrors {
  readonly tsSyncLoss: number
  readonly syncByteError: number
  readonly patError: number
  readonly continuityCountError: number
  readonly pmtError: number
  readonly pidError: number
}

/** TR 101 290 2.1 to 2.6: how many of each second priority error an input showed, PCR_error as its halves 2.3a and 2.3b. */
export interface SecondPriorityErrors {
  readonly transportError: number
  readonly crcError: number
  readonly pcrRepetitionError: number
  readonly pcrDiscontinuityIndicatorError: number
  readonly pcrAccuracyError: number
  readonly ptsError: number
  readonly catError: number
}

export type TransportStreamErrors = FirstPriorityErrors & SecondPriorityErrors

/** A program as an input carries it: its PMT, its SDT service (`undefined` before an SDT names it) and each stream's facts (`undefined` before its bytes have stated them). */
export interface SourceProgram extends Omit<Program, "streams"> {
  readonly streams: ReadonlyArray<ElementaryStream & { readonly facts: StreamFacts | undefined }>
  readonly service: Service | undefined
}

export interface InputStatus {
  /** Since the last status. */
  readonly errors: TransportStreamErrors
  /** Each program as its PMT last stated it, its service as the SDT names it, and each stream's facts as its own bytes state them. */
  readonly programs: ReadonlyArray<SourceProgram>
  /** The PAT's transport_stream_id, or `undefined` before a PAT. */
  readonly transportStreamId: number | undefined
  /** The transport stream's rate over the period, every packet counted. */
  readonly bitsPerSecond: number
  readonly seconds: number
}

/** TR 101 290 1.3 and 1.5: a PAT, and each PMT, at least every 0.5 s. */
const TABLE_INTERVAL_MS = 500

/** TR 101 290 1.6 leaves how long a PID a PMT lists may be absent to the user: 5 s, as analysers default to. */
export const PID_ERROR_SECONDS = 5

/** TR 101 290 2.3a, 2.3b and 2.4, in 27 MHz ticks, and 2.5. */
const PCR_REPETITION_TICKS = 0.04 * PCR_HZ
const PCR_DISCONTINUITY_TICKS = 0.1 * PCR_HZ
const PCR_ACCURACY_TICKS = 500e-9 * PCR_HZ
/** A change between two PCR intervals' rates beyond which the stream is variable-rate: far past any PCR inaccuracy, far short of a variable-rate muxer's swings. */
const VARIABLE_RATE = 0.001
const PTS_INTERVAL_MS = 700

/** TR 101 290 2.2: the PIDs whose sections' CRCs are checked, besides each PMT's: PAT, CAT, NIT, SDT and BAT, EIT, TOT. */
const CRC_PIDS = new Set([PAT_PID, CAT_PID, 0x10, SDT_PID, 0x12, 0x14])
/** The TOT carries a CRC with `section_syntax_indicator` clear; every other section without it, the TDT's, carries none. */
const TOT_TABLE = 0x73
/** The codecs, as `beeframe/ts`'s `codecOf` names them, whose PES TR 101 290 2.5 expects a PTS on. @internal */
export const TIMED_CODECS: ReadonlySet<string> = new Set(["mpeg1", "mpeg2", "avc", "hevc", "mpeg-audio", "aac", "ac3", "eac3", "opus"])

const SYNC_FOUND = 5
const SYNC_LOST = 2

interface PcrAt {
  readonly pcr: number
  readonly position: number
}

/** @internal */
export interface Monitor {
  readonly pidErrorSeconds: number
  readonly tables: Tables
  readonly counters: Map<number, { readonly cc: number; readonly repeated: boolean }>
  readonly pmtDue: Map<number, number>
  readonly pidDue: Map<number, number>
  readonly ptsDue: Map<number, number>
  /** Each PCR PID's last two PCRs since a discontinuity, and the byte each arrived at. */
  readonly pcrs: Map<number, ReadonlyArray<PcrAt>>
  readonly variableRate: Set<number>
  readonly sections: ReturnType<typeof sectionReaderOf>
  readonly pes: ReturnType<typeof pesReaderOf>
  /** Each stream's facts as its bytes last stated them, and the PIDs read again since the last status. */
  readonly facts: Map<number, StreamFacts>
  readonly reread: Set<number>
  /** Each video PID's last PTS read, for a frame rate its SPS does not state. */
  readonly times: Map<number, Array<number>>
  errors: { -readonly [K in keyof TransportStreamErrors]: number }
  carry: Uint8Array
  synced: boolean
  corrupted: number
  patDue: number | undefined
  hasCat: boolean
  position: number
  bytes: number
  since: number
}

const noErrors = () => ({
  tsSyncLoss: 0, syncByteError: 0, patError: 0, continuityCountError: 0, pmtError: 0, pidError: 0,
  transportError: 0, crcError: 0, pcrRepetitionError: 0, pcrDiscontinuityIndicatorError: 0, pcrAccuracyError: 0, ptsError: 0, catError: 0
})

/**
 * ETSI TR 101 290 5.2.1 and 5.2.2, the first and second priority checks, over an input's bytes as they arrive. Sync
 * is acquired on five consecutive sync bytes and lost on two consecutive corrupted ones, as ISO/IEC 13818-1
 * recommends; while it is lost nothing else is checked. A PAT and each PMT it lists are due every 0.5 s, each PID a
 * PMT lists every `pidErrorSeconds`, and a PTS on each audio and video PID every 0.7 s: each period that passes
 * without one counts one error. PCR timing is read on the stream's own clock, and its accuracy against the PCR the
 * two before it and the bytes between them imply. TR 101 290 performs that test only on a constant-rate stream, so
 * a PCR PID whose rate changes by more than `VARIABLE_RATE` between two intervals is variable-rate from then on and
 * its accuracy is no longer judged. @internal
 */
export const monitorOf = (now: number, pidErrorSeconds: number): Monitor => ({
  pidErrorSeconds,
  tables: tablesOf(),
  counters: new Map(),
  pmtDue: new Map(),
  pidDue: new Map(),
  ptsDue: new Map(),
  pcrs: new Map(),
  variableRate: new Set(),
  sections: sectionReaderOf(),
  pes: pesReaderOf(),
  facts: new Map(),
  reread: new Set(),
  times: new Map(),
  errors: noErrors(),
  carry: new Uint8Array(0),
  synced: false,
  corrupted: 0,
  patDue: undefined,
  hasCat: false,
  position: 0,
  bytes: 0,
  since: now
})

const listed = (due: Map<number, number>, pids: Iterable<number>, after: number) => {
  const now = new Set(pids)
  due.forEach((_, pid) => {
    if (!now.has(pid)) due.delete(pid)
  })
  now.forEach((pid) => {
    if (!due.has(pid)) due.set(pid, after)
  })
}

const counted = (monitor: Monitor, bytes: Uint8Array, at: number, pid: number) => {
  if (pid === NULL_PID) return
  const cc = ccOf(bytes, at)
  const last = monitor.counters.get(pid)
  monitor.counters.set(pid, { cc, repeated: false })
  if (last === undefined || marksDiscontinuity(bytes, at)) return
  if (!hasPayload(bytes, at) || cc === last.cc) {
    monitor.counters.set(pid, { cc, repeated: hasPayload(bytes, at) })
    if (cc !== last.cc || (last.repeated && hasPayload(bytes, at))) monitor.errors.continuityCountError++
    return
  }
  if (cc !== ((last.cc + 1) & 0xf)) monitor.errors.continuityCountError++
}

const ticksBetween = (from: number, to: number) => (to - from + PCR_WRAP) % PCR_WRAP

const pcrChecked = (monitor: Monitor, bytes: Uint8Array, at: number, pid: number) => {
  const pcr = pcrOf(bytes, at)
  if (pcr === undefined) return
  const here = { pcr, position: monitor.position }
  const before = marksDiscontinuity(bytes, at) ? [] : (monitor.pcrs.get(pid) ?? [])
  const last = before.at(-1)
  monitor.pcrs.set(pid, last === undefined ? [here] : [last, here])
  if (last === undefined) return
  const step = ticksBetween(last.pcr, pcr)
  if (step > PCR_DISCONTINUITY_TICKS) {
    monitor.errors.pcrDiscontinuityIndicatorError++
    monitor.pcrs.set(pid, [here])
    return
  }
  if (step > PCR_REPETITION_TICKS) monitor.errors.pcrRepetitionError++
  const first = before.at(-2)
  if (first === undefined || monitor.variableRate.has(pid)) return
  const expected = (ticksBetween(first.pcr, last.pcr) * (here.position - last.position)) / (last.position - first.position)
  const error = Math.abs(step - expected)
  if (error > VARIABLE_RATE * expected) monitor.variableRate.add(pid)
  else if (error > PCR_ACCURACY_TICKS) monitor.errors.pcrAccuracyError++
}

const tablesRead = (monitor: Monitor, pid: number, section: Uint8Array, now: number) => {
  readSection(monitor.tables, pid, section)
  if (pid === PAT_PID && section[0] === 0) listed(monitor.pmtDue, monitor.tables.pmts, now + TABLE_INTERVAL_MS)
  if (!monitor.tables.pmts.has(pid) || section[0] !== PMT_TABLE) return
  listed(monitor.pidDue, [...monitor.tables.programs.values()].flatMap(({ streams }) => streams.map(({ pid }) => pid)), now + monitor.pidErrorSeconds * 1000)
  listed(monitor.ptsDue, timedPidsOf(monitor.tables), now + PTS_INTERVAL_MS)
}

const sectionsChecked = (monitor: Monitor, bytes: Uint8Array, at: number, pid: number, now: number) => {
  if (!CRC_PIDS.has(pid) && !monitor.tables.pmts.has(pid)) return
  for (const section of monitor.sections(bytes, at)) {
    if (((section[1]! & 0x80) !== 0 || section[0] === TOT_TABLE) && crc32(section) !== 0) monitor.errors.crcError++
    if (!isScrambled(bytes, at)) tablesRead(monitor, pid, section, now)
    if (pid !== CAT_PID) continue
    if (section[0] === CAT_TABLE) monitor.hasCat = true
    else monitor.errors.catError++
  }
}

const opensTimedPes = (bytes: Uint8Array, at: number) =>
  startsUnit(bytes, at) && hasPayload(bytes, at) && (isScrambled(bytes, at) || pesTimesOf(bytes.subarray(payloadAt(bytes, at), at + TS_PACKET_BYTES)) !== undefined)

const secondChecked = (monitor: Monitor, bytes: Uint8Array, at: number, pid: number, now: number) => {
  if (hasTransportError(bytes, at)) monitor.errors.transportError++
  if (isScrambled(bytes, at) && !monitor.hasCat) monitor.errors.catError++
  sectionsChecked(monitor, bytes, at, pid, now)
  pcrChecked(monitor, bytes, at, pid)
  if (monitor.ptsDue.has(pid) && opensTimedPes(bytes, at)) monitor.ptsDue.set(pid, now + PTS_INTERVAL_MS)
}

const timedPidsOf = (tables: Tables) =>
  [...tables.programs.values()].flatMap(({ streams }) => streams.filter(({ codec }) => codec !== undefined && TIMED_CODECS.has(codec)).map(({ pid }) => pid))

const checked = (monitor: Monitor, bytes: Uint8Array, at: number, now: number) => {
  const pid = pidOf(bytes, at)
  const scrambled = isScrambled(bytes, at)
  const opens = startsUnit(bytes, at) && hasPayload(bytes, at)
  if (pid === PAT_PID && (scrambled || (opens && bytes[sectionAt(bytes, at)] !== 0))) monitor.errors.patError++
  else if (pid === PAT_PID && opens) monitor.patDue = now + TABLE_INTERVAL_MS
  else if (monitor.tables.pmts.has(pid) && scrambled) monitor.errors.pmtError++
  else if (monitor.tables.pmts.has(pid) && opens && bytes[sectionAt(bytes, at)] === PMT_TABLE) monitor.pmtDue.set(pid, now + TABLE_INTERVAL_MS)
  if (monitor.pidDue.has(pid)) monitor.pidDue.set(pid, now + monitor.pidErrorSeconds * 1000)
  counted(monitor, bytes, at, pid)
  secondChecked(monitor, bytes, at, pid, now)
}

const periodsPast = (due: number, now: number, period: number) => (now > due ? Math.ceil((now - due) / period) : 0)

const overdue = (due: Map<number, number>, now: number, period: number) => {
  let late = 0
  due.forEach((at, pid) => {
    const periods = periodsPast(at, now, period)
    late += periods
    due.set(pid, at + periods * period)
  })
  return late
}

const lapsed = (monitor: Monitor, now: number) => {
  if (monitor.patDue !== undefined) {
    const periods = periodsPast(monitor.patDue, now, TABLE_INTERVAL_MS)
    monitor.errors.patError += periods
    monitor.patDue += periods * TABLE_INTERVAL_MS
  }
  monitor.errors.pmtError += overdue(monitor.pmtDue, now, TABLE_INTERVAL_MS)
  monitor.errors.pidError += overdue(monitor.pidDue, now, monitor.pidErrorSeconds * 1000)
  monitor.errors.ptsError += overdue(monitor.ptsDue, now, PTS_INTERVAL_MS)
}

const syncAt = (bytes: Uint8Array, at: number) => Array.from({ length: SYNC_FOUND }, (_, packet) => bytes[at + packet * TS_PACKET_BYTES]).every((byte) => byte === SYNC)

/** @internal */
export const pcrPidsIn = (monitor: Monitor) => pcrPidsOf(monitor.tables)

/** @internal */
export const statusAgeOf = (monitor: Monitor, now: number) => now - monitor.since

/**
 * Checks the bytes an input delivered at `now`, which need not fall on packet boundaries, and returns a copy of the
 * whole packets it found in sync, the ones a relay carries. @internal
 */
export const monitored = (monitor: Monitor, bytes: Uint8Array, now: number): Uint8Array => {
  const joined = concat(monitor.carry, bytes)
  const packets: Array<number> = []
  monitor.bytes += bytes.length
  monitor.patDue ??= now + TABLE_INTERVAL_MS
  lapsed(monitor, now)
  let at = 0
  while (at + TS_PACKET_BYTES <= joined.length) {
    if (!monitor.synced) {
      if (at + SYNC_FOUND * TS_PACKET_BYTES > joined.length) break
      if (!syncAt(joined, at)) {
        at++
        continue
      }
      monitor.synced = true
    }
    if (joined[at] === SYNC) {
      monitor.corrupted = 0
      checked(monitor, joined, at, now)
      monitor.position += TS_PACKET_BYTES
      packets.push(at)
      at += TS_PACKET_BYTES
      continue
    }
    monitor.errors.syncByteError++
    monitor.corrupted++
    monitor.position += TS_PACKET_BYTES
    if (monitor.corrupted < SYNC_LOST) {
      at += TS_PACKET_BYTES
      continue
    }
    monitor.errors.tsSyncLoss++
    monitor.synced = false
    monitor.corrupted = 0
    monitor.counters.clear()
    monitor.pcrs.clear()
    at++
  }
  monitor.carry = joined.slice(at)
  const whole = new Uint8Array(packets.length * TS_PACKET_BYTES)
  packets.forEach((from, index) => whole.set(joined.subarray(from, from + TS_PACKET_BYTES), index * TS_PACKET_BYTES))
  factsRead(monitor, whole)
  return whole
}

/** Frames whose times give a frame rate an SPS does not state: past a B-frame pyramid's reordering. */
const FRAME_RATE_FRAMES = 12

/** Each stream `FACT_CODECS` names read again from its first whole PES of each status period, so a change shows within one. */
const factsRead = (monitor: Monitor, packets: Uint8Array) => {
  const codecs = new Map<number, string>()
  for (const { streams } of monitor.tables.programs.values()) {
    for (const { codec, pid } of streams) if (codec !== undefined && FACT_CODECS.has(codec) && !monitor.reread.has(pid)) codecs.set(pid, codec)
  }
  if (codecs.size === 0) return
  for (const { data, pid, time } of monitor.pes(packets, (pid) => codecs.has(pid))) {
    const stated = streamFactsOf(codecs.get(pid)!, data)
    const previous = monitor.facts.get(pid)
    if (stated !== undefined && (stated.kind === "audio" || stated.frameRate !== undefined)) {
      monitor.facts.set(pid, stated)
      monitor.reread.add(pid)
      continue
    }
    const base = stated ?? previous
    if (base?.kind !== "video") continue
    const times = [...(monitor.times.get(pid) ?? []), time].slice(-FRAME_RATE_FRAMES)
    monitor.times.set(pid, times)
    const timed = times.length >= FRAME_RATE_FRAMES
    const kept = previous?.kind === "video" ? previous.frameRate : undefined
    monitor.facts.set(pid, { ...base, frameRate: timed ? frameRateOf(times) : kept })
    if (timed) monitor.reread.add(pid)
  }
}

/** What the input showed since the last status, the counts then starting again. @internal */
export const statusOf = (monitor: Monitor, now: number): InputStatus => {
  lapsed(monitor, now)
  const seconds = (now - monitor.since) / 1000
  const status = { errors: monitor.errors, programs: [...monitor.tables.programs.values()].map((program) => ({ ...program, streams: program.streams.map((stream) => ({ ...stream, facts: monitor.facts.get(stream.pid) })), service: monitor.tables.services.get(program.programNumber) })), transportStreamId: monitor.tables.transportStreamId, bitsPerSecond: seconds > 0 ? (monitor.bytes * 8) / seconds : 0, seconds }
  monitor.errors = noErrors()
  monitor.reread.clear()
  monitor.bytes = 0
  monitor.since = now
  return status
}
