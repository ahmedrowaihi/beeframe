import { assert, describe, it } from "vitest"
import { bytesOfHex } from "beeframe/base/Bytes"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { boxAt } from "beeframe/scte35/Emsg"
import { serve } from "./Serve.ts"
import { FILE_DEFAULTS, fixture, responseOf, within } from "./fixtures/Served.ts"
import type { Stream } from "./Stream.ts"

const kid = bytesOfHex("101112131415161718191a1b1c1d1e1f")!
const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!
const SOURCE: Stream["source"] = { files: [fixture("cmaf-video-sidx.mp4"), fixture("cmaf-audio-sidx.mp4")] }

const fourCcs = (bytes: Uint8Array, from = 0, to = bytes.length): ReadonlyArray<string> => {
  const found: Array<string> = []
  for (let at = from; at + 8 <= to;) {
    const box = boxAt(bytes, at)
    if (box === null || !Number.isFinite(box.size) || box.size < 8) break
    found.push(box.type)
    if (box.type === "moof" || box.type === "traf") found.push(...fourCcs(bytes, at + 8, at + box.size))
    at += box.size
  }
  return found
}

const mdatOf = (bytes: Uint8Array) => {
  for (let at = 0; at + 8 <= bytes.length;) {
    const box = boxAt(bytes, at)!
    if (box.type === "mdat") return bytes.subarray(at, at + box.size)
    at += box.size
  }
  throw new Error("no mdat")
}

const servedOf = (stream: Stream) => serve({ ...FILE_DEFAULTS, streamOf: ({ name }) => (name === "vod" ? stream : undefined) })

describe("clearLeadSegments", () => {
  for (const scheme of ["cenc", "cbcs"] as const) {
    it(`serves a ${scheme} stream's first segments clear under its encrypted init, each sample in an unprotected seig group`, async () => {
      const protection = staticProtection({ scheme, kid, key, systems: ["clearkey"] })
      const stream: Stream = { source: SOURCE, protection: () => protection, clearLeadSegments: 1 }
      const plain = await within(servedOf({ source: SOURCE }), async (origin) => (await responseOf(origin, "vod", "v0/1.m4s")).body)
      const [led, init] = await within(servedOf(stream), async (origin) =>
        Promise.all([responseOf(origin, "vod", "v0/1.m4s"), responseOf(origin, "vod", "v0/init.mp4")].map(async (response) => (await response).body)))
      assert.isAbove(Buffer.from(init!).indexOf("tenc"), 0, "the init is the encrypted one")
      const boxes = fourCcs(led!)
      assert.includeMembers([...boxes], ["sbgp", "sgpd"])
      assert.notInclude(boxes, "senc")
      assert.isTrue(Buffer.from(mdatOf(led!)).equals(Buffer.from(mdatOf(plain))), "the samples are the clear ones")
      assert.isAbove(Buffer.from(led!).indexOf("seig"), 0)
    })
  }

  it("encrypts every segment after the lead, and a stream stating none stays encrypted throughout", async () => {
    const protection = staticProtection({ scheme: "cbcs", kid, key, systems: ["clearkey"] })
    await within(servedOf({ source: SOURCE, protection: () => protection, clearLeadSegments: 1 }), async (origin) => {
      assert.include(fourCcs((await responseOf(origin, "vod", "v0/2.m4s")).body), "senc")
    })
    await within(servedOf({ source: SOURCE, protection: () => protection }), async (origin) => {
      assert.include(fourCcs((await responseOf(origin, "vod", "v0/1.m4s")).body), "senc")
    })
  })
})
