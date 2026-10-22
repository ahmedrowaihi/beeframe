import { key, kid } from "beeframe/packager/fixtures/Ts"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { INGEST_DEFAULTS, type PushFailure } from "beeframe/ingest/Ingest"
import { staticProtection } from "beeframe/packager/drm/Domain"
import { serve, SERVE_DEFAULTS } from "beeframe/packager/Serve"
import { LIVE_MANIFESTS, streamsOf } from "beeframe/packager/Stream"
import { fileFetch, fileUrl } from "../files.ts"
import { rejectionOf } from "beeframe/gen/Testing"
import { liveOriginOf, served } from "./Served.ts"

const DOLBY_VISION = fileUrl(fileURLToPath(new URL("fixtures/dolby-vision-8.1.mp4", import.meta.resolve("beeframe/packager/Engine"))))

const cenc = staticProtection({
  scheme: "cenc",
  kid,
  key,
  systems: ["clearkey"]
})

/** The fixture's CMAF init and first segment, as a contribution encoder would push them; `dv-cenc` encrypted. */
const cmafOf = async (name: "dv" | "dv-cenc") => {
  const source = { files: [DOLBY_VISION] }
  const origin = serve({ ...SERVE_DEFAULTS, fetch: fileFetch, streamOf: streamsOf({ dv: { source }, "dv-cenc": { source, protection: () => cenc } }) })
  try {
    const read = async (file: string) => new Uint8Array(await (await origin.fetch(new Request(`http://origin.test/${name}/v0/${file}`))).arrayBuffer())
    const playlist = new TextDecoder().decode(await read("index.m3u8"))
    return { init: await read("init.mp4"), segment: await read(playlist.match(/^\S+\.m4s$/m)![0]) }
  } finally {
    await origin.close()
  }
}

const liveOrigin = () => liveOriginOf({
  ingest: { ...INGEST_DEFAULTS, windowSeconds: 30 },
  streamOf: (name, { ingest }) => ({ source: { live: ingest.liveSourceOf(name), manifests: LIVE_MANIFESTS } })
})

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const pushedAndServed = async (dropDolbyVision: boolean) => {
  const { init, segment } = await cmafOf("dv")
  const pushed = dropDolbyVision ? new Uint8Array(Buffer.from(Buffer.from(init).toString("latin1").replace("dvvC", "free"), "latin1")) : init
  await using live = liveOrigin()
  await live.receiver.put("ch/v0/init.cmfv", pushed, null)
  await live.receiver.put("ch/v0/1.cmfv", segment, null)
  const variant = text((await served(live.origin, "ch", "master.m3u8")).body).split("\n").find((line) => line.startsWith("#EXT-X-STREAM-INF:"))!
  return { variant, mpd: text((await served(live.origin, "ch", "manifest.mpd")).body) }
}

describe("a live channel describes its track from the init a publisher pushed", () => {
  it("HDR10: VIDEO-RANGE=PQ and the CICP properties of BT.2020 under PQ", async () => {
    const { mpd, variant } = await pushedAndServed(true)
    assert.include(variant, "VIDEO-RANGE=PQ")
    assert.notInclude(variant, "SUPPLEMENTAL-CODECS")
    assert.include(mpd, '<SupplementalProperty schemeIdUri="urn:mpeg:mpegB:cicp:ColourPrimaries" value="9"')
    assert.include(mpd, '<SupplementalProperty schemeIdUri="urn:mpeg:mpegB:cicp:TransferCharacteristics" value="16"')
    assert.include(mpd, '<SupplementalProperty schemeIdUri="urn:mpeg:mpegB:cicp:MatrixCoefficients" value="9"')
  })

  it("Dolby Vision 8.1: its HEVC base, with the Dolby Vision layer as a supplemental codec of brand db1p", async () => {
    const { mpd, variant } = await pushedAndServed(false)
    assert.include(variant, 'CODECS="hvc1.2.4.L30.90"')
    assert.include(variant, 'SUPPLEMENTAL-CODECS="dvh1.08.01/db1p"')
    assert.include(variant, "VIDEO-RANGE=PQ")
    assert.include(mpd, 'scte214:supplementalCodecs="dvh1.08.01"')
  })

  it("refuses an init that states encryption, which it cannot decrypt to re-package", async () => {
    const { init } = await cmafOf("dv-cenc")
    await using live = liveOrigin()
    const refused = await rejectionOf<PushFailure>(live.receiver.ingest.put("ch/v0/init.cmfv", init, null))
    assert.strictEqual(refused._tag, "UnsupportedMedia")
    assert.include(refused.error, "ch/v0/init.cmfv is encrypted (cenc in its init)")
  })
})
