/**
 * Where a stream stopped presenting its frames in the order they were shot.
 *
 * `node tools/conformance/reordering.ts <media playlist url or file> [segments]`
 *
 * A packager that decides a stream's reorder depth once and then meets a segment that disagrees can
 * stamp presentation times in decode order, and stay that way for the rest of the session. Players show
 * each group of pictures with its B and P frames swapped, which reads as motion going briefly backwards
 * — and nothing reports it. The feed is clean, the encoder's output is monotonic, the segments arrive,
 * and every layer that could be blamed looks right. It is a bug you find by watching, which is why one
 * of these took a live broadcast three days.
 *
 * This reads the segments instead. A stream that never states composition offsets may simply carry no
 * B-frames; one that STOPS stating them part-way through is the failure, and this names the segment.
 */
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { reorderingLost, reordersFrames } from "./Readings.ts"

const [at, count = "40"] = process.argv.slice(2)
if (at === undefined) {
  console.error("usage: node tools/conformance/reordering.ts <media playlist url or file> [segments]")
  process.exit(1)
}

const isUrl = /^https?:\/\//.test(at)
const text = isUrl ? await (await fetch(at)).text() : readFileSync(at, "utf8")

/** `EXT-X-MAP` first: a fragment's samples cannot be read without the init that declares their track. */
const mapUri = /#EXT-X-MAP:[^\n]*URI="([^"]*)"/.exec(text)?.[1]
const uris = text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"))
if (uris.length === 0) {
  console.error(`${at} lists no segments; point this at a MEDIA playlist, not a master.`)
  process.exit(1)
}

const resolved = (uri: string) => (isUrl ? new URL(uri, at).href : resolve(dirname(at), uri))
const bytesOf = async (uri: string) => {
  const where = resolved(uri)
  if (!isUrl) return new Uint8Array(readFileSync(where))
  const response = await fetch(where)
  if (!response.ok) throw new Error(`${where} returned ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

const wanted = uris.slice(0, Math.max(2, Number(count)))
console.log(`${wanted.length} segments of ${at}${mapUri === undefined ? "" : ` (map ${mapUri})`}`)

const segments = await Promise.all(wanted.map(bytesOf))
const reorders = segments.map(reordersFrames)
for (const [index, uri] of wanted.entries()) {
  console.log(`  ${String(index).padStart(4)} ${reorders[index] ? "reordered" : "decode order"}  ${uri}`)
}

const lost = reorderingLost(segments)
if (lost === null) {
  const all = reorders[0] === true
  console.log(`\nnothing changed: every segment ${all ? "states composition offsets" : "presents in decode order"}.`)
  console.log(all ? "This stream is fine." : "Either this stream carries no B-frames, or it has been wrong since before the first segment read.")
  process.exit(0)
}

console.log(`\nCHANGED at segment ${lost.at} (${wanted[lost.at]}): now ${lost.to ? "reordered" : "presented in decode order"}.`)
console.log(
  lost.to
    ? "It came back — an encoder re-initialising is what cleared this in production."
    : "Frames from here are shown in the order they were coded. This is the failure; it will not clear on its own."
)
process.exit(lost.to ? 0 : 1)
