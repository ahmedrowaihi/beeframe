import { describe, expect, it } from "vitest"
import { monitored, monitorOf, PID_ERROR_SECONDS, statusOf, TIMED_CODECS } from "./Tr101290.ts"
import { codecOf, SDT_PID, TS_PACKET_BYTES } from "beeframe/ts"
import { AUDIO_PID, packetOf, PMT_PID, sectionOf, VIDEO_PID } from "beeframe/ts/fixtures/Packets"

const NULL = 0x1fff

const patOf = (cc: number, table = 0) => packetOf({ pid: 0, cc, section: sectionOf(table, [0, 1, 0xc1, 0, 0, 0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]) })
const PMT_SECTION = sectionOf(2, [0, 1, 0xc1, 0, 0, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0, 0x1b, 0xe1, 0x01, 0xf0, 0, 0x0f, 0xe1, 0x02, 0xf0, 0])
const pmtOf = (cc: number, section = PMT_SECTION) => packetOf({ pid: PMT_PID, cc, section })

/** A tick is 100 ms of a constant-rate program: ten packets, a PCR on every second one, so 20 ms apart. */
const TICK_PACKETS = 10
const PACKET_TICKS = 2_700_000 / TICK_PACKETS
const pcrAt = (tick: number, index: number) => (tick * TICK_PACKETS + index) * PACKET_TICKS
const ptsAt = (tick: number) => tick * 9000
/** The null packets of a tick, which a test replaces with the tables it adds, so the rate stays constant. */
const SPARE = [6, 8]

/** One 100 ms tick of a program: PAT, PMT, five video packets carrying the PCR, a video PES, an audio PES, two null packets. */
const packetsOf = (tick: number, pcrOffset = 0) => [
  patOf(tick),
  packetOf({ pid: VIDEO_PID, cc: 5 * tick, pcr: pcrAt(tick, 1) + pcrOffset, pts: ptsAt(tick) }),
  pmtOf(tick),
  packetOf({ pid: VIDEO_PID, cc: 5 * tick + 1, pcr: pcrAt(tick, 3) + pcrOffset }),
  packetOf({ pid: AUDIO_PID, cc: tick, pts: ptsAt(tick) }),
  packetOf({ pid: VIDEO_PID, cc: 5 * tick + 2, pcr: pcrAt(tick, 5) + pcrOffset }),
  packetOf({ pid: NULL, cc: 0 }),
  packetOf({ pid: VIDEO_PID, cc: 5 * tick + 3, pcr: pcrAt(tick, 7) + pcrOffset }),
  packetOf({ pid: NULL, cc: 0 }),
  packetOf({ pid: VIDEO_PID, cc: 5 * tick + 4, pcr: pcrAt(tick, 9) + pcrOffset })
]
/** `packets` with the spare ones in turn replaced by `added`. */
const withSpare = (packets: Array<Uint8Array>, ...added: ReadonlyArray<Uint8Array>) => packets.map((packet, at) => added[SPARE.indexOf(at)] ?? packet)
const tickOf = (tick: number) => Buffer.concat(packetsOf(tick))

const NONE = {
  tsSyncLoss: 0, syncByteError: 0, patError: 0, continuityCountError: 0, pmtError: 0, pidError: 0,
  transportError: 0, crcError: 0, pcrRepetitionError: 0, pcrDiscontinuityIndicatorError: 0, pcrAccuracyError: 0, ptsError: 0, catError: 0
}

/** A test that inserts packets breaks the constant rate the PCRs state, so it reads only the first priority errors. */
const FIRST = { tsSyncLoss: 0, syncByteError: 0, patError: 0, continuityCountError: 0, pmtError: 0, pidError: 0 }
const firstOf = ({ catError: _cat, crcError: _crc, pcrAccuracyError: _accuracy, pcrDiscontinuityIndicatorError: _discontinuity, pcrRepetitionError: _repetition, ptsError: _pts, transportError: _transport, ...first }: typeof NONE) => first

const statusAfter = (chunks: ReadonlyArray<Uint8Array>, at: (index: number) => number, end: number) => {
  const monitor = monitorOf(0, PID_ERROR_SECONDS)
  chunks.forEach((chunk, index) => monitored(monitor, chunk, at(index)))
  return statusOf(monitor, end)
}
/** `ticks` ticks of the program, each `edit`ed, arriving 100 ms apart. */
const errorsOf = (ticks: number, edit: (packets: Array<Uint8Array>, tick: number) => Array<Uint8Array> = (packets) => packets) =>
  statusAfter(Array.from({ length: ticks }, (_, tick) => Buffer.concat(edit(packetsOf(tick), tick))), (index) => index * 100, (ticks - 1) * 100).errors

describe("monitored", () => {
  const ticks = Array.from({ length: 20 }, (_, tick) => tickOf(tick))

  it("finds nothing wrong in a clean program, however its bytes are cut, and states its bitrate and programs", () => {
    const whole = Buffer.concat(ticks)
    const chunks = Array.from({ length: Math.ceil(whole.length / 1000) }, (_, chunk) => whole.subarray(chunk * 1000, chunk * 1000 + 1000))
    const status = statusAfter(chunks, (index) => (index * 2000) / chunks.length, 2000)
    expect(status.errors).toEqual(NONE)
    expect(status.seconds).toBe(2)
    expect(status.bitsPerSecond).toBe((whole.length * 8) / 2)
    expect(status.programs).toEqual([{ programNumber: 1, pmtPid: PMT_PID, pcrPid: VIDEO_PID, streams: [{ pid: VIDEO_PID, streamType: 0x1b, codec: "avc", language: undefined }, { pid: AUDIO_PID, streamType: 0x0f, codec: "aac", language: undefined }], service: undefined }])
    expect(status.transportStreamId).toBe(1)
  })

  it("names each program's service and provider from the SDT", () => {
    const name = [...Buffer.from("News")]
    const provider = [...Buffer.from("Broadcaster")]
    const service = [0x48, 3 + provider.length + name.length, 0x01, provider.length, ...provider, name.length, ...name]
    const sdt = packetOf({ pid: SDT_PID, cc: 0, section: sectionOf(0x42, [0, 1, 0xc1, 0, 0, 0, 1, 0xff, 0, 1, 0xfc, 0x80 | (service.length >> 8), service.length & 0xff, ...service]) })
    const chunks = [withSpare(packetsOf(0), sdt), ...Array.from({ length: 4 }, (_, tick) => packetsOf(tick + 1))].map((packets) => Buffer.concat(packets))
    const status = statusAfter(chunks, (index) => index * 100, 500)
    expect(status.errors).toEqual(NONE)
    expect(status.programs.map(({ service }) => service)).toEqual([{ serviceName: "News", providerName: "Broadcaster" }])
  })

  it("names a service from an SDT section that spans two packets", () => {
    const name = [...Buffer.from("N".repeat(100))]
    const provider = [...Buffer.from("P".repeat(100))]
    const service = [0x48, 3 + provider.length + name.length, 0x01, provider.length, ...provider, name.length, ...name]
    const section = sectionOf(0x42, [0, 1, 0xc1, 0, 0, 0, 1, 0xff, 0, 1, 0xfc, 0x80 | (service.length >> 8), service.length & 0xff, ...service])
    const first = packetOf({ pid: SDT_PID, cc: 0, unit: true })
    first.set([0, ...section.slice(0, TS_PACKET_BYTES - 5)], 4)
    const rest = packetOf({ pid: SDT_PID, cc: 1, unit: false })
    rest.set(section.slice(TS_PACKET_BYTES - 5), 4)
    const chunks = [withSpare(packetsOf(0), first, rest), ...Array.from({ length: 4 }, (_, tick) => packetsOf(tick + 1))].map((packets) => Buffer.concat(packets))
    const status = statusAfter(chunks, (index) => index * 100, 500)
    expect(status.errors).toEqual(NONE)
    expect(status.programs.map(({ service }) => service)).toEqual([{ serviceName: "N".repeat(100), providerName: "P".repeat(100) }])
  })

  it("hands back the whole packets it found in sync, however the bytes are cut, and none of a corrupted one", () => {
    const whole = Buffer.concat(ticks)
    const monitor = monitorOf(0, PID_ERROR_SECONDS)
    const carried = Array.from({ length: Math.ceil(whole.length / 1000) }, (_, chunk) => monitored(monitor, whole.subarray(chunk * 1000, chunk * 1000 + 1000), 0))
    expect(Buffer.concat(carried).equals(whole)).toBe(true)

    const corrupted = Buffer.from(whole)
    corrupted[10 * TS_PACKET_BYTES] = 0
    const kept = monitored(monitorOf(0, PID_ERROR_SECONDS), corrupted, 0)
    expect(kept.length).toBe(whole.length - TS_PACKET_BYTES)
  })

  it("counts a continuity jump, allows one duplicate and counts a second", () => {
    const status = statusAfter([tickOf(0), packetOf({ pid: AUDIO_PID, cc: 1 }), packetOf({ pid: AUDIO_PID, cc: 3 }), packetOf({ pid: AUDIO_PID, cc: 3 }), packetOf({ pid: AUDIO_PID, cc: 3 }), tickOf(1)], () => 0, 100)
    expect(firstOf(status.errors)).toEqual({ ...FIRST, continuityCountError: 3 })
  })

  it("counts one corrupted sync byte as a sync_byte_error, two in a row as a sync loss, and finds sync again on five", () => {
    const corrupted = (bytes: Uint8Array) => {
      const copy = bytes.slice()
      copy[0] = 0x46
      return copy
    }
    const once = statusAfter([tickOf(0), corrupted(packetOf({ pid: NULL, cc: 0 })), tickOf(1)], () => 0, 100)
    expect(firstOf(once.errors)).toEqual({ ...FIRST, syncByteError: 1 })
    const twice = statusAfter([tickOf(0), corrupted(packetOf({ pid: NULL, cc: 0 })), corrupted(packetOf({ pid: NULL, cc: 0 })), Uint8Array.of(1, 2, 3), tickOf(5), packetOf({ pid: AUDIO_PID, cc: 6 })], () => 0, 100)
    expect(firstOf(twice.errors), "the counters start again with sync").toEqual({ ...FIRST, tsSyncLoss: 1, syncByteError: 2 })
  })

  it("counts a PAT or PMT missing for 0.5 s, a PAT section of another table, and a PID its PMT lists absent for its period", () => {
    const late = statusAfter([tickOf(0), tickOf(1)], (index) => index * 600, 600)
    expect(late.errors).toEqual({ ...NONE, patError: 1, pmtError: 1 })
    const wrongTable = statusAfter([tickOf(0), patOf(1, 0x42), tickOf(1)], () => 0, 100)
    expect(firstOf(wrongTable.errors)).toEqual({ ...FIRST, patError: 1 })
    const noAudio = errorsOf(60, (packets) => packets.map((packet, index) => (index === 4 ? packetOf({ pid: NULL, cc: 0 }) : packet)))
    expect(noAudio, "an absent audio PID also states no PTS").toEqual({ ...NONE, pidError: 1, ptsError: Math.ceil((5900 - 700) / 700) })
  })

  it("counts a scrambled PMT packet", () => {
    const scrambled = pmtOf(1)
    scrambled[3]! |= 0x80
    expect(firstOf(statusAfter([tickOf(0), scrambled, tickOf(1)], () => 0, 100).errors)).toEqual({ ...FIRST, pmtError: 1 })
  })
})

describe("second priority", () => {
  const replaced = (index: number, on: number, packet: (tick: number) => Uint8Array) => (packets: Array<Uint8Array>, tick: number) =>
    packets.map((each, at) => (tick === on && at === index ? packet(tick) : each))

  it("counts each packet that sets the transport_error_indicator", () => {
    const flagged = (packets: Array<Uint8Array>, tick: number) => packets.map((packet, at) => {
      if (tick !== 3 || at !== 4) return packet
      const copy = packet.slice()
      copy[1]! |= 0x80
      return copy
    })
    expect(errorsOf(10, flagged)).toEqual({ ...NONE, transportError: 1 })
  })

  it("counts a table section whose CRC fails, reassembled across packets, and checks no CRC a section without one carries", () => {
    const badPmt = PMT_SECTION.slice()
    badPmt[badPmt.length - 1]! ^= 1
    expect(errorsOf(10, replaced(2, 4, (tick) => pmtOf(tick, badPmt)))).toEqual({ ...NONE, crcError: 1 })

    const tdt = [0x70, 0x70, 5, 0xe7, 0x9a, 0x12, 0x00, 0x00]
    expect(errorsOf(10, (packets, tick) => withSpare(packets, packetOf({ pid: 0x14, cc: tick, section: tdt })))).toEqual(NONE)

    const sdt = sectionOf(0x42, Array.from({ length: 300 }, (_, at) => at & 0xff))
    const sdtPackets = (section: ReadonlyArray<number>, tick: number) => {
      const first = packetOf({ pid: SDT_PID, cc: 2 * tick, section: section.slice(0, TS_PACKET_BYTES - 5) })
      const rest = packetOf({ pid: SDT_PID, cc: 2 * tick + 1 })
      rest.set(section.slice(TS_PACKET_BYTES - 5), 4)
      return [first, rest]
    }
    expect(errorsOf(10, (packets, tick) => withSpare(packets, ...sdtPackets(sdt, tick)))).toEqual(NONE)
    const badSdt = sdt.slice()
    badSdt[250]! ^= 0x10
    expect(errorsOf(10, (packets, tick) => withSpare(packets, ...sdtPackets(tick === 5 ? badSdt : sdt, tick)))).toEqual({ ...NONE, crcError: 1 })
  })

  it("counts PCRs more than 40 ms apart, and steps outside 0 to 100 ms without the discontinuity_indicator", () => {
    const thinned = (packets: Array<Uint8Array>, tick: number) => packets.map((packet, at) => (tick === 4 && (at === 3 || at === 5) ? packetOf({ pid: VIDEO_PID, cc: 5 * tick + (at - 1) / 2 }) : packet))
    expect(errorsOf(10, thinned), "60 ms").toEqual({ ...NONE, pcrRepetitionError: 1 })
    expect(errorsOf(10, replaced(3, 4, (tick) => packetOf({ pid: VIDEO_PID, cc: 5 * tick + 1 }))), "40 ms").toEqual(NONE)

    const shifted = (by: number, discontinuity: boolean) => (packets: Array<Uint8Array>, tick: number) => tick < 5 ? packets : packetsOf(tick, by).map((packet, at) => at === 1 && tick === 5 ? packetOf({ pid: VIDEO_PID, cc: 5 * tick, pcr: pcrAt(tick, 1) + by, pts: ptsAt(tick), discontinuity }) : packet)
    expect(errorsOf(10, shifted(27_000_000, false))).toEqual({ ...NONE, pcrDiscontinuityIndicatorError: 1 })
    expect(errorsOf(10, shifted(-27_000_000, false))).toEqual({ ...NONE, pcrDiscontinuityIndicatorError: 1 })
    expect(errorsOf(10, shifted(27_000_000, true)), "a stated discontinuity").toEqual(NONE)
  })

  it("counts a PCR more than 500 ns from where the bytes before it place it, and none within", () => {
    const jittered = (ticks: number) => replaced(3, 4, (tick) => packetOf({ pid: VIDEO_PID, cc: 5 * tick + 1, pcr: pcrAt(tick, 3) + ticks }))
    expect(errorsOf(10, jittered(27)), "the PCR itself, and the two whose rate it skews").toEqual({ ...NONE, pcrAccuracyError: 3 })
    expect(errorsOf(10, jittered(5)), "185 ns").toEqual(NONE)
  })

  it("judges no PCR's accuracy once the rate its PCRs imply changes, as a variable-rate muxer writes", () => {
    const variable = (packets: Array<Uint8Array>, tick: number) => (tick % 2 === 0 ? packets : [...packets.slice(0, 4), packetOf({ pid: NULL, cc: 0 }), packetOf({ pid: NULL, cc: 0 }), ...packets.slice(4)])
    expect(errorsOf(10, variable)).toEqual(NONE)
  })

  it("counts each 0.7 s an audio or video PID states no PTS", () => {
    const silent = (from: number, to: number) => (packets: Array<Uint8Array>, tick: number) =>
      packets.map((packet, at) => (at === 4 && tick >= from && tick < to ? packetOf({ pid: AUDIO_PID, cc: tick }) : packet))
    expect(errorsOf(15, silent(2, 10)), "no PTS from 100 ms to 1 s").toEqual({ ...NONE, ptsError: 1 })
    expect(errorsOf(15, silent(2, 8)), "none from 100 to 800 ms").toEqual(NONE)
  })

  it("counts a scrambled packet before any CAT, and a section of another table on the CAT's PID", () => {
    const scrambled = (packets: Array<Uint8Array>, tick: number) => packets.map((packet, at) => {
      if (tick !== 4 || at !== 4) return packet
      const copy = packet.slice()
      copy[3]! |= 0x80
      return copy
    })
    expect(errorsOf(10, scrambled)).toEqual({ ...NONE, catError: 1 })
    const cat = (table: number) => (packets: Array<Uint8Array>, tick: number) => (tick === 0 ? withSpare(packets, packetOf({ pid: 1, cc: 0, section: sectionOf(table, [0xff, 0xff, 0xc1, 0, 0]) })) : packets)
    expect(errorsOf(10, (packets, tick) => scrambled(cat(1)(packets, tick), tick))).toEqual(NONE)
    expect(errorsOf(10, cat(2))).toEqual({ ...NONE, catError: 1 })
  })
})

describe("statusOf", () => {
  it("starts each period's counts again, and counts every 0.5 s a silent input misses its PAT", () => {
    const monitor = monitorOf(0, PID_ERROR_SECONDS)
    monitored(monitor, tickOf(0), 0)
    monitored(monitor, packetOf({ pid: AUDIO_PID, cc: 5 }), 10)
    expect(statusOf(monitor, 100).errors.continuityCountError).toBe(1)
    const silent = statusOf(monitor, 1200)
    expect(silent.errors).toEqual({ ...NONE, patError: 2, pmtError: 2, ptsError: 2 })
    expect(silent.bitsPerSecond).toBe(0)
  })
})

describe("TIMED_CODECS", () => {
  it("names only codecs beeframe/ts's codecOf names, by stream type or registration descriptor", () => {
    const registered = (format: string) => Uint8Array.from([0x05, 4, ...new TextEncoder().encode(format)])
    const named = new Set([
      ...Array.from({ length: 0x100 }, (_, type) => codecOf(type, new Uint8Array())),
      ...["AC-3", "EAC3", "Opus", "HEVC"].map((format) => codecOf(0x06, registered(format)))
    ])
    expect([...TIMED_CODECS].filter((codec) => !named.has(codec))).toEqual([])
  })
})
