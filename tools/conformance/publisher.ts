import { concat } from "beeframe/base/Bytes"
import { readFileSync } from "node:fs"
import { rebaseSegmentDecodeTime } from "mediabunny"
import { array, decodeOrThrow, string, struct } from "beeframe/schema/Schema"

/** A file under the ingest receiver's fixtures, as its tests read them. */
export const ingestFixture = (file: string) => new Uint8Array(readFileSync(new URL(`fixtures/${file}`, import.meta.resolve("beeframe/ingest/Path"))))

/** The pushes of a recorded CMAF ingest session, in order, each a path and the fixture it sent. */
export const RECORDED = decodeOrThrow(array(struct({ path: string, file: string })), JSON.parse(new TextDecoder().decode(ingestFixture("pushes.json"))))

const VIDEO_LOOP = ["v0-1.cmfv", "v0-2.cmfv", "v0-3.cmfv"].map(ingestFixture)

export const VIDEO_TIMESCALE = 12_800

/** What each recorded segment spans. */
export const SEGMENT_SECONDS = 2

export const VIDEO_INIT = ingestFixture("v0-init.cmfv")

/** A 2 s segment a packager wrote in 0.5 s parts, and the init it decodes under: chunk 0 opens on a key frame, chunk 1 mid-GOP. */
const PARTS_TICKS = 57_600
export const PARTS_INIT = ingestFixture("v0-parts-init.cmfv")
export const PARTS = ingestFixture("v0-parts.cmfv")
export const PARTS_NEXT = rebaseSegmentDecodeTime(PARTS, 2 * PARTS_TICKS)

/** Segment `n` of a timeline that keeps going: the recorded video looped, each segment `SEGMENT_SECONDS` after the last. */
export const segmentBytes = (n: number) =>
  rebaseSegmentDecodeTime(VIDEO_LOOP[n % VIDEO_LOOP.length]!, (n - (n % VIDEO_LOOP.length)) * SEGMENT_SECONDS * VIDEO_TIMESCALE)

/** A scripted Interface-1 publisher pushing the recorded objects to the receiver at `ingest`. */
export const publisherAt = (ingest: string) => {
  const push = async (channel: string, path: string, bytes: Uint8Array) => {
    const response = await fetch(`${ingest}/${channel}/${path}`, { method: "PUT", body: bytes })
    if (!response.ok) throw new Error(`pushing ${path} responded HTTP ${response.status}`)
  }
  return {
    push,
    init: (channel: string) => push(channel, "v0/init.cmfv", VIDEO_INIT),
    /** Segment `n` whole, as `<n + 1>.cmfv`. */
    segment: (channel: string, n: number) => push(channel, `v0/${n + 1}.cmfv`, segmentBytes(n)),
    /** Segment `n` of a session that reconnected with its timeline back at zero, under the `<session>-<n>` names `beeframe/encoder/Live` writes. */
    session: (channel: string, session: string, n: number) => push(channel, `v0/${session}-${n}.cmfv`, segmentBytes(n)),
    /** Segment `n` re-pushed with its first `chunks` chunks of `per`, each chunk a recorded segment, which is how a low-latency publisher grows it. */
    chunked: (channel: string, n: number, chunks: number, per: number) =>
      push(channel, `v0/${n}.cmfv`, concat(...Array.from({ length: chunks }, (_, k) => segmentBytes(n * per + k))))
  }
}
