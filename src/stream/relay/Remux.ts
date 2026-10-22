import { ALL_FORMATS, Conversion, Input, MPEG_TS, MpegTsOutputFormat, Output, type OutputFormat, ReadableStreamSource, type Source, StreamTarget, type Target } from "mediabunny"

/** Bytes a remux holds that its far side has not taken before a write waits. */
export const REMUX_BUFFER_BYTES = 1024 * 1024

const copied = async (input: Input, output: Output) => {
  const conversion = await Conversion.init({ input, output, showWarnings: false })
  if (!conversion.isValid) throw new Error(`cannot remux: ${conversion.discardedTracks.map(({ reason }) => reason).join(", ")}`)
  await conversion.execute()
}

/**
 * Any live `Source` a mediabunny `Input` reads (the fork's `RtmpSource`, say: an RTMP push) as the MPEG-TS a relay
 * input takes, every frame copied and none decoded. Freeing it disposes `source`.
 */
export const remuxedSourceOf = (source: Source): Source => {
  const input = new Input({ source, formats: ALL_FORMATS })
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      const target = new StreamTarget(new WritableStream({ write: ({ data }) => controller.enqueue(data.slice()) }))
      void copied(input, new Output({ format: new MpegTsOutputFormat(), target })).then(
        () => controller.close(),
        (error: Error) => controller.error(error)
      )
    },
    cancel: () => input.dispose()
  }, new ByteLengthQueuingStrategy({ highWaterMark: REMUX_BUFFER_BYTES }))
  return new ReadableStreamSource(stream)
}

export interface RemuxedTargetOptions {
  /** Where the remuxed file goes: the fork's `RtmpTarget`, say. */
  readonly target: Target
  /** The container `target` takes: `new Mp4OutputFormat({ fastStart: "fragmented" })` for an `RtmpTarget`. */
  readonly format: OutputFormat
  /** `REMUX_BUFFER_BYTES`. */
  readonly bufferBytes: number
}

/**
 * A `Target` a relay output writes its MPEG-TS to, each frame copied into `format` and on to `target`, none decoded:
 * an RTMP destination fed from a relay, which never re-encodes. Closing it finalises the remuxed file.
 */
export class RemuxedTarget extends StreamTarget {
  constructor({ bufferBytes, format, target }: RemuxedTargetOptions) {
    let feed!: ReadableStreamDefaultController<Uint8Array>
    let failure: Error | undefined
    const taken: Array<() => void> = []
    const bytes = new ReadableStream<Uint8Array>({
      start: (controller) => void (feed = controller),
      pull: () => taken.splice(0).forEach((resume) => resume())
    }, new ByteLengthQueuingStrategy({ highWaterMark: bufferBytes }))
    const input = new Input({ source: new ReadableStreamSource(bytes), formats: [MPEG_TS] })
    const output = new Output({ format, target })
    const remuxing = copied(input, output).catch((error: Error) => {
      failure = error
      taken.splice(0).forEach((resume) => resume())
    })
    const failed = () => {
      if (failure !== undefined) throw failure
    }
    super(new WritableStream({
      write: async ({ data }) => {
        failed()
        feed.enqueue(data.slice())
        while ((feed.desiredSize ?? 0) <= 0 && failure === undefined) await new Promise<void>((resume) => taken.push(resume))
        failed()
      },
      close: async () => {
        if (failure === undefined) feed.close()
        await remuxing
        input.dispose()
        failed()
      },
      abort: async () => {
        if (failure === undefined) feed.error(new Error("remux aborted"))
        await output.cancel().catch(() => undefined)
        input.dispose()
      }
    }))
  }
}
