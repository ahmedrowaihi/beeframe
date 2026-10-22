import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { expect, it } from "vitest"

type Edge = readonly [from: string, to: string]

const RANK = new Map([["platform", 0], ["media", 1], ["sessions", 2], ["playlists", 2.5], ["scenarios", 3], ["playback", 4]])
const PURE = /^playlists\/RunSnapshot\.ts$|(^|\/)Domain\.ts$/
/** Node's I/O modules, which a pure module never imports. */
const IO = /^node:(fs|child_process|net|http|https|os|path|crypto|dns)(\/|$)/

const SERVICES = new Set(["media/Builds.ts", "playlists/Playlists.ts", "scenarios/Scenarios.ts", "sessions/Sessions.ts"])

const folderOf = (file: string) => file.split("/")[0]!

const reasonOf = ([from, to]: Edge): string | null => {
  if (!to.endsWith(".ts")) return PURE.test(from) && IO.test(to) ? "a pure module does I/O" : null
  if (PURE.test(from) && !PURE.test(to)) return "a pure module imports an impure one"
  if (folderOf(from) === folderOf(to)) return null
  if (to.endsWith("/Repository.ts")) return "another feature's repository, not its service"
  const reachable = folderOf(to) === "platform" || to.endsWith("/Errors.ts") || SERVICES.has(to)
  if (!reachable) return "another feature's internals: import its service, or its Errors.ts"
  const [above, below] = [RANK.get(folderOf(from)), RANK.get(folderOf(to))]
  if (above === undefined || below === undefined) return "a folder RANK does not place"
  return below < above ? null : "against the dependency direction"
}

const violationsOf = (edges: ReadonlyArray<Edge>) =>
  edges.flatMap((edge) => {
    const reason = reasonOf(edge)
    return reason === null ? [] : [`${edge[0]} -> ${edge[1]}: ${reason}`]
  })

const SRC = import.meta.dirname
const FILES = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"))

const allEdges: ReadonlyArray<Edge> = FILES.flatMap((file) =>
  [...readFileSync(join(SRC, file), "utf8").matchAll(/(?:from|import)\s*\(?"([^"]+)"/g)].map(([, specifier]): Edge => [
    file,
    specifier!.startsWith(".") ? relative(SRC, resolve(dirname(join(SRC, file)), specifier!)) : specifier!
  ])
)
const edges = allEdges.filter(([from]) => !from.endsWith(".test.ts"))

it("every import follows the folder direction in CLAUDE.md", () => {
  expect(edges).toContainEqual(["playback/Playback.ts", "scenarios/Scenarios.ts"])
  expect(edges).toContainEqual(["sessions/Repository.ts", "platform/Folders.ts"])
  expect(edges).toContainEqual(["scenarios/Scenarios.ts", "playlists/Playlists.ts"])
  expect(violationsOf(edges)).toEqual([])
})

it("the rules catch each kind of forbidden edge", () => {
  expect(violationsOf([
    ["sessions/Repository.ts", "playback/Domain.ts"],
    ["playback/Playback.ts", "scenarios/Domain.ts"],
    ["sessions/Sessions.ts", "scenarios/Scenarios.ts"],
    ["playback/Playback.ts", "scenarios/Repository.ts"],
    ["scenarios/Scenarios.ts", "playback/Playback.ts"],
    ["playlists/RunSnapshot.ts", "playlists/Playlists.ts"],
    ["playback/Domain.ts", "node:fs"],
    ["platform/Folders.ts", "sessions/Sessions.ts"],
    ["playlists/Playlists.ts", "scenarios/Scenarios.ts"],
    ["playlists/Domain.ts", "node:net"],
    ["playlists/RunSnapshot.ts", "node:fs"],
    ["playback/Domain.ts", "node:crypto"],
    ["playlists/RunSnapshot.ts", "node:dns"],
    ["playback/Playback.ts", "playlists/RunSnapshot.ts"],
    ["scenarios/Scenarios.ts", "playlists/Runs.ts"],
    ["playback/Domain.ts", "playlists/Runs.ts"],
    ["playback/Domain.ts", "node:http"],
    ["playlists/RunSnapshot.ts", "node:https"],
    ["playback/Domain.ts", "node:os"],
    ["playlists/Domain.ts", "node:child_process"],
    ["playback/Domain.ts", "node:fs/promises"],
    ["playlists/RunSnapshot.ts", "node:path"],
    ["playback/Domain.ts", "node:dns/promises"],
    ["playback/Playback.ts", "billing/Errors.ts"]
  ])).toHaveLength(24)
})
