import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { dirname, join } from "node:path"

/**
 * Takes a capture and leaves behind the part worth keeping forever: what was pushed, in what order,
 * with which headers and which response — plus every object small enough to commit.
 *
 * A capture is gigabytes of media and cannot live in the repository, but the media is the least of
 * what it proves. Paths, ordering, framing, headers, retries and the shape of an initialization
 * segment are the contract, and they fit in a few hundred kilobytes.
 *
 *   pnpm distil-capture capture/runs/<run> tools/conformance/fixtures/<name>
 */

const [from, to] = [process.argv[2], process.argv[3]]
if (from === undefined || to === undefined) {
  process.stdout.write("usage: distil-capture <capture dir> <fixture dir>\n")
  process.exit(1)
}

/** Objects at or under this are kept whole; a video segment is a quarter of a megabyte and is not. */
const KEEP_UNDER = 4096

interface Recorded {
  readonly path: string
  readonly bytes: number
  readonly file: string | null
}

const lines = readFileSync(join(from, "requests.jsonl"), "utf8").split("\n").filter((line) => line !== "")
mkdirSync(to, { recursive: true })

let kept = 0
let skipped = 0
for (const line of lines) {
  // SAFETY: written by `capture-ingest` in this shape; a file it did not write fails the read below.
  const each = JSON.parse(line) as Recorded
  if (each.file === null) continue
  const at = join(from, each.file)
  const size = statSync(at, { throwIfNoEntry: false })?.size
  if (size === undefined) continue
  if (size > KEEP_UNDER) {
    skipped += 1
    continue
  }
  const target = join(to, each.file)
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(at, target)
  kept += 1
}

/**
 * The log is kept whole and compressed: it is the record of every push, where the bodies are only
 * samples, and one run of it holds the same few header values ten thousand times over — which gzip
 * takes from megabytes to a couple of hundred kilobytes, small enough to keep for good.
 */
writeFileSync(join(to, "requests.jsonl.gz"), gzipSync(`${lines.join("\n")}\n`, { level: 9 }))

process.stdout.write(`${lines.length} requests recorded\n`)
process.stdout.write(`  ${kept} objects kept (${KEEP_UNDER} bytes or less)\n`)
process.stdout.write(`  ${skipped} media objects left behind\n`)
process.stdout.write(`written to ${to}\n`)
