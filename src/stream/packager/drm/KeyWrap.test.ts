import { bytesOfHex } from "beeframe/base/Bytes"
import { assert, describe, it } from "vitest"
import { plainWrapper } from "./KeyWrap.ts"

const key = bytesOfHex("202122232425262728292a2b2c2d2e2f")!

describe("plainWrapper", () => {
  it("returns a key unchanged, which is why it is for development only", async () => {
    assert.deepStrictEqual(await plainWrapper.wrap(key), key)
    assert.deepStrictEqual(await plainWrapper.unwrap(await plainWrapper.wrap(key)), key)
  })
})
