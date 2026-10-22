import { describe, expect, it } from "vitest"
import { boxWalk, emsgOf, eventsIn, instancesIn, trackedEventsIn, type Walked } from "./Emsg.ts"
import { emebOf, emibOf } from "./fixtures/Emib.ts"
import { decodeCue, encodeCue } from "./Scte35.ts"

/**
 * ISO/IEC 23009-1 5.10.3.3 emsg version 1, read field by field. Deliberately not `eventsIn`: a writer
 * tested with its own reader passes whatever they agree on, so this stays an independent statement of the
 * layout the spec requires, and the only thing both would have to get wrong together.
 */
const emsgFields = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const strings = new TextDecoder().decode(bytes.subarray(32))
  const [scheme, value] = strings.split("\0")
  const message = bytes.subarray(32 + scheme!.length + value!.length + 2)
  return {
    size: view.getUint32(0),
    type: new TextDecoder().decode(bytes.subarray(4, 8)),
    version: bytes[8],
    timescale: view.getUint32(12),
    presentationTime: Number(view.getBigUint64(16)),
    eventDuration: view.getUint32(24),
    id: view.getUint32(28),
    scheme,
    value,
    message: [...message]
  }
}

describe("emsgOf", () => {
  const event = { scheme: "urn:scte:scte35:2013:bin", id: 7, presentation: 3600.5, duration: 20, message: Uint8Array.of(0xfc, 0x30, 1) }

  it("writes version 1 with times in the track's timescale and an empty value", () => {
    const bytes = emsgOf(event, 90_000)
    expect(emsgFields(bytes)).toEqual({
      size: bytes.length,
      type: "emsg",
      version: 1,
      timescale: 90_000,
      presentationTime: 324_045_000,
      eventDuration: 1_800_000,
      id: 7,
      scheme: "urn:scte:scte35:2013:bin",
      value: "",
      message: [0xfc, 0x30, 1]
    })
  })
})

describe("eventsIn", () => {
  const cue = encodeCue({ command: "splice_insert", id: 7, out: true, pts: 3600, duration: 30 })

  it("reads an emsg whose header states a largesize, and one of size 0 that runs to the end", () => {
    const event = { scheme: "urn:scte:scte35:2013:bin", id: 7, presentation: 12.5, duration: 30, message: cue }
    const compact = emsgOf(event, 90_000)
    const large = new Uint8Array(compact.length + 8)
    const view = new DataView(large.buffer)
    view.setUint32(0, 1)
    large.set(compact.subarray(4, 8), 4)
    view.setBigUint64(8, BigInt(large.length))
    large.set(compact.subarray(8), 16)
    const open = compact.slice()
    new DataView(open.buffer).setUint32(0, 0)
    expect(eventsIn(large)).toEqual(eventsIn(compact))
    expect(eventsIn(open)).toEqual(eventsIn(compact))
    expect(eventsIn(compact)).toHaveLength(1)
  })

  it("reads back what emsgOf wrote, in seconds", () => {
    const event = { scheme: "urn:scte:scte35:2013:bin", id: 7, presentation: 12.5, duration: 30, message: cue }
    const [read, ...rest] = eventsIn(emsgOf(event, 90_000))
    expect(rest).toEqual([])
    expect(read?.scheme).toBe(event.scheme)
    expect(read?.id).toBe(7)
    expect(read?.presentation).toBe(12.5)
    expect(read?.relative).toBe(false)
    expect(read?.duration).toBe(30)
    expect([...read!.message]).toEqual([...cue])
    expect(decodeCue(read!.message)?.id).toBe(7)
  })

  it("finds every emsg a segment carries, and only those", () => {
    const first = emsgOf({ scheme: "a:b", id: 1, presentation: 1, duration: 2, message: cue }, 1000)
    const second = emsgOf({ scheme: "c:d", id: 2, presentation: 3, duration: 4, message: cue }, 1000)
    const moof = Uint8Array.from([0, 0, 0, 12, 0x6d, 0x6f, 0x6f, 0x66, 0, 0, 0, 0])
    const segment = new Uint8Array(first.length + moof.length + second.length)
    segment.set(first)
    segment.set(moof, first.length)
    segment.set(second, first.length + moof.length)
    expect(eventsIn(segment).map(({ id }) => id)).toEqual([1, 2])
  })

  it("returns nothing for a segment with no emsg, and for bytes it cannot read", () => {
    expect(eventsIn(Uint8Array.from([0, 0, 0, 8, 0x65, 0x6d, 0x65, 0x62]))).toEqual([])
    expect(eventsIn(Uint8Array.from([0, 0, 0, 255, 0x65, 0x6d, 0x73, 0x67]))).toEqual([])
    expect(eventsIn(new Uint8Array(0))).toEqual([])
    expect(eventsIn(Uint8Array.from([1, 2, 3]))).toEqual([])
  })

  // ISO/IEC 23009-1 version 0: scheme and value first, the time a delta from the segment's start.
  it("reads version 0, whose fields come in another order", () => {
    const scheme = "urn:scte:scte35:2013:bin"
    const strings = Uint8Array.from(`${scheme}\0\0`, (char) => char.charCodeAt(0))
    const box = new Uint8Array(12 + strings.length + 16 + cue.length)
    const view = new DataView(box.buffer)
    view.setUint32(0, box.length)
    box.set([0x65, 0x6d, 0x73, 0x67, 0], 4)
    box.set(strings, 12)
    const after = 12 + strings.length
    view.setUint32(after, 1000)
    view.setUint32(after + 4, 2500)
    view.setUint32(after + 8, 3000)
    view.setUint32(after + 12, 9)
    box.set(cue, after + 16)
    const [read] = eventsIn(box)
    expect(read?.scheme).toBe(scheme)
    expect(read?.presentation).toBe(2.5)
    expect(read?.relative).toBe(true)
    expect(read?.duration).toBe(3)
    expect(read?.id).toBe(9)
    expect(decodeCue(read!.message)?.id).toBe(7)
  })
})

describe("instancesIn", () => {
  const cue = encodeCue({ command: "splice_insert", id: 7, out: true, pts: 3600, duration: 30 })
  const scheme = "urn:scte:scte35:2013:bin"

  it("reads an emib back, with its delta in the track's timescale", () => {
    const [read, ...rest] = instancesIn(emibOf({ scheme, value: "1", id: 42, delta: 1.5, duration: 30, message: cue }, 90_000), 90_000)
    expect(rest).toEqual([])
    expect(read?.scheme).toBe(scheme)
    expect(read?.value).toBe("1")
    expect(read?.id).toBe(42)
    expect(read?.delta).toBe(1.5)
    expect(read?.duration).toBe(30)
    expect([...read!.message]).toEqual([...cue])
  })

  // ISO/IEC 23001-18 6.1.3: the delta is signed.
  it("reads a negative delta, which is how an event already begun is carried", () => {
    const [read] = instancesIn(emibOf({ scheme, value: "", id: 1, delta: -4, duration: 10, message: cue }, 1000), 1000)
    expect(read?.delta).toBe(-4)
    expect(read?.value).toBe("")
  })

  it("finds every instance in one sample", () => {
    const first = emibOf({ scheme, value: "", id: 1, delta: 0, duration: 1, message: cue }, 1000)
    const second = emibOf({ scheme, value: "", id: 2, delta: 1, duration: 1, message: cue }, 1000)
    const sample = new Uint8Array(first.length + second.length)
    sample.set(first)
    sample.set(second, first.length)
    expect(instancesIn(sample, 1000).map(({ id }) => id)).toEqual([1, 2])
  })

  // Every captured SCTE sample of one recorded MediaLive run was an `emeb`.
  it("returns nothing for an empty box, for an emsg, and for bytes it cannot read", () => {
    expect(instancesIn(emebOf(), 90_000)).toEqual([])
    expect(instancesIn(emsgOf({ scheme, id: 1, presentation: 1, duration: 1, message: cue }, 90_000), 90_000)).toEqual([])
    expect(instancesIn(new Uint8Array(0), 90_000)).toEqual([])
    expect(instancesIn(emebOf(), 0)).toEqual([])
  })

  // Assembled by hand: emsgOf writes one byte per char.
  it("reads a scheme whose bytes are not one per character", () => {
    const utf8 = new TextEncoder().encode("urn:tëst:ȷ:2013")
    const strings = new Uint8Array(utf8.length + 2)
    strings.set(utf8)
    const box = new Uint8Array(32 + strings.length + cue.length)
    const view = new DataView(box.buffer)
    view.setUint32(0, box.length)
    box.set([0x65, 0x6d, 0x73, 0x67, 1], 4)
    view.setUint32(12, 1000)
    view.setBigUint64(16, 2000n)
    view.setUint32(24, 1000)
    view.setUint32(28, 9)
    box.set(strings, 32)
    box.set(cue, 32 + strings.length)
    expect(eventsIn(box).map(({ id, scheme }) => [scheme, id])).toEqual([["urn:tëst:ȷ:2013", 9]])
  })

  it("does not read an emib as an emsg, nor the reverse", () => {
    expect(eventsIn(emibOf({ scheme, value: "", id: 1, delta: 0, duration: 1, message: cue }, 1000))).toEqual([])
  })
})

describe("a scheme that is not UTF-8", () => {
  it("reads each byte of a sequence past U+10FFFF as the replacement character, as a TextDecoder does, instead of throwing", () => {
    const bytes = emsgOf({ scheme: "abcd", id: 1, presentation: 1, duration: 1, message: new Uint8Array(1) }, 90_000)
    bytes.set([0xff, 0xbf, 0xbf, 0xbf], 32)
    expect(eventsIn(bytes)[0]?.scheme).toBe("\ufffd".repeat(4))
  })
})

describe("boxWalk", () => {
  const boxesOf = (walked: Walked) => ("boxes" in walked ? walked.boxes : [])
  const emsg = emsgOf({ scheme: "urn:scte:scte35:2013:bin", id: 1, presentation: 1, duration: 1, message: Uint8Array.of(0xfc, 0x30) }, 90_000)
  const mdat = new Uint8Array(5000)
  new DataView(mdat.buffer).setUint32(0, mdat.length)
  mdat.set([0x6d, 0x64, 0x61, 0x74], 4)
  const stream = new Uint8Array([...emsg, ...mdat, ...emsg])

  it("returns each kept box whole and skips every other, wherever the chunks break", () => {
    for (const per of [1, 7, 100, stream.length]) {
      const walk = boxWalk((type) => type === "emsg", 1000)
      const found = []
      for (let at = 0; at < stream.length; at += per) found.push(...boxesOf(walk.push(stream.subarray(at, at + per))))
      expect(found.map(({ bytes, type }) => [type, [...bytes]]), `in pieces of ${per}`).toEqual([["emsg", [...emsg]], ["emsg", [...emsg]]])
    }
  })

  it("refuses an emsg of size 0 and reads nothing pushed after it", () => {
    const walk = boxWalk((type) => type === "emsg", 1000)
    expect(walk.push(Uint8Array.of(0, 0, 0, 0, 0x65, 0x6d, 0x73, 0x67))).toEqual({ refused: { reason: "undersize", size: Infinity } })
    for (let each = 0; each < 100; each++) expect(walk.push(new Uint8Array(1024))).toEqual({ boxes: [] })
  })

  it("refuses a kept box past its limit before any of it arrives, and skips an unkept one of any size", () => {
    expect(boxWalk((type) => type === "emsg", emsg.length - 1).push(emsg)).toEqual({ refused: { reason: "oversize", size: emsg.length } })
    expect(boxWalk((type) => type === "emsg", 10).push(stream.subarray(emsg.length, emsg.length + 8))).toEqual({ boxes: [] })
  })
})

describe("trackedEventsIn", () => {
  const box = (type: string, ...parts: ReadonlyArray<Uint8Array>) => {
    const body = parts.flatMap((part) => [...part])
    const bytes = new Uint8Array(8 + body.length)
    new DataView(bytes.buffer).setUint32(0, bytes.length)
    bytes.set(Array.from(type, (char) => char.charCodeAt(0)), 4)
    bytes.set(body, 8)
    return bytes
  }
  const words = (...values: ReadonlyArray<number>) => {
    const bytes = new Uint8Array(values.length * 4)
    values.forEach((value, at) => new DataView(bytes.buffer).setInt32(at * 4, value))
    return bytes
  }
  const samples = [emebOf(), emibOf({ scheme: "urn:scte:scte35:2013:bin", value: "", id: 3, delta: 0.5, duration: 30, message: Uint8Array.of(0xfc) }, 1000)]
  const moofOf = (dataOffset: number) =>
    box(
      "moof",
      box("mfhd", words(0, 1)),
      box(
        "traf",
        box("tfhd", words(0x020008, 1, 2000)),
        box("tfdt", Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x27, 0x10)),
        box("trun", Uint8Array.of(1, 0, 0x0a, 0x01), words(2, dataOffset, samples[0]!.length, 0, samples[1]!.length, -500))
      )
    )

  it("places each event at its sample's time: the tfdt, the default durations before it and its signed composition offset", () => {
    const segment = new Uint8Array([...moofOf(moofOf(0).length + 8), ...box("mdat", ...samples)])
    expect(trackedEventsIn(segment, 1000).map(({ at, delta, id }) => ({ at, delta, id }))).toEqual([{ at: 11_500, delta: 0.5, id: 3 }])
  })

  it("finds nothing in a segment without a moof", () => {
    expect(trackedEventsIn(box("mdat", ...samples), 1000)).toEqual([])
  })
})
