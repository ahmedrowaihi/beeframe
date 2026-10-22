import { assert, describe, it } from "vitest"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture, responseOf } from "./fixtures/Served.ts"
import { type Stream, streamsOf } from "./Stream.ts"

const VIDEO = fixture("cmaf-video-sidx.mp4")
const AUDIO = fixture("cmaf-audio-sidx.mp4")

const servedWith = async <A>(over: Partial<Stream>, run: (get: (path: string) => ReturnType<typeof responseOf>) => Promise<A>) => {
  const origin = serve({ ...FILE_DEFAULTS, streamOf: streamsOf({ s: { source: { files: [VIDEO, AUDIO] }, ...over } }) })
  try {
    return await run((path) => responseOf(origin, "s", path))
  } finally {
    await origin.close()
  }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

describe("DASH segment addressing", () => {
  it("names each segment by its S@t under time-with-timeline, and serves it at the path the template writes", () =>
    servedWith({ segmentTemplateFormat: "time-with-timeline" }, async (get) => {
      const mpd = text((await get("manifest.mpd")).body)
      assert.include(mpd, `media="v0/t$Time$.m4s"`)
      assert.notInclude(mpd, "$Number$")
      const starts = [...mpd.matchAll(/<SegmentTemplate media="v0[\s\S]*?<\/SegmentTemplate>/g)][0]![0].match(/<S t="(\d+)" d="(\d+)"/)!
      const second = Number(starts[1]) + Number(starts[2])
      const [byTime, byNumber] = await Promise.all([get(`v0/t${second}.m4s`), get("v0/2.m4s")])
      assert.strictEqual(byTime.status, 200)
      assert.deepStrictEqual(byTime.body, byNumber.body)
      assert.strictEqual((await get(`v0/t${second + 1}.m4s`)).status, 404)
    }))

  it("templates by number under number-with-timeline, and lists each segment without either", async () => {
    await servedWith({ segmentTemplateFormat: "number-with-timeline" }, async (get) => assert.include(text((await get("manifest.mpd")).body), `media="v0/$Number$.m4s"`))
    await servedWith({}, async (get) => assert.notInclude(text((await get("manifest.mpd")).body), "<SegmentTemplate"))
  })

  it("states one SegmentTemplate per AdaptationSet under compactness standard", () =>
    servedWith({ segmentTemplateFormat: "time-with-timeline", compactness: "standard" }, async (get) => {
      const mpd = text((await get("manifest.mpd")).body)
      assert.include(mpd, `media="$RepresentationID$/t$Time$.m4s"`)
      assert.strictEqual(mpd.match(/<SegmentTemplate/g)?.length, mpd.match(/<AdaptationSet/g)?.length)
    }))
})
