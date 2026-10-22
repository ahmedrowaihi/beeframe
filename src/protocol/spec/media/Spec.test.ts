import { type Json } from "beeframe/base/Json"
import { assert, describe, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { FAULTS_MAX, HEADER_VALUE_MAX, HEADERS_MAX, NAME_MAX, ScenarioSpec, STITCHES_MAX } from "./Spec.ts"

const decode = (input: Json) => decodeOrThrow(ScenarioSpec, input)

describe("ScenarioSpec", () => {
  it("a generated stream with nothing else is a clear 720p stream with no faults", () => {
    assert.deepStrictEqual(decode({ stream: { kind: "generated" } }), {
      name: "",
      stream: {
        kind: "generated",
        codec: "avc1",
        renditions: ["720p"],
        audio: "demuxed",
        frameRate: "25",
        dynamicRange: "sdr",
        container: "cmaf",
        addressing: "segmented",
        drm: null,
        subtitles: null,
        segmentSeconds: 2,
        live: null
      },
      faults: [],
      stitches: []
    })
  })

  it("a stitch fills its defaults: one break, the nearest clip, spliced delivery, reset timestamps, no signal", () => {
    const { stitches } = decode({ stream: { kind: "proxy", url: "https://example.com/a.m3u8" }, stitches: [{ at: 10, duration: 10 }] })
    assert.deepStrictEqual(stitches, [{
      at: 10,
      every: null,
      duration: 10,
      clip: null,
      delivery: "spliced",
      assetList: { duration: "number" },
      timestamps: "reset",
      signal: "none",
      scte35: { command: "splice_insert", hls: ["daterange", "cue"] }
    }])
    assert.strictEqual(decode({ stream: { kind: "generated" }, stitches: [{ at: 0, duration: 10, delivery: "interstitial" }] }).stitches[0]!.delivery, "interstitial")
    assert.throws(() => decode({ stream: { kind: "generated" }, stitches: [{ at: 0, duration: 10, delivery: "clientside" }] }))
    assert.throws(() => decode({ stream: { kind: "generated" }, stitches: [{ at: 0, duration: 61 }] }))
    assert.throws(() => decode({ stream: { kind: "generated" }, stitches: [{ at: 0, duration: 10, signal: "scte35", scte35: { command: "segmentation" } }] }))
    assert.throws(() => decode({ stream: { kind: "generated" }, stitches: [{ at: 0, duration: 10, signal: "scte35", scte35: { hls: [] } }] }))
    assert.deepStrictEqual(decode({ stream: { kind: "generated" }, stitches: [{ at: 0, duration: 10, signal: "scte35", scte35: { hls: ["oatcls"] } }] }).stitches[0]!.scte35, { command: "splice_insert", hls: ["oatcls"] })
  })

  it("SCTE-35 faults need a stitch that sends SCTE-35", () => {
    const stream = { kind: "generated" }
    for (const kind of ["scte35-bad-crc", "scte35-pts-wrap"] as const) {
      assert.throws(() => decode({ stream, faults: [{ kind }], stitches: [{ at: 0, duration: 10, signal: "daterange" }] }), /no stitch has signal scte35/)
      assert.deepStrictEqual(decode({ stream, faults: [{ kind }], stitches: [{ at: 0, duration: 10, signal: "scte35" }] }).faults, [{ kind }])
    }
  })

  it("an interstitial-asset fault needs a break the player fetches itself", () => {
    const stream = { kind: "generated" }
    const fault = { kind: "interstitial-asset", status: 503 } as const
    assert.throws(() => decode({ stream, faults: [fault], stitches: [{ at: 0, duration: 10 }] }), /no stitch has delivery interstitial/)
    assert.throws(() => decode({ stream, faults: [fault] }), /no stitch has delivery interstitial/)
    assert.deepStrictEqual(decode({ stream, faults: [fault], stitches: [{ at: 0, duration: 10, delivery: "interstitial" }] }).faults, [fault])
    assert.throws(() => decode({ stream, faults: [{ kind: "interstitial-asset", status: 200 }], stitches: [{ at: 0, duration: 10, delivery: "interstitial" }] }))
  })

  it("an init-mismatch fault needs a generated VOD ladder of two or more renditions, and a segment after the first", () => {
    const fault = { kind: "init-mismatch", segment: 3 } as const
    const stream = { kind: "generated", renditions: ["720p", "360p"] }
    assert.deepStrictEqual(decode({ stream, faults: [fault] }).faults, [{ ...fault, track: "video" }])
    for (const bad of [{ kind: "generated" }, { ...stream, live: { duration: null } }, { ...stream, addressing: "byterange-listed" }, { kind: "proxy", url: "https://cdn.example/a.m3u8" }]) {
      assert.throws(() => decode({ stream: bad, faults: [fault] }), /init-mismatch needs/)
    }
    assert.throws(() => decode({ stream, faults: [fault], stitches: [{ at: 0, duration: 10 }] }), /init-mismatch needs/)
    assert.throws(() => decode({ stream, faults: [{ kind: "init-mismatch", segment: 1 }] }))
  })

  it("a decode-order fault needs fragmented MP4 segments, whose composition offsets it zeroes", () => {
    const fault = { kind: "decode-order", segment: 2 } as const
    assert.throws(() => decode({ stream: { kind: "generated", container: "ts" }, faults: [fault] }), /decode-order zeroes/)
    assert.deepStrictEqual(decode({ stream: { kind: "generated" }, faults: [fault] }).faults, [{ ...fault, track: "video" }])
    assert.lengthOf(decode({ stream: { kind: "proxy", url: "https://cdn.example/a.m3u8" }, faults: [fault] }).faults, 1)
  })

  it("a playlist fault needs a relayed playlist to rewrite", () => {
    const fault = { kind: "stale-playlist", segment: 2, seconds: 5 } as const
    assert.throws(() => decode({ stream: { kind: "generated", live: {} }, faults: [fault] }), /needs stream kind proxy/)
    assert.lengthOf(decode({ stream: { kind: "proxy", url: "https://cdn.example/a.m3u8" }, faults: [fault] }).faults, 1)
  })

  it("an asset-list fault needs a break whose asset list exists", () => {
    const stream = { kind: "generated" }
    for (const kind of ["interstitial-list-malformed", "interstitial-list-empty"] as const) {
      assert.throws(() => decode({ stream, faults: [{ kind }], stitches: [{ at: 0, duration: 10 }] }), /no stitch has delivery interstitial-list/)
      assert.throws(
        () => decode({ stream, faults: [{ kind }], stitches: [{ at: 0, duration: 10, delivery: "interstitial" }] }),
        /no stitch has delivery interstitial-list/
      )
      assert.deepStrictEqual(decode({ stream, faults: [{ kind }], stitches: [{ at: 0, duration: 10, delivery: "interstitial-list" }] }).faults, [{ kind }])
    }
  })

  it("fills drm and live defaults inside their objects", () => {
    const { stream } = decode({ stream: { kind: "generated", drm: { system: "widevine" }, live: {} } })
    if (stream.kind !== "generated") return assert.fail("decoded as a proxy")
    assert.deepStrictEqual(stream.drm, { system: "widevine", scheme: "cenc", keys: "single" })
    assert.deepStrictEqual(stream.live, { lowLatency: false, partSeconds: 0.5, window: 6, duration: null })
  })

  it("stream shape takes only the listed segment and part lengths, and a window of 3 to 30", () => {
    assert.deepInclude(decode({ stream: { kind: "generated", segmentSeconds: 6, live: { partSeconds: 1, window: 30 } } }).stream, { segmentSeconds: 6, live: { lowLatency: false, partSeconds: 1, window: 30, duration: null } })
    for (const stream of [{ segmentSeconds: 3 }, { live: { window: 2 } }, { live: { window: 31 } }, { live: { partSeconds: 0.25 } }, { live: { window: 6.5 } }]) {
      assert.throws(() => decode({ stream: { kind: "generated", ...stream } }), undefined, undefined, JSON.stringify(stream))
    }
  })

  it("faults decode by kind with their defaults", () => {
    const { faults } = decode({
      stream: { kind: "generated" },
      faults: [{ kind: "status", status: 404, segment: 3 }, { kind: "delay", ms: 10_000 }, { kind: "ignore-range" }]
    })
    assert.deepStrictEqual(faults, [
      { kind: "status", status: 404, segment: 3, track: "video" },
      { kind: "delay", ms: 10_000, track: "video" },
      { kind: "ignore-range" }
    ])
  })

  it("a stream decodes by its required kind: proxy as a proxy with a normalised URL and no headers by default", () => {
    assert.deepStrictEqual(decode({ stream: { kind: "proxy", url: "HTTPS://Example.com:443/live/a.m3u8" } }).stream, {
      kind: "proxy",
      url: "https://example.com/live/a.m3u8",
      headers: {}
    })
    assert.throws(() => decode({ stream: { codec: "hvc1" } }))
    assert.throws(() => decode({}))
  })

  it("rejects what cannot be generated or injected", () => {
    assert.throws(() => decode({ stream: { kind: "proxy" } }))
    assert.throws(() => decode({ stream: { kind: "proxy", url: "file:///etc/passwd" } }))
    assert.throws(() => decode({ stream: { kind: "proxy", url: "/relative.m3u8" } }))
    assert.throws(() => decode({ stream: { kind: "generated", codec: "vp9" } }))
    assert.throws(() => decode({ stream: { kind: "generated", renditions: [] } }))
    assert.throws(() => decode({ stream: { kind: "generated" }, faults: [{ kind: "status", status: 200, segment: 1 }] }))
    assert.throws(() => decode({ stream: { kind: "generated" }, faults: [{ kind: "status", status: 404, segment: 0 }] }))
    assert.throws(() => decode({ stream: { kind: "generated" }, faults: [{ kind: "explode" }] }))
  })

  it("bounds every list, label and header map a request can grow", () => {
    const generated = { kind: "generated" } as const
    const proxy = { kind: "proxy", url: "https://example.com/a.m3u8" } as const
    assert.throws(() => decode({ stream: { ...generated, renditions: ["720p", "720p"] } }))
    assert.throws(() => decode({ stream: { ...generated, renditions: ["144p", "360p", "720p", "1080p", "2160p", "720p"] } }))
    assert.doesNotThrow(() => decode({ stream: { ...generated, renditions: ["144p", "360p", "720p", "1080p", "2160p"] } }))
    assert.throws(() => decode({ stream: generated, name: "x".repeat(NAME_MAX + 1) }))
    assert.doesNotThrow(() => decode({ stream: generated, name: "x".repeat(NAME_MAX) }))
    assert.throws(() => decode({ stream: generated, faults: Array.from({ length: FAULTS_MAX + 1 }, () => ({ kind: "status", status: 404, segment: 1 })) }))
    assert.throws(() => decode({ stream: generated, stitches: Array.from({ length: STITCHES_MAX + 1 }, () => ({ at: 0, duration: 10 })) }))
    const headers = (count: number, size: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`h${i}`, "v".repeat(size)]))
    assert.throws(() => decode({ stream: { ...proxy, headers: headers(HEADERS_MAX + 1, 1) } }))
    assert.throws(() => decode({ stream: { ...proxy, headers: headers(1, HEADER_VALUE_MAX + 1) } }))
    assert.doesNotThrow(() => decode({ stream: { ...proxy, headers: headers(HEADERS_MAX, HEADER_VALUE_MAX) } }))
  })
})
