import { sum } from "beeframe/base/Numbers"
import { type Source, type SourceRef, type Target, TargetWriter } from "mediabunny"
import { type InputStatus, type Monitor, monitored, monitorOf, PID_ERROR_SECONDS, pcrPidsIn, statusAgeOf, statusOf } from "./Tr101290.ts"
import { patAt, TS_PACKET_BYTES } from "beeframe/ts"
import { spliced, splicerOf, switchTo } from "./Ts.ts"
import { type Clock, MONOTONIC_CLOCK, slept, TaggedError } from "beeframe/gen/Gen"

/** An input delivered nothing for `lossSeconds`: the relay let it go, carries the next live input, and opens it again. */
export class InputLost extends TaggedError("InputLost")<{ readonly error: string; readonly input: string; readonly lossSeconds: number }> {}

/** An output held more than its backlog's bytes its target had not taken: it is dropped and reconnected, so a slow receiver never grows the sender's memory. */
export class OutputBehind extends TaggedError("OutputBehind")<{ readonly error: string; readonly output: string; readonly backlogBytes: number }> {}

/** An output's target had not taken what it held `drainSeconds` after its sender stopped: it is cancelled, so a stuck receiver never holds up the stop. */
export class OutputUndrained extends TaggedError("OutputUndrained")<{ readonly error: string; readonly output: string; readonly drainSeconds: number }> {}

/** Seconds an input may deliver nothing before it is lost: the trigger a broadcast relay's or encoder's input failover typically waits. */
export const LOSS_SECONDS = 1

/** Bytes an output may hold that its target has not yet taken: about eight seconds of an 8 Mb/s program. */
export const OUTPUT_BACKLOG_BYTES = 8 * 1024 * 1024

/** Seconds an output whose target failed waits before it asks `targetOf` for another. */
export const OUTPUT_RECONNECT_SECONDS = 2

/** Seconds an output is given, once its sender stops, to send what it holds. */
export const OUTPUT_DRAIN_SECONDS = 2

/** Seconds a preferred input must deliver without a loss before the outputs return to it: long enough that a flapping primary is not taken back each time it comes up. */
export const REVERT_SECONDS = 10

/** Seconds between two statuses of one input. */
export const STATUS_SECONDS = 1

/** How often the relay looks for a lost input, a due status and a better input to carry: well inside `lossSeconds`. */
const TICK_MS = 100

/** One output's connection while it holds one. */
export interface OutputLink<C> {
  readonly connection: C
}

/**
 * The links of a sender's outputs: each its own backlog of `backlogBytes`, past which it fails with `OutputBehind`, and on
 * any failure reported to `onOutputError`, `cancel`led and, `reconnectSeconds` later, handed to `reconnect`, so a slow or
 * dead output never holds up the sender or the others. `finish` closes each and gives it `drainSeconds`, past which it
 * fails with `OutputUndrained` and is `cancel`led.
 */
export const outputLinksOf = <O extends { readonly name: string }, C>(options: {
  readonly backlogBytes: number
  readonly reconnectSeconds: number
  readonly drainSeconds: number
  readonly onOutputError: (output: string, error: Error) => void
  readonly reconnect: (output: O) => void
  readonly cancel: (connection: C) => void
  /** What every reconnect and drain is timed by. */
  readonly clock: Clock
}) => {
  const links = new Map<O, OutputLink<C>>()
  const held = new WeakMap<OutputLink<C>, { backlog: number; chain: Promise<void> }>()
  const stateOf = (link: OutputLink<C>) => held.get(link)!
  const retired = new Set<O>()
  const stopping = new AbortController()
  const failed = (output: O, link: OutputLink<C> | undefined, error: Error) => {
    if (link !== undefined && links.get(output) !== link) return
    links.delete(output)
    if (link !== undefined) options.cancel(link.connection)
    options.onOutputError(output.name, error)
    if (stopping.signal.aborted || retired.has(output)) return
    void slept(options.clock, options.reconnectSeconds * 1000, stopping.signal).then(() => {
      if (!stopping.signal.aborted && !retired.has(output)) options.reconnect(output)
    })
  }
  const stop = () => stopping.abort()
  const queue = (output: O, link: OutputLink<C>, step: () => Promise<void>) => {
    const state = stateOf(link)
    state.chain = state.chain.then(() => (links.get(output) === link ? step() : undefined)).catch((error: Error) => failed(output, link, error))
  }
  const drain = async (output: O, link: OutputLink<C>, close: (connection: C) => Promise<void>) => {
    queue(output, link, () => close(link.connection))
    const draining = new AbortController()
    const drained = await Promise.race([stateOf(link).chain.then(() => true), slept(options.clock, options.drainSeconds * 1000, draining.signal).then(() => false)])
    draining.abort()
    if (drained) return
    options.onOutputError(output.name, new OutputUndrained({ error: `output ${output.name} was not drained within ${options.drainSeconds} s`, output: output.name, drainSeconds: options.drainSeconds }))
    options.cancel(link.connection)
  }
  return {
    entries: (): IterableIterator<[O, OutputLink<C>]> => links.entries(),
    open: (output: O, connect: () => C) => {
      try {
        const link = { connection: connect() }
        held.set(link, { backlog: 0, chain: Promise.resolve() })
        links.set(output, link)
      } catch (error) {
        failed(output, undefined, error instanceof Error ? error : new Error(String(error)))
      }
      return links.get(output)
    },
    queue,
    /** `settle` run once everything queued on the link so far has run or failed. */
    afterQueued: (link: OutputLink<C>, settle: () => void) => {
      const state = stateOf(link)
      state.chain = state.chain.finally(settle)
    },
    /** `bytes` more counted against the output's backlog until `release`d, or the output failed with `OutputBehind`. */
    admits: (output: O, link: OutputLink<C>, bytes: number) => {
      const state = stateOf(link)
      if (state.backlog + bytes <= options.backlogBytes) {
        state.backlog += bytes
        return true
      }
      failed(output, link, new OutputBehind({ error: `output ${output.name} holds more than ${options.backlogBytes} bytes its target has not taken`, output: output.name, backlogBytes: options.backlogBytes }))
      return false
    },
    release: (link: OutputLink<C>, bytes: number) => {
      stateOf(link).backlog -= bytes
    },
    stop,
    /** Stops, queues `close` on every link, and settles once each has drained or been cancelled undrained. */
    finish: async (close: (connection: C) => Promise<void>) => {
      stop()
      await Promise.all([...links].map(([output, link]) => drain(output, link, close)))
      links.clear()
    },
    /** The output closed for good, never reconnected: settles once it has drained or been cancelled undrained. */
    retire: async (output: O, close: (connection: C) => Promise<void>) => {
      retired.add(output)
      const link = links.get(output)
      if (link === undefined) return
      await drain(output, link, close)
      links.delete(output)
    },
    cancel: () => {
      stop()
      links.forEach(({ connection }) => options.cancel(connection))
      links.clear()
    }
  }
}

export interface RelayInput {
  /** What `onInputError` and `onAir` name it by. */
  readonly name: string
  /** A live MPEG-TS `Source` (`@mediabunny/server`'s `NetworkSource` or `RistSource`, say), asked for again each time the last one ends or is lost. */
  readonly sourceOf: () => Source
}

export interface RelayOutput<T extends Target = Target> {
  /** What `onOutputError` and `targetOf` name it by. */
  readonly name: string
  /** Where the relayed packets go (`@mediabunny/server`'s `SrtTarget` or `RistTarget`, or any other), asked for again each time the output reconnects. */
  readonly targetOf: () => T
}

export interface RelayOptions<T extends Target = Target> {
  /** In order of preference, the primary first. */
  readonly inputs: ReadonlyArray<RelayInput>
  readonly outputs: ReadonlyArray<RelayOutput<T>>
  /** Seconds an input may deliver nothing before it is lost. */
  readonly lossSeconds: number
  /** Seconds an input preferred to the one on air must deliver without a loss before the outputs return to it. */
  readonly revertSeconds: number
  /** Bytes an output may hold that its target has not taken before it fails with `OutputBehind`. */
  readonly backlogBytes: number
  /** Seconds a failed output waits before it asks `targetOf` for another. */
  readonly reconnectSeconds: number
  /** The most each output is given, once `signal` aborts, to send what it holds and close, before it is cancelled with `OutputUndrained`. */
  readonly drainSeconds: number
  /** Called with the input's name when it fails to open or read, or is lost (`InputLost`): `noInputErrors`. The relay opens it again. */
  readonly onInputError: (input: string, error: Error) => void
  /** Called with the input's name every `statusSeconds`, and as its source ends or is lost, with the ETSI TR 101 290 first and second priority errors and the bitrate since the last, and the programs the input carries: `noInputStatus`. */
  readonly onInputStatus: (input: string, status: InputStatus) => void
  readonly statusSeconds: number
  /** Seconds a PID its PMT lists may be absent before TR 101 290 counts a PID_error. */
  readonly pidErrorSeconds: number
  /** Called with every input's packets as read, on air or not, before the relay touches them: a tap for analysis such as `beeframe/encoder/ContentQuality`'s, or `noInputPackets`. It must not hold up the relay. */
  readonly onInputPackets: (input: string, packets: Uint8Array) => void
  /** Called with the output's name each time its target fails, falls behind or is left undrained, every other output carrying on: `noOutputErrors`. */
  readonly onOutputError: (output: string, error: Error) => void
  /** What losses, reverts, statuses, reconnects and drains are timed by: `MONOTONIC_CLOCK`. */
  readonly clock: Clock
  /** Aborting ends the relay: the only thing that does. */
  readonly signal: AbortSignal
}

export interface Relay<T extends Target = Target> {
  /** The input the outputs carry, or `undefined` while none is live. */
  readonly onAir: () => string | undefined
  /** The target the output is connected to now, whose own counters a host reads: `undefined` while it reconnects. */
  readonly targetOf: (output: string) => T | undefined
  /** An input added while the relay runs, the least preferred. */
  readonly addInput: (input: RelayInput) => void
  /** The input let go; the next live one goes on air if it was. */
  readonly removeInput: (input: string) => void
  /** An output added while the relay runs: it opens at the next PAT, the others untouched. */
  readonly addOutput: (output: RelayOutput<T>) => void
  /** The output closed and never reconnected, settling once it has drained or run out of `drainSeconds`. */
  readonly removeOutput: (output: string) => Promise<void>
  /** Settles once `signal` has aborted and every output has drained or run out of `drainSeconds`. */
  readonly ended: Promise<void>
}

/** The limits a host spreads and overrides. */
export const RELAY_DEFAULTS = {
  lossSeconds: LOSS_SECONDS,
  revertSeconds: REVERT_SECONDS,
  backlogBytes: OUTPUT_BACKLOG_BYTES,
  reconnectSeconds: OUTPUT_RECONNECT_SECONDS,
  drainSeconds: OUTPUT_DRAIN_SECONDS,
  statusSeconds: STATUS_SECONDS,
  pidErrorSeconds: PID_ERROR_SECONDS,
  clock: MONOTONIC_CLOCK
} satisfies Partial<RelayOptions>

/** For a host that wants no report of an input that fails or is lost. */
export const noInputErrors = (): void => undefined

/** For a host that wants no input statuses. */
export const noInputStatus = (): void => undefined

/** For a host that taps no input. */
export const noInputPackets = (): void => undefined

/** For a host that wants no report of an output whose target fails. */
export const noOutputErrors = (): void => undefined

interface Feed {
  ref: SourceRef<Source> | undefined
  heard: number
  since: number
  readonly monitor: Monitor
}

interface Connection<T extends Target> {
  readonly target: T
  readonly writer: TargetWriter
  readonly pending: Array<Uint8Array>
  open: boolean
  sending: boolean
}

interface Entry {
  readonly id: number
  readonly input: RelayInput
  readonly removed: AbortController
  feed: Feed
}

const feedOf = (now: number, pidErrorSeconds: number): Feed => ({ ref: undefined, heard: -Infinity, since: -Infinity, monitor: monitorOf(now, pidErrorSeconds) })

/**
 * Relays a live MPEG-TS input to every output, byte for byte and every PID kept (SCTE-35, teletext, DVB subtitles,
 * private streams), never remuxed. An input silent for `lossSeconds` is lost and the next live one goes on air at its
 * next PAT, each PID's continuity counter running on from the last one sent and the first PCR after the cut carrying
 * the discontinuity_indicator; a preferred input returns once it has delivered for `revertSeconds`. Each output keeps
 * its own backlog and reconnects on its own, so a slow or dead one never holds up the input or the others.
 */
export const relayOf = <T extends Target>(options: RelayOptions<T>): Relay<T> => {
  const { backlogBytes, clock, drainSeconds, lossSeconds, onInputError, onInputPackets, onInputStatus, onOutputError, pidErrorSeconds, reconnectSeconds, revertSeconds, signal, statusSeconds } = options
  const splicer = splicerOf()
  const began = clock.now()
  const entries: Array<Entry> = []
  let ids = 0
  const outputs = new Set<RelayOutput<T>>()
  const outputLinks = outputLinksOf<RelayOutput<T>, Connection<T>>({
    backlogBytes,
    reconnectSeconds,
    drainSeconds,
    clock,
    onOutputError,
    reconnect: (output) => connect(output),
    cancel: ({ writer }) => void writer.close().catch(() => undefined)
  })
  const connect = (output: RelayOutput<T>) => outputLinks.open(output, () => {
    const target = output.targetOf()
    return { target, writer: new TargetWriter(target), pending: [], open: false, sending: false }
  })
  const send = (output: RelayOutput<T>, link: OutputLink<Connection<T>>, packets: Uint8Array) => {
    const { connection } = link
    const from = connection.open ? 0 : patAt(packets)
    if (from < 0) return
    connection.open = true
    if (!outputLinks.admits(output, link, packets.length - from)) return
    connection.pending.push(packets.subarray(from))
    if (connection.sending) return
    connection.sending = true
    outputLinks.queue(output, link, async () => {
      while (connection.pending.length > 0) {
        const batch = connection.pending.splice(0)
        batch.forEach((bytes) => connection.writer.write(bytes))
        await connection.writer.flush()
        outputLinks.release(link, sum(batch.map(({ length }) => length)))
      }
      connection.sending = false
    })
  }

  const live = (feed: Feed, now: number) => now - feed.heard < lossSeconds * 1000
  const takes = (input: number, heading: number, now: number) => {
    if (!live(entries[input]!.feed, now)) return false
    if (heading < 0) return input === 0 || now - began >= lossSeconds * 1000
    return input >= heading || !live(entries[heading]!.feed, now) || now - entries[input]!.feed.since >= revertSeconds * 1000
  }
  const choose = (now: number) => {
    const id = splicer.to ?? splicer.from
    const heading = entries.findIndex((entry) => entry.id === id)
    const chosen = entries.findIndex((_, input) => takes(input, heading, now))
    if (chosen !== heading) switchTo(splicer, chosen < 0 ? undefined : entries[chosen]!.id)
  }
  const hear = (entry: Entry, bytes: Uint8Array) => {
    const { feed } = entry
    const now = clock.now()
    if (now - feed.heard >= lossSeconds * 1000) feed.since = now
    feed.heard = now
    const packets = monitored(feed.monitor, bytes, now)
    if (packets.length > 0) onInputPackets(entry.input.name, packets.slice())
    if (splicer.from === undefined && splicer.to === undefined) choose(now)
    const relayed = spliced(splicer, entry.id, packets, pcrPidsIn(feed.monitor))
    if (relayed.length > 0) for (const [output, link] of outputLinks.entries()) send(output, link, relayed)
  }
  const read = async (entry: Entry) => {
    const { name, sourceOf } = entry.input
    const ending = AbortSignal.any([signal, entry.removed.signal])
    while (!ending.aborted) {
      const { feed } = entry
      await Promise.resolve().then(async () => {
        const ref = sourceOf().ref()
        feed.ref = ref
        if (ending.aborted) return
        for (let at = 0; ;) {
          const bytes = await ref.source.readRange(at, at + TS_PACKET_BYTES)
          if (bytes === null) return
          at += bytes.length
          hear(entry, bytes)
        }
      }).catch((error: Error) => {
        if (!ending.aborted && feed.ref?.freed !== true) onInputError(name, error)
      })
      if (feed.ref?.freed === false) feed.ref.free()
      onInputStatus(name, statusOf(feed.monitor, clock.now()))
      entry.feed = feedOf(clock.now(), pidErrorSeconds)
      await slept(clock, lossSeconds * 1000, ending)
    }
  }
  const reads: Array<Promise<void>> = []
  const addInput = (input: RelayInput) => {
    const entry: Entry = { id: ids++, input, removed: new AbortController(), feed: feedOf(clock.now(), pidErrorSeconds) }
    entries.push(entry)
    reads.push(read(entry))
  }
  const removeInput = (name: string) => {
    const at = entries.findIndex(({ input }) => input.name === name)
    if (at < 0) return
    const [entry] = entries.splice(at, 1)
    entry!.removed.abort()
    if (entry!.feed.ref?.freed === false) entry!.feed.ref.free()
    if (splicer.from === entry!.id) switchTo(splicer, undefined)
    if (splicer.to === entry!.id) switchTo(splicer, splicer.from)
    choose(clock.now())
  }

  const tick = () => {
    const now = clock.now()
    entries.forEach(({ feed, input }) => {
      if (statusAgeOf(feed.monitor, now) >= statusSeconds * 1000) onInputStatus(input.name, statusOf(feed.monitor, now))
      if (feed.ref === undefined || feed.ref.freed || feed.heard === -Infinity || live(feed, now)) return
      feed.ref.free()
      onInputError(input.name, new InputLost({ error: `input ${input.name} delivered nothing for ${lossSeconds} s`, input: input.name, lossSeconds }))
    })
    choose(now)
  }

  const addOutput = (output: RelayOutput<T>) => {
    outputs.add(output)
    connect(output)
  }
  options.outputs.forEach(addOutput)
  options.inputs.forEach(addInput)
  const ticking = (async () => {
    for (await slept(clock, TICK_MS, signal); !signal.aborted; await slept(clock, TICK_MS, signal)) tick()
  })()
  const ended = new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  }).then(async () => {
    await ticking
    outputLinks.stop()
    entries.forEach(({ feed: { ref } }) => {
      if (ref?.freed === false) ref.free()
    })
    await Promise.all(reads)
    await outputLinks.finish(({ writer }) => writer.close())
  })
  return {
    onAir: () => entries.find(({ id }) => id === splicer.from)?.input.name,
    targetOf: (name) => [...outputLinks.entries()].find(([output]) => output.name === name)?.[1].connection.target,
    addInput,
    removeInput,
    addOutput,
    removeOutput: async (name) => {
      const output = [...outputs].find((each) => each.name === name)
      if (output === undefined) return
      outputs.delete(output)
      await outputLinks.retire(output, ({ writer }) => writer.close())
    },
    ended
  }
}
