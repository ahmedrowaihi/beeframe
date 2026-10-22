import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { ASSETS, assetAt } from "./tools/conformance/repository.ts"

const TOOLS = [["mp4decrypt", "Bento4"], ["ffprobe", "FFmpeg"], ["ffmpeg", "FFmpeg"], ["vmaf", "libvmaf"]] as const

export default () => {
  const missing = ASSETS.filter((asset) => !existsSync(assetAt(asset)))
  if (missing.length > 0) throw new Error(`assets/ lacks ${missing.join(", ")}: run \`pnpm make-assets\``)
  for (const [tool, from] of TOOLS) {
    if (spawnSync(tool, ["-version"]).error !== undefined) throw new Error(`${tool} is not on PATH: install ${from}`)
  }
}
