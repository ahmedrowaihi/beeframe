import { type Json } from "beeframe/base/Json"
import { assert, describe, it } from "vitest"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { ScenarioSpec } from "../media/Spec.ts"
import { canonical, shareOf, specOf } from "./Share.ts"

const specOfJson = (input: Json) => decodeOrThrow(ScenarioSpec, input)

const SPEC = specOfJson({
  name: "404 on segment 3",
  stream: { kind: "generated", renditions: ["360p", "720p"] },
  faults: [{ kind: "status", status: 404, segment: 3 }, { kind: "delay", ms: 1500, segment: 5 }]
})

describe("a scenario shared as one line", () => {
  it("comes back as the spec that was sent", () => {
    const back = specOf(shareOf(SPEC))
    assert.isTrue(back.ok)
    assert.deepStrictEqual(back.ok ? back.value : null, SPEC)
  })

  it("is one line, safe in a URL, a message and a shell argument", () => {
    const share = shareOf(SPEC)
    assert.match(share, /^cb1\.[A-Za-z0-9_-]+$/, "Base64url and nothing else")
    assert.isFalse(share.includes("\n"), "one line")
    assert.strictEqual(encodeURIComponent(share), share, "a URL carries it unescaped")
  })

  it("carries the same scenario however the sender happened to write it", () => {
    const sameOtherOrder = specOfJson({
      stream: { renditions: ["360p", "720p"], kind: "generated" },
      faults: [{ kind: "status", status: 404, segment: 3 }, { kind: "delay", ms: 1500, segment: 5 }],
      name: "404 on segment 3"
    })
    assert.strictEqual(shareOf(sameOtherOrder), shareOf(SPEC))
    assert.strictEqual(canonical({ b: 1, a: 2 }), canonical({ a: 2, b: 1 }))
  })

  it("refuses what did not come from here, rather than half-reading it", () => {
    for (const [bad, why] of [
      ["", "empty"],
      ["hello", "not a share string"],
      ["sc_0123456789ab", "a scenario id"],
      [`cb2.${shareOf(SPEC).slice("cb1.".length)}`, "another encoding"],
      [`cb1.!!!not base64!!!`, "not Base64url"],
      [`cb1.${Buffer.from("not json").toString("base64url")}`, "not JSON"],
      [`cb1.${Buffer.from(`{"stream":{"kind":"nonsense"}}`).toString("base64url")}`, "not a scenario spec"]
    ] as const) {
      assert.isFalse(specOf(bad).ok, why)
    }
  })
})
