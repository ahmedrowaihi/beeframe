import { assert, describe, it } from "vitest"
import { notModified, rangeHonoured } from "./Conditional.ts"

describe("notModified", () => {
  it.each([
    [undefined, `"a"`, false],
    [`"a"`, undefined, false],
    [`"a"`, `"a"`, true],
    [`W/"a"`, `"a"`, true],
    [`"a"`, `W/"a"`, true],
    [`"b", W/"a"`, `"a"`, true],
    [`"b","c"`, `"a"`, false],
    ["*", `"a"`, true],
    [`"a,b"`, `"a"`, false]
  ] as const)("If-None-Match %s against %s is %s", (header, etag, expected) => assert.strictEqual(notModified(header, etag), expected))
})

describe("rangeHonoured", () => {
  it.each([
    [undefined, `"a"`, true],
    [`"a"`, `"a"`, true],
    [`"b"`, `"a"`, false],
    [`W/"a"`, `"a"`, false],
    [`W/"a"`, `W/"a"`, false],
    ["Wed, 21 Oct 2015 07:28:00 GMT", `"a"`, false],
    [`"a"`, undefined, false]
  ] as const)("If-Range %s against %s is %s", (header, etag, expected) => assert.strictEqual(rangeHonoured(header, etag), expected))
})
