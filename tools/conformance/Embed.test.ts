import { mkdtempSync, rmSync } from "node:fs"
import { decodeOrThrow } from "beeframe/schema/Schema"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { ran } from "beeframe/gen/Testing"
import { coreOptionsAt } from "beeframe/studio/core/platform/Options"
import { testCoreOf } from "beeframe/studio/core/playback/Playback"
import { ScenarioSpec } from "beeframe/spec/media/Spec"

/** Each test file writes its runs into a folder of its own. */
const dataDir = mkdtempSync(join(tmpdir(), "beeframe-data-"))
const core = testCoreOf(coreOptionsAt({
  dataDir,
  assetsDir: join(import.meta.dirname, "../../assets"),
  cacheDir: "./cache"
}))
afterAll(async () => {
  await core.close()
  rmSync(dataDir, { recursive: true, force: true })
})

const firstUriOf = async (response: Response) => (await response.text()).split("\n").find((line) => line !== "" && !line.startsWith("#"))!

describe("embedding core", { timeout: 120_000 }, () => {
  it("core's constructors alone create a generated scenario and serve its master.m3u8 and a segment, with no server and no database", async () => {
    const spec = decodeOrThrow(ScenarioSpec, { stream: { kind: "generated", renditions: ["360p"] } })
    const { run: created } = await ran(core.scenarios.create(spec))
    const get = (path: string) => core.playback.fetch(new Request(`http://studio/play/${created.id}/${path}`))

    const master = await get("master.m3u8")
    expect(master.status).toBe(200)
    expect(master.headers.get("content-type")).toBe("application/vnd.apple.mpegurl")
    const mediaPlaylist = await firstUriOf(master)
    const segment = await firstUriOf(await get(mediaPlaylist))
    const served = await get(segment)
    expect(served.status).toBe(200)
    expect(new Uint8Array(await served.arrayBuffer()).length).toBeGreaterThan(0)

    const requests = (await ran(core.sessions.detail(created.id))).requests
    expect(requests.map(({ file, status }) => [file, status])).toEqual([["master.m3u8", 200], [mediaPlaylist, 200], [segment, 200]])
  })
})
