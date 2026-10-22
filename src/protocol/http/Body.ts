import { concat } from "beeframe/base/Bytes"

/**
 * At most `limit` bytes of a body, read as they arrive, and whether that was all of it: a longer body is cancelled
 * once it passes `limit`, so a sender that never stops costs no more than `limit` and a chunk. A `null` body is empty.
 */
export const cappedBytesOf = async (
  body: ReadableStream<Uint8Array> | null,
  limit: number
): Promise<{ readonly bytes: Uint8Array; readonly whole: boolean }> => {
  if (body === null) return { bytes: new Uint8Array(), whole: true }
  const reader = body.getReader()
  const chunks: Array<Uint8Array> = []
  let read = 0
  while (read <= limit) {
    const next = await reader.read()
    if (next.done) return { bytes: concat(...chunks), whole: true }
    chunks.push(next.value)
    read += next.value.length
  }
  await reader.cancel()
  return { bytes: concat(...chunks).subarray(0, limit), whole: false }
}
