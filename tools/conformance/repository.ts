import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { SOURCES } from "beeframe/encoder/Sources"

export const ROOT = join(import.meta.dirname, "..", "..")

/** Every file under `assets/` a test reads: the synthetic sources and the downloads `make-assets` writes. */
export const ASSETS = [...SOURCES, "spatial-mv-hevc.mp4", "spatial-mv-hevc-progressive.mp4", "imsc-timed-text.mxf"] as const

export const assetAt = (name: (typeof ASSETS)[number]) => join(ROOT, "assets", name)

/** Every Markdown file under `docs/`, the agent skill's among them. */
export const DOCS = readdirSync(join(ROOT, "docs"), { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".md")).map((file) => join(ROOT, "docs", file))

interface Tsconfig {
  readonly extends: string
  readonly compilerOptions: Readonly<Record<string, boolean | string | ReadonlyArray<string>>>
  readonly include: ReadonlyArray<string>
  readonly files: ReadonlyArray<string>
}

/** What `tsc` says of `tsconfig` written into `project` under the repository, `""` when it compiles; the project folder is removed after. */
export const tscErrorsOf = (project: string, tsconfig: Tsconfig) => {
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify(tsconfig))
  try {
    execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", join(project, "tsconfig.json")], { cwd: ROOT, encoding: "utf8" })
    return ""
  } catch (failure) {
    return failure instanceof Error && "stdout" in failure ? String(failure.stdout) : String(failure)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
}
