import { MptsMultiplexer, ReadableStreamSource, StatMux, type StatMuxProgram, StreamTarget, type StreamTargetChunk, type Target, type VideoCodec } from "mediabunny"

/** A live video rung's place in a statistical multiplex: its quantizer set by `mux` each frame, each packet it encodes reported back. */
export interface RungStatMux {
  readonly mux: StatMux
  readonly program: number
}

/**
 * One channel's program: MediaLive's multiplex program, its `program_number` and its video's statmux settings, handed
 * to the fork's `StatMux` as they are: `minBitrate` (0 for no floor) and `maxBitrate`, `priority`, and `minQuantizer`,
 * the finest quantizer it is held at, so that a picture with little in it is not refined toward lossless chasing a floor.
 */
export interface MultiplexProgram extends StatMuxProgram {
  readonly programNumber: number
}

export interface MultiplexOptions {
  readonly programs: ReadonlyArray<MultiplexProgram>
  /** Bits per second the transport stream is written at, null packets filling what the programs leave: MediaLive's `TransportStreamBitrate`. */
  readonly muxRate: number
  /** Bits per second the programs' video shares, `muxRate` less their audio, tables and reserve. */
  readonly videoBitrate: number
  /** The codec every program's video rung encodes. */
  readonly codec: VideoCodec
  /** Seconds between reallocations: the channels' `segmentSeconds`, where their key frames are. */
  readonly interval: number
  /** `MULTIPLEX_DEFAULTS`. */
  readonly transportStreamId: number
  /** Seconds between repeats of the PAT and of every PMT: `TABLE_SECONDS`. */
  readonly tableSeconds: number
  readonly target: Target
}

/** ISO/IEC 13818-1's PSI repetition every 100 ms. */
export const TABLE_SECONDS = 0.1

export const MULTIPLEX_DEFAULTS = { transportStreamId: 1, tableSeconds: TABLE_SECONDS } satisfies Partial<MultiplexOptions>

/**
 * MediaLive's multiplex: one MPTS of several channels' programs at `muxRate` into `target`, their video sharing
 * `videoBitrate` by the fork's `StatMux`. Each of `programs` is one `encodeLive` channel: its one video rung states the
 * program's `statMux`, its `mpegts` output's `targetOf` is the program's. `done` settles once every channel has ended
 * and the multiplex is finalized; it rejects naming the time the programs ran over `muxRate`.
 */
export const multiplexOf = ({ codec, interval, muxRate, programs, tableSeconds, target, transportStreamId, videoBitrate }: MultiplexOptions) => {
  const mux = new StatMux({ programs: [...programs], totalBitrate: videoBitrate, codec, interval })
  const pipes = programs.map(() => new TransformStream<StreamTargetChunk, Uint8Array>({ transform: ({ data }, controller) => controller.enqueue(data.slice()) }))
  const multiplexer = new MptsMultiplexer({
    programs: pipes.map(({ readable }, at) => ({ source: new ReadableStreamSource(readable), programNumber: programs[at]!.programNumber })),
    target,
    muxRate,
    transportStreamId,
    patInterval: tableSeconds,
    pmtInterval: tableSeconds
  })
  return {
    mux,
    multiplexer,
    done: multiplexer.execute(),
    programs: pipes.map(({ writable }, program) => ({ statMux: { mux, program } satisfies RungStatMux, targetOf: (): Target => new StreamTarget(writable) }))
  }
}
