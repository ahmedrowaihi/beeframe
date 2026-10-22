import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { assert, describe, it } from "vitest"
import { type Claims, claimsOf, decide, type Decision, keeps } from "./Edge.ts"
import { CLAIMS, NOW, played, RULES } from "./Main.ts"

const run = promisify(execFile)

const decided = (url: string, claims: Claims = CLAIMS, method = "GET") => decide(claims, { method, url, country: "SA", now: NOW }, RULES)

const passed = (decision: Decision) => {
  assert.strictEqual(decision._tag, "Passed", decision._tag === "Refused" ? decision.reason : "")
  return decision._tag === "Passed" ? decision : assert.fail("refused")
}

const refusal = (decision: Decision) => (decision._tag === "Refused" ? decision.status : 200)

describe("an edge deciding on a verified token", () => {
  it("forwards a covered request to the origin as requested, held to the master above it", () => {
    assert.deepStrictEqual(passed(decided("https://cdn.example/streams/ch1/v0/7.m4s")), {
      _tag: "Passed",
      forward: "/streams/ch1/v0/7.m4s",
      held: { rendition: "v0", filter: "video_height:0-720", master: "/streams/ch1/master.m3u8" }
    })
    assert.strictEqual(refusal(decided("https://cdn.example/streams/ch1/../../v/movie-7.v3/master.m3u8")), 403, "a URL is normalised before catu is checked")
  })

  it("holds a top document's filter to the token's and leaves every other request's query alone", () => {
    assert.strictEqual(passed(decided("https://cdn.example/streams/ch1/master.m3u8")).forward, "/streams/ch1/master.m3u8?aws.manifestfilter=video_height%3A0-720")
    assert.strictEqual(
      passed(decided("https://cdn.example/streams/ch1/manifest.mpd?aws.manifestfilter=video_height:480-1080;video_codec:h264&start=10")).forward,
      "/streams/ch1/manifest.mpd?start=10&aws.manifestfilter=video_height%3A480-720%3Bvideo_codec%3Ah264"
    )
    assert.strictEqual(passed(decided("https://cdn.example/streams/ch1/v0/index.m3u8?_HLS_msn=4")).forward, "/streams/ch1/v0/index.m3u8?_HLS_msn=4")
    assert.strictEqual(refusal(decided("https://cdn.example/streams/ch1/master.m3u8?aws.manifestfilter=video_height:1080-2160")), 403)
    assert.strictEqual(refusal(decided("https://cdn.example/streams/ch1/master.m3u8?aws.manifestfilter=donut:1")), 403)
  })

  it("checks each catu component it is given, by the match it names", () => {
    const covering = (catu: NonNullable<Claims["catu"]>, url = "https://cdn.example/streams/ch1/v0/1.m4s") => refusal(decided(url, { ...CLAIMS, catu }))
    assert.strictEqual(covering({ path: { exact: "/streams/ch1/v0/1.m4s" } }), 200)
    assert.strictEqual(covering({ path: { exact: "/streams/ch1/v0/2.m4s" } }), 403)
    assert.strictEqual(covering({ filename: { suffix: ".m4s" }, parentpath: { exact: "/streams/ch1/v0/" } }), 200)
    assert.strictEqual(covering({ filename: { suffix: ".m3u8" } }), 403)
    assert.strictEqual(covering({ scheme: { exact: "https" }, host: { contains: "cdn" } }), 200)
    assert.strictEqual(covering({ query: { exact: "" } }, "https://cdn.example/streams/ch1/v0/1.m4s?x=1"), 403)
  })

  it("refuses a restriction it cannot read rather than skip it", () => {
    assert.strictEqual(refusal(decided("https://cdn.example/streams/ch1/v0/1.m4s", { ...CLAIMS, catu: { port: { prefix: "4" } } })), 403)
    assert.strictEqual(refusal(decided("https://cdn.example/streams/ch1/v0/1.m4s", { ...CLAIMS, catu: { path: { regex: ".*" } } })), 403)
    assert.strictEqual(refusal(decided("https://cdn.example/streams/ch1/v0/1.m4s", { ...CLAIMS, catu: { path: {} } })), 403)
    assert.strictEqual(refusal(decided("https://cdn.example/streams/ch1/v0/1.m4s", { ...CLAIMS, catu: { path: { prefix: "/streams/ch1/", regex: "^/streams/ch2/" } } })), 403)
    assert.isTrue(claimsOf({ ...CLAIMS, cti: "abc", iat: NOW }).ok, "a claim the edge does not enforce is left to whoever reads it")
    assert.isFalse(claimsOf({ ...CLAIMS, exp: "tomorrow" }).ok)
    assert.isFalse(claimsOf({ ...CLAIMS, catu: { path: { regex: [".*"] } } }).ok, "a CBOR regex match is an array, and not a claim set this edge reads")
  })

  it("refuses a token for another issuer, audience, time, method or country", () => {
    const url = "https://cdn.example/streams/ch1/v0/1.m4s"
    assert.strictEqual(refusal(decided(url, { ...CLAIMS, iss: "https://elsewhere.example" })), 401)
    assert.strictEqual(refusal(decided(url, { ...CLAIMS, aud: ["other.example"] })), 401)
    assert.strictEqual(refusal(decided(url, { ...CLAIMS, aud: ["other.example", RULES.audience] })), 200)
    assert.strictEqual(refusal(decided(url, { ...CLAIMS, exp: NOW })), 401)
    assert.strictEqual(refusal(decided(url, { ...CLAIMS, nbf: NOW + 1 })), 401)
    assert.strictEqual(refusal(decided(url, CLAIMS, "POST")), 403)
    assert.strictEqual(refusal(decide(CLAIMS, { method: "GET", url, country: "us", now: NOW }, RULES)), 403)
  })
})

describe("a rendition held to the token's filter", () => {
  const MASTER = [
    "#EXTM3U",
    "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"a0\",URI=\"a0/index.m3u8\"",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS=\"avc1.64001f,mp4a.40.2\",RESOLUTION=1280x720,AUDIO=\"audio\"",
    "v1/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS=\"avc1.640028,mp4a.40.2\",RESOLUTION=1920x1080,AUDIO=\"audio\"",
    "v2/index.m3u8",
    ""
  ].join("\n")
  const held = (url: string) => passed(decided(url)).held ?? assert.fail("not held")

  it("keeps what the filtered master lists and nothing above the ceiling", () => {
    assert.isTrue(keeps(MASTER, held("https://cdn.example/streams/ch1/v1/3.m4s")))
    assert.isTrue(keeps(MASTER, held("https://cdn.example/streams/ch1/a0/index.m3u8")))
    assert.isFalse(keeps(MASTER, held("https://cdn.example/streams/ch1/v2/3.m4s")))
    assert.isFalse(keeps(MASTER, held("https://cdn.example/streams/ch1/v2/index.m3u8?_HLS_msn=4")))
  })

  it("reads the master above the rendition, under an endpoint too, and holds nothing for a top document or an unfiltered token", () => {
    assert.deepStrictEqual(held("https://cdn.example/streams/ch1/hd/v2/3.m4s").master, "/streams/ch1/hd/master.m3u8")
    assert.isFalse(keeps(MASTER, held("https://cdn.example/streams/ch1/3.m4s")))
    assert.isUndefined(passed(decided("https://cdn.example/streams/ch1/manifest.mpd")).held)
    const { filter: _, ...unfiltered } = CLAIMS
    assert.isUndefined(passed(decided("https://cdn.example/streams/ch1/v2/3.m4s", unfiltered)).held)
  })
})

describe("a live channel played through the edge", () => {
  it("forwards the filtered master and everything it lists to the origin", async () => {
    const lines = await played()
    const walk = lines.filter((line) => line.startsWith("/streams/ch1/") && !/ 40[13] /.test(line))
    assert.match(walk[0]!, /^\/streams\/ch1\/master\.m3u8 {2}origin \S+aws\.manifestfilter=video_height%3A0-720 200$/)
    assert.isAbove(walk.length, 8)
    for (const line of walk.slice(1)) assert.match(line, /^(\S+) {2}origin \1 200$/, line)
  })

  it("prints the walk and the refusals when the example is run", async () => {
    const { stdout } = await run(process.execPath, [fileURLToPath(new URL("Main.ts", import.meta.url))])
    assert.include(stdout, "/streams/ch1/v0/0.m4s  origin /streams/ch1/v0/0.m4s 200")
    assert.include(stdout, "/streams/ch1/a0/init.mp4  origin /streams/ch1/a0/init.mp4 200")
    assert.include(stdout, "/streams/ch2/master.m3u8  403 the token does not cover this URL's path")
    assert.include(stdout, "/streams/ch1/master.m3u8  403 the filter requests nothing the token is entitled to")
    assert.include(stdout, "/streams/ch1/master.m3u8  401 the token has expired")
    assert.include(stdout, "/streams/ch1/master.m3u8  403 the token does not cover US")
    assert.include(stdout, "/streams/ch1/v0/0.m4s  403 the token's filter does not keep v0")
    assert.match(stdout, /403 the token's filter does not keep v0\n\/streams\/ch1\/a0\/0\.m4s {2}origin \/streams\/ch1\/a0\/0\.m4s 200/)
  })
})
