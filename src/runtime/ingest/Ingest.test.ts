import { base64Of, concat } from "beeframe/base/Bytes"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it, vi } from "vitest"
import { testClock } from "beeframe/gen/Testing"
import { memoryStore, type Store, StoreFailed, textIn } from "beeframe/store/Store"
import { BufferTarget, Mp4OutputFormat, Output, rebaseSegmentDecodeTime, segmentsOf, setSegmentDecodeTime, SubtitleCueSource } from "mediabunny"
import { encodeCue } from "beeframe/scte35"
import { emsgOf } from "beeframe/scte35/Emsg"
import { type Ingest, INGEST_DEFAULTS, ingestOf, type PushFailure } from "./Ingest.ts"
import { receiverOf } from "./Receiver.ts"
import { liveChannelOf, WHOLE_WINDOW } from "./Live.ts"
import { ran, rejectionOf } from "beeframe/gen/Testing"
import { type ChannelWindow, durationsOf, EVENT_MESSAGE_BYTES, eventsOf, playableIn, TRACK_BEHIND_BY, trackIn } from "./Window.ts"

/** Every ingest fixture here is two seconds, so a window of N segments is 2N seconds. */
const SEGMENT_SECONDS = 2

const fixtures = join(import.meta.dirname, "fixtures")

/** One recorded Interface-1 push sequence: two CMAF tracks packaged here, plus a timed-metadata track. */
const RECORDED: ReadonlyArray<{ readonly path: string; readonly file: string }> = JSON.parse(readFileSync(join(fixtures, "pushes.json"), "utf8"))

const bytesOf = (file: string) => new Uint8Array(readFileSync(join(fixtures, file)))

const VIDEO = RECORDED.filter((push) => push.path.endsWith(".cmfv"))

const TICKS = 12_800

/** The same three segments pushed again further down the timeline, as a publisher keeps sending. */
const loop = (round: number) =>
  VIDEO.filter((push) => !push.path.includes("init")).map((push, index) => ({
    path: `ch1/v0/${round * 3 + index + 1}.cmfv`,
    bytes: rebaseSegmentDecodeTime(bytesOf(push.file), round * 6 * TICKS)
  }))

const windowed = (windowSegments: number) =>
  ingestOf({ ...INGEST_DEFAULTS, windowSeconds: windowSegments * SEGMENT_SECONDS, store: memoryStore() })

const replay = async (ingest: Ingest, pushes: ReadonlyArray<{ readonly path: string; readonly file: string }> = RECORDED) => {
  for (const push of pushes) await ingest.put(push.path, bytesOf(push.file), null)
  return ingest.windowOf("ch1")
}

const tried = <A>(promise: Promise<A>) =>
  promise.then((value) => ({ ok: true, value }) as const, (error: PushFailure) => ({ ok: false, error }) as const)

const rounded = (seconds: ReadonlyArray<number>) => seconds.map((each) => Number(each.toFixed(3)))

describe("replaying a recorded Interface-1 push sequence", () => {
  it("registers every pushed object under its own track, with the timescale the init states", async () => {
    const window = await replay(windowed(10))
    assert.deepStrictEqual(window.tracks.map((each) => each.id), ["v0", "a0", "m0"])
    const video = trackIn(window, "v0")!
    assert.strictEqual(video.timescale, 12_800, "the timescale comes from the init's mdhd, not from a duration it was divided by")
    assert.strictEqual(trackIn(window, "a0")!.timescale, 22_050)
    assert.strictEqual(video.trackId, 1)
    assert.strictEqual(video.initKey, "ch1/v0/init.cmfv")
    assert.strictEqual(video.segments.length, 3)
    assert.isNotNull(video.codecs)
    assert.strictEqual(video.height, 90)
  })

  it("takes each segment's duration from consecutive decode-time deltas, not from where the fragment starts", async () => {
    const window = await replay(windowed(10))
    const video = trackIn(window, "v0")!
    assert.deepStrictEqual(rounded(video.segments.map((each) => each.decodeTime / video.timescale)), [0, 2, 4])
    assert.deepStrictEqual(rounded(durationsOf(video)), [2, 2, 2], "a fragment's own base decode time is a start, never a length")
    const audio = rounded(durationsOf(trackIn(window, "a0")!))
    assert.isTrue(audio.every((seconds) => Math.abs(seconds - 2) < 0.05), `audio durations ${audio.join(", ")} are the track's own, near two seconds`)
  })

  it("leaves the timed-metadata track out of what a manifest may offer", async () => {
    const window = await replay(windowed(10))
    assert.deepStrictEqual(playableIn(window, TRACK_BEHIND_BY).map((each) => each.id), ["v0", "a0"])
    assert.strictEqual(trackIn(window, "m0")!.kind, "other")
    assert.isNotNull(trackIn(window, "m0")!.initKey, "it is received and held; it is only not offered")
  })

  it("holds MediaLive's id3 (urim) and scte (evte) timed-metadata tracks, which no media reader reads, and never offers them", async () => {
    const ingest = windowed(10)
    for (const push of RECORDED.filter((each) => !each.path.includes("/m0/"))) await ingest.put(push.path, bytesOf(push.file), null)
    for (const track of ["id3", "scte"]) {
      await ingest.put(`ch1/${track}/init.cmfm`, bytesOf(`${track}-init.cmfm`), null)
      await ingest.put(`ch1/${track}/1.cmfm`, bytesOf(`${track}-1.cmfm`), null)
    }
    const window = await ingest.windowOf("ch1")
    assert.deepStrictEqual(["id3", "scte"].map((id) => [trackIn(window, id)?.kind, trackIn(window, id)?.segments.length]), [["other", 1], ["other", 1]])
    assert.deepStrictEqual(playableIn(window, TRACK_BEHIND_BY).map((each) => each.id), ["v0", "a0"])
  })

  // ISO/IEC 23001-18 6.1: an emib's delta is from its enclosing sample, and MediaLive's tag is the second sample, 3600 ticks in.
  it("reads the ID3 tag of MediaLive's id3 track at the time of the sample that holds it", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/id3/init.cmfm", bytesOf("id3-init.cmfm"), null)
    await ingest.put("ch1/id3/1.cmfm", bytesOf("id3-1.cmfm"), null)
    const id3 = trackIn(await ingest.windowOf("ch1"), "id3")!
    const [tag, ...rest] = eventsOf(id3)
    assert.deepStrictEqual(rest, [])
    assert.strictEqual(tag?.scheme, "https://aomedia.org/emsg/ID3")
    assert.strictEqual(tag!.presentation * id3.timescale, id3.segments[0]!.decodeTime + 3600)
    assert.include(atob(tag!.message), "com.elementaltechnologies.timestamp.utc")
  })

  it("slides the window as it fills: the count evicted is the media sequence, and the dropped bytes are gone", async () => {
    const ingest = windowed(2)
    const window = await replay(ingest)
    const video = trackIn(window, "v0")!
    assert.strictEqual(video.segments.length, 2)
    assert.strictEqual(video.evicted, 1)
    assert.deepStrictEqual(video.segments.map((each) => each.key), ["ch1/v0/2.cmfv", "ch1/v0/3.cmfv"])
    assert.isUndefined(await ingest.bytesOf("ch1/v0/1.cmfv"), "an evicted object's bytes leave the store with it")
    assert.deepStrictEqual(await ingest.bytesOf("ch1/v0/2.cmfv"), bytesOf("v0-2.cmfv"))
  })

  it("marks the segment after a push that never arrived, and nothing while the feed keeps its cadence", async () => {
    const ingest = windowed(20)
    await replay(ingest, VIDEO)
    for (const push of loop(1)) await ingest.put(push.path, push.bytes, null)
    const kept = trackIn(await ingest.windowOf("ch1"), "v0")!
    assert.deepStrictEqual(rounded(kept.segments.map((each) => each.decodeTime / kept.timescale)), [0, 2, 4, 6, 8, 10])
    assert.deepStrictEqual(kept.segments.map((each) => each.discontinuity), [false, false, false, false, false, false])

    for (const push of loop(2).filter((each) => !each.path.endsWith("7.cmfv"))) await ingest.put(push.path, push.bytes, null)
    const broken = trackIn(await ingest.windowOf("ch1"), "v0")!
    assert.deepStrictEqual(rounded(broken.segments.map((each) => each.decodeTime / broken.timescale)), [0, 2, 4, 6, 8, 10, 14, 16])
    assert.deepStrictEqual(broken.segments.map((each) => each.discontinuity), [false, false, false, false, false, false, true, false])
  })

  it("holds the channel's start, so a live manifest can say when its timeline began", async () => {
    const ingest = windowed(10)
    const window = await replay(ingest)
    assert.isNotNull(window.startedAt)
    assert.isNull((await ingest.windowOf("nothing")).startedAt)
  })
})

const SCTE35 = "urn:scte:scte35:2013:bin"
const SPLICE = encodeCue({ command: "time_signal", id: 42, out: true, pts: 6 * 90_000, duration: 30 * 90_000 }, {})

/** A segment as SCTE 214-1 7.7.3 carries a splice: the publisher's own `emsg` in front of the `moof`. */
const signalled = (file: string, presentation: number, duration: number) =>
  concat(emsgOf({ scheme: SCTE35, id: 42, presentation, duration, message: SPLICE }, 90_000), bytesOf(file))

/**
 * A `sidx` states an earliest presentation time where a `tfdt` states a decode time. A channel has no
 * `sidx`, so the packager reads the one for a VOD stream and this reads the other for a channel — both describing the
 * same kind of time, so a deployment serving VOD streams and channels has one timeline rather than two.
 */
describe("where a channel's segments sit on the timeline", () => {
  it("starts a segment where its earliest sample is shown, not where it is decoded", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    for (const n of [1, 2, 3]) await ingest.put(`ch1/v0/${n}.cmfv`, bytesOf(`v0-${n}.cmfv`), null)
    const window = await ingest.windowOf("ch1")
    const track = trackIn(window, "v0")!

    const waits = track.segments.map((each) => each.presents)
    assert.isTrue(waits.every((ticks) => ticks > 0), `these fixtures carry B-frames, so none is shown at its decode time: ${waits.join()}`)

    const starts = liveChannelOf(window, WHOLE_WINDOW, TRACK_BEHIND_BY)!.index.renditions[0]!.segments.map((each) => each.start)
    const decoded = track.segments.map((each) => each.decodeTime / track.timescale)
    assert.isTrue(starts.every((at, index) => at !== decoded[index]), "a decode time is not a presentation start")
    assert.deepStrictEqual(
      starts,
      track.segments.slice(0, starts.length).map((each) => (each.decodeTime + each.presents) / track.timescale)
    )
  })
})

/** One-second HEVC segments at 57600 ticks a second, cut from the packager's Dolby Vision fixture with its `dvvC` taken out. */
const HEVC_TICKS = 57_600

/** AVC segments 1–3 (0 to 6 s), then an HEVC init on the same track path and `count` HEVC segments carrying the timeline on from 6 s. */
const changedCodec = async (ingest: Ingest, count: number) => {
  await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
  for (const n of [1, 2, 3]) await ingest.put(`ch1/v0/${n}.cmfv`, bytesOf(`v0-${n}.cmfv`), null)
  await ingest.put("ch1/v0/init.cmfv", bytesOf("hevc-init.cmfv"), null)
  for (let n = 0; n < count; n++) {
    await ingest.put(`ch1/v0/${n + 4}.cmfv`, rebaseSegmentDecodeTime(bytesOf("hevc-1.cmfv"), (6 + n) * HEVC_TICKS), null)
  }
  return ingest.windowOf("ch1")
}

const identitiesOf = (window: ChannelWindow, id: string) => window.tracks.filter((each) => each.id === id)

describe("a publisher that changes codec mid-stream", () => {
  it("opens the track's next identity, and leaves the one it closed as it was", async () => {
    const window = await changedCodec(windowed(10), 3)
    const [closed, opened] = identitiesOf(window, "v0")
    assert.deepStrictEqual(
      [closed, opened].map((each) => [each!.identity, each!.codecs, each!.timescale, each!.width, each!.opensAt, each!.evicted]),
      [[1, "avc1.64000b", TICKS, 160, 0, 0], [2, "hvc1.2.4.L30.90", HEVC_TICKS, 160, 3, 3]]
    )
    assert.deepStrictEqual(closed!.segments.map((each) => each.key), ["ch1/v0/1.cmfv", "ch1/v0/2.cmfv", "ch1/v0/3.cmfv"], "it ends at the last segment it holds")
    assert.deepStrictEqual(opened!.segments.map((each) => each.key), ["ch1/v0/4.cmfv", "ch1/v0/5.cmfv", "ch1/v0/6.cmfv"])
    assert.deepStrictEqual(opened!.segments.map((each) => each.discontinuity), [true, false, false], "its first segment decodes under another init")
    assert.strictEqual(trackIn(window, "v0"), opened, "a push lands on the newest")
    assert.notStrictEqual(closed!.initStoredAt, opened!.initStoredAt)
  })

  it("serves the closed identity's segments under its own init and facts, numbered on into the next", async () => {
    const ingest = windowed(10)
    const window = await changedCodec(ingest, 3)
    const live = liveChannelOf(window, WHOLE_WINDOW, TRACK_BEHIND_BY)!
    const [rendition] = live.index.renditions
    assert.deepStrictEqual(rendition!.segments.map((each) => [each.n, each.discontinuity, each.period?.init]), [
      [0, false, undefined], [1, false, undefined], [2, false, undefined], [3, true, 3], [4, false, 3], [5, false, 3]
    ])
    assert.strictEqual(rendition!.codecs, "hvc1.2.4.L30.90")
    assert.deepStrictEqual(rendition!.earlier?.map(({ codecs, timescale, until }) => [codecs, timescale, until]), [["avc1.64000b", TICKS, 3]])
    assert.deepStrictEqual(await ingest.bytesOf(live.initKeyOf("v0", undefined)!), bytesOf("v0-init.cmfv"))
    assert.deepStrictEqual(await ingest.bytesOf(live.initKeyOf("v0", 3)!), bytesOf("hevc-init.cmfv"))
    assert.deepStrictEqual(await ingest.bytesOf(live.keyOf("v0", 2)!), bytesOf("v0-3.cmfv"))
  })

  it("holds one window across both identities, and lets the closed one go, init and all, once it is past it", async () => {
    const ingest = windowed(5)
    const sliding = await changedCodec(ingest, 6)
    assert.deepStrictEqual(identitiesOf(sliding, "v0").map((each) => each.segments.map((segment) => segment.key)), [
      ["ch1/v0/2.cmfv", "ch1/v0/3.cmfv"],
      ["ch1/v0/4.cmfv", "ch1/v0/5.cmfv", "ch1/v0/6.cmfv", "ch1/v0/7.cmfv", "ch1/v0/8.cmfv", "ch1/v0/9.cmfv"]
    ], "ten seconds: two of the closed identity's two-second segments and six of the next's one-second ones")
    assert.isUndefined(await ingest.bytesOf("ch1/v0/1.cmfv"))
    const closedInit = identitiesOf(sliding, "v0")[0]!.initStoredAt!

    for (let n = 6; n < 10; n++) await ingest.put(`ch1/v0/${n + 4}.cmfv`, rebaseSegmentDecodeTime(bytesOf("hevc-1.cmfv"), (6 + n) * HEVC_TICKS), null)
    const slid = await ingest.windowOf("ch1")
    assert.deepStrictEqual(identitiesOf(slid, "v0").map((each) => each.identity), [2], "the closed identity left with its last segment")
    assert.isUndefined(await ingest.bytesOf(closedInit), "and its init with it")
    const [rendition] = liveChannelOf(slid, WHOLE_WINDOW, TRACK_BEHIND_BY)!.index.renditions
    assert.deepStrictEqual(rendition!.segments.map((each) => each.n), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12], "numbered as they were")
    assert.strictEqual(rendition!.discontinuitySequence, 0, "the change is still listed, so no discontinuity has left")
    assert.isUndefined(rendition!.earlier)
  })

  it("replaces an init stating the same facts in place, and lets the one before go", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    await ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv"), null)
    const before = trackIn(await ingest.windowOf("ch1"), "v0")!
    await ingest.put("ch1/v0/init.cmfv", restamped(bytesOf("v0-init.cmfv")), null)
    const window = await ingest.windowOf("ch1")
    assert.deepStrictEqual(identitiesOf(window, "v0").map((each) => [each.identity, each.segments.length]), [[1, 1]])
    assert.notStrictEqual(trackIn(window, "v0")!.initStoredAt, before.initStoredAt)
    assert.isUndefined(await ingest.bytesOf(before.initStoredAt!))
  })
})

/** The same init with another `mvhd` creation time, as an encoder re-sending its init writes it: other bytes, the same facts. */
const restamped = (init: Uint8Array) => {
  const bytes = init.slice()
  const at = Buffer.from(bytes).indexOf("mvhd") + 8
  bytes[at + 3] = bytes[at + 3]! ^ 0xff
  return bytes
}

describe("an init of another timescale under segments already held", () => {
  // The same path, a different encoder: 57600 ticks a second instead of 12800.
  it("opens an identity of its own, so every held segment keeps the timescale and init it was pushed under", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    for (const [n, file] of ["v0-1.cmfv", "v0-2.cmfv", "v0-3.cmfv"].entries()) {
      await ingest.put(`ch1/v0/${n + 1}.cmfv`, bytesOf(file), null)
    }
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-parts-init.cmfv"), null)
    const [closed, opened] = identitiesOf(await ingest.windowOf("ch1"), "v0")
    assert.strictEqual(closed!.timescale, 12_800)
    assert.deepStrictEqual(durationsOf(closed!), [2, 2, 2], "two-second media is still two seconds")
    assert.strictEqual(opened!.timescale, 57_600, "the next identity takes the newest init's timescale")
    assert.deepStrictEqual(opened!.segments, [])
  })
})

describe("what a publisher signals in the media it pushes", () => {
  it("keeps each event box a segment carried, timed in the track's own timescale", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    await ingest.put("ch1/v0/1.cmfv", signalled("v0-1.cmfv", 6, 30), null)
    const video = trackIn(await ingest.windowOf("ch1"), "v0")!
    assert.deepStrictEqual(video.segments.map((each) => each.events), [[{
      scheme: SCTE35,
      id: 42,
      presentation: 6 * TICKS,
      duration: 30 * TICKS,
      message: base64Of(SPLICE)
    }]])
    assert.deepStrictEqual(eventsOf(video).map((each) => [each.presentation, each.duration]), [[6, 30]], "and in seconds on the channel's timeline")
  })

  it("keeps an emsg version 1 repeated in a later segment at its own absolute time", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    await ingest.put("ch1/v0/1.cmfv", signalled("v0-1.cmfv", 1, 30), null)
    await ingest.put("ch1/v0/2.cmfv", bytesOf("v0-2.cmfv"), null)
    await ingest.put("ch1/v0/3.cmfv", signalled("v0-3.cmfv", 1, 30), null)
    const video = trackIn(await ingest.windowOf("ch1"), "v0")!
    assert.isAbove(video.segments[2]!.decodeTime, TICKS, "the repeat's time falls before the segment carrying it")
    assert.deepStrictEqual(video.segments.map((each) => each.events.map(({ presentation }) => presentation)), [[TICKS], [], [TICKS]])
  })

  it("drops an event whose message is past EVENT_MESSAGE_BYTES and keeps its segment", async () => {
    const ingest = windowed(10)
    const box = emsgOf({ scheme: SCTE35, id: 1, presentation: 1, duration: 1, message: new Uint8Array(EVENT_MESSAGE_BYTES + 1) }, 90_000)
    const bytes = bytesOf("v0-1.cmfv")
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    await ingest.put("ch1/v0/1.cmfv", Uint8Array.from([...box, ...bytes]), null)
    const video = trackIn(await ingest.windowOf("ch1"), "v0")!
    assert.lengthOf(video.segments, 1)
    assert.deepStrictEqual(eventsOf(video), [])
  })

  it("keeps nothing of a segment that signalled nothing", async () => {
    const video = trackIn(await replay(windowed(10), VIDEO), "v0")!
    assert.deepStrictEqual(video.segments.map((each) => each.events.length), [0, 0, 0])
    assert.deepStrictEqual(eventsOf(video), [])
  })

  it("lets a signal go with the segment that carried it", async () => {
    const ingest = windowed(2)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    await ingest.put("ch1/v0/1.cmfv", signalled("v0-1.cmfv", 6, 30), null)
    assert.lengthOf(eventsOf(trackIn(await ingest.windowOf("ch1"), "v0")!), 1)
    for (const file of ["v0-2.cmfv", "v0-3.cmfv"]) await ingest.put(`ch1/v0/${file[3]}.cmfv`, bytesOf(file), null)
    const slid = trackIn(await ingest.windowOf("ch1"), "v0")!
    assert.strictEqual(slid.evicted, 1, "the segment it arrived in has rolled off the window")
    assert.deepStrictEqual(eventsOf(slid), [], "and nothing of it is left to state")
  })
})

/** A shared store is a disk or a network, so every read and write suspends and two receivers' pushes interleave. */
const sharedStore = (): Store => {
  const held = new Map<string, { bytes: Uint8Array; version: number }>()
  let writes = 0
  return {
    read: async (key) => {
      const found = held.get(key)
      return found === undefined ? { bytes: undefined, version: null } : { bytes: found.bytes, version: String(found.version) }
    },
    write: async (key, value, expect) => {
      const found = held.get(key)
      const version = found === undefined ? null : String(found.version)
      if (expect !== "any" && (expect === "absent" ? version !== null : expect.version !== version)) return false
      held.set(key, { bytes: value instanceof Uint8Array ? value : new TextEncoder().encode(value), version: ++writes })
      return true
    },
    remove: async (key) => void held.delete(key),
    keys: async (prefix) => [...held.keys()].filter((key) => key.startsWith(prefix))
  }
}

/**
 * A store that behaves badly in the ways a real one does, deterministically: every `nth` call of each
 * kind is spoilt. The worst is a **lost acknowledgement** — the write lands and the caller is told it
 * did not — because the writer then retries a number the log already holds, which is the one shape that
 * can put a push in the log twice or leave it out altogether, and which a caller must not be able to
 * tell from a lost race. A listing comes back a beat behind, as an eventually consistent store's does
 * while a write settles.
 */
const flakyStore = (inner: Store, nth: number): Store => {
  let writes = 0
  let reads = 0
  let listings = 0
  return {
    read: async (key) => {
      const held = await inner.read(key)
      if (++reads % nth === 0) throw new StoreFailed({ error: "the store dropped a read" })
      return held
    },
    write: async (key, value, expect) => {
      const wrote = await inner.write(key, value, expect)
      if (wrote && ++writes % nth === 0) throw new StoreFailed({ error: "the store dropped an acknowledgement" })
      return wrote
    },
    remove: (key) => inner.remove(key),
    keys: async (prefix) => {
      const keys = await inner.keys(prefix)
      return ++listings % nth === 0 ? keys.slice(0, -1) : keys
    }
  }
}

describe("a store that loses acknowledgements, drops reads and lists a beat behind", () => {
  // Each push is timed where it belongs, since one body reused unrebased is a timeline sawtoothing back
  // to zero; and the log is read back through a store that behaves, so the assertion is about the log.
  it("holds every push it accepted, and holds each of them once", async () => {
    const inner = sharedStore()
    const store = flakyStore(inner, 7)
    const config = { ...INGEST_DEFAULTS, windowSeconds: 200 * SEGMENT_SECONDS }
    const receivers = Array.from({ length: 4 }, () => ingestOf({ ...config, store }))
    await tried(receivers[0]!.put("flaky/v0/init.cmfv", bytesOf("v0-init.cmfv"), null))
    const accepted: Array<string> = []
    const body = bytesOf("v0-1.cmfv")
    for (const round of [1, 2, 3, 4, 5, 6]) {
      const outcomes = await Promise.all(
        receivers.map(async (on, index) => {
          const n = round * receivers.length + index
          const name = `flaky/v0/${n}.cmfv`
          const at = rebaseSegmentDecodeTime(body, n * 2 * TICKS)
          return [name, await tried(on.put(name, at, null))] as const
        })
      )
      for (const [name, outcome] of outcomes) if (outcome.ok) accepted.push(name)
    }
    assert.isNotEmpty(accepted, "a store this unreliable still takes some pushes")

    const window = await ingestOf({ ...config, store: inner }).latestWindowOf("flaky")
    const kept = trackIn(window, "v0")!.segments.map((each) => each.key)
    for (const name of accepted) assert.include(kept, name, `${name} was accepted 204 and is held by no window`)
    assert.strictEqual(new Set(kept).size, kept.length, "a push retried after a lost acknowledgement must not be held twice")
  })
})

describe("two receivers over one store", () => {
  it("keeps every push it accepted, whichever instance received it", async () => {
    const store = sharedStore()
    const receiver = () => ingestOf({ ...INGEST_DEFAULTS, windowSeconds: 20 * SEGMENT_SECONDS, store })
    const [a, b] = [receiver(), receiver()]
    const pushed = (ingest: Ingest, path: string, file: string) => tried(ingest.put(path, bytesOf(file), null))
    await pushed(a, "ch1/v0/init.cmfv", "v0-init.cmfv")
    await pushed(a, "ch1/a0/init.cmfa", "a0-init.cmfa")
    const results: Array<{ readonly ok: boolean }> = []
    for (const round of [1, 2, 3]) {
      results.push(...await Promise.all([
        pushed(a, `ch1/v0/${round}.cmfv`, `v0-${round}.cmfv`),
        pushed(b, `ch1/a0/${round}.cmfa`, `a0-${round}.cmfa`)
      ]))
    }
    const window = await a.latestWindowOf("ch1")
    const kept = (id: string) => trackIn(window, id)?.segments.length ?? 0
    assert.strictEqual(kept("v0") + kept("a0"), results.filter((result) => result.ok).length, "a push accepted 204 and then held by no window is a push lost for good")
  })

  /**
   * The harder case than two tracks: four writers appending distinct segments to one track, so every
   * push revises the same window document and each one races the others' read-back.
   */
  it("loses no push when four writers append to one track at once", async () => {
    const store = sharedStore()
    const receiver = () => ingestOf({ ...INGEST_DEFAULTS, windowSeconds: 50 * SEGMENT_SECONDS, store })
    const receivers = [receiver(), receiver(), receiver(), receiver()]
    const pushed = (ingest: Ingest, path: string, file: string) => tried(ingest.put(path, bytesOf(file), null))
    await pushed(receivers[0]!, "chx/v0/init.cmfv", "v0-init.cmfv")
    const results: Array<{ readonly ok: boolean }> = []
    for (const round of [1, 2, 3]) {
      results.push(...await Promise.all(
        receivers.map((ingest, index) => pushed(ingest, `chx/v0/${round * 10 + index}.cmfv`, `v0-${round}.cmfv`))
      ))
    }
    const window = await receivers[0]!.latestWindowOf("chx")
    const accepted = results.filter((result) => result.ok).length
    assert.strictEqual(trackIn(window, "v0")?.segments.length ?? 0, accepted, "a push accepted 204 and then held by no window is a push lost for good")
  })

  it("holds what it last folded, and folds again once that is older than a refresh", async () => {
    const store = sharedStore()
    const refreshSeconds = 1
    const clock = testClock(0)
    const receiver = () => ingestOf({ ...INGEST_DEFAULTS, windowRefreshSeconds: refreshSeconds, clock, store })
    const [a, b] = [receiver(), receiver()]
    const pushed = (ingest: Ingest, path: string, file: string) => ingest.put(path, bytesOf(file), null)
    const segments = async () => trackIn(await a.windowOf("ch1"), "v0")!.segments.length
    await pushed(a, "ch1/v0/init.cmfv", "v0-init.cmfv")
    await pushed(a, "ch1/v0/1.cmfv", "v0-1.cmfv")
    assert.strictEqual(await segments(), 1, "its own push it holds at once, having written it")

    await pushed(b, "ch1/v0/2.cmfv", "v0-2.cmfv")
    assert.strictEqual(await segments(), 1, "another receiver's it does not, while what it holds is fresh")
    await ran(clock.adjust(refreshSeconds * 1000 + 1))
    assert.strictEqual(await segments(), 2, "and once that is stale the read folds the log rather than trusting it")
  })

  /**
   * The failure this guards is not a bad read. A reader that loses the compacted stretch caches the
   * truncated window, its `pushes` is still right, so its next push wins its conditional write and
   * puts the truncation into the log — where it moves the channel's timeline zero for everyone.
   */
  describe("a reader racing a compaction", () => {
    const config = { ...INGEST_DEFAULTS, windowSeconds: 40 * SEGMENT_SECONDS, compactEvery: 3 }
    const receiver = (store: Store) => ingestOf({ ...config, store })

    const looped = async (ingest: Ingest) => {
      await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
      for (const round of [0, 1]) for (const each of loop(round)) await ingest.put(each.path, each.bytes, null)
      return ingest.latestWindowOf("ch1")
    }

    const pushed = async (store: Store) => {
      const hot = receiver(store)
      await looped(hot)
      return hot.latestWindowOf("ch1")
    }

    // The snapshot as it stood before the compaction, read once, which is the race exactly.
    it("folds the whole log when its first snapshot read missed the compaction", async () => {
      const store = sharedStore()
      const whole = await pushed(store)
      assert.strictEqual(trackIn(whole, "v0")!.segments.length, 6, "the writer holds every push")

      let missed = false
      const cold = receiver({
        ...store,
        read: (key) => {
          if (!key.endsWith("/snapshot") || missed) return store.read(key)
          missed = true
          return Promise.resolve({ bytes: undefined, version: null })
        }
      })
      const read = await cold.latestWindowOf("ch1")
      assert.isTrue(missed, "the stale snapshot was the one it read first")
      assert.strictEqual(trackIn(read, "v0")!.segments.length, 6, "reading the snapshot again recovers the stretch neither held")
      assert.strictEqual(read.startedAt, whole.startedAt, "and the channel's timeline zero stands")
    })

    it("refuses rather than responding with the tail when the snapshot is gone for good", async () => {
      const store = sharedStore()
      await pushed(store)
      const cold = receiver({
        ...store,
        read: (key) => (key.endsWith("/snapshot") ? Promise.resolve({ bytes: undefined, version: null }) : store.read(key))
      })
      const read = await tried(cold.latestWindowOf("ch1"))
      assert.isFalse(read.ok, "a window folded around a gap is one this process would write back")
    })

    it("takes every push when compaction cannot remove what it folded, and says so", async () => {
      const store = sharedStore()
      const logged: Array<string> = []
      // Kept apart from `warn.mock.calls`, which a concurrent test's end clears.
      const warn = vi.spyOn(console, "warn").mockImplementation((...args) => void logged.push(args.map(String).join(" ")))
      try {
        const window = await looped(ingestOf({
          ...config,
          store: { ...store, remove: (key) => (key.includes("/r/") ? Promise.reject(new StoreFailed({ error: "denied" })) : store.remove(key)) }
        }))
        assert.strictEqual(trackIn(window, "v0")!.segments.length, 6)
        assert.isTrue(logged.some((line) => line.includes("removing compacted record ingest-window/ch1/r/")), logged.join("\n"))
      } finally {
        warn.mockRestore()
      }
    })

    it("refuses a snapshot that does not decode, as it refuses a record that does not", async () => {
      const store = sharedStore()
      await pushed(store)
      await store.write("ingest-window/ch1/snapshot", "{\"at\":", "any")
      const read = await tried(receiver(store).latestWindowOf("ch1"))
      assert.isFalse(read.ok, "an empty window in its place would move the channel's timeline zero")
      assert.include(read.ok ? "" : read.error.error, "ingest-window/ch1/snapshot could not be read", "and it names the snapshot, not the log")
    })
  })

  /**
   * A revision replayed after a lost race must not have removed bytes the surviving window still names.
   * The refusing store reads but never accepts a window write, so every attempt loses the race, and two of
   * the three segments are older than its receiver's window, so its revision evicts them.
   */
  it("leaves the objects a refused push would have evicted, since the window that survived names them", async () => {
    const store = sharedStore()
    const config = (windowSegments: number) => ({
      ...INGEST_DEFAULTS,
      windowSeconds: windowSegments * SEGMENT_SECONDS,
      windowAttempts: 3
    })
    const seeded = () => ingestOf({ ...config(20), store })
    const refusing: Store = {
      read: (key) => store.read(key),
      write: (key, value, expect) => (key.startsWith("ingest-window/") ? Promise.resolve(false) : store.write(key, value, expect)),
      remove: (key) => store.remove(key),
      keys: (prefix) => store.keys(prefix)
    }

    const seeding = seeded()
    await seeding.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    for (const round of [1, 2, 3]) await seeding.put(`ch1/v0/${round}.cmfv`, bytesOf(`v0-${round}.cmfv`), null)
    const held = await seeding.windowOf("ch1")
    assert.strictEqual(trackIn(held, "v0")?.segments.length, 3, "the window to be preserved")

    const pushed = await tried(ingestOf({ ...config(2), store: refusing }).put("ch1/v0/4.cmfv", bytesOf("v0-1.cmfv"), null))
    assert.isFalse(pushed.ok, "a push whose every write was refused is not an accepted push")

    const reading = seeded()
    const window = await reading.latestWindowOf("ch1")
    const segments = trackIn(window, "v0")?.segments ?? []
    assert.deepStrictEqual(segments.map((each) => each.key), trackIn(held, "v0")!.segments.map((each) => each.key))
    for (const segment of segments) {
      assert.isDefined(await reading.bytesOf(segment.key), `${segment.key} is named by the window and must still be servable`)
    }
  })
})

/**
 * Compaction removes the records it folded, which makes their numbers absent again. A writer that read
 * the window before a compaction and creates its record after it wins a number every reader skips.
 */
describe("a push racing a compaction", () => {
  const config = { ...INGEST_DEFAULTS, windowSeconds: 40 * SEGMENT_SECONDS, compactEvery: 3 }
  const receiver = (store: Store) => ingestOf({ ...config, store })
  const pushed = (ingest: Ingest, path: string, file: string) => ingest.put(path, bytesOf(file), null)

  it("does not accept a push whose number a compaction reopened", async () => {
    const store = memoryStore()
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let gated = false
    const [a, b] = [
      receiver({
        ...store,
        write: (key, value, expect) => {
          if (gated || key !== "ingest-window/ch1/r/2") return store.write(key, value, expect)
          gated = true
          reached.resolve()
          return release.promise.then(() => store.write(key, value, expect))
        }
      }),
      receiver(store)
    ]
    await pushed(b, "ch1/v0/init.cmfv", "v0-init.cmfv")
    const racing = pushed(a, "ch1/v0/3.cmfv", "v0-3.cmfv")
    await reached.promise
    await pushed(b, "ch1/v0/1.cmfv", "v0-1.cmfv")
    await pushed(b, "ch1/v0/2.cmfv", "v0-2.cmfv")
    assert.isUndefined(textIn(await store.read("ingest-window/ch1/r/2")), "the compaction removed record 2")
    release.resolve()
    await racing

    const window = await receiver(store).latestWindowOf("ch1")
    assert.deepStrictEqual(
      trackIn(window, "v0")!.segments.map((each) => each.key),
      ["ch1/v0/1.cmfv", "ch1/v0/2.cmfv", "ch1/v0/3.cmfv"],
      "a push answered as accepted is held by every window"
    )
  })

  const compactedTo = async (store: Store) => textIn(await store.read("ingest-window/ch1/at"))
  const segmentsIn = async (store: Store) => trackIn(await receiver(store).latestWindowOf("ch1"), "v0")!.segments.map((each) => each.key)

  it("lists the record log once per uncontended push", async () => {
    const store = memoryStore()
    let listings = 0
    const only = receiver({ ...store, keys: (prefix) => (listings++, store.keys(prefix)) })
    await pushed(only, "ch1/v0/init.cmfv", "v0-init.cmfv")
    listings = 0
    await pushed(only, "ch1/v0/1.cmfv", "v0-1.cmfv")
    assert.strictEqual(listings, 1, `a push below the compaction threshold listed the log ${listings} times`)
  })

  /** A compacts to 3 and stalls before it raises the key; B compacts to 4 and raises it first. */
  it("leaves the compacted-to key at the higher of two racing compactors", async () => {
    const store = memoryStore()
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let gated = false
    const [a, b] = [
      receiver({
        ...store,
        write: (key, value, expect) => {
          if (gated || key !== "ingest-window/ch1/at") return store.write(key, value, expect)
          gated = true
          reached.resolve()
          return release.promise.then(() => store.write(key, value, expect))
        }
      }),
      receiver(store)
    ]
    await pushed(b, "ch1/v0/init.cmfv", "v0-init.cmfv")
    await pushed(a, "ch1/v0/1.cmfv", "v0-1.cmfv")
    const racing = pushed(a, "ch1/v0/2.cmfv", "v0-2.cmfv")
    await reached.promise
    await pushed(b, "ch1/v0/3.cmfv", "v0-3.cmfv")
    assert.strictEqual(await compactedTo(store), "4", "B raised the key past A's snapshot")
    release.resolve()
    await racing
    assert.strictEqual(await compactedTo(store), "4", "A lost its write and found the key already past its own")
    assert.deepStrictEqual(await segmentsIn(store), ["ch1/v0/1.cmfv", "ch1/v0/2.cmfv", "ch1/v0/3.cmfv"])
  })

  /** A stalls before it reads the snapshot it would replace; B compacts to 4 and removes record 4 meanwhile. */
  it("leaves a snapshot that is past the one a compactor would write", async () => {
    const store = memoryStore()
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let reads = 0
    const [a, b] = [
      receiver({
        ...store,
        read: (key) => {
          if (key !== "ingest-window/ch1/snapshot" || ++reads !== 2) return store.read(key)
          reached.resolve()
          return release.promise.then(() => store.read(key))
        }
      }),
      receiver(store)
    ]
    await pushed(b, "ch1/v0/init.cmfv", "v0-init.cmfv")
    await pushed(a, "ch1/v0/1.cmfv", "v0-1.cmfv")
    const racing = pushed(a, "ch1/v0/2.cmfv", "v0-2.cmfv")
    await reached.promise
    await pushed(b, "ch1/v0/3.cmfv", "v0-3.cmfv")
    release.resolve()
    await racing
    assert.deepStrictEqual(await segmentsIn(store), ["ch1/v0/1.cmfv", "ch1/v0/2.cmfv", "ch1/v0/3.cmfv"], "a snapshot at 3 over one at 4 loses record 4")
  })

  it("accepts a push compaction has not passed on its first attempt", async () => {
    const real = memoryStore()
    const records: Array<string> = []
    const ingest = receiver({
      ...real,
      write: (key, value, expect) => (key.includes("/r/") && records.push(`write ${key}`), real.write(key, value, expect)),
      remove: (key) => (key.includes("/r/") && records.push(`remove ${key}`), real.remove(key))
    })
    await pushed(ingest, "ch1/v0/init.cmfv", "v0-init.cmfv")
    for (const round of [1, 2]) await pushed(ingest, `ch1/v0/${round}.cmfv`, `v0-${round}.cmfv`)
    assert.strictEqual(textIn(await real.read("ingest-window/ch1/at")), "3", "compacted to 3")
    records.length = 0
    await pushed(ingest, "ch1/v0/3.cmfv", "v0-3.cmfv")
    assert.deepStrictEqual(records, ["write ingest-window/ch1/r/4"], "one create, kept: 4 is past what compaction removed")
  })
})

describe("a live source's objectOf", () => {
  const tsSegment = () => {
    const ts = new Uint8Array(376)
    ts[0] = 0x47
    ts[188] = 0x47
    return ts
  }

  it("reads an object inside the channel it was routed to, and refuses a Streams(...) path that names another channel", async () => {
    const ingest = windowed(10)
    await ingest.put("b/index_00001.ts", tsSegment(), null)
    assert.isDefined(await ingest.liveSourceOf("b").objectOf("index_00001.ts"))
    assert.isUndefined(await ingest.liveSourceOf("a").objectOf("b/Streams(main.ts)/index_00001.ts"))
  })

  it("serves no CMAF object the window describes", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    assert.isUndefined(await ingest.liveSourceOf("ch1").objectOf("v0/init.cmfv"))
  })
})

describe("Ingest.put", () => {
  it("refuses a path that would write outside its channel, and stores nothing for it", async () => {
    const store = memoryStore()
    const ingest = ingestOf({ ...INGEST_DEFAULTS, windowSeconds: 10 * SEGMENT_SECONDS, store })
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    const before = (await store.keys("")).length
    for (const path of ["../ch2/v0/1.cmfv", "ch1/%2e%2e/1.cmfv", "1.cmfv"]) {
      const failure = await rejectionOf<PushFailure>(ingest.put(path, bytesOf("v0-1.cmfv"), null))
      assert.strictEqual(failure._tag, "BadIngestPath", path)
    }
    assert.strictEqual((await store.keys("")).length, before, "a refused push writes nothing at all")
  })

  it("forgets an object a publisher deletes, and counts it out of the window", async () => {
    const ingest = windowed(10)
    await replay(ingest)
    await ingest.remove("ch1/v0/1.cmfv")
    const video = trackIn(await ingest.windowOf("ch1"), "v0")!
    assert.deepStrictEqual(video.segments.map((each) => each.key), ["ch1/v0/2.cmfv", "ch1/v0/3.cmfv"])
    assert.strictEqual(video.evicted, 1)
    assert.isUndefined(await ingest.bytesOf("ch1/v0/1.cmfv"))
    await rejectionOf<PushFailure>(ingest.remove("../elsewhere/1.cmfv"))
  })

  /**
   * The ingest protocol responds to a segment whose track has no initialization segment with `412`, and a
   * source resends on `4xx`: refusing keeps a track from existing unreadable, where holding it would
   * leave bytes nothing can state a codec or a timescale for.
   */
  it("refuses a segment that arrives before its track's init, and holds nothing", async () => {
    const ingest = windowed(10)
    const refused = await rejectionOf<PushFailure>(ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv"), null))
    assert.strictEqual(refused._tag, "SegmentBeforeInit")

    const window = await ingest.windowOf("ch1")
    assert.isUndefined(trackIn(window, "v0"), "nothing was kept for a track that cannot be read")
    assert.deepStrictEqual(playableIn(window, TRACK_BEHIND_BY), [])

    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    await ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv"), null)
    assert.strictEqual(trackIn(await ingest.windowOf("ch1"), "v0")!.segments.length, 1, "the resend after the init lands")
  })

  /**
   * A transport stream is not CMAF and is never parsed as one, but it is not refused either: an
   * Interface-2 publisher packages for itself, and what it pushes is kept as it arrived. An MPEG-TS
   * packet opens with a sync byte, and no box name where ISO BMFF puts one.
   */
  it("keeps a transport stream as the publisher's own, rather than reading it as CMAF", async () => {
    const ingest = windowed(10)
    const ts = new Uint8Array(376).fill(0)
    ts[0] = 0x47
    ts[188] = 0x47
    await ingest.put("ch1/index_00001.ts", ts, null)

    assert.deepStrictEqual((await ingest.liveSourceOf("ch1").objectOf("index_00001.ts"))?.bytes, ts, "served back byte for byte")
    assert.deepStrictEqual(trackIn(await ingest.windowOf("ch1"), "main")?.segments ?? [], [], "and never described as a track")
  })

  it("refuses bytes that are neither CMAF nor anything it passes through", async () => {
    const refused = await rejectionOf<PushFailure>(windowed(10).put("ch1/v0/1.bin", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), null))
    assert.strictEqual(refused._tag, "UnsupportedMedia")
  })

  it("refuses a segment cut short inside its moof as the publisher's error, and keeps none of it", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    const first = await rejectionOf<PushFailure>(ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv").slice(0, 300), null))
    assert.strictEqual(first._tag, "MalformedPush")
    assert.include(first.error, "does not parse")
    assert.isUndefined(await ingest.bytesOf("ch1/v0/1.cmfv"), "a refused push left its bytes in the store")

    await ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv"), null)
    const later = await rejectionOf<PushFailure>(ingest.put("ch1/v0/2.cmfv", bytesOf("v0-2.cmfv").slice(0, 300), null))
    assert.strictEqual(later._tag, "MalformedPush")
    assert.isUndefined(await ingest.bytesOf("ch1/v0/2.cmfv"))
    assert.deepStrictEqual(trackIn(await ingest.windowOf("ch1"), "v0")!.segments.map((each) => each.key), ["ch1/v0/1.cmfv"])
  })

  it("refuses a segment whose moof states no tfdt, rather than placing it at zero", async () => {
    const ingest = windowed(10)
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    const bytes = bytesOf("v0-1.cmfv").slice()
    bytes.set(new TextEncoder().encode("free"), Buffer.from(bytes).indexOf("tfdt"))
    const refused = await rejectionOf<PushFailure>(ingest.put("ch1/v0/1.cmfv", bytes, null))
    assert.strictEqual(refused._tag, "MalformedPush")
    assert.include(refused.error, "no tfdt")
    assert.isUndefined(await ingest.bytesOf("ch1/v0/1.cmfv"))
  })

  it("refuses an init that states no track, rather than keeping the timescale the track had before", async () => {
    const ingest = windowed(10)
    const bytes = bytesOf("v0-init.cmfv").slice()
    bytes.set(new TextEncoder().encode("free"), Buffer.from(bytes).indexOf("trak"))
    const refused = await rejectionOf<PushFailure>(ingest.put("ch1/v0/init.cmfv", bytes, null))
    assert.strictEqual(refused._tag, "MalformedPush")
    assert.include(refused.error, "states no track")
    assert.isUndefined(await ingest.bytesOf("ch1/v0/init.cmfv"))
  })

  it("refuses an init cut short as the publisher's error, and keeps none of it", async () => {
    const ingest = windowed(10)
    const refused = await rejectionOf<PushFailure>(ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv").slice(0, 200), null))
    assert.strictEqual(refused._tag, "MalformedPush")
    assert.isUndefined(await ingest.bytesOf("ch1/v0/init.cmfv"))
  })
})

/** The store under a counter: a push's cost is store calls, and a regression is more of them. */
const counting = () => {
  const real = memoryStore()
  const calls = { read: 0, write: 0, remove: 0 }
  return {
    calls,
    store: {
      read: (key) => (calls.read++, real.read(key)),
      write: (key, value, expect) => (calls.write++, real.write(key, value, expect)),
      remove: (key) => (calls.remove++, real.remove(key)),
      keys: (prefix) => real.keys(prefix)
    } satisfies Store
  }
}

describe("what one push costs the store", () => {
  it("reads only the compacted-to key once it holds the channel, and writes one record a push", async () => {
    const counted = counting()
    let mark = { read: 0, write: 0, remove: 0 }
    const since = () => {
      const now = { ...counted.calls }
      const spent = { read: now.read - mark.read, write: now.write - mark.write, remove: now.remove - mark.remove }
      mark = now
      return spent
    }
    const ingest = ingestOf({ ...INGEST_DEFAULTS, windowSeconds: 40, store: counted.store })
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    assert.deepStrictEqual(since(), { read: 2, write: 2, remove: 0 }, "an init on a cold channel: the snapshot and compacted-to reads, the bytes kept, the record written")

    await ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv"), null)
    assert.deepStrictEqual(since(), { read: 2, write: 2, remove: 0 }, "a track's first segment reads the init to probe it, and the compacted-to key")

    for (const round of [2, 3]) {
      await ingest.put(`ch1/v0/${round}.cmfv`, bytesOf(`v0-${round}.cmfv`), null)
      assert.deepStrictEqual(since(), { read: 1, write: 2, remove: 0 }, `segment ${round}: the window is already folded here, so only the compacted-to key`)
    }
    for (const push of loop(2)) {
      await ingest.put(push.path, push.bytes, null)
      assert.deepStrictEqual(since(), { read: 1, write: 2, remove: 0 }, `${push.path} reads only the compacted-to key, whatever the window holds`)
    }
  })

  /**
   * Nothing tells an ingest that a channel is finished, so what it remembers per channel has to be
   * bounded by count or a long-lived process grows by every name ever pushed to — and `inits` holds
   * real bytes. Letting one go costs a re-read, which is what this counts: two channels, with room for
   * one, so pushing to the second lets the first's init bytes go.
   */
  it("forgets the oldest channel's bookkeeping rather than growing by every name it has seen", async () => {
    const counted = counting()
    const ingest = ingestOf({ ...INGEST_DEFAULTS, windowSeconds: 40, tracked: 1, store: counted.store })
    for (const channel of ["ch1", "ch2"]) {
      await ingest.put(`${channel}/v0/init.cmfv`, bytesOf("v0-init.cmfv"), null)
      await ingest.put(`${channel}/v0/1.cmfv`, bytesOf("v0-1.cmfv"), null)
    }
    const warm = counted.calls.read
    await ingest.put("ch2/v0/2.cmfv", bytesOf("v0-2.cmfv"), null)
    const kept = counted.calls.read - warm
    await ingest.put("ch1/v0/2.cmfv", bytesOf("v0-2.cmfv"), null)
    const forgotten = counted.calls.read - warm - kept
    assert.strictEqual(kept, 1, "the channel still remembered reads only the compacted-to key: its window is already folded here")
    assert.isAbove(forgotten, kept, `the forgotten channel pays to probe again: ${forgotten} reads`)
  })

  it("reads the bytes back only for a name the window already names, since only those published byte ranges", async () => {
    const counted = counting()
    const ingest = ingestOf({ ...INGEST_DEFAULTS, windowSeconds: 40, store: counted.store })
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    await ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv"), null)
    const before = counted.calls.read
    await ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv"), null)
    assert.strictEqual(counted.calls.read - before, 2, "a re-push of a held name reads only the bytes it must continue and the compacted-to key: the window is already folded here")
  })
})

describe("a re-pushed init", () => {
  const initAt = "ch1/v0/init.cmfv"
  const receiver = (store: Store, config: Partial<typeof INGEST_DEFAULTS> = {}) => ingestOf({ ...INGEST_DEFAULTS, ...config, store })
  const pushed = (ingest: Ingest, path: string, file: string) => ingest.put(path, bytesOf(file), null)
  const trackOn = async (ingest: Ingest, latest: boolean) => trackIn(await (latest ? ingest.latestWindowOf("ch1") : ingest.windowOf("ch1")), "v0")!
  const initOn = (ingest: Ingest) => ingest.bytesOf(initAt)

  it("is kept under a key of its own push, and the superseded one goes once the record names the new", async () => {
    const inner = sharedStore()
    const a = receiver(inner)
    await pushed(a, initAt, "v0-init.cmfv")
    await pushed(a, "ch1/v0/1.cmfv", "v0-1.cmfv")
    const before = await trackOn(a, true)
    await a.put(initAt, restamped(bytesOf("v0-init.cmfv")), null)
    const after = await trackOn(a, true)
    assert.strictEqual(after.initKey, initAt)
    assert.notStrictEqual(after.initStoredAt, before.initStoredAt)
    assert.match(after.initStoredAt!, /^ch1\/v0\/init\.cmfv%/)
    const stored = (key: string) => inner.read(`ingest/${key}`).then((held) => held.bytes)
    assert.deepStrictEqual(await stored(after.initStoredAt!), restamped(bytesOf("v0-init.cmfv")))
    assert.isUndefined(await stored(before.initStoredAt!), "the init the window no longer names is deleted")
    assert.deepStrictEqual(await initOn(a), restamped(bytesOf("v0-init.cmfv")))
  })

  it("leaves the window on the old init, and deletes the new bytes, when the record never lands", async () => {
    const inner = sharedStore()
    let failing = false
    const a = receiver({
      ...inner,
      write: (key, value, expect) => (failing && key.startsWith("ingest-window/") ? Promise.resolve(false) : inner.write(key, value, expect))
    })
    await pushed(a, initAt, "v0-init.cmfv")
    const before = await trackOn(a, true)
    failing = true
    await pushed(a, initAt, "a0-init.cmfa").then(() => assert.fail("the push must fail"), () => undefined)
    failing = false
    assert.deepStrictEqual(await trackOn(a, true), before)
    assert.deepStrictEqual(await initOn(a), bytesOf("v0-init.cmfv"))
    const keys = await inner.keys("ingest/ch1/v0/")
    assert.deepStrictEqual(keys, [`ingest/${before.initStoredAt}`], "the bytes of the init that never landed are gone")
  })

  it("never pairs an instance's window with the other init's bytes", async () => {
    const store = sharedStore()
    const a = receiver(store)
    const b = receiver(store, { windowRefreshSeconds: 10 * 60 })
    await pushed(a, initAt, "v0-init.cmfv")
    await pushed(a, "ch1/v0/1.cmfv", "v0-1.cmfv")
    const cached = await trackOn(b, false)
    assert.deepStrictEqual(await initOn(b), bytesOf("v0-init.cmfv"))

    await pushed(a, initAt, "a0-init.cmfa")
    await pushed(a, "ch1/v0/2.cmfv", "a0-1.cmfa")

    const stale = await trackOn(b, false)
    assert.deepStrictEqual(stale, cached, "b still reads the window it folded")
    assert.deepStrictEqual(stale.segments.map((each) => each.key), ["ch1/v0/1.cmfv"])
    const staleInit = await initOn(b)
    assert.isTrue(staleInit === undefined || Buffer.compare(staleInit, bytesOf("a0-init.cmfa")) !== 0, "an old window is never served the new init")

    const refreshed = await trackOn(b, true)
    assert.deepStrictEqual(refreshed.segments.map((each) => each.key), ["ch1/v0/2.cmfv"])
    assert.deepStrictEqual(await initOn(b), bytesOf("a0-init.cmfa"))
    const c = receiver(store)
    assert.deepStrictEqual((await trackOn(c, true)).segments.map((each) => each.key), ["ch1/v0/2.cmfv"])
    assert.deepStrictEqual(await initOn(c), bytesOf("a0-init.cmfa"))
  })
})

/** A WebVTT (or TTML) track in fragmented MP4 as a publisher pushes one: its init, then one fragment per two-second segment, each `tfdt` at its segment's start. */
const pushedText = async (language: string, segments: ReadonlyArray<string>, codec: "webvtt" | "ttml" = "webvtt") => {
  const fragments: Array<Uint8Array> = []
  let init: Uint8Array | undefined
  for (const [n, text] of segments.entries()) {
    const target = new BufferTarget()
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: Infinity }), target })
    const source = new SubtitleCueSource(codec)
    output.addSubtitleTrack(source, { languageCode: language })
    await output.start()
    await source.add({ timestamp: 0, duration: SEGMENT_SECONDS, text }, { config: { description: codec === "webvtt" ? "WEBVTT" : "" } })
    source.close()
    await output.finalize()
    const bytes = new Uint8Array(target.buffer!)
    const written = segmentsOf(bytes)
    init = bytes.slice(written.init!.offset, written.init!.offset + written.init!.size)
    const [fragment] = written.segments
    fragments.push(setSegmentDecodeTime(bytes.slice(fragment!.offset, fragment!.offset + fragment!.size), n * SEGMENT_SECONDS, () => 1000))
  }
  return { init: init!, fragments }
}

describe("a WebVTT text track pushed beside the media", () => {
  const putText = async (ingest: Ingest, channel: string, text: Awaited<ReturnType<typeof pushedText>>) => {
    await ingest.put(`${channel}/t0/init.cmft`, text.init, null)
    for (const [n, fragment] of text.fragments.entries()) await ingest.put(`${channel}/t0/${n + 1}.cmft`, fragment, null)
  }

  it("is a text track of codecs wvtt in the language its mdhd states, offered beside the media and never as a rendition", async () => {
    const ingest = windowed(10)
    await replay(ingest, VIDEO)
    await putText(ingest, "ch1", await pushedText("deu", ["eins", "zwei", "drei"]))
    const window = await ingest.windowOf("ch1")
    const text = trackIn(window, "t0")!
    assert.deepStrictEqual([text.kind, text.codecs, text.language, text.timescale], ["text", "wvtt", "deu", 1000])
    assert.deepStrictEqual(playableIn(window, TRACK_BEHIND_BY).map((each) => each.id), ["v0", "t0"])
    const live = liveChannelOf(window, WHOLE_WINDOW, TRACK_BEHIND_BY)!
    assert.deepStrictEqual(live.index.renditions.map((each) => each.id), ["v0"], "a text track is no rung of the ladder")
    assert.deepStrictEqual(live.index.text?.map(({ id, language, segments }) => ({ id, language, starts: segments.map(({ start }) => start) })), [{ id: "t0", language: "deu", starts: [0, 2, 4] }])
    assert.strictEqual(live.keyOf("t0", 0), "ch1/t0/1.cmft")
    assert.match(live.initKeyOf("t0", undefined)!, /^ch1\/t0\/init\.cmft%/, "the init as this push of it is kept")
  })

  it("is a text track of codecs stpp when its init holds a TTML sample entry stating no profile, its codecs on the live index", async () => {
    const ingest = windowed(10)
    await replay(ingest, VIDEO)
    await putText(ingest, "ch1", await pushedText("deu", ["eins", "zwei"], "ttml"))
    const window = await ingest.windowOf("ch1")
    assert.deepStrictEqual([trackIn(window, "t0")?.kind, trackIn(window, "t0")?.codecs], ["text", "stpp"])
    assert.deepStrictEqual(liveChannelOf(window, WHOLE_WINDOW, TRACK_BEHIND_BY)!.index.text?.map(({ codecs }) => codecs), ["stpp"])
  })

  it("slides with the window as the media does, its evicted bytes leaving the store", async () => {
    const ingest = windowed(2)
    const text = await pushedText("eng", ["one", "two", "three"])
    await putText(ingest, "ch1", text)
    const kept = trackIn(await ingest.windowOf("ch1"), "t0")!
    assert.deepStrictEqual([kept.evicted, kept.segments.map((each) => each.key)], [1, ["ch1/t0/2.cmft", "ch1/t0/3.cmft"]])
    assert.isUndefined(await ingest.bytesOf("ch1/t0/1.cmft"))
    assert.deepStrictEqual(await ingest.bytesOf("ch1/t0/3.cmft"), text.fragments[2])
  })

  it("holds every text and video push two receivers over one store accepted, each written against the version it read", async () => {
    const store = sharedStore()
    const receiver = () => ingestOf({ ...INGEST_DEFAULTS, windowSeconds: 20 * SEGMENT_SECONDS, store })
    const [a, b] = [receiver(), receiver()]
    const pushed = (ingest: Ingest, path: string, bytes: Uint8Array) => tried(ingest.put(path, bytes, null))
    const text = await pushedText("eng", ["one", "two", "three"])
    await pushed(a, "ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"))
    await pushed(b, "ch1/t0/init.cmft", text.init)
    const results: Array<{ readonly ok: boolean }> = []
    for (const round of [1, 2, 3]) {
      results.push(...await Promise.all([
        pushed(a, `ch1/v0/${round}.cmfv`, bytesOf(`v0-${round}.cmfv`)),
        pushed(b, `ch1/t0/${round}.cmft`, text.fragments[round - 1]!)
      ]))
    }
    const window = await a.latestWindowOf("ch1")
    assert.strictEqual(trackIn(window, "t0")?.kind, "text")
    const kept = (id: string) => trackIn(window, id)?.segments.length ?? 0
    assert.strictEqual(kept("v0") + kept("t0"), results.filter((result) => result.ok).length, "a push accepted 204 and then held by no window is a push lost for good")
    assert.strictEqual(kept("t0"), 3)
  })
})

describe("a push whose request is aborted", () => {
  it("finishes what its record began once its channel's lock is taken: what it evicted still goes", async () => {
    const memory = memoryStore()
    let blocking = false
    let reached!: () => void
    const reaching = new Promise<void>((resolve) => {
      reached = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const store: Store = {
      ...memory,
      write: async (key, value, expect) => {
        if (blocking && key.includes("/r/")) {
          reached()
          await held
        }
        return memory.write(key, value, expect)
      }
    }
    const ingest = receiverOf({ ...INGEST_DEFAULTS, windowSeconds: SEGMENT_SECONDS, store })
    await ingest.put("ch1/v0/init.cmfv", bytesOf("v0-init.cmfv"), null)
    await ingest.put("ch1/v0/1.cmfv", bytesOf("v0-1.cmfv"), null)
    await ingest.put("ch1/v0/2.cmfv", bytesOf("v0-2.cmfv"), null)
    blocking = true
    const request = new AbortController()
    const pushing = ingest.fetch(new Request("http://receiver.test/ch1/v0/3.cmfv", { method: "PUT", body: bytesOf("v0-3.cmfv"), signal: request.signal }))
    await reaching
    request.abort(new Error("the publisher hung up"))
    release()
    await pushing
    const window = await ingest.latestWindowOf("ch1")
    const keys = trackIn(window, "v0")!.segments.map(({ key }) => key)
    assert.include(keys, "ch1/v0/3.cmfv")
    for (const gone of ["ch1/v0/1.cmfv", "ch1/v0/2.cmfv"].filter((key) => !keys.includes(key))) {
      assert.isUndefined((await memory.read(`ingest/${gone}`)).bytes, `${gone} left the window, so its bytes went with it`)
    }
    assert.isBelow(keys.length, 3, "the push evicted something, or this checks nothing")
  })
})
