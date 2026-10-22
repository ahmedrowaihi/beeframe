import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "vitest"
import { memoryStore } from "beeframe/store/Store"
import { INGEST_DEFAULTS, type PublisherRule } from "./Ingest.ts"
import { qualityOf, type Receiver, receiverOf } from "./Receiver.ts"
import { higherQuality, type PipelineChoice, trackIn } from "./Window.ts"

const bytesOf = (file: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", file)))

const INIT = bytesOf("v0-init.cmfv")
const SEGMENTS = ["v0-1.cmfv", "v0-2.cmfv", "v0-3.cmfv"].map(bytesOf)

/** `ch~<pipeline>` is a pipeline of `ch`, as a MediaLive `STANDARD` channel's two destinations are. */
const pipelines: PublisherRule = (pushed) => {
  const [channel, pipeline] = pushed.split("~")
  return { channel: channel!, pipeline: pipeline!, servesPlaylists: false }
}

const choosing = (pipelineChoice: PipelineChoice) =>
  receiverOf({ ...INGEST_DEFAULTS, publisherOf: pipelines, pipelineChoice, windowSeconds: 60, store: memoryStore() })

const pushed = (ingest: Receiver, pipeline: string, n: number, quality: number | null) =>
  ingest.put(`ch~${pipeline}/v0/${n}.cmfv`, SEGMENTS[n - 1]!, quality)

const inits = async (ingest: Receiver) => {
  await ingest.put("ch~a/v0/init.cmfv", INIT, null)
  await ingest.put("ch~b/v0/init.cmfv", INIT, null)
}

const servedKeys = async (ingest: Receiver) => trackIn(await ingest.windowOf("ch"), "v0")!.segments.map(({ key }) => key)

describe("the score a publisher states on a push", () => {
  it("is MediaLive's MQCS, the CMSD-Static com.amazonaws-mqcs key, 0 to 100", () => {
    const of = (value: string) => qualityOf(new Headers({ "cmsd-static": value }))
    assert.strictEqual(of(`com.amazonaws-mqcs="90"`), 90)
    assert.strictEqual(of("ot=v,com.amazonaws-mqcs=100"), 100)
    assert.isNull(of(`com.amazonaws-mqcs="ninety"`))
    assert.isNull(of("com.amazonaws-mqcs=101"))
    assert.isNull(of("ot=v"))
    assert.isNull(qualityOf(new Headers()))
  })
})

describe("choosing a pipeline per segment by its quality score", () => {
  it("serves the standby pipeline's copy of a segment it scored higher, in the slot the served one held", async () => {
    const ingest = choosing(higherQuality)
    await inits(ingest)
    for (const n of [1, 2, 3]) await pushed(ingest, "a", n, 100)
    await pushed(ingest, "b", 2, 100)
    assert.deepStrictEqual(await servedKeys(ingest), ["ch~a/v0/1.cmfv", "ch~a/v0/2.cmfv", "ch~a/v0/3.cmfv"], "a tie keeps the served copy")
    await pushed(ingest, "a", 1, 40)
    await pushed(ingest, "b", 1, 90)
    assert.deepStrictEqual(await servedKeys(ingest), ["ch~b/v0/1.cmfv", "ch~a/v0/2.cmfv", "ch~a/v0/3.cmfv"])
    assert.isUndefined(await ingest.bytesOf("ch~a/v0/1.cmfv"), "the copy it replaced is let go of")
  })

  it("serves a copy the standby pipeline pushed first when the serving pipeline's own scores lower", async () => {
    const ingest = choosing(higherQuality)
    await inits(ingest)
    await pushed(ingest, "a", 1, 100)
    await pushed(ingest, "b", 2, 95)
    await pushed(ingest, "a", 2, 20)
    await pushed(ingest, "b", 3, 50)
    await pushed(ingest, "a", 3, 80)
    assert.deepStrictEqual(await servedKeys(ingest), ["ch~a/v0/1.cmfv", "ch~b/v0/2.cmfv", "ch~a/v0/3.cmfv"])
  })

  it("keeps the served copy where a publisher stated no score", async () => {
    const ingest = choosing(higherQuality)
    await inits(ingest)
    await pushed(ingest, "a", 1, null)
    await pushed(ingest, "b", 1, 100)
    assert.deepStrictEqual(await servedKeys(ingest), ["ch~a/v0/1.cmfv"])
  })

  it("follows the deployment's own rule, such as a preferred input on a tie", async () => {
    const ingest = choosing((served, other) => higherQuality(served, other) || (served.quality === other.quality && other.pipeline === "b"))
    await inits(ingest)
    await pushed(ingest, "a", 1, 100)
    await pushed(ingest, "b", 1, 100)
    assert.deepStrictEqual(await servedKeys(ingest), ["ch~b/v0/1.cmfv"])
  })

  it("reads the score off a push's CMSD-Static header", async () => {
    const ingest = choosing(higherQuality)
    await inits(ingest)
    const put = (pipeline: string, cmsd: string) =>
      ingest.fetch(new Request(`http://receiver.test/ch~${pipeline}/v0/1.cmfv`, { method: "PUT", body: SEGMENTS[0]!, headers: { "cmsd-static": cmsd } }))
    assert.strictEqual((await put("a", `com.amazonaws-mqcs="30"`)).status, 204)
    assert.strictEqual((await put("b", `com.amazonaws-mqcs="70"`)).status, 204)
    assert.deepStrictEqual(await servedKeys(ingest), ["ch~b/v0/1.cmfv"])
  })
})
