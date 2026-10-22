import { type Json } from "beeframe/base/Json"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, assert, describe, it } from "vitest"
import pkg from "beeframe/package.json" with { type: "json" }
import { array, decodeOrThrow, json, string, struct } from "beeframe/schema/Schema"
import { testCoreOf } from "beeframe/studio/core/playback/Playback"
import { STUDIO_DEFAULTS, studio } from "./Http.ts"
import { PLAIN, served } from "./Loopback.testing.ts"
import { testOptions } from "beeframe/studio/core/platform/Testing.testing"

const OPTIONS = testOptions()

const dataDir = mkdtempSync(join(tmpdir(), "beeframe-server-"))
afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

const Info = struct({ info: struct({ title: string, version: string, description: string }), paths: json, components: json, openapi: string })

it("studio with no brand from the host serves /health and an OpenAPI document branded from beeframe's package.json", async () => {
  const running = await studio({ ...STUDIO_DEFAULTS, env: { PORT: "0", DATA_DIR: dataDir, CACHE_DIR: dataDir } })
  try {
    assert.strictEqual((await running.fetch(new Request("http://studio/health"))).status, 204)
    const { close, port } = await running.listen()
    try {
      const openapi = await fetch(`http://127.0.0.1:${port}/openapi.json`)
      assert.strictEqual(openapi.status, 200)
      const { info } = decodeOrThrow(Info, JSON.parse(await openapi.text()))
      assert.deepStrictEqual(info, { title: pkg.name, version: pkg.version, description: pkg.description })
    } finally {
      await close()
    }
  } finally {
    await running.close()
  }
}, 60_000)

const server = served(() => testCoreOf(OPTIONS), PLAIN)

const Invalid = struct({ _tag: string, error: string, issues: array(struct({ path: string, message: string })) })

const bodyOf = async (response: Response): Promise<Json> => JSON.parse(await response.text())

const post = (body: string) => server.loopback.fetch("/v1/scenarios", { method: "POST", headers: { "content-type": "application/json" }, body })

describe("Http routes", () => {
  it("responds to a CORS preflight for a /v1 route with the CMCD headers allowed", async () => {
      const response = await server.loopback.fetch("/v1/runs/run_x/events", { method: "OPTIONS", headers: { Origin: "http://x", "Access-Control-Request-Method": "POST" } })
      assert.strictEqual(response.status, 204)
      assert.strictEqual(response.headers.get("access-control-allow-origin"), "*")
      assert.strictEqual(response.headers.get("access-control-allow-methods"), "GET, HEAD, POST, OPTIONS")
      assert.strictEqual(
        response.headers.get("access-control-allow-headers"),
        "CMCD-Request,CMCD-Object,CMCD-Status,CMCD-Session,Range,Content-Type"
      )
      assert.strictEqual(
        response.headers.get("access-control-expose-headers"),
        "Content-Length,Content-Range,Accept-Ranges,ETag"
      )
  })

  it("a path param that is not percent-decodable matches no route: 404", async () => {
    assert.strictEqual((await server.loopback.fetch("/v1/runs/%E0")).status, 404)
  })

  it("exposes headers on an ordinary response", async () => {
      const response = await server.loopback.fetch("/health", { headers: { Origin: "http://x" } })
      assert.strictEqual(response.status, 204)
      assert.strictEqual(response.headers.get("access-control-allow-origin"), "*")
      assert.strictEqual(response.headers.get("access-control-expose-headers"), "Content-Length,Content-Range,Accept-Ranges,ETag")
  })

  it("an invalid body is 400 with each issue's path and message", async () => {
      const posted = async (body: Json) => {
        const response = await post(JSON.stringify(body))
        assert.strictEqual(response.status, 400)
        return decodeOrThrow(Invalid, await bodyOf(response))
      }
      const stitched = await posted({ name: "x", stream: { kind: "proxy", url: "https://livesim2.dashif.org/livesim2/testpic_2s/Manifest.mpd" }, stitches: [{ at: 10, duration: 10, every: 10 }] })
      assert.deepInclude(stitched.issues, { path: "stitches[0].every", message: "every must be more than duration" })
      assert.include(stitched.error, "stitches[0].every: every must be more than duration")
      const bare = await posted({ name: "x" })
      assert.deepStrictEqual(bare.issues, [{ path: "stream", message: "Missing key" }])
      assert.strictEqual(bare.error, "Invalid request: stream: Missing key.")
      const notJson = decodeOrThrow(Invalid, await bodyOf(await post("not json")))
      assert.strictEqual(notJson.error, "Invalid request: Expected a valid JSON body.")
  })

  it("an invalid body names each wrong or unknown key, against the shape it was meant as", async () => {
      const issuesOf = async (body: Json) => decodeOrThrow(Invalid, await bodyOf(await post(JSON.stringify(body)))).issues
      assert.deepStrictEqual(await issuesOf({ stream: { kind: "generated", codec: "h264", renditions: ["480p"] } }), [
        { path: "stream.codec", message: "Expected one of \"avc1\", \"hvc1\", \"av01\"" }
      ])
      assert.deepStrictEqual(await issuesOf({ stream: { kind: "generated", renditions: ["480p"] } }), [
        { path: "stream.renditions[0]", message: "Expected one of \"144p\", \"360p\", \"720p\", \"1080p\", \"2160p\"" }
      ])
      assert.deepStrictEqual(await issuesOf({ stream: { kind: "generated" }, fault: [] }), [{ path: "fault", message: "Unexpected key" }])
      assert.deepStrictEqual(await issuesOf({ stream: { kind: "generated", codc: "hvc1" } }), [{ path: "stream.codc", message: "Unexpected key" }])
      assert.deepStrictEqual(await issuesOf({ stream: {} }), [{ path: "stream.kind", message: "Expected one of \"proxy\", \"generated\"" }])
      const [fault] = await issuesOf({ stream: { kind: "generated" }, faults: [{ kind: "stauts", status: 404, segment: 3 }] })
      assert.strictEqual(fault?.path, "faults[0].kind")
      assert.include(fault?.message, "\"status\", \"truncate\"")
      assert.deepStrictEqual(await issuesOf({ share: 5 }), [{ path: "share", message: "Expected a string" }])
  })

  it("serves the OpenAPI document", async () => {
      const response = await server.loopback.fetch("/openapi.json")
      assert.strictEqual(response.status, 200)
      const document = await response.text()
      const { components, info, paths } = JSON.parse(document)
      assert.deepStrictEqual(info, { title: pkg.name, version: pkg.version, description: pkg.description })
      assert.include(document, "UnsupportedStream")
      assert.include(document, "InvalidRequest")
      assert.includeMembers(Object.keys(paths["/v1/scenarios"].post.responses), ["400", "403", "422", "500", "503", "504"])
      assert.includeMembers(Object.keys(components.schemas), ["ClipNotBuilt", "UnsupportedUpstream", "UpstreamUnreachable"])
      const { properties, required } = components.schemas.UnsupportedUpstream
      assert.includeMembers(Object.keys(properties), ["error", "reasons"])
      assert.includeMembers([...required], ["reasons"])
  })
})
