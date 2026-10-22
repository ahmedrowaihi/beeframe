import { setTimeout as sleep } from "node:timers/promises"
import { TS_PACKET_BYTES } from "beeframe/ts"

/**
 * `bytes`, `seconds` of MPEG-TS, released in whole packets at `speed` times the rate they play at, as an SRT or UDP feed
 * delivers them. While `live()` is false, or once every byte is sent and `ends` is false, nothing arrives until the read
 * times out after `timeoutSeconds`, as a network source's does.
 */
export const pacedFeed = (bytes: Uint8Array, seconds: number, speed: number, live: () => boolean, ends: boolean, timeoutSeconds: number) => {
  const perMs = (bytes.length / (1000 * seconds)) * speed
  const started = performance.now()
  const due = () => Math.min(bytes.length, Math.ceil(((performance.now() - started) * perMs) / TS_PACKET_BYTES) * TS_PACKET_BYTES)
  let sent = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent === bytes.length && ends) return controller.close()
      while (due() <= sent || !live()) {
        if (!live() || sent === bytes.length) {
          await sleep(timeoutSeconds * 1000)
          return controller.error(new Error("the read timed out"))
        }
        await sleep(20)
      }
      const until = due()
      controller.enqueue(bytes.slice(sent, until))
      sent = until
    }
  })
}
