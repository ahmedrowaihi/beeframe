import { createHash } from "node:crypto"
import { existsSync, renameSync, statSync, writeFileSync } from "node:fs"
import { ALL_FORMATS, BufferSource, Conversion, FilePathTarget, Input, Mp4OutputFormat, Output } from "mediabunny"
import { join } from "node:path"
import { SOURCES, writeSource } from "beeframe/encoder/Sources"
import type { ASSETS } from "./repository.ts"

const force = process.argv.includes("--force")
const assetsDir = process.env.ASSETS_DIR ?? "./assets"
const SPATIAL = "https://devstreaming-cdn.apple.com/videos/streaming/examples/immersive-media/spatialLighthouseFlowersWaves/SpatialLighthouseFlowersWWDC_Vid_Variant_5"
const TIMED_TEXT = "https://raw.githubusercontent.com/Netflix/photon/96c566f768028bcbe8da711b2f92419e108a8abf/src/test/resources/TestIMP/TimedTextImageAndTextProfile/Plugfest_IMSC_text_IMP1_01_en_tt.mxf"
const TIMED_TEXT_SHA256 = "ee6276e143554a753b5e926efae10a1b4a7a603f831d88fc5057ce4bb12d7eb4"
const bytesAt = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer())
const wanted = (file: (typeof ASSETS)[number]) => force || !existsSync(join(assetsDir, file))

for (const source of SOURCES) {
  if (!wanted(source)) {
    console.log(`  ${source.padEnd(16)} exists, skipped (--force to rewrite)`)
    continue
  }
  const file = join(assetsDir, source)
  const started = performance.now()
  await writeSource(source, `${file}.partial`, new AbortController().signal)
  renameSync(`${file}.partial`, file)
  console.log(`  ${source.padEnd(16)} ${(statSync(file).size / 1e6).toFixed(1).padStart(5)} MB  ${((performance.now() - started) / 1000).toFixed(1)}s`)
}
if (wanted("spatial-mv-hevc.mp4")) {
  const fragmented = Buffer.concat([await bytesAt(`${SPATIAL}/fileSequence0.mp4`), await bytesAt(`${SPATIAL}/fileSequence1.m4s`)])
  writeFileSync(join(assetsDir, "spatial-mv-hevc.mp4"), fragmented)
  using input = new Input({ source: new BufferSource(fragmented), formats: ALL_FORMATS })
  const output = new Output({ format: new Mp4OutputFormat(), target: new FilePathTarget(join(assetsDir, "spatial-mv-hevc-progressive.mp4")) })
  await (await Conversion.init({ input, output })).execute()
  console.log(`  spatial-mv-hevc  Apple's MV-HEVC spatial video example, its first segment, fragmented and progressive`)
}
if (wanted("imsc-timed-text.mxf")) {
  const bytes = await bytesAt(TIMED_TEXT)
  const digest = createHash("sha256").update(bytes).digest("hex")
  if (digest !== TIMED_TEXT_SHA256) throw new Error(`imsc-timed-text.mxf: photon's plugfest IMSC timed text track file hashed ${digest}, not ${TIMED_TEXT_SHA256}`)
  writeFileSync(join(assetsDir, "imsc-timed-text.mxf"), bytes)
  console.log(`  imsc-timed-text  photon's plugfest IMSC 1.1 text profile timed text track file (Apache-2.0 repository)`)
}
