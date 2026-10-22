// What each folder may reach, by import path under `beeframe/`: the one table `Packages.test.ts` holds every import
// to, and fails on an entry no import spends, and `pack-check.ts` derives each embed's closure from.

/** What each folder imports from the others, as the table in AGENTS.md states it. */
export const RUNTIME_ROWS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["base", []],
  ["spec", ["schema", "cmcd", "gen", "base"]],
  ["scte35", ["base"]],
  ["ts", ["base"]],
  ["cmcd", ["base"]],
  ["http", ["gen", "base"]],
  ["ladder", ["gen", "base"]],
  ["schema", ["base"]],
  ["store", []],
  ["gen", ["base"]],
  ["packager/drm", ["store", "gen", "base"]],
  ["packager/cpix", ["packager/drm", "gen", "base"]],
  ["ingest", ["store", "gen", "schema", "scte35", "ts", "http", "cmcd", "base"]],
  ["encoder", ["relay", "scte35", "ts", "cmcd", "gen", "base"]],
  ["studio/findings", ["cmcd", "spec", "base"]],
  ["packager", ["breaks", "cmcd", "packager/drm", "http", "ladder", "schema", "scte35", "ts", "gen", "base"]],
  ["studio/livesim", ["http", "packager", "packager/drm", "breaks", "scte35", "gen", "base"]],
  ["breaks", ["scte35", "gen", "base"]],
  ["ads", ["breaks", "encoder", "packager", "scte35", "gen", "base"]],
  ["relay", ["ts", "gen", "base"]],
  ["studio/manifest", ["breaks", "scte35", "spec", "schema", "base"]],
  ["studio/proxy", ["breaks", "studio/manifest", "spec", "gen", "base"]],
  ["studio/core", ["breaks", "cmcd", "encoder", "studio/findings", "http", "studio/livesim", "studio/manifest", "studio/proxy", "scte35", "spec", "schema", "gen", "base"]],
  ["studio", ["studio/core", "studio/findings", "spec", "schema", "gen", "base"]]
]

/** What a folder's tests may import beyond its row: what holds them to a contract they do not ship with. */
export const TEST_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["packager", "store"],
  ["studio/livesim", "spec"],
  ["studio/livesim", "schema"],
  ["studio/livesim", "ts"],
  ["breaks", "spec"],
  ["breaks", "schema"],
  ["encoder", "packager"],
  ["encoder", "breaks"],
  ["relay", "scte35"],
  ["studio/manifest", "gen"],
  ["studio/proxy", "schema"],
  ["studio", "studio/proxy"],
  ["studio", "studio/livesim"],
  ["studio", "scte35"]
]

/**
 * The libraries a folder's own code imports. An optional peer of `beeframe` appears in the rows that need it and
 * nowhere else: a host that never imports those folders never installs it.
 */
export const LIBRARY_ROWS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["base", []],
  ["spec", []],
  ["scte35", []],
  ["ts", []],
  ["cmcd", []],
  ["http", []],
  ["ladder", ["mediabunny"]],
  ["schema", []],
  ["store", []],
  ["gen", []],
  ["packager/drm", ["mediabunny"]],
  ["packager/cpix", ["cpixts"]],
  ["ingest", ["mediabunny"]],
  ["encoder", ["mediabunny", "@mediabunny/server", "node-av", "@xmldom/xmldom"]],
  ["studio/findings", []],
  ["packager", ["mediabunny"]],
  ["studio/livesim", ["mediabunny"]],
  ["breaks", ["@xmldom/xmldom", "mediabunny"]],
  ["ads", ["@xmldom/xmldom", "mediabunny"]],
  ["relay", ["mediabunny"]],
  ["studio/manifest", ["@xmldom/xmldom", "mediabunny"]],
  ["studio/proxy", ["mediabunny"]],
  ["studio/core", ["mediabunny"]],
  ["studio", []]
]

/** Every folder `folder`'s own code reaches through the rows, itself excluded, sorted. */
export const closureOf = (folder: string): ReadonlyArray<string> => {
  const rows = new Map(RUNTIME_ROWS)
  const rowOf = (name: string) => {
    const row = rows.get(name)
    if (row === undefined) throw new Error(`${name} has no row`)
    return row
  }
  const reached = new Set<string>()
  const pending = [...rowOf(folder)]
  while (pending.length > 0) {
    const next = pending.pop()!
    if (reached.has(next)) continue
    reached.add(next)
    pending.push(...rowOf(next))
  }
  return [...reached].sort()
}
