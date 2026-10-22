/* oxlint-disable gen/no-bare-yield -- this module yields the steps every other Gen delegates to */
import { Bounded, type Weight } from "beeframe/base/Bounded"
import type { Result } from "beeframe/base/Result"

class AwaitStep {
  readonly step = "await"
  readonly promise: PromiseLike<unknown>
  constructor(promise: PromiseLike<unknown>) {
    this.promise = promise
  }
}

class SignalStep {
  readonly step = "signal"
}

export type Await = AwaitStep

export type CurrentSignal = SignalStep

/**
 * A computation that returns `A` or fails with `E`: any `function*` whose `yield*`s are Gens is one. A failure is
 * yielded as itself, so `E` is inferred as the union of every failure a body delegates to, however many sources it
 * comes from; only a failure, an `Await` or a `CurrentSignal` reaches the driver.
 */
export type Gen<A, E = never> = Generator<E | Await | CurrentSignal, A, any>

export type ValueOf<G> = G extends Generator<any, infer A, any> ? A : never

export type ErrorOf<G> = G extends Generator<infer Y, any, any> ? Exclude<Y, Await | CurrentSignal> : never

const RESUMED = "a failed Gen was resumed"

/** Fail with `error`, which only `attempt` catches. */
export function* fail<E>(error: E): Gen<never, E> {
  yield error
  throw new Error(RESUMED)
}

/** Await `promise`; an abort of the run interrupts it at once, and a rejection is thrown where it is awaited. */
export function* wait<A>(promise: PromiseLike<A>): Gen<A> {
  // SAFETY: the driver resumes an Await step with exactly what its promise resolved to
  return (yield new AwaitStep(promise)) as A
}

const CURRENT_SIGNAL = new SignalStep()

/** The run's signal, aborted with the run, for a host callback that takes one. */
export function* signal(): Gen<AbortSignal> {
  // SAFETY: the driver resumes a CurrentSignal step with the run's signal
  return (yield CURRENT_SIGNAL) as AbortSignal
}

/** Call `call` with the run's signal and await what it returns; a throw or a rejection fails as `onReject` says. */
export function* tryWait<A, E>(call: (signal: AbortSignal) => A | PromiseLike<A>, onReject: (cause: unknown) => E): Gen<A, E> {
  const aborted = yield* signal()
  let returned: A | PromiseLike<A>
  try {
    returned = call(aborted)
  } catch (cause) {
    return yield* fail(onReject(cause))
  }
  const result = yield* wait(Promise.resolve(returned).then(
    (value): Result<A, E> => ({ ok: true, value }),
    (cause): Result<A, E> => ({ ok: false, error: onReject(cause) })
  ))
  return result.ok ? result.value : yield* fail(result.error)
}

export interface Tagged<T extends string> extends Error {
  readonly _tag: T
  [Symbol.iterator](): Generator<this, never, any>
}

/** An error class tagged `tag` whose instance is its own failing step: `return yield* new NotFound({ error })`. */
export const TaggedError = <const T extends string>(tag: T) =>
  // SAFETY: Object.assign copies every field of F onto the instance, which is all the asserted type adds to the class
  class extends Error {
    readonly _tag: T = tag
    constructor(fields: { readonly error: string }) {
      super(fields.error)
      Object.assign(this, fields)
    }
    *[Symbol.iterator](): Generator<this, never, any> {
      yield this
      throw new Error(RESUMED)
    }
  } as new<F extends { readonly error: string }>(fields: F) => Readonly<F> & Tagged<T>

const CLOSING_FAILED = "a Gen failed while it was being closed: cleanup cannot fail"
const CAUGHT = "a Gen caught its own closing instead of rethrowing it"
const CLOSED = Symbol("closed")

/** Whether `cause` is the throw that closes a Gen, which a `catch` around a `yield*` rethrows. */
export const isClosing = (cause: unknown): boolean => cause === CLOSED

/**
 * Close `body` by throwing `CLOSED` where it is suspended and drive every step its `finally` and `using` blocks yield.
 * A throw, unlike `return()`, is rethrown by each frame once its cleanup ends, so no frame above a cleanup that yields
 * is resumed. Interrupted while it runs, the pending step is yielded again and the interruption rethrown at the end.
 */
function* close<A, E>(body: Gen<A, E>): Gen<void> {
  let interrupted = false
  try {
    let next = body.throw(CLOSED)
    while (next.done !== true) {
      const step = next.value
      if (!(step instanceof AwaitStep || step instanceof SignalStep)) {
        next = body.throw(new Error(CLOSING_FAILED))
        continue
      }
      let sent: unknown
      try {
        sent = yield step
      } catch (cause) {
        if (cause === CLOSED) interrupted = true
        else next = body.throw(cause)
        continue
      }
      next = body.next(sent)
    }
  } catch (cause) {
    if (cause !== CLOSED) throw cause
    if (interrupted) throw cause
    return
  }
  throw new Error(CAUGHT)
}

/** Catch the typed failure of `body` as a value; a thrown exception, a defect, passes through. */
export function* attempt<A, E = never>(body: Gen<A, E>): Gen<Result<A, E>> {
  try {
    let next = body.next()
    for (;;) {
      if (next.done === true) return { ok: true, value: next.value }
      const step = next.value
      if (!(step instanceof AwaitStep || step instanceof SignalStep)) return { ok: false, error: step }
      let sent: unknown
      try {
        sent = yield step
      } catch (cause) {
        if (cause === CLOSED) throw cause
        next = body.throw(cause)
        continue
      }
      next = body.next(sent)
    }
  } finally {
    yield* close(body)
  }
}

const INTERRUPTED = Symbol("interrupted")

/** A signal that never aborts, for a run nothing may stop. */
export const NEVER: AbortSignal = new AbortController().signal

const interruptible = <A>(promise: PromiseLike<A>, signal: AbortSignal) =>
  new Promise<A>((resolve, reject) => {
    if (signal.aborted) return reject(INTERRUPTED)
    const onAbort = () => reject(INTERRUPTED)
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (cause) => {
        signal.removeEventListener("abort", onAbort)
        reject(cause)
      }
    )
  })

const drive = async <A, E>(body: Gen<A, E>, signal: AbortSignal): Promise<Result<A, E>> => {
  let next = body.next()
  for (;;) {
    if (next.done === true) return { ok: true, value: next.value }
    const step = next.value
    if (step instanceof SignalStep) {
      next = body.next(signal)
      continue
    }
    if (!(step instanceof AwaitStep)) {
      await drive(close(body), NEVER)
      return { ok: false, error: step }
    }
    let value: unknown
    try {
      value = await interruptible(step.promise, signal)
    } catch (cause) {
      if (cause !== INTERRUPTED) {
        next = body.throw(cause)
        continue
      }
      await drive(close(body), NEVER)
      throw signal.reason
    }
    next = body.next(value)
  }
}

const started = async <A, E>(make: () => Gen<A, E>, signal: AbortSignal) => drive(make(), signal)

/**
 * Drive `body` to its end under `signal`. A typed failure resolves `{ ok: false }`; a thrown exception (a defect)
 * rejects; an abort rejects with the signal's reason once the body's cleanup has run, and a signal already aborted
 * never starts the body. Cleanup is uninterruptible: once a run fails or aborts, its generator is closed by a throw
 * under a signal that never aborts, and every step its `finally` and `using` blocks yield is driven to the end before
 * `run` settles.
 */
export const run = <A, E = never>(body: Gen<A, E>, signal: AbortSignal): Promise<Result<A, E>> =>
  signal.aborted ? Promise.reject(signal.reason) : drive(body, signal)

/** `body`'s value under `signal`, its typed failure thrown: a Gen handed to a host that takes a promise. */
export const promised = async <A, E>(body: Gen<A, E>, signal: AbortSignal): Promise<A> => {
  const result = await run(body, signal)
  if (!result.ok) throw result.error
  return result.value
}

/**
 * `body` run to its end whatever becomes of the run it is called from: an abort of that run waits for it to finish
 * and is rethrown once it has.
 */
export function* uninterruptible<A, E>(body: Gen<A, E>): Gen<A, E> {
  const running = run(body, NEVER)
  let result: Result<A, E> | undefined
  try {
    result = yield* wait(running)
  } finally {
    if (result === undefined) yield* wait(running)
  }
  return result.ok ? result.value : yield* fail(result.error)
}

const noop = () => {}

/** Run `make` under a controller of its own under the run's signal, and await it; leaving early aborts it and awaits its cleanup. */
function* child<A>(make: (controller: AbortController) => Promise<A>): Gen<A> {
  const parent = yield* signal()
  const controller = new AbortController()
  const abort = () => controller.abort(parent.reason)
  if (parent.aborted) abort()
  else parent.addEventListener("abort", abort, { once: true })
  const running = make(controller)
  let settled = false
  try {
    const value = yield* wait(running)
    settled = true
    return value
  } finally {
    parent.removeEventListener("abort", abort)
    if (!settled) {
      controller.abort()
      yield* wait(running.then(noop, noop))
    }
  }
}

const pool = <T, A, E>(
  items: Iterable<T>,
  body: (item: T, index: number) => Gen<A, E>,
  concurrency: number,
  controller: AbortController
) =>
  new Promise<Result<Array<A>, E>>((resolve, reject) => {
    const signal = controller.signal
    const iterator = items[Symbol.iterator]()
    const values: Array<A> = []
    let index = 0
    let running = 0
    let exhausted = false
    let stopped: (() => void) | undefined
    const finish = () => {
      if (running > 0) return
      if (stopped !== undefined) stopped()
      else if (exhausted) resolve({ ok: true, value: values })
    }
    const stop = (settle: () => void) => {
      if (stopped !== undefined) return
      stopped = settle
      controller.abort()
    }
    const launch = () => {
      while (stopped === undefined && !signal.aborted && running < concurrency) {
        const item = iterator.next()
        if (item.done === true) {
          exhausted = true
          break
        }
        const at = index++
        running++
        started(() => body(item.value, at), signal).then(
          (result) => {
            running--
            if (result.ok) values[at] = result.value
            else stop(() => resolve({ ok: false, error: result.error }))
            launch()
          },
          (defect) => {
            running--
            stop(() => reject(defect))
            launch()
          }
        )
      }
      finish()
    }
    launch()
  })

export interface Concurrency {
  readonly concurrency: number
}

/**
 * `body` over every item, at most `concurrency` at once, the values in input order. The first failure or defect
 * aborts the others and awaits their cleanup before it is the result.
 */
export function* forEach<T, A, E = never>(items: Iterable<T>, body: (item: T, index: number) => Gen<A, E>, options: Concurrency): Gen<Array<A>, E> {
  if (!(options.concurrency >= 1)) throw new RangeError(`concurrency must be at least 1, not ${options.concurrency}`)
  const result = yield* child((controller) => pool(items, body, options.concurrency, controller))
  return result.ok ? result.value : yield* fail(result.error)
}

/** Every body, as `forEach` runs them, each value at its body's position. */
export function* all<const G extends ReadonlyArray<Gen<unknown, unknown>>>(
  bodies: G,
  options: Concurrency
): Gen<{ -readonly [K in keyof G]: ValueOf<G[K]> }, ErrorOf<G[number]>> {
  // SAFETY: forEach returns each body's value at the body's own index and fails only with what a body failed with
  return yield* forEach(bodies, (body) => body, options) as Gen<{ -readonly [K in keyof G]: ValueOf<G[K]> }, ErrorOf<G[number]>>
}

/** Time as a run sees it; `sleep` is interrupted by an abort of the run. */
export interface Clock {
  now(): number
  sleep(ms: number): Gen<void>
}

export const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  *sleep(ms) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      yield* wait(new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }))
    } finally {
      clearTimeout(timer)
    }
  }
}

/** The system clock's sleep over a time that only moves forward: for measuring how long something took, never a date. */
export const MONOTONIC_CLOCK: Clock = { now: () => performance.now(), sleep: SYSTEM_CLOCK.sleep }

/** Resolves once `ms` have passed on `clock`, or once `signal` aborts: a `Clock`'s sleep in a host's own async loop. */
export const slept = (clock: Clock, ms: number, signal: AbortSignal): Promise<void> =>
  run(clock.sleep(ms), signal).then(noop, (cause: unknown) => {
    if (!signal.aborted) throw cause
  })

export class TimedOut extends TaggedError("TimedOut")<{ readonly error: string }> {}

const ELAPSED = Symbol("elapsed")

/** `body`, or `TimedOut` once `ms` pass on `clock`, by which time `body` is aborted and its cleanup has run. */
export function* timeout<A, E = never>(body: Gen<A, E>, ms: number, clock: Clock): Gen<A, E | TimedOut> {
  const outcome = yield* child(async (controller) => {
    const timer = new AbortController()
    const done = drive(body, controller.signal)
    try {
      const first = await Promise.race([done, drive(clock.sleep(ms), timer.signal).then((): typeof ELAPSED => ELAPSED)])
      if (first === ELAPSED) {
        controller.abort()
        await done.then(noop, noop)
      }
      return first
    } finally {
      timer.abort()
    }
  })
  if (outcome === ELAPSED) return yield* new TimedOut({ error: `timed out after ${ms} ms` })
  return outcome.ok ? outcome.value : yield* fail(outcome.error)
}

export interface Memo<A, E> {
  get(key: string, load: () => Gen<A, E>): Gen<A, E>
  delete(key: string): void
  /** Abort every load in progress, and resolve once their cleanup has run. */
  close(): Promise<void>
}

interface Entry<A, E> {
  readonly settled: Promise<Result<A, E>>
  loaded: { readonly value: A } | undefined
}

/**
 * Loads shared by key: concurrent `get`s of a key share one load, which runs under the memo's own signal, so a waiter
 * that leaves stops only its own wait and the load finishes and is kept for the next. A failed load is not kept; past
 * `capacity` keys, or past the `weight` of what is loaded, the least recently used is dropped.
 */
export const memo = <A, E = never>(options: { readonly capacity: number; readonly weight?: Weight<string, A> }): Memo<A, E> => {
  const { weight } = options
  const closing = new AbortController()
  const loading = new Set<Promise<void>>()
  const entries = new Bounded<string, Entry<A, E>>({
    capacity: options.capacity,
    weight: weight === undefined ? undefined : { of: (entry, key) => (entry.loaded === undefined ? 0 : weight.of(entry.loaded.value, key)), limit: weight.limit }
  })
  const start = (key: string, load: () => Gen<A, E>) => {
    const entry: Entry<A, E> = { settled: started(load, closing.signal), loaded: undefined }
    entries.set(key, entry)
    const done = entry.settled.then((result) => {
      if (entries.get(key) !== entry) return
      if (!result.ok) return void entries.delete(key)
      entry.loaded = { value: result.value }
      entries.set(key, entry)
    }, () => {
      if (entries.get(key) === entry) entries.delete(key)
    })
    loading.add(done)
    void done.finally(() => loading.delete(done))
    return entry
  }
  return {
    *get(key, load) {
      const held = entries.get(key)
      if (held?.loaded !== undefined) return held.loaded.value
      const result = yield* wait((held ?? start(key, load)).settled)
      return result.ok ? result.value : yield* fail(result.error)
    },
    delete: (key) => void entries.delete(key),
    close: async () => {
      closing.abort()
      await Promise.all(loading)
    }
  }
}

export class NoPermit extends TaggedError("NoPermit")<{ readonly error: string }> {}

export interface Semaphore {
  withPermit<A, E = never>(body: Gen<A, E>): Gen<A, E>
  tryWithPermit<A, E = never>(body: Gen<A, E>): Gen<A, E | NoPermit>
}

/** `permits` held at once, waiters served first come first served; a permit returns however its body ends. */
export const semaphore = (permits: number): Semaphore => {
  let free = permits
  const queue: Array<{ readonly grant: () => void }> = []
  const release = () => {
    const next = queue.shift()
    if (next === undefined) free++
    else next.grant()
  }
  function* holding<A, E>(body: Gen<A, E>): Gen<A, E> {
    try {
      return yield* body
    } finally {
      release()
    }
  }
  return {
    *withPermit(body) {
      if (free > 0) {
        free--
        return yield* holding(body)
      }
      let granted = false
      let entered = false
      let waiter: { readonly grant: () => void } | undefined
      const turn = new Promise<void>((resolve) => {
        waiter = { grant: () => {
          granted = true
          resolve()
        } }
        queue.push(waiter)
      })
      try {
        yield* wait(turn)
        entered = true
      } finally {
        if (!granted && waiter !== undefined) queue.splice(queue.indexOf(waiter), 1)
        else if (!entered) release()
      }
      return yield* holding(body)
    },
    *tryWithPermit(body) {
      if (free === 0) return yield* new NoPermit({ error: "every permit is held" })
      free--
      return yield* holding(body)
    }
  }
}
