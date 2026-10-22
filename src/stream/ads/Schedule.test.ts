import { assert, describe, it } from "vitest"
import { type Avail, filledRequestOf, GET_ADS_REQUEST, personalizedOf, recurringPrefetchesOf, unsuppressedOf } from "./Schedule.ts"

const availAt = (at: number, duration: number): Avail => ({ at, duration, vast: "https://ads.example/vast", variables: {} })

describe("unsuppressedOf", () => {
  const join = 1000

  it("fills every break when suppression is OFF", () => {
    assert.deepStrictEqual(unsuppressedOf(availAt(900, 30), { mode: "OFF" }, join), availAt(900, 30))
  })

  it("BEHIND_LIVE_EDGE leaves out each break starting on or before the value behind the join, the whole of one in progress", () => {
    const behind = { mode: "BEHIND_LIVE_EDGE", value: 0 } as const
    assert.isNull(unsuppressedOf(availAt(990, 30), behind, join), "in progress at the join")
    assert.isNull(unsuppressedOf(availAt(1000, 30), behind, join), "on the join")
    assert.deepStrictEqual(unsuppressedOf(availAt(1010, 30), behind, join), availAt(1010, 30))
    const window = { mode: "BEHIND_LIVE_EDGE", value: 45 } as const
    assert.deepStrictEqual(unsuppressedOf(availAt(960, 30), window, join), availAt(960, 30), "within 45 s behind")
    assert.isNull(unsuppressedOf(availAt(950, 30), window, join), "45 s or more behind")
  })

  it("AFTER_LIVE_EDGE leaves out each break starting on or before the value after the join, or with PARTIAL_AVAIL fills the part past it", () => {
    const full = { mode: "AFTER_LIVE_EDGE", value: 20, fillPolicy: "FULL_AVAIL_ONLY" } as const
    assert.isNull(unsuppressedOf(availAt(1010, 30), full, join))
    assert.isNull(unsuppressedOf(availAt(980, 60), full, join), "in progress across the whole period")
    assert.deepStrictEqual(unsuppressedOf(availAt(1030, 30), full, join), availAt(1030, 30))
    const partial = { ...full, fillPolicy: "PARTIAL_AVAIL" } as const
    assert.deepStrictEqual(unsuppressedOf(availAt(1010, 30), partial, join), availAt(1020, 20), "the part after the period")
    assert.deepStrictEqual(unsuppressedOf(availAt(980, 60), partial, join), availAt(1020, 20), "from before the join to past the period")
    assert.isNull(unsuppressedOf(availAt(990, 20), partial, join), "ending inside the period")
  })
})

describe("personalizedOf", () => {
  it("abandons a replacing break whose ads fall short of it by more than the threshold, and never an inserted one", () => {
    assert.isTrue(personalizedOf(30, 24, 6))
    assert.isFalse(personalizedOf(30, 23.9, 6))
    assert.isTrue(personalizedOf(30, 0, null), "no threshold")
    assert.isTrue(personalizedOf(0, 6, 0), "an inserted break replaces nothing to fall short of")
  })
})

describe("recurringPrefetchesOf", () => {
  it("retrieves at the start and the delay after each avail ends, each kept for the expiration, until the end", () => {
    const recurring = { start: 1000, end: 1300, delayAfterAvailEnd: 10, retrievedAdExpiration: 120, vast: "https://ads.example/vast", availMatching: [] }
    const prefetches = recurringPrefetchesOf(recurring, [availAt(1100, 30), availAt(1290, 30), availAt(900, 30)])
    assert.deepStrictEqual(prefetches.map(({ consumption, retrieval }) => [retrieval.start, retrieval.end, consumption.end]), [
      [1000, 1120, 1120],
      [1140, 1260, 1260]
    ])
  })
})

describe("filledRequestOf", () => {
  const variables = { "session.user_agent": `Player "X"\\1`, "session.uuid": "abc" }

  it("fills each {{name}} of the headers and body, JSON-escaped in a JSON body, an unknown one by nothing", () => {
    const filled = filledRequestOf({
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent": "{{session.user_agent}}" },
      body: `{"id":"{{session.uuid}}","ua":"{{session.user_agent}}","x":"{{unknown}}"}`,
      compression: "none"
    }, variables)
    assert.deepStrictEqual(filled.headers, { "Content-Type": "application/json", "X-Agent": `Player "X"\\1` })
    assert.deepStrictEqual(JSON.parse(filled.body!), { id: "abc", ua: `Player "X"\\1`, x: "" })
  })

  it("leaves a body that is not JSON as written, and the plain GET as it is", () => {
    assert.strictEqual(filledRequestOf({ ...GET_ADS_REQUEST, method: "POST", body: "ua={{session.user_agent}}" }, variables).body, `ua=Player "X"\\1`)
    assert.deepStrictEqual(filledRequestOf(GET_ADS_REQUEST, variables), GET_ADS_REQUEST)
  })
})
