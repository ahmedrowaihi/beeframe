import { type Result } from "beeframe/base/Result"
import { bytesOfHex } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { DOMParser, type Element } from "@xmldom/xmldom"
import { parsePsshBoxContents, psshContentsOffset } from "mediabunny"
import { staticProtection, SYSTEM_ID } from "beeframe/packager/drm/Domain"
import type { IndexedRendition, SegmentIndex } from "./Engine.ts"
import { codecPrivateDataOf, LOOKAHEAD_FRAGMENTS, smoothManifestOf, smoothSegmentOf } from "./Smooth.ts"

const SMOOTH_TIMESCALE = 10_000_000

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!

const segmentsOf = (durations: ReadonlyArray<number>, from = 0) => {
  let start = from
  return durations.map((duration, at) => {
    const segment = { n: at + 1, start, duration, decodeTime: 0, location: { _tag: "InFile" as const, begin: 0, end: 0 } }
    start += duration
    return segment
  })
}

const VIDEO_DURATIONS = [2, 2, 2, 1.5, 2, 2, 0.5]

const rendition = (over: Partial<IndexedRendition> & Pick<IndexedRendition, "id" | "kind">): IndexedRendition => ({
  trackId: 1,
  timescale: 90_000,
  init: { _tag: "InFile", begin: 0, end: 99 },
  codecs: over.kind === "video" ? "avc1.64001f" : "mp4a.40.2",
  bandwidth: 1_000_000,
  width: null,
  height: null,
  language: null,
  segments: segmentsOf(VIDEO_DURATIONS),
  ...over
})

const index: SegmentIndex = {
  stream: "t",
  renditions: [
    rendition({ id: "v0", kind: "video", bandwidth: 3_000_000, width: 1280, height: 720 }),
    rendition({ id: "v1", kind: "video", bandwidth: 800_000, width: 640, height: 360, codecs: "hvc1.1.6.L93.B0" }),
    rendition({ id: "a0", kind: "audio", bandwidth: 128_000, channels: 2, sampleRate: 48_000, segments: segmentsOf([4, 4, 4]) })
  ]
}

const PRIVATES = new Map([["v0", "00000001AA"], ["v1", "00000001BB"], ["a0", "1190"]])

const written = (built: Result<string, ReadonlyArray<string>>) => {
  if (!built.ok) throw new Error(built.error.join("; "))
  return new DOMParser().parseFromString(built.value, "text/xml").documentElement!
}

const childrenOf = (parent: Element, name: string) => Array.from(parent.getElementsByTagName(name))

/** Each chunk's start, by reading `t`, `d` and `r` as a player does. */
const startsOf = (stream: Element) => {
  const starts: Array<number> = []
  let next = 0
  for (const c of childrenOf(stream, "c")) {
    const t = c.getAttribute("t")
    if (t !== null) next = Number(t)
    for (let repeat = 0; repeat < Number(c.getAttribute("r") ?? 1); repeat++) {
      starts.push(next)
      next += Number(c.getAttribute("d"))
    }
  }
  return { starts, end: next }
}

describe("smoothManifestOf", () => {
  it("states a StreamIndex per kind and a QualityLevel per rendition, each with its FourCC and CodecPrivateData", () => {
    const root = written(smoothManifestOf(index, PRIVATES, undefined, undefined, "compact"))
    assert.strictEqual(root.getAttribute("TimeScale"), String(SMOOTH_TIMESCALE))
    assert.strictEqual(root.getAttribute("Duration"), String(12 * SMOOTH_TIMESCALE))
    assert.isNull(root.getAttribute("IsLive"))
    const [video, audio] = childrenOf(root, "StreamIndex")
    assert.strictEqual(video!.getAttribute("Type"), "video")
    assert.strictEqual(video!.getAttribute("Url"), "QualityLevels({bitrate})/Fragments(video={start time})")
    assert.strictEqual(video!.getAttribute("MaxWidth"), "1280")
    assert.deepStrictEqual(childrenOf(video!, "QualityLevel").map((level) => [level.getAttribute("Bitrate"), level.getAttribute("FourCC"), level.getAttribute("CodecPrivateData"), level.getAttribute("MaxHeight")]), [
      ["3000000", "H264", "00000001AA", "720"],
      ["800000", "HVC1", "00000001BB", "360"]
    ])
    const [aac] = childrenOf(audio!, "QualityLevel")
    assert.deepStrictEqual(["FourCC", "AudioTag", "Channels", "SamplingRate", "CodecPrivateData"].map((name) => aac!.getAttribute(name)), ["AACL", "255", "2", "48000", "1190"])
  })

  it("states one continuous chunk timeline per StreamIndex, every chunk where its segment starts", () => {
    const root = written(smoothManifestOf(index, PRIVATES, undefined, undefined, "compact"))
    const [video, audio] = childrenOf(root, "StreamIndex")
    const timeline = startsOf(video!)
    assert.deepStrictEqual(timeline.starts, index.renditions[0]!.segments.map(({ start }) => start * SMOOTH_TIMESCALE))
    assert.strictEqual(timeline.end, 12 * SMOOTH_TIMESCALE)
    assert.strictEqual(video!.getAttribute("Chunks"), String(VIDEO_DURATIONS.length))
    assert.deepStrictEqual(childrenOf(video!, "c").map((c) => c.getAttribute("r")), ["3", null, "2", null])
    assert.deepStrictEqual(startsOf(audio!).starts, [0, 4, 8].map((seconds) => seconds * SMOOTH_TIMESCALE))
  })

  it("states every chunk's t and d under the full layout, the same timeline the compact one runs", () => {
    const [full] = childrenOf(written(smoothManifestOf(index, PRIVATES, undefined, undefined, "full")), "StreamIndex")
    const [compact] = childrenOf(written(smoothManifestOf(index, PRIVATES, undefined, undefined, "compact")), "StreamIndex")
    const chunks = childrenOf(full!, "c")
    assert.lengthOf(chunks, VIDEO_DURATIONS.length)
    assert.isTrue(chunks.every((c) => c.getAttribute("t") !== null && c.getAttribute("r") === null))
    assert.deepStrictEqual(startsOf(full!), startsOf(compact!))
  })

  it("states a live window: IsLive, the DVR window in ticks, and holds back the LOOKAHEAD_FRAGMENTS last written", () => {
    const live: SegmentIndex = { ...index, renditions: index.renditions.map((each) => ({ ...each, segments: segmentsOf([2, 2, 2], 1000) })) }
    const root = written(smoothManifestOf(live, PRIVATES, undefined, { dvrWindow: 30 }, "compact"))
    assert.strictEqual(root.getAttribute("IsLive"), "TRUE")
    assert.strictEqual(root.getAttribute("Duration"), "0")
    assert.strictEqual(root.getAttribute("DVRWindowLength"), String(30 * SMOOTH_TIMESCALE))
    assert.strictEqual(root.getAttribute("LookAheadFragmentCount"), String(LOOKAHEAD_FRAGMENTS))
    assert.deepStrictEqual(startsOf(childrenOf(root, "StreamIndex")[0]!).starts, [1000 * SMOOTH_TIMESCALE])
  })

  it("names each audio language its own StreamIndex", () => {
    const dubbed: SegmentIndex = { ...index, renditions: [...index.renditions, rendition({ id: "a1", kind: "audio", trackId: 2, language: "fr", segments: segmentsOf([4, 4, 4]) })] }
    const root = written(smoothManifestOf(dubbed, new Map([...PRIVATES, ["a1", "1190"]]), undefined, undefined, "compact"))
    assert.deepStrictEqual(childrenOf(root, "StreamIndex").map((each) => each.getAttribute("Name")), ["video", "audio", "audio_fr"])
  })

  it("carries the PlayReady Object of the stream's PlayReady PSSH as its ProtectionHeader", () => {
    const protection = staticProtection({ scheme: "cenc", kid, key, systems: ["widevine", "playready"] })
    const root = written(smoothManifestOf(index, PRIVATES, protection, undefined, "compact"))
    const [header] = childrenOf(root, "ProtectionHeader")
    assert.strictEqual(header!.getAttribute("SystemID"), "9A04F079-9840-4286-AB92-E65BE0885F95")
    const pssh = protection.systems.find(({ uuid }) => uuid === SYSTEM_ID.playready)!.pssh!
    assert.deepStrictEqual(Uint8Array.from(Buffer.from(header!.textContent!, "base64")), parsePsshBoxContents(pssh.subarray(psshContentsOffset(pssh))).data)
  })

  it("refuses what MSS cannot state, with every reason", () => {
    const refusals = (built: Result<string, ReadonlyArray<string>>) => (built.ok ? "" : built.error.join("; "))
    assert.include(refusals(smoothManifestOf(index, PRIVATES, staticProtection({ scheme: "cbcs", kid, key, systems: ["playready"] }), undefined, "compact")), "cenc only")
    assert.include(refusals(smoothManifestOf(index, PRIVATES, staticProtection({ scheme: "cenc", kid, key, systems: ["widevine"] }), undefined, "compact")), "only PlayReady")
    const shared: SegmentIndex = { ...index, renditions: index.renditions.map((each) => ({ ...each, bandwidth: 1 })) }
    assert.include(refusals(smoothManifestOf(shared, PRIVATES, undefined, undefined, "compact")), "share a bitrate")
    const [v0, v1, a0] = index.renditions
    const misaligned: SegmentIndex = { ...index, renditions: [v0!, { ...v1!, segments: segmentsOf([3, 3, 3]) }, a0!] }
    assert.include(refusals(smoothManifestOf(misaligned, PRIVATES, undefined, undefined, "compact")), "cut at different times")
    const opus: SegmentIndex = { ...index, renditions: [v0!, { ...a0!, codecs: "opus" }] }
    assert.include(refusals(smoothManifestOf(opus, PRIVATES, undefined, undefined, "compact")), "no MSS FourCC")
  })
})

describe("smoothSegmentOf", () => {
  it("finds the rendition by its bitrate and the segment by its start in ticks", () => {
    assert.deepStrictEqual(smoothSegmentOf(index, { name: "video", bitrate: 800_000, time: 7.5 * SMOOTH_TIMESCALE }, 0), {
      rendition: "v1",
      n: 5,
      trackId: 1,
      timing: { time: 7.5 * SMOOTH_TIMESCALE, duration: 2 * SMOOTH_TIMESCALE },
      following: []
    })
    assert.strictEqual(smoothSegmentOf(index, { name: "audio", bitrate: 128_000, time: 0 }, 0)?.n, 1)
  })

  it("names the lookahead fragments after the one asked for, and nothing when fewer follow it", () => {
    assert.deepStrictEqual(smoothSegmentOf(index, { name: "video", bitrate: 800_000, time: 7.5 * SMOOTH_TIMESCALE }, 2)?.following, [
      { time: 9.5 * SMOOTH_TIMESCALE, duration: 2 * SMOOTH_TIMESCALE },
      { time: 11.5 * SMOOTH_TIMESCALE, duration: 0.5 * SMOOTH_TIMESCALE }
    ])
    assert.isUndefined(smoothSegmentOf(index, { name: "video", bitrate: 800_000, time: 9.5 * SMOOTH_TIMESCALE }, 2))
  })

  it("finds nothing off a chunk's start or at an unlisted bitrate", () => {
    assert.isUndefined(smoothSegmentOf(index, { name: "video", bitrate: 800_000, time: 1 }, 0))
    assert.isUndefined(smoothSegmentOf(index, { name: "video", bitrate: 128_000, time: 0 }, 0))
  })
})

describe("codecPrivateDataOf", () => {
  it("writes an avcC's SPS and PPS behind start codes", () => {
    const avcC = Uint8Array.from([1, 0x64, 0, 0x1f, 0xff, 0xe1, 0, 3, 0x67, 0x64, 0x1f, 1, 0, 2, 0x68, 0xee])
    assert.strictEqual(codecPrivateDataOf(index.renditions[0]!, avcC), "0000000167641F0000000168EE")
  })

  it("writes an hvcC's VPS, SPS and PPS behind start codes", () => {
    const hvcC = new Uint8Array([...Array.from({ length: 22 }, () => 0), 3, 0x20, 0, 1, 0, 1, 0x40, 0x21, 0, 1, 0, 1, 0x42, 0x22, 0, 1, 0, 1, 0x44])
    assert.strictEqual(codecPrivateDataOf(index.renditions[1]!, hvcC), "000000014000000001420000000144")
  })

  it("writes an audio record as it is", () => {
    assert.strictEqual(codecPrivateDataOf(index.renditions[2]!, Uint8Array.from([0x11, 0x90])), "1190")
  })
})
