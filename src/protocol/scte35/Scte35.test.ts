import { crc32, hexOf } from "beeframe/base/Bytes"
import { describe, expect, it } from "vitest"
import { decodeCue, encodeCue, eventIdOf, OVERLAY_ENDS, OVERLAY_STARTS, type Segmentation, ticks, withPtsAdjustment } from "./Scte35.ts"
import { midUpidOf, scteVariablesOf, textUpidOf, UPID_TYPES, upidOf } from "./Segmentation.ts"
import { PTS_WRAP } from "beeframe/base/Numbers"
import { randomOf } from "beeframe/base/fixtures/Random"

const bytesOf = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"))
const T = ticks(30)
const D = ticks(20.02)

const CASES = 200

const NO_UPID = upidOf({ type: 0, bytes: new Uint8Array() })

/** The segmentation_descriptor `encodeCue` writes for an opportunity: program-wide, unrestricted, no UPID. */
const segmentationOf = (eventId: number, typeId: number): Segmentation => ({
  eventId,
  cancelled: false,
  typeId,
  duration: null,
  upid: NO_UPID,
  segmentNum: 0,
  segmentsExpected: 0,
  subSegment: typeId === 0x34 ? { num: 0, expected: 0 } : null,
  restrictions: null
})

/** SCTE 35 (2023) 14: its sample sections. */
const SAMPLES = {
  placementStart: "/DA0AAAAAAAA///wBQb+cr0AUAAeAhxDVUVJSAAAjn/PAAGlmbAICAAAAAAsoKGKNAIAmsnRfg==",
  placementEnd: "/DAvAAAAAAAA///wBQb+dGKQoAAZAhdDVUVJSAAAjn+fCAgAAAAALKChijUCAKnMZ1g=",
  spliceInsert: "/DAvAAAAAAAA///wFAVIAACPf+/+c2nALv4AUsz1AAAAAAAKAAhDVUVJAAABNWLbowo="
}

const sampleOf = (name: keyof typeof SAMPLES) => decodeCue(Uint8Array.from(Buffer.from(SAMPLES[name], "base64")))!

const intOf = (random: () => number, min: number, max: number) => min + Math.floor(random() * (max - min + 1))

describe("encodeCue", () => {
  it.each([
    ["OUT", { command: "splice_insert", id: 42, out: true, pts: T, duration: D }, 0, "FC302500000000000000FFF014050000002A7FEFFE002932E0FE001B7E48000000000000298EA6E9"],
    ["IN", { command: "splice_insert", id: 42, out: false, pts: ticks(50.02), duration: null }, 0, "FC302000000000000000FFF00F050000002A7F4FFE0044B128000000000000E4295096"],
    ["time_signal + 0x34", { command: "time_signal", id: 42, out: true, pts: T, duration: D }, 0, "FC302E00000000000000FFF00506FE002932E000180216435545490000002A7FFF00001B7E4800003400000000C8A5187C"],
    ["time_signal + 0x35", { command: "time_signal", id: 42, out: false, pts: ticks(50.02), duration: null }, 0, "FC302700000000000000FFF00506FE0044B1280011020F435545490000002A7FBF000035000057D522FC"],
    ["OUT, immediate", { command: "splice_insert", id: 42, out: true, pts: null, duration: D }, 0, "FC302000000000000000FFF00F050000002A7FFFFE001B7E480000000000007A5F9267"],
    ["OUT, pts 10 + adjustment 20", { command: "splice_insert", id: 42, out: true, pts: ticks(10), duration: D }, ticks(20), "FC30250000001B774000FFF014050000002A7FEFFE000DBBA0FE001B7E48000000000000D6530A6E"]
  ] as const)("writes the prototype's %s vector byte for byte, with a zero CRC residue", (_, cue, ptsAdjustment, hex) => {
    const section = withPtsAdjustment(encodeCue(cue), ptsAdjustment)
    expect(hexOf(section)).toBe(hex.toLowerCase())
    expect(crc32(section)).toBe(0)
  })

  it("withPtsAdjustment restates pts_adjustment and the CRC, to the bit above 32", () => {
    const section = encodeCue({ command: "splice_insert", id: 42, out: true, pts: ticks(10), duration: D })
    const wrapped = decodeCue(withPtsAdjustment(section, PTS_WRAP - 1))!
    expect([wrapped.ptsAdjustment, wrapped.ptsTime, wrapped.crcValid]).toStrictEqual([PTS_WRAP - 1, ticks(10), true])
  })

  it("CRC-32/MPEG-2 has the catalogue check value", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0x0376e6e7)
  })

  it("ticks round to 90 kHz and wrap at 2^33", () => {
    expect(ticks(20.02)).toBe(1_801_800)
    expect(ticks(PTS_WRAP / 90_000 + 1)).toBe(90_000)
    expect(ticks(-1)).toBe(PTS_WRAP - 90_000)
  })
})

describe("decodeCue", () => {
  it("decodes what it encodes, pts near 2^33 included", () => {
    const random = randomOf(1)
    for (let each = 0; each < CASES; each++) {
      const command = random() < 0.5 ? "splice_insert" as const : "time_signal" as const
      const out = random() < 0.5
      const id = intOf(random, 0, 2 ** 32 - 1)
      const nearWrap = intOf(random, PTS_WRAP - 1000, PTS_WRAP - 1)
      const [pts, duration] = [intOf(random, 0, PTS_WRAP - 1), intOf(random, 0, PTS_WRAP - 1)]
      for (const time of [nearWrap, pts]) {
        const cue = { command, id, out, pts: time, duration: out ? duration : null }
        expect(decodeCue(withPtsAdjustment(encodeCue(cue), duration))).toEqual({
          tableId: 0xfc,
          command: command === "splice_insert" ? 5 : 6,
          id,
          out,
          ptsTime: time,
          ptsAdjustment: duration,
          duration: cue.duration,
          autoReturn: command === "splice_insert" && cue.duration !== null ? true : null,
          insert: command === "splice_insert" ? { uniqueProgramId: 0, availNum: 0, availsExpected: 0 } : null,
          segmentations: command === "time_signal" ? [{ ...segmentationOf(id, 0x35 - Number(out)), duration: cue.duration }] : [],
          crcValid: true
        })
      }
    }
  })

  it("a USP 1.15.13 splice_insert decodes as immediate, with its invalid CRC reported", () => {
    expect(decodeCue(bytesOf("FC302000000000000000FFF00F0500E1BC8C7FFFFE0034BC00C00000000000E4612424"))).toEqual({
      tableId: 0xfc,
      command: 5,
      id: 14793868,
      out: true,
      ptsTime: null,
      ptsAdjustment: 0,
      duration: ticks(38.4),
      autoReturn: true,
      insert: { uniqueProgramId: 0xc000, availNum: 0, availsExpected: 0 },
      segmentations: [],
      crcValid: false
    })
  })

  it("a livesim2 emsg section decodes with a pts_adjustment that wraps its time to 0", () => {
    const decoded = decodeCue(bytesOf("FC30250000273ACEA000FFF014056AA919467FEFFFD8C53160FE000DBBA0000000000000558FB1D4"))!
    expect(decoded).toMatchObject({ id: 0x6aa91946, out: true, duration: 900_000, crcValid: true })
    expect(decoded.ptsTime).toBeCloseTo(88130.77 * 90_000, -3)
    expect((decoded.ptsTime! + decoded.ptsAdjustment) % PTS_WRAP).toBe(0)
  })

  it("reads a time_signal's id, out and duration from its first segmentation_descriptor, past any other descriptor before it", () => {
    const plain = encodeCue({ command: "time_signal", id: 9, out: true, pts: ticks(10), duration: ticks(30) })
    const loopAt = 14 + 5
    const avail = [0x00, 0x08, 0x43, 0x55, 0x45, 0x49, 0, 0, 0, 1]
    const loop = ((plain[loopAt]! << 8) | plain[loopAt + 1]!) + avail.length
    const body = [...plain.subarray(0, loopAt), loop >> 8, loop & 0xff, ...avail, ...plain.subarray(loopAt + 2, -4)]
    body[1] = (body[1]! & 0xf0) | ((body.length + 1) >> 8)
    body[2] = (body.length + 1) & 0xff
    const section = Uint8Array.from([...body, 0, 0, 0, 0])
    new DataView(section.buffer).setUint32(section.length - 4, crc32(section.subarray(0, -4)))
    expect(decodeCue(section)).toMatchObject({ id: 9, out: true, duration: ticks(30), crcValid: true })
  })

  it("refuses a section shorter than its section_length", () => {
    expect(decodeCue(bytesOf("FC3025000000"))).toBeNull()
  })
})

describe("ad avails by segmentation type (SCTE 35 Table 23)", () => {
  const outOf = (typeId: number) => decodeCue(encodeCue({ command: "time_signal", id: 1, out: true, pts: ticks(10), duration: ticks(30), segmentation: { typeId, upid: { type: 0, bytes: new Uint8Array() } } }))!.out

  it("opens an avail on Break, Advertisement and Placement Opportunity starts and closes it on their ends, as MediaTailor and MediaLive read them", () => {
    expect([0x22, 0x30, 0x32, 0x34, 0x36].map(outOf)).toEqual([true, true, true, true, true])
    expect([0x23, 0x31, 0x33, 0x35, 0x37].map(outOf)).toEqual([false, false, false, false, false])
  })

  it("never opens or closes one on Content Identification, Program, Chapter, Network or an overlay, whichever its parity", () => {
    expect([0x00, 0x01, 0x10, 0x11, 0x20, 0x21, 0x50, 0x51, 0x38, 0x39, 0x3a, 0x3b].map(outOf)).toEqual(Array(12).fill(null))
    expect([...OVERLAY_STARTS, ...OVERLAY_ENDS]).toEqual([0x38, 0x3a, 0x39, 0x3b])
  })
})

describe("segmentation descriptors", () => {
  it("reads the spec's time_signal Placement Opportunity Start in full: its TI UPID, duration, segment number and delivery restrictions", () => {
    const cue = sampleOf("placementStart")
    expect(cue.crcValid).toBe(true)
    expect(cue.segmentations).toEqual([{
      eventId: 0x4800008e,
      cancelled: false,
      typeId: 0x34,
      duration: 0x1a599b0,
      upid: { type: UPID_TYPES.ti, bytes: Uint8Array.from([0, 0, 0, 0, 0x2c, 0xa0, 0xa1, 0x8a]), text: "000000002ca0a18a", formatIdentifier: null, upids: [] },
      segmentNum: 2,
      segmentsExpected: 0,
      subSegment: null,
      restrictions: { webDeliveryAllowed: false, noRegionalBlackout: true, archiveAllowed: true, deviceRestrictions: 3 }
    }])
  })

  it("reads the spec's Placement Opportunity End, without a duration", () => {
    const [end] = sampleOf("placementEnd").segmentations
    expect(end).toMatchObject({ typeId: 0x35, duration: null, segmentNum: 2, restrictions: { webDeliveryAllowed: true, noRegionalBlackout: true, archiveAllowed: true, deviceRestrictions: 3 } })
  })

  it("reads a splice_insert's unique_program_id and avails, and skips its avail_descriptor as no segmentation", () => {
    const cue = sampleOf("spliceInsert")
    expect([cue.id, cue.insert, cue.segmentations]).toEqual([0x4800008f, { uniqueProgramId: 0, availNum: 0, availsExpected: 0 }, []])
  })

  const EIDR = Uint8Array.from([0x14, 0x78, 0x77, 0x91, 0x85, 0x34, 0x2c, 0x23, 0x90, 0x30, 0x86, 0x10])

  it.each([
    ["Ad-ID", textUpidOf(UPID_TYPES.adId, "ABCD0001000H"), "ABCD0001000H"],
    ["ISCI", textUpidOf(UPID_TYPES.isci, "ABCD1234"), "ABCD1234"],
    ["TID", textUpidOf(UPID_TYPES.tid, "MV0004146400"), "MV0004146400"],
    ["ADI", textUpidOf(UPID_TYPES.adi, "PREVIEW:provider.com/MOVE1234567890123456"), "PREVIEW:provider.com/MOVE1234567890123456"],
    ["URI", textUpidOf(UPID_TYPES.uri, "urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6"), "urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6"],
    ["ADS", textUpidOf(UPID_TYPES.ads, "ad-server-key"), "ad-server-key"],
    ["SCR", textUpidOf(UPID_TYPES.scr, "scr-1"), "scr-1"],
    ["EIDR", { type: UPID_TYPES.eidr, bytes: EIDR }, "10.5240/7791-8534-2C23-9030-8610-5"],
    ["UUID", { type: UPID_TYPES.uuid, bytes: Uint8Array.from(Buffer.from("f81d4fae7dec11d0a76500a0c91e6bf6", "hex")) }, "f81d4fae-7dec-11d0-a765-00a0c91e6bf6"],
    ["UMID", { type: UPID_TYPES.umid, bytes: Uint8Array.from({ length: 32 }, (_, at) => at) }, "00010203.04050607.08090a0b.0c0d0e0f.10111213.14151617.18191a1b.1c1d1e1f"],
    ["ISAN", { type: UPID_TYPES.isan, bytes: Uint8Array.from({ length: 12 }, (_, at) => 0xa0 + at) }, "a0a1a2a3a4a5a6a7a8a9aaab"],
    ["ATSC", { type: UPID_TYPES.atsc, bytes: Uint8Array.from([0x00, 0x2a, 0x00, 0x00, ...Buffer.from("show-1")]) }, "show-1"],
    ["MID", midUpidOf([textUpidOf(UPID_TYPES.adId, "ABCD0001000H"), { type: UPID_TYPES.eidr, bytes: EIDR }]), "ABCD0001000H,10.5240/7791-8534-2C23-9030-8610-5"]
  ] as const)("writes a time_signal's %s UPID and type id and reads them back", (_, upid, text) => {
    const section = encodeCue({ command: "time_signal", id: 7, out: true, pts: ticks(30), duration: ticks(30), segmentation: { typeId: 0x30, upid } })
    const cue = decodeCue(section)!
    expect(cue.crcValid).toBe(true)
    expect(cue.segmentations[0]?.typeId).toBe(0x30)
    expect(cue.segmentations[0]).toMatchObject({ eventId: 7, typeId: 0x30, duration: ticks(30), subSegment: { num: 0, expected: 0 }, upid: { type: upid.type, bytes: upid.bytes, text } })
  })

  it("reads a MID's UPIDs each as its own kind", () => {
    const upid = upidOf(midUpidOf([textUpidOf(UPID_TYPES.adId, "ABCD0001000H"), { type: UPID_TYPES.eidr, bytes: EIDR }]))
    expect(upid.upids.map(({ text, type }) => [type, text])).toEqual([[UPID_TYPES.adId, "ABCD0001000H"], [UPID_TYPES.eidr, "10.5240/7791-8534-2C23-9030-8610-5"]])
  })
})

describe("scteVariablesOf", () => {
  it("states the spec's Placement Opportunity Start as MediaTailor's scte.* ad variables", () => {
    expect(scteVariablesOf(sampleOf("placementStart"))).toEqual({
      "scte.event_id": String(0x4800008e),
      "scte.segmentation_event_id": String(0x4800008e),
      "scte.segmentation_type_id": "52",
      "scte.segmentation_upid": "000000002ca0a18a",
      "scte.segment_num": "2",
      "scte.segments_expected": "0",
      "scte.delivery_not_restricted_flag": "0",
      "scte.web_delivery_allowed_flag": "0",
      "scte.no_regional_blackout_flag": "1",
      "scte.archive_allowed_flag": "1",
      "scte.device_restrictions": "3"
    })
  })

  it("states a splice_insert's avail_num, avails_expected and unique_program_id", () => {
    expect(scteVariablesOf(sampleOf("spliceInsert"))).toEqual({ "scte.event_id": String(0x4800008f), "scte.unique_program_id": "0", "scte.avail_num": "0", "scte.avails_expected": "0" })
  })

  it("reads an MPU's podbuster private_data into assetId and cueData, after its format_identifier", () => {
    const json = `{"assetId":"my_program","cueData":{"cueType":"theAdType","key":"pb","value":"123456"}}`
    const upid = { type: UPID_TYPES.mpu, bytes: Uint8Array.from([...Buffer.from("ABCD"), ...Buffer.from(json)]) }
    const cue = decodeCue(encodeCue({ command: "time_signal", id: 9, out: true, pts: null, duration: null, segmentation: { typeId: 0x34, upid } }))!
    expect(cue.segmentations[0]!.upid.formatIdentifier).toBe(0x41424344)
    expect(scteVariablesOf(cue)).toMatchObject({
      "scte.segmentation_upid": json,
      "scte.segmentation_upid.assetId": "my_program",
      "scte.segmentation_upid.cueData.key": "pb",
      "scte.segmentation_upid.cueData.value": "123456"
    })
  })

  it("splits an MPU's private_data on colons into scte.segmentation_upid.private_data.<n>, a leading colon dropped", () => {
    const upid = { type: UPID_TYPES.mpu, bytes: Uint8Array.from([...Buffer.from("ABCD"), ...Buffer.from(":3213214:2313321/5:3943")]) }
    const variables = scteVariablesOf(decodeCue(encodeCue({ command: "time_signal", id: 9, out: true, pts: null, duration: null, segmentation: { typeId: 0x34, upid } }))!)
    expect([0, 1, 2].map((at) => variables[`scte.segmentation_upid.private_data.${at}`])).toEqual(["3213214", "2313321/5", "3943"])
  })

  it("writes a splice_insert's unique_program_id, avail_num and avails_expected", () => {
    const cue = decodeCue(encodeCue({ command: "splice_insert", id: 3, out: true, pts: null, duration: ticks(30), insert: { uniqueProgramId: 0x1234, availNum: 2, availsExpected: 4 } }))!
    expect(cue).toMatchObject({ id: 3, crcValid: true, insert: { uniqueProgramId: 0x1234, availNum: 2, availsExpected: 4 } })
  })

  it("writes a segmentation descriptor's segment and sub-segment numbering, and its UPID's type", () => {
    const numbering = { segmentNum: 1, segmentsExpected: 3, subSegmentNum: 2, subSegmentsExpected: 5 }
    const upid = textUpidOf(UPID_TYPES.adId, "ABCD0001000H")
    const [segmentation] = decodeCue(encodeCue({ command: "time_signal", id: 21, out: true, pts: null, duration: null, segmentation: { typeId: 0x30, upid, numbering } }))!.segmentations
    expect(segmentation).toMatchObject({ eventId: 21, typeId: 0x30, segmentNum: 1, segmentsExpected: 3, subSegment: { num: 2, expected: 5 }, upid: { type: UPID_TYPES.adId } })
  })
})

describe("eventIdOf", () => {
  it("is a time's millisecond as an unsigned 32-bit id, a time before zero or past 2^32 ms wrapped onto the same range", () => {
    expect([eventIdOf(6.08), eventIdOf(-0.001), eventIdOf(2 ** 32 / 1000), eventIdOf(1_767_225_600.5)]).toEqual([6080, 2 ** 32 - 1, 0, 1_767_225_600_500 % 2 ** 32])
  })
})
