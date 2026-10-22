import { type Result } from "beeframe/base/Result"
import { getEventListeners } from "node:events"
import { assert, describe, expectTypeOf, it } from "vitest"
import { type ErrorOf, type Gen, type ValueOf, NoPermit, SYSTEM_CLOCK, TaggedError, TimedOut, all, attempt, fail, forEach, memo, run, semaphore, signal, timeout, tryWait, wait } from "./Gen.ts"
import { testClock } from "./Testing.ts"

class NotFound extends TaggedError("NotFound")<{ readonly error: string; readonly key: string }> {}
class Refused extends TaggedError("Refused")<{ readonly error: string; readonly status: number }> {}
class Other extends TaggedError("Other")<{ readonly error: string }> {}

const live = () => new AbortController().signal
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const never = new Promise<never>(noop)
function noop() {}

function* lookup(key: string): Gen<number, NotFound> {
  if (key === "") return yield* new NotFound({ error: "no key", key })
  return key.length
}

function* refuse(status: number) {
  if (status >= 400) yield* new Refused({ error: "refused", status })
  return status
}

function* both(key: string) {
  const length = yield* lookup(key)
  if (length > 3) return yield* refuse(length * 100)
  return String(length)
}

function* passOn<A, E = never>(body: Gen<A, E>): Gen<A, E> {
  return yield* body
}

describe("types", () => {
  it("accumulates the error union across yield*s, branches and nested helpers", () => {
    expectTypeOf<ErrorOf<ReturnType<typeof both>>>().toEqualTypeOf<NotFound | Refused>()
    expectTypeOf<ValueOf<ReturnType<typeof both>>>().toEqualTypeOf<string | number>()
    expectTypeOf<ErrorOf<ReturnType<typeof passOn<number, Other>>>>().toEqualTypeOf<Other>()
    const passed = passOn(both("k"))
    expectTypeOf<ErrorOf<typeof passed>>().toEqualTypeOf<NotFound | Refused>()
    const awaited = passOn(wait(Promise.resolve(1)))
    expectTypeOf<ErrorOf<typeof awaited>>().toEqualTypeOf<never>()
    expectTypeOf<Awaited<ReturnType<typeof run<number>>>>().toEqualTypeOf<Result<number, never>>()
    const ran = run(wait(Promise.resolve(1)), live())
    expectTypeOf<Awaited<typeof ran>>().toEqualTypeOf<Result<number, never>>()
    const lookalike = fail({ promise: Promise.resolve(1), marker: undefined })
    expectTypeOf<ErrorOf<typeof lookalike>>().toEqualTypeOf<{ promise: Promise<number>; marker: undefined }>()
    // @ts-expect-error a generic helper keeps E: were it any, this would compile
    const widened: Gen<number, NotFound> = passOn(both("k"))
    void widened
  })

  it("narrows the failure away in attempt", () => {
    function* caught() {
      const result = yield* attempt(both("k"))
      return result.ok ? result.value : result.error._tag
    }
    expectTypeOf<ErrorOf<ReturnType<typeof caught>>>().toEqualTypeOf<never>()
    expectTypeOf<ValueOf<ReturnType<typeof caught>>>().toEqualTypeOf<string | number>()
    function* refail() {
      const result = yield* attempt(both("k"))
      if (!result.ok && result.error._tag === "Refused") return yield* result.error
      return 0
    }
    expectTypeOf<ErrorOf<ReturnType<typeof refail>>>().toEqualTypeOf<Refused>()
  })

  it("keeps all's tuple positions and unions their errors", () => {
    function* pair() {
      return yield* all([lookup("a"), refuse(200)], { concurrency: 2 })
    }
    expectTypeOf<ValueOf<ReturnType<typeof pair>>>().toEqualTypeOf<[number, number]>()
    expectTypeOf<ErrorOf<ReturnType<typeof pair>>>().toEqualTypeOf<NotFound | Refused>()
    function* many(keys: ReadonlyArray<string>) {
      return yield* all(keys.map(lookup), { concurrency: 4 })
    }
    expectTypeOf<ValueOf<ReturnType<typeof many>>>().toEqualTypeOf<Array<number>>()
    expectTypeOf<ErrorOf<ReturnType<typeof many>>>().toEqualTypeOf<NotFound>()
    function* each(keys: ReadonlyArray<string>) {
      return yield* forEach(keys, (key) => lookup(key), { concurrency: 4 })
    }
    expectTypeOf<ErrorOf<ReturnType<typeof each>>>().toEqualTypeOf<NotFound>()
  })

  it("rejects a body annotated with one failure that yields another", () => {
    function* wrong(): Gen<number, NotFound> {
      // @ts-expect-error Refused is not NotFound
      return yield* refuse(500)
    }
    void wrong
    function* right(): Gen<number, NotFound | Refused> {
      return yield* refuse(500)
    }
    void right
  })
})

describe("run", () => {
  it("resolves a value, and a typed failure as a value", async () => {
    assert.deepStrictEqual(await run(both("ab"), live()), { ok: true, value: "2" })
    const failed = await run(both(""), live())
    assert.isFalse(failed.ok)
    if (failed.ok) return
    assert.instanceOf(failed.error, NotFound)
    assert.instanceOf(failed.error, Error)
    assert.strictEqual(failed.error._tag, "NotFound")
    assert.strictEqual(failed.error.message, "no key")
    assert.strictEqual(failed.error.key, "")
  })

  it("rejects on a defect, which attempt does not catch", async () => {
    const boom = new Error("boom")
    let closed = false
    function* broken(): Gen<number, NotFound> {
      try {
        yield* wait(Promise.resolve(1))
        throw boom
      } finally {
        closed = true
      }
    }
    function* caught() {
      return yield* attempt(broken())
    }
    const rejected = await run(caught(), live()).then(() => null, (thrown: Error) => thrown)
    assert.strictEqual(rejected, boom)
    assert.isTrue(closed)
  })

  it("throws a rejected wait where it was awaited", async () => {
    function* recovered() {
      try {
        return yield* wait(Promise.reject(new Error("no")))
      } catch (cause) {
        return cause instanceof Error ? cause.message : "?"
      }
    }
    assert.deepStrictEqual(await run(recovered(), live()), { ok: true, value: "no" })
  })

  it("never starts a body on a signal already aborted", async () => {
    const controller = new AbortController()
    controller.abort(new Error("gone"))
    let started = false
    function* body() {
      started = true
      return yield* wait(Promise.resolve(1))
    }
    const reason = await run(body(), controller.signal).then(() => null, (thrown: Error) => thrown.message)
    assert.strictEqual(reason, "gone")
    assert.isFalse(started)
  })
})

describe("attempt", () => {
  it("catches the failure and closes the failed body", async () => {
    const closed: Array<string> = []
    function* body(): Gen<number, NotFound> {
      try {
        using _ = { [Symbol.dispose]: () => void closed.push("using") }
        yield* wait(Promise.resolve(0))
        return yield* new NotFound({ error: "x", key: "k" })
      } finally {
        yield* wait(tick())
        closed.push("finally")
      }
    }
    function* caught() {
      const result = yield* attempt(body())
      closed.push("caught")
      return result.ok ? 0 : result.error.key
    }
    assert.deepStrictEqual(await run(caught(), live()), { ok: true, value: "k" })
    assert.deepStrictEqual(closed, ["using", "finally", "caught"])
  })
})

describe("cancellation", () => {
  it("finishes the cleanup of a body attempt caught when the run aborts during it", async () => {
    const controller = new AbortController()
    const steps: Array<string> = []
    function* body(): Gen<number, Other> {
      try {
        return yield* new Other({ error: "x" })
      } finally {
        yield* wait(sleepMs(20))
        steps.push("cleaned")
      }
    }
    const pending = run(attempt(body()), controller.signal)
    await tick()
    controller.abort()
    await pending.catch(noop)
    assert.deepStrictEqual(steps, ["cleaned"])
  })

  it("makes a cleanup that rejects a defect", async () => {
    function* body(): Gen<number, Other> {
      try {
        return yield* new Other({ error: "x" })
      } finally {
        yield* wait(Promise.reject(new Error("cleanup failed")))
      }
    }
    const thrown = await run(body(), live()).then(() => null, (error: Error) => error.message)
    assert.strictEqual(thrown, "cleanup failed")
  })

  it("interrupts the pending await at once and runs finally, using and async cleanup before run settles", async () => {
    const controller = new AbortController()
    const steps: Array<string> = []
    let cleanupSignal: AbortSignal | undefined
    function* body() {
      using _ = { [Symbol.dispose]: () => void steps.push("using") }
      try {
        yield* SYSTEM_CLOCK.sleep(10_000)
        steps.push("resumed")
      } finally {
        cleanupSignal = yield* signal()
        yield* wait(sleepMs(20))
        steps.push("async cleanup")
      }
    }
    const started = Date.now()
    const pending = run(body(), controller.signal)
    await tick()
    controller.abort(new Error("left"))
    const reason = await pending.then(() => null, (thrown: Error) => thrown.message)
    assert.strictEqual(reason, "left")
    assert.isBelow(Date.now() - started, 2_000)
    assert.deepStrictEqual(steps, ["async cleanup", "using"])
    assert.isFalse(cleanupSignal?.aborted)
  })

  it("closes the body attempt is running when the run aborts", async () => {
    const controller = new AbortController()
    const steps: Array<string> = []
    function* body(): Gen<number, NotFound> {
      try {
        return yield* wait(never)
      } finally {
        yield* wait(tick())
        steps.push("inner")
      }
    }
    const pending = run(attempt(body()), controller.signal)
    await tick()
    controller.abort()
    await pending.catch(noop)
    assert.deepStrictEqual(steps, ["inner"])
  })

  it("adds and removes its abort listener per await, so a long-lived signal does not grow", async () => {
    const controller = new AbortController()
    function* body() {
      let n = 0
      for (let at = 0; at < 3; at++) n += yield* wait(Promise.resolve(at))
      return n
    }
    for (let each = 0; each < 20_000; each++) await run(body(), controller.signal)
    assert.strictEqual(getEventListeners(controller.signal, "abort").length, 0)
    const pending = run(body(), controller.signal)
    assert.strictEqual(getEventListeners(controller.signal, "abort").length, 1, "and the check can fail")
    await pending
  })
})

describe("tryWait", () => {
  it("fails with what onReject makes of a rejection or a throw, and passes the run's signal", async () => {
    const rejected = await run(tryWait(() => Promise.reject(new Error("503")), (cause) => new Refused({ error: String(cause), status: 503 })), live())
    assert.isTrue(!rejected.ok && rejected.error.status === 503)
    const thrown = await run(tryWait(() => {
      throw new Error("sync")
    }, () => "mapped"), live())
    assert.deepStrictEqual(thrown, { ok: false, error: "mapped" })
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    const pending = run(tryWait((aborted) => {
      seen = aborted
      return never
    }, () => "x"), controller.signal)
    controller.abort()
    await pending.catch(noop)
    assert.isTrue(seen?.aborted)
  })
})

describe("forEach and all", () => {
  it("keeps at most concurrency bodies in flight and returns values in input order", async () => {
    let running = 0
    let most = 0
    function* body(ms: number) {
      running++
      most = Math.max(most, running)
      try {
        yield* wait(sleepMs(ms))
        return ms
      } finally {
        running--
      }
    }
    const result = await run(forEach([30, 5, 20, 1, 10, 2], body, { concurrency: 2 }), live())
    assert.deepStrictEqual(result, { ok: true, value: [30, 5, 20, 1, 10, 2] })
    assert.strictEqual(most, 2)
    assert.deepStrictEqual(await run(all([lookup("abc"), refuse(201)], { concurrency: 1 }), live()), { ok: true, value: [3, 201] })
  })

  it("aborts the siblings on the first failure and awaits their cleanup before failing", async () => {
    const steps: Array<string> = []
    function* slow() {
      try {
        yield* wait(never)
        return 0
      } finally {
        yield* wait(sleepMs(10))
        steps.push("sibling closed")
      }
    }
    function* failing() {
      yield* wait(tick())
      return yield* new Other({ error: "first" })
    }
    const result = await run(all([slow(), failing(), slow()], { concurrency: 3 }), live())
    steps.push("settled")
    assert.isTrue(!result.ok && result.error._tag === "Other")
    assert.deepStrictEqual(steps, ["sibling closed", "sibling closed", "settled"])
  })

  it("rejects on a defect after the siblings close, and aborts every body when the run aborts", async () => {
    const steps: Array<string> = []
    function* slow() {
      try {
        return yield* wait(never)
      } finally {
        steps.push("closed")
      }
    }
    function* broken(): Gen<number> {
      yield* wait(tick())
      throw new Error("defect")
    }
    const defect = await run(all([slow(), broken()], { concurrency: 2 }), live()).then(() => null, (thrown: Error) => thrown.message)
    assert.strictEqual(defect, "defect")
    assert.deepStrictEqual(steps, ["closed"])
    const controller = new AbortController()
    const pending = run(forEach([1, 2, 3], slow, { concurrency: 3 }), controller.signal)
    await tick()
    controller.abort()
    await pending.catch(noop)
    assert.deepStrictEqual(steps, ["closed", "closed", "closed", "closed"])
  })
})

describe("memo", () => {
  it("fails a caller that delegates to it with the load's failure, never resuming it past the get", async () => {
    const cache = memo<string, Other>({ capacity: 2 })
    let resumed = false
    function* caller() {
      yield* cache.get("k", function*() {
        return yield* new Other({ error: "load" })
      })
      resumed = true
    }
    const result = await run(attempt(caller()), live())
    assert.isTrue(result.ok && !result.value.ok && result.value.error._tag === "Other")
    assert.isFalse(resumed)
  })

  it("shares one load between concurrent gets, keeps no failure, and drops the least recently used", async () => {
    const cache = memo<string, Other>({ capacity: 2 })
    const loads: Array<string> = []
    const load = (key: string, failing = false) => function*() {
      loads.push(key)
      yield* wait(sleepMs(5))
      if (failing) return yield* new Other({ error: key })
      return key.toUpperCase()
    }
    const shared = await run(all([cache.get("a", load("a")), cache.get("a", load("a"))], { concurrency: 2 }), live())
    assert.deepStrictEqual(shared, { ok: true, value: ["A", "A"] })
    assert.deepStrictEqual(loads, ["a"])
    assert.isFalse((await run(cache.get("x", load("x", true)), live())).ok)
    assert.deepStrictEqual(await run(cache.get("x", load("x")), live()), { ok: true, value: "X" })
    await run(cache.get("a", load("a")), live())
    await run(cache.get("b", load("b")), live())
    await run(cache.get("a", load("a")), live())
    await run(cache.get("x", load("x")), live())
    assert.deepStrictEqual(loads, ["a", "x", "x", "b", "x"])
    cache.delete("a")
    await run(cache.get("a", load("a")), live())
    assert.deepStrictEqual(loads, ["a", "x", "x", "b", "x", "a"])
  })

  it("finishes and keeps a load every waiter has left, and aborts it only on close, awaiting its cleanup", async () => {
    const cache = memo<string>({ capacity: 10 })
    let loads = 0
    let loadSignal: AbortSignal | undefined
    let cleaned = false
    function* load() {
      loads++
      loadSignal = yield* signal()
      try {
        yield* wait(sleepMs(30))
        return "done"
      } finally {
        cleaned = true
      }
    }
    const leaving = new AbortController()
    const left = run(cache.get("k", load), leaving.signal)
    await tick()
    leaving.abort()
    await left.catch(noop)
    assert.isFalse(loadSignal?.aborted)
    await sleepMs(40)
    assert.isTrue(cleaned)
    assert.deepStrictEqual(await run(cache.get("k", load), live()), { ok: true, value: "done" })
    assert.strictEqual(loads, 1)
    cleaned = false
    const pending = run(cache.get("j", load), live())
    await tick()
    await cache.close()
    assert.isTrue(loadSignal?.aborted)
    assert.isTrue(cleaned)
    assert.isFalse(await pending.then(() => true, () => false))
  })

  it("drops the least recently used past its weight, and keeps nothing heavier than all of it", async () => {
    const cache = memo<string>({ capacity: Infinity, weight: { of: (value) => value.length, limit: 4 } })
    const loads: Array<string> = []
    const load = (value: string) => function*() {
      loads.push(value)
      return yield* wait(Promise.resolve(value))
    }
    for (const value of ["aa", "bb", "cc", "aa", "toolong", "toolong"]) await run(cache.get(value, load(value)), live())
    assert.deepStrictEqual(loads, ["aa", "bb", "cc", "aa", "toolong", "toolong"])
  })
})

describe("semaphore", () => {
  const holder = (order: Array<number>, n: number, release: Promise<void>) => function*() {
    order.push(n)
    yield* wait(release)
    return n
  }

  it("serves waiters in order, and a waiter aborted in the queue never takes a permit", async () => {
    const lock = semaphore(1)
    const order: Array<number> = []
    const gate = Promise.withResolvers<void>()
    const first = run(lock.withPermit(holder(order, 1, gate.promise)()), live())
    const aborted = new AbortController()
    const skipped = run(lock.withPermit(holder(order, 2, Promise.resolve())()), aborted.signal)
    const third = run(lock.withPermit(holder(order, 3, Promise.resolve())()), live())
    const fourth = run(lock.withPermit(holder(order, 4, Promise.resolve())()), live())
    await tick()
    aborted.abort()
    await skipped.catch(noop)
    const busy = await run(lock.tryWithPermit(wait(Promise.resolve(0))), live())
    assert.isTrue(!busy.ok && busy.error instanceof NoPermit)
    gate.resolve()
    await Promise.all([first, third, fourth])
    assert.deepStrictEqual(order, [1, 3, 4])
  })

  it("returns the permit on a failure, a defect and an abort; tryWithPermit never waits", async () => {
    const lock = semaphore(1)
    await run(lock.withPermit(fail("no")), live())
    await run(lock.withPermit((function*(): Gen<void> {
      yield* wait(Promise.resolve())
      throw new Error("defect")
    })()), live()).catch(noop)
    const controller = new AbortController()
    const held = run(lock.withPermit(wait(never)), controller.signal)
    await tick()
    const busy = await run(lock.tryWithPermit(wait(Promise.resolve(1))), live())
    assert.isTrue(!busy.ok && busy.error instanceof NoPermit)
    controller.abort()
    await held.catch(noop)
    assert.deepStrictEqual(await run(lock.tryWithPermit(wait(Promise.resolve(1))), live()), { ok: true, value: 1 })
  })
})

describe("timeout and the test clock", () => {
  it("aborts the body past ms on the clock, runs its cleanup, and fails TimedOut", async () => {
    const clock = testClock(0)
    let closed = false
    function* slow() {
      try {
        yield* clock.sleep(1_000)
        return "late"
      } finally {
        yield* wait(tick())
        closed = true
      }
    }
    function* body() {
      const pending = run(timeout(slow(), 100, clock), live())
      yield* clock.adjust(99)
      assert.isFalse(closed)
      yield* clock.adjust(1)
      return yield* wait(pending)
    }
    const result = await run(body(), live())
    assert.isTrue(result.ok && !result.value.ok && result.value.error instanceof TimedOut)
    assert.isTrue(closed)
    function* quick() {
      return yield* timeout(wait(Promise.resolve("fast")), 100, clock)
    }
    assert.deepStrictEqual(await run(quick(), live()), { ok: true, value: "fast" })
  })

  it("wakes sleeps in time order, the same instant in scheduling order, each at its own time", async () => {
    const clock = testClock(1_000)
    const woke: Array<string> = []
    const sleeper = (name: string, ms: number) => function*() {
      yield* clock.sleep(ms)
      woke.push(`${name}@${clock.now()}`)
    }
    const sleeping = [sleeper("c", 30)(), sleeper("a", 10)(), sleeper("b", 10)(), sleeper("d", 50)()].map((body) => run(body, live()))
    const driving = run(clock.adjust(40), live())
    await driving
    assert.deepStrictEqual(woke, ["a@1010", "b@1010", "c@1030"])
    assert.strictEqual(clock.now(), 1_040)
    await run(clock.setTime(1_050), live())
    await Promise.all(sleeping)
    assert.deepStrictEqual(woke, ["a@1010", "b@1010", "c@1030", "d@1050"])
  })
})

describe("closing a yield* chain", () => {
  const chain = (steps: Array<string>) => {
    function* inner(): Gen<number> {
      try {
        return yield* wait(never)
      } finally {
        yield* wait(sleepMs(10))
        steps.push("inner cleaned")
      }
    }
    function* middle(): Gen<number> {
      const value = yield* inner()
      steps.push("middle resumed")
      return value
    }
    function* outer(): Gen<number> {
      const value = yield* middle()
      steps.push("outer resumed")
      return value
    }
    return outer
  }

  it("drives the innermost cleanup to its end on an abort, resuming no frame above", async () => {
    const steps: Array<string> = []
    const controller = new AbortController()
    const pending = run(chain(steps)(), controller.signal)
    await tick()
    controller.abort()
    await pending.catch(noop)
    steps.push("settled")
    assert.deepStrictEqual(steps, ["inner cleaned", "settled"])
  })

  it("does so when a sibling in all fails", async () => {
    const steps: Array<string> = []
    function* failing() {
      yield* wait(tick())
      return yield* new Other({ error: "sibling" })
    }
    const result = await run(all([chain(steps)(), failing()], { concurrency: 2 }), live())
    steps.push("settled")
    assert.isTrue(!result.ok && result.error._tag === "Other")
    assert.deepStrictEqual(steps, ["inner cleaned", "settled"])
  })

  it("does so on a timeout", async () => {
    const steps: Array<string> = []
    const result = await run(timeout(chain(steps)(), 5, SYSTEM_CLOCK), live())
    steps.push("settled")
    assert.isTrue(!result.ok && result.error._tag === "TimedOut")
    assert.deepStrictEqual(steps, ["inner cleaned", "settled"])
  })

  it("does so through a child aborted with its run", async () => {
    const steps: Array<string> = []
    const controller = new AbortController()
    function* outer() {
      yield* all([chain(steps)()], { concurrency: 1 })
      steps.push("caller resumed")
    }
    const pending = run(outer(), controller.signal)
    await tick()
    controller.abort()
    await pending.catch(noop)
    steps.push("settled")
    assert.deepStrictEqual(steps, ["inner cleaned", "settled"])
  })

  it("makes a catch that swallows its closing a defect", async () => {
    const controller = new AbortController()
    function* swallowing() {
      try {
        yield* wait(never)
      } catch {
        return 0
      }
      return 1
    }
    const pending = run(swallowing(), controller.signal)
    await tick()
    controller.abort()
    const thrown = await pending.then(() => null, (error: Error) => error.message)
    assert.strictEqual(thrown, "a Gen caught its own closing instead of rethrowing it")
  })

  it("does so through memo when it closes, its caller having left", async () => {
    const steps: Array<string> = []
    const cache = memo<number>({ capacity: 2 })
    const controller = new AbortController()
    function* caller() {
      yield* cache.get("k", chain(steps))
      steps.push("caller resumed")
    }
    const pending = run(caller(), controller.signal)
    await tick()
    controller.abort()
    await pending.catch(noop)
    steps.push("left")
    await cache.close()
    assert.deepStrictEqual(steps, ["left", "inner cleaned"])
  })

})
