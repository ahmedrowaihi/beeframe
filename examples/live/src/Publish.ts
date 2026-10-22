import { setTimeout as sleep } from "node:timers/promises"
import { Demuxer, Muxer } from "node-av"

/**
 * An SRT sender still holds what it wrote for up to its latency, and closing the connection sooner discards it.
 * The connection closes with the muxer's I/O context, which `Muxer.close()` leaves open until the process exits.
 * Closing it first is safe only once the trailer is written: otherwise the close still schedules a flush on a
 * worker thread that reads the I/O context after it is freed, which hangs with it closed and crashes with it nulled.
 */
const DRAIN_MS = 1000

if (import.meta.main) {
  const [, , file, to] = process.argv
  if (file === undefined || to === undefined) throw new Error("usage: node examples/live/src/Publish.ts <video file> <srt://127.0.0.1:9000?mode=caller>")
  const stopping = new AbortController()
  process.once("SIGINT", () => stopping.abort())
  await using demuxer = await Demuxer.open(file)
  await using muxer = await Muxer.open(to, { format: "mpegts" })
  const streams = new Map([demuxer.video(), demuxer.audio()].filter((stream) => stream !== undefined).map((stream) => [stream.index, { stream, at: muxer.addStream(stream) }]))
  const began = performance.now()
  console.log(`publishing ${file} to ${to}`)
  for await (using packet of demuxer.packets()) {
    if (packet === null || stopping.signal.aborted) break
    const out = streams.get(packet.streamIndex)
    if (out === undefined) continue
    await sleep(Math.max(0, ((Number(packet.dts) * out.stream.timeBase.num) / out.stream.timeBase.den) * 1000 - (performance.now() - began)))
    await muxer.writePacket(packet, out.at)
  }
  await sleep(DRAIN_MS)
  const context = muxer.getFormatContext()
  await context.writeTrailer()
  await context.pb?.closep()
  context.pb = null
  console.log("published")
}
