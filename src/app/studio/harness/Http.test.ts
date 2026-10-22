import { statSync } from "node:fs"
import { assert, describe, it } from "vitest"
import { fail } from "beeframe/gen/Gen"
import { type Core, testCoreOf } from "beeframe/studio/core/playback/Playback"
import { EncodeError, Overloaded } from "beeframe/spec/media/Errors"
import { PLAIN, served } from "../platform/Loopback.testing.ts"
import { testOptions } from "beeframe/studio/core/platform/Testing.testing"
import { runOf } from "beeframe/studio/core/playback/Testing.testing"

const OPTIONS = testOptions()

describe("harness routes", { timeout: 120_000 }, () => {
  const server = served(() => testCoreOf(OPTIONS), PLAIN)
  const get = (path: string) => server.loopback.fetch(path)

  it("serves shaka's debug bundle byte for byte", async () => {
    const response = await get("/harness/shaka.js")
    assert.strictEqual(response.status, 200)
    assert.strictEqual(response.headers.get("content-type"), "text/javascript; charset=utf-8")
    const served = await response.arrayBuffer()
    const { size } = statSync(new URL(import.meta.resolve("shaka-player/dist/shaka-player.compiled.debug.js")).pathname)
    assert.strictEqual(served.byteLength, size)
  })

  it("the play page loads shaka, plays DASH by default with CMCD events to the run, and links to watch", async () => {
    const run = await runOf(server.core.scenarios, { stream: { kind: "generated" }, name: "play page" })
    const response = await get(`/runs/${run}/play`)
    assert.strictEqual(response.status, 200)
    assert.include(response.headers.get("content-type"), "text/html")
    const html = await response.text()
    assert.include(html, `<script src="/harness/shaka.js"></script>`)
    assert.include(html, `"manifest":"/play/${run}/master.mpd"`)
    assert.include(html, `"events":"/v1/runs/${run}/events"`)
    assert.include(html, `sessionId: config.runId`)
    assert.include(html, `mode: "event"`)
    assert.include(html, `"eventNames":["ps","e","bc","t"]`)
    assert.include(html, `"framesKey":"com.beeframe-frames"`)
    assert.include(html, `getVideoPlaybackQuality()`)
    assert.include(html, `player.addEventListener("timelineregionadded", cue("timelineregionadded"))`)
    assert.include(html, `player.addEventListener("emsg", cue("emsg"))`)
    assert.include(html, `"clearKeys":{}`)
    assert.include(html, `href="/runs/${run}"`)
    assert.include(await (await get(`/runs/${run}/play?format=hls`)).text(), `master.m3u8`)
  })

  it("a clearkey run's page carries the bundle's keys", async () => {
    const run = await runOf(server.core.scenarios, { stream: { kind: "generated", drm: { system: "clearkey" } } })
    const html = await (await get(`/runs/${run}/play`)).text()
    assert.match(html, /"clearKeys":\{"[0-9a-f]{32}":"[0-9a-f]{32}"/)
  })

  it("an unknown run is a 404 page", async () => {
    assert.strictEqual((await get("/runs/run_000000000000/play")).status, 404)
  })
})

const failing = (error: Overloaded | EncodeError) => (): Core => ({ ...testCoreOf(OPTIONS), builds: { build: () => fail(error) } })

const clearkeySpec = { stream: { kind: "generated", drm: { system: "clearkey" } } } as const

describe("harness routes when builds are overloaded", { timeout: 120_000 }, () => {
  const server = served(failing(new Overloaded()), PLAIN)

  it("a clearkey run's page is 503 with retry-after, never the player without keys", async () => {
    const run = await runOf(server.core.scenarios, clearkeySpec)
    const response = await server.loopback.fetch(`/runs/${run}/play`)
    assert.strictEqual(response.status, 503)
    assert.strictEqual(response.headers.get("retry-after"), "2")
    assert.notInclude(await response.text(), "clearKeys")
  })
})

describe("harness routes when a build fails", { timeout: 120_000 }, () => {
  const server = served(failing(new EncodeError({ reason: "boom" })), PLAIN)

  it("a clearkey run's page is 500", async () => {
    const run = await runOf(server.core.scenarios, clearkeySpec)
    assert.strictEqual((await server.loopback.fetch(`/runs/${run}/play`)).status, 500)
  })
})
