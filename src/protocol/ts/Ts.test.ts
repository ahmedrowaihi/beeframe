import { describe, expect, it } from "vitest"
import { concat } from "beeframe/base/Bytes"
import { aligned, ccOf, codecOf, ID3_METADATA_DESCRIPTOR, continuityOf, marksDiscontinuity, pcrOf, pesReaderOf, pesTimesOf, pidOf, readTables, restamp, sectionReaderOf, subtitlingDescriptorOf, tablesOf, teletextDescriptorOf, teletextPageOf, TS_PACKET_BYTES, unwrapped } from "./Ts.ts"
import { packetsOfPes, PAYLOAD_BYTES } from "./fixtures/Packets.ts"

const PMT = 0x100
const VIDEO = 0x101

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
const pmtOf = (cc: number) => packetOf({ pid: PMT, cc, section: sectionOf(2, [0, 1, 0xc1, 0, 0, 0xe0 | (VIDEO >> 8), VIDEO & 0xff, 0xf0, 0, 0x1b, 0xe1, 0x01, 0xf0, 0, 0x0f, 0xe1, 0x02, 0xf0, 0]) })
const joined = (packets: ReadonlyArray<Uint8Array>) => aligned(new Uint8Array(0), Buffer.concat(packets)).packets

const each = (packets: Uint8Array) => Array.from({ length: packets.length / TS_PACKET_BYTES }, (_, index) => index * TS_PACKET_BYTES)
const ccsOn = (packets: Uint8Array, pid: number) => each(packets).filter((at) => pidOf(packets, at) === pid).map((at) => ccOf(packets, at))
const markedOn = (packets: Uint8Array) => each(packets).filter((at) => marksDiscontinuity(packets, at))

describe("aligned", () => {
  it("drops bytes before a sync the next packet confirms, and carries the packet still arriving", () => {
    const [first, second] = [packetOf({ pid: VIDEO, cc: 0 }), packetOf({ pid: VIDEO, cc: 1 })]
    const stream = Buffer.concat([Uint8Array.of(0x47, 1, 2), first, second])
    const { packets, rest } = aligned(new Uint8Array(0), stream.subarray(0, 3 + TS_PACKET_BYTES + 100))
    expect(ccsOn(packets, VIDEO)).toEqual([0])
    expect(rest.length).toBe(100)
    const after = aligned(rest, stream.subarray(3 + TS_PACKET_BYTES + 100))
    expect(after.packets).toEqual(second)
    expect(after.rest.length).toBe(0)
  })
})

const fieldOf = (ticks: number) => [0x21 | ((ticks / 2 ** 29) & 0x0e), (ticks >>> 22) & 0xff, ((ticks >>> 14) & 0xfe) | 1, (ticks >>> 7) & 0xff, ((ticks << 1) & 0xfe) | 1]

describe("pesTimesOf", () => {
  const pesOf = (flags: number, ...fields: ReadonlyArray<number>) => Uint8Array.of(0, 0, 1, 0xe0, 0, 0, 0x80, flags, fields.length, ...fields)

  it("reads the PTS and DTS, the PTS again where no DTS is stated, and nothing where no PTS is", () => {
    expect(pesTimesOf(pesOf(0xc0, ...fieldOf(9000), ...fieldOf(6000)))).toEqual({ pts: 9000, dts: 6000 })
    expect(pesTimesOf(pesOf(0x80, ...fieldOf(9000)))).toEqual({ pts: 9000, dts: 9000 })
    expect(pesTimesOf(pesOf(0x80, ...fieldOf(2 ** 33 - 1)))?.pts).toBe(2 ** 33 - 1)
    expect(pesTimesOf(pesOf(0, 0xff, 0xff, 0xff, 0xff, 0xff))).toBeUndefined()
    expect(pesTimesOf(Uint8Array.of(0xff, ...pesOf(0x80, ...fieldOf(9000)).subarray(1)))).toBeUndefined()
  })
})

describe("pesReaderOf", () => {
  const TELETEXT = 0x150
  const DVB = 0x151
  const dataOf = (seed: number, length: number) => Uint8Array.from({ length }, (_, at) => (seed + at) & 0xff)
  /** A private PES stuffed to whole packets: `stated` gives its `PES_packet_length`, else it states none and runs to where the next opens, stuffing and all. */
  const packetsOf = (pid: number, continuity: number, seconds: number, data: Uint8Array, stated: boolean) => {
    const length = 8 + data.length
    const pes = Uint8Array.from([0, 0, 1, 0xbd, stated ? length >> 8 : 0, stated ? length & 0xff : 0, 0x80, 0x80, 5, ...fieldOf(seconds * 90_000), ...data])
    const stuffed = new Uint8Array(Math.ceil(pes.length / PAYLOAD_BYTES) * PAYLOAD_BYTES).fill(0xff)
    stuffed.set(pes)
    return packetsOfPes(pid, continuity, stuffed)
  }
  const sent = [
    { pid: TELETEXT, time: 7.5, data: dataOf(1, 300) },
    { pid: DVB, time: 7.6, data: dataOf(2, 170) },
    { pid: TELETEXT, time: 9, data: dataOf(3, 500) },
    { pid: DVB, time: 9.1, data: dataOf(4, 354) }
  ]
  const continuity = new Map<number, number>()
  const stream = concat(...sent.flatMap(({ data, pid, time }) => {
    const packets = packetsOf(pid, continuity.get(pid) ?? 0, time, data, pid === TELETEXT)
    continuity.set(pid, (continuity.get(pid) ?? 0) + packets.length)
    return packets
  }), ...packetsOf(DVB, 0, 11, dataOf(5, 1), false))

  it("reads each PES once it is whole, however its bytes are cut", () => {
    for (const cut of [1, 100, 188, 1000]) {
      const read = pesReaderOf()
      const found = Array.from({ length: Math.ceil(stream.length / cut) }, (_, at) => read(stream.subarray(at * cut, (at + 1) * cut), (pid) => pid === TELETEXT || pid === DVB)).flat()
      for (const pid of [TELETEXT, DVB]) expect(found.filter((pes) => pes.pid === pid), `PID ${pid} cut every ${cut} bytes`).toEqual(sent.filter((pes) => pes.pid === pid))
    }
  })

  it("keeps only the PIDs it is asked for", () => {
    expect(pesReaderOf()(stream, (pid) => pid === DVB).map(({ pid }) => pid)).toEqual([DVB, DVB])
  })
})

describe("readTables", () => {
  it("reads the PMT PID from the PAT and the PCR PID from the PMT", () => {
    const tables = tablesOf()
    readTables(tables, joined([pmtOf(0)]))
    expect(tables.pcr).toBeUndefined()
    readTables(tables, joined([patOf(0), pmtOf(0)]))
    expect([...tables.pmts]).toEqual([PMT])
    expect(tables.pcr).toBe(VIDEO)
    expect([...tables.programs.values()]).toEqual([{ programNumber: 1, pmtPid: PMT, pcrPid: VIDEO, streams: [{ pid: VIDEO, streamType: 0x1b, codec: "avc", language: undefined }, { pid: 0x102, streamType: 0x0f, codec: "aac", language: undefined }] }])
    expect(tables.transportStreamId).toBe(1)
  })

  it("reads the transport_stream_id, each stream's language and each service's name and provider from the SDT", () => {
    const tables = tablesOf()
    const pat = packetOf({ pid: 0, cc: 0, section: sectionOf(0, [0x12, 0x34, 0xc1, 0, 0, 0, 7, 0xe0 | (PMT >> 8), PMT & 0xff]) })
    const audio = [0x0f, 0xe1, 0x02, 0xf0, 6, 0x0a, 4, 0x61, 0x72, 0x61, 0]
    const subtitles = [0x06, 0xe1, 0x03, 0xf0, 10, 0x59, 8, 0x65, 0x6e, 0x67, 0x10, 0, 1, 0, 1]
    const pmt = packetOf({ pid: PMT, cc: 0, section: sectionOf(2, [0, 7, 0xc1, 0, 0, 0xe0 | (VIDEO >> 8), VIDEO & 0xff, 0xf0, 0, 0x1b, 0xe1, 0x01, 0xf0, 0, ...audio, ...subtitles]) })
    const provider = [...Buffer.from("Thmanyah")]
    const name = [0x15, ...Buffer.from("ثمانية 1")]
    const service = [0x48, 3 + provider.length + name.length, 0x01, provider.length, ...provider, name.length, ...name]
    const sdt = packetOf({ pid: 0x11, cc: 0, section: sectionOf(0x42, [0x12, 0x34, 0xc1, 0, 0, 0, 1, 0xff, 0, 7, 0xfc, 0x80 | (service.length >> 8), service.length & 0xff, ...service]) })
    readTables(tables, joined([pat, pmt, sdt]))
    expect(tables.transportStreamId).toBe(0x1234)
    expect([...tables.programs.values()][0]!.streams.map(({ language }) => language)).toEqual([undefined, "ara", "eng"])
    expect(tables.services.get(7)).toEqual({ providerName: "Thmanyah", serviceName: "ثمانية 1" })
  })
})

describe("codecOf", () => {
  it("names a codec by its stream_type, a private stream by its descriptor or registration, and nothing it cannot name", () => {
    expect(codecOf(0x24, new Uint8Array(0))).toBe("hevc")
    expect(codecOf(0x06, Uint8Array.of(0x0a, 4, 0x65, 0x6e, 0x67, 0, 0x6a, 1, 0))).toBe("ac3")
    expect(codecOf(0x06, teletextDescriptorOf([{ language: "eng", type: 2, page: 888 }]))).toBe("teletext")
    expect(codecOf(0x06, Uint8Array.of(0x05, 4, 0x4f, 0x70, 0x75, 0x73))).toBe("opus")
    expect(codecOf(0x06, new Uint8Array(0))).toBeUndefined()
    expect(codecOf(0x1b, Uint8Array.of(0x6a, 1, 0)), "a stream_type wins").toBe("avc")
  })

  it("names timed metadata id3 only where its metadata_descriptor states the ID3 format", () => {
    expect(codecOf(0x15, ID3_METADATA_DESCRIPTOR)).toBe("id3")
    expect(codecOf(0x15, Uint8Array.of(0x26, 9, 0x01, 0x00, 0xff, 0x4b, 0x4c, 0x56, 0x41, 0x00, 0x0f)), "KLV").toBe("timed-metadata")
    expect(codecOf(0x15, Uint8Array.of(0x26, 9, 0x01, 0x00, 0xff, 0x49, 0x44, 0x33, 0x20, 0x00, 0x0f))).toBe("id3")
    expect(codecOf(0x15, new Uint8Array(0))).toBe("timed-metadata")
  })
})

describe("pcrOf", () => {
  it("reads base × 300 + extension, past 32 bits, and nothing from a packet without a PCR", () => {
    const pcr = (2 ** 33 - 1) * 300 + 299
    const base = Math.floor(pcr / 300)
    const packet = packetOf({ pid: VIDEO, cc: 0, pcr: true })
    packet.set([Math.floor(base / 2 ** 25), Math.floor(base / 2 ** 17) & 0xff, Math.floor(base / 2 ** 9) & 0xff, Math.floor(base / 2) & 0xff, ((base & 1) << 7) | 0x7e | (299 >> 8), 299 & 0xff], 6)
    expect(pcrOf(packet, 0)).toBe(pcr)
    expect(pcrOf(packetOf({ pid: VIDEO, cc: 0 }), 0)).toBeUndefined()
  })
})

describe("sectionReaderOf", () => {
  it("returns each section whole from the packet that completes it, several from one packet, and none begun before it was read", () => {
    const long = Array.from({ length: 300 }, (_, at) => at & 0xff)
    const section = [0x42, 0xb0 | (long.length >> 8), long.length & 0xff, ...long]
    const first = packetOf({ pid: 0x11, cc: 0, unit: true })
    first.set([0, ...section.slice(0, TS_PACKET_BYTES - 5)], 4)
    const rest = packetOf({ pid: 0x11, cc: 1, unit: false })
    rest.set(section.slice(TS_PACKET_BYTES - 5), 4)
    const read = sectionReaderOf()
    expect(read(rest, 0), "a continuation before any opening").toEqual([])
    expect(read(first, 0)).toEqual([])
    expect(read(rest, 0)).toEqual([Uint8Array.from(section)])
    const two = packetOf({ pid: 0x11, cc: 2, unit: true })
    two.set([0, 0x70, 0x70, 2, 1, 2, 0x70, 0x70, 2, 3, 4], 4)
    expect(read(two, 0)).toEqual([Uint8Array.of(0x70, 0x70, 2, 1, 2), Uint8Array.of(0x70, 0x70, 2, 3, 4)])
  })
})

describe("restamp", () => {
  it("runs each PID on from the last piece and clears every discontinuity_indicator after the first", () => {
    const continuity = continuityOf()
    const piece = () => {
      const packets = joined([patOf(0), packetOf({ pid: VIDEO, cc: 0, pcr: true }), packetOf({ pid: VIDEO, cc: 1 })])
      packets[4 + TS_PACKET_BYTES + 1]! |= 0x80
      return packets
    }
    const first = piece()
    restamp(continuity, first, "keep")
    continuity.offsets.clear()
    const second = piece()
    restamp(continuity, second, "clear")
    const out = Buffer.concat([first, second])
    expect(ccsOn(out, 0)).toEqual([0, 1])
    expect(ccsOn(out, VIDEO)).toEqual([0, 1, 2, 3])
    expect(markedOn(first)).toEqual([TS_PACKET_BYTES])
    expect(markedOn(second)).toEqual([])
  })
})

describe("descriptors", () => {
  it("writes a teletext page as its magazine, 8 as 0, and its BCD page byte, and refuses one outside 100 to 899", () => {
    expect(teletextPageOf(888)).toEqual({ magazine: 0, pageByte: 0x88 })
    expect(teletextPageOf(150)).toEqual({ magazine: 1, pageByte: 0x50 })
    expect(() => teletextPageOf(900)).toThrow(/100 to 899/)
  })

  it("lists teletext pages and DVB subtitle services as EN 300 468 lays them out", () => {
    expect([...teletextDescriptorOf([{ language: "eng", type: 2, page: 888 }])]).toEqual([0x56, 5, 0x65, 0x6e, 0x67, 2 << 3, 0x88])
    expect([...subtitlingDescriptorOf([{ language: "de", type: 0x10, compositionPageId: 0x0102, ancillaryPageId: 3 }])]).toEqual([0x59, 8, 0x64, 0x65, 0x20, 0x10, 0x01, 0x02, 0x00, 0x03])
  })
})

describe("unwrapped", () => {
  it("reads a time in the 33-bit clock's upper half as before zero", () => {
    expect(unwrapped(10)).toBe(10)
    expect(unwrapped(2 ** 33 / 90_000 - 1)).toBeCloseTo(-1, 9)
  })
})
