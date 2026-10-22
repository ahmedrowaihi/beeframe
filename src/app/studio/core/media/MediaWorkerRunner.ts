import { parentPort } from "node:worker_threads"
import { type MediaReply, type MediaRequest, work } from "./MediaWorker.ts"

const running = new Map<number, AbortController>()

parentPort?.on("message", (request: MediaRequest) => {
  if (request.kind === "cancel") return running.get(request.id)?.abort()
  const controller = new AbortController()
  running.set(request.id, controller)
  work(request, controller.signal).then(
    ({ transfer, value }) => parentPort?.postMessage({ id: request.id, ok: true, value } satisfies MediaReply, [...transfer]),
    (cause) => parentPort?.postMessage({ id: request.id, ok: false, reason: String(cause) } satisfies MediaReply)
  ).finally(() => running.delete(request.id))
})
