import { describe, expect, it } from "vitest"
import { aligned, ccOf, marksDiscontinuity, patAt, pcrPidsOf, pidOf, readTables, tablesOf, TS_PACKET_BYTES } from "beeframe/ts"
import { spliced, splicerOf, switchTo } from "./Ts.ts"

const PMT = 0x100
const VIDEO = 0x101
const AUDIO = 0x102

interface Header {
  readonly pid: number
  readonly cc: number
  readonly unit?: boolean
  readonly payload?: boolean
  readonly pcr?: boolean
  readonly section?: ReadonlyArray<number>
}

const packetOf = ({ cc, payload = true, pcr = false, pid, section, unit = section !== undefined }: Header) => {
  const packet = new Uint8Array(TS_PACKET_BYTES).fill(0xff)
  const adapted = pcr || !payload
  packet.set([0x47, (unit ? 0x40 : 0) | (pid >> 8), pid & 0xff, (Number(adapted) << 5) | (Number(payload) << 4) | cc])
  if (pcr) packet.set([7, 0x10, 0, 0, 0, 0, 0, 0], 4)
  if (!payload) packet.set([183, 0], 4)
  if (section !== undefined) packet.set([0, ...section, 0, 0, 0, 0], 4)
  return packet
}
const sectionOf = (table: number, body: ReadonlyArray<number>) => [table, 0xb0, body.length + 4, ...body]
const patOf = (cc: number) => packetOf({ pid: 0, cc, section: sectionOf(0, [0, 1, 0xc1, 0, 0, 0, 0, 0xe0, 0x10, 0, 1, 0xe0 | (PMT >> 8), PMT & 0xff]) })
const PMT_2 = 0x200
const VIDEO_2 = 0x201
const mptsPatOf = (cc: number) => packetOf({ pid: 0, cc, section: sectionOf(0, [0, 1, 0xc1, 0, 0, 0, 1, 0xe0 | (PMT >> 8), PMT & 0xff, 0, 2, 0xe0 | (PMT_2 >> 8), PMT_2 & 0xff]) })
const secondPmtOf = (cc: number) => packetOf({ pid: PMT_2, cc, section: sectionOf(2, [0, 2, 0xc1, 0, 0, 0xe0 | (VIDEO_2 >> 8), VIDEO_2 & 0xff, 0xf0, 0, 0x1b, 0xe0 | (VIDEO_2 >> 8), VIDEO_2 & 0xff, 0xf0, 0]) })
const pmtOf = (cc: number) => packetOf({ pid: PMT, cc, section: sectionOf(2, [0, 1, 0xc1, 0, 0, 0xe0 | (VIDEO >> 8), VIDEO & 0xff, 0xf0, 0, 0x1b, 0xe1, 0x01, 0xf0, 0, 0x0f, 0xe1, 0x02, 0xf0, 0]) })
const joined = (packets: ReadonlyArray<Uint8Array>) => aligned(new Uint8Array(0), Buffer.concat(packets)).packets

const each = (packets: Uint8Array) => Array.from({ length: packets.length / TS_PACKET_BYTES }, (_, index) => index * TS_PACKET_BYTES)
const ccsOn = (packets: Uint8Array, pid: number) => each(packets).filter((at) => pidOf(packets, at) === pid).map((at) => ccOf(packets, at))
const markedOn = (packets: Uint8Array) => each(packets).filter((at) => marksDiscontinuity(packets, at))

/** A program from `cc`: PAT, PMT, a video packet carrying a PCR, then video and audio. */
const programOf = (cc: number) => joined([
  patOf(cc), pmtOf(cc),
  packetOf({ pid: VIDEO, cc, pcr: true }), packetOf({ pid: VIDEO, cc: (cc + 1) & 0xf }), packetOf({ pid: AUDIO, cc }),
  packetOf({ pid: VIDEO, cc: (cc + 2) & 0xf, pcr: true })
])

describe("spliced", () => {
  const relay = (splicer: ReturnType<typeof splicerOf>, input: number, packets: Uint8Array) => {
    const tables = tablesOf()
    readTables(tables, packets)
    return spliced(splicer, input, packets, pcrPidsOf(tables)).slice()
  }

  it("opens on the first input's PAT and passes it unchanged, with no discontinuity", () => {
    const splicer = splicerOf()
    switchTo(splicer, 0)
    const lead = joined([packetOf({ pid: VIDEO, cc: 3 }), packetOf({ pid: AUDIO, cc: 9 })])
    expect(relay(splicer, 0, lead).length).toBe(0)
    const program = programOf(5)
    expect(relay(splicer, 0, program)).toEqual(program)
    expect(relay(splicer, 1, programOf(0)).length).toBe(0)
  })

  it("carries the input on air until the next one's PAT, then runs every counter on and marks the first PCR", () => {
    const splicer = splicerOf()
    switchTo(splicer, 0)
    const before = relay(splicer, 0, programOf(5))
    switchTo(splicer, 1)
    expect(relay(splicer, 1, joined([packetOf({ pid: VIDEO, cc: 11 }), packetOf({ pid: AUDIO, cc: 4, payload: false })])).length).toBe(0)
    const still = relay(splicer, 0, joined([packetOf({ pid: VIDEO, cc: 8 }), packetOf({ pid: AUDIO, cc: 6 })]))
    const cut = relay(splicer, 1, joined([packetOf({ pid: AUDIO, cc: 12 }), patOf(9), pmtOf(2), packetOf({ pid: AUDIO, cc: 3, payload: false }), packetOf({ pid: VIDEO, cc: 14 }), packetOf({ pid: VIDEO, cc: 15, pcr: true }), packetOf({ pid: VIDEO, cc: 0, pcr: true }), packetOf({ pid: AUDIO, cc: 4 })]))
    expect(pidOf(cut, 0), "the cut lands on the PAT").toBe(0)
    expect(relay(splicer, 0, programOf(0)).length, "the input before it is off air").toBe(0)
    const out = Buffer.concat([before, still, cut])
    expect(ccsOn(out, 0)).toEqual([5, 6])
    expect(ccsOn(out, PMT)).toEqual([5, 6])
    expect(ccsOn(out, VIDEO)).toEqual([5, 6, 7, 8, 9, 10, 11])
    expect(ccsOn(out, AUDIO), "a packet with no payload repeats the counter").toEqual([5, 6, 6, 7])
    expect(markedOn(before)).toEqual([])
    expect(markedOn(cut), "the first PCR after the cut, and only it").toEqual([4 * TS_PACKET_BYTES])
  })

  it("marks the first PCR after the cut on every program's PCR PID of an MPTS", () => {
    const mpts = (cc: number) => joined([mptsPatOf(cc), pmtOf(cc), secondPmtOf(cc), packetOf({ pid: VIDEO, cc, pcr: true }), packetOf({ pid: VIDEO_2, cc, pcr: true }), packetOf({ pid: VIDEO, cc: (cc + 1) & 0xf, pcr: true }), packetOf({ pid: VIDEO_2, cc: (cc + 1) & 0xf, pcr: true })])
    const splicer = splicerOf()
    switchTo(splicer, 0)
    relay(splicer, 0, mpts(5))
    switchTo(splicer, 1)
    const cut = relay(splicer, 1, mpts(0))
    expect(markedOn(cut).map((at) => pidOf(cut, at))).toEqual([VIDEO, VIDEO_2])
    expect(markedOn(cut)).toEqual([3 * TS_PACKET_BYTES, 4 * TS_PACKET_BYTES])
    expect(markedOn(relay(splicer, 1, mpts(2))), "and none once each program is marked").toEqual([])
  })

  it("keeps a PID the input on air never sent at its own counter, and null packets as they are", () => {
    const splicer = splicerOf()
    switchTo(splicer, 0)
    relay(splicer, 0, programOf(5))
    switchTo(splicer, 1)
    const cut = relay(splicer, 1, joined([patOf(0), packetOf({ pid: 0x200, cc: 7 }), packetOf({ pid: 0x1fff, cc: 3 })]))
    expect(ccsOn(cut, 0x200)).toEqual([7])
    expect(ccsOn(cut, 0x1fff)).toEqual([3])
  })

  it("stops at once when no input is on air, and opens again at the next PAT", () => {
    const splicer = splicerOf()
    switchTo(splicer, 0)
    relay(splicer, 0, programOf(5))
    switchTo(splicer, undefined)
    expect(relay(splicer, 0, programOf(0)).length).toBe(0)
    switchTo(splicer, 0)
    expect(relay(splicer, 0, joined([packetOf({ pid: VIDEO, cc: 1 })])).length).toBe(0)
    const back = relay(splicer, 0, programOf(1))
    expect(patAt(back)).toBe(0)
    expect(ccsOn(back, VIDEO)).toEqual([8, 9, 10])
  })
})
