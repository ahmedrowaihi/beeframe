import { type Gen, all, run, wait, NEVER } from "beeframe/gen/Gen"

const STEPS = 20

function* syncStep(n: number): Gen<number> {
  return n + 1
}

function* syncChain(): Gen<number> {
  let n = 0
  for (let at = 0; at < STEPS; at++) n = yield* syncStep(n)
  return n
}

function* asyncChain(): Gen<number> {
  let n = 0
  for (let at = 0; at < 10; at++) n += yield* wait(Promise.resolve(at))
  return n
}

function* empty(): Gen<number> {
  return 0
}


const timed = async <T>(label: string, runs: number, once: () => Promise<T>, per = 1) => {
  for (let each = 0; each < runs / 10; each++) await once()
  const started = performance.now()
  for (let each = 0; each < runs; each++) await once()
  const ns = ((performance.now() - started) * 1e6) / runs
  console.log(`${label.padEnd(44)} ${ns.toFixed(0).padStart(8)} ns/run${per > 1 ? `  ${(ns / per).toFixed(1).padStart(6)} ns/step` : ""}`)
}

/** The sync loop alone, with no driver: what one `yield*` of a synchronous Gen costs. */
const syncSteps = () => {
  const runs = 2_000_000
  let sink = 0
  const once = () => {
    const ended = syncChain().next()
    if (ended.done === true) sink += ended.value
  }
  for (let each = 0; each < runs / 10; each++) once()
  const started = performance.now()
  for (let each = 0; each < runs; each++) once()
  const ns = ((performance.now() - started) * 1e6) / runs
  console.log(`${"sync chain, 20 steps, no driver".padEnd(44)} ${ns.toFixed(0).padStart(8)} ns/run  ${(ns / STEPS).toFixed(1).padStart(6)} ns/step (${sink > 0})`)
}

syncSteps()
await timed("run, 20 sync steps", 500_000, () => run(syncChain(), NEVER), STEPS)
await timed("run of an empty Gen (run overhead)", 500_000, () => run(empty(), NEVER))
await timed("run, 10-step async chain", 200_000, () => run(asyncChain(), NEVER), 10)
await timed("all of 100 sync bodies, concurrency 100", 20_000, () => run(all(Array.from({ length: 100 }, syncChain), { concurrency: 100 }), NEVER))
await timed("all of 100 sync bodies, concurrency 8", 20_000, () => run(all(Array.from({ length: 100 }, syncChain), { concurrency: 8 }), NEVER))
