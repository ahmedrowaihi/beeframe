import { readFileSync } from "node:fs"
import { type LiveChannel, WHOLE_WINDOW } from "beeframe/ingest/Live"
import { INGEST_DEFAULTS } from "beeframe/ingest/Ingest"
import { receiverOf } from "beeframe/ingest/Receiver"
import { memoryStore } from "beeframe/store/Store"

/** One recorded Interface-1 sequence: an init per track, then the segments, in the order a publisher sent them. */
export const PUSHES = [
  "v0/init.cmfv",
  "v0/1.cmfv",
  "v0/2.cmfv",
  "v0/3.cmfv",
  "a0/init.cmfa",
  "a0/1.cmfa",
  "a0/2.cmfa",
  "a0/3.cmfa"
]

const bytesOf = (push: string) => new Uint8Array(readFileSync(new URL(`../pushed/${push.replace("/", "-")}`, import.meta.url)))

/**
 * Take the pushes as HTTP `PUT`s, then read the window back: what a live channel a manifest is written
 * from is listed out of. `fetch` is what Node, Bun, Deno or a Worker mounts; nothing here opens a socket.
 */
export const received = async () => {
  const receiver = receiverOf({ ...INGEST_DEFAULTS, store: memoryStore() })
  for (const push of PUSHES) {
    const body = bytesOf(push)
    const response = await receiver.fetch(
      new Request(`https://ingest.example/ch1/${push}`, { method: "PUT", body, headers: { "content-length": String(body.length) } })
    )
    if (response.status !== 204) throw new Error(`${push} was refused with ${response.status}: ${await response.text()}`)
  }
  return receiver.liveSourceOf("ch1").window()
}

const report = (revision: number, channel: LiveChannel) => [
  `channel ${channel.index.stream}: ${channel.index.renditions.length} renditions, target ${channel.target.toFixed(3)}s, ${revision} pushes`,
  ...channel.index.renditions.map((rendition) =>
    `  ${rendition.id} ${rendition.kind} ${rendition.codecs ?? "?"} @${rendition.timescale}: segments ${
      rendition.segments.map(({ n }) => n).join(",")
    } covering ${rendition.segments.reduce((total, { duration }) => total + duration, 0).toFixed(3)}s`
  ),
  ...channel.index.renditions.map((rendition) => `  ${rendition.id} init bytes at ${channel.initKeyOf(rendition.id, undefined)}`)
].join("\n")

if (import.meta.main) {
  const window = await received()
  const channel = window.listed(WHOLE_WINDOW)
  console.log(channel === undefined ? "nothing whole has arrived yet" : report(window.revision, channel))
}
