import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { assert, it } from "vitest"

const root = join(import.meta.dirname, "../..")

const readmes = [
  join(root, "README.md"),
  ...readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("/README.md") && !file.includes("/."))
    .map((file) => join(root, "src", file)),
  ...readdirSync(join(root, "examples")).map((name) => join(root, "examples", name, "README.md")).filter(existsSync)
]

/** The README of the folder or example a file is in: the nearest one above it. */
const readmeOf = (file: string): string => {
  const above = join(dirname(file), "README.md")
  return existsSync(above) ? above : readmeOf(dirname(file))
}

const firstExampleOf = (readme: string) => /```ts\n([\s\S]*?)```/.exec(readFileSync(readme, "utf8"))?.[1]

/**
 * Written beside its README, so it resolves its imports as a reader of that folder would: through the
 * package's own dependencies and its own name, and a relative path from the README's folder, which
 * `rootDirs` merges with the `.readme/` the example is written to. The first block is the one a reader
 * copies; later blocks may lean on names it declared.
 */
it("type-checks the first example in every README", { timeout: 120_000 }, () => {
  const written = readmes.flatMap((readme) => {
    const example = firstExampleOf(readme)
    if (example === undefined) return []
    const at = join(dirname(readme), ".readme", "Example.ts")
    mkdirSync(dirname(at), { recursive: true })
    writeFileSync(at, `${example}\nexport {}\n`)
    return [at]
  })
  /** In the repository, since `types: ["node"]` resolves from where the project file is. */
  const project = join(root, ".readme")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({
    extends: join(root, "tsconfig.json"),
    compilerOptions: { noUnusedLocals: false, noUnusedParameters: false, rootDirs: written.flatMap((at) => [dirname(dirname(at)), dirname(at)]) },
    include: [],
    files: written
  }))
  try {
    execFileSync(join(root, "node_modules/.bin/tsc"), ["-p", join(project, "tsconfig.json")], { cwd: root, encoding: "utf8" })
  } catch (failure) {
    const said = failure instanceof Error && "stdout" in failure ? String(failure.stdout) : String(failure)
    assert.fail(`a README teaches code that does not compile:\n${said.replaceAll(`${root}/`, "")}`)
  } finally {
    for (const at of written) rmSync(dirname(at), { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
  assert.isAbove(written.length, 20, `found ${written.length} README examples: the glob drifted`)
})

const settingsIn = (markdown: string) => [...markdown.matchAll(/^\| `([A-Z][A-Z0-9_]+)` \|/gm)].map(([, name]) => name!)

const docs = [...readdirSync(join(root, "docs")).filter((file) => file.endsWith(".md")).map((file) => join(root, "docs", file)), ...readmes]

/** A setting is a table row in the README of a folder or example that reads it, and nowhere else. */
it("lists every setting once, in the README of a folder that reads it", () => {
  const readers = new Map<string, Array<string>>()
  /** A config module names a setting as a quoted string; an example, which reads `process.env` itself, only as `env.NAME`. */
  const readings = [
    ["src/*Config.ts", /"([A-Z][A-Z0-9_]{2,})"|\benv\.([A-Z][A-Z0-9_]{2,})/g],
    ["examples/*.ts", /\benv\.([A-Z][A-Z0-9_]{2,})/g]
  ] as const
  for (const [glob, setting] of readings) {
    for (const file of execFileSync("git", ["ls-files", glob], { cwd: root, encoding: "utf8" }).split("\n")) {
      if (file === "" || file.endsWith(".test.ts")) continue
      const readme = readmeOf(join(root, file))
      for (const [, ...names] of readFileSync(join(root, file), "utf8").matchAll(setting)) {
        const name = names.find((each) => each !== undefined)!
        readers.set(name, [...(readers.get(name) ?? []), readme])
      }
    }
  }
  assert.includeMembers([...readers.keys()], ["PORT", "SRT_OUTPUT"], "the globs drifted: a reader of a known setting went unread")
  const rows = docs.flatMap((doc) => settingsIn(readFileSync(doc, "utf8")).map((name) => [name, doc] as const))
  const where = (doc: string) => doc.slice(root.length + 1)
  const problems = [
    ...[...readers].flatMap(([name, owners]) => {
      const listed = rows.filter(([row]) => row === name).map(([, doc]) => doc)
      if (listed.length === 0) return [`${name}: read by ${owners.map(where).join(", ")} and listed nowhere`]
      if (listed.length > 1) return [`${name}: listed in ${listed.map(where).join(" and ")}`]
      return owners.includes(listed[0]!) ? [] : [`${name}: listed in ${where(listed[0]!)}, which does not read it`]
    }),
    ...rows.filter(([name]) => !readers.has(name)).map(([name, doc]) => `${name}: listed in ${where(doc)}, and nothing reads it`)
  ]
  assert.deepStrictEqual(problems, [])
})

/** As GitHub writes a heading's anchor: lower case, punctuation dropped, spaces to hyphens; `#readme` is its own, for a folder. */
const anchorsIn = (markdown: string) =>
  new Set([...markdown.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => heading!.toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-")))

/** Every path a doc links into this repository exists, by its GitHub URL or relative to the doc, and so does the heading it names. */
it("links only to paths and headings that exist", () => {
  const broken = docs.flatMap((doc) =>
    [...readFileSync(doc, "utf8").matchAll(/\]\(([^)\s]+)\)/g)].flatMap(([, href]) => {
      const repo = /^https:\/\/github\.com\/ahmedrowaihi\/beeframe\/(?:tree|blob)\/main\/([^?]*)/.exec(href!)
      if (repo === null && /^[a-z]+:/.test(href!)) return []
      const [path, anchor] = (repo === null ? href! : repo[1]!).split("#")
      let target = doc
      if (repo !== null) target = join(root, path!)
      else if (path !== "") target = join(dirname(doc), path!)
      if (!existsSync(target)) return [`${doc.slice(root.length + 1)} -> ${href}`]
      if (anchor === undefined) return []
      const page = target.endsWith(".md") ? target : join(target, "README.md")
      return anchor === "readme" || (existsSync(page) && anchorsIn(readFileSync(page, "utf8")).has(anchor)) ? [] : [`${doc.slice(root.length + 1)} -> ${href}: no such heading`]
    })
  )
  assert.deepStrictEqual(broken, [])
})
