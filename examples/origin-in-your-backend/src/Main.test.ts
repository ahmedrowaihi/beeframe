import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { assert, describe, it } from "vitest"
import type { AddressInfo } from "node:net"
import { nodeServerOf, origin } from "./Main.ts"

const run = promisify(execFile)

describe("the origin mounted in a backend that already exists", () => {
  it("serves a master playlist built from bytes the host's own fetch read", async () => {
    const response = await origin.fetch(new Request("https://cdn.example/demo/master.m3u8"))
    assert.strictEqual(response.status, 200)
    assert.include(response.headers.get("content-type") ?? "", "mpegurl")
    const text = await response.text()
    assert.isTrue(text.startsWith("#EXTM3U"))
    assert.include(text, "v0/index.m3u8")
  })

  it("reads the bytes the host handed it, honouring a byte range and responding 404 to an unknown stream", async () => {
    const part = await origin.fetch(new Request("https://cdn.example/demo/v0/1.m4s", { headers: { range: "bytes=0-1023" } }))
    assert.strictEqual(part.status, 206)
    assert.strictEqual(new Uint8Array(await part.arrayBuffer()).length, 1024)
    assert.strictEqual((await origin.fetch(new Request("https://cdn.example/nothing/master.m3u8"))).status, 404)
    assert.strictEqual((await origin.fetch(new Request("https://cdn.example/elsewhere"))).status, 404)
  })

  it("serves the playlist and a ranged segment over Node's own server when the example is run", async () => {
    const { stdout } = await run(process.execPath, [fileURLToPath(new URL("Main.ts", import.meta.url))])
    assert.include(stdout, "200 application/vnd.apple.mpegurl")
    assert.include(stdout, "#EXT-X-STREAM-INF:BANDWIDTH=14056,AVERAGE-BANDWIDTH=12753,CODECS=\"avc1.64000b\",RESOLUTION=160x90,FRAME-RATE=25.000")
    assert.include(stdout, "segment: 206 bytes 0-1023/3514")
  })

  it("lets go of a request whose viewer leaves, as a held reload waiting on its signal must", async () => {
    const held = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const server = nodeServerOf(async (request) => {
      held.resolve()
      await new Promise((aborted) => request.signal.addEventListener("abort", aborted, { once: true }))
      letGo.resolve()
      return new Response(null, { status: 503 })
    })
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
    try {
      const leaving = new AbortController()
      // SAFETY: a server listening on a TCP port states its address as an `AddressInfo`
      const left = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/demo/v0/index.m3u8?_HLS_msn=99`, { signal: leaving.signal }).catch(() => "left")
      await held.promise
      leaving.abort()
      assert.strictEqual(await left, "left")
      await letGo.promise
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
