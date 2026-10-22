import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, expect, it } from "vitest"
import { coreOptionsAt } from "beeframe/studio/core/platform/Options"
import { serverConfigOf } from "./ServerConfig.ts"

describe("ServerConfig", () => {
  it("an empty environment gives port 41773 and every library its stated defaults", async () => {
    const config = serverConfigOf({})
    assert.strictEqual(config.port, 41773)
    assert.strictEqual(config.idleTimeoutMs, 120_000)
    assert.isNull(config.publicUrl)
    const { runState: _, ...core } = config.core
    const { runState: __, ...defaults } = coreOptionsAt({ dataDir: "./data", assetsDir: "./assets", cacheDir: "./cache" })
    assert.deepStrictEqual(core, defaults)
    assert.isUndefined(await config.core.runState.get("run_00000000000a"))
  })

  it("passes what the environment names into core, media and proxy", () => {
    const { core, port } = serverConfigOf({
      PORT: "8080",
      DATA_DIR: "/srv/data",
      ASSETS_DIR: "/srv/assets",
      MEDIA_WORKERS: "4",
      STITCH_SPLICE_TIMEOUT: "2500 millis",
      SILENCED_FINDINGS: "frozen-picture, fault-never-fired,",
      PROXY_ALLOW_HOSTS: "127.0.0.1, [::1],origin.local,",
      PROXY_MAX_REDIRECTS: "0"
    })
    assert.strictEqual(port, 8080)
    assert.strictEqual(core.dataDir, "/srv/data")
    assert.strictEqual(core.media.assetsDir, "/srv/assets")
    assert.strictEqual(core.media.mediaWorkers, 4)
    assert.strictEqual(core.stitchSpliceTimeoutMs, 2500)
    assert.deepStrictEqual(core.silencedFindings, ["frozen-picture", "fault-never-fired"])
    assert.deepStrictEqual(core.proxy.allowHosts, ["127.0.0.1", "::1", "origin.local"])
    assert.strictEqual(core.proxy.maxRedirects, 0)
  })

  it("RUN_STATE disk keeps run state under DATA_DIR, so a restart finds it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "beeframe-state-"))
    try {
      const stateOf = () => serverConfigOf({ DATA_DIR: dir, RUN_STATE: "disk" }).core.runState
      await stateOf().set("run_00000000000a", "snapshot")
      assert.isAbove(readdirSync(join(dir, "state")).length, 0)
      assert.strictEqual(await stateOf().get("run_00000000000a"), "snapshot")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ["PORT", "http"],
    ["SERVER_IDLE_TIMEOUT", "0 seconds"],
    ["SERVER_IDLE_TIMEOUT", "120000"],
    ["SERVER_IDLE_TIMEOUT", "100 seconds"],
    ["RUN_STATE", "redis"],
    ["ANALYSED_ROWS", "0"],
    ["RUN_ADS_KEPT", "1.5"],
    ["FINDINGS_TOLERANCE", "soon"],
    ["MEDIA_WORKERS", "0"],
    ["CACHE_BYTES", "0"],
    ["PROXY_MAX_REDIRECTS", "-1"],
    ["PROXY_INIT_BYTES", "big"],
    ["PROXY_IDLE_TIMEOUT", "never"],
    ["SILENCED_FINDINGS", "frozen, stall"]
  ])("rejects %s=%s", (name, value) => {
    expect(() => serverConfigOf({ [name]: value })).toThrow(expect.objectContaining({ _tag: "ConfigError", variable: name, message: expect.stringMatching(new RegExp(`^${name}=`)) }))
  })
})
