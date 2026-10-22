# beeframe/gen

The runtime beeframe is written on: plain generator functions composed with `yield*`, each a `Gen<A, E>` whose
failure union TypeScript infers from what it `yield*`s. Tagged errors, catching a failure as a value, cancellation by
`AbortSignal` that reaches every await and sleep, bounded concurrency, shared lookups, a permit count and virtual time
for tests. It imports only `beeframe/base`, and no Node globals, so it runs in browsers too. Part of
[beeframe](https://github.com/ahmedrowaihi/beeframe).

```ts
import { type Gen, TaggedError, attempt, forEach, run, tryWait } from "beeframe/gen/Gen"

class NotFound extends TaggedError("NotFound")<{ readonly error: string; readonly key: string }> {}
class Unreachable extends TaggedError("Unreachable")<{ readonly error: string }> {}

function* read(key: string): Gen<string, NotFound | Unreachable> {
  const response = yield* tryWait(
    (signal) => fetch(`https://example.com/${key}`, { signal }),
    (cause) => new Unreachable({ error: String(cause) })
  )
  if (response.status === 404) return yield* new NotFound({ error: "no such key", key })
  return yield* tryWait(() => response.text(), (cause) => new Unreachable({ error: String(cause) }))
}

function* readAll(keys: ReadonlyArray<string>) {
  const found = yield* attempt(forEach(keys, read, { concurrency: 4 }))
  if (found.ok) return found.value
  if (found.error._tag === "NotFound") return []
  return yield* found.error // fails readAll with Unreachable alone
}

export const texts = run(readAll(["a", "b"]), AbortSignal.timeout(5_000))
```

## The model

A `Gen<A, E>` is a `Generator` whose yields are its failures, of type `E`, and two markers only the runtime makes:
`Await` (from `wait`) and `CurrentSignal` (from `signal`). `ValueOf<G>` and `ErrorOf<G>` read them back. A
synchronous `yield*` is ordinary generator delegation, so calling a Gen helper costs what a generator call costs; only
an await reaches the driver.

- `fail(error)` fails; a `TaggedError(tag)` class's instance is its own failure, so `yield* new NotFound({ error })`
  fails with it. Every instance is an `Error` with `_tag` (`Tagged<T>`) and `message` from `error`.
- `attempt(body)` catches the failure as a `Result<A, E>` and leaves only what the caller fails with again. A thrown
  exception is a defect, not a failure: it passes through `attempt` and rejects `run`.
- `wait(promise)` awaits; a rejection is thrown where it is awaited. `tryWait(call, onReject)` hands `call` the run's
  signal and turns a throw or a rejection into the failure `onReject` returns. `signal()` is the run's signal itself.
- `run(body, signal)` drives a Gen to a `Result`. It is the only way a Gen does anything: calling a generator function
  without `yield*` or `run` does nothing, which `gen/no-floating-gen` in the repository's lint rejects.
  `promised(body, signal)` is the same run as a promise that rejects with the failure, for a host that takes a promise;
  `NEVER` is a signal that never aborts, for a run nothing may stop.

## Cancellation and cleanup

An abort of the run's signal interrupts the await or sleep in progress at once, and the generator is closed, so its
`finally` blocks and `using` declarations run. A `finally` may itself `yield*`: cleanup runs under a signal that never
aborts and is driven to the end before `run` settles, which rejects with the signal's reason. A signal already aborted
never starts the body. The generator is closed by a throw, which each frame rethrows once its own cleanup ends, so
no code after a `yield*` runs in a frame being closed; a `catch` around a `yield*` must rethrow what it does not
handle, `isClosing(cause)` saying which throw is its closing, and one that swallows it is a defect. Each await adds its abort listener and removes it when it settles, so one long-lived signal
over any number of runs holds none. `uninterruptible(body)` runs `body` to its end whatever becomes of its caller's
run: an abort waits for it and is rethrown once it has finished.

## Concurrency

- `forEach(items, body, { concurrency })` and `all(bodies, { concurrency })` (`Concurrency`) run at most
  `concurrency` bodies at once and return values in input order; `all` keeps a tuple's positions and unions its
  errors. The first failure or defect aborts the others and awaits their cleanup before it is the result.
- `memo({ capacity, weight })` is a `Memo<A, E>`: concurrent `get(key, load)`s of one key share one load, a failed
  load is not kept, the least recently used key past `capacity`, or past `weight`'s limit of what is loaded, is
  dropped, and `delete(key)` drops one. A load runs under the memo's own signal, so a caller that leaves stops only its
  own wait and the load finishes and is kept; `close()` aborts every load in progress and resolves once their cleanup
  has run.
- `semaphore(permits)` is a `Semaphore`: `withPermit(body)` waits its turn, first come first served, and a waiter
  aborted in the queue leaves it without taking a permit; `tryWithPermit(body)` never waits and fails `NoPermit`
  when none is free. A permit returns however the body ends.

## Time

A `Clock` is `now()` and `sleep(ms)`; `SYSTEM_CLOCK` is the wall clock. `timeout(body, ms, clock)` aborts `body` once
`ms` pass on `clock`, awaits its cleanup, and fails `TimedOut`. `beeframe/gen/Testing`'s `testClock(start)` is a
`TestClock` whose time moves only by `adjust(ms)` and `setTime(ms)`, each a Gen that wakes every sleep it passes in
time order (those due at one instant in the order they slept) and lets each run before the next.

`Testing` also holds what a test unwraps with: `ran(body)` (its value, or a rejection with its failure),
`failureOf(body)` (the failure it ends in), `rejectionOf(promise)` (what a host's promise rejects with),
`valueOf(result)` and `errorOf(result)` (a `Result`'s value, or its failure); and what it waits with:
`settled()` (a few turns of the event loop, so what already arrived is handled before a test clock moves on) and
`until(holds, { timeoutMs, everyMs, signal })` (asks every `everyMs` of real time, and says whether it held before
`timeoutMs`), for what a test waits on outside its own clock; `realPause()` (real time for work outside the clock, a socket
or a stream, while the clock stands still), `pending(promise)` (the promise after `realPause`, and whether it had
finished) and `advance(clock, ms, stepMs)` (the clock moved on in steps, real time given to what each woke).
