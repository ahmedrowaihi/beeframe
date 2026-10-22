/**
 * What a soak is meant to find, measured in a way that can show it.
 *
 * `node --expose-gc tools/conformance/soak.ts [channels] [segments]`
 *
 * A soak run for hours is a poor instrument. What it chases is unbounded growth and slow drift, and
 * neither is a function of elapsed time here: every per-process map is `bounded(tracked)` and
 * every window is bounded by retention, so what grows them is the **count of operations**, which a few
 * seconds can drive more of than an afternoon of a real channel. Rare events are worse served still —
 * waiting samples them randomly, where `verify-store`'s toxics and the flaky-store test force them.
 *
 * What a long run would still add is anything tied to the wall clock rather than to work: a timer that
 * leaks per tick, a handle the OS reclaims lazily, a rollover. This origin starts no background work of its own,
 * which is why that list is short — but it is not empty, and this does not stand in for it.
 */
import { INGEST_DEFAULTS, receiverOf } from "beeframe/ingest/Ingest"
import { memoryStore } from "beeframe/store/Store"
import { WHOLE_WINDOW } from "beeframe/ingest/Live"
import { segmentBytes, VIDEO_INIT } from "./publisher.ts"

const [channelCount = "2000", segmentCount = "4000"] = process.argv.slice(2)
const CHANNELS = Number(channelCount)
const SEGMENTS = Number(segmentCount)
const TRACKED = 256

const ingest = receiverOf({ ...INGEST_DEFAULTS, windowSeconds: 60, tracked: TRACKED, store: memoryStore() })
const put = (path: string, bytes: Uint8Array) => ingest.put(path, bytes, null)
/** `v0`'s listed segments as the log stands, read through and never from this process's copy. */
const segmentsOf = async (channel: string) =>
  (await ingest.liveSourceOf(channel).latestWindow()).listed(WHOLE_WINDOW)?.index.renditions.find(({ id }) => id === "v0")?.segments ?? []

const settled = async () => {
  globalThis.gc?.()
  await new Promise((resolve) => setTimeout(resolve, 50))
  globalThis.gc?.()
  return process.memoryUsage().heapUsed
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`

/** What a batch of any size may move the heap by. It is a ceiling on noise, not an allowance per push. */
const HEADROOM = 8 * 1024 * 1024
const failures: Array<string> = []
const holds = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`)
  if (!ok) failures.push(what)
}

console.log(`${CHANNELS} channels and ${SEGMENTS} segments on one, against tracked=${TRACKED}\n`)

/** 1. Many channels: the per-process maps are keyed by channel, so this is what would grow them. */
const before = await settled()
for (let n = 0; n < CHANNELS; n++) {
  await put(`soak-${n}/v0/init.cmfv`, VIDEO_INIT)
  await put(`soak-${n}/v0/0.cmfv`, segmentBytes(0))
}
const afterChannels = await settled()
holds(
  afterChannels - before < HEADROOM,
  `${CHANNELS} channels moved the heap by ${mib(afterChannels - before)}, bounded rather than per-channel`
)

/**
 * 2. One deep channel, pushed in two batches where the second is four times the first. A per-push leak
 * shows as a second batch costing about four times the first; a bounded window and a compacted log show
 * as the two being the same small number, whatever the scale they are measured at.
 */
await put("deep/v0/init.cmfv", VIDEO_INIT)
const deepPush = async (from: number, count: number) => {
  const before = await settled()
  for (let n = from; n < from + count; n++) await put(`deep/v0/${n}.cmfv`, segmentBytes(n))
  return (await settled()) - before
}
const firstBatch = await deepPush(1, SEGMENTS)
const secondBatch = await deepPush(SEGMENTS + 1, SEGMENTS * 4)
const deep = await segmentsOf("deep")
const evicted = deep[0]!.n
const pushes = SEGMENTS * 5

holds(deep.length <= 31, `a 60 s window holds ${deep.length} segments after ${pushes} pushes`)
holds(evicted === pushes - deep.length, `and counted all ${evicted} it let go, so the media sequence never repeats`)
/**
 * The bound does not scale with the batch, which is the whole claim: run this at any size and four times
 * the pushes still has to fit inside it, or the cost is per push and the window is holding on to something.
 */
holds(
  secondBatch < HEADROOM,
  `${SEGMENTS} pushes moved the heap by ${mib(firstBatch)} and the next ${SEGMENTS * 4} by ${mib(secondBatch)}` +
    ` — four times the work inside a bound that does not scale with it`
)

/**
 * 3. The per-process maps are keyed by channel and bounded, so the first channel's bookkeeping is long
 * gone — and it must still read whole from the store, since none of that bookkeeping was the truth.
 */
holds((await segmentsOf("soak-0")).length === 1, `the first channel still reads whole after ${CHANNELS} others pushed through`)

console.log(`\nheap: ${mib(before)} at rest, ${mib(afterChannels)} after the channels, ${mib(await settled())} after the deep push`)
console.log(globalThis.gc === undefined ? "(run with --expose-gc for a settled heap)" : "")
console.log(failures.length === 0 ? "\nsoak passed" : `\nsoak FAILED: ${failures.length}`)
process.exit(failures.length === 0 ? 0 : 1)
