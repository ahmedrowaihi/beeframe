import { concat } from "beeframe/base/Bytes"
import { type Clock, MONOTONIC_CLOCK, slept } from "beeframe/gen/Gen"
import { ReadableStreamSource, type Source } from "mediabunny"
import { decoderOf, heardMedia, recovered, released, rtpPacketOf, sequenced, sequencerOf } from "./Rtp.ts"

/** One network path's datagrams, each chunk of a stream one UDP datagram: the host's sockets. */
export interface RtpPath {
  /** RTP datagrams carrying MPEG-TS. */
  readonly media: ReadableStream<Uint8Array>
  /** SMPTE 2022-1 FEC datagrams, column and row alike (by convention the media port plus 2 and plus 4), or none. */
  readonly fec: ReadonlyArray<ReadableStream<Uint8Array>>
}

export interface RtpSourceOptions {
  /** One path, or two carrying the same RTP stream for SMPTE 2022-7, merged by sequence number. */
  readonly paths: ReadonlyArray<RtpPath>
  /** Milliseconds a gap in the sequence is waited on, for the other path or FEC to fill it, before it is skipped. */
  readonly recoveryMs: number
  /** What a gap is waited on by. */
  readonly clock: Clock
}

/** MediaConnect's default recovery window for a merged source, in milliseconds. */
export const RECOVERY_MS = 200

export const RTP_DEFAULTS = { recoveryMs: RECOVERY_MS, clock: MONOTONIC_CLOCK } satisfies Partial<RtpSourceOptions>

const readerOf = (stream: ReadableStream<Uint8Array>, take: (datagram: Uint8Array) => void) => {
  const reader = stream.getReader()
  const reading = (async () => {
    for (let read = await reader.read(); !read.done; read = await reader.read()) take(read.value)
  })()
  return { reading, cancel: () => reader.cancel().catch(() => undefined) }
}

/**
 * The MPEG-TS an RTP input carries, as a `Source` a relay input reads: every path's media and FEC through one SMPTE
 * 2022-1 decoder and one SMPTE 2022-7 merge, released in sequence order, a gap skipped `recoveryMs` on even if nothing
 * arrives after it. It ends once every path's media has ended,
 * erroring with the first path's error, and freeing it cancels every stream it was given.
 */
export const rtpSourceOf = ({ clock, paths, recoveryMs }: RtpSourceOptions): Source => {
  const decoder = decoderOf()
  const sequencer = sequencerOf()
  const readers: Array<ReturnType<typeof readerOf>> = []
  let cancelled = false
  const stopping = new AbortController()
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      let waking = false
      const release = (now: number) => {
        const payloads = released(sequencer, now, recoveryMs)
        if (payloads.length > 0 && !cancelled) controller.enqueue(concat(...payloads))
        if (waking || sequencer.held.size === 0 || cancelled) return
        waking = true
        void slept(clock, recoveryMs, stopping.signal).then(() => {
          waking = false
          if (!stopping.signal.aborted) release(clock.now())
        })
      }
      const media = paths.map((path) =>
        readerOf(path.media, (datagram) => {
          const packet = rtpPacketOf(datagram)
          if (packet === undefined) return
          heardMedia(decoder, packet.sequence, packet.payload)
          sequenced(sequencer, packet.sequence, packet.payload, clock.now())
          release(clock.now())
        })
      )
      const fec = paths.flatMap((path) =>
        path.fec.map((each) =>
          readerOf(each, (datagram) => {
            const packet = rtpPacketOf(datagram)
            if (packet === undefined) return
            for (const { payload, sequence } of recovered(decoder, [packet.payload])) sequenced(sequencer, sequence, payload, clock.now())
            release(clock.now())
          })
        )
      )
      readers.push(...media, ...fec)
      fec.forEach(({ reading }) => void reading.catch(() => undefined))
      void Promise.allSettled(media.map(({ reading }) => reading)).then((ends) => {
        const failed = ends.find((end) => end.status === "rejected")
        if (cancelled) return
        stopping.abort()
        release(Infinity)
        if (failed === undefined) controller.close()
        else controller.error(failed.reason)
      })
    },
    cancel: async () => {
      cancelled = true
      stopping.abort()
      await Promise.all(readers.map(({ cancel }) => cancel()))
    }
  })
  return new ReadableStreamSource(stream)
}
