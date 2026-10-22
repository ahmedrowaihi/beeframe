import { type Json } from "beeframe/base/Json"
import { assert, describe, expect, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { Manifests } from "beeframe/studio/livesim/Bundle"
import { DELAY_MS_MAX, Fault, Track } from "beeframe/spec/media/Spec"
import { MASTERS } from "beeframe/spec/scenarios/Domain"
import { AVAILABILITY_START } from "beeframe/studio/livesim/Clock"
import { contentTypeOf, planOf, releasesOf, type Segments, truncated, unknownSegment } from "./Domain.ts"

const fault = (input: Json) => decodeOrThrow(Fault, input)

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1)
  mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
}

const faultsFrom = (next: () => number): ReadonlyArray<Fault> => {
  const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(next() * values.length)]!
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))
  const onTrack = () => ({ segment: int(1, 4), track: pick(Track.literals) })
  const each = (): Json => {
    const kind = pick(["status", "delay", "truncate", "gap", "missing-segment", "drop-segment", "decode-order", "ignore-range", "omit-length"])
    if (kind === "status") return { kind, status: int(400, 599), ...onTrack() }
    if (kind === "delay") return next() < 0.3 ? { kind, ms: int(1, DELAY_MS_MAX), track: pick(Track.literals) } : { kind, ms: int(1, DELAY_MS_MAX), ...onTrack() }
    if (kind === "ignore-range" || kind === "omit-length") return { kind }
    return { kind, ...onTrack() }
  }
  return Array.from({ length: int(0, 5) }, () => fault(each()))
}
const segments = {
  video: [["segment-1-1.m4s", "segment-2-1.m4s"], ["segment-1-2.m4s", "segment-2-2.m4s"], ["segment-1-3.m4s"]],
  audio: [["segment-3-1.m4s"]]
} satisfies Segments

describe("MASTERS", () => {
  it("names the masters a bundle is written under", () => {
    assert.deepStrictEqual(MASTERS, Manifests)
  })
})

describe("contentTypeOf", () => {
  it("names manifests and fragments", () => {
    assert.strictEqual(contentTypeOf("master.m3u8"), "application/vnd.apple.mpegurl")
    assert.strictEqual(contentTypeOf("master.mpd"), "application/dash+xml")
    assert.strictEqual(contentTypeOf("segment-1-1.m4s"), "video/iso.segment")
    assert.strictEqual(contentTypeOf("README"), "application/octet-stream")
  })
})

describe("planOf", () => {
  const status = fault({ kind: "status", status: 404, segment: 2 })

  it("a status fault hits segment n of every rendition of its track, and nothing else", () => {
    assert.deepStrictEqual(planOf([status], "segment-2-2.m4s", segments, undefined), {
      faults: [{ ...status }],
      segment: { video: 2 },
      status: 404,
      truncate: false, decodeOrder: false,
      delayMs: 0,
      ignoreRange: false,
      omitLength: false
    })
    assert.deepStrictEqual(planOf([status], "segment-1-1.m4s", segments, undefined).faults, [])
    assert.strictEqual(planOf([fault({ kind: "status", status: 500, segment: 1, track: "audio" })], "segment-1-1.m4s", segments, undefined).status, null)
  })

  it("a segment listed as a byte range is hit by a request for exactly that range, not by the whole file", () => {
    const ranged: Segments = { video: new Map([[1, ["all.mp4#bytes=0-999"]], [2, ["all.mp4#bytes=1000-1999"]]]), audio: new Map() }
    const second = fault({ kind: "status", status: 503, segment: 2 })
    assert.strictEqual(planOf([second], "all.mp4", ranged, "bytes=1000-1999").status, 503)
    assert.strictEqual(planOf([second], "all.mp4", ranged, "bytes=0-999").status, null)
    assert.strictEqual(planOf([second], "all.mp4", ranged, undefined).status, null)
  })

  it("a delay without a segment holds every media segment of its track but no manifest", () => {
    const delay = fault({ kind: "delay", ms: 250 })
    assert.strictEqual(planOf([delay], "segment-1-3.m4s", segments, undefined).delayMs, 250)
    assert.strictEqual(planOf([delay], "master.mpd", segments, undefined).delayMs, 0)
    assert.strictEqual(planOf([fault({ kind: "delay", ms: 250, segment: 1 })], "segment-1-3.m4s", segments, undefined).delayMs, 0)
  })

  it("ignore-range applies only to a ranged request, truncate only to its segment", () => {
    const ignore = fault({ kind: "ignore-range" })
    assert.isFalse(planOf([ignore], "segment-1-1.m4s", segments, undefined).ignoreRange)
    assert.isTrue(planOf([ignore], "segment-1-1.m4s", segments, "bytes=0-1").ignoreRange)
    const truncate = fault({ kind: "truncate", segment: 3 })
    assert.isTrue(planOf([truncate, ignore], "segment-1-3.m4s", segments, "bytes=0-1").truncate)
    assert.isFalse(planOf([truncate], "segment-1-2.m4s", segments, "bytes=0-1").truncate)
    assert.isTrue(planOf([fault({ kind: "omit-length" })], "init-1.mp4", segments, undefined).omitLength)
  })
})

describe("unknownSegment", () => {
  it("names a segment the stream does not have", () => {
    assert.isNull(unknownSegment([fault({ kind: "truncate", segment: 3 })], segments))
    assert.include(unknownSegment([fault({ kind: "status", status: 404, segment: 4 })], segments), "video segment 4, but this stream has 3")
    assert.include(unknownSegment([fault({ kind: "truncate", segment: 2, track: "audio" })], segments), "byterange")
    assert.isNull(unknownSegment([fault({ kind: "delay", ms: 1 }), fault({ kind: "omit-length" })], segments))
  })
})

describe("low latency", () => {
  const parts = [{ offset: 0, size: 10, duration: 0.5, independent: true }, { offset: 10, size: 10, duration: 0.5, independent: false }]

  it("releasesOf slices a range by part, each due when its part is whole", () => {
    const at = (seconds: number) => AVAILABILITY_START + 12 + seconds
    assert.deepStrictEqual(releasesOf(12, parts, { start: 5, end: 999 }), [{ at: at(0.5), start: 5, end: 9 }, { at: at(1), start: 10, end: 19 }])
    assert.deepStrictEqual(releasesOf(12, parts, { start: 10, end: 12 }), [{ at: at(1), start: 10, end: 12 }])
  })

})

describe("properties", () => {
  const where = new Map(
    Object.entries(segments).flatMap(([track, groups]) => groups.flatMap((names, index) => names.map((name) => [name, { track, segment: index + 1 }] as const)))
  )
  const files = [...where.keys(), "master.m3u8", "video.mpd", "other.m4s"]
  const at = (fault: { readonly track: string; readonly segment?: number | undefined }, file: string) => {
    const place = where.get(file)
    return place !== undefined && place.track === fault.track && (fault.segment === undefined || fault.segment === place.segment)
  }

  it("planOf sums hitting delays and responds with a status only when a status, gap or missing-segment fault hits", () => {
    const holds = ([faults, file, ranged]: readonly [ReadonlyArray<Fault>, string, boolean]) => {
      const plan = planOf(faults, file, segments, ranged ? "bytes=0-1" : undefined)
      const delays = faults.filter((f) => f.kind === "delay" && at(f, file))
      const status = faults.find((f) => (f.kind === "status" || f.kind === "gap" || f.kind === "missing-segment") && at(f, file))
      const refused = status?.kind === "status" ? status.status : 404
      return plan.delayMs === delays.reduce((total, f) => total + (f.kind === "delay" ? f.ms : 0), 0) && plan.status === (status === undefined ? null : refused)
    }
    const next = random(1)
    for (let n = 0; n < 1000; n++) {
      const sample = [faultsFrom(next), files[Math.floor(next() * files.length)]!, next() < 0.5] as const
      assert.isTrue(holds(sample), JSON.stringify(sample))
    }
  })
})

describe("truncated", () => {
  it("truncate halves the whole resource, clipping a range to what remains; with an unknown total it halves the range", () => {
    expect(truncated(200, 1001, undefined)).toEqual({ length: 500, contentRange: undefined })
    expect(truncated(206, 100, "bytes 400-499/1000")).toEqual({ length: 100, contentRange: "bytes 400-499/500" })
    expect(truncated(206, 100, "bytes 450-549/1000")).toEqual({ length: 50, contentRange: "bytes 450-499/500" })
    expect(truncated(206, 100, "bytes 600-699/1000")).toEqual({ unsatisfiable: "bytes */500" })
    expect(truncated(206, 1000, "bytes 0-999/*")).toEqual({ length: 500, contentRange: "bytes 0-499/*" })
  })
})
