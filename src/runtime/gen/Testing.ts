import type { Result } from "beeframe/base/Result"
import { attempt, type Clock, type Gen, NEVER, promised, wait } from "./Gen.ts"

/** `body`'s value, or a rejection with its typed failure, so an assertion reads like the promise it was. */
export const ran = <A, E>(body: Gen<A, E>): Promise<A> => promised(body, NEVER)

/** The typed failure `body` ends in; a body that succeeds fails the test. */
export const failureOf = async <A, E>(body: Gen<A, E>): Promise<E> => {
  const result = await ran(attempt(body))
  if (result.ok) throw new Error(`expected a failure, got ${String(result.value)}`)
  return result.error
}

/** What `promise` rejects with, as the caller states its API rejects; a promise that resolves fails the test. */
export const rejectionOf = <E>(promise: PromiseLike<unknown>): Promise<E> =>
  Promise.resolve(promise).then((value) => {
    throw new Error(`expected a rejection, got ${String(value)}`)
  }, (error: E) => error)

/** The value `result` holds; a failure fails the test with what it says. */
export const valueOf = <A, E>(result: Result<A, E>): A => {
  if (result.ok) return result.value
  throw new Error(`expected a value, got ${JSON.stringify(result.error)}`)
}

/** The failure `result` holds; a value fails the test with what it is. */
export const errorOf = <A, E>(result: Result<A, E>): E => {
  if (!result.ok) return result.error
  throw new Error(`expected a failure, got ${JSON.stringify(result.value)}`)
}

const delay = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) return reject(signal.reason)
    const aborted = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted)
      resolve()
    }, ms)
    signal?.addEventListener("abort", aborted, { once: true })
  })

/**
 * Asks `holds` every `everyMs` of real time until it holds, and whether it did before `timeoutMs` passed; an abort of
 * `signal` rejects with its reason. For what a test waits on outside its own clock: a socket, a child process, a page.
 */
export const until = async (
  holds: () => boolean | PromiseLike<boolean>,
  { everyMs, signal, timeoutMs }: { readonly timeoutMs: number; readonly everyMs: number; readonly signal?: AbortSignal | undefined }
): Promise<boolean> => {
  for (const deadline = Date.now() + timeoutMs; ; await delay(everyMs, signal)) {
    if (await holds()) return true
    if (Date.now() > deadline) return false
  }
}

/** Real time for work in flight outside a test clock (a socket, a stream) to run while that clock stands still. */
export const settle = () => delay(150, undefined)

/** `promise` after `settle`, with whether it had finished by then: what a test asserts is still waiting. */
export const pending = async <A>(promise: Promise<A>) => {
  let done = false
  void promise.then(() => {
    done = true
  }, () => undefined)
  await settle()
  return { promise, done: () => done }
}

/** `clock` moved `ms` on in `stepMs` steps, each followed by a moment of real time for what it woke to run. */
export const advance = async (clock: TestClock, ms: number, stepMs: number) => {
  for (let step = 0; step < ms; step += stepMs) {
    await ran(clock.adjust(stepMs))
    await delay(5, undefined)
  }
}

const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** A few turns of the event loop, so what already arrived is handled before a test's clock moves on: never a span of time. */
export const settled = async () => {
  for (let turn = 0; turn < 5; turn++) await macrotask()
}

export interface TestClock extends Clock {
  /** Move time on by `ms`, waking each sleep it passes in time order and letting it run before the next. */
  adjust(ms: number): Gen<void>
  setTime(ms: number): Gen<void>
}

interface Sleeper {
  readonly at: number
  readonly wake: () => void
}

/** A virtual clock starting at `start` ms: time moves only when a test says so. */
export const testClock = (start: number): TestClock => {
  let now = start
  const sleepers: Array<Sleeper> = []
  function* setTime(to: number): Gen<void> {
    for (let first = sleepers[0]; first !== undefined && first.at <= to; first = sleepers[0]) {
      sleepers.shift()
      now = first.at
      first.wake()
      yield* wait(macrotask())
    }
    now = to
  }
  return {
    now: () => now,
    *sleep(ms) {
      let sleeper: Sleeper | undefined
      const woken = new Promise<void>((resolve) => {
        sleeper = { at: now + ms, wake: resolve }
        const after = sleepers.findIndex((each) => each.at > now + ms)
        sleepers.splice(after === -1 ? sleepers.length : after, 0, sleeper)
      })
      try {
        yield* wait(woken)
      } finally {
        if (sleeper !== undefined && sleepers.includes(sleeper)) sleepers.splice(sleepers.indexOf(sleeper), 1)
      }
    },
    adjust: (ms) => setTime(now + ms),
    setTime
  }
}
