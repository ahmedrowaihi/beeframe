import { assert, describe, it } from "vitest"
import { PMT_TABLE, sectionAt, TS_PACKET_BYTES } from "beeframe/ts"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture, responseOf } from "./fixtures/Served.ts"
import { type Stream, streamsOf } from "./Stream.ts"

const VIDEO = fixture("cmaf-video-sidx.mp4")
const AUDIO = fixture("cmaf-audio-sidx.mp4")

const servedOf = async (stream: Stream, paths: ReadonlyArray<string>) => {
  const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ s: stream }) })
  try {
    return await Promise.all(paths.map((path) => responseOf(origin, "s", path)))
  } finally {
    await origin.close()
  }
}

/** ISO/IEC 13818-1 2.6.18: every ISO_639_language_descriptor (tag 0x0a) the PMT states, as its language and `audio_type`. */
const languagesOf = (ts: Uint8Array) => {
  const packets = Array.from({ length: ts.length / TS_PACKET_BYTES }, (_, at) => ts.subarray(at * TS_PACKET_BYTES, (at + 1) * TS_PACKET_BYTES))
  const pmt = packets.map((packet) => packet.subarray(sectionAt(packet, 0))).find((section) => section[0] === PMT_TABLE)!
  const found: Array<{ readonly language: string; readonly audioType: number }> = []
  for (let at = 0; at + 6 <= pmt.length; at++) {
    if (pmt[at] === 0x0a && pmt[at + 1] === 4) found.push({ language: new TextDecoder("latin1").decode(pmt.subarray(at + 2, at + 5)), audioType: pmt[at + 5]! })
  }
  return found
}

describe("a stated audio description", () => {
  const plain: Stream = { source: { files: [VIDEO, AUDIO, AUDIO] }, segments: "ts" }
  const described: Stream = { ...plain, audioDescriptions: ["a1"] }

  it("is listed as one in HLS and DASH, and its MPEG-TS states audio_type 0x03, visual impaired commentary", async () => {
    const [master, mpd, main, ts] = await servedOf(described, ["master.m3u8", "manifest.mpd", "a0/2.ts", "a1/2.ts"])
    const text = new TextDecoder().decode(master!.body)
    assert.match(text, /#EXT-X-MEDIA:TYPE=AUDIO,[^\n]*NAME="a1",[^\n]*DEFAULT=NO,[^\n]*CHARACTERISTICS="public.accessibility.describes-video"/)
    assert.notMatch(text, /NAME="a0",[^\n]*CHARACTERISTICS/)
    const description = new TextDecoder().decode(mpd!.body).split("<AdaptationSet ").find((set) => set.startsWith(`id="audio-description"`))!
    assert.include(description, `<Accessibility schemeIdUri="urn:tva:metadata:cs:AudioPurposeCS:2007" value="1"/>`)
    assert.include(description, `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="description"/>`)
    assert.include(description, `<Representation id="a1"`)
    assert.deepStrictEqual(languagesOf(ts!.body).map(({ audioType }) => audioType), [3])
    assert.deepStrictEqual(languagesOf(main!.body), [])
    assert.notStrictEqual(ts!.headers.etag, (await servedOf({ ...described, audioDescriptions: [] }, ["a1/2.ts"]))[0]!.headers.etag)
  })

  it("states nothing by default", async () => {
    const [master, ts] = await servedOf(plain, ["master.m3u8", "a1/2.ts"])
    assert.notInclude(new TextDecoder().decode(master!.body), "CHARACTERISTICS")
    assert.deepStrictEqual(languagesOf(ts!.body), [])
  })
})
