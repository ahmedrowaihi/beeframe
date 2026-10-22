import { createHash } from "node:crypto"
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs"
import { ALL_FORMATS, BufferSource, Conversion, FilePathTarget, Input, Mp4OutputFormat, Output } from "mediabunny"
import { join } from "node:path"
import { run, NEVER } from "beeframe/gen/Gen"
import { SOURCES } from "beeframe/encoder/Sources"
import { encoderOf } from "beeframe/studio/core/media/Encoder"
import { mediaWorkersOf } from "beeframe/studio/core/media/MediaWorker"
import { coreOptionsAt } from "beeframe/studio/core/platform/Options"

const force = process.argv.includes("--force")
const assetsDir = process.env.ASSETS_DIR ?? "./assets"
const { media } = coreOptionsAt({ dataDir: "./data", assetsDir, cacheDir: process.env.CACHE_DIR ?? "./cache" })
const SPATIAL = "https://devstreaming-cdn.apple.com/videos/streaming/examples/immersive-media/spatialLighthouseFlowersWaves/SpatialLighthouseFlowersWWDC_Vid_Variant_5"
const TIMED_TEXT = "https://raw.githubusercontent.com/Netflix/photon/96c566f768028bcbe8da711b2f92419e108a8abf/src/test/resources/TestIMP/TimedTextImageAndTextProfile/Plugfest_IMSC_text_IMP1_01_en_tt.mxf"
const TIMED_TEXT_SHA256 = "ee6276e143554a753b5e926efae10a1b4a7a603f831d88fc5057ce4bb12d7eb4"
const bytesAt = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer())
const workers = mediaWorkersOf(media)
const encoder = encoderOf(media, workers)

try {
  for (const source of SOURCES) {
    const file = join(assetsDir, source)
    if (existsSync(file) && !force) {
      console.log(`  ${source.padEnd(16)} exists, skipped (--force to rewrite)`)
      continue
    }
    rmSync(file, { force: true })
    const started = performance.now()
    const written = await run(encoder.source(source), NEVER)
    if (!written.ok) throw new Error(`${source}: ${written.error.reason}`)
    console.log(`  ${source.padEnd(16)} ${(statSync(file).size / 1e6).toFixed(1).padStart(5)} MB  ${((performance.now() - started) / 1000).toFixed(1)}s`)
  }
  const spatial = join(assetsDir, "spatial-mv-hevc.mp4")
  if (!existsSync(spatial) || force) {
    const fragmented = Buffer.concat([await bytesAt(`${SPATIAL}/fileSequence0.mp4`), await bytesAt(`${SPATIAL}/fileSequence1.m4s`)])
    writeFileSync(spatial, fragmented)
    using input = new Input({ source: new BufferSource(fragmented), formats: ALL_FORMATS })
    const output = new Output({ format: new Mp4OutputFormat(), target: new FilePathTarget(join(assetsDir, "spatial-mv-hevc-progressive.mp4")) })
    await (await Conversion.init({ input, output })).execute()
    console.log(`  spatial-mv-hevc  Apple's MV-HEVC spatial video example, its first segment, fragmented and progressive`)
  }
  const timedText = join(assetsDir, "imsc-timed-text.mxf")
  if (!existsSync(timedText) || force) {
    const bytes = await bytesAt(TIMED_TEXT)
    const digest = createHash("sha256").update(bytes).digest("hex")
    if (digest !== TIMED_TEXT_SHA256) throw new Error(`imsc-timed-text.mxf: photon's plugfest IMSC timed text track file hashed ${digest}, not ${TIMED_TEXT_SHA256}`)
    writeFileSync(timedText, bytes)
    console.log(`  imsc-timed-text  photon's plugfest IMSC 1.1 text profile timed text track file (Apache-2.0 repository)`)
  }
} finally {
  await workers.close()
}
