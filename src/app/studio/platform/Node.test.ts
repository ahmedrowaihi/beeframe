import { subscribe, unsubscribe } from "node:diagnostics_channel"
import { request as rawRequest } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, it } from "vitest"
import { IDLE_TIMEOUT_MS, listen } from "./Node.ts"

const listening = (fetch: (request: Request) => Promise<Response>, bodyBytes: number) =>
  listen(fetch, { port: 0, host: "127.0.0.1", bodyBytes, idleTimeoutMs: IDLE_TIMEOUT_MS })

it("a chunked body reaches the handler as it arrives, before the client has sent the rest", async () => {
  const first = Promise.withResolvers<string>()
  const { close, port } = await listening(async (request) => {
    const reader = request.body!.getReader()
    first.resolve(new TextDecoder().decode((await reader.read()).value))
    let rest = ""
    for (let read = await reader.read(); read.done !== true; read = await reader.read()) rest += new TextDecoder().decode(read.value)
    return new Response(rest)
  }, 1024)
  try {
    const answered = Promise.withResolvers<string>()
    const request = rawRequest({ host: "127.0.0.1", port, method: "PUT", path: "/" }, (response) => {
      let text = ""
      response.setEncoding("utf8").on("data", (chunk: string) => (text += chunk)).on("end", () => answered.resolve(text))
    })
    request.write("head")
    expect(await first.promise).toBe("head")
    request.end("tail")
    expect(await answered.promise).toBe("tail")
  } finally {
    await close()
  }
})

it("a body past bodyBytes is 413, whether its length is stated or it is chunked past the limit", async () => {
  const { close, port } = await listening(async (request) => new Response(await request.text()), 8)
  try {
    expect((await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "x".repeat(9) })).status).toBe(413)
    const chunked = new ReadableStream({ start: (controller) => {
      controller.enqueue(new TextEncoder().encode("x".repeat(6)))
      controller.enqueue(new TextEncoder().encode("x".repeat(6)))
      controller.close()
    } })
    expect((await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: chunked, duplex: "half" })).status).toBe(413)
    expect(await (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "x".repeat(8) })).text()).toBe("x".repeat(8))
  } finally {
    await close()
  }
})

it("the request's signal aborts when its client goes before the response is done", async () => {
  const held = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const { close, port } = await listening(async (request) => {
    request.signal.addEventListener("abort", () => aborted.resolve(), { once: true })
    held.resolve()
    await sleep(10_000, undefined, { signal: request.signal }).catch(() => undefined)
    return new Response(null, { status: 204 })
  }, 0)
  try {
    const leaving = new AbortController()
    const left = fetch(`http://127.0.0.1:${port}/`, { signal: leaving.signal }).catch(() => "left")
    await held.promise
    leaving.abort()
    await aborted.promise
    expect(await left).toBe("left")
  } finally {
    await close()
  }
})

it("a fetch that throws answers 500", async () => {
  const { close, port } = await listening(async () => {
    throw new Error("handler broke")
  }, 0)
  try {
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(500)
  } finally {
    await close()
  }
})

/** A fetch whose headers, once written, stall the event loop for `stallMs` before the server can read them. */
const stalledFetch = (url: string, stallMs: number) => {
  const stall = () => {
    unsubscribe("undici:client:sendHeaders", stall)
    const until = Date.now() + stallMs
    while (Date.now() < until);
  }
  subscribe("undici:client:sendHeaders", stall)
  return fetch(url)
}

it("a request sent on a connection idle for most of its advertised keep-alive is answered, even when the loop stalls before the server reads it", async () => {
  const { close, port } = await listening(async () => new Response("segment"), 0)
  const url = `http://127.0.0.1:${port}/`
  try {
    await (await fetch(url)).text()
    await new Promise((idle) => setTimeout(idle, 2_500))
    await new Promise((check) => setImmediate(check))
    expect(await (await stalledFetch(url, 4_000)).text()).toBe("segment")
  } finally {
    await close()
  }
}, 20_000)
