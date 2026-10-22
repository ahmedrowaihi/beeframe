import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { SOURCES } from "beeframe/encoder/Sources"

export default () => {
  const missing = [...SOURCES, "spatial-mv-hevc.mp4", "spatial-mv-hevc-progressive.mp4", "imsc-timed-text.mxf"].filter((source) => !existsSync(join(import.meta.dirname, "assets", source)))
  if (missing.length > 0) throw new Error(`assets/ lacks ${missing.join(", ")}: run \`pnpm make-assets\``)
  if (spawnSync("mp4decrypt").error !== undefined) throw new Error("mp4decrypt is not on PATH: install Bento4")
}
