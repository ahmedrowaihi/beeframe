import { assert, describe, it } from "vitest"
import { key } from "./fixtures/Keys.ts"
import { plainWrapper } from "./KeyWrap.ts"

describe("plainWrapper", () => {
  it("returns a key unchanged, which is why it is for development only", async () => {
    assert.deepStrictEqual(await plainWrapper.wrap(key), key)
    assert.deepStrictEqual(await plainWrapper.unwrap(await plainWrapper.wrap(key)), key)
  })
})
