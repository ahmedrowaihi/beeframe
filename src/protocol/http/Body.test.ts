import { assert, describe, it } from "vitest"
import { cappedBytesOf } from "./Body.ts"

const bodyOf = (...chunks: ReadonlyArray<ReadonlyArray<number>>) => {
  let cancelled = false
  let pulled = 0
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      const next = chunks[pulled++]
      if (next === undefined) controller.close()
      else controller.enqueue(Uint8Array.from(next))
    },
    cancel: () => {
      cancelled = true
    }
  })
  return { body, cancelled: () => cancelled }
}

describe("cappedBytesOf", () => {
  it("reads a body within its limit whole, chunks joined", async () => {
    const { body, cancelled } = bodyOf([1, 2], [3])
    const { bytes, whole } = await cappedBytesOf(body, 3)
    assert.deepStrictEqual([[...bytes], whole, cancelled()], [[1, 2, 3], true, false])
  })

  it("stops a longer body past its limit, cancels the rest and keeps only the limit", async () => {
    const { body, cancelled } = bodyOf([1, 2], [3, 4], [5])
    const { bytes, whole } = await cappedBytesOf(body, 3)
    assert.deepStrictEqual([[...bytes], whole, cancelled()], [[1, 2, 3], false, true])
  })

  it("takes no body as an empty one", async () => {
    const { bytes, whole } = await cappedBytesOf(null, 0)
    assert.deepStrictEqual([bytes.length, whole], [0, true])
  })
})
