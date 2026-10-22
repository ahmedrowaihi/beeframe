import type { EncodedPacket } from "mediabunny"

/** Seconds a muxed file's video or audio is fed ahead of the other. */
export const LEAD_SECONDS = 10

/** Packets merged in order but not yet taken by a file's muxer before a feeder waits for it: what a slow target holds back. */
export const BACKLOG_PACKETS = 256

type Kind = "video" | "audio"

interface Lane {
  readonly add: (packet: EncodedPacket, meta: never) => Promise<void>
  readonly queue: Array<{ readonly packet: EncodedPacket; readonly meta: unknown }>
  readonly drained: PromiseWithResolvers<void>
  ended: boolean
}

interface File {
  readonly lanes: Array<Lane>
  fed: Promise<void>
  pending: number
}

/**
 * The tracks of muxed files, each encoded apart, fed to their file's muxer in timestamp order, ties in the order the
 * tracks were added, whatever encoder is quicker: a muxer that interleaves by arrival then writes the same bytes on
 * every run. `paced` holds the video or audio feeder while it is `LEAD_SECONDS` past the other, or while a file's muxer
 * has `BACKLOG_PACKETS` waiting, so a long file's quicker track is never held whole. A feeder waits on the other's
 * input, never on an encoder's output, which a lookahead holds back until it is fed more. @internal
 */
export const interleaverOf = () => {
  const files: Array<File> = []
  const at = { video: 0, audio: 0 }
  let waiters: Array<() => void> = []
  let failure: { readonly error: Error } | undefined
  const wake = () => {
    const woken = waiters
    waiters = []
    for (const waiter of woken) waiter()
  }
  const fail = (error: Error) => {
    failure ??= { error }
    wake()
  }
  const drain = (file: File) => {
    while (file.lanes.every((lane) => lane.queue.length > 0 || lane.ended)) {
      let next: Lane | undefined
      for (const lane of file.lanes) {
        if (lane.queue.length > 0 && (next === undefined || lane.queue[0]!.packet.timestamp < next.queue[0]!.packet.timestamp)) next = lane
      }
      if (next === undefined) return
      const lane = next
      const { meta, packet } = lane.queue.shift()!
      file.pending++
      file.fed = file.fed.then(async () => {
        /** SAFETY: `meta` is what this lane's encoder gave with `packet`, the metadata its packet source takes. */
        await lane.add(packet, meta as never)
        file.pending--
        wake()
      })
      file.fed.catch(fail)
      settled(file, lane)
    }
  }
  const settled = (file: File, lane: Lane) => {
    if (lane.ended && lane.queue.length === 0) file.fed.then(lane.drained.resolve, lane.drained.reject)
  }
  const held = (kind: Kind, seconds: number) =>
    files.length > 0 && (at[kind === "video" ? "audio" : "video"] < seconds - LEAD_SECONDS || files.some(({ pending }) => pending >= BACKLOG_PACKETS))
  return {
    file: () => {
      const file: File = { lanes: [], fed: Promise.resolve(), pending: 0 }
      files.push(file)
      return {
        /** A track of the file, whose encoder's packets `add` feeds to the file's packet source for it. */
        lane: <M>(add: (packet: EncodedPacket, meta: M) => Promise<void>) => {
          const lane: Lane = { add, queue: [], drained: Promise.withResolvers(), ended: false }
          file.lanes.push(lane)
          return {
            push: (packet: EncodedPacket, meta: M) => {
              lane.queue.push({ packet, meta })
              drain(file)
            },
            /** Resolves once the lane's last packet is added to its packet source. */
            end: () => {
              lane.ended = true
              drain(file)
              settled(file, lane)
              return lane.drained.promise
            }
          }
        },
        fed: () => file.fed
      }
    },
    /** Resolves once the `kind` feeder may feed its sample at `seconds`. */
    paced: async (kind: Kind, seconds: number) => {
      at[kind] = seconds
      wake()
      while (failure === undefined && held(kind, seconds)) await new Promise<void>((resolve) => waiters.push(resolve))
      if (failure !== undefined) throw failure.error
    },
    /** The `kind` feeder has fed its last sample. */
    done: (kind: Kind) => {
      at[kind] = Infinity
      wake()
    },
    fail
  }
}
